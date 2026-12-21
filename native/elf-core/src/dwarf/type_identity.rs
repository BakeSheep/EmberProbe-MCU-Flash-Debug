//! Structural type equivalence and declaration-to-definition normalization.
//! Mirrors `src/dwarf/typeIdentity.js` exactly.

use std::collections::{BTreeMap, HashMap, HashSet};

use super::model::{ConstantValue, DieRecord, DwarfGraph};

const MAX_COMPARISON_NODES: usize = 16_384;
const MAX_TOTAL_COMPARISON_NODES: usize = 1 << 20;

const DW_TAG_ARRAY_TYPE: u16 = 0x01;
const DW_TAG_CLASS_TYPE: u16 = 0x02;
const DW_TAG_ENUMERATION_TYPE: u16 = 0x04;
const DW_TAG_LEXICAL_BLOCK: u16 = 0x0b;
const DW_TAG_MEMBER: u16 = 0x0d;
const DW_TAG_STRUCTURE_TYPE: u16 = 0x13;
const DW_TAG_TYPEDEF: u16 = 0x16;
const DW_TAG_UNION_TYPE: u16 = 0x17;
const DW_TAG_INHERITANCE: u16 = 0x1c;
const DW_TAG_SUBRANGE_TYPE: u16 = 0x21;
const DW_TAG_CONST_TYPE: u16 = 0x26;
const DW_TAG_ENUMERATOR: u16 = 0x28;
const DW_TAG_SUBPROGRAM: u16 = 0x2e;
const DW_TAG_TEMPLATE_TYPE_PARAMETER: u16 = 0x2f;
const DW_TAG_TEMPLATE_VALUE_PARAMETER: u16 = 0x30;
const DW_TAG_VOLATILE_TYPE: u16 = 0x35;
const DW_TAG_RESTRICT_TYPE: u16 = 0x37;
const DW_TAG_NAMESPACE: u16 = 0x39;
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

pub fn type_die<'a>(
    mut r: Option<u64>,
    dies: &'a BTreeMap<u64, DieRecord>,
) -> Option<&'a DieRecord> {
    for _ in 0..32 {
        let key = r?;
        let die = dies.get(&key)?;
        if !is_wrapper_tag(die.tag) {
            return Some(die);
        }
        r = die.type_ref;
    }
    None
}

pub fn is_type_declaration(r: Option<u64>, dies: &BTreeMap<u64, DieRecord>) -> bool {
    type_die(r, dies).is_some_and(|d| d.is_decl)
}

pub fn declaration_matches_definition(
    left: Option<u64>,
    right: Option<u64>,
    dies: &BTreeMap<u64, DieRecord>,
) -> bool {
    let (Some(a), Some(b)) = (type_die(left, dies), type_die(right, dies)) else {
        return false;
    };
    if !is_type_tag(a.tag) || type_family(a.tag) != type_family(b.tag) || a.is_decl == b.is_decl {
        return false;
    }
    let def_size = if a.is_decl {
        b.byte_size.unwrap_or(0)
    } else {
        a.byte_size.unwrap_or(0)
    };
    if def_size == 0 {
        return false;
    }
    let a_name = a
        .qualified_type_name
        .as_deref()
        .or(a.name.as_deref())
        .unwrap_or("");
    let b_name = b
        .qualified_type_name
        .as_deref()
        .or(b.name.as_deref())
        .unwrap_or("");
    if a_name.is_empty() || a_name != b_name {
        return false;
    }
    !(a.cu_local_type || b.cu_local_type)
        || (a.unit_id == b.unit_id && a.local_type_scope == b.local_type_scope)
}

fn may_omit_template_parameters(a: &DieRecord, b: &DieRecord) -> bool {
    let a_name = a.name.as_deref().unwrap_or("");
    let b_name = b.name.as_deref().unwrap_or("");
    a.unit_id.is_some()
        && b.unit_id.is_some()
        && a.unit_id != b.unit_id
        && !a.cu_local_type
        && !b.cu_local_type
        && !a.is_decl
        && !b.is_decl
        && is_type_tag(a.tag)
        && a.tag != DW_TAG_ENUMERATION_TYPE
        && a.byte_size.unwrap_or(0) > 0
        && a.qualified_type_name
            .as_deref()
            .is_some_and(|s| !s.is_empty())
        && a.qualified_type_name == b.qualified_type_name
        && a_name.contains('<')
        && a_name.ends_with('>')
        && b_name.contains('<')
        && b_name.ends_with('>')
}

#[derive(Debug, Clone, PartialEq)]
struct MetadataKey<'a> {
    name: &'a str,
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

fn die_metadata_key(die: &DieRecord) -> (MetadataKey<'_>, usize) {
    let name = die
        .qualified_type_name
        .as_deref()
        .or(die.name.as_deref())
        .unwrap_or("");
    let expr = if die.member_offset.is_none() {
        die.member_expression.as_deref()
    } else {
        None
    };
    // Approximate JSON byte length guard (> 65536 rejected like JS).
    let approx_len = name.len()
        + expr.map_or(0, |e| e.len() * 4)
        + die
            .constant_value
            .as_ref()
            .map_or(0, |c| c.as_decimal_string().len() + 16)
        + 64;
    let key = MetadataKey {
        name,
        byte_size: die.byte_size,
        encoding: die.encoding,
        is_decl: die.is_decl,
        enum_class: die.enum_class,
        constant_value: die.constant_value.as_ref(),
        subrange_count: die.subrange_count,
        subrange_upper_bound: die.subrange_upper_bound.map(f64::to_bits),
        member_offset: die.member_offset,
        member_location_unsupported: die.member_location_unsupported,
        member_expression: expr,
        bit_size: die.bit_size,
        bit_offset: die.bit_offset,
        data_bit_offset: die.data_bit_offset,
        virtuality: die.virtuality.unwrap_or(0),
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
        let (Some(a), Some(b)) = (graph.dies.get(&a_ref), graph.dies.get(&b_ref)) else {
            return false;
        };
        if type_family(a.tag) != type_family(b.tag) {
            return false;
        }
        let (a_meta, a_len) = die_metadata_key(a);
        let (b_meta, b_len) = die_metadata_key(b);
        if a_len > 65_536 || b_len > 65_536 || a_meta != b_meta {
            return false;
        }
        if seen.get(&a_ref).is_some_and(|s| s.contains(&b_ref)) {
            continue;
        }
        seen.entry(a_ref).or_default().insert(b_ref);

        let a_children = graph
            .children_map
            .get(&a_ref)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let b_children = graph
            .children_map
            .get(&b_ref)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        *nodes_used += a_children.len() + b_children.len();
        if *nodes_used > MAX_COMPARISON_NODES {
            return false;
        }

        let a_fields: Vec<u64> = a_children
            .iter()
            .copied()
            .filter(|off| graph.dies.get(off).is_some_and(|d| is_child_tag(d.tag)))
            .collect();
        let b_fields: Vec<u64> = b_children
            .iter()
            .copied()
            .filter(|off| graph.dies.get(off).is_some_and(|d| is_child_tag(d.tag)))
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
            .filter(|off| graph.dies.get(off).is_some_and(|d| is_template_tag(d.tag)))
            .collect();
        let b_params: Vec<u64> = b_children
            .iter()
            .copied()
            .filter(|off| graph.dies.get(off).is_some_and(|d| is_template_tag(d.tag)))
            .collect();
        if a_params.len() == b_params.len() {
            for (ap, bp) in a_params.into_iter().zip(b_params) {
                pending.push((Some(ap), Some(bp), depth + 1));
            }
        } else {
            if (!a_params.is_empty() && !b_params.is_empty()) || !may_omit_template_parameters(a, b)
            {
                return false;
            }
            if a_params.is_empty() {
                omissions.left += 1;
            } else {
                omissions.right += 1;
            }
        }

        if a.type_ref.is_some() || b.type_ref.is_some() {
            pending.push((a.type_ref, b.type_ref, depth + 1));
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

fn local_scope(
    start_ref: u64,
    dies: &BTreeMap<u64, DieRecord>,
    parent_of: &BTreeMap<u64, u64>,
) -> String {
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
            let Some(die) = dies.get(&current) else {
                return format!("unknown:{start_ref}");
            };
            if (die.tag == DW_TAG_NAMESPACE && die.name.as_deref().unwrap_or("").is_empty())
                || die.tag == DW_TAG_SUBPROGRAM
                || die.tag == DW_TAG_LEXICAL_BLOCK
            {
                scopes.push(current);
            }
            if let Some(spec) = die.specification_ref {
                pending.push(spec);
            }
            let Some(&parent) = parent_of.get(&current) else {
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

/// Normalizes declaration-only type references to structurally equivalent complete definitions.
pub fn normalize_type_declarations(graph: &mut DwarfGraph) {
    struct DefGroup {
        shared: Vec<u64>,
        units: HashMap<Option<usize>, HashMap<String, Vec<u64>>>,
    }

    let mut definitions: HashMap<(u16, String), DefGroup> = HashMap::new();
    let mut specifications: HashMap<u64, Vec<u64>> = HashMap::new();

    // First compute local_type_scope & cu_local_type on all TYPE_TAGS DIEs.
    let type_refs: Vec<u64> = graph
        .dies
        .iter()
        .filter_map(|(&r, d)| is_type_tag(d.tag).then_some(r))
        .collect();

    let scopes: Vec<(u64, String)> = type_refs
        .iter()
        .map(|&r| (r, local_scope(r, &graph.dies, &graph.parent_of)))
        .collect();
    for (r, scope) in scopes {
        if let Some(die) = graph.dies.get_mut(&r) {
            if !scope.is_empty() || die.extra.is_some() {
                let ex = die.extra_mut();
                ex.cu_local_type = !scope.is_empty();
                ex.local_type_scope = Some(scope);
            }
        }
    }

    for &r in &type_refs {
        let Some(die) = graph.dies.get(&r) else {
            continue;
        };
        let Some(ref qname) = die.qualified_type_name else {
            continue;
        };
        if die.is_decl || qname.is_empty() || die.byte_size.unwrap_or(0) == 0 {
            continue;
        }
        let key = (type_family(die.tag), qname.clone());
        let group = definitions.entry(key).or_insert_with(|| DefGroup {
            shared: Vec::new(),
            units: HashMap::new(),
        });
        let scope_str = die.local_type_scope.clone().unwrap_or_default();
        group
            .units
            .entry(die.unit_id)
            .or_default()
            .entry(scope_str)
            .or_default()
            .push(r);
        if !die.cu_local_type {
            group.shared.push(r);
        }

        if let Some(spec_ref) = die.specification_ref
            && let Some(decl) = graph.dies.get(&spec_ref)
        {
            let spec_local = !local_scope(spec_ref, &graph.dies, &graph.parent_of).is_empty();
            if decl.is_decl
                && type_family(decl.tag) == type_family(die.tag)
                && (!(spec_local || die.cu_local_type) || decl.unit_id == die.unit_id)
            {
                specifications.entry(spec_ref).or_default().push(r);
            }
        }
    }

    let mut redirects: HashMap<u64, u64> = HashMap::new();
    let mut comparer = TypeComparer::new();
    let mut choices: HashMap<Vec<u64>, Option<u64>> = HashMap::new();

    for &r in &type_refs {
        let Some(die) = graph.dies.get(&r) else {
            continue;
        };
        let Some(ref qname) = die.qualified_type_name else {
            continue;
        };
        if !die.is_decl || qname.is_empty() {
            continue;
        }
        let key = (type_family(die.tag), qname.clone());
        let scope_str = die.local_type_scope.as_deref().unwrap_or("");
        let candidate_slice: Option<&Vec<u64>> = specifications
            .get(&r)
            .or_else(|| {
                definitions
                    .get(&key)
                    .and_then(|g| g.units.get(&die.unit_id))
                    .and_then(|u| u.get(scope_str))
            })
            .or_else(|| {
                if !die.cu_local_type {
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
            choices.insert(cands.clone(), res);
            res
        };
        if let Some(def_ref) = chosen {
            redirects.insert(r, def_ref);
        }
    }

    if !redirects.is_empty() {
        for die in graph.dies.values_mut() {
            if let Some(tr) = die.type_ref
                && let Some(&target) = redirects.get(&tr)
            {
                die.extra_mut().type_ref = Some(target);
            }
        }
    }
}
