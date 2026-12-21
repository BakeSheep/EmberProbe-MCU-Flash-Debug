//! Data structures for parsed DWARF DIE graphs, variable types, composite layouts,
//! and runtime layouts. Field names match EmberProbe's JS contracts directly.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub const DEFAULT_MAX_DIES: usize = 2_000_000;
pub const DEFAULT_MAX_UNITS: usize = 20_000;
pub const DEFAULT_MAX_ABBREVS: usize = 20_000;
pub const DEFAULT_MAX_ATTRS: usize = 200_000;
pub const DEFAULT_MAX_SECTION_BYTES: usize = 32 * 1024 * 1024;
pub const DEFAULT_MAX_COMPANION_BYTES: usize = 64 * 1024 * 1024;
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

impl Default for DwarfBudgets {
    fn default() -> Self {
        Self {
            dies: DEFAULT_MAX_DIES,
            units: DEFAULT_MAX_UNITS,
            abbrevs: DEFAULT_MAX_ABBREVS,
            attrs: DEFAULT_MAX_ATTRS,
            section_bytes: DEFAULT_MAX_SECTION_BYTES,
            companion_bytes: DEFAULT_MAX_COMPANION_BYTES,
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

/// Loaded companion `.dwo` buffer provided back by the host filesystem layer (`src/dwarf/files.js`).
#[derive(Debug, Clone)]
pub struct LoadedCompanion {
    pub parent_unit_id: usize,
    pub path: String,
    pub bytes: Vec<u8>,
}

/// Unified parsed DWARF graph (produced by `gimli` parser OR deserialized from synthetic JS fixtures).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DwarfGraph {
    pub dies: BTreeMap<u64, DieRecord>,
    pub children_map: BTreeMap<u64, Vec<u64>>,
    #[serde(default)]
    pub parent_of: BTreeMap<u64, u64>,
    #[serde(default)]
    pub units: Vec<UnitInfo>,
    #[serde(default)]
    pub variables: Vec<VariableRecord>,
    #[serde(default)]
    pub subprograms: Vec<SubprogramRecord>,
    #[serde(default)]
    pub diagnostics: Vec<Diagnostic>,
    #[serde(default)]
    pub partial: Option<PartialSummary>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub companion_requests: Vec<CompanionRequest>,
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
