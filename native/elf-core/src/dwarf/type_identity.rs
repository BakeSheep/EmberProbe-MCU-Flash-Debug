//! Structural type equivalence and declaration-to-definition normalization.
//! Mirrors `src/dwarf/typeIdentity.js` exactly while operating on compact `DwarfGraph`.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

use super::model::{CompactDie, ConstantValue, DwarfGraph, StrId};

const MAX_COMPARISON_NODES: usize = 16_384;
const MAX_TOTAL_COMPARISON_NODES: usize = 1 << 20;

const DW_TAG_ARRAY_TYPE: u16 = 0x01;
const DW_TAG_CLASS_TYPE: u16 = 0x02;
const DW_TAG_ENUMERATION_TYPE: u16 = 0x04;
const DW_TAG_MEMBER: u16 = 0x0d;
const DW_TAG_STRUCTURE_TYPE: u16 = 0x13;
const DW_TAG_TYPEDEF: u16 = 0x16;
const DW_TAG_UNION_TYPE: u16 = 0x17;
const DW_TAG_INHERITANCE: u16 = 0x1c;
const DW_TAG_SUBRANGE_TYPE: u16 = 0x21;
const DW_TAG_CONST_TYPE: u16 = 0x26;
const DW_TAG_ENUMERATOR: u16 = 0x28;
const DW_TAG_TEMPLATE_TYPE_PARAMETER: u16 = 0x2f;
const DW_TAG_TEMPLATE_VALUE_PARAMETER: u16 = 0x30;
const DW_TAG_VOLATILE_TYPE: u16 = 0x35;
const DW_TAG_RESTRICT_TYPE: u16 = 0x37;
const DW_TAG_GNU_TEMPLATE_PARAMETER_PACK: u16 = 0x4107;

fn is_type_tag(tag: u16) -> bool {
    matches!(
        tag,
        DW_TAG_STRUCTURE_TYPE | DW_TAG_CLASS_TYPE | DW_TAG_UNION_TYPE | DW_TAG_ENUMERATION_TYPE
    )
}

fn is_child_tag(tag: u16) -> bool {
    matches!(
        tag,
        DW_TAG_MEMBER | DW_TAG_INHERITANCE | DW_TAG_SUBRANGE_TYPE | DW_TAG_ENUMERATOR
    )
}

fn is_template_tag(tag: u16) -> bool {
    matches!(
        tag,
        DW_TAG_TEMPLATE_TYPE_PARAMETER
            | DW_TAG_TEMPLATE_VALUE_PARAMETER
            | DW_TAG_GNU_TEMPLATE_PARAMETER_PACK
    )
}

fn is_wrapper_tag(tag: u16) -> bool {
    matches!(
        tag,
        DW_TAG_TYPEDEF | DW_TAG_CONST_TYPE | DW_TAG_VOLATILE_TYPE | DW_TAG_RESTRICT_TYPE
    )
}

pub fn type_family(tag: u16) -> u16 {
    if tag == DW_TAG_CLASS_TYPE {
        DW_TAG_STRUCTURE_TYPE
    } else {
        tag
    }
}

pub fn type_die(mut r: Option<u64>, graph: &DwarfGraph) -> Option<(u64, &CompactDie)> {
    for _ in 0..32 {
        let key = r?;
        let die = graph.get_die(key)?;
        if !is_wrapper_tag(die.tag) {
            return Some((key, die));
        }
        r = die.type_ref_opt();
    }
    None
}

pub fn is_type_declaration(r: Option<u64>, graph: &DwarfGraph) -> bool {
    type_die(r, graph).is_some_and(|(_, d)| d.is_decl())
}

pub fn declaration_matches_definition(
    left: Option<u64>,
    right: Option<u64>,
    graph: &DwarfGraph,
) -> bool {
    let (Some((a_off, a)), Some((b_off, b))) = (type_die(left, graph), type_die(right, graph))
    else {
        return false;
    };
    if !is_type_tag(a.tag) || type_family(a.tag) != type_family(b.tag) || a.is_decl() == b.is_decl()
    {
        return false;
    }
    let def_size = if a.is_decl() {
        graph.die_byte_size(b_off, b).unwrap_or(0)
    } else {
        graph.die_byte_size(a_off, a).unwrap_or(0)
    };
    if def_size == 0 {
        return false;
    }
    let a_name = graph.die_display_name(a_off, a);
    let b_name = graph.die_display_name(b_off, b);
    if a_name.is_empty() || a_name != b_name {
        return false;
    }
    let a_local = graph.die_cu_local_type(a_off, a);
    let b_local = graph.die_cu_local_type(b_off, b);
    !(a_local || b_local)
        || (a.unit_id_opt() == b.unit_id_opt()
            && graph.die_local_type_scope(a_off) == graph.die_local_type_scope(b_off))
}

fn may_omit_template_parameters(
    a_off: u64,
    a: &CompactDie,
    b_off: u64,
    b: &CompactDie,
    graph: &DwarfGraph,
) -> bool {
    let a_name = graph.die_name(a).unwrap_or("");
    let b_name = graph.die_name(b).unwrap_or("");
    if a.unit_id_opt().is_none()
        || b.unit_id_opt().is_none()
        || a.unit_id_opt() == b.unit_id_opt()
        || a.is_decl()
        || b.is_decl()
        || !is_type_tag(a.tag)
        || a.tag == DW_TAG_ENUMERATION_TYPE
        || graph.die_byte_size(a_off, a).unwrap_or(0) == 0
        || !a_name.contains('<')
        || !a_name.ends_with('>')
        || !b_name.contains('<')
        || !b_name.ends_with('>')
        || graph.die_cu_local_type(a_off, a)
        || graph.die_cu_local_type(b_off, b)
    {
        return false;
    }
    let a_q = graph.die_qualified_type_name(a_off);
    let b_q = graph.die_qualified_type_name(b_off);
    a_q.as_deref().is_some_and(|s| !s.is_empty()) && a_q == b_q
}

#[derive(Debug, Clone, PartialEq)]
struct MetadataKey<'a> {
    name: Cow<'a, str>,
    byte_size: Option<u64>,
    encoding: Option<u16>,
    is_decl: bool,
    enum_class: bool,
    constant_value: Option<&'a ConstantValue>,
    subrange_count: Option<i64>,
    subrange_upper_bound: Option<u64>,
    member_offset: Option<i64>,
    member_location_unsupported: bool,
    member_expression: Option<&'a [u8]>,
    bit_size: Option<i64>,
    bit_offset: Option<i64>,
    data_bit_offset: Option<i64>,
    virtuality: u64,
}

fn die_metadata_key<'a>(
    off: u64,
    die: &'a CompactDie,
    graph: &'a DwarfGraph,
) -> (MetadataKey<'a>, usize) {
    let name = graph.die_display_name(off, die);
    let member_offset = graph.die_member_offset(off);
    let expr = if member_offset.is_none() {
        graph.die_member_expression(off)
    } else {
        None
    };
    let constant_value = graph.die_constant_value(off);
    let approx_len = name.len()
        + expr.map_or(0, |e| e.len() * 4)
        + constant_value.map_or(0, |c| c.as_decimal_string().len() + 16)
        + 64;
    let key = MetadataKey {
        name,
        byte_size: graph.die_byte_size(off, die),
        encoding: graph.die_encoding(off),
        is_decl: die.is_decl(),
        enum_class: die.enum_class(),
        constant_value,
        subrange_count: graph.die_subrange_count(off),
        subrange_upper_bound: graph.die_subrange_upper_bound(off).map(f64::to_bits),
        member_offset,
        member_location_unsupported: die.member_location_unsupported(),
        member_expression: expr,
        bit_size: graph.die_bit_size(off),
        bit_offset: graph.die_bit_offset(off),
        data_bit_offset: graph.die_data_bit_offset(off),
        virtuality: graph.die_virtuality(off).unwrap_or(0),
    };
    (key, approx_len)
}

#[derive(Debug, Default, Clone, Copy)]
pub struct Omissions {
    pub left: usize,
    pub right: usize,
}

pub fn equivalent_types(
    left: Option<u64>,
    right: Option<u64>,
    graph: &DwarfGraph,
    nodes_used: &mut usize,
    omissions: &mut Omissions,
) -> bool {
    let mut pending: Vec<(Option<u64>, Option<u64>, usize)> = vec![(left, right, 0)];
    let mut seen: HashMap<u64, HashSet<u64>> = HashMap::new();

    while let Some((a_opt, b_opt, depth)) = pending.pop() {
        if a_opt == b_opt {
            continue;
        }
        *nodes_used += 1;
        if *nodes_used > MAX_COMPARISON_NODES || depth > 64 {
            return false;
        }
        let (Some(a_ref), Some(b_ref)) = (a_opt, b_opt) else {
            return false;
        };
        let (Some(a), Some(b)) = (graph.get_die(a_ref), graph.get_die(b_ref)) else {
            return false;
        };
        if type_family(a.tag) != type_family(b.tag) {
            return false;
        }
        let (a_meta, a_len) = die_metadata_key(a_ref, a, graph);
        let (b_meta, b_len) = die_metadata_key(b_ref, b, graph);
        if a_len > 65_536 || b_len > 65_536 || a_meta != b_meta {
            return false;
        }
        if seen.get(&a_ref).is_some_and(|s| s.contains(&b_ref)) {
            continue;
        }
        seen.entry(a_ref).or_default().insert(b_ref);

        let a_children = graph.children_of(a_ref);
        let b_children = graph.children_of(b_ref);
        *nodes_used += a_children.len() + b_children.len();
        if *nodes_used > MAX_COMPARISON_NODES {
            return false;
        }

        let a_fields: Vec<u64> = a_children
            .iter()
            .copied()
            .filter(|&off| graph.get_die(off).is_some_and(|d| is_child_tag(d.tag)))
            .collect();
        let b_fields: Vec<u64> = b_children
            .iter()
            .copied()
            .filter(|&off| graph.get_die(off).is_some_and(|d| is_child_tag(d.tag)))
            .collect();
        if a_fields.len() != b_fields.len() {
            return false;
        }
        for (af, bf) in a_fields.into_iter().zip(b_fields) {
            pending.push((Some(af), Some(bf), depth + 1));
        }

        let a_params: Vec<u64> = a_children
            .iter()
            .copied()
            .filter(|&off| graph.get_die(off).is_some_and(|d| is_template_tag(d.tag)))
            .collect();
        let b_params: Vec<u64> = b_children
            .iter()
            .copied()
            .filter(|&off| graph.get_die(off).is_some_and(|d| is_template_tag(d.tag)))
            .collect();
        if a_params.len() == b_params.len() {
            for (ap, bp) in a_params.into_iter().zip(b_params) {
                pending.push((Some(ap), Some(bp), depth + 1));
            }
        } else {
            if (!a_params.is_empty() && !b_params.is_empty())
                || !may_omit_template_parameters(a_ref, a, b_ref, b, graph)
            {
                return false;
            }
            if a_params.is_empty() {
                omissions.left += 1;
            } else {
                omissions.right += 1;
            }
        }

        let a_tr = a.type_ref_opt();
        let b_tr = b.type_ref_opt();
        if a_tr.is_some() || b_tr.is_some() {
            pending.push((a_tr, b_tr, depth + 1));
        }
    }
    let _ = DW_TAG_ARRAY_TYPE;
    true
}

#[derive(Clone, Copy)]
struct CachedCompare {
    same: bool,
    missing: Omissions,
}

/// Bounded cached structural type comparer mirroring `createTypeComparer`.
pub struct TypeComparer {
    total: usize,
    recent_order: Vec<(Option<u64>, Option<u64>)>,
    recent: HashMap<(Option<u64>, Option<u64>), CachedCompare>,
}

impl TypeComparer {
    pub fn new() -> Self {
        Self {
            total: 0,
            recent_order: Vec::new(),
            recent: HashMap::new(),
        }
    }

    pub fn compare(
        &mut self,
        left: Option<u64>,
        right: Option<u64>,
        graph: &DwarfGraph,
        omissions: Option<&mut Omissions>,
    ) -> bool {
        let key = (left, right);
        let entry = if let Some(&cached) = self.recent.get(&key) {
            cached
        } else {
            if self.total >= MAX_TOTAL_COMPARISON_NODES {
                return false;
            }
            let mut nodes = 0usize;
            let mut missing = Omissions::default();
            let same = equivalent_types(left, right, graph, &mut nodes, &mut missing);
            self.total += nodes;
            if self.recent.len() >= 64
                && let Some(oldest) = self.recent_order.first().copied()
            {
                self.recent_order.remove(0);
                self.recent.remove(&oldest);
            }
            let res = CachedCompare { same, missing };
            self.recent.insert(key, res);
            self.recent_order.push(key);
            res
        };
        if entry.same
            && let Some(out) = omissions
        {
            *out = entry.missing;
        }
        entry.same
    }
}

impl Default for TypeComparer {
    fn default() -> Self {
        Self::new()
    }
}

pub fn choose_equivalent_type(
    refs: &[Option<u64>],
    graph: &DwarfGraph,
    comparer: &mut TypeComparer,
) -> Option<Option<u64>> {
    if refs.is_empty() {
        return None;
    }
    let mut missing = vec![0usize; refs.len()];
    let mut relaxed = false;
    for i in 1..refs.len() {
        let mut om = Omissions::default();
        if !comparer.compare(refs[0], refs[i], graph, Some(&mut om)) {
            return None;
        }
        missing[0] += om.left;
        missing[i] += om.right;
        if om.left > 0 || om.right > 0 {
            relaxed = true;
        }
    }
    if !relaxed {
        return Some(refs[0]);
    }
    if refs.len() > 64 {
        return None;
    }
    for left in 1..refs.len() {
        for right in (left + 1)..refs.len() {
            let mut om = Omissions::default();
            if !comparer.compare(refs[left], refs[right], graph, Some(&mut om)) {
                return None;
            }
            missing[left] += om.left;
            missing[right] += om.right;
        }
    }
    let min_val = *missing.iter().min().unwrap_or(&0);
    let idx = missing.iter().position(|&v| v == min_val).unwrap_or(0);
    Some(refs[idx])
}

/// Normalizes declaration-only type references to structurally equivalent complete definitions.
/// Only indexes complete definitions whose base name matches at least one declaration-only type,
/// avoiding huge string/HashMap allocations for template classes that have no forward declarations.
pub fn normalize_type_declarations(graph: &mut DwarfGraph) {
    let _ = normalize_type_declarations_bounded(graph, &mut |_| true);
}

/// Budget-checked variant of `normalize_type_declarations`. Returns `false` and leaves
/// `graph.dies` untouched if temporary index allocations exceed the caller's budget callback.
pub fn normalize_type_declarations_bounded(
    graph: &mut DwarfGraph,
    check_budget: &mut dyn FnMut(usize) -> bool,
) -> bool {
    type Scopes = HashMap<String, Vec<u64>>;
    struct DefGroup {
        shared: Vec<u64>,
        units: HashMap<Option<usize>, Scopes>,
    }

    // Track allocated slots, including spare capacity, without rescanning every
    // scope and candidate vector after each definition.
    fn push_ref(refs: &mut Vec<u64>, r: u64, bytes: &mut usize) {
        let old = refs.capacity();
        refs.push(r);
        *bytes += (refs.capacity() - old) * size_of::<u64>();
    }

    // Collect declaration-only type DIEs and their base names first.
    let mut decl_refs: Vec<u64> = Vec::new();
    let mut decl_names: HashSet<StrId> = HashSet::new();
    let mut has_unnamed_qualified_decl = false;
    for &(r, ref die) in &graph.dies {
        if is_type_tag(die.tag) && die.is_decl() {
            if !die.name.is_none() {
                decl_refs.push(r);
                decl_names.insert(die.name);
            } else if graph.qualified_type_names.contains_key(&r) {
                decl_refs.push(r);
                has_unnamed_qualified_decl = true;
            } else {
                continue;
            }
            if !check_budget(decl_refs.capacity() * 8 + decl_names.capacity() * 8) {
                return false;
            }
        }
    }
    if decl_refs.is_empty() {
        return true;
    }

    let mut definitions: HashMap<(u16, String), DefGroup> = HashMap::new();
    let mut specifications: HashMap<u64, Vec<u64>> = HashMap::new();
    let mut nested_bytes: usize = 0;

    let estimate = |decl_refs: &Vec<u64>,
                    decl_names: &HashSet<StrId>,
                    definitions: &HashMap<(u16, String), DefGroup>,
                    specifications: &HashMap<u64, Vec<u64>>,
                    nested_bytes: usize| {
        decl_refs.capacity() * 8
            + decl_names.capacity() * 8
            + definitions.capacity() * size_of::<((u16, String), DefGroup)>()
            + specifications.capacity() * 32
            + nested_bytes
    };

    for &(r, ref die) in &graph.dies {
        if !is_type_tag(die.tag) || die.is_decl() {
            continue;
        }
        let spec_ref = graph.die_spec_ref(r);
        let name_matches =
            has_unnamed_qualified_decl || (!die.name.is_none() && decl_names.contains(&die.name));
        if !name_matches && spec_ref.is_none() {
            continue;
        }
        if graph.die_byte_size(r, die).unwrap_or(0) == 0 {
            continue;
        }
        let Some(qname) = graph.die_qualified_type_name(r) else {
            continue;
        };
        if qname.is_empty() {
            continue;
        }
        let scope_str = graph.die_local_type_scope(r).into_owned();
        let is_cu_local = !scope_str.is_empty();
        let mut mutated = false;

        if name_matches {
            mutated = true;
            let key = (type_family(die.tag), qname.into_owned());
            let inserted_key = !definitions.contains_key(&key);
            if inserted_key {
                nested_bytes += key.1.capacity();
            }
            let group = definitions.entry(key).or_insert_with(|| DefGroup {
                shared: Vec::new(),
                units: HashMap::new(),
            });
            let old_units = group.units.capacity();
            let scopes = group.units.entry(die.unit_id_opt()).or_default();
            let old_scopes = scopes.capacity();
            if !scopes.contains_key(&scope_str) {
                nested_bytes += scope_str.capacity();
            }
            push_ref(scopes.entry(scope_str).or_default(), r, &mut nested_bytes);
            nested_bytes += (scopes.capacity() - old_scopes) * size_of::<(String, Vec<u64>)>();
            nested_bytes +=
                (group.units.capacity() - old_units) * size_of::<(Option<usize>, Scopes)>();
            if !is_cu_local {
                push_ref(&mut group.shared, r, &mut nested_bytes);
            }
        }

        if let Some(sref) = spec_ref
            && let Some(decl) = graph.get_die(sref)
        {
            let spec_local = !graph.die_local_type_scope(sref).is_empty();
            if decl.is_decl()
                && type_family(decl.tag) == type_family(die.tag)
                && (!(spec_local || is_cu_local) || decl.unit_id_opt() == die.unit_id_opt())
            {
                mutated = true;
                push_ref(
                    specifications.entry(sref).or_default(),
                    r,
                    &mut nested_bytes,
                );
            }
        }

        if mutated
            && !check_budget(estimate(
                &decl_refs,
                &decl_names,
                &definitions,
                &specifications,
                nested_bytes,
            ))
        {
            return false;
        }
    }

    let mut redirects: HashMap<u64, u64> = HashMap::new();
    let mut comparer = TypeComparer::new();
    let mut choices: HashMap<Vec<u64>, Option<u64>> = HashMap::new();

    for &r in &decl_refs {
        let Some(die) = graph.get_die(r) else {
            continue;
        };
        let Some(qname) = graph.die_qualified_type_name(r) else {
            continue;
        };
        if qname.is_empty() {
            continue;
        }
        let key = (type_family(die.tag), qname.into_owned());
        let scope_str = graph.die_local_type_scope(r);
        let is_cu_local = !scope_str.is_empty();
        let candidate_slice: Option<&Vec<u64>> = specifications
            .get(&r)
            .or_else(|| {
                definitions
                    .get(&key)
                    .and_then(|g| g.units.get(&die.unit_id_opt()))
                    .and_then(|u| u.get(scope_str.as_ref()))
            })
            .or_else(|| {
                if !is_cu_local {
                    definitions.get(&key).map(|g| &g.shared)
                } else {
                    None
                }
            });
        let Some(cands) = candidate_slice else {
            continue;
        };
        if cands.is_empty() || cands.len() > 64 {
            continue;
        }
        let chosen = if let Some(&cached) = choices.get(cands) {
            cached
        } else {
            let opt_refs: Vec<Option<u64>> = cands.iter().copied().map(Some).collect();
            let res = choose_equivalent_type(&opt_refs, graph, &mut comparer).flatten();
            nested_bytes += cands.len() * 8;
            choices.insert(cands.clone(), res);
            res
        };
        if let Some(def_ref) = chosen {
            redirects.insert(r, def_ref);
        }
        let total = estimate(
            &decl_refs,
            &decl_names,
            &definitions,
            &specifications,
            nested_bytes,
        ) + redirects.capacity() * 24
            + choices.capacity() * 48
            + comparer.recent.capacity() * size_of::<((Option<u64>, Option<u64>), CachedCompare)>()
            + comparer.recent_order.capacity() * size_of::<(Option<u64>, Option<u64>)>();
        if !check_budget(total) {
            return false;
        }
    }

    if !redirects.is_empty() {
        for (_, die) in &mut graph.dies {
            if let Some(tr) = die.type_ref_opt()
                && let Some(&target) = redirects.get(&tr)
            {
                die.type_ref = target;
            }
        }
    }
    true
}
