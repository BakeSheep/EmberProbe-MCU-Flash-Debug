//! Dynamic runtime type graph builder (pointers, references, STL containers,
//! tuple argument recovery, node-based storage nodes, and atomic vtable catalog).
//! Mirrors `src/dwarf/runtimeTypes.js` exactly.

use std::collections::{BTreeMap, HashMap, HashSet};

use super::model::{
    CompactDie, DwarfError, DwarfGraph, DynamicTypeEntry, MAX_COMPOSITE_BYTES, MAX_COMPOSITE_NODES,
    MAX_RUNTIME_DEPTH, MAX_RUNTIME_TYPES, MAX_TYPE_ALIASES, RuntimeField, RuntimeLayout,
    RuntimeTypeNode, SymbolRef,
};
use super::types::{
    DW_ATE_BOOLEAN, DW_ATE_UNSIGNED, DW_TAG_ARRAY_TYPE, DW_TAG_BASE_TYPE, DW_TAG_CONST_TYPE,
    DW_TAG_ENUMERATION_TYPE, DW_TAG_INHERITANCE, DW_TAG_MEMBER, DW_TAG_POINTER_TYPE,
    DW_TAG_PTR_TO_MEMBER_TYPE, DW_TAG_REFERENCE_TYPE, DW_TAG_RVALUE_REFERENCE_TYPE,
    DW_TAG_SUBROUTINE_TYPE, DW_TAG_UNION_TYPE, ResolvedTypeInfo, VariableTypeIndex,
    array_dimensions, create_variable_type_index, encoding_to_watch_type, is_composite_tag,
    is_wrapper_tag, member_role, resolve_type_info, std_summary, unwrap_aliases,
};

const DW_TAG_TEMPLATE_TYPE_PARAMETER: u16 = 0x2f;
const DW_TAG_GNU_TEMPLATE_PARAMETER_PACK: u16 = 0x4107;
const MAX_SAFE_INT: u64 = (1u64 << 53) - 1;

const STL_NAMES: [&str; 21] = [
    "basic_string",
    "vector",
    "array",
    "pair",
    "tuple",
    "map",
    "multimap",
    "set",
    "multiset",
    "unordered_map",
    "unordered_multimap",
    "unordered_set",
    "unordered_multiset",
    "list",
    "forward_list",
    "deque",
    "unique_ptr",
    "shared_ptr",
    "weak_ptr",
    "optional",
    "variant",
];

fn match_stl_tag(type_name: &str) -> Option<&'static str> {
    let rest = type_name.strip_prefix("std::")?;
    let rest = rest.strip_prefix("__cxx11::").unwrap_or(rest);
    for &tag in &STL_NAMES {
        if rest.starts_with(tag) && rest.as_bytes().get(tag.len()) == Some(&b'<') {
            return Some(tag);
        }
    }
    None
}

fn is_storage_node_stl(stl: &str) -> bool {
    matches!(
        stl,
        "list"
            | "forward_list"
            | "map"
            | "multimap"
            | "set"
            | "multiset"
            | "unordered_map"
            | "unordered_multimap"
            | "unordered_set"
            | "unordered_multiset"
    )
}

fn is_internal_stl_storage_node(qname: &str) -> bool {
    const PREFIXES: [(&str, &str); 4] = [
        ("_List_node<", "::_List_node<"),
        ("_Fwd_list_node<", "::_Fwd_list_node<"),
        ("_Rb_tree_node<", "::_Rb_tree_node<"),
        ("_Hash_node<", "::_Hash_node<"),
    ];
    for (prefix, nested) in PREFIXES {
        if qname.starts_with(prefix) || qname.contains(nested) {
            return true;
        }
    }
    false
}

fn extract_head_base_index(type_name: &str) -> Option<usize> {
    let pos = if type_name.starts_with("_Head_base<") {
        0
    } else {
        type_name.find("::_Head_base<").map(|i| i + 2)?
    };
    let rest = &type_name[pos + "_Head_base<".len()..];
    let comma = rest.find(',')?;
    let digits = &rest[..comma];
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<usize>().ok()
}

fn mark_missing_stl_arguments(types: &mut [RuntimeTypeNode]) {
    for t in types.iter_mut() {
        let Some(ref stl) = t.stl else {
            continue;
        };
        if stl == "tuple" {
            if let Some(inner) = t
                .type_name
                .strip_prefix("std::tuple<")
                .and_then(|s| s.strip_suffix('>'))
                && inner.trim().is_empty()
            {
                continue;
            }
        }
        let required = if stl == "pair" || stl.ends_with("map") {
            2
        } else {
            1
        };
        let arg_len = t.args.as_ref().map_or(0, Vec::len);
        if arg_len < required {
            t.unobservable = Some("template-arguments".to_string());
        }
    }
}

fn recover_tuple_arguments(types: &mut [RuntimeTypeNode]) {
    fn collect(
        id: usize,
        types: &[RuntimeTypeNode],
        result: &mut BTreeMap<usize, usize>,
        seen: &mut HashSet<usize>,
        depth: usize,
    ) {
        if depth > 32 || !seen.insert(id) {
            return;
        }
        let Some(node) = types.get(id) else {
            return;
        };
        if node.kind == "alias" {
            if let Some(target) = node.target {
                collect(target, types, result, seen, depth + 1);
            }
            return;
        }
        let head_idx = extract_head_base_index(&node.type_name);
        if let Some(ref fields) = node.fields {
            for field in fields {
                if let Some(idx) = head_idx
                    && field.name == "_M_head_impl"
                {
                    result.insert(idx, field.type_id);
                } else if field.is_base {
                    collect(field.type_id, types, result, seen, depth + 1);
                }
            }
        }
    }

    let len = types.len();
    for id in 0..len {
        if types[id].stl.as_deref() != Some("tuple")
            || types[id].args.as_ref().is_some_and(|a| !a.is_empty())
        {
            continue;
        }
        let mut map = BTreeMap::new();
        let mut seen = HashSet::new();
        collect(id, types, &mut map, &mut seen, 0);
        if map.is_empty() {
            continue;
        }
        let max_idx = *map.keys().next_back().unwrap();
        let count = max_idx + 1;
        if count <= 256 && (0..count).all(|i| map.contains_key(&i)) {
            let args: Vec<usize> = (0..count).map(|i| map[&i]).collect();
            types[id].args = Some(args);
        }
    }
}

fn indirect_target_name(types: &[RuntimeTypeNode], mut id: usize, show_const: bool) -> String {
    let mut is_const = false;
    for _ in 0..MAX_TYPE_ALIASES {
        let Some(t) = types.get(id) else {
            break;
        };
        if show_const && t.is_const == Some(true) {
            is_const = true;
        }
        if !t.type_name.is_empty() {
            return if is_const && !t.type_name.starts_with("const ") {
                format!("const {}", t.type_name)
            } else {
                t.type_name.clone()
            };
        }
        if t.kind != "alias" {
            break;
        }
        let Some(next) = t.target else {
            break;
        };
        id = next;
    }
    String::new()
}

/// Parses `^(.*?)(?: \(([*&]+)\))?((?:\[\d+\])+)$` without regex dependency.
fn split_array_declarator(name: &str) -> Option<(&str, Option<&str>, &str)> {
    // Walk backwards over one or more `[digits]` suffixes.
    let bytes = name.as_bytes();
    let mut end = bytes.len();
    let mut dims_start = end;
    while end > 0 && bytes[end - 1] == b']' {
        let mut i = end - 1;
        let mut digits = 0usize;
        while i > 0 && bytes[i - 1].is_ascii_digit() {
            i -= 1;
            digits += 1;
        }
        if digits > 0 && i > 0 && bytes[i - 1] == b'[' {
            dims_start = i - 1;
            end = dims_start;
        } else {
            break;
        }
    }
    if dims_start == bytes.len() {
        return None;
    }
    let existing = &name[dims_start..];
    let prefix = &name[..dims_start];
    // Optional ` ([*&]+)` at end of prefix
    if let Some(before_paren) = prefix.strip_suffix(')')
        && let Some(open) = before_paren.rfind(" (")
    {
        let indirect = &before_paren[open + 2..];
        if !indirect.is_empty() && indirect.bytes().all(|b| b == b'*' || b == b'&') {
            return Some((&before_paren[..open], Some(indirect), existing));
        }
    }
    Some((prefix, None, existing))
}

fn with_declarator(name: &str, declarator: &str) -> String {
    let is_dims = declarator.starts_with('[');
    let Some((base, indirect, existing)) = split_array_declarator(name) else {
        return if is_dims {
            format!("{name}{declarator}")
        } else {
            format!("{name} {declarator}")
        };
    };
    if is_dims && indirect.is_none() {
        format!("{base}{declarator}{existing}")
    } else {
        format!("{base} ({}{declarator}){existing}", indirect.unwrap_or(""))
    }
}

fn indirect_type_name(types: &[RuntimeTypeNode], node: &RuntimeTypeNode, tag: u16) -> String {
    let target = node.target.unwrap_or(usize::MAX);
    let inner = indirect_target_name(types, target, node.kind == "reference");
    let base = if !inner.is_empty() {
        inner
    } else if node.pointer_target.as_deref() == Some("function") {
        "function".to_string()
    } else {
        "void".to_string()
    };
    let decl = match tag {
        DW_TAG_POINTER_TYPE => "*",
        DW_TAG_REFERENCE_TYPE => "&",
        DW_TAG_RVALUE_REFERENCE_TYPE => "&&",
        _ => "*",
    };
    with_declarator(&base, decl)
}

fn runtime_pointer_target(graph: &DwarfGraph, r: Option<u64>) -> &'static str {
    let Some(r) = r else {
        return "void";
    };
    let empty_active = HashSet::new();
    let pointee = unwrap_aliases(Some(r), graph, &empty_active);
    if pointee.unobservable.is_some() {
        return "data";
    }
    let Some(target_ref) = pointee.target_ref else {
        return "void";
    };
    let Some(target) = graph.get_die(target_ref) else {
        return "data";
    };
    if target.tag == DW_TAG_SUBROUTINE_TYPE {
        return "function";
    }
    if is_composite_tag(target.tag) && target.is_decl() {
        "incomplete"
    } else {
        "data"
    }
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

fn unavailable_node(type_name: String, byte_size: u64) -> RuntimeTypeNode {
    RuntimeTypeNode {
        kind: "unavailable".to_string(),
        type_name,
        byte_size,
        target: None,
        is_const: None,
        pointer_target: None,
        is_boolean: None,
        watch_type: None,
        is_member_pointer: None,
        enum_encoding_inferred: None,
        enum_info: None,
        count: None,
        dimensions: None,
        fields: None,
        args: None,
        std_summary: None,
        stl: None,
        unobservable: None,
        truncated: None,
    }
}

#[derive(Clone, Copy)]
struct BranchBudget {
    max_types: usize,
    max_work: usize,
    max_bytes: usize,
}

#[derive(Clone)]
struct VtableCandidate {
    type_ref: u64,
    address: u64,
    size: u64,
}

/// Stateful runtime type graph resolver mirroring `createRuntimeLayoutResolver`.
pub struct RuntimeLayoutResolver {
    index: Option<VariableTypeIndex>,
    scalar_cache: HashMap<u64, ResolvedTypeInfo>,
    vtables: HashMap<String, (u64, u64)>,
    /// `None` = not computed yet; `Some(None)` = exceeded 4096 cap; `Some(Some(vec))` = catalog.
    vtable_types: Option<Option<Vec<VtableCandidate>>>,
}

impl RuntimeLayoutResolver {
    pub fn new(graph: &DwarfGraph, symbols: &[SymbolRef]) -> Result<Self, DwarfError> {
        let index = create_variable_type_index(graph)?;
        let mut resolver = Self::new_shared(symbols);
        resolver.index = Some(index);
        Ok(resolver)
    }

    /// Creates a resolver without duplicating `VariableTypeIndex`; callers supply a shared
    /// `&VariableTypeIndex` via `resolve_with_index`.
    pub fn new_shared(symbols: &[SymbolRef]) -> Self {
        let mut vtables = HashMap::new();
        for sym in symbols {
            if sym.name.starts_with("_ZTV") {
                vtables.insert(sym.name.clone(), (sym.address, sym.size));
            }
        }
        Self {
            index: None,
            scalar_cache: HashMap::new(),
            vtables,
            vtable_types: None,
        }
    }

    fn indexed_vtables(&mut self, graph: &DwarfGraph) -> Option<&[VtableCandidate]> {
        if self.vtable_types.is_none() {
            if self.vtables.is_empty() {
                self.vtable_types = Some(Some(Vec::new()));
                return self.vtable_types.as_ref().and_then(|o| o.as_deref());
            }
            let valid_ident = |p: &str| {
                let b = p.as_bytes();
                !b.is_empty()
                    && (b[0].is_ascii_alphabetic() || b[0] == b'_')
                    && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_')
            };
            let mut list = Vec::new();
            let mut overflowed = false;
            for &(r, ref die) in &graph.dies {
                if !is_composite_tag(die.tag) || die.is_decl() || die.name.is_none() {
                    continue;
                }
                // Fast pre-filter: if the leaf name is not a simple identifier (e.g. contains `<`),
                // `parts.iter().all(valid_ident)` cannot succeed, so skip walking parent scopes.
                if !valid_ident(graph.str_of(die.name)) {
                    continue;
                }
                let Some(qname) = graph.die_qualified_type_name(r) else {
                    continue;
                };
                if qname.is_empty() {
                    continue;
                }
                let parts: Vec<&str> = qname.split("::").collect();
                if !parts.iter().all(|p| valid_ident(p)) {
                    continue;
                }
                let encoded: String = parts.iter().map(|p| format!("{}{p}", p.len())).collect();
                let key = if parts.len() > 1 {
                    format!("_ZTVN{encoded}E")
                } else {
                    format!("_ZTV{encoded}")
                };
                let Some(&(address, size)) = self.vtables.get(&key) else {
                    continue;
                };
                if list.len() >= 4096 {
                    overflowed = true;
                    break;
                }
                list.push(VtableCandidate {
                    type_ref: r,
                    address,
                    size,
                });
            }
            self.vtable_types = Some(if overflowed { None } else { Some(list) });
        }
        self.vtable_types.as_ref().and_then(|o| o.as_deref())
    }

    pub fn resolve(
        &mut self,
        graph: &DwarfGraph,
        name: &str,
        on_error: Option<&mut dyn FnMut(&str, DwarfError)>,
    ) -> Result<Option<RuntimeLayout>, DwarfError> {
        let Some(index) = self.index.take() else {
            return Ok(None);
        };
        let res = self.resolve_with_index(graph, &index, name, on_error);
        self.index = Some(index);
        res
    }

    pub fn resolve_with_index(
        &mut self,
        graph: &DwarfGraph,
        index: &VariableTypeIndex,
        name: &str,
        on_error: Option<&mut dyn FnMut(&str, DwarfError)>,
    ) -> Result<Option<RuntimeLayout>, DwarfError> {
        if index.ambiguous_names.contains(name) {
            return Ok(None);
        }
        let Some(var) = index.by_name.get(name) else {
            return Ok(None);
        };
        let Some(root_ref) = var.type_ref else {
            return Ok(None);
        };

        let mut ctx = VisitCtx {
            graph,
            name,
            scalar_cache: &mut self.scalar_cache,
            types: Vec::new(),
            ids: HashMap::new(),
            dynamic: false,
            truncated: false,
            atomic_dynamic: false,
            work: 0,
            metadata_bytes: 0,
            active: HashSet::new(),
            limited_ids: HashMap::new(),
            reported: HashSet::new(),
            on_error,
        };

        let full_budget = BranchBudget {
            max_types: MAX_RUNTIME_TYPES - 3,
            max_work: MAX_COMPOSITE_NODES,
            max_bytes: MAX_COMPOSITE_BYTES,
        };

        let root = ctx.visit(Some(root_ref), 0, true, full_budget)?;
        if !ctx.dynamic {
            return Ok(None);
        }

        // Include internal node layouts for node-based STL containers.
        if ctx
            .types
            .iter()
            .any(|t| t.stl.as_deref().is_some_and(is_storage_node_stl))
        {
            for &(r, ref die) in &graph.dies {
                if is_composite_tag(die.tag)
                    && !die.is_decl()
                    && !die.name.is_none()
                    && graph
                        .die_qualified_type_name(r)
                        .as_deref()
                        .is_some_and(is_internal_stl_storage_node)
                {
                    let _ = ctx.visit(Some(r), 0, true, full_budget)?;
                }
            }
        }

        // Check whether any visited composite has a `_vptr*` field.
        let needs_vtables = ctx.types.iter().any(|t| {
            t.fields
                .as_ref()
                .is_some_and(|fs| fs.iter().any(|f| f.name.starts_with("_vptr")))
        });

        // Release borrow of self.scalar_cache briefly to compute indexed_vtables if needed.
        let mut types = ctx.types;
        let mut ids = ctx.ids;
        let truncated = ctx.truncated;
        let mut work = ctx.work;
        let mut metadata_bytes = ctx.metadata_bytes;
        let mut limited_ids = ctx.limited_ids;
        let mut reported = ctx.reported;
        let mut on_error = ctx.on_error;
        let mut dynamic_types: Vec<DynamicTypeEntry> = Vec::new();

        if needs_vtables {
            let candidates = self.indexed_vtables(graph).map(|s| s.to_vec());
            let start = types.len();
            let start_work = work;
            let start_bytes = metadata_bytes;

            let vtable_res: Result<(), DwarfError> = (|| {
                let Some(cands) = candidates else {
                    return Err(DwarfError::budget(
                        "Runtime dynamic type graph exceeds its 4096 type budget",
                    ));
                };
                let mut vctx = VisitCtx {
                    graph,
                    name,
                    scalar_cache: &mut self.scalar_cache,
                    types: std::mem::take(&mut types),
                    ids: std::mem::take(&mut ids),
                    dynamic: true,
                    truncated,
                    atomic_dynamic: true,
                    work,
                    metadata_bytes,
                    active: HashSet::new(),
                    limited_ids: std::mem::take(&mut limited_ids),
                    reported: std::mem::take(&mut reported),
                    on_error: None,
                };
                let res = (|| {
                    for entry in &cands {
                        let type_id = vctx.visit(Some(entry.type_ref), 0, true, full_budget)?;
                        dynamic_types.push(DynamicTypeEntry {
                            address: entry.address,
                            size: entry.size,
                            type_id,
                        });
                    }
                    Ok(())
                })();
                types = vctx.types;
                ids = vctx.ids;
                work = vctx.work;
                metadata_bytes = vctx.metadata_bytes;
                limited_ids = vctx.limited_ids;
                reported = vctx.reported;
                res
            })();

            if let Err(err) = vtable_res {
                if err.code != "DWARF_BUDGET_EXCEEDED" {
                    return Err(err);
                }
                types.truncate(start);
                work = start_work;
                metadata_bytes = start_bytes;
                ids.retain(|_, id| *id < start);
                dynamic_types.clear();
                if let Some(ref mut cb) = on_error {
                    cb(name, err);
                }
            }
        }
        let _ = (work, metadata_bytes, limited_ids, reported);

        recover_tuple_arguments(&mut types);
        mark_missing_stl_arguments(&mut types);

        Ok(Some(RuntimeLayout {
            root,
            types,
            dynamic_types,
            truncated: truncated.then_some(true),
        }))
    }
}

struct VisitCtx<'a, 'cb> {
    graph: &'a DwarfGraph,
    name: &'a str,
    scalar_cache: &'a mut HashMap<u64, ResolvedTypeInfo>,
    types: Vec<RuntimeTypeNode>,
    ids: HashMap<Option<u64>, usize>,
    dynamic: bool,
    truncated: bool,
    atomic_dynamic: bool,
    work: usize,
    metadata_bytes: usize,
    active: HashSet<u64>,
    limited_ids: HashMap<&'static str, usize>,
    reported: HashSet<&'static str>,
    on_error: Option<&'cb mut dyn FnMut(&str, DwarfError)>,
}

impl<'a, 'cb> VisitCtx<'a, 'cb> {
    fn limit(&mut self, code: &'static str) -> Result<usize, DwarfError> {
        if self.atomic_dynamic {
            return Err(DwarfError::budget(
                "Runtime dynamic type graph exceeds its 4096 type budget",
            ));
        }
        self.truncated = true;
        if self.reported.insert(code)
            && let Some(ref mut cb) = self.on_error
        {
            let err = if code == "type-cycle" {
                DwarfError::type_cycle(format!("Runtime layout branch is unavailable: {code}"))
            } else {
                DwarfError::budget(format!("Runtime layout branch is unavailable: {code}"))
            };
            cb(self.name, err);
        }
        if let Some(&id) = self.limited_ids.get(code) {
            return Ok(id);
        }
        let id = self.types.len();
        self.limited_ids.insert(code, id);
        let mut node = unavailable_node(String::new(), 0);
        node.unobservable = Some(code.to_string());
        self.types.push(node);
        Ok(id)
    }

    fn is_partial(&self, id: usize) -> bool {
        self.types
            .get(id)
            .is_some_and(|t| t.unobservable.is_some() || t.truncated == Some(true))
    }

    fn charge_bytes(
        &mut self,
        id: usize,
        amount: usize,
        max_bytes: usize,
    ) -> Result<bool, DwarfError> {
        if self.metadata_bytes.saturating_add(amount) > max_bytes {
            self.types[id].kind = "unavailable".to_string();
            self.types[id].unobservable = Some("expansion-budget".to_string());
            self.limit("expansion-budget")?;
            return Ok(false);
        }
        self.metadata_bytes += amount;
        Ok(true)
    }

    fn visit(
        &mut self,
        ref_opt: Option<u64>,
        depth: usize,
        by_value: bool,
        budget: BranchBudget,
    ) -> Result<usize, DwarfError> {
        let die_opt = ref_opt.and_then(|r| self.graph.get_die(r));
        if by_value
            && let Some(r) = ref_opt
            && self.active.contains(&r)
            && die_opt.is_some_and(|d| {
                is_composite_tag(d.tag) || is_wrapper_tag(d.tag) || d.tag == DW_TAG_ARRAY_TYPE
            })
        {
            return self.limit("type-cycle");
        }
        if let Some(&existing) = self.ids.get(&ref_opt) {
            return Ok(existing);
        }
        if depth > MAX_RUNTIME_DEPTH {
            return self.limit("depth-limit");
        }
        if self.types.len() >= budget.max_types
            || self.work >= budget.max_work
            || self.metadata_bytes >= budget.max_bytes
        {
            return self.limit("expansion-budget");
        }
        self.work += 1;
        let id = self.types.len();
        self.ids.insert(ref_opt, id);

        let initial_name = ref_opt
            .zip(die_opt)
            .map(|(r, d)| self.graph.die_display_name(r, d).into_owned())
            .unwrap_or_default();
        let initial_size = ref_opt
            .zip(die_opt)
            .and_then(|(r, d)| self.graph.die_byte_size(r, d))
            .unwrap_or(0);
        self.types
            .push(unavailable_node(initial_name, initial_size));

        let (Some(ref_key), Some(die)) = (ref_opt, die_opt) else {
            return Ok(id);
        };

        self.active.insert(ref_key);
        let res = self.visit_body(id, ref_key, die, depth, by_value, budget);
        self.active.remove(&ref_key);
        if self.is_partial(id) {
            self.ids.remove(&ref_opt);
        }
        res?;
        Ok(id)
    }

    fn visit_body(
        &mut self,
        id: usize,
        ref_key: u64,
        die: &CompactDie,
        depth: usize,
        by_value: bool,
        budget: BranchBudget,
    ) -> Result<(), DwarfError> {
        let base_bytes = json_byte_len(&self.types[id]) + 256;
        if !self.charge_bytes(id, base_bytes, budget.max_bytes)? {
            return Ok(());
        }

        if is_wrapper_tag(die.tag) {
            let empty_active = HashSet::new();
            let unwrapped = unwrap_aliases(Some(ref_key), self.graph, &empty_active);
            if let Some(unobs) = unwrapped.unobservable {
                self.types[id].unobservable = Some(unobs.to_string());
                self.limit(unobs)?;
                return Ok(());
            }
            let target = self.visit(unwrapped.target_ref, depth, by_value, budget)?;
            let is_const = unwrapped
                .aliases
                .iter()
                .filter_map(|&r| self.graph.get_die(r))
                .any(|a| a.tag == DW_TAG_CONST_TYPE);
            let target_bs = self.types[target].byte_size;
            let target_partial = self.is_partial(target);
            let node = &mut self.types[id];
            node.kind = "alias".to_string();
            node.target = Some(target);
            node.is_const = Some(is_const);
            if node.byte_size == 0 {
                node.byte_size = target_bs;
            }
            if target_partial {
                node.truncated = Some(true);
            }
            return Ok(());
        }

        if matches!(
            die.tag,
            DW_TAG_POINTER_TYPE | DW_TAG_REFERENCE_TYPE | DW_TAG_RVALUE_REFERENCE_TYPE
        ) {
            let is_ptr = die.tag == DW_TAG_POINTER_TYPE;
            let addr_size = die
                .unit_id_opt()
                .and_then(|uid| self.graph.units.get(uid))
                .map_or(4u64, |u| u64::from(u.addr_size));
            let bs = if is_ptr {
                4
            } else {
                self.graph
                    .die_byte_size(ref_key, die)
                    .filter(|&b| b > 0)
                    .unwrap_or(addr_size)
            };
            self.types[id].kind = if is_ptr { "pointer" } else { "reference" }.to_string();
            self.types[id].byte_size = bs;
            let target = self.visit(die.type_ref_opt(), depth + 1, false, budget)?;
            let pt = runtime_pointer_target(self.graph, die.type_ref_opt()).to_string();
            let target_partial = self.is_partial(target);
            self.types[id].target = Some(target);
            self.types[id].pointer_target = Some(pt);
            if self.types[id].type_name.is_empty() {
                let tn = indirect_type_name(&self.types, &self.types[id], die.tag);
                self.types[id].type_name = tn;
            }
            if target_partial {
                self.types[id].truncated = Some(true);
            }
            self.dynamic = true;
            return Ok(());
        }

        if matches!(
            die.tag,
            DW_TAG_BASE_TYPE | DW_TAG_ENUMERATION_TYPE | DW_TAG_PTR_TO_MEMBER_TYPE
        ) {
            self.types[id].kind = "scalar".to_string();
            if die.tag == DW_TAG_PTR_TO_MEMBER_TYPE {
                if self.types[id].byte_size == 0 {
                    self.types[id].byte_size =
                        if runtime_pointer_target(self.graph, die.type_ref_opt()) == "function" {
                            8
                        } else {
                            4
                        };
                }
                self.types[id].is_member_pointer = Some(true);
            }
            let die_enc = self.graph.die_encoding(ref_key);
            self.types[id].is_boolean = Some(die_enc == Some(DW_ATE_BOOLEAN));
            let enc = if die.tag == DW_TAG_PTR_TO_MEMBER_TYPE {
                Some(DW_ATE_UNSIGNED)
            } else {
                die_enc
            };
            self.types[id].watch_type =
                Some(encoding_to_watch_type(enc, self.types[id].byte_size).to_string());
            if die.tag == DW_TAG_ENUMERATION_TYPE {
                let mut act = HashSet::new();
                let info =
                    resolve_type_info(Some(ref_key), self.graph, self.scalar_cache, 0, &mut act)?;
                self.types[id].byte_size = info.byte_size;
                self.types[id].watch_type = Some(info.watch_type);
                self.types[id].enum_encoding_inferred = Some(info.enum_encoding_inferred);
                if let Some(ei) = info.enum_info {
                    let sz = json_byte_len(&ei);
                    if !self.charge_bytes(id, sz, budget.max_bytes)? {
                        return Ok(());
                    }
                    self.types[id].enum_info = Some(ei);
                }
            }
            return Ok(());
        }

        if die.tag == DW_TAG_ARRAY_TYPE {
            let mut dims = array_dimensions(ref_key, self.graph, "DWARF")?;
            if dims.is_empty() {
                dims.push(0);
            }
            if depth + dims.len() > MAX_RUNTIME_DEPTH {
                self.types[id].unobservable = Some("depth-limit".to_string());
                self.limit("depth-limit")?;
                return Ok(());
            }
            let element = self.visit(die.type_ref_opt(), depth + dims.len(), true, budget)?;
            let elem_name = indirect_target_name(&self.types, element, true);
            let elem_bs = self.types[element].byte_size;
            let elem_trunc = self.is_partial(element);

            let mut layers: Vec<RuntimeTypeNode> = Vec::with_capacity(dims.len());
            let mut count: u128 = 1;
            let mut byte_size: u128 = u128::from(elem_bs);
            let mut suffix = String::new();
            for &dim in dims.iter().rev() {
                count = count.saturating_mul(u128::from(dim));
                byte_size = byte_size.saturating_mul(u128::from(dim));
                if count > u128::from(MAX_SAFE_INT) || byte_size > u128::from(MAX_SAFE_INT) {
                    return Err(DwarfError::budget(
                        "Runtime array dimension exceeds its integer budget",
                    ));
                }
                suffix = format!("[{dim}]{suffix}");
                let mut layer = unavailable_node(
                    if elem_name.is_empty() {
                        String::new()
                    } else {
                        with_declarator(&elem_name, &suffix)
                    },
                    byte_size as u64,
                );
                layer.kind = "array".to_string();
                layer.count = Some(dim);
                if elem_trunc {
                    layer.truncated = Some(true);
                }
                layers.push(layer);
            }
            let mut outer = layers.pop().unwrap();
            if dims.len() > 1 {
                outer.dimensions = Some(dims);
            }
            let needed_bytes: usize = layers.iter().map(|l| json_byte_len(l) + 256).sum::<usize>()
                + json_byte_len(&outer);
            let inner_count = layers.len();
            if self.types.len() + inner_count > budget.max_types
                || self.work + inner_count > budget.max_work
                || !self.charge_bytes(id, needed_bytes, budget.max_bytes)?
            {
                self.types[id].unobservable = Some("expansion-budget".to_string());
                self.limit("expansion-budget")?;
                return Ok(());
            }
            self.work += inner_count;
            let mut target = element;
            for mut layer in layers {
                layer.target = Some(target);
                self.types.push(layer);
                target = self.types.len() - 1;
            }
            let orig_bs = self.types[id].byte_size;
            let orig_tn = std::mem::take(&mut self.types[id].type_name);
            outer.byte_size = if orig_bs > 0 {
                orig_bs
            } else {
                outer.byte_size
            };
            outer.type_name = if !orig_tn.is_empty() {
                orig_tn
            } else {
                outer.type_name
            };
            outer.target = Some(target);
            self.types[id] = outer;
            return Ok(());
        }

        if is_composite_tag(die.tag) && !die.is_decl() {
            let offsets = self.graph.children_of(ref_key);
            if self.work + offsets.len() > budget.max_work {
                self.types[id].unobservable = Some("expansion-budget".to_string());
                self.limit("expansion-budget")?;
                return Ok(());
            }
            self.work += offsets.len();

            let field_offs: Vec<u64> = offsets
                .iter()
                .copied()
                .filter(|&off| {
                    self.graph.get_die(off).is_some_and(|ch| {
                        (ch.tag == DW_TAG_MEMBER || ch.tag == DW_TAG_INHERITANCE) && !ch.is_decl()
                    })
                })
                .collect();

            // Reserve field metadata bytes before visiting any child.
            for &off in &field_offs {
                let Some(ch) = self.graph.get_die(off) else {
                    continue;
                };
                let est = self.graph.die_name(ch).unwrap_or("?").len()
                    + self
                        .graph
                        .die_member_expression(off)
                        .map_or(0, |e| e.len() * 4)
                    + 64
                    + 128;
                if !self.charge_bytes(id, est, budget.max_bytes)? {
                    return Ok(());
                }
            }

            let kind = if die.tag == DW_TAG_UNION_TYPE {
                "union"
            } else {
                "class"
            };
            let parent_tn = self.types[id].type_name.clone();
            let summary = std_summary(&parent_tn);
            self.types[id].kind = kind.to_string();
            self.types[id].fields = Some(Vec::new());
            self.types[id].args = Some(Vec::new());
            self.types[id].std_summary = summary;

            // Collect template type arguments (flattening GNU parameter packs).
            let mut arg_refs: Vec<u64> = Vec::new();
            let mut pending: Vec<u64> = offsets.to_vec();
            let mut seen_args: HashSet<u64> = HashSet::new();
            let mut arg_visits = 0usize;
            while let Some(off) = pending.pop() {
                if !seen_args.insert(off) {
                    continue;
                }
                if let Some(ch) = self.graph.get_die(off) {
                    if ch.tag == DW_TAG_TEMPLATE_TYPE_PARAMETER
                        && let Some(tr) = ch.type_ref_opt()
                    {
                        arg_refs.push(tr);
                    } else if ch.tag == DW_TAG_GNU_TEMPLATE_PARAMETER_PACK {
                        let nested = self.graph.children_of(off);
                        if self.work + nested.len() > budget.max_work {
                            self.types[id].kind = "unavailable".to_string();
                            self.types[id].unobservable = Some("expansion-budget".to_string());
                            self.limit("expansion-budget")?;
                            return Ok(());
                        }
                        self.work += nested.len();
                        pending.extend_from_slice(nested);
                    }
                }
                arg_visits += 1;
                if arg_visits > MAX_COMPOSITE_NODES || arg_refs.len() > MAX_TYPE_ALIASES {
                    self.types[id].kind = "unavailable".to_string();
                    self.types[id].unobservable = Some("expansion-budget".to_string());
                    self.limit("expansion-budget")?;
                    return Ok(());
                }
            }
            arg_refs.reverse();
            if !self.charge_bytes(id, arg_refs.len() * 16, budget.max_bytes)? {
                return Ok(());
            }

            let mut branches = field_offs.len() + arg_refs.len();
            let make_child_budget = |branches: &mut usize,
                                     types_len: usize,
                                     work: usize,
                                     bytes: usize|
             -> BranchBudget {
                let rem = branches.saturating_sub(1);
                let res_types = (rem * 4).min(budget.max_types.saturating_sub(types_len) / 2);
                let res_work = (rem * 4).min(budget.max_work.saturating_sub(work) / 2);
                let res_bytes = (rem * 512).min(budget.max_bytes.saturating_sub(bytes) / 2);
                *branches = rem;
                BranchBudget {
                    max_types: budget.max_types.saturating_sub(res_types),
                    max_work: budget.max_work.saturating_sub(res_work),
                    max_bytes: budget.max_bytes.saturating_sub(res_bytes),
                }
            };

            let mut base_idx = 0usize;
            let mut built_fields = Vec::with_capacity(field_offs.len());
            let mut any_partial = false;
            for &off in &field_offs {
                let Some(ch) = self.graph.get_die(off) else {
                    continue;
                };
                let cb = make_child_budget(
                    &mut branches,
                    self.types.len(),
                    self.work,
                    self.metadata_bytes,
                );
                let target = self.visit(ch.type_ref_opt(), depth + 1, true, cb)?;
                let is_base = ch.tag == DW_TAG_INHERITANCE;
                let ch_name = self.graph.die_name(ch);
                let fname = if is_base {
                    let n = format!("@base{base_idx}");
                    base_idx += 1;
                    n
                } else {
                    ch_name.filter(|s| !s.is_empty()).unwrap_or("?").to_string()
                };
                let role = member_role(
                    &parent_tn,
                    ch_name.unwrap_or(""),
                    is_base,
                    ch.is_artificial(),
                )
                .map(str::to_string);
                let target_bs = self.types[target].byte_size;
                let ch_data_bit_offset = self.graph.die_data_bit_offset(off);
                let ch_bit_offset = self.graph.die_bit_offset(off);
                let ch_bit_size = self.graph.die_bit_size(off);
                let ch_member_offset = self.graph.die_member_offset(off);
                let bit_offset = if let Some(dbo) = ch_data_bit_offset {
                    Some(dbo.rem_euclid(8))
                } else if let Some(bo) = ch_bit_offset {
                    let storage = self
                        .graph
                        .die_byte_size(off, ch)
                        .filter(|&b| b > 0)
                        .unwrap_or(target_bs);
                    i64::try_from(storage)
                        .ok()
                        .and_then(|sz| sz.checked_mul(8))
                        .and_then(|bits| bits.checked_sub(bo))
                        .and_then(|bits| bits.checked_sub(ch_bit_size.unwrap_or(0)))
                } else {
                    None
                };
                let target_unobs = self.types[target].unobservable.clone();
                if self.is_partial(target) {
                    any_partial = true;
                }
                built_fields.push(RuntimeField {
                    name: fname,
                    member_role: role,
                    type_id: target,
                    offset: ch_member_offset,
                    expression: if ch_member_offset.is_none() {
                        self.graph.die_member_expression(off).map(|s| s.to_vec())
                    } else {
                        None
                    },
                    is_base,
                    is_virtual: self.graph.die_virtuality(off).unwrap_or(0) != 0,
                    bit_size: ch_bit_size,
                    bit_offset,
                    data_bit_offset: ch_data_bit_offset,
                    unobservable: target_unobs,
                });
            }

            let mut built_args = Vec::with_capacity(arg_refs.len());
            for arg_ref in arg_refs {
                let cb = make_child_budget(
                    &mut branches,
                    self.types.len(),
                    self.work,
                    self.metadata_bytes,
                );
                let target = self.visit(Some(arg_ref), depth + 1, false, cb)?;
                if self.is_partial(target) {
                    any_partial = true;
                }
                built_args.push(target);
            }

            let node = &mut self.types[id];
            node.fields = Some(built_fields);
            node.args = Some(built_args);
            if any_partial {
                node.truncated = Some(true);
            }

            if let Some(stl_tag) = match_stl_tag(&parent_tn) {
                let die_name = self.graph.die_name(die).unwrap_or("");
                if die_name == parent_tn
                    || (die_name.starts_with(stl_tag)
                        && die_name.as_bytes().get(stl_tag.len()) == Some(&b'<'))
                {
                    node.stl = Some(stl_tag.to_string());
                    self.dynamic = true;
                }
            }
        }

        Ok(())
    }
}
