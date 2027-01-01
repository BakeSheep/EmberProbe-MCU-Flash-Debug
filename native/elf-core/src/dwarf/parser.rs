//! Pull-based DWARF v2–v5 parser backed by `gimli`, with whole-parse safety budgets
//! (including soft WASM memory ceiling), atomic CU rollback (`DWARF_PARTIAL`),
//! targeted CU hydration for referenced locals, and split-DWARF companion coordination.

use std::collections::{HashMap, HashSet};

use gimli::{
    Abbreviations, AttributeValue, DebugInfo, DebugInfoOffset, DebugTypes, DwAt, DwForm, DwTag,
    EndianSlice, LittleEndian as GimliLE, Reader, UnitHeader, UnitOffset, UnitType,
};

use super::model::{
    CompactDie, CompanionRequest, ConstantValue, DEFAULT_MAX_MEMORY_BYTES, Diagnostic,
    DwarfBudgets, DwarfError, DwarfGraph, FLAG_ENUM_CLASS, FLAG_HAS_ADDR_PRESENT,
    FLAG_HAS_ADDR_TRUE, FLAG_IS_ARTIFICIAL, FLAG_IS_DECL, FLAG_MEMBER_LOC_UNSUPPORTED,
    LoadedCompanion, MAX_DIAGNOSTICS, MemberBitExpr, PartialSummary, StrId, StringInterner,
    SubprogramEntry, SubrangeExtra, UnitInfo, VariableRecord, append_diagnostic,
};
use super::sections::{
    AbbrevBudget, DebugSection, SectionBudget, parse_abbreviations_bounded, read_debug_sections,
};
use super::type_identity::normalize_type_declarations_bounded;

const MAX_ABBREV_CACHE_ENTRIES: usize = 8;
const MAX_HYDRATION_ROUNDS: usize = 16;

const DW_TAG_STRUCTURE_TYPE: u16 = 0x13;
const DW_TAG_SUBROUTINE_TYPE: u16 = 0x15;
const DW_TAG_UNION_TYPE: u16 = 0x17;
const DW_TAG_ENUMERATION_TYPE: u16 = 0x04;
const DW_TAG_TYPEDEF: u16 = 0x16;
const DW_TAG_VARIABLE: u16 = 0x34;
const DW_TAG_CLASS_TYPE: u16 = 0x02;
const DW_TAG_SUBPROGRAM: u16 = 0x2e;

const SEC_DEBUG_STR: u8 = 0;
const SEC_DEBUG_LINE_STR: u8 = 1;

fn is_type_container_tag(tag: u16) -> bool {
    matches!(
        tag,
        DW_TAG_CLASS_TYPE
            | DW_TAG_STRUCTURE_TYPE
            | DW_TAG_UNION_TYPE
            | DW_TAG_ENUMERATION_TYPE
            | DW_TAG_SUBROUTINE_TYPE
    )
}

fn is_local_tag(tag: u16) -> bool {
    matches!(
        tag,
        0x05 // DW_TAG_formal_parameter
            | 0x08 // DW_TAG_imported_declaration
            | 0x0a // DW_TAG_label
            | 0x0b // DW_TAG_lexical_block
            | 0x18 // DW_TAG_unspecified_parameters
            | 0x1d // DW_TAG_inlined_subroutine
            | 0x2f // DW_TAG_template_type_parameter (only inside subprograms/local scopes)
            | 0x30 // DW_TAG_template_value_parameter
            | 0x3a // DW_TAG_imported_module
            | 0x3d // DW_TAG_imported_unit
            | 0x48 // DW_TAG_call_site
            | 0x49 // DW_TAG_call_site_parameter
            | 0x4107 // DW_TAG_GNU_template_parameter_pack
            | 0x4108 // DW_TAG_GNU_formal_parameter_pack
            | 0x4109 // DW_TAG_GNU_call_site
            | 0x410a // DW_TAG_GNU_call_site_parameter
            | DW_TAG_VARIABLE
    )
}

fn is_local_scope(tag: u16) -> bool {
    is_local_tag(tag) || tag == DW_TAG_SUBPROGRAM
}

fn is_unit_tag(tag: u16) -> bool {
    matches!(tag, 0x11 | 0x3c | 0x4a)
}

fn is_unit_attribute(at: u16) -> bool {
    matches!(at, 0x1b | 0x76 | 0x2130 | 0x2131 | 0x73 | 0x2133 | 0x72)
}

#[inline]
fn wasm_linear_memory_bytes() -> usize {
    #[cfg(target_arch = "wasm32")]
    {
        core::arch::wasm32::memory_size(0).saturating_mul(65_536)
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        0
    }
}

fn read_cstr_lossy(data: &[u8], offset: usize) -> String {
    if offset >= data.len() {
        return String::new();
    }
    let slice = &data[offset..];
    let end = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
    String::from_utf8_lossy(&slice[..end]).into_owned()
}

fn resolve_strx_offset(
    index: u64,
    base: u64,
    width: u8,
    str_offsets_sec: Option<&DebugSection<'_>>,
) -> Option<usize> {
    let off_s = str_offsets_sec?;
    let w = u64::from(width);
    let entry_off = index.checked_mul(w).and_then(|d| base.checked_add(d))?;
    let entry_off_usize = usize::try_from(entry_off).ok()?;
    let w_usize = usize::from(width);
    if entry_off_usize
        .checked_add(w_usize)
        .is_none_or(|e| e > off_s.data.len())
    {
        return None;
    }
    let val = if width == 8 {
        u64::from_le_bytes(
            off_s.data[entry_off_usize..entry_off_usize + 8]
                .try_into()
                .unwrap(),
        )
    } else {
        u64::from(u32::from_le_bytes(
            off_s.data[entry_off_usize..entry_off_usize + 4]
                .try_into()
                .unwrap(),
        ))
    };
    usize::try_from(val).ok()
}

fn resolve_strx(
    index: u64,
    base: u64,
    width: u8,
    str_sec: Option<&DebugSection<'_>>,
    str_offsets_sec: Option<&DebugSection<'_>>,
) -> String {
    let Some(str_s) = str_sec else {
        return String::new();
    };
    let Some(str_off) = resolve_strx_offset(index, base, width, str_offsets_sec) else {
        return String::new();
    };
    read_cstr_lossy(&str_s.data, str_off)
}

fn resolve_strx_intern(
    input_idx: usize,
    index: u64,
    base: u64,
    width: u8,
    str_sec: Option<&DebugSection<'_>>,
    str_offsets_sec: Option<&DebugSection<'_>>,
    interner: &mut StringInterner,
) -> StrId {
    let Some(str_s) = str_sec else {
        return StrId::NONE;
    };
    let Some(str_off) = resolve_strx_offset(index, base, width, str_offsets_sec) else {
        return StrId::NONE;
    };
    interner.intern_section_cstr(input_idx, SEC_DEBUG_STR, &str_s.data, str_off)
}

fn format_sig8_le(sig: u64) -> String {
    let bytes = sig.to_le_bytes();
    let mut s = String::with_capacity(16);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

fn has_static_location(block: &[u8], addr_size: u8) -> bool {
    if block.is_empty() {
        return false;
    }
    if addr_size == 4 && block[0] == 0x03 && block.len() == 5 {
        return true;
    }
    if block[0] == 0xa1 || block[0] == 0xfb {
        let mut r = EndianSlice::new(&block[1..], GimliLE);
        if r.read_uleb128().is_ok() && r.is_empty() {
            return true;
        }
    }
    false
}

fn posix_normalize(path: &str) -> String {
    let replaced = path.replace('\\', "/");
    let is_abs = replaced.starts_with('/');
    let trailing_slash = replaced.ends_with('/') && replaced.len() > 1;
    let mut parts: Vec<&str> = Vec::new();
    for seg in replaced.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if let Some(&last) = parts.last() {
                if last != ".." {
                    parts.pop();
                    continue;
                }
            }
            if !is_abs {
                parts.push("..");
            }
        } else {
            parts.push(seg);
        }
    }
    let mut out = if is_abs {
        format!("/{}", parts.join("/"))
    } else if parts.is_empty() {
        ".".to_string()
    } else {
        parts.join("/")
    };
    if trailing_slash && !out.ends_with('/') {
        out.push('/');
    }
    out
}

fn has_control_chars(s: &str) -> bool {
    s.bytes().any(|b| b < 0x20)
}

fn is_absolute_source(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() {
        return false;
    }
    if bytes[0] == b'/' || bytes[0] == b'\\' {
        return true;
    }
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\')
}

fn unit_source_file(unit: &UnitInfo, units: &[UnitInfo]) -> String {
    let parent = unit.parent_unit_id.and_then(|id| units.get(id));
    let name = unit
        .source_name
        .as_deref()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            parent
                .and_then(|p| p.source_name.as_deref())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("");
    if name.is_empty() {
        return String::new();
    }
    let comp_dir = unit
        .comp_dir
        .as_deref()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            parent
                .and_then(|p| p.comp_dir.as_deref())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("");
    let joined = if is_absolute_source(name) || comp_dir.is_empty() || has_control_chars(comp_dir) {
        name.to_string()
    } else {
        format!("{comp_dir}/{name}")
    };
    posix_normalize(&joined)
}

/// Counts DWARF unit headers from `from` to `end` without decoding DIEs (for `DWARF_PARTIAL`).
fn count_units(data: &[u8], from: usize, end: usize) -> usize {
    let mut count = 0usize;
    let mut p = from;
    while p + 4 <= end {
        let mut length = u64::from(u32::from_le_bytes(data[p..p + 4].try_into().unwrap()));
        let mut header = 4usize;
        if length == 0xffff_ffff {
            if p + 12 > end {
                break;
            }
            length = u64::from_le_bytes(data[p + 4..p + 12].try_into().unwrap());
            header = 12;
        }
        if length == 0 {
            break;
        }
        count += 1;
        let Some(next) = (p as u64)
            .checked_add(header as u64)
            .and_then(|v| v.checked_add(length))
            .and_then(|v| usize::try_from(v).ok())
        else {
            break;
        };
        p = next;
    }
    count
}

struct AbbrevCache {
    order: Vec<usize>,
    map: HashMap<usize, Abbreviations>,
}

impl AbbrevCache {
    fn new() -> Self {
        Self {
            order: Vec::new(),
            map: HashMap::new(),
        }
    }

    fn clear(&mut self) {
        self.order.clear();
        self.map.clear();
    }

    fn get(&mut self, key: usize) -> Option<&Abbreviations> {
        if self.map.contains_key(&key) {
            if let Some(pos) = self.order.iter().position(|&k| k == key) {
                self.order.remove(pos);
                self.order.push(key);
            }
            return self.map.get(&key);
        }
        None
    }

    fn insert(&mut self, key: usize, value: Abbreviations) {
        if let Some(pos) = self.order.iter().position(|&k| k == key) {
            self.order.remove(pos);
        }
        self.order.push(key);
        self.map.insert(key, value);
        while self.map.len() > MAX_ABBREV_CACHE_ENTRIES {
            let oldest = self.order.remove(0);
            self.map.remove(&oldest);
        }
    }
}

struct InputSource<'a> {
    sections: HashMap<String, DebugSection<'a>>,
    parent_unit_id: Option<usize>,
    valid: bool,
}

#[derive(Default)]
struct UnitJournal {
    strings: usize,
    units: usize,
    dies: usize,
    edges: usize,
    variables: usize,
    subprograms: usize,
    skipped: usize,
    spans: usize,
    signature: Option<String>,
}

struct ParentFrame {
    die_off: u64,
    unit_offset: UnitOffset<usize>,
    tag: u16,
    base: u64,
    in_subprogram: bool,
    materialized: bool,
}

struct UnitDraft {
    info: UnitInfo,
    dwo_name_index: Option<u64>,
    comp_dir_index: Option<u64>,
    has_dwo_ref: bool,
}

impl UnitDraft {
    fn string_bytes(&self) -> usize {
        let info = &self.info;
        [
            &info.comp_dir,
            &info.dwo_name,
            &info.dwo_id,
            &info.source_name,
        ]
        .into_iter()
        .flatten()
        .map(String::capacity)
        .sum()
    }
}

/// Recorded span of a parsed CU so referenced skipped local DIEs can be hydrated on demand
/// without re-parsing the entire ELF or retaining all locals globally.
#[derive(Clone, Copy)]
struct CuSpan {
    input_idx: usize,
    section_name: &'static str,
    section_base: u64,
    cu_start: usize,
    cu_end: usize,
    abbrev_off: usize,
    unit_id: usize,
    addr_size: u8,
    initial_str_offsets_base: u64,
    die_start_off: u64,
    die_end_off: u64,
}

/// Stack-allocated decoded DIE record returned by `read_record_from_entries` (zero `Box` per DIE).
struct ParsedDie {
    compact: CompactDie,
    large_byte_size: Option<u64>,
    encoding: Option<u16>,
    virtuality: Option<u64>,
    linkage_name: Option<StrId>,
    member_offset: Option<i64>,
    member_expression: Option<Vec<u8>>,
    bit_size: Option<i64>,
    bit_offset: Option<i64>,
    data_bit_offset: Option<i64>,
    subrange_count: Option<i64>,
    subrange_upper_bound: Option<f64>,
    constant_value: Option<ConstantValue>,
    address: Option<u64>,
    origin_ref: Option<u64>,
    spec_ref: Option<u64>,
    // Parse-only deferred fields:
    type_signature: Option<String>,
    definition_signature: Option<String>,
    address_index: Option<u64>,
    strx: Option<u64>,
    linkage_strx: Option<u64>,
}

/// Compact builder accumulating DIEs and sparse side-tables during parsing.
#[derive(Default)]
struct GraphBuilder {
    interner: StringInterner,
    dies: Vec<(u64, CompactDie)>,
    edges: Vec<(u64, u64)>,
    large_byte_sizes: HashMap<u64, u64>,
    encodings: HashMap<u64, u16>,
    virtualities: HashMap<u64, u64>,
    linkage_names: HashMap<u64, StrId>,
    member_offsets: HashMap<u64, i64>,
    member_bit_exprs: HashMap<u64, MemberBitExpr>,
    expression_bytes: usize,
    subrange_extras: HashMap<u64, SubrangeExtra>,
    constant_values: HashMap<u64, ConstantValue>,
    addresses: HashMap<u64, u64>,
    origin_refs: HashMap<u64, u64>,
    spec_refs: HashMap<u64, u64>,
    // Parse-only deferred tables (dropped when finalizing DwarfGraph):
    type_sigs: HashMap<u64, String>,
    def_sigs: HashMap<u64, String>,
    addr_indices: HashMap<u64, u64>,
    strx_names: HashMap<u64, (u64, u64)>,
    strx_linkages: HashMap<u64, (u64, u64)>,
    variable_offsets: Vec<u64>,
    subprogram_offsets: Vec<u64>,
}

impl GraphBuilder {
    fn new() -> Self {
        Self {
            interner: StringInterner::new(),
            ..Self::default()
        }
    }

    fn store_die(
        &mut self,
        die_off: u64,
        mut parsed: ParsedDie,
        parent_off: Option<u64>,
        str_offsets_base: u64,
    ) {
        let tag = parsed.compact.tag;
        if let Some(poff) = parent_off {
            parsed.compact.parent = poff;
            self.edges.push((poff, die_off));
        }
        if let Some(bs) = parsed.large_byte_size {
            self.large_byte_sizes.insert(die_off, bs);
        }
        if let Some(enc) = parsed.encoding {
            self.encodings.insert(die_off, enc);
        }
        if let Some(v) = parsed.virtuality {
            self.virtualities.insert(die_off, v);
        }
        if let Some(ln) = parsed.linkage_name {
            self.linkage_names.insert(die_off, ln);
        }
        if let Some(mo) = parsed.member_offset {
            self.member_offsets.insert(die_off, mo);
        }
        if parsed.member_expression.is_some()
            || parsed.bit_size.is_some()
            || parsed.bit_offset.is_some()
            || parsed.data_bit_offset.is_some()
        {
            let added = parsed.member_expression.as_ref().map_or(0, Vec::capacity);
            let removed = self
                .member_bit_exprs
                .insert(
                    die_off,
                    MemberBitExpr {
                        member_expression: parsed.member_expression,
                        bit_size: parsed.bit_size,
                        bit_offset: parsed.bit_offset,
                        data_bit_offset: parsed.data_bit_offset,
                    },
                )
                .and_then(|prev| prev.member_expression)
                .map_or(0, |expr| expr.capacity());
            self.expression_bytes = self
                .expression_bytes
                .saturating_sub(removed)
                .saturating_add(added);
        }
        if parsed.subrange_count.is_some() || parsed.subrange_upper_bound.is_some() {
            self.subrange_extras.insert(
                die_off,
                SubrangeExtra {
                    subrange_count: parsed.subrange_count,
                    subrange_upper_bound: parsed.subrange_upper_bound,
                },
            );
        }
        if let Some(cv) = parsed.constant_value {
            self.constant_values.insert(die_off, cv);
        }
        if let Some(addr) = parsed.address {
            self.addresses.insert(die_off, addr);
        }
        if let Some(ao) = parsed.origin_ref {
            self.origin_refs.insert(die_off, ao);
        }
        if let Some(sr) = parsed.spec_ref {
            self.spec_refs.insert(die_off, sr);
        }
        if let Some(sig) = parsed.type_signature {
            self.type_sigs.insert(die_off, sig);
        }
        if let Some(sig) = parsed.definition_signature {
            self.def_sigs.insert(die_off, sig);
        }
        if let Some(idx) = parsed.address_index {
            self.addr_indices.insert(die_off, idx);
        }
        if let Some(idx) = parsed.strx {
            self.strx_names.insert(die_off, (idx, str_offsets_base));
        }
        if let Some(idx) = parsed.linkage_strx {
            self.strx_linkages.insert(die_off, (idx, str_offsets_base));
        }
        self.dies.push((die_off, parsed.compact));
        if tag == DW_TAG_VARIABLE {
            self.variable_offsets.push(die_off);
        }
        if tag == DW_TAG_SUBPROGRAM {
            self.subprogram_offsets.push(die_off);
        }
    }

    fn rollback_unit(&mut self, j: &UnitJournal) {
        for &(key, _) in &self.dies[j.dies..] {
            if !self.large_byte_sizes.is_empty() {
                self.large_byte_sizes.remove(&key);
            }
            if !self.encodings.is_empty() {
                self.encodings.remove(&key);
            }
            if !self.virtualities.is_empty() {
                self.virtualities.remove(&key);
            }
            if !self.linkage_names.is_empty() {
                self.linkage_names.remove(&key);
            }
            if !self.member_offsets.is_empty() {
                self.member_offsets.remove(&key);
            }
            if let Some(expr) = self.member_bit_exprs.remove(&key) {
                self.expression_bytes = self
                    .expression_bytes
                    .saturating_sub(expr.member_expression.as_ref().map_or(0, Vec::capacity));
            }
            if !self.subrange_extras.is_empty() {
                self.subrange_extras.remove(&key);
            }
            if !self.constant_values.is_empty() {
                self.constant_values.remove(&key);
            }
            if !self.addresses.is_empty() {
                self.addresses.remove(&key);
            }
            if !self.origin_refs.is_empty() {
                self.origin_refs.remove(&key);
            }
            if !self.spec_refs.is_empty() {
                self.spec_refs.remove(&key);
            }
            if !self.type_sigs.is_empty() {
                self.type_sigs.remove(&key);
            }
            if !self.def_sigs.is_empty() {
                self.def_sigs.remove(&key);
            }
            if !self.addr_indices.is_empty() {
                self.addr_indices.remove(&key);
            }
            if !self.strx_names.is_empty() {
                self.strx_names.remove(&key);
            }
            if !self.strx_linkages.is_empty() {
                self.strx_linkages.remove(&key);
            }
        }
        self.interner.rollback(j.strings);
        self.dies.truncate(j.dies);
        self.edges.truncate(j.edges);
        self.variable_offsets.truncate(j.variables);
        self.subprogram_offsets.truncate(j.subprograms);
        // Capacity left by a rejected CU must not consume the remaining
        // hydration budget for the retained prefix.
        self.dies.shrink_to_fit();
        self.edges.shrink_to_fit();
        self.variable_offsets.shrink_to_fit();
        self.subprogram_offsets.shrink_to_fit();
        self.large_byte_sizes.shrink_to_fit();
        self.encodings.shrink_to_fit();
        self.virtualities.shrink_to_fit();
        self.linkage_names.shrink_to_fit();
        self.member_offsets.shrink_to_fit();
        self.member_bit_exprs.shrink_to_fit();
        self.subrange_extras.shrink_to_fit();
        self.constant_values.shrink_to_fit();
        self.addresses.shrink_to_fit();
        self.origin_refs.shrink_to_fit();
        self.spec_refs.shrink_to_fit();
        self.type_sigs.shrink_to_fit();
        self.def_sigs.shrink_to_fit();
        self.addr_indices.shrink_to_fit();
        self.strx_names.shrink_to_fit();
        self.strx_linkages.shrink_to_fit();
    }

    /// O(1) memory footprint estimate for soft-budget enforcement across both native & wasm32.
    fn estimated_bytes(&self) -> usize {
        self.dies.capacity() * std::mem::size_of::<(u64, CompactDie)>()
            + self.edges.capacity() * std::mem::size_of::<(u64, u64)>()
            + self.interner.estimated_bytes()
            + self.variable_offsets.capacity() * 8
            + self.subprogram_offsets.capacity() * 8
            + (self.large_byte_sizes.capacity()
                + self.encodings.capacity()
                + self.virtualities.capacity()
                + self.linkage_names.capacity()
                + self.member_offsets.capacity()
                + self.addresses.capacity()
                + self.origin_refs.capacity()
                + self.spec_refs.capacity()
                + self.addr_indices.capacity())
                * 24
            + self.expression_bytes
            + self.member_bit_exprs.capacity() * std::mem::size_of::<(u64, MemberBitExpr)>()
            + (self.subrange_extras.capacity()
                + self.constant_values.capacity()
                + self.type_sigs.capacity()
                + self.def_sigs.capacity()
                + self.strx_names.capacity()
                + self.strx_linkages.capacity())
                * 48
    }
}

/// Options controlling `parse_dwarf_internal`.
#[derive(Debug, Clone, Default)]
pub struct ParseOptions<'a> {
    pub has_file_path: bool,
    pub budgets: DwarfBudgets,
    /// Preloaded companion `.dwo` buffers provided by the host (after an initial discovery call).
    pub companions: Vec<LoadedCompanion<'a>>,
    /// Non-fatal diagnostics collected by the host while reading companion `.dwo` files.
    pub companion_diagnostics: Vec<Diagnostic>,
    /// If the host hit `DWARF_BUDGET_EXCEEDED` while reading companions, record the reason here.
    pub companion_budget_error: Option<String>,
    /// If true, this is the final call (do not return `companion_requests` again).
    pub companions_resolved: bool,
}

#[inline]
fn check_memory_budget_with_live(
    estimated_bytes: usize,
    live_wasm: usize,
    wasm_start_bytes: usize,
    memory_budget: usize,
) -> Result<(), DwarfError> {
    let wasm_growth = live_wasm.saturating_sub(wasm_start_bytes);
    let used = estimated_bytes.max(wasm_growth);
    // WASM pages never shrink. If a reused instance already sits above the
    // default ceiling, allow reusing freed pages without growing further.
    let live_ceiling = memory_budget
        .max(DEFAULT_MAX_MEMORY_BYTES)
        .max(wasm_start_bytes);
    if used > memory_budget || (live_wasm > 0 && live_wasm > live_ceiling) {
        return Err(DwarfError::budget("DWARF memory budget exceeded"));
    }
    Ok(())
}

#[inline]
fn check_memory_budget(
    estimated_bytes: usize,
    wasm_start_bytes: usize,
    memory_budget: usize,
) -> Result<(), DwarfError> {
    check_memory_budget_with_live(
        estimated_bytes,
        wasm_linear_memory_bytes(),
        wasm_start_bytes,
        memory_budget,
    )
}

// Hydration can resolve references from any earlier unit, including across
// companions. If finalization cannot complete, no prefix is known to be sound.
// Keep ELF symbols available, but never publish a partially linked type graph.
fn incomplete_graph(
    inputs: &[InputSource<'_>],
    budget: &str,
    mut diagnostics: Vec<Diagnostic>,
) -> DwarfGraph {
    let mut summary = PartialSummary {
        budget: budget.to_string(),
        loaded_units: 0,
        dropped_units: 0,
        dropped_bytes: 0,
    };
    for input in inputs {
        for name in [".debug_info", ".debug_types"] {
            if let Some(sec) = input.sections.get(name) {
                summary.dropped_units += count_units(&sec.data, 0, sec.data.len());
                summary.dropped_bytes += sec.data.len();
            }
        }
    }
    diagnostics.retain(|d| d.code != "DWARF_PARTIAL");
    if diagnostics.len() >= MAX_DIAGNOSTICS {
        diagnostics.truncate(MAX_DIAGNOSTICS - 1);
    }
    diagnostics.insert(0, Diagnostic::partial(&summary));
    DwarfGraph {
        diagnostics,
        partial: Some(summary),
        ..DwarfGraph::default()
    }
}

/// Fast header + CU-root-DIE pre-scan used when `has_file_path && !companions_resolved`.
/// Avoids parsing & discarding all non-skeleton DIEs of a large primary ELF when `.dwo`
/// companions need to be fetched by the host.
fn discover_companion_requests(
    primary_sections: &HashMap<String, DebugSection<'_>>,
    budgets: &DwarfBudgets,
    primary_cache: &mut AbbrevCache,
    primary_budget: &mut AbbrevBudget,
) -> Vec<CompanionRequest> {
    let (Some(info_sec), Some(abbrev_sec)) = (
        primary_sections.get(".debug_info"),
        primary_sections.get(".debug_abbrev"),
    ) else {
        return Vec::new();
    };
    let str_sec = primary_sections.get(".debug_str");
    let line_str_sec = primary_sections.get(".debug_line_str");
    let str_off_sec = primary_sections.get(".debug_str_offsets");
    let buf: &[u8] = info_sec.data.as_ref();
    let info_end = buf.len();

    let mut abbrev_cache = AbbrevCache::new();
    let mut abbrev_budget = primary_budget.clone();
    let mut table_attempts = 0;
    let mut request_bytes = 0usize;
    let mut temp_interner = StringInterner::new();
    let mut requests = Vec::new();
    let mut total_units = 0usize;
    let mut valid_unit_id = 0usize;
    let mut p = 0usize;

    while p + 4 <= info_end {
        temp_interner.clear();
        total_units += 1;
        if total_units > budgets.units {
            return Vec::new();
        }
        let cu_start = p;
        let raw_len = u32::from_le_bytes(buf[p..p + 4].try_into().unwrap());
        let (header_size, unit_length, offset_size): (usize, u64, u8) = if raw_len == 0xffff_ffff {
            if p + 12 > info_end {
                break;
            }
            let len64 = u64::from_le_bytes(buf[p + 4..p + 12].try_into().unwrap());
            if len64 > ((1u64 << 53) - 1) {
                break;
            }
            (12usize, len64, 8u8)
        } else {
            (4usize, u64::from(raw_len), 4u8)
        };
        if unit_length == 0 {
            break;
        }
        let unit_end_u64 = (cu_start as u64)
            .saturating_add(header_size as u64)
            .saturating_add(unit_length);
        if unit_end_u64 > info_end as u64 {
            p = info_end;
            continue;
        }
        let cu_end = usize::try_from(unit_end_u64).unwrap_or(info_end);
        let unit_slice = &buf[cu_start..cu_end];
        let Ok(unit_header) =
            DebugInfo::new(unit_slice, GimliLE).header_from_offset(DebugInfoOffset(0))
        else {
            p = cu_end;
            continue;
        };
        let version = unit_header.version();
        let addr_size = unit_header.address_size();
        if !(2..=5).contains(&version) || addr_size != 4 {
            p = cu_end;
            continue;
        }
        let abbrev_off = unit_header.debug_abbrev_offset().0;
        if abbrev_cache.get(abbrev_off).is_none() {
            table_attempts += 1;
            match parse_abbreviations_bounded(
                &abbrev_sec.data,
                abbrev_off,
                Some(&mut abbrev_budget),
            ) {
                Ok(ab) => abbrev_cache.insert(abbrev_off, ab),
                Err(err) if err.code == "DWARF_BUDGET_EXCEEDED" => return Vec::new(),
                Err(_) => {
                    p = cu_end;
                    continue;
                }
            }
        }
        let abbrevs = abbrev_cache.get(abbrev_off).unwrap();
        let Ok(mut entries) = unit_header.entries_raw(abbrevs, None) else {
            p = cu_end;
            continue;
        };

        let unit_id = valid_unit_id;
        valid_unit_id += 1;

        let dwo_id = match unit_header.type_() {
            UnitType::Skeleton(id) | UnitType::SplitCompilation(id) => Some(id.0.to_string()),
            _ => None,
        };
        let mut str_offsets_base: u64 = if offset_size == 8 { 16 } else { 8 };
        let mut unit_draft = UnitDraft {
            info: UnitInfo {
                id: unit_id,
                input_index: 0,
                parent_unit_id: None,
                section_base: 0,
                cu_start: cu_start as u64,
                version,
                offset_size,
                addr_size,
                is_type: false,
                dwo_id,
                dwo_name: None,
                source_name: None,
                comp_dir: None,
                addr_base: 0,
                str_base: str_offsets_base,
            },
            dwo_name_index: None,
            comp_dir_index: None,
            has_dwo_ref: false,
        };

        // Read ONLY the root CU DIE (first entry) and skip the rest of the CU!
        if !entries.is_empty()
            && let Ok(Some(abbrev)) = entries.read_abbreviation()
        {
            let _ = read_record_from_entries(
                &mut entries,
                abbrev.attributes(),
                abbrev.tag(),
                0,
                0,
                cu_start as u64,
                unit_id,
                addr_size,
                str_sec,
                line_str_sec,
                &mut unit_draft,
                &mut str_offsets_base,
                &mut temp_interner,
            );
            unit_draft.info.str_base = str_offsets_base;
        }

        if unit_draft.has_dwo_ref {
            if unit_draft.info.dwo_name.as_deref().unwrap_or("").is_empty()
                && let Some(idx) = unit_draft.dwo_name_index
            {
                unit_draft.info.dwo_name = Some(resolve_strx(
                    idx,
                    unit_draft.info.str_base,
                    unit_draft.info.offset_size,
                    str_sec,
                    str_off_sec,
                ));
            }
            if unit_draft.info.comp_dir.as_deref().unwrap_or("").is_empty()
                && let Some(idx) = unit_draft.comp_dir_index
            {
                unit_draft.info.comp_dir = Some(resolve_strx(
                    idx,
                    unit_draft.info.str_base,
                    unit_draft.info.offset_size,
                    str_sec,
                    str_off_sec,
                ));
            }
            request_bytes += unit_draft.string_bytes() + std::mem::size_of::<CompanionRequest>();
            if request_bytes > budgets.memory_bytes {
                // Let the normal CU walk report the budget stop and retain a sound prefix.
                return Vec::new();
            }
            requests.push(CompanionRequest {
                parent_unit_id: unit_id,
                dwo_name: unit_draft.info.dwo_name.unwrap_or_default(),
                comp_dir: unit_draft.info.comp_dir.unwrap_or_default(),
                dwo_id: unit_draft.info.dwo_id,
            });
        }
        p = cu_end;
    }

    // Transfer only a complete working set. After eviction or a malformed table
    // replay from zero so budget stops and diagnostics stay in CU order.
    if requests.is_empty() && table_attempts == abbrev_cache.map.len() {
        *primary_cache = abbrev_cache;
        *primary_budget = abbrev_budget;
    }
    requests
}

#[allow(clippy::too_many_arguments)]
fn read_unit_attributes(
    unit_header: &UnitHeader<EndianSlice<'_, GimliLE>>,
    abbrevs: &Abbreviations,
    attr_offset: UnitOffset<usize>,
    tag: DwTag,
    input_idx: usize,
    section_base: u64,
    cu_start: u64,
    unit_id: usize,
    addr_size: u8,
    str_sec: Option<&DebugSection<'_>>,
    line_str_sec: Option<&DebugSection<'_>>,
    unit_draft: &mut UnitDraft,
    str_offsets_base: &mut u64,
    interner: &mut StringInterner,
) -> Result<ParsedDie, (bool, String)> {
    let mut entries = unit_header
        .entries_raw(abbrevs, Some(attr_offset))
        .map_err(|e| (matches!(e, gimli::Error::UnknownForm(_)), e.to_string()))?;
    let abbrev = entries
        .read_abbreviation()
        .map_err(|e| (false, e.to_string()))?
        .ok_or_else(|| (false, "unknown abbrev code".to_string()))?;
    read_record_from_entries(
        &mut entries,
        abbrev.attributes(),
        tag,
        input_idx,
        section_base,
        cu_start,
        unit_id,
        addr_size,
        str_sec,
        line_str_sec,
        unit_draft,
        str_offsets_base,
        interner,
    )
}

/// Parses DWARF debug information from an ELF32 LE buffer using `gimli`.
pub fn parse_dwarf_internal<'a>(
    elf: &'a [u8],
    options: &ParseOptions<'a>,
) -> Result<DwarfGraph, DwarfError> {
    let budgets = options.budgets;
    let wasm_start_bytes = wasm_linear_memory_bytes();
    let mut diagnostics: Vec<Diagnostic> = Vec::new();
    let mut section_budget = SectionBudget {
        decoded: 0,
        max: budgets.section_bytes,
    };

    let primary_sections = read_debug_sections(elf, &mut diagnostics, &mut section_budget)?;
    if !primary_sections.contains_key(".debug_info")
        || !primary_sections.contains_key(".debug_abbrev")
    {
        diagnostics.push(Diagnostic::simple(
            "DWARF_MISSING",
            "sections",
            "Required DWARF sections are unavailable",
        ));
        return Ok(DwarfGraph {
            diagnostics,
            ..DwarfGraph::default()
        });
    }

    let mut abbrev_cache = AbbrevCache::new();
    let mut abbrev_budget = AbbrevBudget {
        abbrevs: 0,
        attrs: 0,
        max_abbrevs: budgets.abbrevs,
        max_attrs: budgets.attrs,
    };
    // Fast skeleton pre-scan for split DWARF before allocating any full DIE graph.
    if options.has_file_path && !options.companions_resolved {
        let requests = discover_companion_requests(
            &primary_sections,
            &budgets,
            &mut abbrev_cache,
            &mut abbrev_budget,
        );
        if !requests.is_empty() {
            return Ok(DwarfGraph {
                companion_requests: requests,
                diagnostics,
                ..DwarfGraph::default()
            });
        }
    }

    let mut inputs: Vec<InputSource<'a>> = vec![InputSource {
        sections: primary_sections,
        parent_unit_id: None,
        valid: true,
    }];

    let mut companion_map: HashMap<usize, Vec<&LoadedCompanion<'a>>> = HashMap::new();
    for comp in &options.companions {
        companion_map
            .entry(comp.parent_unit_id)
            .or_default()
            .push(comp);
    }

    let mut builder = GraphBuilder::new();
    let mut signatures: HashMap<String, u64> = HashMap::new();
    let mut units: Vec<UnitDraft> = Vec::new();
    let mut skipped_offsets: Vec<u64> = Vec::new();
    let mut cu_spans: Vec<CuSpan> = Vec::new();
    let mut unit_strings = 0usize;
    let scratch_bytes = |skipped: &Vec<u64>, spans: &Vec<CuSpan>| {
        skipped.capacity() * 8 + spans.capacity() * std::mem::size_of::<CuSpan>()
    };
    let check_first_pass =
        |builder: &GraphBuilder, unit_capacity: usize, strings: usize, scratch: usize| {
            check_memory_budget(
                builder.estimated_bytes()
                    + unit_capacity * std::mem::size_of::<UnitDraft>()
                    + strings
                    + scratch,
                wasm_start_bytes,
                budgets.memory_bytes,
            )
        };

    let mut total_units: usize = 0;
    let mut total_dies: usize = 0;
    let mut partial_stop: Option<(String, usize, Option<&'static str>, usize)> = None;
    let mut companion_requests: Vec<CompanionRequest> = Vec::new();
    let mut loaded_companion_paths: HashSet<String> = HashSet::new();

    let mut section_base: u64 = 0;
    let mut pos_input: usize = 0;
    let mut pos_section: Option<&'static str> = None;
    let mut pos_offset: usize = 0;
    let mut journal: Option<UnitJournal> = None;

    let parse_res: Result<(), DwarfError> = (|| {
        let mut input_idx = 0usize;
        while input_idx < inputs.len() {
            for section_name in [".debug_info", ".debug_types"] {
                let has_both = inputs[input_idx].sections.contains_key(section_name)
                    && inputs[input_idx].sections.contains_key(".debug_abbrev");
                if !has_both {
                    continue;
                }
                let input_ref = &inputs[input_idx];
                let section = input_ref.sections.get(section_name).unwrap();
                let abbrev_sec = input_ref.sections.get(".debug_abbrev").unwrap();
                let str_sec = input_ref.sections.get(".debug_str");
                let line_str_sec = input_ref.sections.get(".debug_line_str");
                let buf: &[u8] = section.data.as_ref();
                let info_end = buf.len();
                let parent_unit_id = input_ref.parent_unit_id;
                let parent_addr_base = parent_unit_id
                    .and_then(|pid| units.get(pid))
                    .map_or(0, |u| u.info.addr_base);

                if input_idx != 0 || section_name != ".debug_info" {
                    abbrev_cache.clear();
                }
                let mut p: usize = 0;
                while p + 4 <= info_end {
                    pos_input = input_idx;
                    pos_section = Some(section_name);
                    pos_offset = p;

                    total_units += 1;
                    if total_units > budgets.units {
                        return Err(DwarfError::budget("DWARF compilation unit budget exceeded"));
                    }
                    check_first_pass(
                        &builder,
                        units.capacity(),
                        unit_strings,
                        scratch_bytes(&skipped_offsets, &cu_spans),
                    )?;

                    let cu_start = p;
                    journal = Some(UnitJournal {
                        strings: builder.interner.checkpoint(),
                        units: units.len(),
                        dies: builder.dies.len(),
                        edges: builder.edges.len(),
                        variables: builder.variable_offsets.len(),
                        subprograms: builder.subprogram_offsets.len(),
                        skipped: skipped_offsets.len(),
                        spans: cu_spans.len(),
                        signature: None,
                    });

                    let raw_len = u32::from_le_bytes(buf[p..p + 4].try_into().unwrap());
                    let (header_size, unit_length, offset_size): (usize, u64, u8) =
                        if raw_len == 0xffff_ffff {
                            if p + 12 > info_end {
                                append_diagnostic(
                                    &mut diagnostics,
                                    Diagnostic::simple(
                                        "DWARF_CU_INVALID",
                                        "header",
                                        "Truncated DWARF64 header",
                                    )
                                    .with_offset(cu_start as u64),
                                )?;
                                break;
                            }
                            let len64 = u64::from_le_bytes(buf[p + 4..p + 12].try_into().unwrap());
                            if len64 > ((1u64 << 53) - 1) {
                                append_diagnostic(
                                    &mut diagnostics,
                                    Diagnostic::simple(
                                        "DWARF_CU_INVALID",
                                        "header",
                                        "Oversized DWARF64 unit",
                                    )
                                    .with_offset((p + 12) as u64),
                                )?;
                                break;
                            }
                            (12usize, len64, 8u8)
                        } else {
                            (4usize, u64::from(raw_len), 4u8)
                        };

                    if unit_length == 0 {
                        append_diagnostic(
                            &mut diagnostics,
                            Diagnostic::simple(
                                "DWARF_UNSUPPORTED",
                                "header",
                                "Unsupported DWARF unit length",
                            )
                            .with_offset(cu_start as u64),
                        )?;
                        break;
                    }

                    let unit_end_u64 = (cu_start as u64)
                        .saturating_add(header_size as u64)
                        .saturating_add(unit_length);
                    let is_truncated_unit = unit_end_u64 > info_end as u64;
                    let cu_end =
                        usize::try_from(unit_end_u64.min(info_end as u64)).unwrap_or(info_end);

                    if is_truncated_unit {
                        append_diagnostic(
                            &mut diagnostics,
                            Diagnostic::simple(
                                "DWARF_CU_INVALID",
                                "header",
                                "Truncated DWARF unit",
                            )
                            .with_offset((cu_start + header_size) as u64),
                        )?;
                        p = cu_end;
                        journal = None;
                        continue;
                    }

                    let unit_slice = &buf[cu_start..cu_end];
                    let header_res = if section_name == ".debug_types" {
                        DebugTypes::new(unit_slice, GimliLE)
                            .units()
                            .next()
                            .and_then(|opt| {
                                opt.ok_or(gimli::Error::UnexpectedEof(gimli::ReaderOffsetId(0)))
                            })
                    } else {
                        DebugInfo::new(unit_slice, GimliLE).header_from_offset(DebugInfoOffset(0))
                    };

                    let unit_header = match header_res {
                        Ok(hdr) => hdr,
                        Err(e) => {
                            append_diagnostic(
                                &mut diagnostics,
                                Diagnostic::simple("DWARF_CU_INVALID", "header", e.to_string())
                                    .with_offset((cu_start + header_size) as u64),
                            )?;
                            p = cu_end;
                            journal = None;
                            continue;
                        }
                    };

                    let version = unit_header.version();
                    if !(2..=5).contains(&version) {
                        append_diagnostic(
                            &mut diagnostics,
                            Diagnostic::simple(
                                "DWARF_CU_INVALID",
                                "header",
                                format!("Unsupported DWARF version {version}"),
                            )
                            .with_offset((cu_start + header_size) as u64),
                        )?;
                        p = cu_end;
                        journal = None;
                        continue;
                    }

                    let addr_size = unit_header.address_size();
                    if addr_size != 4 {
                        append_diagnostic(
                            &mut diagnostics,
                            Diagnostic::simple(
                                "DWARF_CU_INVALID",
                                "header",
                                format!("ELF32 DWARF address size must be 4, got {addr_size}"),
                            )
                            .with_offset((cu_start + header_size) as u64),
                        )?;
                        p = cu_end;
                        journal = None;
                        continue;
                    }
                    let abbrev_off = unit_header.debug_abbrev_offset().0;
                    if abbrev_cache.get(abbrev_off).is_none() {
                        match parse_abbreviations_bounded(
                            &abbrev_sec.data,
                            abbrev_off,
                            Some(&mut abbrev_budget),
                        ) {
                            Ok(ab) => abbrev_cache.insert(abbrev_off, ab),
                            Err(err) if err.code == "DWARF_BUDGET_EXCEEDED" => return Err(err),
                            Err(err) => {
                                append_diagnostic(
                                    &mut diagnostics,
                                    Diagnostic::simple("DWARF_CU_INVALID", "header", err.message)
                                        .with_offset((cu_start + header_size) as u64),
                                )?;
                                p = cu_end;
                                journal = None;
                                continue;
                            }
                        }
                    }
                    let abbrevs = abbrev_cache.get(abbrev_off).unwrap();

                    let mut entries = match unit_header.entries_raw(abbrevs, None) {
                        Ok(entries) => entries,
                        Err(e) => {
                            append_diagnostic(
                                &mut diagnostics,
                                Diagnostic::simple("DWARF_CU_INVALID", "header", e.to_string())
                                    .with_offset((cu_start + header_size) as u64),
                            )?;
                            p = cu_end;
                            journal = None;
                            continue;
                        }
                    };

                    let unit_id = units.len();
                    let mut is_type = false;
                    let mut dwo_id: Option<String> = None;

                    match unit_header.type_() {
                        UnitType::Compilation | UnitType::Partial => {}
                        UnitType::Type {
                            type_signature,
                            type_offset,
                        }
                        | UnitType::SplitType {
                            type_signature,
                            type_offset,
                        } => {
                            is_type = true;
                            let sig = format_sig8_le(type_signature.0);
                            let target = section_base + cu_start as u64 + type_offset.0 as u64;
                            if !signatures.contains_key(&sig) {
                                if let Some(ref mut j) = journal {
                                    j.signature = Some(sig.clone());
                                }
                                signatures.insert(sig, target);
                            }
                        }
                        UnitType::Skeleton(id) | UnitType::SplitCompilation(id) => {
                            dwo_id = Some(id.0.to_string());
                        }
                    }

                    let initial_str_offsets_base: u64 = if parent_unit_id.is_some() && version < 5 {
                        0
                    } else if offset_size == 8 {
                        16
                    } else {
                        8
                    };
                    let mut str_offsets_base = initial_str_offsets_base;

                    units.push(UnitDraft {
                        info: UnitInfo {
                            id: unit_id,
                            input_index: input_idx,
                            parent_unit_id,
                            section_base,
                            cu_start: cu_start as u64,
                            version,
                            offset_size,
                            addr_size,
                            is_type,
                            dwo_id,
                            dwo_name: None,
                            source_name: None,
                            comp_dir: None,
                            addr_base: parent_addr_base,
                            str_base: str_offsets_base,
                        },
                        dwo_name_index: None,
                        comp_dir_index: None,
                        has_dwo_ref: false,
                    });

                    let cu_skipped_start = skipped_offsets.len();
                    let mut parent_stack: Vec<ParentFrame> = Vec::new();
                    let mut attr_error: Option<(bool, String, u64)> = None;

                    while !entries.is_empty() {
                        total_dies += 1;
                        if total_dies > budgets.dies {
                            return Err(DwarfError::budget("DWARF DIE budget exceeded"));
                        }
                        if (total_dies & 1023) == 0 {
                            check_first_pass(
                                &builder,
                                units.capacity(),
                                unit_strings + units[unit_id].string_bytes(),
                                scratch_bytes(&skipped_offsets, &cu_spans),
                            )?;
                        }
                        let die_unit_offset = entries.next_offset();
                        let die_off = section_base + cu_start as u64 + die_unit_offset.0 as u64;

                        let abbrev_opt = match entries.read_abbreviation() {
                            Ok(a) => a,
                            Err(e) => {
                                attr_error = Some((
                                    false,
                                    format!("unknown abbrev code: {e}"),
                                    (cu_start + die_unit_offset.0) as u64,
                                ));
                                break;
                            }
                        };
                        let Some(abbrev) = abbrev_opt else {
                            parent_stack.pop();
                            continue;
                        };

                        let tag = abbrev.tag();
                        let has_children = abbrev.has_children();
                        let parent_info = parent_stack.last();
                        let skip_local = parent_info
                            .is_some_and(|pf| pf.in_subprogram && is_local_scope(pf.tag))
                            && is_local_tag(tag.0)
                            && !abbrev
                                .attributes()
                                .iter()
                                .any(|a| is_unit_attribute(a.name().0));

                        let mut kept_rec: Option<ParsedDie> = None;
                        if skip_local {
                            let mut keep = false;
                            let mut failed: Option<(bool, String)> = None;
                            for spec in abbrev.attributes() {
                                match entries.read_attribute(*spec) {
                                    Ok(attr) => {
                                        if matches!(attr.value(), AttributeValue::DebugTypesRef(_))
                                        {
                                            keep = true;
                                        }
                                        if attr.name() == DwAt(0x02) {
                                            let blk = match attr.value() {
                                                AttributeValue::Exprloc(e) => Some(e.0.slice()),
                                                AttributeValue::Block(b) => Some(b.slice()),
                                                _ => None,
                                            };
                                            if blk
                                                .is_some_and(|b| has_static_location(b, addr_size))
                                            {
                                                keep = true;
                                            }
                                        }
                                    }
                                    Err(e) => {
                                        let unsup = matches!(e, gimli::Error::UnknownForm(_));
                                        failed = Some((
                                            unsup,
                                            if unsup {
                                                format!("unknown DWARF form: {e}")
                                            } else {
                                                e.to_string()
                                            },
                                        ));
                                        break;
                                    }
                                }
                            }
                            if let Some((unsup, msg)) = failed {
                                attr_error =
                                    Some((unsup, msg, (cu_start + die_unit_offset.0) as u64));
                                break;
                            }
                            if keep {
                                let unit_draft = &mut units[unit_id];
                                match read_unit_attributes(
                                    &unit_header,
                                    abbrevs,
                                    die_unit_offset,
                                    tag,
                                    input_idx,
                                    section_base,
                                    cu_start as u64,
                                    unit_id,
                                    addr_size,
                                    str_sec,
                                    line_str_sec,
                                    unit_draft,
                                    &mut str_offsets_base,
                                    &mut builder.interner,
                                ) {
                                    Ok(rec) => kept_rec = Some(rec),
                                    Err((unsup, msg)) => {
                                        attr_error = Some((
                                            unsup,
                                            msg,
                                            (cu_start + die_unit_offset.0) as u64,
                                        ));
                                        break;
                                    }
                                }
                            }
                        } else {
                            let unit_draft = &mut units[unit_id];
                            match read_record_from_entries(
                                &mut entries,
                                abbrev.attributes(),
                                tag,
                                input_idx,
                                section_base,
                                cu_start as u64,
                                unit_id,
                                addr_size,
                                str_sec,
                                line_str_sec,
                                unit_draft,
                                &mut str_offsets_base,
                                &mut builder.interner,
                            ) {
                                Ok(rec) => kept_rec = Some(rec),
                                Err((unsup, msg)) => {
                                    // Preserve malformed retained child row in children/parentOf
                                    // for conservative layout budgets (matches test/dwarf-parse.test.js).
                                    if let Some(pf) = parent_stack.last() {
                                        builder.edges.push((pf.die_off, die_off));
                                    }
                                    attr_error =
                                        Some((unsup, msg, (cu_start + die_unit_offset.0) as u64));
                                    break;
                                }
                            }
                        }

                        units[unit_id].info.str_base = str_offsets_base;

                        let materialized = if let Some(rec) = kept_rec {
                            // Materialize any deferred skipped ancestors on parent_stack.
                            let mut first = parent_stack.len();
                            while first > 0 && !parent_stack[first - 1].materialized {
                                first -= 1;
                            }
                            for idx in first..parent_stack.len() {
                                let frame_die_off = parent_stack[idx].die_off;
                                let frame_unit_offset = parent_stack[idx].unit_offset;
                                let frame_tag = parent_stack[idx].tag;
                                let frame_base = parent_stack[idx].base;
                                let mut dummy_base = frame_base;
                                let unit_draft = &mut units[unit_id];
                                if let Ok(anc) = read_unit_attributes(
                                    &unit_header,
                                    abbrevs,
                                    frame_unit_offset,
                                    DwTag(frame_tag),
                                    input_idx,
                                    section_base,
                                    cu_start as u64,
                                    unit_id,
                                    addr_size,
                                    str_sec,
                                    line_str_sec,
                                    unit_draft,
                                    &mut dummy_base,
                                    &mut builder.interner,
                                ) {
                                    let anc_parent = if idx > 0 {
                                        Some(parent_stack[idx - 1].die_off)
                                    } else {
                                        None
                                    };
                                    builder.store_die(frame_die_off, anc, anc_parent, frame_base);
                                    parent_stack[idx].materialized = true;
                                }
                            }
                            let parent_off = parent_stack.last().map(|pf| pf.die_off);
                            builder.store_die(die_off, rec, parent_off, str_offsets_base);
                            true
                        } else {
                            skipped_offsets.push(die_off);
                            false
                        };

                        if has_children {
                            let in_subprogram = if tag.0 == DW_TAG_SUBPROGRAM {
                                true
                            } else if is_type_container_tag(tag.0) {
                                false
                            } else {
                                parent_stack.last().is_some_and(|pf| pf.in_subprogram)
                            };
                            parent_stack.push(ParentFrame {
                                die_off,
                                unit_offset: die_unit_offset,
                                tag: tag.0,
                                base: str_offsets_base,
                                in_subprogram,
                                materialized,
                            });
                        }
                    }

                    if let Some((is_unsup, msg, err_off)) = attr_error {
                        append_diagnostic(
                            &mut diagnostics,
                            Diagnostic::simple(
                                if is_unsup {
                                    "DWARF_UNSUPPORTED"
                                } else {
                                    "DWARF_CU_INVALID"
                                },
                                "attributes",
                                msg,
                            )
                            .with_offset(err_off),
                        )?;
                    }

                    // Only record CuSpan if this CU actually skipped at least one local DIE.
                    if skipped_offsets.len() > cu_skipped_start {
                        cu_spans.push(CuSpan {
                            input_idx,
                            section_name,
                            section_base,
                            cu_start,
                            cu_end,
                            abbrev_off,
                            unit_id,
                            addr_size,
                            initial_str_offsets_base,
                            die_start_off: section_base + cu_start as u64,
                            die_end_off: section_base + cu_end as u64,
                        });
                    }

                    unit_strings += units[unit_id].string_bytes();
                    check_first_pass(
                        &builder,
                        units.capacity(),
                        unit_strings,
                        scratch_bytes(&skipped_offsets, &cu_spans),
                    )?;
                    p = cu_end;
                    journal = None;
                }
                journal = None;
                section_base += info_end as u64 + 1;
            }

            pos_section = None;

            // Handle split-DWARF skeleton units belonging to `input_idx`.
            let str_sec = inputs[input_idx].sections.get(".debug_str");
            let str_off_sec = inputs[input_idx].sections.get(".debug_str_offsets");
            let mut dwo_units: Vec<usize> = Vec::new();
            let unit_capacity = units.capacity();
            for (uid, u) in units.iter_mut().enumerate() {
                if u.info.input_index != input_idx || !u.has_dwo_ref {
                    continue;
                }
                let before = u.string_bytes();
                if u.info.dwo_name.as_deref().unwrap_or("").is_empty()
                    && let Some(idx) = u.dwo_name_index
                {
                    u.info.dwo_name = Some(resolve_strx(
                        idx,
                        u.info.str_base,
                        u.info.offset_size,
                        str_sec,
                        str_off_sec,
                    ));
                }
                if u.info.comp_dir.as_deref().unwrap_or("").is_empty()
                    && let Some(idx) = u.comp_dir_index
                {
                    u.info.comp_dir = Some(resolve_strx(
                        idx,
                        u.info.str_base,
                        u.info.offset_size,
                        str_sec,
                        str_off_sec,
                    ));
                }
                unit_strings = unit_strings
                    .saturating_sub(before)
                    .saturating_add(u.string_bytes());
                check_first_pass(
                    &builder,
                    unit_capacity,
                    unit_strings,
                    scratch_bytes(&skipped_offsets, &cu_spans),
                )?;
                dwo_units.push(uid);
            }

            if !dwo_units.is_empty() {
                if !options.has_file_path {
                    for _ in dwo_units {
                        append_diagnostic(
                            &mut diagnostics,
                            Diagnostic::simple(
                                "DWARF_COMPANION_MISSING",
                                "sections",
                                "Split DWARF requires the ELF path and its matching .dwo file",
                            ),
                        )?;
                    }
                } else if !options.companions_resolved {
                    for uid in dwo_units {
                        let u = &units[uid].info;
                        companion_requests.push(CompanionRequest {
                            parent_unit_id: uid,
                            dwo_name: u.dwo_name.clone().unwrap_or_default(),
                            comp_dir: u.comp_dir.clone().unwrap_or_default(),
                            dwo_id: u.dwo_id.clone(),
                        });
                    }
                } else if input_idx == 0 {
                    for diag in &options.companion_diagnostics {
                        append_diagnostic(&mut diagnostics, diag.clone())?;
                    }
                    if let Some(ref reason) = options.companion_budget_error {
                        return Err(DwarfError::budget(reason.clone()));
                    }
                    for uid in dwo_units {
                        if let Some(loaded_list) = companion_map.get(&uid) {
                            for comp in loaded_list {
                                if !loaded_companion_paths.insert(comp.path.clone()) {
                                    continue;
                                }
                                if inputs.len() >= 33 {
                                    append_diagnostic(
                                        &mut diagnostics,
                                        Diagnostic::simple(
                                            "DWARF_COMPANION_MISSING",
                                            "sections",
                                            "Split DWARF companion count exceeds 32",
                                        ),
                                    )?;
                                    continue;
                                }
                                let comp_sections = read_debug_sections(
                                    comp.bytes,
                                    &mut diagnostics,
                                    &mut section_budget,
                                )?;
                                inputs.push(InputSource {
                                    sections: comp_sections,
                                    parent_unit_id: Some(uid),
                                    valid: false,
                                });
                            }
                        }
                    }
                }
            }

            input_idx += 1;
        }
        Ok(())
    })();

    if !companion_requests.is_empty() && !options.companions_resolved {
        return Ok(DwarfGraph {
            companion_requests,
            diagnostics,
            ..DwarfGraph::default()
        });
    }

    if let Err(err) = parse_res {
        if err.code != "DWARF_BUDGET_EXCEEDED" {
            return Err(err);
        }
        // Atomic rollback of the in-progress unit.
        if let Some(j) = journal.take() {
            builder.rollback_unit(&j);
            units.truncate(j.units);
            units.shrink_to_fit();
            unit_strings = units.iter().map(UnitDraft::string_bytes).sum();
            skipped_offsets.truncate(j.skipped);
            skipped_offsets.shrink_to_fit();
            cu_spans.truncate(j.spans);
            cu_spans.shrink_to_fit();
            if let Some(sig) = j.signature {
                signatures.remove(&sig);
            }
        }
        partial_stop = Some((err.message, pos_input, pos_section, pos_offset));
    }

    // WASM pages never shrink. After a CU rollback allow reuse of existing
    // pages, but do not let the high-water mark grow further past the ceiling.
    let post_start = wasm_linear_memory_bytes();
    let growth_base = if partial_stop.is_some() {
        post_start
    } else {
        wasm_start_bytes
    };
    let exceeds_budget = |estimate: usize| {
        let live = wasm_linear_memory_bytes();
        estimate > budgets.memory_bytes
            || live > DEFAULT_MAX_MEMORY_BYTES.max(post_start)
            || live.saturating_sub(growth_base) > budgets.memory_bytes
    };

    let unit_storage = units.capacity() * std::mem::size_of::<UnitDraft>();
    let post_exceeded = |estimate: usize| exceeds_budget(estimate + unit_storage + unit_strings);

    // Targeted CU hydration: if any retained DIE references a skipped local offset
    // (including cross-CU DW_FORM_ref_addr, split DWARF, or transitive/cyclic chains),
    // re-walk ONLY the affected CU(s) to materialize the needed targets + ancestor chains
    // instead of re-parsing the entire binary with `retain_locals = true`.
    if !skipped_offsets.is_empty() && !cu_spans.is_empty() {
        // Deferred ancestors may already have been materialized. The first
        // pass emits DIEs in offset order (ancestors before their children).
        // Remove those offsets in a linear merge instead of copying every
        // retained DIE into a second full-graph HashSet.
        let mut cursor = 0;
        skipped_offsets.retain(|&off| {
            while cursor < builder.dies.len() && builder.dies[cursor].0 < off {
                cursor += 1;
            }
            builder.dies.get(cursor).is_none_or(|d| d.0 != off)
        });
        let scratch = scratch_bytes(&skipped_offsets, &cu_spans);
        let mut needed = HashSet::new();
        let refs = builder
            .dies
            .iter()
            .filter_map(|(_, d)| d.type_ref_opt())
            .chain(builder.origin_refs.values().copied())
            .chain(builder.spec_refs.values().copied())
            .chain(
                builder
                    .type_sigs
                    .values()
                    .chain(builder.def_sigs.values())
                    .filter_map(|sig| signatures.get(sig).copied()),
            );
        for r in refs {
            if skipped_offsets.binary_search(&r).is_ok()
                && needed.insert(r)
                && needed.len() % 128 == 0
                && post_exceeded(builder.estimated_bytes() + scratch + needed.capacity() * 16)
            {
                return Ok(incomplete_graph(&inputs, "memory", diagnostics));
            }
        }

        if !needed.is_empty() {
            let mut present = HashSet::new();
            abbrev_cache.clear();
            let mut cached_input_idx: Option<usize> = None;

            for _round in 0..MAX_HYDRATION_ROUNDS {
                if needed.is_empty() {
                    break;
                }
                if post_exceeded(
                    builder.estimated_bytes()
                        + scratch
                        + needed.capacity() * 24
                        + present.capacity() * 16,
                ) {
                    return Ok(incomplete_graph(&inputs, "memory", diagnostics));
                }
                let mut targets: Vec<u64> = needed.into_iter().collect();
                targets.sort_unstable();
                let mut next_needed = HashSet::new();
                let mut remaining_targets = targets.as_slice();
                while let Some(&first) = remaining_targets.first() {
                    let pos = cu_spans.partition_point(|s| s.die_start_off <= first);
                    if pos == 0 || first >= cu_spans[pos - 1].die_end_off {
                        return Ok(incomplete_graph(&inputs, "hydration", diagnostics));
                    }
                    let span = cu_spans[pos - 1];
                    let n = remaining_targets.partition_point(|&r| r < span.die_end_off);
                    let (target_set, rest) = remaining_targets.split_at(n);
                    remaining_targets = rest;
                    let over_budget =
                        |builder: &GraphBuilder, present: &HashSet<u64>, next: &HashSet<u64>| {
                            post_exceeded(
                                builder.estimated_bytes()
                                    + scratch
                                    + targets.capacity() * 8
                                    + (present.capacity() + next.capacity()) * 16,
                            )
                        };
                    if over_budget(&builder, &present, &next_needed) {
                        return Ok(incomplete_graph(&inputs, "memory", diagnostics));
                    }
                    if cached_input_idx != Some(span.input_idx) {
                        abbrev_cache.clear();
                        cached_input_idx = Some(span.input_idx);
                    }
                    let input_ref = &inputs[span.input_idx];
                    let Some(section) = input_ref.sections.get(span.section_name) else {
                        return Ok(incomplete_graph(&inputs, "hydration", diagnostics));
                    };
                    let Some(abbrev_sec) = input_ref.sections.get(".debug_abbrev") else {
                        return Ok(incomplete_graph(&inputs, "hydration", diagnostics));
                    };
                    let str_sec = input_ref.sections.get(".debug_str");
                    let line_str_sec = input_ref.sections.get(".debug_line_str");
                    if abbrev_cache.get(span.abbrev_off).is_none() {
                        match parse_abbreviations_bounded(&abbrev_sec.data, span.abbrev_off, None) {
                            Ok(ab) => abbrev_cache.insert(span.abbrev_off, ab),
                            Err(_) => {
                                return Ok(incomplete_graph(&inputs, "hydration", diagnostics));
                            }
                        }
                    }
                    let abbrevs = abbrev_cache.get(span.abbrev_off).unwrap();
                    let unit_slice = &section.data[span.cu_start..span.cu_end];
                    let header_res = if span.section_name == ".debug_types" {
                        DebugTypes::new(unit_slice, GimliLE)
                            .units()
                            .next()
                            .and_then(|opt| {
                                opt.ok_or(gimli::Error::UnexpectedEof(gimli::ReaderOffsetId(0)))
                            })
                    } else {
                        DebugInfo::new(unit_slice, GimliLE).header_from_offset(DebugInfoOffset(0))
                    };
                    let Ok(unit_header) = header_res else {
                        return Ok(incomplete_graph(&inputs, "hydration", diagnostics));
                    };
                    let Ok(mut entries) = unit_header.entries_raw(abbrevs, None) else {
                        return Ok(incomplete_graph(&inputs, "hydration", diagnostics));
                    };

                    let mut str_offsets_base = span.initial_str_offsets_base;
                    let mut parent_stack: Vec<ParentFrame> = Vec::new();
                    let mut remaining = target_set.len();

                    let collect_new_refs =
                        |rec: &ParsedDie,
                         present: &HashSet<u64>,
                         skipped: &[u64],
                         sigs: &HashMap<String, u64>,
                         out: &mut HashSet<u64>| {
                            let refs = [
                                rec.compact.type_ref_opt(),
                                rec.origin_ref,
                                rec.spec_ref,
                                rec.type_signature
                                    .as_deref()
                                    .and_then(|s| sigs.get(s).copied()),
                                rec.definition_signature
                                    .as_deref()
                                    .and_then(|s| sigs.get(s).copied()),
                            ];
                            for r in refs.into_iter().flatten() {
                                if !present.contains(&r) && skipped.binary_search(&r).is_ok() {
                                    out.insert(r);
                                }
                            }
                        };

                    while !entries.is_empty() && remaining > 0 {
                        let die_unit_offset = entries.next_offset();
                        let die_off =
                            span.section_base + span.cu_start as u64 + die_unit_offset.0 as u64;
                        let Ok(abbrev_opt) = entries.read_abbreviation() else {
                            break;
                        };
                        let Some(abbrev) = abbrev_opt else {
                            parent_stack.pop();
                            continue;
                        };
                        let tag = abbrev.tag();
                        let has_children = abbrev.has_children();

                        let want = target_set.binary_search(&die_off).is_ok();
                        let is_root_unit = parent_stack.is_empty() && is_unit_tag(tag.0);

                        if want {
                            let unit_draft = &mut units[span.unit_id];
                            let Ok(rec) = read_record_from_entries(
                                &mut entries,
                                abbrev.attributes(),
                                tag,
                                span.input_idx,
                                span.section_base,
                                span.cu_start as u64,
                                span.unit_id,
                                span.addr_size,
                                str_sec,
                                line_str_sec,
                                unit_draft,
                                &mut str_offsets_base,
                                &mut builder.interner,
                            ) else {
                                break;
                            };

                            // Materialize any unmaterialized ancestors on parent_stack.
                            let mut first = parent_stack.len();
                            while first > 0 && !parent_stack[first - 1].materialized {
                                first -= 1;
                            }
                            for idx in first..parent_stack.len() {
                                let frame_die_off = parent_stack[idx].die_off;
                                if present.contains(&frame_die_off) {
                                    parent_stack[idx].materialized = true;
                                    continue;
                                }
                                let frame_unit_offset = parent_stack[idx].unit_offset;
                                let frame_tag = parent_stack[idx].tag;
                                let frame_base = parent_stack[idx].base;
                                let mut dummy_base = frame_base;
                                let unit_draft = &mut units[span.unit_id];
                                if let Ok(anc) = read_unit_attributes(
                                    &unit_header,
                                    abbrevs,
                                    frame_unit_offset,
                                    DwTag(frame_tag),
                                    span.input_idx,
                                    span.section_base,
                                    span.cu_start as u64,
                                    span.unit_id,
                                    span.addr_size,
                                    str_sec,
                                    line_str_sec,
                                    unit_draft,
                                    &mut dummy_base,
                                    &mut builder.interner,
                                ) {
                                    present.insert(frame_die_off);
                                    collect_new_refs(
                                        &anc,
                                        &present,
                                        &skipped_offsets,
                                        &signatures,
                                        &mut next_needed,
                                    );
                                    let anc_parent = if idx > 0 {
                                        Some(parent_stack[idx - 1].die_off)
                                    } else {
                                        None
                                    };
                                    builder.store_die(frame_die_off, anc, anc_parent, frame_base);
                                    parent_stack[idx].materialized = true;
                                } else {
                                    return Ok(incomplete_graph(&inputs, "hydration", diagnostics));
                                }
                            }

                            present.insert(die_off);
                            collect_new_refs(
                                &rec,
                                &present,
                                &skipped_offsets,
                                &signatures,
                                &mut next_needed,
                            );
                            let parent_off = parent_stack.last().map(|pf| pf.die_off);
                            builder.store_die(die_off, rec, parent_off, str_offsets_base);
                            remaining -= 1;
                            if remaining % 128 == 0 && over_budget(&builder, &present, &next_needed)
                            {
                                return Ok(incomplete_graph(&inputs, "memory", diagnostics));
                            }
                        } else {
                            // Fast skip attributes (capturing DW_AT_str_offsets_base on CU root).
                            let mut ok = true;
                            for spec in abbrev.attributes() {
                                match entries.read_attribute(*spec) {
                                    Ok(attr) => {
                                        if is_root_unit && attr.name() == DwAt(0x72) {
                                            if let Some(v) = attr_as_u64(&attr.value()) {
                                                str_offsets_base = v;
                                            }
                                        }
                                    }
                                    Err(_) => {
                                        ok = false;
                                        break;
                                    }
                                }
                            }
                            if !ok {
                                break;
                            }
                        }

                        if has_children {
                            let in_subprogram = if tag.0 == DW_TAG_SUBPROGRAM {
                                true
                            } else if is_type_container_tag(tag.0) {
                                false
                            } else {
                                parent_stack.last().is_some_and(|pf| pf.in_subprogram)
                            };
                            parent_stack.push(ParentFrame {
                                die_off,
                                unit_offset: die_unit_offset,
                                tag: tag.0,
                                base: str_offsets_base,
                                in_subprogram,
                                materialized: present.contains(&die_off)
                                    || skipped_offsets.binary_search(&die_off).is_err(),
                            });
                        }
                    }
                    if remaining != 0 {
                        return Ok(incomplete_graph(&inputs, "hydration", diagnostics));
                    }
                }
                // References to targets in a later span may now be resolved.
                next_needed.retain(|r| !present.contains(r));
                needed = next_needed;
            }
            if !needed.is_empty() {
                return Ok(incomplete_graph(&inputs, "hydration", diagnostics));
            }
        }
    }
    drop(skipped_offsets);
    drop(cu_spans);
    drop(abbrev_cache);

    // Build DWARF_PARTIAL summary if parsing stopped at a budget.
    let partial = if let Some((reason, stop_input, stop_section, stop_offset)) = partial_stop {
        let order = [".debug_info", ".debug_types"];
        let mut dropped_units = 0usize;
        let mut dropped_bytes = 0usize;
        for (idx, inp) in inputs.iter().enumerate().skip(stop_input) {
            for name in order {
                let Some(sec) = inp.sections.get(name) else {
                    continue;
                };
                let mut from = 0usize;
                if idx == stop_input {
                    let Some(stop_sec) = stop_section else {
                        continue;
                    };
                    let name_idx = order.iter().position(|&n| n == name).unwrap();
                    let stop_idx = order.iter().position(|&n| n == stop_sec).unwrap();
                    if name_idx < stop_idx {
                        continue;
                    }
                    if name == stop_sec {
                        from = stop_offset;
                    }
                }
                dropped_units += count_units(&sec.data, from, sec.data.len());
                dropped_bytes += sec.data.len().saturating_sub(from);
            }
        }
        let budget_name = reason
            .strip_prefix("DWARF ")
            .and_then(|s| s.strip_suffix(" budget exceeded"))
            .map(str::to_string)
            .unwrap_or_else(|| {
                if reason.to_ascii_lowercase().contains("companion") {
                    "companion".to_string()
                } else {
                    "safety".to_string()
                }
            });
        let summary = PartialSummary {
            budget: budget_name,
            loaded_units: units.len(),
            dropped_units,
            dropped_bytes,
        };
        diagnostics.insert(0, Diagnostic::partial(&summary));
        Some(summary)
    } else {
        None
    };

    // Validate companion DWO IDs against their parent skeleton unit.
    for (idx, inp) in inputs.iter_mut().enumerate() {
        let Some(parent_uid) = inp.parent_unit_id else {
            continue;
        };
        let parent_dwo_id = units.get(parent_uid).and_then(|u| u.info.dwo_id.as_deref());
        inp.valid = parent_dwo_id.is_some_and(|pid| {
            units.iter().any(|u| {
                u.info.input_index == idx
                    && !u.info.is_type
                    && u.info.dwo_id.as_deref() == Some(pid)
            })
        });
        if !inp.valid {
            let _ = append_diagnostic(
                &mut diagnostics,
                Diagnostic::simple(
                    "DWARF_COMPANION_MISMATCH",
                    "sections",
                    "Split DWARF compilation-unit identity does not match its ELF",
                ),
            );
        }
    }

    // Remove DIEs from invalid companion inputs (only when any companion failed validation).
    if inputs
        .iter()
        .any(|inp| inp.parent_unit_id.is_some() && !inp.valid)
    {
        builder.dies.retain(|(_, d)| {
            let Some(uid) = d.unit_id_opt() else {
                return true;
            };
            let Some(u) = units.get(uid) else {
                return true;
            };
            let inp = &inputs[u.info.input_index];
            inp.parent_unit_id.is_none() || inp.valid
        });
    }

    // Sort `dies` by offset for O(log n) binary-search lookup and build CSR `children`.
    builder.dies.sort_unstable_by_key(|&(k, _)| k);
    builder.dies.dedup_by_key(|(k, _)| *k);

    // Post-parse resolution: signatures, indexed addresses, strx names (only DIEs with deferred data).
    // Allocate a single bounded scratch vector instead of a set plus a vector.
    let deferred_count = builder.type_sigs.len()
        + builder.def_sigs.len()
        + builder.addr_indices.len()
        + builder.strx_names.len()
        + builder.strx_linkages.len();
    if post_exceeded(builder.estimated_bytes() + deferred_count * 8) {
        return Ok(incomplete_graph(&inputs, "memory", diagnostics));
    }
    let mut deferred_keys = Vec::with_capacity(deferred_count);
    deferred_keys.extend(builder.type_sigs.keys().copied());
    deferred_keys.extend(builder.def_sigs.keys().copied());
    deferred_keys.extend(builder.addr_indices.keys().copied());
    deferred_keys.extend(builder.strx_names.keys().copied());
    deferred_keys.extend(builder.strx_linkages.keys().copied());
    deferred_keys.sort_unstable();
    deferred_keys.dedup();

    for key in deferred_keys {
        if post_exceeded(builder.estimated_bytes() + deferred_count * 8) {
            return Ok(incomplete_graph(&inputs, "memory", diagnostics));
        }
        let Ok(idx) = builder.dies.binary_search_by_key(&key, |&(k, _)| k) else {
            continue;
        };
        let unit_id = builder.dies[idx].1.unit_id_opt();

        if let Some(sig) = builder.type_sigs.remove(&key) {
            if let Some(&target) = signatures.get(&sig) {
                builder.dies[idx].1.type_ref = target;
            } else {
                let _ = append_diagnostic(
                    &mut diagnostics,
                    Diagnostic::simple(
                        "DWARF_TYPE_UNRESOLVED",
                        "types",
                        "DWARF type signature is unavailable",
                    ),
                );
            }
        }
        if let Some(sig) = builder.def_sigs.remove(&key) {
            if let Some(&def_ref) = signatures.get(&sig)
                && builder
                    .dies
                    .binary_search_by_key(&def_ref, |&(k, _)| k)
                    .is_ok()
            {
                let d = &mut builder.dies[idx].1;
                d.tag = DW_TAG_TYPEDEF;
                d.type_ref = def_ref;
                d.flags &= !FLAG_IS_DECL;
            } else {
                let _ = append_diagnostic(
                    &mut diagnostics,
                    Diagnostic::simple(
                        "DWARF_TYPE_UNRESOLVED",
                        "types",
                        "DWARF type signature is unavailable",
                    ),
                );
            }
        }

        if let Some(aidx) = builder.addr_indices.remove(&key)
            && let Some(uid) = unit_id
            && let Some(u) = units.get(uid)
        {
            let inp = &inputs[u.info.input_index];
            let addr_sec = inp.sections.get(".debug_addr").or_else(|| {
                u.info
                    .parent_unit_id
                    .and_then(|pid| units.get(pid))
                    .and_then(|pu| inputs[pu.info.input_index].sections.get(".debug_addr"))
            });
            let off_opt = aidx
                .checked_mul(u64::from(u.info.addr_size))
                .and_then(|delta| u.info.addr_base.checked_add(delta))
                .and_then(|o| usize::try_from(o).ok());
            let resolved = if u.info.addr_size == 4
                && let (Some(sec), Some(off)) = (addr_sec, off_opt)
                && off.checked_add(4).is_some_and(|e| e <= sec.data.len())
            {
                Some(u64::from(u32::from_le_bytes(
                    sec.data[off..off + 4].try_into().unwrap(),
                )))
            } else {
                None
            };
            if let Some(addr) = resolved {
                builder.addresses.insert(key, addr);
            } else {
                let _ = append_diagnostic(
                    &mut diagnostics,
                    Diagnostic::simple(
                        "DWARF_ADDRESS_UNRESOLVED",
                        "attributes",
                        "Split DWARF address index is unavailable",
                    ),
                );
            }
        }

        if let Some(uid) = unit_id
            && let Some(u) = units.get(uid)
        {
            let inp = &inputs[u.info.input_index];
            let str_sec = inp.sections.get(".debug_str");
            let str_off_sec = inp.sections.get(".debug_str_offsets");
            if let Some((sidx, base)) = builder.strx_names.remove(&key)
                && builder.dies[idx].1.name.is_none()
            {
                let id = resolve_strx_intern(
                    u.info.input_index,
                    sidx,
                    base,
                    u.info.offset_size,
                    str_sec,
                    str_off_sec,
                    &mut builder.interner,
                );
                builder.dies[idx].1.set_name(id);
            }
            if let Some((lidx, base)) = builder.strx_linkages.remove(&key)
                && !builder.linkage_names.contains_key(&key)
            {
                let id = resolve_strx_intern(
                    u.info.input_index,
                    lidx,
                    base,
                    u.info.offset_size,
                    str_sec,
                    str_off_sec,
                    &mut builder.interner,
                );
                if !id.is_none() {
                    builder.linkage_names.insert(key, id);
                }
            }
        }
    }

    drop(signatures);
    builder.type_sigs = HashMap::new();
    builder.def_sigs = HashMap::new();
    builder.addr_indices = HashMap::new();
    builder.strx_names = HashMap::new();
    builder.strx_linkages = HashMap::new();
    if post_exceeded(builder.estimated_bytes() + builder.edges.len() * 8) {
        return Ok(incomplete_graph(&inputs, "memory", diagnostics));
    }

    // Capture unit root sourceName and compDir.
    let mut unit_bytes = unit_storage + unit_strings;
    for &(_, ref d) in &builder.dies {
        if is_unit_tag(d.tag)
            && !d.name.is_none()
            && let Some(uid) = d.unit_id_opt()
            && let Some(u) = units.get_mut(uid)
        {
            let before = u.string_bytes();
            let name = builder.interner.pool.get(d.name);
            if !has_control_chars(name) {
                if u.info.source_name.as_deref().unwrap_or("").is_empty() {
                    u.info.source_name = Some(name.to_string());
                }
                if u.info.comp_dir.as_deref().unwrap_or("").is_empty()
                    && let Some(idx) = u.comp_dir_index
                {
                    let inp = &inputs[u.info.input_index];
                    u.info.comp_dir = Some(resolve_strx(
                        idx,
                        u.info.str_base,
                        u.info.offset_size,
                        inp.sections.get(".debug_str"),
                        inp.sections.get(".debug_str_offsets"),
                    ));
                }
            }
            unit_bytes = unit_bytes
                .saturating_sub(before)
                .saturating_add(u.string_bytes());
            if exceeds_budget(builder.estimated_bytes() + unit_bytes + builder.edges.len() * 8) {
                return Ok(incomplete_graph(&inputs, "memory", diagnostics));
            }
        }
    }

    // Build flat CSR `children` array from sorted `(parent_off, child_off)` edges.
    builder.edges.sort_unstable();
    builder.edges.dedup();
    let mut children: Vec<u64> = Vec::with_capacity(builder.edges.len());
    let mut edge_idx = 0usize;
    while edge_idx < builder.edges.len() {
        let parent_off = builder.edges[edge_idx].0;
        let run_start = edge_idx;
        while edge_idx < builder.edges.len() && builder.edges[edge_idx].0 == parent_off {
            edge_idx += 1;
        }
        if let Ok(pidx) = builder.dies.binary_search_by_key(&parent_off, |&(k, _)| k) {
            let start = children.len();
            for &(_, ch) in &builder.edges[run_start..edge_idx] {
                children.push(ch);
            }
            if let (Ok(s), Ok(l)) = (u32::try_from(start), u32::try_from(edge_idx - run_start)) {
                builder.dies[pidx].1.child_start = s;
                builder.dies[pidx].1.child_len = l;
            }
        }
    }
    // Only UnitInfo and its owned strings survive conversion from UnitDraft.
    unit_bytes = unit_bytes - unit_storage + units.len() * std::mem::size_of::<UnitInfo>();
    let mut resident = builder.estimated_bytes()
        - builder.edges.capacity() * 16
        - builder.interner.estimated_bytes()
        + builder.interner.pool.memory_bytes()
        + unit_bytes
        + children.capacity() * 8
        + builder.subprogram_offsets.len() * std::mem::size_of::<SubprogramEntry>();
    drop(builder.edges);
    if exceeds_budget(resident) {
        return Ok(incomplete_graph(&inputs, "memory", diagnostics));
    }

    // Drop parse-only interner hash maps and finalize `StringPool`.
    let strings = builder.interner.into_pool();
    let variable_offsets = builder.variable_offsets;
    let subprogram_offsets = builder.subprogram_offsets;
    let unit_infos: Vec<UnitInfo> = units.into_iter().map(|u| u.info).collect();

    let mut graph = DwarfGraph {
        strings,
        dies: builder.dies,
        children,
        large_byte_sizes: builder.large_byte_sizes,
        encodings: builder.encodings,
        virtualities: builder.virtualities,
        linkage_names: builder.linkage_names,
        qualified_type_names: HashMap::new(),
        qualified_names: HashMap::new(),
        local_type_scopes: HashMap::new(),
        member_offsets: builder.member_offsets,
        member_bit_exprs: builder.member_bit_exprs,
        subrange_extras: builder.subrange_extras,
        constant_values: builder.constant_values,
        addresses: builder.addresses,
        origin_refs: builder.origin_refs,
        spec_refs: builder.spec_refs,
        units: unit_infos,
        variables: Vec::new(),
        subprograms: Vec::new(),
        diagnostics,
        partial,
        companion_requests: Vec::new(),
    };

    // Out-of-line nested definitions inherit name from DW_AT_specification (copies StrId only).
    if !graph.spec_refs.is_empty() {
        let mut spec_name_updates: Vec<(usize, StrId)> = Vec::new();
        for (idx, &(off, ref d)) in graph.dies.iter().enumerate() {
            if !matches!(
                d.tag,
                DW_TAG_STRUCTURE_TYPE
                    | DW_TAG_CLASS_TYPE
                    | DW_TAG_UNION_TYPE
                    | DW_TAG_ENUMERATION_TYPE
            ) || !d.name.is_none()
            {
                continue;
            }
            let Some(mut cur_spec) = graph.die_spec_ref(off) else {
                continue;
            };
            let mut seen = HashSet::new();
            while seen.len() < 16 && seen.insert(cur_spec) {
                let Some(target) = graph.get_die(cur_spec) else {
                    break;
                };
                if !target.name.is_none() {
                    spec_name_updates.push((idx, target.name));
                    if exceeds_budget(
                        resident
                            + spec_name_updates.capacity() * std::mem::size_of::<(usize, StrId)>(),
                    ) {
                        return Ok(incomplete_graph(&inputs, "memory", graph.diagnostics));
                    }
                    break;
                }
                let Some(next) = graph.die_spec_ref(cur_spec) else {
                    break;
                };
                cur_spec = next;
            }
        }
        for (idx, name_id) in spec_name_updates {
            graph.dies[idx].1.set_name(name_id);
        }
    }

    // `qualified_type_name` and `enumerator.qualified_name` are computed lazily on demand via
    // `DwarfGraph::die_qualified_type_name` and `DwarfGraph::die_enumerator_qualified_name`,
    // saving tens of megabytes of duplicated C++ template strings.
    if !normalize_type_declarations_bounded(&mut graph, &mut |extra| {
        !exceeds_budget(resident.saturating_add(extra))
    }) || exceeds_budget(resident)
    {
        return Ok(incomplete_graph(&inputs, "memory", graph.diagnostics));
    }

    // Resolve variable & subprogram identities across abstract_origin / specification using StrIds.
    fn resolve_identity(
        die_off: u64,
        graph: &DwarfGraph,
        seen: &mut HashSet<u64>,
    ) -> (StrId, Option<u64>, StrId, u64) {
        if seen.len() >= 16 || !seen.insert(die_off) {
            return (StrId::NONE, None, StrId::NONE, die_off);
        }
        let Some(die) = graph.get_die(die_off) else {
            return (StrId::NONE, None, StrId::NONE, die_off);
        };
        let mut name = die.name;
        let mut type_ref = die.type_ref_opt();
        let mut linkage_name = graph
            .linkage_names
            .get(&die_off)
            .copied()
            .unwrap_or(StrId::NONE);
        let mut scope_off = die_off;
        for parent_ref in [graph.die_origin_ref(die_off), graph.die_spec_ref(die_off)]
            .into_iter()
            .flatten()
        {
            let mut branch_seen = seen.clone();
            let (in_name, in_type, in_link, in_scope) =
                resolve_identity(parent_ref, graph, &mut branch_seen);
            if name.is_none() && !in_name.is_none() {
                name = in_name;
                scope_off = in_scope;
            }
            if type_ref.is_none() {
                type_ref = in_type;
            }
            if linkage_name.is_none() && !in_link.is_none() {
                linkage_name = in_link;
            }
        }
        (name, type_ref, linkage_name, scope_off)
    }

    let mut variables = Vec::new();
    for die_off in variable_offsets {
        let Some(concrete) = graph.get_die(die_off) else {
            continue;
        };
        if concrete.has_addr() != Some(true) || concrete.invalid_unit() {
            continue;
        }
        let mut seen = HashSet::new();
        let (name_id, type_ref, linkage_id, scope_off) =
            resolve_identity(die_off, &graph, &mut seen);
        if name_id.is_none() {
            continue;
        }
        let name = graph.str_of(name_id).to_string();
        let linkage_name = graph.str_of(linkage_id).to_string();
        let qualified_name = graph.build_qualified_name(scope_off, &name).into_owned();
        let unit_id = concrete.unit_id_opt();
        let source_file = unit_id
            .and_then(|uid| graph.units.get(uid))
            .map(|u| unit_source_file(u, &graph.units))
            .unwrap_or_default();
        resident = resident.saturating_add(
            name.capacity()
                + linkage_name.capacity()
                + qualified_name.capacity()
                + source_file.capacity(),
        );
        // Include unused slots when the vector grows, not just initialized records.
        let slots = variables.capacity().max(variables.len() + 1);
        if exceeds_budget(resident + slots * std::mem::size_of::<VariableRecord>()) {
            return Ok(incomplete_graph(&inputs, "memory", graph.diagnostics));
        }
        variables.push(VariableRecord {
            name,
            type_ref,
            linkage_name,
            qualified_name,
            source_file,
            address: graph.die_address(die_off),
            unit_id,
            die_offset: Some(die_off),
        });
    }

    resident += variables.capacity() * std::mem::size_of::<VariableRecord>();
    if exceeds_budget(resident) {
        return Ok(incomplete_graph(&inputs, "memory", graph.diagnostics));
    }
    let mut subprograms = Vec::with_capacity(subprogram_offsets.len());
    for die_off in subprogram_offsets {
        if !graph.contains_die(die_off) {
            continue;
        }
        let mut seen = HashSet::new();
        let (name_id, _, linkage_id, scope_off) = resolve_identity(die_off, &graph, &mut seen);
        if name_id.is_none() {
            continue;
        }
        subprograms.push(SubprogramEntry {
            name: name_id,
            linkage_name: linkage_id,
            qualified_name: StrId::NONE,
            scope_off,
        });
    }

    if exceeds_budget(resident) {
        return Ok(incomplete_graph(&inputs, "memory", graph.diagnostics));
    }
    graph.variables = variables;
    graph.subprograms = subprograms;
    graph.shrink_to_fit();
    Ok(graph)
}

#[inline]
fn attr_as_u64(v: &AttributeValue<EndianSlice<'_, GimliLE>>) -> Option<u64> {
    match v {
        AttributeValue::Data1(x) => Some(u64::from(*x)),
        AttributeValue::Data2(x) => Some(u64::from(*x)),
        AttributeValue::Data4(x) => Some(u64::from(*x)),
        AttributeValue::Data8(x) => Some(*x),
        AttributeValue::Udata(x) => Some(*x),
        AttributeValue::Sdata(x) if *x >= 0 => Some(*x as u64),
        AttributeValue::SecOffset(x) => Some(*x as u64),
        AttributeValue::DebugStrOffsetsBase(x) => Some(x.0 as u64),
        AttributeValue::DebugAddrBase(x) => Some(x.0 as u64),
        AttributeValue::Encoding(e) => Some(u64::from(e.0)),
        AttributeValue::Virtuality(virt) => Some(u64::from(virt.0)),
        AttributeValue::DwoId(id) => Some(id.0),
        _ => None,
    }
}

#[inline]
fn attr_as_flag(v: &AttributeValue<EndianSlice<'_, GimliLE>>) -> bool {
    match v {
        AttributeValue::Flag(b) => *b,
        AttributeValue::Data1(x) => *x != 0,
        AttributeValue::Udata(x) => *x != 0,
        _ => false,
    }
}

#[allow(clippy::too_many_arguments)]
fn read_record_from_entries(
    entries: &mut gimli::EntriesRaw<'_, '_, EndianSlice<'_, GimliLE>>,
    specs: &[gimli::AttributeSpecification],
    tag: DwTag,
    input_idx: usize,
    section_base: u64,
    cu_start: u64,
    unit_id: usize,
    addr_size: u8,
    str_sec: Option<&DebugSection<'_>>,
    line_str_sec: Option<&DebugSection<'_>>,
    unit_draft: &mut UnitDraft,
    str_offsets_base: &mut u64,
    interner: &mut StringInterner,
) -> Result<ParsedDie, (bool, String)> {
    let mut rec = ParsedDie {
        compact: CompactDie {
            tag: tag.0,
            unit_id: u32::try_from(unit_id).unwrap_or(u32::MAX),
            ..CompactDie::default()
        },
        large_byte_size: None,
        encoding: None,
        virtuality: None,
        linkage_name: None,
        member_offset: None,
        member_expression: None,
        bit_size: None,
        bit_offset: None,
        data_bit_offset: None,
        subrange_count: None,
        subrange_upper_bound: None,
        constant_value: None,
        address: None,
        origin_ref: None,
        spec_ref: None,
        type_signature: None,
        definition_signature: None,
        address_index: None,
        strx: None,
        linkage_strx: None,
    };

    for spec in specs {
        let attr = entries.read_attribute(*spec).map_err(|e| {
            let is_unsupported = matches!(e, gimli::Error::UnknownForm(_));
            let msg = if is_unsupported {
                format!("unknown DWARF form: {e}")
            } else {
                e.to_string()
            };
            (is_unsupported, msg)
        })?;
        let name = attr.name();
        let val = attr.value();

        let as_string = |v: &AttributeValue<EndianSlice<'_, GimliLE>>| -> Option<String> {
            match v {
                AttributeValue::String(s) => Some(String::from_utf8_lossy(s.slice()).into_owned()),
                AttributeValue::DebugStrRef(off) => {
                    str_sec.map(|sec| read_cstr_lossy(&sec.data, off.0))
                }
                AttributeValue::DebugLineStrRef(off) => {
                    line_str_sec.map(|sec| read_cstr_lossy(&sec.data, off.0))
                }
                AttributeValue::DebugStrRefSup(_) => Some(String::new()),
                _ => None,
            }
        };
        let as_interned = |v: &AttributeValue<EndianSlice<'_, GimliLE>>,
                           interner: &mut StringInterner|
         -> Option<StrId> {
            match v {
                AttributeValue::String(s) => {
                    let text = String::from_utf8_lossy(s.slice());
                    Some(interner.intern(&text))
                }
                AttributeValue::DebugStrRef(off) => str_sec.map(|sec| {
                    interner.intern_section_cstr(input_idx, SEC_DEBUG_STR, &sec.data, off.0)
                }),
                AttributeValue::DebugLineStrRef(off) => line_str_sec.map(|sec| {
                    interner.intern_section_cstr(input_idx, SEC_DEBUG_LINE_STR, &sec.data, off.0)
                }),
                AttributeValue::DebugStrRefSup(_) => Some(StrId::NONE),
                _ => None,
            }
        };
        let as_strx = |v: &AttributeValue<EndianSlice<'_, GimliLE>>| -> Option<u64> {
            match v {
                AttributeValue::DebugStrOffsetsIndex(idx) => Some(idx.0 as u64),
                _ => None,
            }
        };
        let as_ref = |v: &AttributeValue<EndianSlice<'_, GimliLE>>| -> Option<u64> {
            match v {
                AttributeValue::UnitRef(off) => Some(section_base + cu_start + off.0 as u64),
                AttributeValue::DebugInfoRef(off) => Some(section_base + off.0 as u64),
                _ => None,
            }
        };
        let as_sig = |v: &AttributeValue<EndianSlice<'_, GimliLE>>| -> Option<String> {
            match v {
                AttributeValue::DebugTypesRef(sig) => Some(format_sig8_le(sig.0)),
                _ => None,
            }
        };

        match name {
            DwAt(0x1b) => {
                if let Some(s) = as_string(&val) {
                    unit_draft.info.comp_dir = Some(s);
                } else if let Some(idx) = as_strx(&val) {
                    unit_draft.comp_dir_index = Some(idx);
                }
            }
            DwAt(0x76) | DwAt(0x2130) => {
                if let Some(s) = as_string(&val) {
                    unit_draft.info.dwo_name = Some(s);
                    unit_draft.has_dwo_ref = true;
                } else if let Some(idx) = as_strx(&val) {
                    unit_draft.dwo_name_index = Some(idx);
                    unit_draft.has_dwo_ref = true;
                }
            }
            DwAt(0x2131) => {
                if let AttributeValue::DwoId(id) = val {
                    unit_draft.info.dwo_id = Some(id.0.to_string());
                } else if let AttributeValue::Data8(v) = val {
                    unit_draft.info.dwo_id = Some(v.to_string());
                } else if let Some(v) = attr_as_u64(&val) {
                    unit_draft.info.dwo_id = Some(v.to_string());
                }
            }
            DwAt(0x73) | DwAt(0x2133) => {
                if let Some(v) = attr_as_u64(&val) {
                    unit_draft.info.addr_base = v;
                }
            }
            DwAt(0x72) => {
                if let Some(v) = attr_as_u64(&val) {
                    *str_offsets_base = v;
                }
            }
            DwAt(0x1c) => {
                let cv = match val {
                    AttributeValue::Sdata(v) => Some(ConstantValue::from_i64(v)),
                    AttributeValue::Udata(v) | AttributeValue::Data8(v) => {
                        Some(ConstantValue::from_u64(v))
                    }
                    AttributeValue::Data1(v) => Some(ConstantValue::SafeInt(i64::from(v))),
                    AttributeValue::Data2(v) => Some(ConstantValue::SafeInt(i64::from(v))),
                    AttributeValue::Data4(v) => Some(ConstantValue::SafeInt(i64::from(v))),
                    _ => None,
                };
                if cv.is_some() {
                    rec.constant_value = cv;
                }
            }
            DwAt(0x03) => {
                if let Some(id) = as_interned(&val, interner) {
                    rec.compact.set_name(id);
                } else if let Some(idx) = as_strx(&val) {
                    rec.strx = Some(idx);
                }
            }
            DwAt(0x6e) => {
                if let Some(id) = as_interned(&val, interner) {
                    rec.linkage_name = (!id.is_none()).then_some(id);
                } else if let Some(idx) = as_strx(&val) {
                    rec.linkage_strx = Some(idx);
                }
            }
            DwAt(0x2007) => {
                // DW_AT_MIPS_linkage_name (DWARF v2/v3 GCC, e.g. older WCH RISC-V / ESP-IDF toolchains).
                // Standard DW_AT_linkage_name (0x6e) takes precedence when both are present.
                if rec.linkage_name.is_none() && rec.linkage_strx.is_none() {
                    if let Some(id) = as_interned(&val, interner) {
                        rec.linkage_name = (!id.is_none()).then_some(id);
                    } else if let Some(idx) = as_strx(&val) {
                        rec.linkage_strx = Some(idx);
                    }
                }
            }
            DwAt(0x4c) => {
                if let Some(v) = attr_as_u64(&val) {
                    rec.virtuality = Some(v);
                }
            }
            DwAt(0x34) => {
                if attr_as_flag(&val) {
                    rec.compact.flags |= FLAG_IS_ARTIFICIAL;
                }
            }
            DwAt(0x49) => {
                if let Some(r) = as_ref(&val) {
                    rec.compact.type_ref = r;
                } else if let Some(sig) = as_sig(&val) {
                    rec.type_signature = Some(sig);
                }
            }
            DwAt(0x69) => {
                if let Some(sig) = as_sig(&val) {
                    rec.definition_signature = Some(sig);
                }
            }
            DwAt(0x31) => {
                if let Some(r) = as_ref(&val) {
                    rec.origin_ref = Some(r);
                }
            }
            DwAt(0x47) => {
                if let Some(r) = as_ref(&val) {
                    rec.spec_ref = Some(r);
                }
            }
            DwAt(0x0b) => {
                if let Some(v) = attr_as_u64(&val) {
                    rec.compact.flags |= super::model::FLAG_HAS_BYTE_SIZE;
                    if v < u64::from(u32::MAX) {
                        rec.compact.byte_size = v as u32;
                        rec.large_byte_size = None;
                    } else {
                        rec.compact.byte_size = u32::MAX;
                        rec.large_byte_size = Some(v);
                    }
                }
            }
            DwAt(0x3e) => {
                if let Some(v) = attr_as_u64(&val) {
                    rec.encoding = u16::try_from(v).ok();
                }
            }
            DwAt(0x6d) => {
                if attr_as_flag(&val) {
                    rec.compact.flags |= FLAG_ENUM_CLASS;
                }
            }
            DwAt(0x02) => {
                let block = match val {
                    AttributeValue::Exprloc(expr) => Some(expr.0.slice()),
                    AttributeValue::Block(b) => Some(b.slice()),
                    _ => None,
                };
                if let Some(slice) = block
                    && !slice.is_empty()
                {
                    rec.compact.flags |= FLAG_HAS_ADDR_PRESENT;
                    rec.compact.flags &= !FLAG_HAS_ADDR_TRUE;
                    if addr_size == 4 && slice[0] == 0x03 && slice.len() == 5 {
                        let addr = u32::from_le_bytes(slice[1..5].try_into().unwrap());
                        rec.address = Some(u64::from(addr));
                        rec.compact.flags |= FLAG_HAS_ADDR_TRUE;
                    } else if slice[0] == 0xa1 || slice[0] == 0xfb {
                        let mut r = EndianSlice::new(&slice[1..], GimliLE);
                        if let Ok(idx) = r.read_uleb128()
                            && r.is_empty()
                        {
                            rec.address_index = Some(idx);
                            rec.compact.flags |= FLAG_HAS_ADDR_TRUE;
                        }
                    }
                }
            }
            DwAt(0x3c) => {
                if attr_as_flag(&val) {
                    rec.compact.flags |= FLAG_IS_DECL;
                }
            }
            DwAt(0x38) => {
                let block = match val {
                    AttributeValue::Exprloc(expr) => Some(expr.0.slice()),
                    AttributeValue::Block(b) => Some(b.slice()),
                    _ => None,
                };
                if let Some(slice) = block {
                    rec.member_expression = Some(slice.to_vec());
                    if slice.len() > 1 && slice[0] == 0x23 {
                        let mut r = EndianSlice::new(&slice[1..], GimliLE);
                        if let Ok(v) = r.read_uleb128()
                            && r.is_empty()
                            && v <= ((1u64 << 53) - 1)
                        {
                            rec.member_offset = Some(v as i64);
                        }
                    }
                } else if let Some(v) = attr_as_u64(&val)
                    && v <= ((1u64 << 53) - 1)
                {
                    rec.member_offset = Some(v as i64);
                }
                if rec.member_offset.is_none_or(|v| v < 0) {
                    rec.member_offset = None;
                    rec.compact.flags |= FLAG_MEMBER_LOC_UNSUPPORTED;
                }
            }
            DwAt(0x0d) => {
                if let Some(v) = attr_as_u64(&val) {
                    rec.bit_size = i64::try_from(v).ok();
                }
            }
            DwAt(0x0c) => {
                if let Some(v) = attr_as_u64(&val) {
                    rec.bit_offset = i64::try_from(v).ok();
                } else if let AttributeValue::Sdata(v) = val {
                    rec.bit_offset = Some(v);
                }
            }
            DwAt(0x6b) => {
                if let Some(v) = attr_as_u64(&val) {
                    rec.data_bit_offset = i64::try_from(v).ok();
                }
            }
            DwAt(0x37) => {
                if let Some(v) = attr_as_u64(&val) {
                    rec.subrange_count = i64::try_from(v).ok();
                } else if let AttributeValue::Sdata(v) = val {
                    rec.subrange_count = Some(v);
                }
            }
            DwAt(0x2f) => {
                let is_empty = matches!(
                    val,
                    AttributeValue::Sdata(-1)
                        | AttributeValue::Data4(u32::MAX)
                        | AttributeValue::Data8(u64::MAX)
                );
                if is_empty {
                    if rec.subrange_count.is_none() {
                        rec.subrange_count = Some(0);
                    }
                } else {
                    match val {
                        AttributeValue::Data1(v) => rec.subrange_upper_bound = Some(f64::from(v)),
                        AttributeValue::Data2(v) => rec.subrange_upper_bound = Some(f64::from(v)),
                        AttributeValue::Data4(v) => rec.subrange_upper_bound = Some(f64::from(v)),
                        AttributeValue::Data8(v) | AttributeValue::Udata(v) => {
                            if v <= ((1u64 << 53) - 1) {
                                rec.subrange_upper_bound = Some(v as f64);
                            } else {
                                rec.subrange_upper_bound = Some(f64::INFINITY);
                            }
                        }
                        AttributeValue::Sdata(v) => {
                            if v >= -((1i64 << 53) - 1) && v <= ((1i64 << 53) - 1) {
                                rec.subrange_upper_bound = Some(v as f64);
                            } else {
                                rec.subrange_upper_bound = Some(f64::INFINITY);
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }

    let _ = DwForm(0);
    Ok(rec)
}

#[cfg(test)]
mod tests {
    use super::*;
    use object::elf::{EM_RISCV, SHT_PROGBITS, SHT_STRTAB};

    fn build_dwarf_elf_with_machine(
        machine: u16,
        debug_info: &[u8],
        debug_abbrev: &[u8],
    ) -> Vec<u8> {
        let shstrtab = b"\0.debug_info\0.debug_abbrev\0.shstrtab\0";
        let info_off = 52usize;
        let abbrev_off = info_off + debug_info.len();
        let shstr_off = abbrev_off + debug_abbrev.len();
        let shoff = (shstr_off + shstrtab.len() + 3) & !3;
        let mut buf = vec![0u8; shoff + 4 * 40];
        buf[0..7].copy_from_slice(&[0x7f, b'E', b'L', b'F', 1, 1, 1]);
        buf[16..18].copy_from_slice(&2u16.to_le_bytes());
        buf[18..20].copy_from_slice(&machine.to_le_bytes());
        buf[20..24].copy_from_slice(&1u32.to_le_bytes());
        buf[32..36].copy_from_slice(&(shoff as u32).to_le_bytes());
        buf[40..42].copy_from_slice(&52u16.to_le_bytes());
        buf[46..48].copy_from_slice(&40u16.to_le_bytes());
        buf[48..50].copy_from_slice(&4u16.to_le_bytes());
        buf[50..52].copy_from_slice(&3u16.to_le_bytes());

        buf[info_off..info_off + debug_info.len()].copy_from_slice(debug_info);
        buf[abbrev_off..abbrev_off + debug_abbrev.len()].copy_from_slice(debug_abbrev);
        buf[shstr_off..shstr_off + shstrtab.len()].copy_from_slice(shstrtab);

        let mut write_sh = |idx: usize, name: u32, ty: u32, off: usize, size: usize| {
            let o = shoff + idx * 40;
            buf[o..o + 4].copy_from_slice(&name.to_le_bytes());
            buf[o + 4..o + 8].copy_from_slice(&ty.to_le_bytes());
            buf[o + 16..o + 20].copy_from_slice(&(off as u32).to_le_bytes());
            buf[o + 20..o + 24].copy_from_slice(&(size as u32).to_le_bytes());
        };
        write_sh(1, 1, SHT_PROGBITS, info_off, debug_info.len());
        write_sh(2, 13, SHT_PROGBITS, abbrev_off, debug_abbrev.len());
        write_sh(3, 27, SHT_STRTAB, shstr_off, shstrtab.len());
        buf
    }

    #[test]
    fn discovery_reuses_only_complete_tables_and_preserves_cu_diagnostics() {
        let cu = |offset: u8| [8, 0, 0, 0, 4, 0, offset, 0, 0, 0, 4, 1];
        let table = [1, 0x11, 0, 0, 0, 0];
        let elf = build_dwarf_elf_with_machine(EM_RISCV, &cu(0).repeat(2), &table);
        let sections =
            read_debug_sections(&elf, &mut Vec::new(), &mut SectionBudget::default()).unwrap();
        let mut cache = AbbrevCache::new();
        let mut budget = AbbrevBudget {
            abbrevs: 0,
            attrs: 0,
            max_abbrevs: 1,
            max_attrs: 1,
        };
        assert!(
            discover_companion_requests(
                &sections,
                &DwarfBudgets::default(),
                &mut cache,
                &mut budget
            )
            .is_empty()
        );
        assert_eq!(budget.abbrevs, 1);
        assert!(cache.get(0).is_some());

        let options = ParseOptions {
            has_file_path: true,
            budgets: DwarfBudgets {
                abbrevs: 1,
                ..Default::default()
            },
            ..Default::default()
        };
        let graph = parse_dwarf_internal(&elf, &options).unwrap();
        assert_eq!(graph.units.len(), 2);
        assert!(graph.diagnostics.is_empty());

        let info = [cu(15), cu(0), cu(6)].concat();
        let elf = build_dwarf_elf_with_machine(EM_RISCV, &info, &table.repeat(2));
        let graph = parse_dwarf_internal(&elf, &options).unwrap();
        assert_eq!(graph.units.len(), 1);
        assert_eq!(graph.diagnostics.len(), 2);
        assert_eq!(graph.diagnostics[0].code, "DWARF_PARTIAL");
        assert_eq!(graph.diagnostics[1].code, "DWARF_CU_INVALID");

        let count = MAX_ABBREV_CACHE_ENTRIES + 1;
        let info: Vec<_> = (0..count)
            .flat_map(|i| cu((i * table.len()) as u8))
            .collect();
        let elf = build_dwarf_elf_with_machine(EM_RISCV, &info, &table.repeat(count));
        let mut options = options;
        options.budgets.abbrevs = count;
        let graph = parse_dwarf_internal(&elf, &options).unwrap();
        assert_eq!(graph.units.len(), count);
        assert!(graph.diagnostics.is_empty());
    }

    #[test]
    fn supports_dwarf3_mips_linkage_name_and_rejects_non_4_addr_size() {
        // ULEB128(0x2007) = [0x87, 0x40]
        let abbrev: Vec<u8> = vec![
            1, 0x11, 1, 0, 0, // CU
            // var with DW_AT_name (0x03, string), DW_AT_MIPS_linkage_name (0x2007, string), DW_AT_location (0x02, exprloc)
            2, 0x34, 0, 0x03, 0x08, 0x87, 0x40, 0x08, 0x02, 0x18, 0, 0,
            // var with both DW_AT_linkage_name (0x6e) and DW_AT_MIPS_linkage_name (0x2007)
            3, 0x34, 0, 0x03, 0x08, 0x6e, 0x08, 0x87, 0x40, 0x08, 0x02, 0x18, 0, 0,
            // subprogram with DW_AT_MIPS_linkage_name
            4, 0x2e, 0, 0x03, 0x08, 0x87, 0x40, 0x08, 0, 0, 0,
        ];
        // CU 1: DWARF v3, addr_size = 4
        let mut body = Vec::new();
        body.push(1); // CU
        body.push(2); // var1
        body.extend_from_slice(b"val\0");
        body.extend_from_slice(b"_ZN3app3valE\0");
        body.extend_from_slice(&[5, 0x03, 0x00, 0x00, 0x00, 0x20]);
        body.push(3); // var2 (0x6e takes precedence over 0x2007)
        body.extend_from_slice(b"both\0");
        body.extend_from_slice(b"_ZN3app4bothE\0");
        body.extend_from_slice(b"_ZN3app6legacyE\0");
        body.extend_from_slice(&[5, 0x03, 0x04, 0x00, 0x00, 0x20]);
        body.push(4); // subprogram
        body.extend_from_slice(b"tick\0");
        body.extend_from_slice(b"_ZN3app4tickEv\0");
        body.push(0); // end CU children

        let mut cu1 = Vec::with_capacity(11 + body.len());
        cu1.extend_from_slice(&((7 + body.len()) as u32).to_le_bytes());
        cu1.extend_from_slice(&3u16.to_le_bytes()); // DWARF v3
        cu1.extend_from_slice(&0u32.to_le_bytes());
        cu1.push(4); // addr_size = 4
        cu1.extend_from_slice(&body);

        // CU 2: DWARF v4 with invalid addr_size = 8
        let mut cu2 = Vec::new();
        cu2.extend_from_slice(&8u32.to_le_bytes());
        cu2.extend_from_slice(&4u16.to_le_bytes());
        cu2.extend_from_slice(&0u32.to_le_bytes());
        cu2.push(8); // invalid addr_size for ELF32
        cu2.push(0);

        let mut info = Vec::new();
        info.extend_from_slice(&cu1);
        info.extend_from_slice(&cu2);

        let elf = build_dwarf_elf_with_machine(EM_RISCV, &info, &abbrev);
        let graph = parse_dwarf_internal(&elf, &ParseOptions::default()).unwrap();
        assert_eq!(graph.variables.len(), 2);
        assert_eq!(graph.variables[0].linkage_name, "_ZN3app3valE");
        assert_eq!(graph.variables[1].linkage_name, "_ZN3app4bothE");
        assert_eq!(graph.subprograms.len(), 1);
        assert_eq!(
            graph.str_of(graph.subprograms[0].linkage_name),
            "_ZN3app4tickEv"
        );
        assert!(graph.diagnostics.iter().any(|d| {
            d.code == "DWARF_CU_INVALID" && d.message == "ELF32 DWARF address size must be 4, got 8"
        }));
    }

    #[test]
    fn soft_memory_budget_rolls_back_cu_and_reports_partial_memory() {
        let abbrev: Vec<u8> = vec![
            1, 0x11, 1, 0, 0, // CU
            2, 0x24, 0, 0x03, 0x08, 0x0b, 0x0b, 0x3e, 0x0b, 0, 0, // base type
            0,
        ];
        let make_cu = |count: usize, prefix: &str| -> Vec<u8> {
            let mut body = Vec::new();
            body.push(1);
            for i in 0..count {
                body.push(2);
                body.extend_from_slice(format!("{prefix}_type_{i}_padding_name\0").as_bytes());
                body.push(4);
                body.push(5);
            }
            body.push(0);
            let mut cu = Vec::with_capacity(11 + body.len());
            cu.extend_from_slice(&((7 + body.len()) as u32).to_le_bytes());
            cu.extend_from_slice(&4u16.to_le_bytes());
            cu.extend_from_slice(&0u32.to_le_bytes());
            cu.push(4);
            cu.extend_from_slice(&body);
            cu
        };
        let mut info = Vec::new();
        info.extend_from_slice(&make_cu(20, "cu0"));
        info.extend_from_slice(&make_cu(400, "cu1"));
        let elf = build_dwarf_elf_with_machine(EM_RISCV, &info, &abbrev);
        let opts = ParseOptions {
            budgets: DwarfBudgets {
                memory_bytes: 16 * 1024,
                ..DwarfBudgets::default()
            },
            ..ParseOptions::default()
        };
        let graph = parse_dwarf_internal(&elf, &opts).unwrap();
        assert_eq!(
            graph.strings.memory_bytes(),
            (0..20)
                .map(|i| format!("cu0_type_{i}_padding_name").len())
                .sum::<usize>()
                + 21 * 4
        );
        let partial = graph.partial.expect("expected partial summary");
        assert_eq!(partial.budget, "memory");
        assert_eq!(partial.loaded_units, 1);
        assert_eq!(partial.dropped_units, 1);
        assert!(graph.diagnostics.iter().any(|d| d.code == "DWARF_PARTIAL"));
    }

    #[test]
    fn reused_wasm_instance_above_soft_ceiling_allows_free_page_reuse_only() {
        let ceiling = DEFAULT_MAX_MEMORY_BYTES;
        let reused_start = ceiling + 16 * 1024 * 1024;
        // Reusing already-allocated pages without growing stays within budget.
        assert!(
            check_memory_budget_with_live(16 * 1024, reused_start, reused_start, ceiling).is_ok()
        );
        // Growing even one WASM page past the reused high-water mark triggers budget stop.
        assert!(
            check_memory_budget_with_live(16 * 1024, reused_start + 65_536, reused_start, ceiling)
                .is_err()
        );
        // Normal fresh instance still stops above DEFAULT_MAX_MEMORY_BYTES.
        assert!(
            check_memory_budget_with_live(16 * 1024, ceiling + 65_536, 32 * 1024 * 1024, ceiling)
                .is_err()
        );
    }

    #[test]
    fn preserves_template_pack_params_in_local_class_but_prunes_in_subprogram() {
        // ULEB128(0x4107) = [0x87, 0x82, 0x01]
        let abbrev: Vec<u8> = vec![
            1, 0x11, 1, 0, 0, // CU
            2, 0x2e, 1, 0x03, 0x08, 0, 0, // subprogram (has children)
            3, 0x02, 1, 0x03, 0x08, 0x0b, 0x0b, 0, 0, // class_type (has children)
            4, 0x87, 0x82, 0x01, 1, 0x03, 0x08, 0, 0, // DW_TAG_GNU_template_parameter_pack
            5, 0x2f, 0, 0x03, 0x08, 0, 0, // DW_TAG_template_type_parameter
            0,
        ];
        let mut body = Vec::new();
        body.push(1); // CU
        body.push(2); // subprogram "fn0"
        body.extend_from_slice(b"fn0\0");
        // Pack directly inside subprogram -> should be pruned along with child param
        body.push(4);
        body.extend_from_slice(b"FnPack\0");
        body.push(5);
        body.extend_from_slice(b"FnParam\0");
        body.push(0); // end FnPack
        // Local class inside subprogram -> class, pack, and child param must be kept
        body.push(3);
        body.extend_from_slice(b"LocalClosure\0");
        body.push(4); // byte_size
        body.push(4);
        body.extend_from_slice(b"ClsPack\0");
        body.push(5);
        body.extend_from_slice(b"ClsParam\0");
        body.push(0); // end ClsPack
        body.push(0); // end LocalClosure
        body.push(0); // end fn0
        body.push(0); // end CU

        let mut cu = Vec::with_capacity(11 + body.len());
        cu.extend_from_slice(&((7 + body.len()) as u32).to_le_bytes());
        cu.extend_from_slice(&4u16.to_le_bytes());
        cu.extend_from_slice(&0u32.to_le_bytes());
        cu.push(4);
        cu.extend_from_slice(&body);

        let elf = build_dwarf_elf_with_machine(EM_RISCV, &cu, &abbrev);
        let graph = parse_dwarf_internal(&elf, &ParseOptions::default()).unwrap();
        let names: Vec<&str> = graph
            .dies
            .iter()
            .filter_map(|(_, d)| graph.die_name(d))
            .collect();
        assert!(names.contains(&"LocalClosure"));
        assert!(names.contains(&"ClsPack"));
        assert!(names.contains(&"ClsParam"));
        assert!(!names.contains(&"FnPack"));
        assert!(!names.contains(&"FnParam"));
    }

    #[test]
    fn incomplete_graph_preserves_prior_non_fatal_diagnostics() {
        let prior = vec![
            Diagnostic::simple("DWARF_PARTIAL", "parse", "old partial"),
            Diagnostic::simple("DWARF_CU_INVALID", "header", "bad unit"),
        ];
        let graph = incomplete_graph(&[], "memory", prior);
        assert_eq!(graph.diagnostics.len(), 2);
        assert_eq!(graph.diagnostics[0].code, "DWARF_PARTIAL");
        assert_eq!(graph.diagnostics[1].code, "DWARF_CU_INVALID");
    }

    #[test]
    fn normalize_type_declarations_supports_qualified_only_decl_and_budget_stop() {
        let json = serde_json::json!({
            "dies": {
                "10": { "tag": 0x13, "unitId": 0, "isDecl": true, "qualifiedTypeName": "ns::Item" },
                "20": { "tag": 0x13, "unitId": 0, "name": "Item", "qualifiedTypeName": "ns::Item", "byteSize": 4 },
                "30": { "tag": 0x34, "unitId": 0, "name": "v", "typeRef": 10 }
            },
            "childrenMap": {},
            "parentOf": {}
        });
        let mut graph: DwarfGraph = serde_json::from_value(json.clone()).unwrap();
        assert!(!normalize_type_declarations_bounded(
            &mut graph,
            &mut |_| false
        ));
        assert_eq!(graph.get_die(30).unwrap().type_ref_opt(), Some(10));

        // A single definition allocates nested unit and scope tables as well
        // as candidate vectors. Refuse the index before applying redirects.
        let mut checks = 0;
        assert!(!normalize_type_declarations_bounded(
            &mut graph,
            &mut |bytes| {
                checks += 1;
                bytes < 448
            }
        ));
        assert_eq!(checks, 2);
        assert_eq!(graph.get_die(30).unwrap().type_ref_opt(), Some(10));

        let mut graph2: DwarfGraph = serde_json::from_value(json).unwrap();
        assert!(normalize_type_declarations_bounded(
            &mut graph2,
            &mut |_| true
        ));
        assert_eq!(graph2.get_die(30).unwrap().type_ref_opt(), Some(20));
    }
}
