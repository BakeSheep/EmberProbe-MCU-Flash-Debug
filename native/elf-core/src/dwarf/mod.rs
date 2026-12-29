//! DWARF v2–v5 parsing, structural type identity, composite layouts, and
//! runtime dynamic type graphs backed by `gimli`, `flate2`, and `ruzstd`.

pub mod model;
pub mod parser;
pub mod runtime_types;
pub mod sections;
pub mod type_identity;
pub mod types;

pub use model::*;
pub use parser::{ParseOptions, parse_dwarf_internal};
pub use runtime_types::RuntimeLayoutResolver;
pub use sections::{
    AbbrevAttrInfo, AbbrevEntryInfo, SectionBudget, debug_section_data, debug_section_data_cow,
    parse_abbreviations_bounded, parse_abbreviations_summary, read_debug_sections,
};
pub use type_identity::{
    TypeComparer, choose_equivalent_type, declaration_matches_definition, equivalent_types,
    is_type_declaration, normalize_type_declarations,
};
pub use types::{
    CompositeLayoutResolver, bind_variable_symbols, build_composite_layouts,
    build_composite_layouts_dedup, build_display_names, build_display_names_filtered,
    build_variable_types, build_variable_types_dedup, create_variable_type_index,
    encoding_to_watch_type, is_std_type, member_role, resolve_type_info, std_summary,
    unwrap_aliases,
};
