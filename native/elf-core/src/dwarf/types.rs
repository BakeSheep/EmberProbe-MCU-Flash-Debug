//! Variable type resolution, display names, symbol binding, member roles, and
//! static composite layout resolution. Mirrors `src/dwarf/types.js`,
//! `src/dwarf/memberRoles.js`, and `src/dwarf/subranges.js`.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

use super::model::{
    ArrayElementNode, CompactDie, CompositeLayout, DwarfError, DwarfGraph, EnumEntry, EnumInfo,
    MAX_COMPOSITE_BYTES, MAX_COMPOSITE_DEPTH, MAX_COMPOSITE_NODES, MAX_TYPE_ALIASES,
    MAX_TYPE_INFO_DEPTH, MemberNode, StdSummary, SymbolRef, VariableTypeInfo,
};
use super::type_identity::{
    TypeComparer, choose_equivalent_type, declaration_matches_definition, is_type_declaration,
};

pub const DW_TAG_ARRAY_TYPE: u16 = 0x01;
pub const DW_TAG_CLASS_TYPE: u16 = 0x02;
pub const DW_TAG_ENUMERATION_TYPE: u16 = 0x04;
pub const DW_TAG_MEMBER: u16 = 0x0d;
pub const DW_TAG_POINTER_TYPE: u16 = 0x0f;
pub const DW_TAG_REFERENCE_TYPE: u16 = 0x10;
pub const DW_TAG_STRUCTURE_TYPE: u16 = 0x13;
pub const DW_TAG_SUBROUTINE_TYPE: u16 = 0x15;
pub const DW_TAG_TYPEDEF: u16 = 0x16;
pub const DW_TAG_UNION_TYPE: u16 = 0x17;
pub const DW_TAG_INHERITANCE: u16 = 0x1c;
pub const DW_TAG_PTR_TO_MEMBER_TYPE: u16 = 0x1f;
pub const DW_TAG_SUBRANGE_TYPE: u16 = 0x21;
pub const DW_TAG_BASE_TYPE: u16 = 0x24;
pub const DW_TAG_CONST_TYPE: u16 = 0x26;
pub const DW_TAG_ENUMERATOR: u16 = 0x28;
pub const DW_TAG_VOLATILE_TYPE: u16 = 0x35;
pub const DW_TAG_RESTRICT_TYPE: u16 = 0x37;
pub const DW_TAG_RVALUE_REFERENCE_TYPE: u16 = 0x42;

pub const DW_ATE_BOOLEAN: u16 = 0x02;
pub const DW_ATE_FLOAT: u16 = 0x04;
pub const DW_ATE_SIGNED: u16 = 0x05;
pub const DW_ATE_SIGNED_CHAR: u16 = 0x06;
pub const DW_ATE_UNSIGNED: u16 = 0x07;
pub const DW_ATE_UNSIGNED_CHAR: u16 = 0x08;
pub const DW_ATE_UTF: u16 = 0x10;

const MAX_SAFE_INT: u64 = (1u64 << 53) - 1;

pub fn is_wrapper_tag(tag: u16) -> bool {
    matches!(
        tag,
        DW_TAG_TYPEDEF | DW_TAG_CONST_TYPE | DW_TAG_VOLATILE_TYPE | DW_TAG_RESTRICT_TYPE
    )
}

pub fn is_composite_tag(tag: u16) -> bool {
    matches!(
        tag,
        DW_TAG_STRUCTURE_TYPE | DW_TAG_CLASS_TYPE | DW_TAG_UNION_TYPE
    )
}

// ============================================================================
// Member roles & std summaries (`src/dwarf/memberRoles.js`)
// ============================================================================

fn bare_type_name(type_name: &str) -> &str {
    type_name
        .strip_prefix("struct ")
        .or_else(|| type_name.strip_prefix("class "))
        .or_else(|| type_name.strip_prefix("union "))
        .unwrap_or(type_name)
}

pub fn is_std_type(type_name: &str) -> bool {
    let bare = bare_type_name(type_name);
    bare.starts_with("std::") || bare.starts_with("__gnu_cxx::") || bare.starts_with("__cxxabiv1::")
}

fn is_reserved_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() >= 2 && bytes[0] == b'_' && (bytes[1] == b'_' || bytes[1].is_ascii_uppercase())
}

pub fn member_role(
    parent_type_name: &str,
    member_name: &str,
    is_base: bool,
    is_artificial: bool,
) -> Option<&'static str> {
    if is_artificial || member_name.starts_with("_vptr.") || member_name.starts_with("_vptr$") {
        return Some("artificial");
    }
    if is_std_type(parent_type_name) && (is_base || is_reserved_name(member_name)) {
        return Some("internal");
    }
    None
}

pub fn std_summary(type_name: &str) -> Option<StdSummary> {
    let bare = bare_type_name(type_name);
    if !is_std_type(bare) {
        return None;
    }
    let after_std = bare.strip_prefix("std::")?;
    if after_std.starts_with("atomic<")
        || after_std.starts_with("__atomic_base<")
        || after_std.starts_with("__atomic_float<")
        || after_std.starts_with("__atomic_ref<")
    {
        return Some(StdSummary {
            kind: "value".to_string(),
            targets: vec!["_M_i".into(), "_M_fp".into(), "_M_p".into()],
            presence: None,
        });
    }
    if after_std.starts_with("array<") {
        return Some(StdSummary {
            kind: "value".to_string(),
            targets: vec!["_M_elems".into()],
            presence: None,
        });
    }
    if after_std.starts_with("chrono::duration<") {
        return Some(StdSummary {
            kind: "value".to_string(),
            targets: vec!["__r".into()],
            presence: None,
        });
    }
    if after_std.starts_with("chrono::time_point<") {
        return Some(StdSummary {
            kind: "value".to_string(),
            targets: vec!["__d".into()],
            presence: None,
        });
    }
    if after_std.starts_with("unique_ptr<")
        || after_std.starts_with("shared_ptr<")
        || after_std.starts_with("weak_ptr<")
    {
        return Some(StdSummary {
            kind: "value".to_string(),
            targets: vec!["_M_head_impl".into(), "_M_ptr".into()],
            presence: None,
        });
    }
    if after_std.starts_with("function<") {
        return Some(StdSummary {
            kind: "function".to_string(),
            targets: vec!["_M_invoker".into()],
            presence: Some(vec!["_M_manager".into()]),
        });
    }
    None
}

// ============================================================================
// Subranges & encoding helpers
// ============================================================================

pub fn encoding_to_watch_type(encoding: Option<u16>, size: u64) -> &'static str {
    match encoding {
        Some(DW_ATE_FLOAT) => match size {
            4 => "f32",
            8 => "f64",
            _ => "",
        },
        Some(DW_ATE_SIGNED | DW_ATE_SIGNED_CHAR) => match size {
            1 => "i8",
            2 => "i16",
            4 => "i32",
            8 => "i64",
            _ => "",
        },
        Some(DW_ATE_UNSIGNED | DW_ATE_UNSIGNED_CHAR | DW_ATE_BOOLEAN | DW_ATE_UTF) => match size {
            1 => "u8",
            2 => "u16",
            4 => "u32",
            8 => "u64",
            _ => "",
        },
        _ => "",
    }
}

pub fn array_dimensions(
    type_ref: u64,
    graph: &DwarfGraph,
    error_prefix: &str,
) -> Result<Vec<u64>, DwarfError> {
    let mut dims = Vec::new();
    let children = graph.children_of(type_ref);
    if children.is_empty() {
        return Ok(dims);
    }
    for &off in children {
        let Some(die) = graph.get_die(off) else {
            continue;
        };
        if die.tag != DW_TAG_SUBRANGE_TYPE {
            continue;
        }
        let count_i64: Option<i64> = if let Some(c) = graph.die_subrange_count(off) {
            Some(c)
        } else if let Some(ub) = graph.die_subrange_upper_bound(off) {
            if !ub.is_finite() || ub.fract() != 0.0 {
                None
            } else {
                let next = ub + 1.0;
                if next < 0.0 || next > MAX_SAFE_INT as f64 {
                    None
                } else {
                    Some(next as i64)
                }
            }
        } else {
            Some(0)
        };
        match count_i64 {
            Some(c) if c >= 0 && (c as u64) <= MAX_SAFE_INT => dims.push(c as u64),
            _ => {
                return Err(DwarfError::budget(format!(
                    "{error_prefix} array dimension exceeds its integer budget"
                )));
            }
        }
    }
    Ok(dims)
}

// ============================================================================
// Alias unwrapping & type info resolution
// ============================================================================

pub struct UnwrappedAliases {
    pub target_ref: Option<u64>,
    pub aliases: Vec<u64>,
    pub unobservable: Option<&'static str>,
}

pub fn unwrap_aliases(
    start_ref: Option<u64>,
    graph: &DwarfGraph,
    active: &HashSet<u64>,
) -> UnwrappedAliases {
    let mut current = start_ref;
    let mut aliases = Vec::new();
    let mut seen = HashSet::new();
    while let Some(r) = current {
        let Some(die) = graph.get_die(r) else {
            break;
        };
        if !is_wrapper_tag(die.tag) {
            break;
        }
        if seen.contains(&r) || active.contains(&r) {
            return UnwrappedAliases {
                target_ref: Some(r),
                aliases,
                unobservable: Some("type-cycle"),
            };
        }
        if aliases.len() >= MAX_TYPE_ALIASES {
            return UnwrappedAliases {
                target_ref: Some(r),
                aliases,
                unobservable: Some("expansion-budget"),
            };
        }
        seen.insert(r);
        aliases.push(r);
        current = die.type_ref_opt();
    }
    UnwrappedAliases {
        target_ref: current,
        aliases,
        unobservable: None,
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResolvedTypeInfo {
    pub kind: String,
    pub type_name: String,
    pub watch_type: String,
    pub byte_size: u64,
    pub is_boolean: bool,
    pub is_const: bool,
    pub is_reference: bool,
    pub is_member_pointer: bool,
    pub is_pointer: bool,
    pub pointer_target: Option<String>,
    pub is_enum: bool,
    pub enum_encoding_inferred: bool,
    pub enum_info: Option<EnumInfo>,
    pub unobservable: Option<String>,
    pub height: usize,
}

impl ResolvedTypeInfo {
    fn unknown() -> Self {
        Self {
            kind: "unknown".to_string(),
            ..Self::default()
        }
    }

    pub fn same_flags(&self, other: &Self) -> bool {
        self.is_boolean == other.is_boolean
            && self.is_const == other.is_const
            && self.is_reference == other.is_reference
            && self.is_member_pointer == other.is_member_pointer
            && self.is_pointer == other.is_pointer
            && self.pointer_target == other.pointer_target
            && self.is_enum == other.is_enum
            && self.enum_encoding_inferred == other.enum_encoding_inferred
            && self.enum_info == other.enum_info
    }
}

fn enum_members(
    ref_key: u64,
    die: &CompactDie,
    graph: &DwarfGraph,
) -> Result<Option<EnumInfo>, DwarfError> {
    let mut entries = Vec::new();
    let mut bytes = 0usize;
    let children = graph.children_of(ref_key);
    if children.is_empty() {
        return Ok(None);
    }
    for &off in children {
        let Some(child) = graph.get_die(off) else {
            continue;
        };
        if child.tag != DW_TAG_ENUMERATOR {
            continue;
        }
        let Some(raw_name) = graph.die_name(child) else {
            return Ok(None);
        };
        if raw_name.is_empty() {
            return Ok(None);
        }
        let Some(cv) = graph.die_constant_value(off) else {
            return Ok(None);
        };
        let value = cv.as_decimal_string();
        let valid_digits = {
            let digits = value.strip_prefix('-').unwrap_or(&value);
            !digits.is_empty() && digits.len() <= 20 && digits.bytes().all(|b| b.is_ascii_digit())
        };
        if !valid_digits {
            return Ok(None);
        }
        let name = graph
            .die_enumerator_qualified_name(off)
            .filter(|s| !s.is_empty())
            .map(|c| c.into_owned())
            .unwrap_or_else(|| raw_name.to_string());
        bytes += name.len() + value.len();
        if entries.len() >= 1024 || bytes > 65_536 {
            return Err(DwarfError::budget("DWARF enum member budget exceeded"));
        }
        entries.push(EnumEntry { name, value });
    }
    if entries.is_empty() {
        return Ok(None);
    }
    let type_name = graph.die_display_name(ref_key, die).into_owned();
    Ok(Some(EnumInfo { type_name, entries }))
}

pub fn resolve_type_info(
    ref_opt: Option<u64>,
    graph: &DwarfGraph,
    cache: &mut HashMap<u64, ResolvedTypeInfo>,
    depth: usize,
    active: &mut HashSet<u64>,
) -> Result<ResolvedTypeInfo, DwarfError> {
    let Some(ref_key) = ref_opt else {
        return Ok(ResolvedTypeInfo::unknown());
    };

    if graph
        .get_die(ref_key)
        .is_some_and(|d| is_wrapper_tag(d.tag))
    {
        let unwrapped = unwrap_aliases(Some(ref_key), graph, active);
        if let Some(unobs) = unwrapped.unobservable {
            let mut res = ResolvedTypeInfo::unknown();
            res.unobservable = Some(unobs.to_string());
            return Ok(res);
        }
        let mut info = resolve_type_info(unwrapped.target_ref, graph, cache, depth, active)?;
        let height = info.height;
        for &alias_ref in unwrapped.aliases.iter().rev() {
            if let Some(alias) = graph.get_die(alias_ref) {
                if alias.tag == DW_TAG_TYPEDEF {
                    let nm = graph.die_display_name(alias_ref, alias);
                    if !nm.is_empty() {
                        info.type_name = nm.into_owned();
                    }
                    if let Some(bs) = graph.die_byte_size(alias_ref, alias)
                        && bs > 0
                    {
                        info.byte_size = bs;
                    }
                } else if alias.tag == DW_TAG_CONST_TYPE {
                    info.is_const = true;
                }
                info.height = height;
                if info.unobservable.is_none() {
                    cache.insert(alias_ref, info.clone());
                }
            }
        }
        return Ok(info);
    }

    if active.contains(&ref_key) {
        let mut res = ResolvedTypeInfo::unknown();
        res.unobservable = Some("type-cycle".to_string());
        return Ok(res);
    }
    if depth > MAX_TYPE_INFO_DEPTH {
        let mut res = ResolvedTypeInfo::unknown();
        res.unobservable = Some("expansion-budget".to_string());
        return Ok(res);
    }
    if let Some(cached) = cache.get(&ref_key)
        && depth + cached.height <= MAX_TYPE_INFO_DEPTH
    {
        return Ok(cached.clone());
    }
    let Some(d) = graph.get_die(ref_key) else {
        return Ok(ResolvedTypeInfo::unknown());
    };
    let nm = graph.die_display_name(ref_key, d);

    let mut height = 0usize;
    let mut unobservable: Option<String> = None;

    active.insert(ref_key);
    let inner_res: Result<ResolvedTypeInfo, DwarfError> = (|| {
        let mut resolve_inner = |r: Option<u64>,
                                 height: &mut usize,
                                 unobs: &mut Option<String>|
         -> Result<ResolvedTypeInfo, DwarfError> {
            let info = resolve_type_info(r, graph, cache, depth + 1, active)?;
            *height = (*height).max(1 + info.height);
            if unobs.is_none() && info.unobservable.is_some() {
                *unobs = info.unobservable.clone();
            }
            Ok(info)
        };

        let mut result = ResolvedTypeInfo::unknown();
        match d.tag {
            DW_TAG_BASE_TYPE => {
                let bs = graph.die_byte_size(ref_key, d).unwrap_or(0);
                let enc = graph.die_encoding(ref_key);
                result.kind = "scalar".to_string();
                result.type_name = if nm.is_empty() {
                    "base".to_string()
                } else {
                    nm.into_owned()
                };
                result.watch_type = encoding_to_watch_type(enc, bs).to_string();
                result.byte_size = bs;
                result.is_boolean = enc == Some(DW_ATE_BOOLEAN);
            }
            DW_TAG_POINTER_TYPE => {
                let tr = d.type_ref_opt();
                let inner = if tr.is_some() {
                    resolve_inner(tr, &mut height, &mut unobservable)?
                } else {
                    ResolvedTypeInfo {
                        type_name: "void".to_string(),
                        ..ResolvedTypeInfo::unknown()
                    }
                };
                let target = if inner.kind == "function" {
                    "function"
                } else if tr.is_none() || (inner.kind == "unknown" && inner.type_name.is_empty()) {
                    "void"
                } else {
                    "data"
                };
                let tn = if inner.type_name.is_empty() {
                    "void"
                } else {
                    &inner.type_name
                };
                result.kind = "scalar".to_string();
                result.type_name = format!("{tn} *");
                result.watch_type = "u32".to_string();
                result.byte_size = 4;
                result.is_pointer = true;
                result.pointer_target = Some(target.to_string());
            }
            DW_TAG_REFERENCE_TYPE | DW_TAG_RVALUE_REFERENCE_TYPE => {
                let tr = d.type_ref_opt();
                let inner = if tr.is_some() {
                    resolve_inner(tr, &mut height, &mut unobservable)?
                } else {
                    ResolvedTypeInfo {
                        type_name: "void".to_string(),
                        ..ResolvedTypeInfo::unknown()
                    }
                };
                let tn = if inner.type_name.is_empty() {
                    "void"
                } else {
                    &inner.type_name
                };
                let suffix = if d.tag == DW_TAG_REFERENCE_TYPE {
                    " &"
                } else {
                    " &&"
                };
                result.kind = "scalar".to_string();
                result.type_name = format!("{tn}{suffix}");
                result.watch_type = "u32".to_string();
                result.byte_size = graph
                    .die_byte_size(ref_key, d)
                    .filter(|&b| b > 0)
                    .unwrap_or(4);
                result.is_reference = true;
            }
            DW_TAG_PTR_TO_MEMBER_TYPE => {
                let tr = d.type_ref_opt();
                let inner = if tr.is_some() {
                    resolve_inner(tr, &mut height, &mut unobservable)?
                } else {
                    ResolvedTypeInfo {
                        type_name: "void".to_string(),
                        ..ResolvedTypeInfo::unknown()
                    }
                };
                let bs = graph
                    .die_byte_size(ref_key, d)
                    .filter(|&b| b > 0)
                    .unwrap_or(if inner.kind == "function" { 8 } else { 4 });
                let tn = if inner.type_name.is_empty() {
                    "function"
                } else {
                    &inner.type_name
                };
                result.kind = "scalar".to_string();
                result.type_name = format!("{tn} member pointer");
                result.watch_type = encoding_to_watch_type(Some(DW_ATE_UNSIGNED), bs).to_string();
                result.byte_size = bs;
                result.is_member_pointer = true;
            }
            DW_TAG_SUBROUTINE_TYPE => {
                result.kind = "function".to_string();
                result.type_name = "function".to_string();
            }
            DW_TAG_ENUMERATION_TYPE => {
                let tr = d.type_ref_opt();
                let underlying = if tr.is_some() {
                    Some(resolve_inner(tr, &mut height, &mut unobservable)?)
                } else {
                    None
                };
                let bs = graph
                    .die_byte_size(ref_key, d)
                    .filter(|&b| b > 0)
                    .or_else(|| underlying.as_ref().map(|u| u.byte_size).filter(|&b| b > 0))
                    .unwrap_or(4);
                let underlying_enc = underlying.as_ref().and_then(|u| {
                    if u.watch_type.starts_with('u') {
                        Some(DW_ATE_UNSIGNED)
                    } else if u.watch_type.starts_with('i') {
                        Some(DW_ATE_SIGNED)
                    } else {
                        None
                    }
                });
                let mut enum_info = enum_members(ref_key, d, graph)?;
                let declared_enc = graph.die_encoding(ref_key).or(underlying_enc);
                let enc = declared_enc.or_else(|| {
                    enum_info.as_ref().map(|info| {
                        if info
                            .entries
                            .iter()
                            .any(|e| e.value.parse::<i128>().is_ok_and(|v| v < 0))
                        {
                            DW_ATE_SIGNED
                        } else {
                            DW_ATE_UNSIGNED
                        }
                    })
                });
                let watch_type = encoding_to_watch_type(enc, bs).to_string();
                if let Some(ref mut info) = enum_info
                    && !watch_type.is_empty()
                {
                    let bits = u32::try_from(bs * 8).unwrap_or(64);
                    let half = 1i128 << (bits.saturating_sub(1));
                    let full = 1i128 << bits;
                    for entry in &mut info.entries {
                        if let Ok(mut val) = entry.value.parse::<i128>() {
                            if watch_type.starts_with('i') && val >= half && val < full {
                                val -= full;
                            }
                            entry.value = val.to_string();
                        }
                    }
                }
                result.kind = "scalar".to_string();
                result.type_name = if nm.is_empty() {
                    "enum".to_string()
                } else {
                    format!("enum {nm}")
                };
                result.watch_type = watch_type.clone();
                result.byte_size = bs;
                result.is_enum = true;
                result.enum_encoding_inferred = declared_enc.is_none() && !watch_type.is_empty();
                result.enum_info = enum_info;
            }
            DW_TAG_STRUCTURE_TYPE => {
                result.kind = "struct".to_string();
                result.type_name = if nm.is_empty() {
                    "struct".to_string()
                } else {
                    format!("struct {nm}")
                };
                result.byte_size = graph.die_byte_size(ref_key, d).unwrap_or(0);
            }
            DW_TAG_CLASS_TYPE => {
                result.kind = "class".to_string();
                result.type_name = if nm.is_empty() {
                    "class".to_string()
                } else {
                    format!("class {nm}")
                };
                result.byte_size = graph.die_byte_size(ref_key, d).unwrap_or(0);
            }
            DW_TAG_UNION_TYPE => {
                result.kind = "union".to_string();
                result.type_name = if nm.is_empty() {
                    "union".to_string()
                } else {
                    format!("union {nm}")
                };
                result.byte_size = graph.die_byte_size(ref_key, d).unwrap_or(0);
            }
            DW_TAG_ARRAY_TYPE => {
                let tr = d.type_ref_opt();
                let inner = if tr.is_some() {
                    resolve_inner(tr, &mut height, &mut unobservable)?
                } else {
                    ResolvedTypeInfo::unknown()
                };
                let dims = array_dimensions(ref_key, graph, "DWARF")?;
                let dims_product: u64 = dims.iter().copied().fold(1u64, u64::saturating_mul);
                let brackets = "[]".repeat(dims.len().max(1));
                result.kind = "array".to_string();
                result.type_name = format!("{}{brackets}", inner.type_name);
                result.byte_size = graph
                    .die_byte_size(ref_key, d)
                    .filter(|&b| b > 0)
                    .unwrap_or_else(|| {
                        if dims.is_empty() {
                            0
                        } else {
                            dims_product.saturating_mul(inner.byte_size)
                        }
                    });
                result.is_const = inner.is_const;
            }
            _ => {
                result.kind = "unknown".to_string();
                result.type_name = nm.into_owned();
                result.byte_size = graph.die_byte_size(ref_key, d).unwrap_or(0);
            }
        }
        Ok(result)
    })();
    active.remove(&ref_key);

    let mut result = inner_res?;
    if let Some(unobs) = unobservable {
        result.watch_type.clear();
        result.unobservable = Some(unobs);
    }
    result.height = height;
    if result.unobservable.is_none() {
        cache.insert(ref_key, result.clone());
    }
    Ok(result)
}

// ============================================================================
// Symbol binding, VariableTypeIndex, buildVariableTypes, buildDisplayNames
// ============================================================================

pub fn bind_variable_symbols(graph: &mut DwarfGraph, symbols: &[SymbolRef]) {
    let mut by_address: HashMap<u64, Option<&SymbolRef>> = HashMap::new();
    for sym in symbols {
        by_address
            .entry(sym.address)
            .and_modify(|slot| *slot = None)
            .or_insert(Some(sym));
    }

    for var in &mut graph.variables {
        let Some(addr) = var.address else {
            continue;
        };
        let Some(Some(sym)) = by_address.get(&addr) else {
            continue;
        };
        if let Some(ref elf_name) = sym.elf_name
            && !elf_name.is_empty()
        {
            let matches = if !var.linkage_name.is_empty() {
                var.linkage_name == *elf_name
            } else {
                var.name == *elf_name
                    || elf_name.starts_with("_Z")
                    || elf_name
                        .strip_prefix(&var.name)
                        .and_then(|s| s.strip_prefix('.'))
                        .is_some_and(|digits| {
                            !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
                        })
            };
            if matches && let Some(prefix) = sym.name.strip_suffix(elf_name.as_str()) {
                var.linkage_name = sym.name.clone();
                let base_q = if var.qualified_name.is_empty() {
                    var.name.clone()
                } else {
                    var.qualified_name.clone()
                };
                var.qualified_name = format!("{prefix}{base_q}");
                continue;
            }
        }
        if !var.linkage_name.is_empty() {
            continue;
        }
        let numbered_static = sym
            .name
            .strip_prefix(&var.name)
            .and_then(|s| s.strip_prefix('.'))
            .is_some_and(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()));
        if sym.name.starts_with("_Z") || numbered_static {
            var.linkage_name = sym.name.clone();
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct IndexedVariable {
    pub var_idx: usize,
    pub type_ref: Option<u64>,
}

pub struct VariableTypeIndex {
    pub order: Vec<String>,
    pub by_name: HashMap<String, IndexedVariable>,
    pub candidates: HashMap<String, Vec<Option<u64>>>,
    pub ambiguous_names: HashSet<String>,
    pub type_cache: HashMap<u64, ResolvedTypeInfo>,
}

fn strip_class_struct(s: &str) -> &str {
    s.strip_prefix("class ")
        .or_else(|| s.strip_prefix("struct "))
        .unwrap_or(s)
}

pub fn create_variable_type_index(graph: &DwarfGraph) -> Result<VariableTypeIndex, DwarfError> {
    let mut type_cache: HashMap<u64, ResolvedTypeInfo> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut by_name: HashMap<String, IndexedVariable> = HashMap::new();
    let mut candidates: HashMap<String, Vec<Option<u64>>> = HashMap::new();
    let mut ambiguous_names: HashSet<String> = HashSet::new();
    let mut comparer = TypeComparer::new();
    let mut active = HashSet::new();

    for (var_idx, var) in graph.variables.iter().enumerate() {
        let key = if !var.linkage_name.is_empty() {
            var.linkage_name.clone()
        } else {
            var.name.clone()
        };
        if key.is_empty() {
            continue;
        }
        if !by_name.contains_key(&key) {
            order.push(key.clone());
            by_name.insert(
                key.clone(),
                IndexedVariable {
                    var_idx,
                    type_ref: var.type_ref,
                },
            );
            candidates.insert(key, vec![var.type_ref]);
            continue;
        }
        if ambiguous_names.contains(&key) {
            continue;
        }
        let group = candidates.get_mut(&key).unwrap();
        if group.contains(&var.type_ref) {
            continue;
        }

        let prev_ref = by_name[&key].type_ref;
        let prev_info = resolve_type_info(prev_ref, graph, &mut type_cache, 0, &mut active)?;
        let cur_info = resolve_type_info(var.type_ref, graph, &mut type_cache, 0, &mut active)?;
        let same_flags = prev_info.same_flags(&cur_info);

        if same_flags
            && declaration_matches_definition(prev_ref, var.type_ref, graph)
            && strip_class_struct(&prev_info.type_name) == strip_class_struct(&cur_info.type_name)
        {
            if is_type_declaration(prev_ref, graph) {
                by_name.insert(
                    key.clone(),
                    IndexedVariable {
                        var_idx,
                        type_ref: var.type_ref,
                    },
                );
                *group = vec![var.type_ref];
            }
            continue;
        }

        group.push(var.type_ref);
        if prev_info.kind != cur_info.kind
            || prev_info.type_name != cur_info.type_name
            || prev_info.byte_size != cur_info.byte_size
            || prev_info.watch_type != cur_info.watch_type
            || !same_flags
        {
            ambiguous_names.insert(key);
        }
    }

    for key in &order {
        if ambiguous_names.contains(key) {
            continue;
        }
        let group = &candidates[key];
        if group.len() < 2 {
            continue;
        }
        match choose_equivalent_type(group, graph, &mut comparer) {
            None => {
                ambiguous_names.insert(key.clone());
            }
            Some(selected) => {
                if let Some(first) = by_name.get_mut(key)
                    && selected != first.type_ref
                {
                    first.type_ref = selected;
                }
            }
        }
    }

    Ok(VariableTypeIndex {
        order,
        by_name,
        candidates,
        ambiguous_names,
        type_cache,
    })
}

/// Builds deduplicated `VariableTypeInfo` table alongside `(name, type_idx)` bindings
/// and returns the computed `VariableTypeIndex` so callers can reuse it for lazy layout
/// resolution without rebuilding the index.
#[allow(clippy::type_complexity)]
pub fn build_variable_types_dedup(
    graph: &DwarfGraph,
) -> Result<
    (
        Vec<VariableTypeInfo>,
        Vec<(String, usize)>,
        VariableTypeIndex,
    ),
    DwarfError,
> {
    let mut index = create_variable_type_index(graph)?;
    let mut unique: Vec<VariableTypeInfo> = Vec::new();
    let mut bindings: Vec<(String, usize)> = Vec::with_capacity(index.order.len());
    let mut active = HashSet::new();

    // Fast path cache keyed by `(type_ref, source_file)` for same-CU variables.
    let mut by_ref: HashMap<(Option<u64>, Option<String>), usize> = HashMap::new();
    // Cross-CU dedup for non-enum types (every scalar/struct/array/pointer field included).
    type DedupKey = (
        Option<bool>,
        Option<String>,
        String,
        String,
        u8,
        Option<String>,
        Option<String>,
    );
    let mut by_shape: HashMap<DedupKey, usize> = HashMap::new();
    let mut ambig_by_source: HashMap<Option<String>, usize> = HashMap::new();

    for key in &index.order {
        let entry = index.by_name[key];
        let var = &graph.variables[entry.var_idx];
        let source_file = if var.source_file.is_empty() {
            None
        } else {
            Some(var.source_file.clone())
        };
        if index.ambiguous_names.contains(key) {
            let idx = *ambig_by_source
                .entry(source_file.clone())
                .or_insert_with(|| {
                    let id = unique.len();
                    unique.push(VariableTypeInfo {
                        ambiguous: Some(true),
                        kind: None,
                        type_name: String::new(),
                        watch_type: String::new(),
                        is_boolean: None,
                        is_const: None,
                        is_reference: None,
                        is_member_pointer: None,
                        is_pointer: None,
                        pointer_target: None,
                        is_enum: None,
                        enum_encoding_inferred: None,
                        enum_info: None,
                        source_file,
                    });
                    id
                });
            bindings.push((key.clone(), idx));
            continue;
        }
        let ref_key = (entry.type_ref, source_file.clone());
        if let Some(&idx) = by_ref.get(&ref_key) {
            bindings.push((key.clone(), idx));
            continue;
        }
        let t = resolve_type_info(entry.type_ref, graph, &mut index.type_cache, 0, &mut active)?;
        let info = VariableTypeInfo {
            ambiguous: None,
            kind: Some(t.kind),
            type_name: t.type_name,
            watch_type: t.watch_type,
            is_boolean: t.is_boolean.then_some(true),
            is_const: t.is_const.then_some(true),
            is_reference: t.is_reference.then_some(true),
            is_member_pointer: t.is_member_pointer.then_some(true),
            is_pointer: t.is_pointer.then_some(true),
            pointer_target: t.pointer_target,
            is_enum: t.is_enum.then_some(true),
            enum_encoding_inferred: t.enum_encoding_inferred.then_some(true),
            enum_info: t.enum_info,
            source_file,
        };
        let idx = if info.enum_info.is_none() {
            let flags = (u8::from(info.is_boolean.unwrap_or(false)))
                | (u8::from(info.is_const.unwrap_or(false)) << 1)
                | (u8::from(info.is_reference.unwrap_or(false)) << 2)
                | (u8::from(info.is_member_pointer.unwrap_or(false)) << 3)
                | (u8::from(info.is_pointer.unwrap_or(false)) << 4)
                | (u8::from(info.is_enum.unwrap_or(false)) << 5)
                | (u8::from(info.enum_encoding_inferred.unwrap_or(false)) << 6);
            let shape: DedupKey = (
                info.ambiguous,
                info.kind.clone(),
                info.type_name.clone(),
                info.watch_type.clone(),
                flags,
                info.pointer_target.clone(),
                info.source_file.clone(),
            );
            *by_shape.entry(shape).or_insert_with(|| {
                let id = unique.len();
                unique.push(info);
                id
            })
        } else {
            let id = unique.len();
            unique.push(info);
            id
        };
        by_ref.insert(ref_key, idx);
        bindings.push((key.clone(), idx));
    }

    Ok((unique, bindings, index))
}

pub fn build_variable_types(
    graph: &DwarfGraph,
) -> Result<Vec<(String, VariableTypeInfo)>, DwarfError> {
    let (unique, bindings, _) = build_variable_types_dedup(graph)?;
    Ok(bindings
        .into_iter()
        .map(|(k, idx)| (k, unique[idx].clone()))
        .collect())
}

pub fn build_display_names(graph: &DwarfGraph) -> Vec<(String, String)> {
    build_display_names_filtered(graph, None)
}

/// Builds display name mappings for variables and subprograms. When `allowed_subprogram_keys`
/// is provided, only subprograms matching an ELF function symbol are emitted, avoiding
/// serializing tens of thousands of inlined/template subprograms that never appear in the UI.
pub fn build_display_names_filtered(
    graph: &DwarfGraph,
    allowed_subprogram_keys: Option<&HashSet<String>>,
) -> Vec<(String, String)> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<(String, String)> = Vec::new();
    for v in &graph.variables {
        let key = if !v.linkage_name.is_empty() {
            &v.linkage_name
        } else {
            &v.name
        };
        if key.is_empty() || !seen.insert(key.clone()) {
            continue;
        }
        let display = if !v.qualified_name.is_empty() {
            &v.qualified_name
        } else if !v.name.is_empty() {
            &v.name
        } else {
            key
        };
        out.push((key.clone(), display.clone()));
    }
    for s in &graph.subprograms {
        let linkage = graph.str_of(s.linkage_name);
        let name = graph.str_of(s.name);
        let key = if !linkage.is_empty() { linkage } else { name };
        if key.is_empty() {
            continue;
        }
        if let Some(allowed) = allowed_subprogram_keys
            && !allowed.contains(key)
        {
            continue;
        }
        if !seen.insert(key.to_string()) {
            continue;
        }
        let explicit_q = graph.str_of(s.qualified_name);
        let display = if !explicit_q.is_empty() {
            explicit_q.to_string()
        } else if !name.is_empty() {
            if s.scope_off != u64::MAX {
                graph.build_qualified_name(s.scope_off, name).into_owned()
            } else {
                name.to_string()
            }
        } else {
            key.to_string()
        };
        out.push((key.to_string(), display));
    }
    out
}

// ============================================================================
// Static CompositeLayoutResolver
// ============================================================================

struct LayoutBudget {
    nodes: usize,
    max_nodes: usize,
    bytes: usize,
    max_bytes: usize,
}

impl LayoutBudget {
    fn consume(&mut self, amount: usize, bytes: usize) -> bool {
        if self.nodes.saturating_add(amount) > self.max_nodes
            || self.bytes.saturating_add(bytes) > self.max_bytes
        {
            return false;
        }
        self.nodes += amount;
        self.bytes += bytes;
        true
    }
}

struct CachedLayout {
    layout: CompositeLayout,
    cost: usize,
    bytes: usize,
    depth: usize,
    node_room: usize,
    byte_room: usize,
}

struct LayoutBuildState {
    cache_order: Vec<u64>,
    cache: HashMap<u64, CachedLayout>,
    cached_nodes: usize,
    active: HashSet<u64>,
}

impl LayoutBuildState {
    fn new() -> Self {
        Self {
            cache_order: Vec::new(),
            cache: HashMap::new(),
            cached_nodes: 0,
            active: HashSet::new(),
        }
    }

    fn touch(&mut self, key: u64) {
        if let Some(pos) = self.cache_order.iter().position(|&k| k == key) {
            self.cache_order.remove(pos);
            self.cache_order.push(key);
        }
    }

    fn insert(&mut self, key: u64, entry: CachedLayout) {
        let cost = entry.cost;
        if let Some(prev) = self.cache.remove(&key) {
            self.cached_nodes = self.cached_nodes.saturating_sub(prev.cost);
            if let Some(pos) = self.cache_order.iter().position(|&k| k == key) {
                self.cache_order.remove(pos);
            }
        }
        self.cache.insert(key, entry);
        self.cache_order.push(key);
        self.cached_nodes += cost;
        while self.cache.len() > 64 || self.cached_nodes > 65_536 {
            if let Some(oldest) = self.cache_order.first().copied() {
                self.cache_order.remove(0);
                if let Some(removed) = self.cache.remove(&oldest) {
                    self.cached_nodes = self.cached_nodes.saturating_sub(removed.cost);
                }
            } else {
                break;
            }
        }
    }
}

enum BuildOutcome {
    Layout(CompositeLayout),
    Limited {
        type_ref: u64,
        unobservable: &'static str,
    },
    None,
}

fn is_partial_member(m: &MemberNode) -> bool {
    matches!(
        m.unobservable.as_deref(),
        Some("depth-limit" | "expansion-budget" | "type-cycle")
    ) || m
        .composite_layout
        .as_ref()
        .is_some_and(|l| l.truncated == Some(true))
}

fn is_partial_elem(e: &ArrayElementNode) -> bool {
    matches!(
        e.unobservable.as_deref(),
        Some("depth-limit" | "expansion-budget" | "type-cycle")
    ) || e
        .composite_layout
        .as_ref()
        .is_some_and(|l| l.truncated == Some(true))
}

struct CountingWriter(usize);

impl std::io::Write for CountingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 += buf.len();
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn json_byte_len<T: serde::Serialize>(val: &T) -> usize {
    let mut w = CountingWriter(0);
    if serde_json::to_writer(&mut w, val).is_ok() {
        w.0
    } else {
        64
    }
}

fn collect_members(
    type_die_off: u64,
    graph: &DwarfGraph,
    type_cache: &mut HashMap<u64, ResolvedTypeInfo>,
) -> Result<Vec<MemberNode>, DwarfError> {
    let child_offsets = graph.children_of(type_die_off);
    if child_offsets.is_empty() {
        return Ok(Vec::new());
    }
    let parent_die = graph.get_die(type_die_off);
    let parent_name = parent_die
        .map(|d| graph.die_display_name(type_die_off, d))
        .unwrap_or(Cow::Borrowed(""));
    let parent_is_union = parent_die.is_some_and(|d| d.tag == DW_TAG_UNION_TYPE);
    let mut members = Vec::new();
    let mut active = HashSet::new();

    // Base classes first (@base0, @base1, ...)
    let mut base_index = 0usize;
    for &child_off in child_offsets {
        let Some(child) = graph.get_die(child_off) else {
            continue;
        };
        if child.tag != DW_TAG_INHERITANCE {
            continue;
        }
        let idx = base_index;
        base_index += 1;
        let child_type_ref = child.type_ref_opt();
        let base_type = if child_type_ref.is_some() {
            resolve_type_info(child_type_ref, graph, type_cache, 0, &mut active)?
        } else {
            ResolvedTypeInfo::unknown()
        };
        let role = member_role(&parent_name, "", true, false).map(str::to_string);
        let child_virt = graph.die_virtuality(child_off).unwrap_or(0);
        let child_member_offset = graph.die_member_offset(child_off);
        if child_virt != 0 || child_member_offset.is_none() {
            let is_virt = child_virt != 0;
            members.push(MemberNode {
                name: format!("@base{idx}"),
                offset: 0,
                byte_size: 0,
                type_name: Some(base_type.type_name),
                watch_type: None,
                kind: Some(base_type.kind),
                is_base: Some(true),
                base_index: Some(idx),
                is_virtual: is_virt.then_some(true),
                is_boolean: None,
                is_const: None,
                is_reference: None,
                is_member_pointer: None,
                is_pointer: None,
                pointer_target: None,
                is_enum: None,
                enum_encoding_inferred: None,
                enum_info: None,
                member_role: role,
                bit_size: None,
                bit_offset: None,
                composite_layout: None,
                unobservable: Some(
                    if is_virt {
                        "virtual-base"
                    } else {
                        "base-location"
                    }
                    .to_string(),
                ),
                expansion_type_ref: None,
                member_type_ref: None,
            });
            continue;
        }
        let m_type_ref = if matches!(base_type.kind.as_str(), "struct" | "class" | "union") {
            child_type_ref
        } else {
            None
        };
        members.push(MemberNode {
            name: format!("@base{idx}"),
            offset: child_member_offset.unwrap_or(0),
            byte_size: base_type.byte_size,
            type_name: Some(base_type.type_name),
            watch_type: Some(String::new()),
            kind: Some(base_type.kind),
            is_base: Some(true),
            base_index: Some(idx),
            is_virtual: None,
            is_boolean: None,
            is_const: None,
            is_reference: None,
            is_member_pointer: None,
            is_pointer: None,
            pointer_target: None,
            is_enum: None,
            enum_encoding_inferred: None,
            enum_info: None,
            member_role: role,
            bit_size: None,
            bit_offset: None,
            composite_layout: None,
            unobservable: base_type.unobservable,
            expansion_type_ref: None,
            member_type_ref: m_type_ref,
        });
    }

    // Own non-decl DW_TAG_member children
    for &child_off in child_offsets {
        let Some(child) = graph.get_die(child_off) else {
            continue;
        };
        if child.tag != DW_TAG_MEMBER || child.is_decl() {
            continue;
        }
        let child_name = graph.die_name(child).unwrap_or("");
        let role =
            member_role(&parent_name, child_name, false, child.is_artificial()).map(str::to_string);
        let child_member_offset = graph.die_member_offset(child_off);
        let child_data_bit_offset = graph.die_data_bit_offset(child_off);
        if child.member_location_unsupported()
            || (!parent_is_union
                && child_member_offset.is_none()
                && child_data_bit_offset.is_none())
        {
            members.push(MemberNode {
                name: child_name.to_string(),
                offset: 0,
                byte_size: 0,
                type_name: None,
                watch_type: None,
                kind: None,
                is_base: None,
                base_index: None,
                is_virtual: None,
                is_boolean: None,
                is_const: None,
                is_reference: None,
                is_member_pointer: None,
                is_pointer: None,
                pointer_target: None,
                is_enum: None,
                enum_encoding_inferred: None,
                enum_info: None,
                member_role: role,
                bit_size: None,
                bit_offset: None,
                composite_layout: None,
                unobservable: Some("member-location".to_string()),
                expansion_type_ref: None,
                member_type_ref: None,
            });
            continue;
        }
        let child_type_ref = child.type_ref_opt();
        let member_type = if child_type_ref.is_some() {
            resolve_type_info(child_type_ref, graph, type_cache, 0, &mut active)?
        } else {
            ResolvedTypeInfo::unknown()
        };
        let mut byte_size = graph
            .die_byte_size(child_off, child)
            .filter(|&b| b > 0)
            .unwrap_or(member_type.byte_size);
        let mut offset = child_member_offset.unwrap_or(0);
        let mut bit_offset: Option<i64> = None;
        let child_bit_size = graph.die_bit_size(child_off);
        let child_bit_offset = graph.die_bit_offset(child_off);
        if let Some(dbo) = child_data_bit_offset {
            offset = dbo.div_euclid(8);
            bit_offset = Some(dbo.rem_euclid(8));
        } else if let (Some(bo), Some(bs)) = (child_bit_offset, child_bit_size)
            && byte_size > 0
            && let Some(mut computed) = i64::try_from(byte_size)
                .ok()
                .and_then(|sz| sz.checked_mul(8))
                .and_then(|bits| bits.checked_sub(bo))
                .and_then(|bits| bits.checked_sub(bs))
        {
            if computed >= 8 {
                if let Some(next_off) = offset.checked_add(computed.div_euclid(8)) {
                    offset = next_off;
                    computed = computed.rem_euclid(8);
                    bit_offset = Some(computed);
                }
            } else {
                bit_offset = Some(computed);
            }
        }
        let has_bitfield = child_bit_size.is_some_and(|bs| bs > 0)
            && bit_offset.is_some_and(|bo| {
                bo >= 0
                    && bo
                        .checked_add(child_bit_size.unwrap_or(0))
                        .and_then(|sum| sum.checked_add(7))
                        .is_some()
            });
        if has_bitfield {
            let bo = bit_offset.unwrap();
            let bs = child_bit_size.unwrap();
            byte_size = ((bo + bs + 7) / 8) as u64;
        }
        let m_type_ref = if matches!(
            member_type.kind.as_str(),
            "struct" | "class" | "union" | "array"
        ) {
            child_type_ref
        } else {
            None
        };
        members.push(MemberNode {
            name: child_name.to_string(),
            offset,
            byte_size,
            type_name: Some(member_type.type_name),
            watch_type: Some(member_type.watch_type),
            kind: Some(member_type.kind),
            is_base: None,
            base_index: None,
            is_virtual: None,
            is_boolean: member_type.is_boolean.then_some(true),
            is_const: member_type.is_const.then_some(true),
            is_reference: member_type.is_reference.then_some(true),
            is_member_pointer: member_type.is_member_pointer.then_some(true),
            is_pointer: member_type.is_pointer.then_some(true),
            pointer_target: member_type.pointer_target,
            is_enum: member_type.is_enum.then_some(true),
            enum_encoding_inferred: member_type.enum_encoding_inferred.then_some(true),
            enum_info: member_type.enum_info,
            member_role: role,
            bit_size: if has_bitfield { child_bit_size } else { None },
            bit_offset: if has_bitfield { bit_offset } else { None },
            composite_layout: None,
            unobservable: member_type.unobservable,
            expansion_type_ref: None,
            member_type_ref: m_type_ref,
        });
    }

    Ok(members)
}

fn build_array_layout(
    type_die_off: u64,
    graph: &DwarfGraph,
    type_cache: &mut HashMap<u64, ResolvedTypeInfo>,
    depth: usize,
    budget: &mut LayoutBudget,
    state: &mut LayoutBuildState,
) -> Result<BuildOutcome, DwarfError> {
    let Some(type_die) = graph.get_die(type_die_off) else {
        return Ok(BuildOutcome::None);
    };
    let mut active = HashSet::new();
    let elem_type_ref = type_die.type_ref_opt();
    let elem_type = if elem_type_ref.is_some() {
        resolve_type_info(elem_type_ref, graph, type_cache, 0, &mut active)?
    } else {
        ResolvedTypeInfo::unknown()
    };
    let dimensions = array_dimensions(type_die_off, graph, "DWARF")?;
    let mut total_elements: u128 = if dimensions.is_empty() { 0 } else { 1 };
    for &d in &dimensions {
        total_elements = total_elements.saturating_mul(u128::from(d));
    }
    if total_elements > 65_536 || !budget.consume(dimensions.len().max(1), 0) {
        return Ok(BuildOutcome::Limited {
            type_ref: type_die_off,
            unobservable: "expansion-budget",
        });
    }
    if depth + dimensions.len().saturating_sub(1) > MAX_COMPOSITE_DEPTH {
        return Ok(BuildOutcome::Limited {
            type_ref: type_die_off,
            unobservable: "depth-limit",
        });
    }

    let mut leaf_elem = ArrayElementNode {
        type_name: elem_type.type_name.clone(),
        watch_type: elem_type.watch_type.clone(),
        byte_size: elem_type.byte_size,
        kind: elem_type.kind.clone(),
        is_boolean: elem_type.is_boolean.then_some(true),
        is_const: elem_type.is_const.then_some(true),
        is_reference: elem_type.is_reference.then_some(true),
        is_member_pointer: elem_type.is_member_pointer.then_some(true),
        is_pointer: elem_type.is_pointer.then_some(true),
        pointer_target: elem_type.pointer_target.clone(),
        is_enum: elem_type.is_enum.then_some(true),
        enum_encoding_inferred: elem_type.enum_encoding_inferred.then_some(true),
        enum_info: elem_type.enum_info.clone(),
        composite_layout: None,
        unobservable: elem_type.unobservable.clone(),
        expansion_type_ref: None,
    };

    // Reserve shell metadata bytes BEFORE expanding element composite branch.
    let shell_count = dimensions.len().max(1);
    let mut meta_bytes = 0usize;
    let mut running_tn = leaf_elem.type_name.clone();
    let mut running_bs = leaf_elem.byte_size;
    if dimensions.is_empty() {
        let shell_est = json_byte_len(&leaf_elem) + running_tn.len() + 128 + 384;
        meta_bytes += shell_est;
    } else {
        for &count in dimensions.iter().rev() {
            running_tn.push_str("[]");
            running_bs = count.saturating_mul(running_bs);
            let elem_len = if running_tn.len() == leaf_elem.type_name.len() + 2 {
                json_byte_len(&leaf_elem)
            } else {
                running_tn.len() + 64
            };
            meta_bytes += elem_len + running_tn.len() + 128 + 384;
            if meta_bytes > budget.max_bytes.saturating_sub(budget.bytes) {
                return Ok(BuildOutcome::Limited {
                    type_ref: type_die_off,
                    unobservable: "expansion-budget",
                });
            }
        }
    }
    if !budget.consume(0, meta_bytes) {
        return Ok(BuildOutcome::Limited {
            type_ref: type_die_off,
            unobservable: "expansion-budget",
        });
    }

    if matches!(
        elem_type.kind.as_str(),
        "struct" | "class" | "union" | "array"
    ) && let Some(elem_ref) = elem_type_ref
    {
        match build_composite_layout(
            elem_ref,
            graph,
            type_cache,
            depth + shell_count,
            budget,
            state,
        )? {
            BuildOutcome::Layout(nested) => {
                leaf_elem.composite_layout = Some(nested);
            }
            BuildOutcome::Limited {
                type_ref: lim_ref,
                unobservable,
            } => {
                leaf_elem.unobservable = Some(unobservable.to_string());
                leaf_elem.watch_type.clear();
                leaf_elem.expansion_type_ref = Some(lim_ref);
            }
            BuildOutcome::None => {}
        }
    }

    let elem_partial = is_partial_elem(&leaf_elem);
    let mut layout = if dimensions.is_empty() {
        CompositeLayout {
            kind: "array".to_string(),
            type_name: format!("{}[]", elem_type.type_name),
            watch_type: Some(String::new()),
            byte_size: 0,
            is_const: None,
            std_summary: None,
            members: None,
            element_type: Some(Box::new(leaf_elem)),
            dimensions: Some(Vec::new()),
            total_elements: Some(0),
            truncated: elem_partial.then_some(true),
            runtime_layout: None,
        }
    } else {
        let mut current_elem = leaf_elem;
        let mut cur_layout: Option<CompositeLayout> = None;
        for &count in dimensions.iter().rev() {
            let tn = format!("{}[]", current_elem.type_name);
            let bs = count.saturating_mul(current_elem.byte_size);
            let trunc = elem_partial || is_partial_elem(&current_elem);
            let l = CompositeLayout {
                kind: "array".to_string(),
                type_name: tn.clone(),
                watch_type: Some(String::new()),
                byte_size: bs,
                is_const: None,
                std_summary: None,
                members: None,
                element_type: Some(Box::new(current_elem)),
                dimensions: Some(vec![count]),
                total_elements: Some(count),
                truncated: trunc.then_some(true),
                runtime_layout: None,
            };
            current_elem = ArrayElementNode {
                type_name: tn,
                watch_type: String::new(),
                byte_size: bs,
                kind: "array".to_string(),
                is_boolean: None,
                is_const: None,
                is_reference: None,
                is_member_pointer: None,
                is_pointer: None,
                pointer_target: None,
                is_enum: None,
                enum_encoding_inferred: None,
                enum_info: None,
                composite_layout: Some(l.clone()),
                unobservable: None,
                expansion_type_ref: None,
            };
            cur_layout = Some(l);
        }
        cur_layout.unwrap()
    };

    if let Some(bs) = graph.die_byte_size(type_die_off, type_die)
        && bs > 0
    {
        layout.byte_size = bs;
    }

    Ok(BuildOutcome::Layout(layout))
}

fn build_composite_layout(
    original_ref: u64,
    graph: &DwarfGraph,
    type_cache: &mut HashMap<u64, ResolvedTypeInfo>,
    depth: usize,
    budget: &mut LayoutBudget,
    state: &mut LayoutBuildState,
) -> Result<BuildOutcome, DwarfError> {
    let unwrapped = unwrap_aliases(Some(original_ref), graph, &state.active);
    if let Some(unobs) = unwrapped.unobservable {
        return Ok(BuildOutcome::Limited {
            type_ref: original_ref,
            unobservable: unobs,
        });
    }
    let Some(type_ref) = unwrapped.target_ref else {
        return Ok(BuildOutcome::None);
    };
    if state.active.contains(&type_ref) {
        return Ok(BuildOutcome::Limited {
            type_ref: original_ref,
            unobservable: "type-cycle",
        });
    }
    if depth > MAX_COMPOSITE_DEPTH {
        return Ok(BuildOutcome::Limited {
            type_ref: original_ref,
            unobservable: "depth-limit",
        });
    }
    if !budget.consume(unwrapped.aliases.len(), 0) {
        return Ok(BuildOutcome::Limited {
            type_ref: original_ref,
            unobservable: "expansion-budget",
        });
    }
    let Some(type_die) = graph.get_die(type_ref) else {
        return Ok(BuildOutcome::None);
    };

    let cached_hit = state.cache.get(&type_ref).and_then(|c| {
        if depth <= c.depth
            && budget.max_nodes.saturating_sub(budget.nodes) >= c.node_room
            && budget.max_bytes.saturating_sub(budget.bytes) >= c.byte_room
        {
            Some((c.layout.clone(), c.cost, c.bytes))
        } else {
            None
        }
    });

    let mut outcome = if let Some((cached_layout, cost, bytes)) = cached_hit {
        budget.consume(cost, bytes);
        state.touch(type_ref);
        BuildOutcome::Layout(cached_layout)
    } else {
        let start_count = budget.nodes;
        let start_bytes = budget.bytes;
        if !budget.consume(1, 0) {
            return Ok(BuildOutcome::Limited {
                type_ref: original_ref,
                unobservable: "expansion-budget",
            });
        }
        state.active.insert(type_ref);
        let built: Result<BuildOutcome, DwarfError> = (|| {
            if is_composite_tag(type_die.tag) {
                let type_byte_size = graph.die_byte_size(type_ref, type_die).unwrap_or(0);
                if type_die.is_decl() || type_byte_size == 0 {
                    return Ok(BuildOutcome::None);
                }
                let rows = graph
                    .children_of(type_ref)
                    .iter()
                    .filter(|&&off| {
                        graph.get_die(off).is_some_and(|ch| {
                            ch.tag == DW_TAG_INHERITANCE
                                || (ch.tag == DW_TAG_MEMBER && !ch.is_decl())
                        })
                    })
                    .count();
                if !budget.consume(rows, 0) {
                    return Ok(BuildOutcome::Limited {
                        type_ref: original_ref,
                        unobservable: "expansion-budget",
                    });
                }
                let mut members = collect_members(type_ref, graph, type_cache)?;
                let kind = match type_die.tag {
                    DW_TAG_STRUCTURE_TYPE => "struct",
                    DW_TAG_UNION_TYPE => "union",
                    _ => "class",
                };
                let nm = graph.die_display_name(type_ref, type_die);
                let type_name = if nm.is_empty() {
                    kind.to_string()
                } else {
                    format!("{kind} {nm}")
                };
                let summary = std_summary(&nm);
                let mut bytes =
                    64 + type_name.len() + summary.as_ref().map_or(0, json_byte_len) + 32;
                for m in &members {
                    bytes +=
                        json_byte_len(m) + 1 + if m.member_type_ref.is_some() { 384 } else { 0 };
                    if budget.bytes.saturating_add(bytes) > budget.max_bytes {
                        return Ok(BuildOutcome::Limited {
                            type_ref: original_ref,
                            unobservable: "expansion-budget",
                        });
                    }
                }
                if !budget.consume(0, bytes) {
                    return Ok(BuildOutcome::Limited {
                        type_ref: original_ref,
                        unobservable: "expansion-budget",
                    });
                }

                let mut branches = members
                    .iter()
                    .filter(|m| m.member_type_ref.is_some())
                    .count();
                for m in &mut members {
                    let Some(m_ref) = m.member_type_ref.take() else {
                        continue;
                    };
                    let mut branch_budget = LayoutBudget {
                        nodes: budget.nodes,
                        max_nodes: budget.nodes
                            + budget.max_nodes.saturating_sub(budget.nodes) / branches,
                        bytes: budget.bytes,
                        max_bytes: budget.bytes
                            + budget.max_bytes.saturating_sub(budget.bytes) / branches,
                    };
                    branches -= 1;
                    match build_composite_layout(
                        m_ref,
                        graph,
                        type_cache,
                        depth + 1,
                        &mut branch_budget,
                        state,
                    )? {
                        BuildOutcome::Layout(nested) => {
                            m.composite_layout = Some(nested);
                        }
                        BuildOutcome::Limited {
                            type_ref: lim_ref,
                            unobservable,
                        } => {
                            m.unobservable = Some(unobservable.to_string());
                            m.watch_type = Some(String::new());
                            m.expansion_type_ref = Some(lim_ref);
                        }
                        BuildOutcome::None => {}
                    }
                    budget.nodes = branch_budget.nodes;
                    budget.bytes = branch_budget.bytes;
                }
                let truncated = members.iter().any(is_partial_member);
                Ok(BuildOutcome::Layout(CompositeLayout {
                    kind: kind.to_string(),
                    type_name,
                    watch_type: None,
                    byte_size: type_byte_size,
                    is_const: None,
                    std_summary: summary,
                    members: Some(members),
                    element_type: None,
                    dimensions: None,
                    total_elements: None,
                    truncated: truncated.then_some(true),
                    runtime_layout: None,
                }))
            } else if type_die.tag == DW_TAG_ARRAY_TYPE {
                build_array_layout(type_ref, graph, type_cache, depth, budget, state)
            } else {
                Ok(BuildOutcome::None)
            }
        })();
        state.active.remove(&type_ref);
        let built = built?;

        if let BuildOutcome::Layout(ref l) = built
            && l.truncated != Some(true)
        {
            let cost = budget.nodes.saturating_sub(start_count);
            state.insert(
                type_ref,
                CachedLayout {
                    layout: l.clone(),
                    cost,
                    bytes: budget.bytes.saturating_sub(start_bytes),
                    depth,
                    node_room: budget.max_nodes.saturating_sub(start_count),
                    byte_room: budget.max_bytes.saturating_sub(start_bytes),
                },
            );
        }
        built
    };

    if let BuildOutcome::Limited { unobservable, .. } = outcome {
        return Ok(BuildOutcome::Limited {
            type_ref: original_ref,
            unobservable,
        });
    }

    if let BuildOutcome::Layout(ref mut layout) = outcome
        && !unwrapped.aliases.is_empty()
    {
        let named = unwrapped.aliases.iter().find_map(|&r| {
            let a = graph.get_die(r)?;
            if a.tag == DW_TAG_TYPEDEF && graph.die_name(a).is_some_and(|s| !s.is_empty()) {
                Some((r, a))
            } else {
                None
            }
        });
        let is_const = unwrapped
            .aliases
            .iter()
            .filter_map(|&r| graph.get_die(r))
            .any(|a| a.tag == DW_TAG_CONST_TYPE);
        let new_name = named
            .map(|(r, a)| graph.die_display_name(r, a).into_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| layout.type_name.clone());
        let extra = new_name.len().saturating_sub(layout.type_name.len())
            + if is_const && layout.is_const != Some(true) {
                32
            } else {
                0
            };
        if !budget.consume(0, extra) {
            return Ok(BuildOutcome::Limited {
                type_ref: original_ref,
                unobservable: "expansion-budget",
            });
        }
        layout.type_name = new_name;
        if is_const {
            layout.is_const = Some(true);
        }
    }

    Ok(outcome)
}

fn build_root_layout(
    type_ref: u64,
    graph: &DwarfGraph,
    type_cache: &mut HashMap<u64, ResolvedTypeInfo>,
    state: &mut LayoutBuildState,
) -> Result<Option<CompositeLayout>, DwarfError> {
    let mut budget = LayoutBudget {
        nodes: 0,
        max_nodes: MAX_COMPOSITE_NODES,
        bytes: 0,
        max_bytes: MAX_COMPOSITE_BYTES,
    };
    match build_composite_layout(type_ref, graph, type_cache, 0, &mut budget, state)? {
        BuildOutcome::Limited { .. } => Err(DwarfError::budget(
            "DWARF root layout cannot fit its expansion budget",
        )),
        BuildOutcome::Layout(l) => Ok(Some(l)),
        BuildOutcome::None => Ok(None),
    }
}

// The type index has already verified the candidate DIE graphs. Expansion offsets
// are local to each unit. Align only matching slots in the disposable candidate
// so PartialEq still checks their presence and all other layout metadata.
fn align_expansion_refs(selected: &CompositeLayout, candidate: &mut CompositeLayout) {
    if selected.truncated != Some(true) || candidate.truncated != Some(true) {
        return;
    }
    if let (Some(left), Some(right)) = (&selected.members, &mut candidate.members) {
        for (a, b) in left.iter().zip(right) {
            if a.expansion_type_ref.is_some() && b.expansion_type_ref.is_some() {
                b.expansion_type_ref = a.expansion_type_ref;
            }
            if let (Some(x), Some(y)) = (&a.composite_layout, &mut b.composite_layout) {
                align_expansion_refs(x, y);
            }
        }
    }
    if let (Some(a), Some(b)) = (&selected.element_type, &mut candidate.element_type) {
        if a.expansion_type_ref.is_some() && b.expansion_type_ref.is_some() {
            b.expansion_type_ref = a.expansion_type_ref;
        }
        if let (Some(x), Some(y)) = (&a.composite_layout, &mut b.composite_layout) {
            align_expansion_refs(x, y);
        }
    }
}

/// Stateful lazy composite layout resolver (mirrors `createCompositeLayoutResolver`).
pub struct CompositeLayoutResolver {
    index: VariableTypeIndex,
    state: LayoutBuildState,
    failed_types: HashMap<u64, DwarfError>,
}

impl CompositeLayoutResolver {
    pub fn new(graph: &DwarfGraph) -> Result<Self, DwarfError> {
        let index = create_variable_type_index(graph)?;
        Ok(Self::from_index(index))
    }

    pub fn from_index(index: VariableTypeIndex) -> Self {
        Self {
            index,
            state: LayoutBuildState::new(),
            failed_types: HashMap::new(),
        }
    }

    pub fn index(&self) -> &VariableTypeIndex {
        &self.index
    }

    pub fn resolve(
        &mut self,
        graph: &DwarfGraph,
        name: &str,
    ) -> Result<Option<CompositeLayout>, DwarfError> {
        if self.index.ambiguous_names.contains(name) {
            return Ok(None);
        }
        let Some(var) = self.index.by_name.get(name) else {
            return Ok(None);
        };
        let Some(var_type_ref) = var.type_ref else {
            return Ok(None);
        };
        if let Some(err) = self.failed_types.get(&var_type_ref) {
            return Err(err.clone());
        }
        let mut active = HashSet::new();
        let info = resolve_type_info(
            Some(var_type_ref),
            graph,
            &mut self.index.type_cache,
            0,
            &mut active,
        )?;
        if !matches!(info.kind.as_str(), "struct" | "class" | "union" | "array") {
            return Ok(None);
        }
        let layout = match build_root_layout(
            var_type_ref,
            graph,
            &mut self.index.type_cache,
            &mut self.state,
        ) {
            Ok(l) => l,
            Err(err) => {
                self.failed_types.insert(var_type_ref, err.clone());
                return Err(err);
            }
        };

        if let Some(cands) = self.index.candidates.get(name).cloned() {
            for cand in cands.into_iter().flatten() {
                if cand == var_type_ref {
                    continue;
                }
                let mut other = match build_root_layout(
                    cand,
                    graph,
                    &mut self.index.type_cache,
                    &mut self.state,
                ) {
                    Ok(l) => l,
                    Err(err) => {
                        self.failed_types.insert(var_type_ref, err.clone());
                        return Err(err);
                    }
                };
                if let (Some(selected), Some(candidate)) = (&layout, &mut other) {
                    align_expansion_refs(selected, candidate);
                }
                if layout != other {
                    self.index.ambiguous_names.insert(name.to_string());
                    return Ok(None);
                }
            }
        }
        Ok(layout)
    }

    pub fn expand_type(
        &mut self,
        graph: &DwarfGraph,
        type_ref: u64,
    ) -> Result<Option<CompositeLayout>, DwarfError> {
        if !graph.contains_die(type_ref) {
            return Err(DwarfError::invalid_handle("Unknown layout expansion type"));
        }
        build_root_layout(type_ref, graph, &mut self.index.type_cache, &mut self.state)
    }

    /// Builds a deduplicated `CompositeLayout` table plus `(variable_name, layout_idx)` bindings
    /// while reusing this resolver's `VariableTypeIndex` and `LayoutBuildState` cache.
    #[allow(clippy::type_complexity)]
    pub fn build_all_dedup(
        &mut self,
        graph: &DwarfGraph,
        mut on_error: Option<&mut dyn FnMut(&str, DwarfError)>,
    ) -> Result<(Vec<CompositeLayout>, Vec<(String, usize)>), DwarfError> {
        let mut unique: Vec<CompositeLayout> = Vec::new();
        let mut bindings: Vec<(String, usize)> = Vec::new();
        let mut by_type_ref: HashMap<u64, Option<usize>> = HashMap::new();
        let mut seen = HashSet::new();

        for var in &graph.variables {
            let key = if !var.linkage_name.is_empty() {
                &var.linkage_name
            } else {
                &var.name
            };
            if key.is_empty() || !seen.insert(key.clone()) {
                continue;
            }
            let single_type_ref = if !self.index.ambiguous_names.contains(key)
                && self.index.candidates.get(key).is_none_or(|c| c.len() <= 1)
            {
                self.index.by_name.get(key).and_then(|v| v.type_ref)
            } else {
                None
            };
            if let Some(tr) = single_type_ref
                && let Some(cached) = by_type_ref.get(&tr)
            {
                if let Some(idx) = *cached {
                    bindings.push((key.clone(), idx));
                }
                continue;
            }
            match self.resolve(graph, key) {
                Ok(Some(layout)) => {
                    let idx = unique.len();
                    unique.push(layout);
                    if let Some(tr) = single_type_ref {
                        by_type_ref.insert(tr, Some(idx));
                    }
                    bindings.push((key.clone(), idx));
                }
                Ok(None) => {
                    if let Some(tr) = single_type_ref {
                        by_type_ref.insert(tr, None);
                    }
                }
                Err(err) => {
                    if let Some(ref mut cb) = on_error {
                        cb(key, err);
                    } else {
                        return Err(err);
                    }
                }
            }
        }
        Ok((unique, bindings))
    }
}

/// Builds a deduplicated `CompositeLayout` table plus `(variable_name, layout_idx)` bindings.
#[allow(clippy::type_complexity)]
pub fn build_composite_layouts_dedup(
    graph: &DwarfGraph,
    on_error: Option<&mut dyn FnMut(&str, DwarfError)>,
) -> Result<(Vec<CompositeLayout>, Vec<(String, usize)>), DwarfError> {
    CompositeLayoutResolver::new(graph)?.build_all_dedup(graph, on_error)
}

pub fn build_composite_layouts(
    graph: &DwarfGraph,
    on_error: Option<&mut dyn FnMut(&str, DwarfError)>,
) -> Result<Vec<(String, CompositeLayout)>, DwarfError> {
    let (unique, bindings) = build_composite_layouts_dedup(graph, on_error)?;
    Ok(bindings
        .into_iter()
        .map(|(k, idx)| (k, unique[idx].clone()))
        .collect())
}
