//! Data structures for parsed DWARF DIE graphs, variable types, composite layouts,
//! and runtime layouts. Field names match EmberProbe's JS contracts directly.

use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};

pub const DEFAULT_MAX_DIES: usize = 2_000_000;
pub const DEFAULT_MAX_UNITS: usize = 20_000;
pub const DEFAULT_MAX_ABBREVS: usize = 20_000;
pub const DEFAULT_MAX_ATTRS: usize = 200_000;
pub const DEFAULT_MAX_SECTION_BYTES: usize = 32 * 1024 * 1024;
pub const DEFAULT_MAX_COMPANION_BYTES: usize = 64 * 1024 * 1024;
/// Soft memory ceiling inside the 512 MiB WASM linear memory limit, leaving 128 MiB
/// headroom for post-parse binding, layout serialization, and allocator fragmentation.
pub const DEFAULT_MAX_MEMORY_BYTES: usize = 384 * 1024 * 1024;
pub const MAX_DIAGNOSTICS: usize = 1024;

pub const MAX_COMPOSITE_DEPTH: usize = 32;
pub const MAX_COMPOSITE_NODES: usize = 16_384;
pub const MAX_COMPOSITE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_TYPE_ALIASES: usize = 256;
pub const MAX_TYPE_INFO_DEPTH: usize = 256;
pub const MAX_RUNTIME_DEPTH: usize = 128;
pub const MAX_RUNTIME_TYPES: usize = 4096;

/// Whole-parse DWARF safety budgets. Overrides may only lower defaults.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DwarfBudgets {
    #[serde(default = "default_dies")]
    pub dies: usize,
    #[serde(default = "default_units")]
    pub units: usize,
    #[serde(default = "default_abbrevs")]
    pub abbrevs: usize,
    #[serde(default = "default_attrs")]
    pub attrs: usize,
    #[serde(default = "default_section_bytes")]
    pub section_bytes: usize,
    #[serde(default = "default_companion_bytes")]
    pub companion_bytes: usize,
    #[serde(default = "default_memory_bytes")]
    pub memory_bytes: usize,
}

fn default_dies() -> usize {
    DEFAULT_MAX_DIES
}
fn default_units() -> usize {
    DEFAULT_MAX_UNITS
}
fn default_abbrevs() -> usize {
    DEFAULT_MAX_ABBREVS
}
fn default_attrs() -> usize {
    DEFAULT_MAX_ATTRS
}
fn default_section_bytes() -> usize {
    DEFAULT_MAX_SECTION_BYTES
}
fn default_companion_bytes() -> usize {
    DEFAULT_MAX_COMPANION_BYTES
}
fn default_memory_bytes() -> usize {
    DEFAULT_MAX_MEMORY_BYTES
}

impl Default for DwarfBudgets {
    fn default() -> Self {
        Self {
            dies: DEFAULT_MAX_DIES,
            units: DEFAULT_MAX_UNITS,
            abbrevs: DEFAULT_MAX_ABBREVS,
            attrs: DEFAULT_MAX_ATTRS,
            section_bytes: DEFAULT_MAX_SECTION_BYTES,
            companion_bytes: DEFAULT_MAX_COMPANION_BYTES,
            memory_bytes: DEFAULT_MAX_MEMORY_BYTES,
        }
    }
}

impl DwarfBudgets {
    /// Applies user/test overrides, clamping so budgets can only be lowered, never raised.
    pub fn with_overrides(overrides: Option<&DwarfBudgetOverrides>) -> Self {
        let mut out = Self::default();
        let Some(ov) = overrides else {
            return out;
        };
        let clamp = |val: Option<i64>, default: usize| -> usize {
            val.and_then(|v| usize::try_from(v).ok())
                .filter(|&v| v > 0 && v < default)
                .unwrap_or(default)
        };
        out.dies = clamp(ov.dies, DEFAULT_MAX_DIES);
        out.units = clamp(ov.units, DEFAULT_MAX_UNITS);
        out.abbrevs = clamp(ov.abbrevs, DEFAULT_MAX_ABBREVS);
        out.attrs = clamp(ov.attrs, DEFAULT_MAX_ATTRS);
        out.section_bytes = clamp(ov.section_bytes, DEFAULT_MAX_SECTION_BYTES);
        out.companion_bytes = clamp(ov.companion_bytes, DEFAULT_MAX_COMPANION_BYTES);
        out.memory_bytes = clamp(ov.memory_bytes, DEFAULT_MAX_MEMORY_BYTES);
        out
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DwarfBudgetOverrides {
    pub dies: Option<i64>,
    pub units: Option<i64>,
    pub abbrevs: Option<i64>,
    pub attrs: Option<i64>,
    pub section_bytes: Option<i64>,
    pub companion_bytes: Option<i64>,
    pub memory_bytes: Option<i64>,
}

/// Structured error produced inside the DWARF subsystem.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DwarfError {
    pub code: String,
    pub message: String,
}

impl DwarfError {
    pub fn budget(message: impl Into<String>) -> Self {
        Self {
            code: "DWARF_BUDGET_EXCEEDED".to_string(),
            message: message.into(),
        }
    }

    pub fn invalid_handle(message: impl Into<String>) -> Self {
        Self {
            code: "INVALID_LAYOUT_HANDLE".to_string(),
            message: message.into(),
        }
    }

    pub fn type_cycle(message: impl Into<String>) -> Self {
        Self {
            code: "DWARF_TYPE_CYCLE".to_string(),
            message: message.into(),
        }
    }

    pub fn other(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

impl std::fmt::Display for DwarfError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for DwarfError {}

/// Diagnostic entry emitted during DWARF parsing or layout building.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Diagnostic {
    pub code: String,
    pub stage: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub i18n_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub i18n_params: Option<PartialI18nParams>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub budget: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loaded_units: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dropped_units: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dropped_bytes: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartialI18nParams {
    pub loaded: usize,
    pub total: usize,
    pub budget: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartialSummary {
    pub budget: String,
    pub loaded_units: usize,
    pub dropped_units: usize,
    pub dropped_bytes: usize,
}

impl Diagnostic {
    pub fn simple(
        code: impl Into<String>,
        stage: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            code: code.into(),
            stage: stage.into(),
            message: message.into(),
            section: None,
            offset: None,
            symbol: None,
            i18n_key: None,
            i18n_params: None,
            budget: None,
            loaded_units: None,
            dropped_units: None,
            dropped_bytes: None,
        }
    }

    pub fn with_section(mut self, section: impl Into<String>) -> Self {
        self.section = Some(section.into());
        self
    }

    pub fn with_offset(mut self, offset: u64) -> Self {
        self.offset = Some(offset);
        self
    }

    pub fn with_symbol(mut self, symbol: impl Into<String>) -> Self {
        self.symbol = Some(symbol.into());
        self
    }

    pub fn partial(summary: &PartialSummary) -> Self {
        let total = summary.loaded_units + summary.dropped_units;
        Self {
            code: "DWARF_PARTIAL".to_string(),
            stage: "parse".to_string(),
            message: format!(
                "DWARF types are partial: {} of {} units loaded; parsing stopped at the {} budget",
                summary.loaded_units, total, summary.budget
            ),
            section: None,
            offset: None,
            symbol: None,
            i18n_key: Some("elfDiag.partial".to_string()),
            i18n_params: Some(PartialI18nParams {
                loaded: summary.loaded_units,
                total,
                budget: summary.budget.clone(),
            }),
            budget: Some(summary.budget.clone()),
            loaded_units: Some(summary.loaded_units),
            dropped_units: Some(summary.dropped_units),
            dropped_bytes: Some(summary.dropped_bytes),
        }
    }
}

pub fn append_diagnostic(
    diagnostics: &mut Vec<Diagnostic>,
    diagnostic: Diagnostic,
) -> Result<(), DwarfError> {
    if diagnostics.len() >= MAX_DIAGNOSTICS {
        return Err(DwarfError::budget("DWARF diagnostic budget exceeded"));
    }
    diagnostics.push(diagnostic);
    Ok(())
}

/// Exact integer or string-encoded 64-bit constant value (matches JS `Number | { integer64 }`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ConstantValue {
    SafeInt(i64),
    Integer64 { integer64: String },
}

impl ConstantValue {
    const MIN_SAFE_INT: i64 = -(1i64 << 53) + 1;
    const MAX_SAFE_INT: i64 = (1i64 << 53) - 1;

    pub fn from_i64(value: i64) -> Self {
        if (Self::MIN_SAFE_INT..=Self::MAX_SAFE_INT).contains(&value) {
            ConstantValue::SafeInt(value)
        } else {
            ConstantValue::Integer64 {
                integer64: value.to_string(),
            }
        }
    }

    pub fn from_u64(value: u64) -> Self {
        if value <= Self::MAX_SAFE_INT as u64 {
            ConstantValue::SafeInt(value as i64)
        } else {
            ConstantValue::Integer64 {
                integer64: value.to_string(),
            }
        }
    }

    pub fn as_decimal_string(&self) -> String {
        match self {
            ConstantValue::SafeInt(v) => v.to_string(),
            ConstantValue::Integer64 { integer64 } => integer64.clone(),
        }
    }

    pub fn as_i128(&self) -> Option<i128> {
        match self {
            ConstantValue::SafeInt(v) => Some(i128::from(*v)),
            ConstantValue::Integer64 { integer64 } => integer64.parse::<i128>().ok(),
        }
    }
}

/// Compilation/type unit metadata stored per parsed unit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnitInfo {
    pub id: usize,
    pub input_index: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_unit_id: Option<usize>,
    pub section_base: u64,
    pub cu_start: u64,
    pub version: u16,
    pub offset_size: u8,
    pub addr_size: u8,
    pub is_type: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dwo_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dwo_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comp_dir: Option<String>,
    #[serde(default)]
    pub addr_base: u64,
    #[serde(default)]
    pub str_base: u64,
}

/// Sparse optional DIE attributes stored behind `Option<Box<DieExtra>>` so simple/empty DIEs
/// occupy only 16 bytes on wasm32 with zero heap allocations.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DieExtra {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linkage_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qualified_type_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub qualified_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub type_ref: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub abstract_origin_ref: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub specification_ref: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub byte_size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub virtuality: Option<u64>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_artificial: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_decl: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub enum_class: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_addr: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub address: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub address_index: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_offset: Option<i64>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub member_location_unsupported: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_expression: Option<Vec<u8>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bit_size: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bit_offset: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_bit_offset: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subrange_count: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subrange_upper_bound: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub constant_value: Option<ConstantValue>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub cu_local_type: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_type_scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<u64>,

    // Internal resolution fields (not serialized to JS output).
    #[serde(skip)]
    pub type_signature: Option<String>,
    #[serde(skip)]
    pub definition_signature: Option<String>,
    #[serde(skip)]
    pub strx: Option<u64>,
    #[serde(skip)]
    pub linkage_strx: Option<u64>,
    #[serde(skip)]
    pub invalid_unit: bool,
}

impl DieExtra {
    pub const fn empty() -> Self {
        Self {
            name: None,
            linkage_name: None,
            qualified_type_name: None,
            qualified_name: None,
            type_ref: None,
            abstract_origin_ref: None,
            specification_ref: None,
            byte_size: None,
            encoding: None,
            virtuality: None,
            is_artificial: false,
            is_decl: false,
            enum_class: false,
            has_addr: None,
            address: None,
            address_index: None,
            member_offset: None,
            member_location_unsupported: false,
            member_expression: None,
            bit_size: None,
            bit_offset: None,
            data_bit_offset: None,
            subrange_count: None,
            subrange_upper_bound: None,
            constant_value: None,
            cu_local_type: false,
            local_type_scope: None,
            base: None,
            type_signature: None,
            definition_signature: None,
            strx: None,
            linkage_strx: None,
            invalid_unit: false,
        }
    }

    pub fn is_empty(&self) -> bool {
        self == &EMPTY_DIE_EXTRA
    }
}

static EMPTY_DIE_EXTRA: DieExtra = DieExtra::empty();

/// One DWARF DIE record stored in `DwarfGraph::dies`.
/// Dereferences transparently to `DieExtra` (defaulting to an empty static `DieExtra`).
#[derive(Debug, Clone, Default)]
pub struct DieRecord {
    pub tag: u16,
    pub unit_id: Option<usize>,
    pub extra: Option<Box<DieExtra>>,
}

impl DieRecord {
    #[inline]
    pub fn extra_mut(&mut self) -> &mut DieExtra {
        self.extra
            .get_or_insert_with(|| Box::new(DieExtra::empty()))
    }
}

impl std::ops::Deref for DieRecord {
    type Target = DieExtra;

    #[inline]
    fn deref(&self) -> &DieExtra {
        self.extra.as_deref().unwrap_or(&EMPTY_DIE_EXTRA)
    }
}

impl PartialEq for DieRecord {
    fn eq(&self, other: &Self) -> bool {
        self.tag == other.tag && self.unit_id == other.unit_id && **self == **other
    }
}

impl Serialize for DieRecord {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let Some(ref ex) = self.extra else {
            let len = if self.unit_id.is_some() { 2 } else { 1 };
            let mut map = serializer.serialize_map(Some(len))?;
            map.serialize_entry("tag", &self.tag)?;
            if let Some(uid) = self.unit_id {
                map.serialize_entry("unitId", &uid)?;
            }
            return map.end();
        };
        let mut map = serializer.serialize_map(None)?;
        map.serialize_entry("tag", &self.tag)?;
        if let Some(uid) = self.unit_id {
            map.serialize_entry("unitId", &uid)?;
        }
        if let Some(ref v) = ex.name {
            map.serialize_entry("name", v)?;
        }
        if let Some(ref v) = ex.linkage_name {
            map.serialize_entry("linkageName", v)?;
        }
        if let Some(ref v) = ex.qualified_type_name {
            map.serialize_entry("qualifiedTypeName", v)?;
        }
        if let Some(ref v) = ex.qualified_name {
            map.serialize_entry("qualifiedName", v)?;
        }
        if let Some(v) = ex.type_ref {
            map.serialize_entry("typeRef", &v)?;
        }
        if let Some(v) = ex.abstract_origin_ref {
            map.serialize_entry("abstractOriginRef", &v)?;
        }
        if let Some(v) = ex.specification_ref {
            map.serialize_entry("specificationRef", &v)?;
        }
        if let Some(v) = ex.byte_size {
            map.serialize_entry("byteSize", &v)?;
        }
        if let Some(v) = ex.encoding {
            map.serialize_entry("encoding", &v)?;
        }
        if let Some(v) = ex.virtuality {
            map.serialize_entry("virtuality", &v)?;
        }
        if ex.is_artificial {
            map.serialize_entry("isArtificial", &true)?;
        }
        if ex.is_decl {
            map.serialize_entry("isDecl", &true)?;
        }
        if ex.enum_class {
            map.serialize_entry("enumClass", &true)?;
        }
        if let Some(v) = ex.has_addr {
            map.serialize_entry("hasAddr", &v)?;
        }
        if let Some(v) = ex.address {
            map.serialize_entry("address", &v)?;
        }
        if let Some(v) = ex.address_index {
            map.serialize_entry("addressIndex", &v)?;
        }
        if let Some(v) = ex.member_offset {
            map.serialize_entry("memberOffset", &v)?;
        }
        if ex.member_location_unsupported {
            map.serialize_entry("memberLocationUnsupported", &true)?;
        }
        if let Some(ref v) = ex.member_expression {
            map.serialize_entry("memberExpression", v)?;
        }
        if let Some(v) = ex.bit_size {
            map.serialize_entry("bitSize", &v)?;
        }
        if let Some(v) = ex.bit_offset {
            map.serialize_entry("bitOffset", &v)?;
        }
        if let Some(v) = ex.data_bit_offset {
            map.serialize_entry("dataBitOffset", &v)?;
        }
        if let Some(v) = ex.subrange_count {
            map.serialize_entry("subrangeCount", &v)?;
        }
        if let Some(v) = ex.subrange_upper_bound {
            map.serialize_entry("subrangeUpperBound", &v)?;
        }
        if let Some(ref v) = ex.constant_value {
            map.serialize_entry("constantValue", v)?;
        }
        if ex.cu_local_type {
            map.serialize_entry("cuLocalType", &true)?;
        }
        if let Some(ref v) = ex.local_type_scope {
            map.serialize_entry("localTypeScope", v)?;
        }
        if let Some(v) = ex.base {
            map.serialize_entry("base", &v)?;
        }
        map.end()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DieRecordWire {
    tag: u16,
    #[serde(default)]
    unit_id: Option<usize>,
    #[serde(flatten)]
    extra: DieExtra,
}

impl<'de> Deserialize<'de> for DieRecord {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let wire = DieRecordWire::deserialize(deserializer)?;
        let extra = if wire.extra.is_empty() {
            None
        } else {
            Some(Box::new(wire.extra))
        };
        Ok(Self {
            tag: wire.tag,
            unit_id: wire.unit_id,
            extra,
        })
    }
}

fn is_false(v: &bool) -> bool {
    !*v
}

/// Resolved static/global variable record matching `parseDwarfInternal().variables`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VariableRecord {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_ref: Option<u64>,
    #[serde(default)]
    pub linkage_name: String,
    #[serde(default)]
    pub qualified_name: String,
    #[serde(default)]
    pub source_file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub address: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit_id: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub die_offset: Option<u64>,
}

/// Subprogram display-name record matching `parseDwarfInternal().subprograms`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubprogramRecord {
    pub name: String,
    #[serde(default)]
    pub linkage_name: String,
    #[serde(default)]
    pub qualified_name: String,
}

/// Companion `.dwo` request emitted when skeleton units reference external files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionRequest {
    pub parent_unit_id: usize,
    pub dwo_name: String,
    #[serde(default)]
    pub comp_dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dwo_id: Option<String>,
}

/// Loaded companion `.dwo` slice borrowed directly from the packed input buffer.
#[derive(Debug, Clone)]
pub struct LoadedCompanion<'a> {
    pub parent_unit_id: usize,
    pub path: String,
    pub bytes: &'a [u8],
}

// ============================================================================
// Compact string pool & DIE graph storage
// ============================================================================

/// Interned UTF-8 string handle inside `DwarfGraph::strings`. `StrId::NONE` (`0`) is empty/absent.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub struct StrId(pub u32);

impl StrId {
    pub const NONE: StrId = StrId(0);

    #[inline]
    pub const fn is_none(self) -> bool {
        self.0 == 0
    }
}

/// Flat UTF-8 arena storing unique strings with zero per-string heap allocator overhead.
#[derive(Debug, Clone)]
pub struct StringPool {
    bytes: Vec<u8>,
    offsets: Vec<u32>,
}

impl Default for StringPool {
    fn default() -> Self {
        Self::new()
    }
}

impl StringPool {
    pub fn new() -> Self {
        Self {
            bytes: Vec::new(),
            offsets: vec![0],
        }
    }

    #[inline]
    pub fn get(&self, id: StrId) -> &str {
        if id.0 == 0 {
            return "";
        }
        let idx = id.0 as usize;
        if idx >= self.offsets.len() {
            return "";
        }
        let start = self.offsets[idx - 1] as usize;
        let end = self.offsets[idx] as usize;
        std::str::from_utf8(&self.bytes[start..end]).unwrap_or("")
    }

    pub fn push_raw(&mut self, text: &str) -> StrId {
        if text.is_empty() {
            return StrId::NONE;
        }
        let Ok(next_end) = u32::try_from(self.bytes.len() + text.len()) else {
            return StrId::NONE;
        };
        let Ok(id) = u32::try_from(self.offsets.len()) else {
            return StrId::NONE;
        };
        self.bytes.extend_from_slice(text.as_bytes());
        self.offsets.push(next_end);
        StrId(id)
    }

    pub fn shrink_to_fit(&mut self) {
        self.bytes.shrink_to_fit();
        self.offsets.shrink_to_fit();
    }

    pub fn clear(&mut self) {
        self.bytes.clear();
        self.offsets.clear();
        self.offsets.push(0);
    }

    pub fn memory_bytes(&self) -> usize {
        self.bytes.capacity() + self.offsets.capacity() * std::mem::size_of::<u32>()
    }
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// Parse-time deduplicating string interner backed by `StringPool`.
/// Dropped once parsing finishes so hash buckets never remain resident in a session.
#[derive(Default)]
pub struct StringInterner {
    pub pool: StringPool,
    by_hash: HashMap<u64, Vec<StrId>>,
    by_section_off: HashMap<(usize, u8, usize), StrId>,
}

impl StringInterner {
    pub fn new() -> Self {
        Self {
            pool: StringPool::new(),
            by_hash: HashMap::new(),
            by_section_off: HashMap::new(),
        }
    }

    pub fn clear(&mut self) {
        self.pool.clear();
        self.by_hash.clear();
        self.by_section_off.clear();
    }

    pub fn intern(&mut self, text: &str) -> StrId {
        if text.is_empty() {
            return StrId::NONE;
        }
        let h = fnv1a_64(text.as_bytes());
        if let Some(bucket) = self.by_hash.get(&h) {
            for &id in bucket {
                if self.pool.get(id) == text {
                    return id;
                }
            }
        }
        let id = self.pool.push_raw(text);
        if !id.is_none() {
            self.by_hash.entry(h).or_default().push(id);
        }
        id
    }

    /// Interns a NUL-terminated string from a `.debug_str` or `.debug_line_str` section,
    /// caching by `(input_idx, sec_kind, offset)` so repeated template strings are decoded once.
    pub fn intern_section_cstr(
        &mut self,
        input_idx: usize,
        sec_kind: u8,
        data: &[u8],
        offset: usize,
    ) -> StrId {
        if offset >= data.len() {
            return StrId::NONE;
        }
        let cache_key = (input_idx, sec_kind, offset);
        if let Some(&id) = self.by_section_off.get(&cache_key) {
            return id;
        }
        let slice = &data[offset..];
        let end = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
        let text = String::from_utf8_lossy(&slice[..end]);
        let id = self.intern(&text);
        self.by_section_off.insert(cache_key, id);
        id
    }

    pub(super) fn checkpoint(&self) -> usize {
        self.pool.offsets.len()
    }

    // Called only when the first pass stops at a budget. Keep IDs stable for
    // earlier units, including strings reused by the discarded unit.
    pub(super) fn rollback(&mut self, checkpoint: usize) {
        self.pool.offsets.truncate(checkpoint);
        self.pool
            .bytes
            .truncate(self.pool.offsets[checkpoint - 1] as usize);
        self.by_hash.retain(|_, bucket| {
            bucket.retain(|id| (id.0 as usize) < checkpoint);
            !bucket.is_empty()
        });
        self.by_section_off
            .retain(|_, id| (id.0 as usize) < checkpoint);
        self.pool.shrink_to_fit();
        self.by_hash.shrink_to_fit();
        self.by_section_off.shrink_to_fit();
    }

    pub fn into_pool(mut self) -> StringPool {
        self.pool.shrink_to_fit();
        self.pool
    }

    pub fn estimated_bytes(&self) -> usize {
        self.pool.memory_bytes()
            + self.by_hash.capacity()
                * (std::mem::size_of::<u64>() + std::mem::size_of::<Vec<StrId>>())
            + self.by_hash.len() * (4 * std::mem::size_of::<StrId>())
            + self.by_section_off.capacity()
                * (std::mem::size_of::<(usize, u8, usize)>() + std::mem::size_of::<StrId>())
    }
}

pub const FLAG_IS_ARTIFICIAL: u16 = 1 << 0;
pub const FLAG_IS_DECL: u16 = 1 << 1;
pub const FLAG_ENUM_CLASS: u16 = 1 << 2;
pub const FLAG_MEMBER_LOC_UNSUPPORTED: u16 = 1 << 3;
pub const FLAG_CU_LOCAL_TYPE: u16 = 1 << 4;
pub const FLAG_INVALID_UNIT: u16 = 1 << 5;
pub const FLAG_HAS_ADDR_PRESENT: u16 = 1 << 6;
pub const FLAG_HAS_ADDR_TRUE: u16 = 1 << 7;
pub const FLAG_HAS_BYTE_SIZE: u16 = 1 << 8;
pub const FLAG_NAME_PRESENT: u16 = 1 << 9;

/// Flat 40-byte DIE node (48 bytes with its `u64` offset key) with zero heap allocations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompactDie {
    pub tag: u16,
    pub flags: u16,
    pub unit_id: u32,
    pub name: StrId,
    pub byte_size: u32,
    pub type_ref: u64,
    pub parent: u64,
    pub child_start: u32,
    pub child_len: u32,
}

impl Default for CompactDie {
    fn default() -> Self {
        Self {
            tag: 0,
            flags: 0,
            unit_id: u32::MAX,
            name: StrId::NONE,
            byte_size: u32::MAX,
            type_ref: u64::MAX,
            parent: u64::MAX,
            child_start: 0,
            child_len: 0,
        }
    }
}

impl CompactDie {
    #[inline]
    pub fn unit_id_opt(&self) -> Option<usize> {
        (self.unit_id != u32::MAX).then_some(self.unit_id as usize)
    }

    #[inline]
    pub fn type_ref_opt(&self) -> Option<u64> {
        (self.type_ref != u64::MAX).then_some(self.type_ref)
    }

    #[inline]
    pub fn parent_opt(&self) -> Option<u64> {
        (self.parent != u64::MAX).then_some(self.parent)
    }

    #[inline]
    pub fn is_artificial(&self) -> bool {
        (self.flags & FLAG_IS_ARTIFICIAL) != 0
    }

    #[inline]
    pub fn is_decl(&self) -> bool {
        (self.flags & FLAG_IS_DECL) != 0
    }

    #[inline]
    pub fn enum_class(&self) -> bool {
        (self.flags & FLAG_ENUM_CLASS) != 0
    }

    #[inline]
    pub fn member_location_unsupported(&self) -> bool {
        (self.flags & FLAG_MEMBER_LOC_UNSUPPORTED) != 0
    }

    #[inline]
    pub fn cu_local_type(&self) -> bool {
        (self.flags & FLAG_CU_LOCAL_TYPE) != 0
    }

    #[inline]
    pub fn invalid_unit(&self) -> bool {
        (self.flags & FLAG_INVALID_UNIT) != 0
    }

    #[inline]
    pub fn has_addr(&self) -> Option<bool> {
        if (self.flags & FLAG_HAS_ADDR_PRESENT) != 0 {
            Some((self.flags & FLAG_HAS_ADDR_TRUE) != 0)
        } else {
            None
        }
    }

    #[inline]
    pub fn set_byte_size(&mut self, val: u64, off: u64, large: &mut HashMap<u64, u64>) {
        self.flags |= FLAG_HAS_BYTE_SIZE;
        if val < u64::from(u32::MAX) {
            self.byte_size = val as u32;
            large.remove(&off);
        } else {
            self.byte_size = u32::MAX;
            large.insert(off, val);
        }
    }

    #[inline]
    pub fn set_name(&mut self, id: StrId) {
        self.flags |= FLAG_NAME_PRESENT;
        self.name = id;
    }
}

/// Rare member bitfield/expression attributes stored only for members that carry them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MemberBitExpr {
    pub member_expression: Option<Vec<u8>>,
    pub bit_size: Option<i64>,
    pub bit_offset: Option<i64>,
    pub data_bit_offset: Option<i64>,
}

/// Array subrange bounds stored only for `DW_TAG_subrange_type` DIEs.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct SubrangeExtra {
    pub subrange_count: Option<i64>,
    pub subrange_upper_bound: Option<f64>,
}

/// Compact subprogram record storing interned string IDs and scope offset for on-demand formatting.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SubprogramEntry {
    pub name: StrId,
    pub linkage_name: StrId,
    pub qualified_name: StrId,
    pub scope_off: u64,
}

const MODEL_DW_TAG_CLASS_TYPE: u16 = 0x02;
const MODEL_DW_TAG_ENUMERATION_TYPE: u16 = 0x04;
const MODEL_DW_TAG_LEXICAL_BLOCK: u16 = 0x0b;
const MODEL_DW_TAG_STRUCTURE_TYPE: u16 = 0x13;
const MODEL_DW_TAG_UNION_TYPE: u16 = 0x17;
const MODEL_DW_TAG_ENUMERATOR: u16 = 0x28;
const MODEL_DW_TAG_SUBPROGRAM: u16 = 0x2e;
const MODEL_DW_TAG_NAMESPACE: u16 = 0x39;

#[inline]
fn is_model_scope_tag(tag: u16) -> bool {
    matches!(
        tag,
        MODEL_DW_TAG_NAMESPACE
            | MODEL_DW_TAG_CLASS_TYPE
            | MODEL_DW_TAG_STRUCTURE_TYPE
            | MODEL_DW_TAG_UNION_TYPE
    )
}

#[inline]
fn is_model_type_tag(tag: u16) -> bool {
    matches!(
        tag,
        MODEL_DW_TAG_STRUCTURE_TYPE
            | MODEL_DW_TAG_CLASS_TYPE
            | MODEL_DW_TAG_UNION_TYPE
            | MODEL_DW_TAG_ENUMERATION_TYPE
    )
}

/// Unified compact parsed DWARF graph (produced by `gimli` parser OR deserialized from synthetic JS fixtures).
#[derive(Debug, Clone, Default)]
pub struct DwarfGraph {
    pub strings: StringPool,
    /// Sorted by DIE offset (`u64`) for O(log n) binary-search lookup with zero tree-node overhead.
    pub dies: Vec<(u64, CompactDie)>,
    /// Flat CSR children array indexed by `(die.child_start..die.child_start + die.child_len)`.
    pub children: Vec<u64>,
    pub large_byte_sizes: HashMap<u64, u64>,
    pub encodings: HashMap<u64, u16>,
    pub virtualities: HashMap<u64, u64>,
    pub linkage_names: HashMap<u64, StrId>,
    pub qualified_type_names: HashMap<u64, StrId>,
    pub qualified_names: HashMap<u64, StrId>,
    pub local_type_scopes: HashMap<u64, StrId>,
    pub member_offsets: HashMap<u64, i64>,
    pub member_bit_exprs: HashMap<u64, MemberBitExpr>,
    pub subrange_extras: HashMap<u64, SubrangeExtra>,
    pub constant_values: HashMap<u64, ConstantValue>,
    pub addresses: HashMap<u64, u64>,
    pub origin_refs: HashMap<u64, u64>,
    pub spec_refs: HashMap<u64, u64>,
    pub units: Vec<UnitInfo>,
    pub variables: Vec<VariableRecord>,
    pub subprograms: Vec<SubprogramEntry>,
    pub diagnostics: Vec<Diagnostic>,
    pub partial: Option<PartialSummary>,
    pub companion_requests: Vec<CompanionRequest>,
}

impl DwarfGraph {
    #[inline]
    pub fn get_die(&self, off: u64) -> Option<&CompactDie> {
        self.dies
            .binary_search_by_key(&off, |&(k, _)| k)
            .ok()
            .map(|idx| &self.dies[idx].1)
    }

    #[inline]
    pub fn get_die_mut(&mut self, off: u64) -> Option<&mut CompactDie> {
        self.dies
            .binary_search_by_key(&off, |&(k, _)| k)
            .ok()
            .map(|idx| &mut self.dies[idx].1)
    }

    #[inline]
    pub fn contains_die(&self, off: u64) -> bool {
        self.dies.binary_search_by_key(&off, |&(k, _)| k).is_ok()
    }

    #[inline]
    pub fn children_of(&self, off: u64) -> &[u64] {
        let Some(die) = self.get_die(off) else {
            return &[];
        };
        if die.child_len == 0 {
            return &[];
        }
        let start = die.child_start as usize;
        let end = start + die.child_len as usize;
        self.children.get(start..end).unwrap_or(&[])
    }

    #[inline]
    pub fn parent_of(&self, off: u64) -> Option<u64> {
        self.get_die(off).and_then(CompactDie::parent_opt)
    }

    #[inline]
    pub fn str_of(&self, id: StrId) -> &str {
        self.strings.get(id)
    }

    #[inline]
    pub fn die_name(&self, die: &CompactDie) -> Option<&str> {
        if !die.name.is_none() {
            Some(self.strings.get(die.name))
        } else if (die.flags & FLAG_NAME_PRESENT) != 0 {
            Some("")
        } else {
            None
        }
    }

    #[inline]
    pub fn die_byte_size(&self, off: u64, die: &CompactDie) -> Option<u64> {
        if (die.flags & FLAG_HAS_BYTE_SIZE) == 0 {
            return None;
        }
        if die.byte_size < u32::MAX {
            Some(u64::from(die.byte_size))
        } else {
            self.large_byte_sizes.get(&off).copied()
        }
    }

    #[inline]
    pub fn die_encoding(&self, off: u64) -> Option<u16> {
        self.encodings.get(&off).copied()
    }

    #[inline]
    pub fn die_virtuality(&self, off: u64) -> Option<u64> {
        self.virtualities.get(&off).copied()
    }

    #[inline]
    pub fn die_linkage_name(&self, off: u64) -> Option<&str> {
        self.linkage_names.get(&off).map(|&id| self.strings.get(id))
    }

    #[inline]
    pub fn die_member_offset(&self, off: u64) -> Option<i64> {
        self.member_offsets.get(&off).copied()
    }

    #[inline]
    pub fn die_member_expression(&self, off: u64) -> Option<&[u8]> {
        self.member_bit_exprs
            .get(&off)
            .and_then(|e| e.member_expression.as_deref())
    }

    #[inline]
    pub fn die_bit_size(&self, off: u64) -> Option<i64> {
        self.member_bit_exprs.get(&off).and_then(|e| e.bit_size)
    }

    #[inline]
    pub fn die_bit_offset(&self, off: u64) -> Option<i64> {
        self.member_bit_exprs.get(&off).and_then(|e| e.bit_offset)
    }

    #[inline]
    pub fn die_data_bit_offset(&self, off: u64) -> Option<i64> {
        self.member_bit_exprs
            .get(&off)
            .and_then(|e| e.data_bit_offset)
    }

    #[inline]
    pub fn die_subrange_count(&self, off: u64) -> Option<i64> {
        self.subrange_extras
            .get(&off)
            .and_then(|e| e.subrange_count)
    }

    #[inline]
    pub fn die_subrange_upper_bound(&self, off: u64) -> Option<f64> {
        self.subrange_extras
            .get(&off)
            .and_then(|e| e.subrange_upper_bound)
    }

    #[inline]
    pub fn die_constant_value(&self, off: u64) -> Option<&ConstantValue> {
        self.constant_values.get(&off)
    }

    #[inline]
    pub fn die_address(&self, off: u64) -> Option<u64> {
        self.addresses.get(&off).copied()
    }

    #[inline]
    pub fn die_origin_ref(&self, off: u64) -> Option<u64> {
        self.origin_refs.get(&off).copied()
    }

    #[inline]
    pub fn die_spec_ref(&self, off: u64) -> Option<u64> {
        self.spec_refs.get(&off).copied()
    }

    pub fn scope_prefix(&self, die_off: u64) -> Vec<&str> {
        let mut parts = Vec::new();
        let mut cur = self.parent_of(die_off);
        let mut guard = 0usize;
        while let Some(off) = cur {
            if guard >= 64 {
                break;
            }
            guard += 1;
            let Some(d) = self.get_die(off) else {
                break;
            };
            if is_model_scope_tag(d.tag) && !d.name.is_none() {
                parts.push(self.strings.get(d.name));
            }
            cur = d.parent_opt();
        }
        parts.reverse();
        parts
    }

    pub fn build_qualified_name<'a>(&self, scope_off: u64, name: &'a str) -> Cow<'a, str> {
        let mut parts = self.scope_prefix(scope_off);
        if parts.is_empty() {
            for alt_ref in [self.die_spec_ref(scope_off), self.die_origin_ref(scope_off)]
                .into_iter()
                .flatten()
            {
                let alt = self.scope_prefix(alt_ref);
                if !alt.is_empty() {
                    parts = alt;
                    break;
                }
            }
        }
        if parts.is_empty() {
            Cow::Borrowed(name)
        } else {
            let mut out = String::with_capacity(
                parts.iter().map(|p| p.len() + 2).sum::<usize>() + name.len(),
            );
            for p in parts {
                out.push_str(p);
                out.push_str("::");
            }
            out.push_str(name);
            Cow::Owned(out)
        }
    }

    /// Returns the C++ qualified type name for `off` (explicitly stored or computed lazily).
    pub fn die_qualified_type_name(&self, off: u64) -> Option<Cow<'_, str>> {
        if let Some(&id) = self.qualified_type_names.get(&off) {
            return Some(Cow::Borrowed(self.strings.get(id)));
        }
        let die = self.get_die(off)?;
        if !(is_model_scope_tag(die.tag) || die.tag == MODEL_DW_TAG_ENUMERATION_TYPE) {
            return None;
        }
        if die.name.is_none() {
            return None;
        }
        let nm = self.strings.get(die.name);
        let target_scope = self.die_spec_ref(off).unwrap_or(off);
        Some(self.build_qualified_name(target_scope, nm))
    }

    /// Returns the display name for a DIE (`qualified_type_name` if non-empty, else `name`).
    pub fn die_display_name(&self, off: u64, die: &CompactDie) -> Cow<'_, str> {
        if let Some(qn) = self.die_qualified_type_name(off)
            && !qn.is_empty()
        {
            return qn;
        }
        if !die.name.is_none() {
            Cow::Borrowed(self.strings.get(die.name))
        } else {
            Cow::Borrowed("")
        }
    }

    /// Returns the qualified name for a `DW_TAG_enumerator` DIE (stored or computed lazily).
    pub fn die_enumerator_qualified_name(&self, off: u64) -> Option<Cow<'_, str>> {
        if let Some(&id) = self.qualified_names.get(&off) {
            return Some(Cow::Borrowed(self.strings.get(id)));
        }
        let die = self.get_die(off)?;
        if die.tag != MODEL_DW_TAG_ENUMERATOR || die.name.is_none() {
            return None;
        }
        let nm = self.strings.get(die.name);
        if let Some(poff) = die.parent_opt()
            && let Some(p) = self.get_die(poff)
            && p.enum_class()
            && let Some(pqn) = self.die_qualified_type_name(poff)
            && !pqn.is_empty()
        {
            return Some(Cow::Owned(format!("{pqn}::{nm}")));
        }
        Some(self.build_qualified_name(off, nm))
    }

    /// Computes lexical/anonymous-namespace local scope key matching `type_identity::local_scope`.
    pub fn compute_local_scope(&self, start_ref: u64) -> String {
        let mut seen: HashSet<u64> = HashSet::new();
        let mut scopes: Vec<u64> = Vec::new();
        let mut pending: Vec<u64> = vec![start_ref];
        while let Some(mut current) = pending.pop() {
            loop {
                if seen.contains(&current) {
                    break;
                }
                if seen.len() >= 64 {
                    return format!("unknown:{start_ref}");
                }
                seen.insert(current);
                let Some(die) = self.get_die(current) else {
                    return format!("unknown:{start_ref}");
                };
                if (die.tag == MODEL_DW_TAG_NAMESPACE && die.name.is_none())
                    || die.tag == MODEL_DW_TAG_SUBPROGRAM
                    || die.tag == MODEL_DW_TAG_LEXICAL_BLOCK
                {
                    scopes.push(current);
                }
                if let Some(spec) = self.die_spec_ref(current) {
                    pending.push(spec);
                }
                let Some(parent) = die.parent_opt() else {
                    break;
                };
                current = parent;
            }
        }
        scopes.sort_unstable();
        scopes
            .into_iter()
            .map(|v| v.to_string())
            .collect::<Vec<_>>()
            .join(",")
    }

    pub fn die_local_type_scope(&self, off: u64) -> Cow<'_, str> {
        if let Some(&id) = self.local_type_scopes.get(&off) {
            return Cow::Borrowed(self.strings.get(id));
        }
        if let Some(die) = self.get_die(off)
            && is_model_type_tag(die.tag)
        {
            return Cow::Owned(self.compute_local_scope(off));
        }
        Cow::Borrowed("")
    }

    pub fn die_cu_local_type(&self, off: u64, die: &CompactDie) -> bool {
        if die.cu_local_type() {
            return true;
        }
        if self.local_type_scopes.contains_key(&off) {
            return false;
        }
        is_model_type_tag(die.tag) && !self.compute_local_scope(off).is_empty()
    }

    pub fn subprogram_records(&self) -> Vec<SubprogramRecord> {
        self.subprograms
            .iter()
            .map(|s| {
                let name = self.strings.get(s.name).to_string();
                let linkage_name = self.strings.get(s.linkage_name).to_string();
                let qualified_name = if !s.qualified_name.is_none() {
                    self.strings.get(s.qualified_name).to_string()
                } else if s.scope_off != u64::MAX {
                    self.build_qualified_name(s.scope_off, &name).into_owned()
                } else {
                    name.clone()
                };
                SubprogramRecord {
                    name,
                    linkage_name,
                    qualified_name,
                }
            })
            .collect()
    }

    pub fn shrink_to_fit(&mut self) {
        self.strings.shrink_to_fit();
        self.dies.shrink_to_fit();
        self.children.shrink_to_fit();
        self.large_byte_sizes.shrink_to_fit();
        self.encodings.shrink_to_fit();
        self.virtualities.shrink_to_fit();
        self.linkage_names.shrink_to_fit();
        self.qualified_type_names.shrink_to_fit();
        self.qualified_names.shrink_to_fit();
        self.local_type_scopes.shrink_to_fit();
        self.member_offsets.shrink_to_fit();
        self.member_bit_exprs.shrink_to_fit();
        self.subrange_extras.shrink_to_fit();
        self.constant_values.shrink_to_fit();
        self.addresses.shrink_to_fit();
        self.origin_refs.shrink_to_fit();
        self.spec_refs.shrink_to_fit();
        self.units.shrink_to_fit();
        self.variables.shrink_to_fit();
        self.subprograms.shrink_to_fit();
    }

    fn to_die_record(&self, off: u64, die: &CompactDie) -> DieRecord {
        let mut rec = DieRecord {
            tag: die.tag,
            unit_id: die.unit_id_opt(),
            extra: None,
        };
        if let Some(nm) = self.die_name(die) {
            rec.extra_mut().name = Some(nm.to_string());
        }
        if let Some(ln) = self.die_linkage_name(off) {
            rec.extra_mut().linkage_name = Some(ln.to_string());
        }
        if let Some(qtn) = self.die_qualified_type_name(off) {
            rec.extra_mut().qualified_type_name = Some(qtn.into_owned());
        }
        if let Some(qn) = self.die_enumerator_qualified_name(off) {
            rec.extra_mut().qualified_name = Some(qn.into_owned());
        }
        if let Some(tr) = die.type_ref_opt() {
            rec.extra_mut().type_ref = Some(tr);
        }
        if let Some(ao) = self.die_origin_ref(off) {
            rec.extra_mut().abstract_origin_ref = Some(ao);
        }
        if let Some(sr) = self.die_spec_ref(off) {
            rec.extra_mut().specification_ref = Some(sr);
        }
        if let Some(bs) = self.die_byte_size(off, die) {
            rec.extra_mut().byte_size = Some(bs);
        }
        if let Some(enc) = self.die_encoding(off) {
            rec.extra_mut().encoding = Some(enc);
        }
        if let Some(v) = self.die_virtuality(off) {
            rec.extra_mut().virtuality = Some(v);
        }
        if die.is_artificial() {
            rec.extra_mut().is_artificial = true;
        }
        if die.is_decl() {
            rec.extra_mut().is_decl = true;
        }
        if die.enum_class() {
            rec.extra_mut().enum_class = true;
        }
        if let Some(ha) = die.has_addr() {
            rec.extra_mut().has_addr = Some(ha);
        }
        if let Some(addr) = self.die_address(off) {
            rec.extra_mut().address = Some(addr);
        }
        if let Some(mo) = self.die_member_offset(off) {
            rec.extra_mut().member_offset = Some(mo);
        }
        if die.member_location_unsupported() {
            rec.extra_mut().member_location_unsupported = true;
        }
        if let Some(mbe) = self.member_bit_exprs.get(&off) {
            let ex = rec.extra_mut();
            ex.member_expression = mbe.member_expression.clone();
            ex.bit_size = mbe.bit_size;
            ex.bit_offset = mbe.bit_offset;
            ex.data_bit_offset = mbe.data_bit_offset;
        }
        if let Some(sub) = self.subrange_extras.get(&off) {
            let ex = rec.extra_mut();
            ex.subrange_count = sub.subrange_count;
            ex.subrange_upper_bound = sub.subrange_upper_bound;
        }
        if let Some(cv) = self.die_constant_value(off) {
            rec.extra_mut().constant_value = Some(cv.clone());
        }
        if is_model_type_tag(die.tag) {
            let scope = self.die_local_type_scope(off);
            let cu_local = !scope.is_empty() || die.cu_local_type();
            if cu_local || rec.extra.is_some() || self.local_type_scopes.contains_key(&off) {
                let ex = rec.extra_mut();
                ex.cu_local_type = cu_local;
                ex.local_type_scope = Some(scope.into_owned());
            }
        } else if let Some(&sid) = self.local_type_scopes.get(&off) {
            let ex = rec.extra_mut();
            ex.cu_local_type = die.cu_local_type();
            ex.local_type_scope = Some(self.strings.get(sid).to_string());
        }
        rec
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DwarfGraphWire {
    dies: BTreeMap<u64, DieRecord>,
    children_map: BTreeMap<u64, Vec<u64>>,
    #[serde(default)]
    parent_of: BTreeMap<u64, u64>,
    #[serde(default)]
    units: Vec<UnitInfo>,
    #[serde(default)]
    variables: Vec<VariableRecord>,
    #[serde(default)]
    subprograms: Vec<SubprogramRecord>,
    #[serde(default)]
    diagnostics: Vec<Diagnostic>,
    #[serde(default)]
    partial: Option<PartialSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    companion_requests: Vec<CompanionRequest>,
}

impl Serialize for DwarfGraph {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut dies = BTreeMap::new();
        let mut children_map = BTreeMap::new();
        let mut parent_of = BTreeMap::new();
        for &(off, ref die) in &self.dies {
            dies.insert(off, self.to_die_record(off, die));
            if die.child_len > 0 {
                let start = die.child_start as usize;
                let end = start + die.child_len as usize;
                let slice = &self.children[start..end];
                children_map.insert(off, slice.to_vec());
                for &ch in slice {
                    parent_of.entry(ch).or_insert(off);
                }
            }
            if let Some(p) = die.parent_opt() {
                parent_of.insert(off, p);
            }
        }
        let wire = DwarfGraphWire {
            dies,
            children_map,
            parent_of,
            units: self.units.clone(),
            variables: self.variables.clone(),
            subprograms: self.subprogram_records(),
            diagnostics: self.diagnostics.clone(),
            partial: self.partial.clone(),
            companion_requests: self.companion_requests.clone(),
        };
        wire.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for DwarfGraph {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let wire = DwarfGraphWire::deserialize(deserializer)?;
        let mut interner = StringInterner::new();
        let mut dies: Vec<(u64, CompactDie)> = Vec::with_capacity(wire.dies.len());
        let mut children: Vec<u64> = Vec::new();
        let mut large_byte_sizes = HashMap::new();
        let mut encodings = HashMap::new();
        let mut virtualities = HashMap::new();
        let mut linkage_names = HashMap::new();
        let mut qualified_type_names = HashMap::new();
        let mut qualified_names = HashMap::new();
        let mut local_type_scopes = HashMap::new();
        let mut member_offsets = HashMap::new();
        let mut member_bit_exprs = HashMap::new();
        let mut subrange_extras = HashMap::new();
        let mut constant_values = HashMap::new();
        let mut addresses = HashMap::new();
        let mut origin_refs = HashMap::new();
        let mut spec_refs = HashMap::new();

        for (off, rec) in wire.dies {
            let mut cd = CompactDie {
                tag: rec.tag,
                unit_id: rec
                    .unit_id
                    .and_then(|u| u32::try_from(u).ok())
                    .unwrap_or(u32::MAX),
                parent: wire.parent_of.get(&off).copied().unwrap_or(u64::MAX),
                ..CompactDie::default()
            };
            if let Some(ch) = wire.children_map.get(&off)
                && !ch.is_empty()
            {
                cd.child_start = children.len() as u32;
                cd.child_len = ch.len() as u32;
                children.extend_from_slice(ch);
            }
            if let Some(ex) = rec.extra {
                if let Some(nm) = ex.name {
                    cd.set_name(interner.intern(&nm));
                }
                if let Some(ln) = ex.linkage_name {
                    linkage_names.insert(off, interner.intern(&ln));
                }
                if let Some(qtn) = ex.qualified_type_name {
                    qualified_type_names.insert(off, interner.intern(&qtn));
                }
                if let Some(qn) = ex.qualified_name {
                    qualified_names.insert(off, interner.intern(&qn));
                }
                if let Some(tr) = ex.type_ref {
                    cd.type_ref = tr;
                }
                if let Some(ao) = ex.abstract_origin_ref {
                    origin_refs.insert(off, ao);
                }
                if let Some(sr) = ex.specification_ref {
                    spec_refs.insert(off, sr);
                }
                if let Some(bs) = ex.byte_size {
                    cd.set_byte_size(bs, off, &mut large_byte_sizes);
                }
                if let Some(enc) = ex.encoding {
                    encodings.insert(off, enc);
                }
                if let Some(v) = ex.virtuality {
                    virtualities.insert(off, v);
                }
                if ex.is_artificial {
                    cd.flags |= FLAG_IS_ARTIFICIAL;
                }
                if ex.is_decl {
                    cd.flags |= FLAG_IS_DECL;
                }
                if ex.enum_class {
                    cd.flags |= FLAG_ENUM_CLASS;
                }
                if let Some(ha) = ex.has_addr {
                    cd.flags |= FLAG_HAS_ADDR_PRESENT;
                    if ha {
                        cd.flags |= FLAG_HAS_ADDR_TRUE;
                    }
                }
                if let Some(addr) = ex.address {
                    addresses.insert(off, addr);
                }
                if let Some(mo) = ex.member_offset {
                    member_offsets.insert(off, mo);
                }
                if ex.member_location_unsupported {
                    cd.flags |= FLAG_MEMBER_LOC_UNSUPPORTED;
                }
                if ex.member_expression.is_some()
                    || ex.bit_size.is_some()
                    || ex.bit_offset.is_some()
                    || ex.data_bit_offset.is_some()
                {
                    member_bit_exprs.insert(
                        off,
                        MemberBitExpr {
                            member_expression: ex.member_expression,
                            bit_size: ex.bit_size,
                            bit_offset: ex.bit_offset,
                            data_bit_offset: ex.data_bit_offset,
                        },
                    );
                }
                if ex.subrange_count.is_some() || ex.subrange_upper_bound.is_some() {
                    subrange_extras.insert(
                        off,
                        SubrangeExtra {
                            subrange_count: ex.subrange_count,
                            subrange_upper_bound: ex.subrange_upper_bound,
                        },
                    );
                }
                if let Some(cv) = ex.constant_value {
                    constant_values.insert(off, cv);
                }
                if ex.cu_local_type {
                    cd.flags |= FLAG_CU_LOCAL_TYPE;
                }
                if let Some(lts) = ex.local_type_scope {
                    local_type_scopes.insert(off, interner.intern(&lts));
                }
            }
            dies.push((off, cd));
        }

        let subprograms = wire
            .subprograms
            .into_iter()
            .map(|s| SubprogramEntry {
                name: interner.intern(&s.name),
                linkage_name: interner.intern(&s.linkage_name),
                qualified_name: interner.intern(&s.qualified_name),
                scope_off: u64::MAX,
            })
            .collect();

        Ok(DwarfGraph {
            strings: interner.into_pool(),
            dies,
            children,
            large_byte_sizes,
            encodings,
            virtualities,
            linkage_names,
            qualified_type_names,
            qualified_names,
            local_type_scopes,
            member_offsets,
            member_bit_exprs,
            subrange_extras,
            constant_values,
            addresses,
            origin_refs,
            spec_refs,
            units: wire.units,
            variables: wire.variables,
            subprograms,
            diagnostics: wire.diagnostics,
            partial: wire.partial,
            companion_requests: wire.companion_requests,
        })
    }
}

/// Summary descriptor from `src/dwarf/memberRoles.js`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StdSummary {
    pub kind: String,
    pub targets: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub presence: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnumEntry {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnumInfo {
    pub type_name: String,
    pub entries: Vec<EnumEntry>,
}

/// Output value of `buildVariableTypes`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VariableTypeInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ambiguous: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub type_name: String,
    pub watch_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_boolean: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_const: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_reference: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_member_pointer: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_pointer: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pointer_target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_enum: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_encoding_inferred: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_info: Option<EnumInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_file: Option<String>,
}

/// Minimal ELF symbol info needed by `bindVariableSymbols` and `createRuntimeLayoutResolver`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolRef {
    pub name: String,
    pub address: u64,
    #[serde(default)]
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub elf_name: Option<String>,
}

/// Static composite layout node (`struct` | `class` | `union` | `array`).
///
/// Nodes truncated at `depth-limit` or `expansion-budget` carry `__expansionTypeRef`
/// which the JS adapter converts into the non-enumerable `EXPANSION_TYPE_REF` Symbol.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompositeLayout {
    pub kind: String,
    pub type_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub watch_type: Option<String>,
    pub byte_size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_const: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub std_summary: Option<StdSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub members: Option<Vec<MemberNode>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub element_type: Option<Box<ArrayElementNode>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dimensions: Option<Vec<u64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_elements: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_layout: Option<RuntimeLayout>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberNode {
    pub name: String,
    pub offset: i64,
    pub byte_size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub watch_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_base: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_index: Option<usize>,
    #[serde(rename = "virtual", skip_serializing_if = "Option::is_none")]
    pub is_virtual: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_boolean: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_const: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_reference: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_member_pointer: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_pointer: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pointer_target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_enum: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_encoding_inferred: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_info: Option<EnumInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bit_size: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bit_offset: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub composite_layout: Option<CompositeLayout>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unobservable: Option<String>,
    #[serde(rename = "__expansionTypeRef", skip_serializing_if = "Option::is_none")]
    pub expansion_type_ref: Option<u64>,
    #[serde(skip)]
    pub member_type_ref: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArrayElementNode {
    pub type_name: String,
    pub watch_type: String,
    pub byte_size: u64,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_boolean: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_const: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_reference: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_member_pointer: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_pointer: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pointer_target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_enum: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_encoding_inferred: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_info: Option<EnumInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub composite_layout: Option<CompositeLayout>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unobservable: Option<String>,
    #[serde(rename = "__expansionTypeRef", skip_serializing_if = "Option::is_none")]
    pub expansion_type_ref: Option<u64>,
}

/// Runtime dynamic type graph matching `src/dwarf/runtimeTypes.js`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeLayout {
    pub root: usize,
    pub types: Vec<RuntimeTypeNode>,
    pub dynamic_types: Vec<DynamicTypeEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DynamicTypeEntry {
    pub address: u64,
    pub size: u64,
    #[serde(rename = "type")]
    pub type_id: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeTypeNode {
    pub kind: String,
    pub type_name: String,
    pub byte_size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_const: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pointer_target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_boolean: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub watch_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_member_pointer: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_encoding_inferred: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_info: Option<EnumInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dimensions: Option<Vec<u64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fields: Option<Vec<RuntimeField>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<usize>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub std_summary: Option<StdSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stl: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unobservable: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeField {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_role: Option<String>,
    #[serde(rename = "type")]
    pub type_id: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expression: Option<Vec<u8>>,
    pub is_base: bool,
    #[serde(rename = "virtual")]
    pub is_virtual: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bit_size: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bit_offset: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_bit_offset: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unobservable: Option<String>,
}
