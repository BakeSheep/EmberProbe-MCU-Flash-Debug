//! Pull-based DWARF v2–v5 parser backed by `gimli`, with whole-parse safety budgets,
//! atomic CU rollback (`DWARF_PARTIAL`), two-pass local DIE skipping, and split-DWARF
//! companion coordination.

use std::collections::{BTreeMap, HashMap, HashSet};

use gimli::{
    Abbreviations, AttributeValue, DebugInfo, DebugInfoOffset, DebugTypes, DwAt, DwForm, DwTag,
    EndianSlice, LittleEndian as GimliLE, Reader, UnitHeader, UnitOffset, UnitType,
};

use super::model::{
    CompanionRequest, ConstantValue, Diagnostic, DieRecord, DwarfBudgets, DwarfError, DwarfGraph,
    LoadedCompanion, PartialSummary, SubprogramRecord, UnitInfo, VariableRecord, append_diagnostic,
};
use super::sections::{
    AbbrevBudget, DebugSection, SectionBudget, parse_abbreviations_bounded, read_debug_sections,
};
use super::type_identity::normalize_type_declarations;

const MAX_ABBREV_CACHE_ENTRIES: usize = 8;

const DW_TAG_STRUCTURE_TYPE: u16 = 0x13;
const DW_TAG_UNION_TYPE: u16 = 0x17;
const DW_TAG_ENUMERATION_TYPE: u16 = 0x04;
const DW_TAG_ENUMERATOR: u16 = 0x28;
const DW_TAG_TYPEDEF: u16 = 0x16;
const DW_TAG_VARIABLE: u16 = 0x34;
const DW_TAG_CLASS_TYPE: u16 = 0x02;
const DW_TAG_NAMESPACE: u16 = 0x39;
const DW_TAG_SUBPROGRAM: u16 = 0x2e;

fn is_local_tag(tag: u16) -> bool {
    matches!(
        tag,
        0x05 | 0x0a | 0x0b | 0x18 | 0x1d | 0x48 | 0x49 | 0x4109 | 0x410a | DW_TAG_VARIABLE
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

fn is_scope_tag(tag: u16) -> bool {
    matches!(
        tag,
        DW_TAG_NAMESPACE | DW_TAG_CLASS_TYPE | DW_TAG_STRUCTURE_TYPE | DW_TAG_UNION_TYPE
    )
}

fn read_cstr_lossy(data: &[u8], offset: usize) -> String {
    if offset >= data.len() {
        return String::new();
    }
    let slice = &data[offset..];
    let end = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
    String::from_utf8_lossy(&slice[..end]).into_owned()
}

fn resolve_strx(
    index: u64,
    base: u64,
    width: u8,
    str_sec: Option<&DebugSection>,
    str_offsets_sec: Option<&DebugSection>,
) -> String {
    let (Some(str_s), Some(off_s)) = (str_sec, str_offsets_sec) else {
        return String::new();
    };
    let w = u64::from(width);
    let Some(entry_off) = index
        .checked_mul(w)
        .and_then(|delta| base.checked_add(delta))
    else {
        return String::new();
    };
    let Ok(entry_off_usize) = usize::try_from(entry_off) else {
        return String::new();
    };
    let w_usize = usize::from(width);
    if entry_off_usize
        .checked_add(w_usize)
        .is_none_or(|e| e > off_s.data.len())
    {
        return String::new();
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
    let Ok(str_off) = usize::try_from(val) else {
        return String::new();
    };
    read_cstr_lossy(&str_s.data, str_off)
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

struct InputSource {
    sections: HashMap<String, DebugSection>,
    parent_unit_id: Option<usize>,
    parent_key: Option<(usize, u64, u64)>, // (parent_input_idx, section_base, cu_start)
    valid: bool,
}

#[derive(Default)]
struct UnitJournal {
    units: usize,
    variables: usize,
    subprograms: usize,
    skipped: usize,
    keys: Vec<u64>,
    signature: Option<String>,
    parent_updates: Vec<(usize, Option<usize>)>,
}

struct ParentFrame {
    die_off: u64,
    unit_offset: UnitOffset<usize>,
    tag: u16,
    base: u64,
    in_subprogram: bool,
}

struct UnitDraft {
    info: UnitInfo,
    dwo_name_index: Option<u64>,
    comp_dir_index: Option<u64>,
    has_dwo_ref: bool,
}

/// Options controlling `parse_dwarf_internal`.
#[derive(Debug, Clone, Default)]
pub struct ParseOptions {
    pub has_file_path: bool,
    pub budgets: DwarfBudgets,
    /// Preloaded companion `.dwo` buffers provided by the host (after an initial discovery call).
    pub companions: Vec<LoadedCompanion>,
    /// Non-fatal diagnostics collected by the host while reading companion `.dwo` files.
    pub companion_diagnostics: Vec<Diagnostic>,
    /// If the host hit `DWARF_BUDGET_EXCEEDED` while reading companions, record the reason here.
    pub companion_budget_error: Option<String>,
    /// If true, this is the final call (do not return `companion_requests` again).
    pub companions_resolved: bool,
}

#[allow(clippy::too_many_arguments)]
fn read_unit_attributes(
    unit_header: &UnitHeader<EndianSlice<'_, GimliLE>>,
    abbrevs: &Abbreviations,
    attr_offset: UnitOffset<usize>,
    tag: DwTag,
    section_base: u64,
    cu_start: u64,
    unit_id: usize,
    addr_size: u8,
    str_sec: Option<&DebugSection>,
    line_str_sec: Option<&DebugSection>,
    unit_draft: &mut UnitDraft,
    str_offsets_base: &mut u64,
) -> Result<DieRecord, (bool, String)> {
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
        section_base,
        cu_start,
        unit_id,
        addr_size,
        str_sec,
        line_str_sec,
        unit_draft,
        str_offsets_base,
    )
}

/// Parses DWARF debug information from an ELF32 LE buffer using `gimli`.
pub fn parse_dwarf_internal(elf: &[u8], options: &ParseOptions) -> Result<DwarfGraph, DwarfError> {
    let budgets = options.budgets;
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

    let mut inputs: Vec<InputSource> = vec![InputSource {
        sections: primary_sections,
        parent_unit_id: None,
        parent_key: None,
        valid: true,
    }];

    // Preload any companions provided by the host (recording section decompression errors / budgets).
    let mut companion_map: HashMap<usize, Vec<&LoadedCompanion>> = HashMap::new();
    for comp in &options.companions {
        companion_map
            .entry(comp.parent_unit_id)
            .or_default()
            .push(comp);
    }

    let mut dies: BTreeMap<u64, DieRecord> = BTreeMap::new();
    let mut children_map: BTreeMap<u64, Vec<u64>> = BTreeMap::new();
    let mut parent_of: BTreeMap<u64, u64> = BTreeMap::new();
    let mut variable_offsets: Vec<u64> = Vec::new();
    let mut subprogram_offsets: Vec<u64> = Vec::new();
    let mut signatures: HashMap<String, u64> = HashMap::new();
    let mut units: Vec<UnitDraft> = Vec::new();
    let mut skipped_offsets: Vec<u64> = Vec::new();

    let mut abbrev_cache = AbbrevCache::new();
    let mut abbrev_budget = AbbrevBudget {
        abbrevs: 0,
        attrs: 0,
        max_abbrevs: budgets.abbrevs,
        max_attrs: budgets.attrs,
    };
    let mut total_units: usize = 0;
    let mut total_dies: usize = 0;
    let mut retain_locals = false;
    let mut partial_stop: Option<(String, usize, Option<&'static str>, usize)> = None;
    let mut companion_requests: Vec<CompanionRequest> = Vec::new();
    let mut loaded_companion_paths: HashSet<String> = HashSet::new();

    let mut persistent_diagnostics: Vec<Diagnostic> = std::mem::take(&mut diagnostics);
    let mut companion_section_budget_err: Option<String> = None;

    for pass in 0..2 {
        let mut pass_diagnostics: Vec<Diagnostic> = persistent_diagnostics.clone();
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
                    // Clone Arc-like slices by taking references safely via split borrows:
                    // Since inputs[input_idx].sections is immutable during this section loop,
                    // borrow it directly!
                    let mut deferred_parent_rebinds: Vec<(usize, usize)> = Vec::new();
                    let input_ref = &inputs[input_idx];
                    let section = input_ref.sections.get(section_name).unwrap();
                    let abbrev_sec = input_ref.sections.get(".debug_abbrev").unwrap();
                    let str_sec = input_ref.sections.get(".debug_str");
                    let line_str_sec = input_ref.sections.get(".debug_line_str");
                    let buf = section.data.as_slice();
                    let info_end = buf.len();
                    let parent_unit_id = input_ref.parent_unit_id;
                    let parent_addr_base = parent_unit_id
                        .and_then(|pid| units.get(pid))
                        .map_or(0, |u| u.info.addr_base);

                    abbrev_cache.clear();
                    let mut p: usize = 0;
                    while p + 4 <= info_end {
                        pos_input = input_idx;
                        pos_section = Some(section_name);
                        pos_offset = p;

                        total_units += 1;
                        if total_units > budgets.units {
                            return Err(DwarfError::budget(
                                "DWARF compilation unit budget exceeded",
                            ));
                        }

                        let cu_start = p;
                        journal = Some(UnitJournal {
                            units: units.len(),
                            variables: variable_offsets.len(),
                            subprograms: subprogram_offsets.len(),
                            skipped: skipped_offsets.len(),
                            keys: Vec::new(),
                            signature: None,
                            parent_updates: Vec::new(),
                        });

                        let raw_len = u32::from_le_bytes(buf[p..p + 4].try_into().unwrap());
                        let (header_size, unit_length, offset_size): (usize, u64, u8) = if raw_len
                            == 0xffff_ffff
                        {
                            if p + 12 > info_end {
                                append_diagnostic(
                                    &mut pass_diagnostics,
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
                                    &mut pass_diagnostics,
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
                                &mut pass_diagnostics,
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
                                &mut pass_diagnostics,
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
                            DebugInfo::new(unit_slice, GimliLE)
                                .header_from_offset(DebugInfoOffset(0))
                        };

                        let unit_header = match header_res {
                            Ok(hdr) => hdr,
                            Err(e) => {
                                append_diagnostic(
                                    &mut pass_diagnostics,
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
                                &mut pass_diagnostics,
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
                                &mut pass_diagnostics,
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
                                        &mut pass_diagnostics,
                                        Diagnostic::simple(
                                            "DWARF_CU_INVALID",
                                            "header",
                                            err.message,
                                        )
                                        .with_offset((cu_start + header_size) as u64),
                                    )?;
                                    p = cu_end;
                                    journal = None;
                                    continue;
                                }
                            }
                        }
                        let abbrevs = abbrev_cache.get(abbrev_off).unwrap();

                        // Walk DIEs using `gimli::EntriesRaw`.
                        let mut entries = match unit_header.entries_raw(abbrevs, None) {
                            Ok(entries) => entries,
                            Err(e) => {
                                append_diagnostic(
                                    &mut pass_diagnostics,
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
                                if let Some(&existing) = signatures.get(&sig) {
                                    let _ = existing;
                                } else {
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

                        let mut str_offsets_base: u64 = if parent_unit_id.is_some() && version < 5 {
                            0
                        } else if offset_size == 8 {
                            16
                        } else {
                            8
                        };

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

                        // On Pass 1 retry, rebind any companion input whose parent matched this unit.
                        if retain_locals {
                            for (ci, comp_in) in inputs.iter().enumerate() {
                                if comp_in.parent_key
                                    == Some((input_idx, section_base, cu_start as u64))
                                    && let Some(ref mut j) = journal
                                {
                                    j.parent_updates.push((ci, comp_in.parent_unit_id));
                                }
                            }
                        }
                        let mut parent_stack: Vec<ParentFrame> = Vec::new();
                        let mut attr_error: Option<(bool, String, u64)> = None;

                        while !entries.is_empty() {
                            total_dies += 1;
                            if total_dies > budgets.dies {
                                return Err(DwarfError::budget("DWARF DIE budget exceeded"));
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
                            let skip_local = !retain_locals
                                && parent_info
                                    .is_some_and(|pf| pf.in_subprogram && is_local_scope(pf.tag))
                                && is_local_tag(tag.0)
                                && !abbrev
                                    .attributes()
                                    .iter()
                                    .any(|a| is_unit_attribute(a.name().0));

                            let mut kept_rec: Option<DieRecord> = None;
                            if skip_local {
                                let mut keep = false;
                                let mut failed: Option<(bool, String)> = None;
                                for spec in abbrev.attributes() {
                                    match entries.read_attribute(*spec) {
                                        Ok(attr) => {
                                            if matches!(
                                                attr.value(),
                                                AttributeValue::DebugTypesRef(_)
                                            ) {
                                                keep = true;
                                            }
                                            if attr.name() == DwAt(0x02) {
                                                let blk = match attr.value() {
                                                    AttributeValue::Exprloc(e) => Some(e.0.slice()),
                                                    AttributeValue::Block(b) => Some(b.slice()),
                                                    _ => None,
                                                };
                                                if blk.is_some_and(|b| {
                                                    has_static_location(b, addr_size)
                                                }) {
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
                                        section_base,
                                        cu_start as u64,
                                        unit_id,
                                        addr_size,
                                        str_sec,
                                        line_str_sec,
                                        unit_draft,
                                        &mut str_offsets_base,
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
                                // Advance `entries` past attributes while decoding via `read_unit_attributes`
                                // or decode directly from `entries`! To avoid reading twice, decode right here
                                // by delegating to `read_unit_attributes`? Better: decode directly in-place on `entries`
                                // by calling a helper taking `&mut EntriesRaw` so each DIE is read ONCE!
                                let unit_draft = &mut units[unit_id];
                                match read_record_from_entries(
                                    &mut entries,
                                    abbrev.attributes(),
                                    tag,
                                    section_base,
                                    cu_start as u64,
                                    unit_id,
                                    addr_size,
                                    str_sec,
                                    line_str_sec,
                                    unit_draft,
                                    &mut str_offsets_base,
                                ) {
                                    Ok(rec) => kept_rec = Some(rec),
                                    Err((unsup, msg)) => {
                                        // Preserve malformed retained child row in childrenMap/parentOf
                                        // for conservative layout budgets (matches test/dwarf-parse.test.js).
                                        if let Some(pf) = parent_stack.last() {
                                            children_map
                                                .entry(pf.die_off)
                                                .or_default()
                                                .push(die_off);
                                            parent_of.insert(die_off, pf.die_off);
                                            if let Some(ref mut j) = journal {
                                                j.keys.push(pf.die_off);
                                                j.keys.push(die_off);
                                            }
                                        }
                                        attr_error = Some((
                                            unsup,
                                            msg,
                                            (cu_start + die_unit_offset.0) as u64,
                                        ));
                                        break;
                                    }
                                }
                            }

                            units[unit_id].info.str_base = str_offsets_base;

                            if let Some(mut rec) = kept_rec {
                                // Materialize any deferred skipped ancestors on parent_stack.
                                let mut first = parent_stack.len();
                                while first > 0
                                    && !dies.contains_key(&parent_stack[first - 1].die_off)
                                {
                                    first -= 1;
                                }
                                for idx in first..parent_stack.len() {
                                    let frame = &parent_stack[idx];
                                    let mut dummy_base = frame.base;
                                    let unit_draft = &mut units[unit_id];
                                    if let Ok(mut anc) = read_unit_attributes(
                                        &unit_header,
                                        abbrevs,
                                        frame.unit_offset,
                                        DwTag(frame.tag),
                                        section_base,
                                        cu_start as u64,
                                        unit_id,
                                        addr_size,
                                        str_sec,
                                        line_str_sec,
                                        unit_draft,
                                        &mut dummy_base,
                                    ) {
                                        if anc.strx.is_some() || anc.linkage_strx.is_some() {
                                            anc.extra_mut().base = Some(frame.base);
                                        }
                                        let anc_parent = if idx > 0 {
                                            Some(parent_stack[idx - 1].die_off)
                                        } else {
                                            None
                                        };
                                        store_record(
                                            frame.die_off,
                                            anc,
                                            anc_parent,
                                            &mut dies,
                                            &mut children_map,
                                            &mut parent_of,
                                            &mut variable_offsets,
                                            &mut subprogram_offsets,
                                            journal.as_mut(),
                                        );
                                    }
                                }
                                if rec.strx.is_some() || rec.linkage_strx.is_some() {
                                    rec.extra_mut().base = Some(str_offsets_base);
                                }
                                let parent_off = parent_stack.last().map(|pf| pf.die_off);
                                store_record(
                                    die_off,
                                    rec,
                                    parent_off,
                                    &mut dies,
                                    &mut children_map,
                                    &mut parent_of,
                                    &mut variable_offsets,
                                    &mut subprogram_offsets,
                                    journal.as_mut(),
                                );
                            } else {
                                skipped_offsets.push(die_off);
                            }

                            if has_children {
                                let in_subprogram =
                                    parent_stack.last().is_some_and(|pf| pf.in_subprogram)
                                        || tag.0 == DW_TAG_SUBPROGRAM;
                                parent_stack.push(ParentFrame {
                                    die_off,
                                    unit_offset: die_unit_offset,
                                    tag: tag.0,
                                    base: str_offsets_base,
                                    in_subprogram,
                                });
                            }
                        }

                        if let Some((is_unsup, msg, err_off)) = attr_error {
                            append_diagnostic(
                                &mut pass_diagnostics,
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

                        // Commit parent_updates after the section borrow drops.
                        if retain_locals && let Some(ref j) = journal {
                            for &(ci, _) in &j.parent_updates {
                                deferred_parent_rebinds.push((ci, unit_id));
                            }
                        }

                        p = cu_end;
                        journal = None;
                    }
                    journal = None;
                    section_base += info_end as u64 + 1;
                    for (ci, new_parent_uid) in deferred_parent_rebinds {
                        inputs[ci].parent_unit_id = Some(new_parent_uid);
                    }
                }

                pos_section = None;

                // Handle split-DWARF skeleton units belonging to `input_idx`.
                let str_sec = inputs[input_idx].sections.get(".debug_str");
                let str_off_sec = inputs[input_idx].sections.get(".debug_str_offsets");
                let mut dwo_units: Vec<usize> = Vec::new();
                for (uid, u) in units.iter_mut().enumerate() {
                    if u.info.input_index != input_idx || !u.has_dwo_ref {
                        continue;
                    }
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
                    dwo_units.push(uid);
                }

                if !dwo_units.is_empty() {
                    if retain_locals {
                        if input_idx == 0 && options.companions_resolved {
                            if let Some(ref reason) = options.companion_budget_error {
                                return Err(DwarfError::budget(reason.clone()));
                            }
                            if let Some(ref reason) = companion_section_budget_err {
                                return Err(DwarfError::budget(reason.clone()));
                            }
                        }
                    } else if !options.has_file_path {
                        for _ in dwo_units {
                            let diag = Diagnostic::simple(
                                "DWARF_COMPANION_MISSING",
                                "sections",
                                "Split DWARF requires the ELF path and its matching .dwo file",
                            );
                            append_diagnostic(&mut pass_diagnostics, diag.clone())?;
                            let _ = append_diagnostic(&mut persistent_diagnostics, diag);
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
                        // Attach preloaded companions (or propagate companion budget stop).
                        for diag in &options.companion_diagnostics {
                            append_diagnostic(&mut pass_diagnostics, diag.clone())?;
                            let _ = append_diagnostic(&mut persistent_diagnostics, diag.clone());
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
                                        let diag = Diagnostic::simple(
                                            "DWARF_COMPANION_MISSING",
                                            "sections",
                                            "Split DWARF companion count exceeds 32",
                                        );
                                        append_diagnostic(&mut pass_diagnostics, diag.clone())?;
                                        let _ =
                                            append_diagnostic(&mut persistent_diagnostics, diag);
                                        continue;
                                    }
                                    let diag_start = pass_diagnostics.len();
                                    let comp_sections = match read_debug_sections(
                                        &comp.bytes,
                                        &mut pass_diagnostics,
                                        &mut section_budget,
                                    ) {
                                        Ok(s) => s,
                                        Err(err) => {
                                            for d in &pass_diagnostics[diag_start..] {
                                                let _ = append_diagnostic(
                                                    &mut persistent_diagnostics,
                                                    d.clone(),
                                                );
                                            }
                                            if err.code == "DWARF_BUDGET_EXCEEDED" {
                                                companion_section_budget_err =
                                                    Some(err.message.clone());
                                            }
                                            return Err(err);
                                        }
                                    };
                                    for d in &pass_diagnostics[diag_start..] {
                                        let _ = append_diagnostic(
                                            &mut persistent_diagnostics,
                                            d.clone(),
                                        );
                                    }
                                    let parent_key = (
                                        units[uid].info.input_index,
                                        units[uid].info.section_base,
                                        units[uid].info.cu_start,
                                    );
                                    inputs.push(InputSource {
                                        sections: comp_sections,
                                        parent_unit_id: Some(uid),
                                        parent_key: Some(parent_key),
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

        // If we are in discovery mode and found split-DWARF companions to load on the host,
        // return early with `companion_requests`.
        if !companion_requests.is_empty() && !options.companions_resolved {
            return Ok(DwarfGraph {
                companion_requests,
                diagnostics: pass_diagnostics,
                ..DwarfGraph::default()
            });
        }

        if let Err(err) = parse_res {
            if err.code != "DWARF_BUDGET_EXCEEDED" {
                return Err(err);
            }
            // Atomic rollback of the in-progress unit.
            if let Some(j) = journal.take() {
                for key in j.keys {
                    dies.remove(&key);
                    children_map.remove(&key);
                    parent_of.remove(&key);
                }
                units.truncate(j.units);
                variable_offsets.truncate(j.variables);
                subprogram_offsets.truncate(j.subprograms);
                skipped_offsets.truncate(j.skipped);
                if let Some(sig) = j.signature {
                    signatures.remove(&sig);
                }
                for (ci, old_parent) in j.parent_updates {
                    inputs[ci].parent_unit_id = old_parent;
                }
            }
            partial_stop = Some((err.message, pos_input, pos_section, pos_offset));
        }

        diagnostics = pass_diagnostics;

        // Check whether any retained DIE references a skipped local offset.
        let mut needs_locals = false;
        if !skipped_offsets.is_empty() {
            for die in dies.values() {
                let refs = [
                    die.type_ref,
                    die.abstract_origin_ref,
                    die.specification_ref,
                    die.type_signature
                        .as_deref()
                        .and_then(|s| signatures.get(s).copied()),
                    die.definition_signature
                        .as_deref()
                        .and_then(|s| signatures.get(s).copied()),
                ];
                if refs
                    .into_iter()
                    .flatten()
                    .any(|r| !dies.contains_key(&r) && skipped_offsets.binary_search(&r).is_ok())
                {
                    needs_locals = true;
                    break;
                }
            }
        }
        if !needs_locals || pass == 1 {
            break;
        }
        // Reset state for Pass 1 full retention (reusing decoded sections & companion inputs).
        retain_locals = true;
        partial_stop = None;
        dies.clear();
        children_map.clear();
        parent_of.clear();
        variable_offsets.clear();
        subprogram_offsets.clear();
        skipped_offsets.clear();
        signatures.clear();
        units.clear();
        total_units = 0;
        total_dies = 0;
        abbrev_budget.abbrevs = 0;
        abbrev_budget.attrs = 0;
        abbrev_cache.clear();
    }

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
        dies.retain(|_, d| {
            let Some(uid) = d.unit_id else {
                return true;
            };
            let Some(u) = units.get(uid) else {
                return true;
            };
            let inp = &inputs[u.info.input_index];
            inp.parent_unit_id.is_none() || inp.valid
        });
    }

    // Post-parse resolution: signatures, indexed addresses, strx names (only DIEs with extras).
    let deferred_keys: Vec<u64> = dies
        .iter()
        .filter_map(|(&k, d)| {
            let ex = d.extra.as_deref()?;
            (ex.type_signature.is_some()
                || ex.definition_signature.is_some()
                || ex.address_index.is_some()
                || ex.strx.is_some()
                || ex.linkage_strx.is_some())
            .then_some(k)
        })
        .collect();
    for key in &deferred_keys {
        let (type_sig, def_sig, addr_idx, strx, linkage_strx, unit_id, base) = {
            let d = &dies[key];
            (
                d.type_signature.clone(),
                d.definition_signature.clone(),
                d.address_index,
                d.strx,
                d.linkage_strx,
                d.unit_id,
                d.base.unwrap_or(0),
            )
        };

        if let Some(sig) = type_sig {
            if let Some(&target) = signatures.get(&sig) {
                dies.get_mut(key).unwrap().extra_mut().type_ref = Some(target);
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
        if let Some(sig) = def_sig {
            if let Some(&def_ref) = signatures.get(&sig)
                && dies.contains_key(&def_ref)
            {
                let d = dies.get_mut(key).unwrap();
                d.tag = DW_TAG_TYPEDEF;
                let ex = d.extra_mut();
                ex.type_ref = Some(def_ref);
                ex.is_decl = false;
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

        if let Some(aidx) = addr_idx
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
                dies.get_mut(key).unwrap().extra_mut().address = Some(addr);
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
            if dies[key].name.is_none()
                && let Some(idx) = strx
            {
                let resolved = resolve_strx(idx, base, u.info.offset_size, str_sec, str_off_sec);
                dies.get_mut(key).unwrap().extra_mut().name = Some(resolved);
            }
            if dies[key].linkage_name.is_none()
                && let Some(idx) = linkage_strx
            {
                let resolved = resolve_strx(idx, base, u.info.offset_size, str_sec, str_off_sec);
                dies.get_mut(key).unwrap().extra_mut().linkage_name = Some(resolved);
            }
        }
    }

    // Capture unit root sourceName and compDir.
    for d in dies.values() {
        if is_unit_tag(d.tag)
            && d.extra.is_some()
            && let Some(ref name) = d.name
            && !has_control_chars(name)
            && let Some(uid) = d.unit_id
            && let Some(u) = units.get_mut(uid)
        {
            if u.info.source_name.as_deref().unwrap_or("").is_empty() {
                u.info.source_name = Some(name.clone());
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
    }

    // Out-of-line nested definitions inherit name from DW_AT_specification.
    let spec_keys: Vec<u64> = dies
        .iter()
        .filter_map(|(&k, d)| {
            let ex = d.extra.as_deref()?;
            (matches!(
                d.tag,
                DW_TAG_STRUCTURE_TYPE
                    | DW_TAG_CLASS_TYPE
                    | DW_TAG_UNION_TYPE
                    | DW_TAG_ENUMERATION_TYPE
            ) && ex.specification_ref.is_some()
                && !ex.name.as_deref().is_some_and(|s| !s.is_empty()))
            .then_some(k)
        })
        .collect();
    for key in &spec_keys {
        let Some(d) = dies.get(key) else {
            continue;
        };
        let mut cur_spec = d.specification_ref;
        let mut seen = HashSet::new();
        let mut inherited_name: Option<String> = None;
        while let Some(sref) = cur_spec {
            if seen.len() >= 16 || !seen.insert(sref) {
                break;
            }
            let Some(target) = dies.get(&sref) else {
                break;
            };
            if let Some(ref nm) = target.name
                && !nm.is_empty()
            {
                inherited_name = Some(nm.clone());
                break;
            }
            cur_spec = target.specification_ref;
        }
        if let Some(nm) = inherited_name {
            dies.get_mut(key).unwrap().extra_mut().name = Some(nm);
        }
    }

    // Build C++ qualified names from scope chains.
    let scope_prefix = |die_off: u64, dies: &BTreeMap<u64, DieRecord>| -> Vec<String> {
        let mut parts = Vec::new();
        let mut cur = parent_of.get(&die_off).copied();
        let mut guard = 0usize;
        while let Some(off) = cur {
            if guard >= 64 {
                break;
            }
            guard += 1;
            let Some(d) = dies.get(&off) else {
                break;
            };
            if is_scope_tag(d.tag)
                && let Some(ref nm) = d.name
                && !nm.is_empty()
            {
                parts.push(nm.clone());
            }
            cur = parent_of.get(&off).copied();
        }
        parts.reverse();
        parts
    };

    let build_qualified_name =
        |scope_off: u64, name: &str, dies: &BTreeMap<u64, DieRecord>| -> String {
            let mut parts = scope_prefix(scope_off, dies);
            if parts.is_empty()
                && let Some(d) = dies.get(&scope_off)
            {
                for alt_ref in [d.specification_ref, d.abstract_origin_ref]
                    .into_iter()
                    .flatten()
                {
                    let alt = scope_prefix(alt_ref, dies);
                    if !alt.is_empty() {
                        parts = alt;
                        break;
                    }
                }
            }
            if parts.is_empty() {
                name.to_string()
            } else {
                format!("{}::{name}", parts.join("::"))
            }
        };

    let mut qtype_updates: Vec<(u64, String)> = Vec::new();
    for (&off, d) in &dies {
        if (is_scope_tag(d.tag) || d.tag == DW_TAG_ENUMERATION_TYPE)
            && d.extra.is_some()
            && let Some(ref nm) = d.name
            && !nm.is_empty()
        {
            let target_scope = d.specification_ref.unwrap_or(off);
            qtype_updates.push((off, build_qualified_name(target_scope, nm, &dies)));
        }
    }
    for (off, qname) in qtype_updates {
        dies.get_mut(&off).unwrap().extra_mut().qualified_type_name = Some(qname);
    }

    let mut enum_qname_updates: Vec<(u64, String)> = Vec::new();
    for (&off, d) in &dies {
        if d.tag != DW_TAG_ENUMERATOR || d.extra.is_none() {
            continue;
        }
        let Some(ref nm) = d.name else {
            continue;
        };
        if nm.is_empty() {
            continue;
        }
        let parent = parent_of.get(&off).and_then(|p| dies.get(p));
        let qn = if let Some(p) = parent
            && p.enum_class
            && let Some(ref pqn) = p.qualified_type_name
            && !pqn.is_empty()
        {
            format!("{pqn}::{nm}")
        } else {
            build_qualified_name(off, nm, &dies)
        };
        enum_qname_updates.push((off, qn));
    }
    for (off, qn) in enum_qname_updates {
        dies.get_mut(&off).unwrap().extra_mut().qualified_name = Some(qn);
    }

    let unit_infos: Vec<UnitInfo> = units.into_iter().map(|u| u.info).collect();

    let mut graph = DwarfGraph {
        dies,
        children_map,
        parent_of,
        units: unit_infos,
        variables: Vec::new(),
        subprograms: Vec::new(),
        diagnostics,
        partial,
        companion_requests: Vec::new(),
    };

    normalize_type_declarations(&mut graph);

    // Resolve variable & subprogram identities across abstract_origin / specification.
    fn resolve_identity(
        die_off: u64,
        dies: &BTreeMap<u64, DieRecord>,
        seen: &mut HashSet<u64>,
    ) -> (String, Option<u64>, String, u64) {
        if seen.len() >= 16 || !seen.insert(die_off) {
            return (String::new(), None, String::new(), die_off);
        }
        let Some(die) = dies.get(&die_off) else {
            return (String::new(), None, String::new(), die_off);
        };
        let mut name = die.name.clone().unwrap_or_default();
        let mut type_ref = die.type_ref;
        let mut linkage_name = die.linkage_name.clone().unwrap_or_default();
        let mut scope_off = die_off;
        for parent_ref in [die.abstract_origin_ref, die.specification_ref]
            .into_iter()
            .flatten()
        {
            let mut branch_seen = seen.clone();
            let (in_name, in_type, in_link, in_scope) =
                resolve_identity(parent_ref, dies, &mut branch_seen);
            if name.is_empty() && !in_name.is_empty() {
                name = in_name;
                scope_off = in_scope;
            }
            if type_ref.is_none() {
                type_ref = in_type;
            }
            if linkage_name.is_empty() && !in_link.is_empty() {
                linkage_name = in_link;
            }
        }
        (name, type_ref, linkage_name, scope_off)
    }

    let scope_prefix_final = |die_off: u64, g: &DwarfGraph| -> Vec<String> {
        let mut parts = Vec::new();
        let mut cur = g.parent_of.get(&die_off).copied();
        let mut guard = 0usize;
        while let Some(off) = cur {
            if guard >= 64 {
                break;
            }
            guard += 1;
            let Some(d) = g.dies.get(&off) else {
                break;
            };
            if is_scope_tag(d.tag)
                && let Some(ref nm) = d.name
                && !nm.is_empty()
            {
                parts.push(nm.clone());
            }
            cur = g.parent_of.get(&off).copied();
        }
        parts.reverse();
        parts
    };

    let qualified_final = |scope_off: u64, name: &str, g: &DwarfGraph| -> String {
        let mut parts = scope_prefix_final(scope_off, g);
        if parts.is_empty()
            && let Some(d) = g.dies.get(&scope_off)
        {
            for alt_ref in [d.specification_ref, d.abstract_origin_ref]
                .into_iter()
                .flatten()
            {
                let alt = scope_prefix_final(alt_ref, g);
                if !alt.is_empty() {
                    parts = alt;
                    break;
                }
            }
        }
        if parts.is_empty() {
            name.to_string()
        } else {
            format!("{}::{name}", parts.join("::"))
        }
    };

    let mut variables = Vec::new();
    for die_off in variable_offsets {
        let Some(concrete) = graph.dies.get(&die_off) else {
            continue;
        };
        if concrete.has_addr != Some(true) || concrete.invalid_unit {
            continue;
        }
        let mut seen = HashSet::new();
        let (name, type_ref, linkage_name, scope_off) =
            resolve_identity(die_off, &graph.dies, &mut seen);
        if name.is_empty() {
            continue;
        }
        let qualified_name = qualified_final(scope_off, &name, &graph);
        let source_file = concrete
            .unit_id
            .and_then(|uid| graph.units.get(uid))
            .map(|u| unit_source_file(u, &graph.units))
            .unwrap_or_default();
        variables.push(VariableRecord {
            name,
            type_ref,
            linkage_name,
            qualified_name,
            source_file,
            address: concrete.address,
            unit_id: concrete.unit_id,
            die_offset: Some(die_off),
        });
    }

    let mut subprograms = Vec::new();
    for die_off in subprogram_offsets {
        if !graph.dies.contains_key(&die_off) {
            continue;
        }
        let mut seen = HashSet::new();
        let (name, _, linkage_name, scope_off) = resolve_identity(die_off, &graph.dies, &mut seen);
        if name.is_empty() {
            continue;
        }
        let qualified_name = qualified_final(scope_off, &name, &graph);
        subprograms.push(SubprogramRecord {
            name,
            linkage_name,
            qualified_name,
        });
    }

    graph.variables = variables;
    graph.subprograms = subprograms;
    Ok(graph)
}

#[allow(clippy::too_many_arguments)]
fn read_record_from_entries(
    entries: &mut gimli::EntriesRaw<'_, '_, EndianSlice<'_, GimliLE>>,
    specs: &[gimli::AttributeSpecification],
    tag: DwTag,
    section_base: u64,
    cu_start: u64,
    unit_id: usize,
    addr_size: u8,
    str_sec: Option<&DebugSection>,
    line_str_sec: Option<&DebugSection>,
    unit_draft: &mut UnitDraft,
    str_offsets_base: &mut u64,
) -> Result<DieRecord, (bool, String)> {
    let mut rec = DieRecord {
        tag: tag.0,
        unit_id: Some(unit_id),
        ..DieRecord::default()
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
        let as_u64 = |v: &AttributeValue<EndianSlice<'_, GimliLE>>| -> Option<u64> {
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
        };
        let as_flag = |v: &AttributeValue<EndianSlice<'_, GimliLE>>| -> bool {
            match v {
                AttributeValue::Flag(b) => *b,
                AttributeValue::Data1(x) => *x != 0,
                AttributeValue::Udata(x) => *x != 0,
                _ => false,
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
                } else if let Some(v) = as_u64(&val) {
                    unit_draft.info.dwo_id = Some(v.to_string());
                }
            }
            DwAt(0x73) | DwAt(0x2133) => {
                if let Some(v) = as_u64(&val) {
                    unit_draft.info.addr_base = v;
                }
            }
            DwAt(0x72) => {
                if let Some(v) = as_u64(&val) {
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
                    rec.extra_mut().constant_value = cv;
                }
            }
            DwAt(0x03) => {
                if let Some(s) = as_string(&val) {
                    rec.extra_mut().name = Some(s);
                } else if let Some(idx) = as_strx(&val) {
                    rec.extra_mut().strx = Some(idx);
                }
            }
            DwAt(0x6e) => {
                if let Some(s) = as_string(&val) {
                    rec.extra_mut().linkage_name = Some(s);
                } else if let Some(idx) = as_strx(&val) {
                    rec.extra_mut().linkage_strx = Some(idx);
                }
            }
            DwAt(0x2007) => {
                // DW_AT_MIPS_linkage_name (DWARF v2/v3 GCC, e.g. older WCH RISC-V / ESP-IDF toolchains).
                // Standard DW_AT_linkage_name (0x6e) takes precedence when both are present.
                if rec.linkage_name.is_none() && rec.linkage_strx.is_none() {
                    if let Some(s) = as_string(&val) {
                        rec.extra_mut().linkage_name = Some(s);
                    } else if let Some(idx) = as_strx(&val) {
                        rec.extra_mut().linkage_strx = Some(idx);
                    }
                }
            }
            DwAt(0x4c) => {
                if let Some(v) = as_u64(&val) {
                    rec.extra_mut().virtuality = Some(v);
                }
            }
            DwAt(0x34) => {
                if as_flag(&val) {
                    rec.extra_mut().is_artificial = true;
                }
            }
            DwAt(0x49) => {
                if let Some(r) = as_ref(&val) {
                    rec.extra_mut().type_ref = Some(r);
                } else if let Some(sig) = as_sig(&val) {
                    rec.extra_mut().type_signature = Some(sig);
                }
            }
            DwAt(0x69) => {
                if let Some(sig) = as_sig(&val) {
                    rec.extra_mut().definition_signature = Some(sig);
                }
            }
            DwAt(0x31) => {
                if let Some(r) = as_ref(&val) {
                    rec.extra_mut().abstract_origin_ref = Some(r);
                }
            }
            DwAt(0x47) => {
                if let Some(r) = as_ref(&val) {
                    rec.extra_mut().specification_ref = Some(r);
                }
            }
            DwAt(0x0b) => {
                if let Some(v) = as_u64(&val) {
                    rec.extra_mut().byte_size = Some(v);
                }
            }
            DwAt(0x3e) => {
                if let Some(v) = as_u64(&val) {
                    rec.extra_mut().encoding = u16::try_from(v).ok();
                }
            }
            DwAt(0x6d) => {
                if as_flag(&val) {
                    rec.extra_mut().enum_class = true;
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
                    let ex = rec.extra_mut();
                    ex.has_addr = Some(false);
                    if addr_size == 4 && slice[0] == 0x03 && slice.len() == 5 {
                        let addr = u32::from_le_bytes(slice[1..5].try_into().unwrap());
                        ex.address = Some(u64::from(addr));
                        ex.has_addr = Some(true);
                    } else if slice[0] == 0xa1 || slice[0] == 0xfb {
                        let mut r = EndianSlice::new(&slice[1..], GimliLE);
                        if let Ok(idx) = r.read_uleb128()
                            && r.is_empty()
                        {
                            ex.address_index = Some(idx);
                            ex.has_addr = Some(true);
                        }
                    }
                }
            }
            DwAt(0x3c) => {
                if as_flag(&val) {
                    rec.extra_mut().is_decl = true;
                }
            }
            DwAt(0x38) => {
                let ex = rec.extra_mut();
                let block = match val {
                    AttributeValue::Exprloc(expr) => Some(expr.0.slice()),
                    AttributeValue::Block(b) => Some(b.slice()),
                    _ => None,
                };
                if let Some(slice) = block {
                    ex.member_expression = Some(slice.to_vec());
                    if slice.len() > 1 && slice[0] == 0x23 {
                        let mut r = EndianSlice::new(&slice[1..], GimliLE);
                        if let Ok(v) = r.read_uleb128()
                            && r.is_empty()
                            && v <= ((1u64 << 53) - 1)
                        {
                            ex.member_offset = Some(v as i64);
                        }
                    }
                } else if let Some(v) = as_u64(&val)
                    && v <= ((1u64 << 53) - 1)
                {
                    ex.member_offset = Some(v as i64);
                }
                if ex.member_offset.is_none_or(|v| v < 0) {
                    ex.member_offset = None;
                    ex.member_location_unsupported = true;
                }
            }
            DwAt(0x0d) => {
                if let Some(v) = as_u64(&val) {
                    rec.extra_mut().bit_size = i64::try_from(v).ok();
                }
            }
            DwAt(0x0c) => {
                if let Some(v) = as_u64(&val) {
                    rec.extra_mut().bit_offset = i64::try_from(v).ok();
                } else if let AttributeValue::Sdata(v) = val {
                    rec.extra_mut().bit_offset = Some(v);
                }
            }
            DwAt(0x6b) => {
                if let Some(v) = as_u64(&val) {
                    rec.extra_mut().data_bit_offset = i64::try_from(v).ok();
                }
            }
            DwAt(0x37) => {
                if let Some(v) = as_u64(&val) {
                    rec.extra_mut().subrange_count = i64::try_from(v).ok();
                } else if let AttributeValue::Sdata(v) = val {
                    rec.extra_mut().subrange_count = Some(v);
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
                        rec.extra_mut().subrange_count = Some(0);
                    }
                } else {
                    match val {
                        AttributeValue::Data1(v) => {
                            rec.extra_mut().subrange_upper_bound = Some(f64::from(v))
                        }
                        AttributeValue::Data2(v) => {
                            rec.extra_mut().subrange_upper_bound = Some(f64::from(v))
                        }
                        AttributeValue::Data4(v) => {
                            rec.extra_mut().subrange_upper_bound = Some(f64::from(v))
                        }
                        AttributeValue::Data8(v) | AttributeValue::Udata(v) => {
                            if v <= ((1u64 << 53) - 1) {
                                rec.extra_mut().subrange_upper_bound = Some(v as f64);
                            } else {
                                rec.extra_mut().subrange_upper_bound = Some(f64::INFINITY);
                            }
                        }
                        AttributeValue::Sdata(v) => {
                            if v >= -((1i64 << 53) - 1) && v <= ((1i64 << 53) - 1) {
                                rec.extra_mut().subrange_upper_bound = Some(v as f64);
                            } else {
                                rec.extra_mut().subrange_upper_bound = Some(f64::INFINITY);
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

#[allow(clippy::too_many_arguments)]
fn store_record(
    die_off: u64,
    rec: DieRecord,
    parent_off: Option<u64>,
    dies: &mut BTreeMap<u64, DieRecord>,
    children_map: &mut BTreeMap<u64, Vec<u64>>,
    parent_of: &mut BTreeMap<u64, u64>,
    variable_offsets: &mut Vec<u64>,
    subprogram_offsets: &mut Vec<u64>,
    journal: Option<&mut UnitJournal>,
) {
    let tag = rec.tag;
    dies.insert(die_off, rec);
    let mut journal_mut = journal;
    if let Some(ref mut j) = journal_mut {
        j.keys.push(die_off);
    }
    if tag == DW_TAG_VARIABLE {
        variable_offsets.push(die_off);
    }
    if tag == DW_TAG_SUBPROGRAM {
        subprogram_offsets.push(die_off);
    }
    if let Some(poff) = parent_off {
        let entry = children_map.entry(poff);
        let is_new = matches!(entry, std::collections::btree_map::Entry::Vacant(_));
        entry.or_default().push(die_off);
        if is_new && let Some(ref mut j) = journal_mut {
            j.keys.push(poff);
        }
        parent_of.insert(die_off, poff);
    }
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
        assert_eq!(graph.subprograms[0].linkage_name, "_ZN3app4tickEv");
        assert!(graph.diagnostics.iter().any(|d| {
            d.code == "DWARF_CU_INVALID" && d.message == "ELF32 DWARF address size must be 4, got 8"
        }));
    }
}
