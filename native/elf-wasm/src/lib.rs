//! Raw WebAssembly ABI for `emberprobe-elf-core`.
//!
//! Exports a minimal zero-import linear-memory interface (`ep_alloc`, `ep_dealloc`,
//! `ep_invoke`, `ep_result_ptr`, `ep_result_len`, `ep_result_clear`) usable synchronously
//! from Node.js 18+ without `wasm-bindgen` glue.

use std::alloc::{Layout, alloc, dealloc};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::slice;

use emberprobe_elf_core::demangle::{demangle_symbol, demangle_vtable};
use emberprobe_elf_core::dwarf::type_identity::Omissions;
use emberprobe_elf_core::dwarf::{
    CompositeLayout, CompositeLayoutResolver, Diagnostic, DwarfBudgetOverrides, DwarfBudgets,
    DwarfError, DwarfGraph, LoadedCompanion, ParseOptions, RuntimeLayout, RuntimeLayoutResolver,
    SectionBudget, SymbolRef, bind_variable_symbols, build_composite_layouts,
    build_display_names_filtered, build_variable_types, build_variable_types_dedup,
    debug_section_data, equivalent_types, parse_abbreviations_summary, parse_dwarf_internal,
};
use emberprobe_elf_core::elf::{
    Elf32HeaderInfo, ElfLoadMode, SegmentElfSpec, build_segment_elf_tables,
    inspect_elf_load_tables, parse_elf_sections, parse_elf_symbols, read_elf32_header,
    read_section_entries,
};
use emberprobe_elf_core::hex::parse_hex_ranges;
use serde::{Deserialize, Serialize};

const STATUS_OK_JSON: u32 = 0;
const STATUS_OK_BYTES: u32 = 1;
const STATUS_ERR_JSON: u32 = 2;

const OP_ELF_HEADER: u32 = 1;
const OP_ELF_SECTIONS_RAW: u32 = 2;
const OP_ELF_SYMBOLS: u32 = 3;
const OP_ELF_SECTIONS: u32 = 4;
const OP_HEX_RANGES: u32 = 5;
const OP_ELF_LOAD_TABLES: u32 = 6;
const OP_BUILD_SEGMENT_ELF: u32 = 7;
const OP_DEMANGLE_VTABLE: u32 = 8;
const OP_DEMANGLE_SYMBOL: u32 = 9;
const OP_DEBUG_SECTION_DATA: u32 = 10;
const OP_PARSE_ABBREV: u32 = 11;

const OP_SESSION_OPEN: u32 = 20;
const OP_SESSION_BIND_SUMMARIZE: u32 = 21;
const OP_SESSION_LAYOUT: u32 = 22;
const OP_SESSION_EXPAND_TYPE: u32 = 23;
const OP_SESSION_ALL_LAYOUTS: u32 = 24;
const OP_SESSION_CLOSE: u32 = 25;

const OP_GRAPH_VARIABLE_TYPES: u32 = 30;
const OP_GRAPH_COMPOSITE_LAYOUTS: u32 = 31;
const OP_GRAPH_SESSION_OPEN: u32 = 32;
const OP_GRAPH_TYPE_COMPARE: u32 = 33;

struct DwarfSession {
    graph: DwarfGraph,
    composite: Option<CompositeLayoutResolver>,
    runtime: Option<RuntimeLayoutResolver>,
    symbols: Vec<SymbolRef>,
}

struct RuntimeState {
    result: Vec<u8>,
    next_session_id: u32,
    sessions: HashMap<u32, DwarfSession>,
}

impl RuntimeState {
    fn new() -> Self {
        Self {
            result: Vec::new(),
            next_session_id: 1,
            sessions: HashMap::new(),
        }
    }

    fn alloc_session_id(&mut self) -> u32 {
        let id = self.next_session_id;
        self.next_session_id = self.next_session_id.wrapping_add(1).max(1);
        id
    }
}

thread_local! {
    static STATE: RefCell<RuntimeState> = RefCell::new(RuntimeState::new());
}

#[derive(Serialize)]
struct ErrorPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<String>,
    message: String,
}

impl ErrorPayload {
    fn new(code: Option<&str>, message: impl Into<String>) -> Self {
        Self {
            code: code.map(str::to_string),
            message: message.into(),
        }
    }
}

enum OpResult {
    Json(Vec<u8>),
    Bytes(Vec<u8>),
}

fn ok_json<T: Serialize>(value: &T) -> Result<OpResult, ErrorPayload> {
    serde_json::to_vec(value)
        .map(OpResult::Json)
        .map_err(|e| ErrorPayload::new(Some("WASM_SERIALIZE_ERROR"), e.to_string()))
}

fn parse_req<T: for<'de> Deserialize<'de>>(bytes: &[u8]) -> Result<T, ErrorPayload> {
    serde_json::from_slice(bytes)
        .map_err(|e| ErrorPayload::new(Some("WASM_REQUEST_ERROR"), e.to_string()))
}

#[unsafe(no_mangle)]
pub extern "C" fn ep_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::dangling_mut();
    }
    let Ok(layout) = Layout::from_size_align(len, 8) else {
        return std::ptr::null_mut();
    };
    // SAFETY: `len > 0` and alignment is a valid power of two.
    unsafe { alloc(layout) }
}

#[unsafe(no_mangle)]
pub extern "C" fn ep_dealloc(ptr: *mut u8, len: usize) {
    if len == 0 || ptr.is_null() {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, 8) {
        // SAFETY: pointer was allocated by `ep_alloc` with the same `len` and alignment 8.
        unsafe { dealloc(ptr, layout) };
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn ep_result_ptr() -> *const u8 {
    STATE.with(|cell| {
        let state = cell.borrow();
        if state.result.is_empty() {
            std::ptr::dangling()
        } else {
            state.result.as_ptr()
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn ep_result_len() -> usize {
    STATE.with(|cell| cell.borrow().result.len())
}

#[unsafe(no_mangle)]
pub extern "C" fn ep_result_clear() {
    STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        state.result.clear();
        state.result.shrink_to_fit();
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn ep_invoke(
    op: u32,
    req_ptr: *const u8,
    req_len: usize,
    bin_ptr: *const u8,
    bin_len: usize,
) -> u32 {
    let req = if req_len == 0 {
        &[]
    } else {
        // SAFETY: caller allocated and filled `req_ptr..req_ptr + req_len` in WASM linear memory.
        unsafe { slice::from_raw_parts(req_ptr, req_len) }
    };
    let bin = if bin_len == 0 {
        &[]
    } else {
        // SAFETY: caller allocated and filled `bin_ptr..bin_ptr + bin_len` in WASM linear memory.
        unsafe { slice::from_raw_parts(bin_ptr, bin_len) }
    };

    let outcome = dispatch(op, req, bin);
    STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        match outcome {
            Ok(OpResult::Json(bytes)) => {
                state.result = bytes;
                STATUS_OK_JSON
            }
            Ok(OpResult::Bytes(bytes)) => {
                state.result = bytes;
                STATUS_OK_BYTES
            }
            Err(err) => {
                state.result = serde_json::to_vec(&err)
                    .unwrap_or_else(|_| b"{\"message\":\"Serialization failure\"}".to_vec());
                STATUS_ERR_JSON
            }
        }
    })
}

fn default_true() -> bool {
    true
}

fn push_u32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn push_len_str(pool: &mut Vec<u8>, text: &str) {
    let bytes = text.as_bytes();
    push_u32(pool, bytes.len() as u32);
    pool.extend_from_slice(bytes);
}

fn read_len_str(slice: &[u8], cursor: &mut usize) -> Result<String, ErrorPayload> {
    let len = read_u32_le(slice, cursor)? as usize;
    if cursor.saturating_add(len) > slice.len() {
        return Err(ErrorPayload::new(
            Some("WASM_REQUEST_ERROR"),
            "Truncated binary string entry",
        ));
    }
    let text = String::from_utf8_lossy(&slice[*cursor..*cursor + len]).into_owned();
    *cursor += len;
    Ok(text)
}

/// Unpacks compact binary `SymbolRef` payload:
/// `[u32 count][count * (u32 addr_lo, u32 addr_hi, u32 size, u32 has_elf_name)][length-prefixed utf8 strings]`
fn unpack_symbols_binary(bin: &[u8]) -> Result<Vec<SymbolRef>, ErrorPayload> {
    let mut cursor = 0usize;
    let count = read_u32_le(bin, &mut cursor)? as usize;
    let table_bytes = count
        .checked_mul(16)
        .ok_or_else(|| ErrorPayload::new(Some("WASM_REQUEST_ERROR"), "Symbol count overflow"))?;
    if cursor.saturating_add(table_bytes) > bin.len() {
        return Err(ErrorPayload::new(
            Some("WASM_REQUEST_ERROR"),
            "Truncated binary symbol table",
        ));
    }
    let table_start = cursor;
    cursor += table_bytes;
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let base = table_start + i * 16;
        let addr_lo = u32::from_le_bytes(bin[base..base + 4].try_into().unwrap());
        let addr_hi = u32::from_le_bytes(bin[base + 4..base + 8].try_into().unwrap());
        let size = u32::from_le_bytes(bin[base + 8..base + 12].try_into().unwrap());
        let has_elf = u32::from_le_bytes(bin[base + 12..base + 16].try_into().unwrap()) != 0;
        let name = read_len_str(bin, &mut cursor)?;
        let elf_name = if has_elf {
            Some(read_len_str(bin, &mut cursor)?)
        } else {
            None
        };
        out.push(SymbolRef {
            name,
            address: (u64::from(addr_hi) << 32) | u64::from(addr_lo),
            size: u64::from(size),
            elf_name,
        });
    }
    Ok(out)
}

fn read_u32_le(slice: &[u8], cursor: &mut usize) -> Result<u32, ErrorPayload> {
    if cursor.saturating_add(4) > slice.len() {
        return Err(ErrorPayload::new(
            Some("WASM_REQUEST_ERROR"),
            "Truncated binary payload",
        ));
    }
    let val = u32::from_le_bytes(slice[*cursor..*cursor + 4].try_into().unwrap());
    *cursor += 4;
    Ok(val)
}

fn unpack_elf_and_companions<'a>(
    bin: &'a [u8],
) -> Result<(&'a [u8], Vec<LoadedCompanion<'a>>), ErrorPayload> {
    let mut cursor = 0usize;
    let elf_len = read_u32_le(bin, &mut cursor)? as usize;
    if cursor.saturating_add(elf_len) > bin.len() {
        return Err(ErrorPayload::new(
            Some("WASM_REQUEST_ERROR"),
            "Truncated ELF payload",
        ));
    }
    let elf = &bin[cursor..cursor + elf_len];
    cursor += elf_len;

    if cursor == bin.len() {
        return Ok((elf, Vec::new()));
    }
    let count = read_u32_le(bin, &mut cursor)? as usize;
    let mut companions = Vec::with_capacity(count.min(64));
    for _ in 0..count {
        let parent_unit_id = read_u32_le(bin, &mut cursor)? as usize;
        let path_len = read_u32_le(bin, &mut cursor)? as usize;
        if cursor.saturating_add(path_len) > bin.len() {
            return Err(ErrorPayload::new(
                Some("WASM_REQUEST_ERROR"),
                "Truncated companion path",
            ));
        }
        let path = String::from_utf8_lossy(&bin[cursor..cursor + path_len]).into_owned();
        cursor += path_len;
        let data_len = read_u32_le(bin, &mut cursor)? as usize;
        if cursor.saturating_add(data_len) > bin.len() {
            return Err(ErrorPayload::new(
                Some("WASM_REQUEST_ERROR"),
                "Truncated companion bytes",
            ));
        }
        let bytes = &bin[cursor..cursor + data_len];
        cursor += data_len;
        companions.push(LoadedCompanion {
            parent_unit_id,
            path,
            bytes,
        });
    }
    Ok((elf, companions))
}

fn dispatch(op: u32, req: &[u8], bin: &[u8]) -> Result<OpResult, ErrorPayload> {
    match op {
        OP_ELF_HEADER => {
            let hdr = read_elf32_header(bin).map_err(|e| ErrorPayload::new(e.code, e.message))?;
            ok_json(&hdr)
        }
        OP_ELF_SECTIONS_RAW => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Req {
                shoff: u32,
                shentsize: u32,
                shnum: u32,
                #[serde(default)]
                table_only: bool,
            }
            if req.is_empty() {
                let hdr =
                    read_elf32_header(bin).map_err(|e| ErrorPayload::new(e.code, e.message))?;
                let entries = read_section_entries(bin, &hdr)
                    .map_err(|e| ErrorPayload::new(e.code, e.message))?;
                return ok_json(&entries);
            }
            let r: Req = parse_req(req)?;
            if r.shoff == 0 || r.shnum == 0 {
                return Err(ErrorPayload::new(
                    None,
                    "缺少节头表，可能已被 strip（请用 Debug 构建）",
                ));
            }
            let Ok(shentsize) = u16::try_from(r.shentsize) else {
                return Err(ErrorPayload::new(None, "ELF 节头表越界或条目大小无效"));
            };
            let Ok(shnum) = u16::try_from(r.shnum) else {
                return Err(ErrorPayload::new(None, "ELF 节头表越界或条目大小无效"));
            };
            let effective_shoff = if r.table_only { 1 } else { r.shoff };
            if r.table_only {
                let table_bytes = (shnum as u64).saturating_mul(shentsize as u64);
                if shentsize < 40 || table_bytes > bin.len() as u64 {
                    return Err(ErrorPayload::new(None, "ELF 节头表越界或条目大小无效"));
                }
                let mut padded = Vec::with_capacity(1 + bin.len());
                padded.push(0);
                padded.extend_from_slice(bin);
                let hdr = Elf32HeaderInfo {
                    machine: 0,
                    entry: 0,
                    flags: 0,
                    phoff: 0,
                    shoff: effective_shoff,
                    phentsize: 32,
                    shentsize,
                    phnum: 0,
                    shnum,
                    shstrndx: 0,
                };
                let entries = read_section_entries(&padded, &hdr)
                    .map_err(|e| ErrorPayload::new(e.code, e.message))?;
                return ok_json(&entries);
            }
            let hdr = Elf32HeaderInfo {
                machine: 0,
                entry: 0,
                flags: 0,
                phoff: 0,
                shoff: r.shoff,
                phentsize: 32,
                shentsize,
                phnum: 0,
                shnum,
                shstrndx: 0,
            };
            let entries = read_section_entries(bin, &hdr)
                .map_err(|e| ErrorPayload::new(e.code, e.message))?;
            ok_json(&entries)
        }
        OP_ELF_SYMBOLS => {
            let parsed =
                parse_elf_symbols(bin).map_err(|e| ErrorPayload::new(e.code, e.message))?;
            // Compact binary wire:
            // [u32 sym_count][u32 func_count][u32 obj_count][u32 warn_count]
            // [sym_count * (u32 addr, u32 size, u32 obj_idx)]
            // [func_count * (u32 addr, u32 size)]
            // [length-prefixed UTF-8 strings: sym_names | func_names | obj_files | warnings]
            let mut obj_table: Vec<&str> = Vec::new();
            let mut obj_map: HashMap<&str, u32> = HashMap::new();
            let mut sym_objs: Vec<u32> = Vec::with_capacity(parsed.symbols.len());
            for sym in &parsed.symbols {
                if let Some(ref obj) = sym.object_file {
                    let idx = *obj_map.entry(obj.as_str()).or_insert_with(|| {
                        let id = obj_table.len() as u32;
                        obj_table.push(obj.as_str());
                        id
                    });
                    sym_objs.push(idx);
                } else {
                    sym_objs.push(u32::MAX);
                }
            }
            let mut out = Vec::with_capacity(
                16 + parsed.symbols.len() * 32 + parsed.functions.len() * 24 + 256,
            );
            push_u32(&mut out, parsed.symbols.len() as u32);
            push_u32(&mut out, parsed.functions.len() as u32);
            push_u32(&mut out, obj_table.len() as u32);
            push_u32(&mut out, parsed.warnings.len() as u32);
            for (sym, obj_idx) in parsed.symbols.iter().zip(sym_objs) {
                push_u32(&mut out, sym.address);
                push_u32(&mut out, sym.size);
                push_u32(&mut out, obj_idx);
            }
            for func in &parsed.functions {
                push_u32(&mut out, func.address);
                push_u32(&mut out, func.size);
            }
            for sym in &parsed.symbols {
                push_len_str(&mut out, &sym.name);
            }
            for func in &parsed.functions {
                push_len_str(&mut out, &func.name);
            }
            for obj in &obj_table {
                push_len_str(&mut out, obj);
            }
            for warn in &parsed.warnings {
                push_len_str(&mut out, warn);
            }
            Ok(OpResult::Bytes(out))
        }
        OP_ELF_SECTIONS => {
            let parsed =
                parse_elf_sections(bin).map_err(|e| ErrorPayload::new(e.code, e.message))?;
            ok_json(&parsed)
        }
        OP_HEX_RANGES => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Req {
                offset: i64,
                collect: bool,
            }
            let r: Req = parse_req(req)?;
            let ranges = parse_hex_ranges(bin, r.offset, r.collect)
                .map_err(|e| ErrorPayload::new(None, e.js_message()))?;
            ok_json(&ranges)
        }
        OP_ELF_LOAD_TABLES => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Req {
                header_len: usize,
                phdr_len: usize,
                shdr_len: usize,
                has_shdr: bool,
                file_size: u64,
                offset: i64,
                mode: ElfLoadMode,
            }
            let r: Req = parse_req(req)?;
            let total = r
                .header_len
                .saturating_add(r.phdr_len)
                .saturating_add(r.shdr_len);
            if total > bin.len() {
                return Err(ErrorPayload::new(
                    Some("WASM_REQUEST_ERROR"),
                    "Truncated ELF table buffer",
                ));
            }
            let hdr = &bin[..r.header_len];
            let ph = &bin[r.header_len..r.header_len + r.phdr_len];
            let sh = if r.has_shdr {
                Some(&bin[r.header_len + r.phdr_len..total])
            } else {
                None
            };
            let plan = inspect_elf_load_tables(hdr, ph, sh, r.file_size, r.offset, r.mode)
                .map_err(|e| ErrorPayload::new(e.code, e.message))?;
            ok_json(&plan)
        }
        OP_BUILD_SEGMENT_ELF => {
            let spec: SegmentElfSpec = parse_req(req)?;
            let tables = build_segment_elf_tables(&spec)
                .map_err(|e| ErrorPayload::new(e.code, e.message))?;
            // Pack as [u32 prefix_len][prefix][u32 suffix_len][suffix][u32 pad_len][paddings]
            let mut out = Vec::with_capacity(
                12 + tables.prefix.len() + tables.suffix.len() + tables.paddings.len(),
            );
            out.extend_from_slice(&(tables.prefix.len() as u32).to_le_bytes());
            out.extend_from_slice(&tables.prefix);
            out.extend_from_slice(&(tables.suffix.len() as u32).to_le_bytes());
            out.extend_from_slice(&tables.suffix);
            out.extend_from_slice(&(tables.paddings.len() as u32).to_le_bytes());
            out.extend_from_slice(&tables.paddings);
            Ok(OpResult::Bytes(out))
        }
        OP_DEMANGLE_VTABLE => {
            #[derive(Deserialize)]
            struct Req {
                name: String,
            }
            let r: Req = parse_req(req)?;
            let res = demangle_vtable(&r.name);
            ok_json(&res)
        }
        OP_DEMANGLE_SYMBOL => {
            #[derive(Deserialize)]
            struct Req {
                name: String,
            }
            let r: Req = parse_req(req)?;
            let res = demangle_symbol(&r.name);
            ok_json(&res)
        }
        OP_DEBUG_SECTION_DATA => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Req {
                offset: usize,
                size: usize,
                flags: u32,
                name: String,
                max_bytes: Option<usize>,
            }
            let r: Req = parse_req(req)?;
            let mut budget = SectionBudget {
                decoded: 0,
                max: r.max_bytes.unwrap_or(SectionBudget::default().max),
            };
            let data = debug_section_data(bin, r.offset, r.size, r.flags, &r.name, &mut budget)
                .map_err(|e| ErrorPayload::new(Some(&e.code), e.message))?;
            Ok(OpResult::Bytes(data))
        }
        OP_PARSE_ABBREV => {
            #[derive(Deserialize)]
            struct Req {
                offset: usize,
            }
            let r: Req = parse_req(req)?;
            let out = parse_abbreviations_summary(bin, r.offset)
                .map_err(|e| ErrorPayload::new(Some(&e.code), e.message))?;
            ok_json(&out)
        }
        OP_SESSION_OPEN => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Req {
                #[serde(default)]
                has_file_path: bool,
                #[serde(default)]
                budgets: Option<DwarfBudgetOverrides>,
                #[serde(default)]
                companion_diagnostics: Vec<Diagnostic>,
                #[serde(default)]
                companion_budget_error: Option<String>,
                #[serde(default)]
                companions_resolved: bool,
                #[serde(default)]
                include_graph: bool,
                #[serde(default = "default_true")]
                include_variables: bool,
                #[serde(default)]
                compact_variables: bool,
                #[serde(default)]
                raw_elf: bool,
            }
            let r: Req = parse_req(req)?;
            let (elf, companions) = if r.raw_elf {
                (bin, Vec::new())
            } else {
                unpack_elf_and_companions(bin)?
            };
            let options = ParseOptions {
                has_file_path: r.has_file_path,
                budgets: DwarfBudgets::with_overrides(r.budgets.as_ref()),
                companions,
                companion_diagnostics: r.companion_diagnostics,
                companion_budget_error: r.companion_budget_error,
                companions_resolved: r.companions_resolved,
            };
            let graph = parse_dwarf_internal(elf, &options)
                .map_err(|e| ErrorPayload::new(Some(&e.code), e.message))?;

            if !graph.companion_requests.is_empty() && !options.companions_resolved {
                #[derive(Serialize)]
                #[serde(rename_all = "camelCase")]
                struct DiscoveryResp<'a> {
                    needs_companions: bool,
                    companion_requests: &'a [emberprobe_elf_core::dwarf::CompanionRequest],
                    diagnostics: &'a [Diagnostic],
                }
                return ok_json(&DiscoveryResp {
                    needs_companions: true,
                    companion_requests: &graph.companion_requests,
                    diagnostics: &graph.diagnostics,
                });
            }

            STATE.with(|cell| {
                let mut state = cell.borrow_mut();
                let session_id = state.alloc_session_id();
                state.sessions.insert(
                    session_id,
                    DwarfSession {
                        graph,
                        composite: None,
                        runtime: None,
                        symbols: Vec::new(),
                    },
                );
                let g = &state.sessions[&session_id].graph;
                if r.include_graph {
                    #[derive(Serialize)]
                    #[serde(rename_all = "camelCase")]
                    struct FullResp<'a> {
                        session_id: u32,
                        graph: &'a DwarfGraph,
                    }
                    ok_json(&FullResp {
                        session_id,
                        graph: g,
                    })
                } else if r.compact_variables && r.include_variables {
                    #[derive(Serialize)]
                    #[serde(rename_all = "camelCase")]
                    struct CompactVar<'a> {
                        address: u64,
                        source_file: &'a str,
                    }
                    #[derive(Serialize)]
                    #[serde(rename_all = "camelCase")]
                    struct CompactLiteResp<'a> {
                        session_id: u32,
                        variables: Vec<CompactVar<'a>>,
                        subprograms: &'a [emberprobe_elf_core::dwarf::SubprogramRecord],
                        diagnostics: &'a [Diagnostic],
                        partial: Option<&'a emberprobe_elf_core::dwarf::PartialSummary>,
                    }
                    let vars: Vec<CompactVar<'_>> = g
                        .variables
                        .iter()
                        .filter_map(|v| {
                            let address = v.address?;
                            if v.source_file.is_empty() {
                                None
                            } else {
                                Some(CompactVar {
                                    address,
                                    source_file: &v.source_file,
                                })
                            }
                        })
                        .collect();
                    ok_json(&CompactLiteResp {
                        session_id,
                        variables: vars,
                        subprograms: &[],
                        diagnostics: &g.diagnostics,
                        partial: g.partial.as_ref(),
                    })
                } else {
                    #[derive(Serialize)]
                    #[serde(rename_all = "camelCase")]
                    struct LiteResp<'a> {
                        session_id: u32,
                        variables: &'a [emberprobe_elf_core::dwarf::VariableRecord],
                        subprograms: &'a [emberprobe_elf_core::dwarf::SubprogramRecord],
                        diagnostics: &'a [Diagnostic],
                        partial: Option<&'a emberprobe_elf_core::dwarf::PartialSummary>,
                    }
                    let vars: &[emberprobe_elf_core::dwarf::VariableRecord] = if r.include_variables
                    {
                        &g.variables
                    } else {
                        &[]
                    };
                    // `LiteResp` never serializes all subprograms (display names are emitted
                    // selectively in `OP_SESSION_BIND_SUMMARIZE`).
                    ok_json(&LiteResp {
                        session_id,
                        variables: vars,
                        subprograms: &[],
                        diagnostics: &g.diagnostics,
                        partial: g.partial.as_ref(),
                    })
                }
            })
        }
        OP_SESSION_BIND_SUMMARIZE => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Req {
                session_id: u32,
                #[serde(default)]
                symbols: Vec<SymbolRef>,
                #[serde(default)]
                init_resolvers: bool,
                #[serde(default)]
                function_names: Option<Vec<String>>,
            }
            let r: Req = parse_req(req)?;
            let bin_syms = if !bin.is_empty() {
                Some(unpack_symbols_binary(bin)?)
            } else {
                None
            };
            STATE.with(|cell| {
                let mut state = cell.borrow_mut();
                let Some(sess) = state.sessions.get_mut(&r.session_id) else {
                    return Err(ErrorPayload::new(
                        Some("INVALID_SESSION"),
                        "Unknown DWARF session",
                    ));
                };
                let syms = bin_syms.unwrap_or(r.symbols);
                if !syms.is_empty() {
                    bind_variable_symbols(&mut sess.graph, &syms);
                    sess.symbols = syms;
                    sess.composite = None;
                    sess.runtime = None;
                }
                let (unique_types, type_bindings, type_index) =
                    build_variable_types_dedup(&sess.graph)
                        .map_err(|e| ErrorPayload::new(Some(&e.code), e.message))?;
                let allowed_funcs: Option<HashSet<String>> =
                    r.function_names.map(|list| list.into_iter().collect());
                let display_names =
                    build_display_names_filtered(&sess.graph, allowed_funcs.as_ref());
                // Reuse the already-computed VariableTypeIndex for CompositeLayoutResolver at zero cost.
                sess.composite = Some(CompositeLayoutResolver::from_index(type_index));
                if r.init_resolvers && sess.runtime.is_none() {
                    sess.runtime = Some(RuntimeLayoutResolver::new_shared(&sess.symbols));
                }

                // Single-buffer binary wire (avoids allocating `types_json` + `pool` + `out` simultaneously):
                // [u32 types_json_len][u32 types_count][u32 display_count]
                // [types_json bytes]
                // [types_count * u32 type_idx]
                // [length-prefixed UTF-8 strings: type_keys | display_keys | display_vals ("" means == key)]
                let mut out = Vec::with_capacity(
                    12 + type_bindings.len() * 24 + display_names.len() * 24 + 256,
                );
                out.extend_from_slice(&[0u8; 12]);
                serde_json::to_writer(&mut out, &unique_types)
                    .map_err(|e| ErrorPayload::new(Some("WASM_SERIALIZE_ERROR"), e.to_string()))?;
                let types_json_len = (out.len() - 12) as u32;
                out[0..4].copy_from_slice(&types_json_len.to_le_bytes());
                out[4..8].copy_from_slice(&(type_bindings.len() as u32).to_le_bytes());
                out[8..12].copy_from_slice(&(display_names.len() as u32).to_le_bytes());
                for (_, idx) in &type_bindings {
                    push_u32(&mut out, *idx as u32);
                }
                for (k, _) in &type_bindings {
                    push_len_str(&mut out, k);
                }
                for (k, _) in &display_names {
                    push_len_str(&mut out, k);
                }
                for (k, v) in &display_names {
                    let encoded = if v == k { "" } else { v.as_str() };
                    push_len_str(&mut out, encoded);
                }
                Ok(OpResult::Bytes(out))
            })
        }
        OP_SESSION_LAYOUT => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Req {
                session_id: u32,
                name: String,
                #[serde(default)]
                include_composite: bool,
                #[serde(default)]
                include_runtime: bool,
            }
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Resp {
                layout: Option<CompositeLayout>,
                runtime_layout: Option<RuntimeLayout>,
                diagnostics: Vec<Diagnostic>,
                runtime_errors: Vec<DwarfError>,
            }
            let r: Req = parse_req(req)?;
            let override_syms = if !bin.is_empty() {
                Some(unpack_symbols_binary(bin)?)
            } else {
                None
            };
            STATE.with(|cell| {
                let mut state = cell.borrow_mut();
                let Some(sess) = state.sessions.get_mut(&r.session_id) else {
                    return Err(ErrorPayload::new(
                        Some("INVALID_SESSION"),
                        "Unknown DWARF session",
                    ));
                };
                let layout = if r.include_composite {
                    if sess.composite.is_none() {
                        sess.composite = Some(
                            CompositeLayoutResolver::new(&sess.graph)
                                .map_err(|e| ErrorPayload::new(Some(&e.code), e.message))?,
                        );
                    }
                    sess.composite
                        .as_mut()
                        .unwrap()
                        .resolve(&sess.graph, &r.name)
                        .map_err(|e| ErrorPayload::new(Some(&e.code), e.message))?
                } else {
                    None
                };

                let mut diagnostics = Vec::new();
                let mut runtime_errors = Vec::new();
                let runtime_layout = if r.include_runtime {
                    if sess.composite.is_none() {
                        sess.composite = Some(
                            CompositeLayoutResolver::new(&sess.graph)
                                .map_err(|e| ErrorPayload::new(Some(&e.code), e.message))?,
                        );
                    }
                    let mut on_err = |sym_name: &str, err: DwarfError| {
                        diagnostics.push(
                            Diagnostic::simple(
                                err.code.clone(),
                                "runtime-layouts",
                                err.message.clone(),
                            )
                            .with_symbol(sym_name),
                        );
                        runtime_errors.push(err);
                    };
                    let resolved = if let Some(ref syms) = override_syms {
                        let mut resolver = RuntimeLayoutResolver::new_shared(syms);
                        resolver.resolve_with_index(
                            &sess.graph,
                            sess.composite.as_ref().unwrap().index(),
                            &r.name,
                            Some(&mut on_err),
                        )
                    } else {
                        if sess.runtime.is_none() {
                            sess.runtime = Some(RuntimeLayoutResolver::new_shared(&sess.symbols));
                        }
                        sess.runtime.as_mut().unwrap().resolve_with_index(
                            &sess.graph,
                            sess.composite.as_ref().unwrap().index(),
                            &r.name,
                            Some(&mut on_err),
                        )
                    };
                    match resolved {
                        Ok(rl) => rl,
                        Err(err) => {
                            on_err(&r.name, err);
                            None
                        }
                    }
                } else {
                    None
                };

                ok_json(&Resp {
                    layout,
                    runtime_layout,
                    diagnostics,
                    runtime_errors,
                })
            })
        }
        OP_SESSION_EXPAND_TYPE => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Req {
                session_id: u32,
                type_ref: u64,
            }
            let r: Req = parse_req(req)?;
            STATE.with(|cell| {
                let mut state = cell.borrow_mut();
                let Some(sess) = state.sessions.get_mut(&r.session_id) else {
                    return Err(ErrorPayload::new(
                        Some("INVALID_SESSION"),
                        "Unknown DWARF session",
                    ));
                };
                if sess.composite.is_none() {
                    sess.composite = Some(
                        CompositeLayoutResolver::new(&sess.graph)
                            .map_err(|e| ErrorPayload::new(Some(&e.code), e.message))?,
                    );
                }
                let layout = sess
                    .composite
                    .as_mut()
                    .unwrap()
                    .expand_type(&sess.graph, r.type_ref)
                    .map_err(|e| ErrorPayload::new(Some(&e.code), e.message))?;
                ok_json(&layout)
            })
        }
        OP_SESSION_ALL_LAYOUTS => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Req {
                session_id: u32,
                #[serde(default)]
                include_runtime: bool,
                #[serde(default)]
                symbols: Option<Vec<SymbolRef>>,
            }
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct MetaResp<'a> {
                layouts: &'a [CompositeLayout],
                diagnostics: &'a [Diagnostic],
            }
            let r: Req = parse_req(req)?;
            let bin_syms = if !bin.is_empty() {
                Some(unpack_symbols_binary(bin)?)
            } else {
                None
            };
            STATE.with(|cell| {
                let mut state = cell.borrow_mut();
                let Some(sess) = state.sessions.get_mut(&r.session_id) else {
                    return Err(ErrorPayload::new(
                        Some("INVALID_SESSION"),
                        "Unknown DWARF session",
                    ));
                };
                if let Some(syms) = bin_syms.or(r.symbols) {
                    sess.symbols = syms;
                    sess.runtime = None;
                }
                if sess.composite.is_none() {
                    sess.composite = Some(
                        CompositeLayoutResolver::new(&sess.graph)
                            .map_err(|e| ErrorPayload::new(Some(&e.code), e.message))?,
                    );
                }
                let mut diagnostics = Vec::new();
                let mut on_layout_err = |sym_name: &str, err: DwarfError| {
                    diagnostics.push(
                        Diagnostic::simple(err.code, "layouts", err.message).with_symbol(sym_name),
                    );
                };
                let (mut unique_layouts, mut bindings) = sess
                    .composite
                    .as_mut()
                    .unwrap()
                    .build_all_dedup(&sess.graph, Some(&mut on_layout_err))
                    .map_err(|e| ErrorPayload::new(Some(&e.code), e.message))?;

                if r.include_runtime {
                    let binding_idx: HashMap<&str, usize> = bindings
                        .iter()
                        .enumerate()
                        .map(|(i, (k, _))| (k.as_str(), i))
                        .collect();
                    let mut runtime = RuntimeLayoutResolver::new_shared(&sess.symbols);
                    let shared_index = sess.composite.as_ref().unwrap().index();
                    // Within this session the graph and vtable symbols are fixed. The exact
                    // root DIE preserves qualifiers. Keep distinct static layouts separate
                    // and re-run diagnostic-producing resolutions for each affected symbol.
                    let mut resolved: HashMap<(u64, Option<usize>), Option<usize>> = HashMap::new();
                    let mut extra_bindings = Vec::new();
                    let max_diag = emberprobe_elf_core::dwarf::MAX_DIAGNOSTICS;
                    let base_diag_len = sess.graph.diagnostics.len();
                    for key in &shared_index.order {
                        if shared_index.ambiguous_names.contains(key) {
                            continue;
                        }
                        let Some(root) = shared_index.by_name[key].type_ref else {
                            continue;
                        };
                        let base = binding_idx.get(key.as_str()).map(|&pos| bindings[pos].1);
                        let cache_key = (root, base);
                        if let Some(cached) = resolved.get(&cache_key) {
                            if base.is_none()
                                && let Some(idx) = cached
                            {
                                extra_bindings.push((key.clone(), *idx));
                            }
                            continue;
                        }
                        let mut had_error = false;
                        let mut on_rt_err = |sym_name: &str, err: DwarfError| {
                            had_error = true;
                            if base_diag_len + diagnostics.len() < max_diag {
                                diagnostics.push(
                                    Diagnostic::simple(err.code, "runtime-layouts", err.message)
                                        .with_symbol(sym_name),
                                );
                            }
                        };
                        let rl = match runtime.resolve_with_index(
                            &sess.graph,
                            shared_index,
                            key,
                            Some(&mut on_rt_err),
                        ) {
                            Ok(v) => v,
                            Err(err) => {
                                on_rt_err(key, err);
                                None
                            }
                        };
                        let idx = rl.map(|rl| {
                            // build_all_dedup shares a static slot only for identical roots.
                            let idx = base.unwrap_or_else(|| {
                                let idx = unique_layouts.len();
                                unique_layouts.push(CompositeLayout {
                                    kind: "class".to_string(),
                                    type_name: String::new(),
                                    watch_type: None,
                                    byte_size: 4,
                                    is_const: None,
                                    std_summary: None,
                                    members: Some(Vec::new()),
                                    element_type: None,
                                    dimensions: None,
                                    total_elements: None,
                                    truncated: None,
                                    runtime_layout: None,
                                });
                                extra_bindings.push((key.clone(), idx));
                                idx
                            });
                            let layout = &mut unique_layouts[idx];
                            if rl.truncated == Some(true) {
                                layout.truncated = Some(true);
                            }
                            layout.runtime_layout = Some(rl);
                            idx
                        });
                        if !had_error {
                            resolved.insert(cache_key, idx);
                        }
                    }
                    bindings.extend(extra_bindings);
                }

                // Single-buffer binary wire (avoids double-buffering meta_json + pool + out):
                // [u32 meta_json_len][u32 binding_count]
                // [meta_json bytes]
                // [binding_count * u32 layout_idx]
                // [length-prefixed UTF-8 variable names]
                let mut out = Vec::with_capacity(8 + bindings.len() * 20 + 256);
                out.extend_from_slice(&[0u8; 8]);
                serde_json::to_writer(
                    &mut out,
                    &MetaResp {
                        layouts: &unique_layouts,
                        diagnostics: &diagnostics,
                    },
                )
                .map_err(|e| ErrorPayload::new(Some("WASM_SERIALIZE_ERROR"), e.to_string()))?;
                let meta_json_len = (out.len() - 8) as u32;
                out[0..4].copy_from_slice(&meta_json_len.to_le_bytes());
                out[4..8].copy_from_slice(&(bindings.len() as u32).to_le_bytes());
                for (_, idx) in &bindings {
                    push_u32(&mut out, *idx as u32);
                }
                for (k, _) in &bindings {
                    push_len_str(&mut out, k);
                }
                Ok(OpResult::Bytes(out))
            })
        }
        OP_SESSION_CLOSE => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Req {
                session_id: u32,
            }
            let r: Req = parse_req(req)?;
            STATE.with(|cell| {
                cell.borrow_mut().sessions.remove(&r.session_id);
            });
            ok_json(&true)
        }
        OP_GRAPH_VARIABLE_TYPES => {
            let graph: DwarfGraph = parse_req(req)?;
            let types = build_variable_types(&graph)
                .map_err(|e| ErrorPayload::new(Some(&e.code), e.message))?;
            ok_json(&types)
        }
        OP_GRAPH_COMPOSITE_LAYOUTS => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Req {
                graph: DwarfGraph,
                #[serde(default)]
                collect_errors: bool,
            }
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Resp {
                layouts: Vec<(String, CompositeLayout)>,
                errors: Vec<(String, DwarfError)>,
            }
            let r: Req = parse_req(req)?;
            let mut errors = Vec::new();
            let layouts = if r.collect_errors {
                let mut cb = |name: &str, err: DwarfError| {
                    errors.push((name.to_string(), err));
                };
                build_composite_layouts(&r.graph, Some(&mut cb))
            } else {
                build_composite_layouts(&r.graph, None)
            }
            .map_err(|e| ErrorPayload::new(Some(&e.code), e.message))?;
            ok_json(&Resp { layouts, errors })
        }
        OP_GRAPH_SESSION_OPEN => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Req {
                graph: DwarfGraph,
                #[serde(default)]
                symbols: Vec<SymbolRef>,
            }
            let r: Req = parse_req(req)?;
            let session_id = STATE.with(|cell| {
                let mut state = cell.borrow_mut();
                let id = state.alloc_session_id();
                state.sessions.insert(
                    id,
                    DwarfSession {
                        graph: r.graph,
                        composite: None,
                        runtime: None,
                        symbols: r.symbols,
                    },
                );
                id
            });
            ok_json(&session_id)
        }
        OP_GRAPH_TYPE_COMPARE => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Req {
                session_id: u32,
                left: Option<u64>,
                right: Option<u64>,
            }
            #[derive(Serialize)]
            #[serde(rename_all = "camelCase")]
            struct Resp {
                same: bool,
                left_omissions: usize,
                right_omissions: usize,
                nodes: usize,
            }
            let r: Req = parse_req(req)?;
            STATE.with(|cell| {
                let state = cell.borrow();
                let Some(sess) = state.sessions.get(&r.session_id) else {
                    return Err(ErrorPayload::new(
                        Some("INVALID_SESSION"),
                        "Unknown DWARF session",
                    ));
                };
                let mut nodes = 0usize;
                let mut om = Omissions::default();
                let same = equivalent_types(r.left, r.right, &sess.graph, &mut nodes, &mut om);
                ok_json(&Resp {
                    same,
                    left_omissions: om.left,
                    right_omissions: om.right,
                    nodes,
                })
            })
        }
        _ => Err(ErrorPayload::new(
            Some("UNKNOWN_OP"),
            format!("Unknown WASM operation {op}"),
        )),
    }
}
