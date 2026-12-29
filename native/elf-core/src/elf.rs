//! ELF32 (little-endian) parsing backed by the `object` crate.
//!
//! Shared between:
//! - `native/probe-rs` (`memory.rs`, `flash_images.rs`)
//! - `native/elf-wasm` (`elfFormat.js`, `elfSymbols.js`, `flashImageBounds.js`)

use std::collections::{HashMap, HashSet};
use std::fmt;

use object::LittleEndian as LE;
use object::elf::{
    self, ELFCLASS32, ELFDATA2LSB, ELFMAG, EM_ARM, EM_RISCV, EM_XTENSA, FileHeader32,
    ProgramHeader32, SHF_ALLOC, SHF_WRITE, SHN_ABS, SHN_UNDEF, SHT_DYNSYM, SHT_NOBITS,
    SHT_PROGBITS, SHT_STRTAB, SHT_SYMTAB, STB_LOCAL, STT_FILE, STT_FUNC, STT_NOTYPE, STT_OBJECT,
    SectionHeader32, Sym32,
};
use object::pod::Pod;

/// Reads an `object::Pod` header/entry from `bytes[off..]` without requiring host pointer alignment
/// (ELF fixtures with `tableAlignment: 1` or packed section/symbol tables can be unaligned).
pub(crate) fn read_pod<T: Pod>(bytes: &[u8], off: usize) -> Option<T> {
    let end = off.checked_add(std::mem::size_of::<T>())?;
    if end > bytes.len() {
        return None;
    }
    // SAFETY: `T: Pod` permits any bit pattern and `off..end` is verified in bounds.
    Some(unsafe { std::ptr::read_unaligned(bytes.as_ptr().add(off).cast::<T>()) })
}
#[cfg(feature = "serde")]
use serde::{Deserialize, Serialize};

/// Exclusive 32-bit address upper bound (4 GiB).
pub const ELF32_ADDRESS_LIMIT: u64 = 0x1_0000_0000;

/// Alias retained for existing callers referencing the 32-bit upper bound.
pub const ARM32_ADDRESS_LIMIT: u64 = ELF32_ADDRESS_LIMIT;

/// Returns `true` for EmberProbe's supported 32-bit little-endian MCU architectures
/// (ARM Cortex-M, 32-bit RISC-V, and Xtensa).
pub const fn is_supported_elf32_machine(machine: u16) -> bool {
    matches!(machine, EM_ARM | EM_XTENSA | EM_RISCV)
}

/// Maximum ELF file / payload budget (64 MiB).
pub const MAX_ELF_BYTES: usize = 64 * 1024 * 1024;

/// Maximum ELF headers allowed by `flashImageBounds`.
pub const MAX_LOAD_HEADERS: usize = 4096;

/// Maximum symbol entries scanned in `.symtab` / `.dynsym`.
pub const MAX_SYMBOLS: usize = 200_000;

/// Maximum byte length of a single symbol name in `.strtab`.
pub const MAX_SYMBOL_NAME_BYTES: usize = 16_384;

/// Maximum total bytes scanned across uncached `.strtab` reads.
pub const MAX_STRING_SCAN_BYTES: usize = 16 * 1024 * 1024;

/// Maximum heap-stack gap allowed from `_end`..`_estack` (16 MiB).
pub const MAX_HEAP_STACK_BYTES: u64 = 0x0100_0000;

/// Error returned by ELF parsing operations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ElfError {
    pub code: Option<&'static str>,
    pub message: String,
}

impl ElfError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            code: None,
            message: message.into(),
        }
    }

    pub fn with_code(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code: Some(code),
            message: message.into(),
        }
    }
}

impl fmt::Display for ElfError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ElfError {}

/// Parsed ELF32 header fields matching `src/elfFormat.js`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct Elf32HeaderInfo {
    pub machine: u16,
    pub entry: u32,
    pub flags: u32,
    pub phoff: u32,
    pub shoff: u32,
    pub phentsize: u16,
    pub shentsize: u16,
    pub phnum: u16,
    pub shnum: u16,
    pub shstrndx: u16,
}

/// Parsed ELF32 section header entry matching `src/elfFormat.js`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct SectionEntry {
    pub name_offset: u32,
    #[cfg_attr(feature = "serde", serde(rename = "type"))]
    pub sh_type: u32,
    pub flags: u32,
    pub addr: u32,
    pub offset: u32,
    pub size: u32,
    pub link: u32,
    pub entsize: u32,
}

/// Named section record matching `parseElfSections().sections`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct NamedSection {
    pub name: String,
    #[cfg_attr(feature = "serde", serde(rename = "type"))]
    pub sh_type: u32,
    pub addr: u32,
    pub offset: u32,
    pub size: u32,
    pub flags: u32,
}

/// Program header record matching `parseElfSections().programHeaders`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct ProgramHeaderInfo {
    #[cfg_attr(feature = "serde", serde(rename = "type"))]
    pub p_type: u32,
    pub offset: u32,
    pub vaddr: u32,
    pub paddr: u32,
    pub filesz: u32,
    pub memsz: u32,
    pub flags: u32,
}

/// Only an explicit heap pair can extend the host write plan beyond allocated sections.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct RuntimeRegion {
    pub name: String,
    pub writable: bool,
    pub start: u64,
    pub end: u64,
}

/// Output of `parse_elf_sections`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct ParsedElfSections {
    pub sections: Vec<NamedSection>,
    pub program_headers: Vec<ProgramHeaderInfo>,
    #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
    pub runtime_regions: Option<Vec<RuntimeRegion>>,
}

/// Raw variable symbol extracted from ELF `.symtab`/`.dynsym` prior to same-name qualification.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct RawElfSymbol {
    pub name: String,
    pub address: u32,
    pub size: u32,
    #[cfg_attr(feature = "serde", serde(skip_serializing_if = "Option::is_none"))]
    pub object_file: Option<String>,
}

/// Function symbol extracted from ELF `.symtab`/`.dynsym`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct ElfFunctionSymbol {
    pub name: String,
    pub address: u32,
    pub size: u32,
}

/// Output of `parse_elf_symbols` (raw symbols before JS `qualifySameNameSymbols`).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct ParsedElfSymbols {
    pub symbols: Vec<RawElfSymbol>,
    pub functions: Vec<ElfFunctionSymbol>,
    pub warnings: Vec<String>,
}

/// Validates and parses an ELF32 little-endian header using `object::elf::FileHeader32`.
pub fn read_elf32_header(bytes: &[u8]) -> Result<Elf32HeaderInfo, ElfError> {
    if bytes.len() < 52 {
        return Err(ElfError::new("文件过小，不是有效的 ELF"));
    }
    if bytes[..4] != ELFMAG {
        return Err(ElfError::new("不是有效的 ELF 文件（魔数不匹配）"));
    }
    if bytes[4] != ELFCLASS32 {
        return Err(ElfError::new("仅支持 32 位 ELF"));
    }
    if bytes[5] != ELFDATA2LSB {
        return Err(ElfError::new("仅支持小端 ELF"));
    }
    let hdr = read_pod::<FileHeader32<LE>>(bytes, 0)
        .ok_or_else(|| ElfError::new("文件过小，不是有效的 ELF"))?;
    let phentsize = hdr.e_phentsize.get(LE);
    let shentsize = hdr.e_shentsize.get(LE);
    Ok(Elf32HeaderInfo {
        machine: hdr.e_machine.get(LE),
        entry: hdr.e_entry.get(LE),
        flags: hdr.e_flags.get(LE),
        phoff: hdr.e_phoff.get(LE),
        shoff: hdr.e_shoff.get(LE),
        phentsize: if phentsize == 0 { 32 } else { phentsize },
        shentsize: if shentsize == 0 { 40 } else { shentsize },
        phnum: hdr.e_phnum.get(LE),
        shnum: hdr.e_shnum.get(LE),
        shstrndx: hdr.e_shstrndx.get(LE),
    })
}

/// Parses ELF32 section header entries using `object::elf::SectionHeader32`.
pub fn read_section_entries(
    bytes: &[u8],
    header: &Elf32HeaderInfo,
) -> Result<Vec<SectionEntry>, ElfError> {
    if header.shoff == 0 || header.shnum == 0 {
        return Err(ElfError::new(
            "缺少节头表，可能已被 strip（请用 Debug 构建）",
        ));
    }
    let table_bytes = (header.shnum as u64).saturating_mul(header.shentsize as u64);
    let table_end = (header.shoff as u64).saturating_add(table_bytes);
    if header.shentsize < 40 || table_end > bytes.len() as u64 {
        return Err(ElfError::new("ELF 节头表越界或条目大小无效"));
    }
    let mut entries = Vec::with_capacity(usize::from(header.shnum));
    for i in 0..usize::from(header.shnum) {
        let off = header.shoff as usize + i * usize::from(header.shentsize);
        if off + 40 > bytes.len() {
            break;
        }
        let sh = read_pod::<SectionHeader32<LE>>(bytes, off)
            .ok_or_else(|| ElfError::new("ELF 节头表越界或条目大小无效"))?;
        entries.push(SectionEntry {
            name_offset: sh.sh_name.get(LE),
            sh_type: sh.sh_type.get(LE),
            flags: sh.sh_flags.get(LE),
            addr: sh.sh_addr.get(LE),
            offset: sh.sh_offset.get(LE),
            size: sh.sh_size.get(LE),
            link: sh.sh_link.get(LE),
            entsize: sh.sh_entsize.get(LE),
        });
    }
    Ok(entries)
}

/// Resolves section names from `shstrtab`; missing/out-of-bounds names become `""`.
pub fn read_section_names(bytes: &[u8], entries: &[SectionEntry], shstrndx: u16) -> Vec<String> {
    let shstr = entries.get(usize::from(shstrndx));
    entries
        .iter()
        .map(|entry| {
            let Some(shstr) = shstr else {
                return String::new();
            };
            let base = shstr.offset as usize;
            let Some(limit) = base.checked_add(shstr.size as usize) else {
                return String::new();
            };
            let Some(start) = base.checked_add(entry.name_offset as usize) else {
                return String::new();
            };
            if start >= limit || limit > bytes.len() {
                return String::new();
            }
            let slice = &bytes[start..limit];
            let end = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
            String::from_utf8_lossy(&slice[..end]).into_owned()
        })
        .collect()
}

/// Conventional Cortex-M SRAM address ranges (used by `probe-rs`).
pub fn is_conventional_ram(start: u64, end: u64) -> bool {
    (start >= 0x2000_0000 && end <= 0x4000_0000) || (start >= 0x1000_0000 && end <= 0x1008_0000)
}

/// The native helper additionally binds inferred ranges to the physical RAM map.
fn linker_heap_stack_range(
    bytes: &[u8],
    entries: &[SectionEntry],
    require_conventional_ram: bool,
) -> Option<RuntimeRegion> {
    let symtab = entries.iter().find(|s| s.sh_type == SHT_SYMTAB)?;
    let strtab = entries.get(symtab.link as usize)?;
    let sym_off = symtab.offset as usize;
    let sym_size = symtab.size as usize;
    let str_off = strtab.offset as usize;
    let str_size = strtab.size as usize;
    let entsize = if symtab.entsize == 0 {
        16usize
    } else {
        symtab.entsize as usize
    };
    if entsize < 16
        || sym_off
            .checked_add(sym_size)
            .is_none_or(|e| e > bytes.len())
        || str_off
            .checked_add(str_size)
            .is_none_or(|e| e > bytes.len())
    {
        return None;
    }

    let count = sym_size / entsize;
    if count > MAX_SYMBOLS || sym_size % entsize != 0 || strtab.sh_type != SHT_STRTAB {
        return None;
    }
    let mut end_sym: Option<u64> = None;
    let mut alt_end_sym: Option<u64> = None;
    let mut estack_sym: Option<u64> = None;
    let mut eusrstack_sym: Option<u64> = None;
    let mut stack_top_sym: Option<u64> = None;
    let mut heap_start_sym: Option<u64> = None;
    let mut heap_end_sym: Option<u64> = None;

    for i in 0..count {
        let off = sym_off + i * entsize;
        let Some(sym) = read_pod::<Sym32<LE>>(bytes, off) else {
            break;
        };
        if sym.st_shndx.get(LE) == SHN_UNDEF {
            continue;
        }
        let name_rel = sym.st_name.get(LE) as usize;
        if name_rel >= str_size {
            continue;
        }
        let start = str_off + name_rel;
        if !matches!(bytes[start], b'_' | b'e') {
            continue;
        }
        let max_end = (start + 16).min(str_off + str_size);
        let slice = &bytes[start..max_end];
        let Some(nul) = slice.iter().position(|&b| b == 0) else {
            continue;
        };
        let value = u64::from(sym.st_value.get(LE));
        let name = &slice[..nul];
        let slot = match name {
            b"_end" => &mut end_sym,
            b"end" => &mut alt_end_sym,
            b"_estack" => &mut estack_sym,
            b"_eusrstack" => &mut eusrstack_sym,
            b"__StackTop" => &mut stack_top_sym,
            b"_heap_start" => &mut heap_start_sym,
            b"_heap_end" => &mut heap_end_sym,
            _ => continue,
        };
        let section = sym.st_shndx.get(LE);
        let marker = sym.st_type() == STT_NOTYPE
            && sym.st_size.get(LE) == 0
            && (section == SHN_ABS || usize::from(section) < entries.len());
        if matches!(name, b"_heap_start" | b"_heap_end") {
            // A local label or a weak default must not authorize writes beyond allocated sections.
            if !marker || sym.st_bind() != elf::STB_GLOBAL {
                return None;
            }
        } else if !marker {
            // Ordinary variables such as "end" are unrelated to linker estimates.
            continue;
        }
        if slot
            .replace(value)
            .is_some_and(|previous| previous != value)
        {
            return None;
        }
    }

    // A partial or invalid heap pair must never fall back to a more permissive stack top.
    let explicit = heap_start_sym.is_some() || heap_end_sym.is_some();
    let (start, end) = if explicit {
        (heap_start_sym?, heap_end_sym?)
    } else if require_conventional_ram {
        (end_sym.or(alt_end_sym)?, estack_sym?)
    } else {
        (
            end_sym.or(alt_end_sym)?,
            estack_sym.or(eusrstack_sym).or(stack_top_sym)?,
        )
    };
    if end <= start || end - start > MAX_HEAP_STACK_BYTES {
        return None;
    }
    if require_conventional_ram && !is_conventional_ram(start, end) {
        return None;
    }
    let anchored = entries.iter().any(|s| {
        if (s.flags & (SHF_WRITE | SHF_ALLOC)) != (SHF_WRITE | SHF_ALLOC) || s.size == 0 {
            return false;
        }
        let s_start = u64::from(s.addr);
        let s_end = s_start + u64::from(s.size);
        start >= s_start && start <= s_end
    });
    if !anchored {
        return None;
    }
    let overlaps_ro = entries.iter().any(|s| {
        if (s.flags & SHF_ALLOC) == 0 || (s.flags & SHF_WRITE) != 0 || s.size == 0 {
            return false;
        }
        let s_start = u64::from(s.addr);
        let s_end = s_start + u64::from(s.size);
        s_start < end && s_end > start
    });
    if overlaps_ro {
        return None;
    }
    Some(RuntimeRegion {
        name: "heap-stack".to_string(),
        start,
        end,
        writable: explicit,
    })
}

/// Parses ELF32 sections, program headers, and optional heap-stack runtime region.
pub fn parse_elf_sections(bytes: &[u8]) -> Result<ParsedElfSections, ElfError> {
    let header = read_elf32_header(bytes)?;
    let entries = read_section_entries(bytes, &header)?;
    let names = read_section_names(bytes, &entries, header.shstrndx);

    let sections = entries
        .iter()
        .zip(names)
        .map(|(s, name)| NamedSection {
            name,
            sh_type: s.sh_type,
            addr: s.addr,
            offset: s.offset,
            size: s.size,
            flags: s.flags,
        })
        .collect();

    let mut program_headers = Vec::new();
    let ph_table_bytes = (header.phnum as u64).saturating_mul(header.phentsize as u64);
    let ph_end = (header.phoff as u64).saturating_add(ph_table_bytes);
    if header.phoff != 0
        && header.phnum != 0
        && header.phentsize >= 32
        && ph_end <= bytes.len() as u64
    {
        program_headers.reserve(usize::from(header.phnum));
        for i in 0..usize::from(header.phnum) {
            let off = header.phoff as usize + i * usize::from(header.phentsize);
            if off + 32 > bytes.len() {
                break;
            }
            if let Some(ph) = read_pod::<ProgramHeader32<LE>>(bytes, off) {
                program_headers.push(ProgramHeaderInfo {
                    p_type: ph.p_type.get(LE),
                    offset: ph.p_offset.get(LE),
                    vaddr: ph.p_vaddr.get(LE),
                    paddr: ph.p_paddr.get(LE),
                    filesz: ph.p_filesz.get(LE),
                    memsz: ph.p_memsz.get(LE),
                    flags: ph.p_flags.get(LE),
                });
            }
        }
    }

    let runtime_regions =
        linker_heap_stack_range(bytes, &entries, false).map(|region| vec![region]);

    Ok(ParsedElfSections {
        sections,
        program_headers,
        runtime_regions,
    })
}

/// Parses ELF32 symbols and functions using `object::elf::Sym32` with EmberProbe's exact budgets.
pub fn parse_elf_symbols(bytes: &[u8]) -> Result<ParsedElfSymbols, ElfError> {
    let header = read_elf32_header(bytes)?;
    let mut warnings = Vec::new();
    if !is_supported_elf32_machine(header.machine) {
        warnings.push(format!(
            "e_machine=0x{:x} 不是受支持的 32 位目标架构，解析结果可能不准确",
            header.machine
        ));
    }

    let sections = read_section_entries(bytes, &header)?;
    let symtab = sections
        .iter()
        .find(|s| s.sh_type == SHT_SYMTAB)
        .or_else(|| sections.iter().find(|s| s.sh_type == SHT_DYNSYM))
        .ok_or_else(|| ElfError::new("未找到符号表（.symtab）：请使用 Debug 构建且不要 strip"))?;

    let strtab = sections
        .get(symtab.link as usize)
        .ok_or_else(|| ElfError::new("符号字符串表（.strtab）缺失"))?;

    let sym_off = symtab.offset as usize;
    let sym_size = symtab.size as usize;
    let str_off = strtab.offset as usize;
    let str_size = strtab.size as usize;

    if sym_off > bytes.len()
        || sym_size > bytes.len() - sym_off
        || str_off > bytes.len()
        || str_size > bytes.len() - str_off
    {
        return Err(ElfError::new("ELF 符号表或字符串表越界"));
    }

    let entsize = if symtab.entsize == 0 {
        16usize
    } else {
        symtab.entsize as usize
    };
    if entsize < 16 {
        return Err(ElfError::new("ELF 符号表条目大小无效"));
    }

    let count = sym_size / entsize;
    if count > MAX_SYMBOLS {
        return Err(ElfError::with_code(
            "ELF_SYMBOL_BUDGET_EXCEEDED",
            "ELF symbol processing budget exceeded",
        ));
    }

    let str_limit = str_off + str_size;
    let mut name_spans: HashMap<u32, (usize, usize)> = HashMap::new();
    let mut scanned_bytes: usize = 0;

    let mut read_cstr = |rel: u32| -> Result<std::borrow::Cow<'_, str>, ElfError> {
        if let Some(&(s, e)) = name_spans.get(&rel) {
            return Ok(String::from_utf8_lossy(&bytes[s..e]));
        }
        let Some(start) = str_off.checked_add(rel as usize) else {
            return Ok(std::borrow::Cow::Borrowed(""));
        };
        if start < str_off || start >= str_limit {
            return Ok(std::borrow::Cow::Borrowed(""));
        }
        let mut end = start;
        while end < str_limit && bytes[end] != 0 {
            end += 1;
            if end - start >= MAX_SYMBOL_NAME_BYTES {
                return Err(ElfError::with_code(
                    "ELF_SYMBOL_BUDGET_EXCEEDED",
                    "ELF symbol processing budget exceeded",
                ));
            }
        }
        scanned_bytes += end - start + 1;
        if scanned_bytes > MAX_STRING_SCAN_BYTES {
            return Err(ElfError::with_code(
                "ELF_SYMBOL_BUDGET_EXCEEDED",
                "ELF symbol processing budget exceeded",
            ));
        }
        if end == str_limit {
            return Ok(std::borrow::Cow::Borrowed(""));
        }
        name_spans.insert(rel, (start, end));
        Ok(String::from_utf8_lossy(&bytes[start..end]))
    };

    let mut seen_vars: HashMap<std::borrow::Cow<'_, str>, usize> = HashMap::new();
    let mut groups: Vec<Vec<RawElfSymbol>> = Vec::new();
    // Use the group index instead of copying each name into the deduplication set.
    let mut locations = HashSet::new();
    let mut seen_funcs: HashSet<(std::borrow::Cow<'_, str>, u32)> = HashSet::new();
    let mut ordered_funcs: Vec<(usize, ElfFunctionSymbol)> = Vec::new();
    let mut next_func_order: usize = 0;
    let mut object_file: Option<String> = None;

    for i in 0..count {
        let off = sym_off + i * entsize;
        if off + 16 > bytes.len() {
            break;
        }
        let Some(sym) = read_pod::<Sym32<LE>>(bytes, off) else {
            break;
        };
        let st_name = sym.st_name.get(LE);
        let st_value = sym.st_value.get(LE);
        let st_size = sym.st_size.get(LE);
        let st_type = sym.st_type();
        let st_bind = sym.st_bind();
        let st_shndx = sym.st_shndx.get(LE);

        if st_type == STT_FILE {
            object_file = if st_bind == STB_LOCAL {
                let s = read_cstr(st_name)?;
                (!s.is_empty()).then(|| s.into_owned())
            } else {
                None
            };
            continue;
        }
        if st_shndx == SHN_UNDEF || st_shndx == SHN_ABS {
            continue;
        }

        if st_type == STT_FUNC {
            let name = read_cstr(st_name)?;
            if name.is_empty() {
                continue;
            }
            // Clear the Thumb interworking bit only for ARM; Xtensa has 16/24-bit instructions
            // that can legally start at odd addresses, and RISC-V has no Thumb bit.
            let address = if header.machine == EM_ARM {
                st_value & !1u32
            } else {
                st_value
            };
            if seen_funcs.insert((name.clone(), address)) {
                let order = next_func_order;
                next_func_order += 1;
                if address != 0 {
                    ordered_funcs.push((
                        order,
                        ElfFunctionSymbol {
                            name: name.into_owned(),
                            address,
                            size: st_size,
                        },
                    ));
                }
            }
            continue;
        }

        let is_local_notype_data = if st_type == STT_NOTYPE && st_bind == STB_LOCAL && st_size != 0
        {
            sections.get(usize::from(st_shndx)).is_some_and(|sec| {
                (sec.flags & (SHF_WRITE | SHF_ALLOC)) == (SHF_WRITE | SHF_ALLOC)
                    && u64::from(st_value) >= u64::from(sec.addr)
                    && u64::from(st_value) + u64::from(st_size)
                        <= u64::from(sec.addr) + u64::from(sec.size)
            })
        } else {
            false
        };

        if st_type != STT_OBJECT && !is_local_notype_data {
            continue;
        }

        let name = read_cstr(st_name)?;
        if name.is_empty() || (st_type == STT_NOTYPE && name.starts_with('$')) || st_value == 0 {
            continue;
        }

        let group = if let Some(&idx) = seen_vars.get(&name) {
            idx
        } else {
            let idx = groups.len();
            groups.push(Vec::new());
            seen_vars.insert(name.clone(), idx);
            idx
        };
        if locations.insert((group, st_value, st_size)) {
            groups[group].push(RawElfSymbol {
                name: name.into_owned(),
                address: st_value,
                size: st_size,
                object_file: if st_bind == STB_LOCAL {
                    object_file.clone()
                } else {
                    None
                },
            });
        }
    }
    drop(seen_vars);
    drop(seen_funcs);
    drop(name_spans);
    let symbols = groups.into_iter().flatten().collect();

    ordered_funcs.sort_by_key(|(order, f)| (f.address, *order));
    let functions: Vec<ElfFunctionSymbol> = ordered_funcs.into_iter().map(|(_, f)| f).collect();

    Ok(ParsedElfSymbols {
        symbols,
        functions,
        warnings,
    })
}

// ============================================================================
// Shared `probe-rs` ELF loader & memory-map parser
// ============================================================================

/// Error returned by the `probe-rs` ELF parser, preserving structured error codes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProbeRsElfError {
    UnmappedSection { index: usize, address: u64 },
    Message(String),
}

impl fmt::Display for ProbeRsElfError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ProbeRsElfError::UnmappedSection { index, address } => write!(
                f,
                "ELF section {index} at {address:#010x} is outside its PT_LOAD mapping"
            ),
            ProbeRsElfError::Message(msg) => f.write_str(msg),
        }
    }
}

impl std::error::Error for ProbeRsElfError {}

/// Parsed `probe-rs` ELF metadata (`ram`, `heap_stack`, `flash`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeRsElfSummary {
    pub ram: Vec<(u64, u64)>,
    pub heap_stack: Option<(u64, u64)>,
    pub flash: Vec<(u64, usize, usize)>,
}

fn probe_rs_read_sections(bytes: &[u8]) -> Result<Vec<SectionEntry>, ProbeRsElfError> {
    let hdr = read_pod::<FileHeader32<LE>>(bytes, 0)
        .ok_or_else(|| ProbeRsElfError::Message("Truncated ELF".to_string()))?;
    let offset = hdr.e_shoff.get(LE) as usize;
    let stride = usize::from(hdr.e_shentsize.get(LE));
    let count = usize::from(hdr.e_shnum.get(LE));

    if count == 0 && offset == 0 {
        return Ok(Vec::new());
    }
    let valid = offset >= 52
        && stride >= 40
        && (1..=16_384).contains(&count)
        && stride
            .checked_mul(count)
            .and_then(|total| offset.checked_add(total))
            .is_some_and(|end| end <= bytes.len());
    if !valid {
        return Err(ProbeRsElfError::Message("ELF section budget".to_string()));
    }

    let mut entries = Vec::with_capacity(count);
    for i in 0..count {
        let off = offset + i * stride;
        let sh = read_pod::<SectionHeader32<LE>>(bytes, off)
            .ok_or_else(|| ProbeRsElfError::Message("Truncated ELF".to_string()))?;
        entries.push(SectionEntry {
            name_offset: sh.sh_name.get(LE),
            sh_type: sh.sh_type.get(LE),
            flags: sh.sh_flags.get(LE),
            addr: sh.sh_addr.get(LE),
            offset: sh.sh_offset.get(LE),
            size: sh.sh_size.get(LE),
            link: sh.sh_link.get(LE),
            entsize: sh.sh_entsize.get(LE),
        });
    }
    Ok(entries)
}

/// Validates and extracts `PT_LOAD` segments `(p_paddr, p_offset, p_filesz)` for `probe-rs`.
///
/// Mirrors `native/probe-rs/src/memory.rs::elf_load_segments` exactly while using `object::elf`.
pub fn probe_rs_load_segments(bytes: &[u8]) -> Result<Vec<(u64, usize, usize)>, ProbeRsElfError> {
    if !(52..=MAX_ELF_BYTES).contains(&bytes.len()) {
        return Err(ProbeRsElfError::Message("ELF byte budget".to_string()));
    }
    if bytes[..6] != [0x7f, b'E', b'L', b'F', ELFCLASS32, ELFDATA2LSB] {
        return Err(ProbeRsElfError::Message(
            "Expected ARM ELF32 LE".to_string(),
        ));
    }
    let hdr = read_pod::<FileHeader32<LE>>(bytes, 0)
        .ok_or_else(|| ProbeRsElfError::Message("Truncated ELF".to_string()))?;
    if hdr.e_machine.get(LE) != EM_ARM {
        return Err(ProbeRsElfError::Message(
            "Expected ARM ELF32 LE".to_string(),
        ));
    }

    let phoff = hdr.e_phoff.get(LE) as usize;
    let phentsize = usize::from(hdr.e_phentsize.get(LE));
    let phnum = usize::from(hdr.e_phnum.get(LE));
    if phentsize < 32
        || phnum > 1024
        || phentsize
            .checked_mul(phnum)
            .and_then(|total| phoff.checked_add(total))
            .is_none_or(|end| end > bytes.len())
    {
        return Err(ProbeRsElfError::Message("ELF segment budget".to_string()));
    }

    let mut flash = Vec::new();
    let mut mappings = Vec::new();
    for i in 0..phnum {
        let off = phoff + i * phentsize;
        let ph = read_pod::<ProgramHeader32<LE>>(bytes, off)
            .ok_or_else(|| ProbeRsElfError::Message("Truncated ELF".to_string()))?;
        if ph.p_type.get(LE) != elf::PT_LOAD {
            continue;
        }
        let start = ph.p_offset.get(LE) as usize;
        let vaddr = u64::from(ph.p_vaddr.get(LE));
        let paddr = u64::from(ph.p_paddr.get(LE));
        let size = ph.p_filesz.get(LE) as usize;
        if start.checked_add(size).is_none_or(|end| end > bytes.len()) {
            return Err(ProbeRsElfError::Message("Invalid ELF segment".to_string()));
        }
        if size > 0 {
            flash.push((paddr, start, size));
            mappings.push((vaddr, start, size));
        }
    }

    let sections = probe_rs_read_sections(bytes)?;
    for (index, sec) in sections.iter().enumerate() {
        let size = sec.size as usize;
        if size == 0 || (sec.flags & SHF_ALLOC) == 0 || sec.sh_type == SHT_NOBITS {
            continue;
        }
        let address = u64::from(sec.addr);
        let offset = sec.offset as usize;
        let mapped = mappings.iter().any(|&(base, start, len)| {
            offset >= start
                && offset - start <= len
                && size <= len - (offset - start)
                && address == base + (offset - start) as u64
        });
        if !mapped {
            return Err(ProbeRsElfError::UnmappedSection { index, address });
        }
    }

    Ok(flash)
}

/// Parses an ARM ELF32 LE image for `probe-rs` sampling/debug/flash memory maps.
pub fn probe_rs_parse_elf(bytes: &[u8]) -> Result<ProbeRsElfSummary, ProbeRsElfError> {
    let flash = probe_rs_load_segments(bytes)?;
    let sections = probe_rs_read_sections(bytes)?;
    if sections.is_empty() {
        return Err(ProbeRsElfError::Message("ELF has no sections".to_string()));
    }
    let mut ram = Vec::new();
    for sec in &sections {
        if (sec.flags & (SHF_WRITE | SHF_ALLOC)) == (SHF_WRITE | SHF_ALLOC) && sec.size > 0 {
            let start = u64::from(sec.addr);
            let end = start + u64::from(sec.size);
            if is_conventional_ram(start, end) {
                ram.push((start, end));
            }
        }
    }
    if ram.is_empty() {
        return Err(ProbeRsElfError::Message(
            "No writable allocated SRAM sections".to_string(),
        ));
    }
    let heap_stack = linker_heap_stack_range(bytes, &sections, true).map(|r| (r.start, r.end));
    Ok(ProbeRsElfSummary {
        ram,
        heap_stack,
        flash,
    })
}

// ============================================================================
// `flashImageBounds` ELF load planning & segment-ELF table synthesis
// ============================================================================

/// Mode for `inspect_elf_load_tables`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub enum ElfLoadMode {
    Openocd,
    Gdb,
    Validate,
}

/// Planned load segment matching `src/services/flashImageBounds.js`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct PlannedLoadSegment {
    pub file_offset: u64,
    pub load_addr: u64,
    pub size: u64,
    pub flags: u32,
    pub range: [u64; 2],
}

/// Output of `inspect_elf_load_tables`, ready for host-side gap scan (for files > 64 MiB).
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct ElfLoadTablePlan {
    pub machine: u16,
    pub entry: u32,
    pub flags: u32,
    pub segments: Vec<PlannedLoadSegment>,
    pub section_ranges: Vec<[u64; 2]>,
    pub has_mapped_section: bool,
    pub unsupported_standalone: bool,
    /// Uncovered `[file_start, file_end)` gaps inside file-backed `PT_LOAD` segments.
    /// If any gap contains a non-zero byte (or `!has_mapped_section` with any load segment),
    /// `needsSegmentElf` is `true`.
    pub uncovered_gaps: Vec<[u64; 2]>,
    pub has_file_backed_load: bool,
}

fn relocate_elf32(start: u64, length: u64, offset: i64) -> Result<[u64; 2], ElfError> {
    let base = start
        .checked_add_signed(offset)
        .ok_or_else(|| ElfError::new("Load image relocation exceeds the 32-bit address range"))?;
    let end = base
        .checked_add(length)
        .ok_or_else(|| ElfError::new("Load image relocation exceeds the 32-bit address range"))?;
    if end > ELF32_ADDRESS_LIMIT {
        return Err(ElfError::new(
            "Load image relocation exceeds the 32-bit address range",
        ));
    }
    Ok([base, end])
}

fn overlaps(start: u64, size: u64, other_start: u64, other_size: u64) -> bool {
    other_size > 0
        && start < other_start.saturating_add(other_size)
        && other_start < start.saturating_add(size)
}

fn check_segment_payload_budget(segments: &[PlannedLoadSegment]) -> Result<(), ElfError> {
    let total: u64 = segments
        .iter()
        .fold(0u64, |acc, seg| acc.saturating_add(seg.size));
    if total > MAX_ELF_BYTES as u64 {
        return Err(ElfError::new(
            "ELF load segment payload exceeds the 64 MiB limit",
        ));
    }
    Ok(())
}

/// Plans ELF load segments, section ranges, and uncovered PT_LOAD gaps from pre-read
/// header / program-header-table / section-header-table slices (supports files > 64 MiB).
pub fn inspect_elf_load_tables(
    header_bytes: &[u8],
    phdr_table: &[u8],
    shdr_table: Option<&[u8]>,
    file_size: u64,
    offset: i64,
    mode: ElfLoadMode,
) -> Result<ElfLoadTablePlan, ElfError> {
    let header = read_elf32_header(header_bytes)?;
    if !is_supported_elf32_machine(header.machine) {
        return Err(ElfError::new(
            "ELF load image must target ARM, RISC-V, or Xtensa",
        ));
    }
    let ph_bytes = u64::from(header.phnum).saturating_mul(u64::from(header.phentsize));
    if usize::from(header.phnum) > MAX_LOAD_HEADERS
        || header.phentsize < 32
        || u64::from(header.phoff).saturating_add(ph_bytes) > file_size
        || (phdr_table.len() as u64) < ph_bytes
    {
        return Err(ElfError::new("Invalid ELF load segment table"));
    }

    #[derive(Clone, Copy)]
    struct LoadRec {
        start: u64,
        virtual_addr: u64,
        physical_addr: u64,
        bytes: u64,
        memory: u64,
        flags: u32,
    }

    let mut loads: Vec<LoadRec> = Vec::new();
    let mut all_paddr_zero = true;
    for i in 0..usize::from(header.phnum) {
        let off = i * usize::from(header.phentsize);
        let ph = read_pod::<ProgramHeader32<LE>>(phdr_table, off)
            .ok_or_else(|| ElfError::new("Invalid ELF load segment table"))?;
        if ph.p_type.get(LE) != elf::PT_LOAD {
            continue;
        }
        let start = u64::from(ph.p_offset.get(LE));
        let virtual_addr = u64::from(ph.p_vaddr.get(LE));
        let physical_addr = u64::from(ph.p_paddr.get(LE));
        let bytes = u64::from(ph.p_filesz.get(LE));
        let memory = u64::from(ph.p_memsz.get(LE));
        let flags = ph.p_flags.get(LE);

        if memory != 0 && physical_addr != 0 {
            all_paddr_zero = false;
        }
        if start.saturating_add(bytes) > file_size
            || (mode != ElfLoadMode::Validate
                && (bytes > memory
                    || virtual_addr.saturating_add(memory) > ELF32_ADDRESS_LIMIT
                    || physical_addr.saturating_add(bytes) > ELF32_ADDRESS_LIMIT))
        {
            return Err(ElfError::new(
                "ELF load segment exceeds the file or memory range",
            ));
        }
        loads.push(LoadRec {
            start,
            virtual_addr,
            physical_addr,
            bytes,
            memory,
            flags,
        });
    }

    let use_virtual = mode != ElfLoadMode::Validate
        && all_paddr_zero
        && loads.iter().filter(|l| l.memory != 0).count() > 1;
    let load_addr_of = |l: &LoadRec| {
        if use_virtual {
            l.virtual_addr
        } else {
            l.physical_addr
        }
    };

    let mut segments: Vec<PlannedLoadSegment> = Vec::new();
    for load in &loads {
        if load.bytes == 0 {
            continue;
        }
        let addr = load_addr_of(load);
        let range = relocate_elf32(addr, load.bytes, offset)?;
        segments.push(PlannedLoadSegment {
            file_offset: load.start,
            load_addr: addr,
            size: load.bytes,
            flags: load.flags,
            range,
        });
    }

    let has_file_backed_load = loads.iter().any(|l| l.bytes > 0);

    if mode != ElfLoadMode::Gdb {
        return Ok(ElfLoadTablePlan {
            machine: header.machine,
            entry: header.entry,
            flags: header.flags,
            segments,
            section_ranges: Vec::new(),
            has_mapped_section: false,
            unsupported_standalone: false,
            uncovered_gaps: Vec::new(),
            has_file_backed_load,
        });
    }

    check_segment_payload_budget(&segments)?;
    let initial_load_count = segments.len();
    let mut covered_by_load: Vec<Vec<[u64; 2]>> = vec![Vec::new(); loads.len()];
    let mut section_ranges: Vec<[u64; 2]> = Vec::new();
    let mut has_mapped_section = false;
    let mut unsupported_standalone = false;

    if header.shoff != 0 || header.shnum != 0 {
        let sh_bytes = u64::from(header.shnum).saturating_mul(u64::from(header.shentsize));
        let Some(sh_buf) = shdr_table else {
            return Err(ElfError::new("Invalid ELF load section table"));
        };
        if header.shoff == 0
            || header.shnum == 0
            || usize::from(header.shnum) > MAX_LOAD_HEADERS
            || header.shentsize < 40
            || u64::from(header.shoff).saturating_add(sh_bytes) > file_size
            || (sh_buf.len() as u64) < sh_bytes
        {
            return Err(ElfError::new("Invalid ELF load section table"));
        }

        for i in 0..usize::from(header.shnum) {
            let off = i * usize::from(header.shentsize);
            let sh = read_pod::<SectionHeader32<LE>>(sh_buf, off)
                .ok_or_else(|| ElfError::new("Invalid ELF load section table"))?;
            let bytes = u64::from(sh.sh_size.get(LE));
            let flags = sh.sh_flags.get(LE);
            let sh_type = sh.sh_type.get(LE);
            if bytes == 0 || (flags & SHF_ALLOC) == 0 || sh_type == SHT_NOBITS {
                continue;
            }
            let virtual_addr = u64::from(sh.sh_addr.get(LE));
            let start = u64::from(sh.sh_offset.get(LE));
            if start.saturating_add(bytes) > file_size
                || virtual_addr.saturating_add(bytes) > ELF32_ADDRESS_LIMIT
            {
                return Err(ElfError::new(
                    "ELF load section exceeds the file or memory range",
                ));
            }
            let mut mapped_address: Option<u64> = None;
            for (load_idx, load) in loads.iter().enumerate() {
                if virtual_addr >= load.virtual_addr {
                    let delta = virtual_addr - load.virtual_addr;
                    if start == load.start.saturating_add(delta)
                        && delta.saturating_add(bytes) <= load.bytes
                    {
                        let lma = load_addr_of(load) + delta;
                        if let Some(prev) = mapped_address {
                            if prev != lma {
                                return Err(ElfError::new(
                                    "ELF section has no unambiguous load address",
                                ));
                            }
                        }
                        mapped_address = Some(lma);
                        covered_by_load[load_idx].push([start, start + bytes]);
                    }
                }
            }
            let range = relocate_elf32(mapped_address.unwrap_or(virtual_addr), bytes, offset)?;
            section_ranges.push(range);

            if mapped_address.is_none() {
                let conflict = loads
                    .iter()
                    .any(|load| overlaps(virtual_addr, bytes, load.virtual_addr, load.memory))
                    || segments.iter().any(|seg| {
                        overlaps(start, bytes, seg.file_offset, seg.size)
                            || overlaps(virtual_addr, bytes, seg.load_addr, seg.size)
                    });
                if conflict {
                    return Err(ElfError::new("ELF section has no unambiguous load address"));
                }
                let seg_flags = 4u32
                    | if (flags & SHF_WRITE) != 0 { 2 } else { 0 }
                    | if (flags & elf::SHF_EXECINSTR) != 0 {
                        1
                    } else {
                        0
                    };
                segments.push(PlannedLoadSegment {
                    file_offset: start,
                    load_addr: virtual_addr,
                    size: bytes,
                    flags: seg_flags,
                    range,
                });
                if sh_type != SHT_PROGBITS || (flags & (elf::SHF_COMPRESSED | 0x8000_0000)) != 0 {
                    unsupported_standalone = true;
                }
            } else {
                has_mapped_section = true;
            }
        }
    }

    if segments.len() > initial_load_count {
        check_segment_payload_budget(&segments)?;
    }

    let mut uncovered_gaps = Vec::new();
    for (load_idx, load) in loads.iter().enumerate() {
        if load.bytes == 0 {
            continue;
        }
        let mut covered = covered_by_load[load_idx].clone();
        covered.sort_unstable_by_key(|r| (r[0], r[1]));
        let mut cursor = load.start;
        let limit = load.start + load.bytes;
        for [start, end] in covered {
            if start > cursor {
                uncovered_gaps.push([cursor, start.min(limit)]);
            }
            if end > cursor {
                cursor = end.min(limit);
            }
            if cursor >= limit {
                break;
            }
        }
        if cursor < limit {
            uncovered_gaps.push([cursor, limit]);
        }
    }

    Ok(ElfLoadTablePlan {
        machine: header.machine,
        entry: header.entry,
        flags: header.flags,
        segments,
        section_ranges,
        has_mapped_section,
        unsupported_standalone,
        uncovered_gaps,
        has_file_backed_load,
    })
}

/// Segment descriptor input for `build_segment_elf_tables`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct SegmentElfSpec {
    pub machine: u16,
    pub entry: u32,
    pub flags: u32,
    pub segments: Vec<SegmentElfEntry>,
}

/// One segment in `SegmentElfSpec`.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct SegmentElfEntry {
    pub file_offset: u64,
    pub load_addr: u64,
    pub size: u64,
    pub flags: u32,
}

/// Prebuilt ELF32 binary tables for `writeSegmentElf`, allowing JS to stream segment payloads
/// directly from source fd to target fd without buffering > 64 MiB.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "camelCase"))]
pub struct SegmentElfTables {
    /// 52-byte ELF header + `N * 32`-byte program header table.
    pub prefix: Vec<u8>,
    /// Padded `.shstrtab` + `(N + 2) * 40`-byte section header table.
    pub suffix: Vec<u8>,
    /// 4-byte zero padding count to emit after each segment `i`.
    pub paddings: Vec<u8>,
}

/// Builds the exact ELF32 header, program headers, `.shstrtab`, and section headers for
/// `writeSegmentElf` matching `src/services/flashImageBounds.js`.
pub fn build_segment_elf_tables(spec: &SegmentElfSpec) -> Result<SegmentElfTables, ElfError> {
    let count = spec.segments.len();
    if count == 0 {
        return Err(ElfError::new("ELF has no loadable segments"));
    }
    if count + 2 > MAX_LOAD_HEADERS {
        return Err(ElfError::new(
            "Temporary ELF exceeds the section header limit",
        ));
    }
    let payload_total: u64 = spec
        .segments
        .iter()
        .fold(0u64, |acc, seg| acc.saturating_add(seg.size));
    if payload_total > MAX_ELF_BYTES as u64 {
        return Err(ElfError::new(
            "ELF load segment payload exceeds the 64 MiB limit",
        ));
    }

    let phoff: u32 = 52;
    let phentsize: u16 = 32;
    let shentsize: u16 = 40;
    let pad4 = |v: u64| -> u64 { (4 - (v % 4)) % 4 };

    let mut shstrtab: Vec<u8> = Vec::new();
    let mut name_offsets: Vec<u32> = Vec::with_capacity(count + 2);
    name_offsets.push(0);
    shstrtab.push(0);
    for i in 0..count {
        name_offsets.push(shstrtab.len() as u32);
        shstrtab.extend_from_slice(format!(".ep_load_{i}\0").as_bytes());
    }
    name_offsets.push(shstrtab.len() as u32);
    shstrtab.extend_from_slice(b".shstrtab\0");

    let mut cursor: u64 = u64::from(phoff) + (count as u64) * u64::from(phentsize);
    let mut out_offsets: Vec<u32> = Vec::with_capacity(count);
    let mut paddings: Vec<u8> = Vec::with_capacity(count);
    for seg in &spec.segments {
        out_offsets.push(cursor as u32);
        let pad = pad4(seg.size);
        paddings.push(pad as u8);
        cursor = cursor.saturating_add(seg.size).saturating_add(pad);
    }
    let shstr_offset = cursor;
    let shstr_pad = pad4(shstrtab.len() as u64);
    let shoff = cursor
        .saturating_add(shstrtab.len() as u64)
        .saturating_add(shstr_pad);
    let total_size = shoff.saturating_add(((count + 2) as u64) * u64::from(shentsize));
    if total_size > MAX_ELF_BYTES as u64 {
        return Err(ElfError::new("Temporary ELF exceeds the 64 MiB limit"));
    }

    let mut prefix = vec![0u8; 52 + count * 32];
    prefix[0..7].copy_from_slice(&[0x7f, b'E', b'L', b'F', ELFCLASS32, ELFDATA2LSB, 1]);
    prefix[16..18].copy_from_slice(&elf::ET_EXEC.to_le_bytes());
    let machine = if spec.machine == 0 {
        EM_ARM
    } else {
        spec.machine
    };
    prefix[18..20].copy_from_slice(&machine.to_le_bytes());
    prefix[20..24].copy_from_slice(&1u32.to_le_bytes());
    prefix[24..28].copy_from_slice(&spec.entry.to_le_bytes());
    prefix[28..32].copy_from_slice(&phoff.to_le_bytes());
    prefix[32..36].copy_from_slice(&(shoff as u32).to_le_bytes());
    prefix[36..40].copy_from_slice(&spec.flags.to_le_bytes());
    prefix[40..42].copy_from_slice(&52u16.to_le_bytes());
    prefix[42..44].copy_from_slice(&phentsize.to_le_bytes());
    prefix[44..46].copy_from_slice(&(count as u16).to_le_bytes());
    prefix[46..48].copy_from_slice(&shentsize.to_le_bytes());
    prefix[48..50].copy_from_slice(&((count + 2) as u16).to_le_bytes());
    prefix[50..52].copy_from_slice(&((count + 1) as u16).to_le_bytes());

    let mut sh_table = vec![0u8; (count + 2) * 40];
    for (i, seg) in spec.segments.iter().enumerate() {
        let ph_off = 52 + i * 32;
        let p_flags = if seg.flags == 0 { 7 } else { seg.flags };
        let align: u32 = if seg.load_addr % 4 == 0 { 4 } else { 1 };
        let load_addr = seg.load_addr as u32;
        let seg_size = seg.size as u32;

        prefix[ph_off..ph_off + 4].copy_from_slice(&elf::PT_LOAD.to_le_bytes());
        prefix[ph_off + 4..ph_off + 8].copy_from_slice(&out_offsets[i].to_le_bytes());
        prefix[ph_off + 8..ph_off + 12].copy_from_slice(&load_addr.to_le_bytes());
        prefix[ph_off + 12..ph_off + 16].copy_from_slice(&load_addr.to_le_bytes());
        prefix[ph_off + 16..ph_off + 20].copy_from_slice(&seg_size.to_le_bytes());
        prefix[ph_off + 20..ph_off + 24].copy_from_slice(&seg_size.to_le_bytes());
        prefix[ph_off + 24..ph_off + 28].copy_from_slice(&p_flags.to_le_bytes());
        prefix[ph_off + 28..ph_off + 32].copy_from_slice(&align.to_le_bytes());

        let sh_off = (i + 1) * 40;
        let sh_flags: u32 = SHF_ALLOC
            | if (p_flags & 2) != 0 { SHF_WRITE } else { 0 }
            | if (p_flags & 1) != 0 {
                elf::SHF_EXECINSTR
            } else {
                0
            };
        sh_table[sh_off..sh_off + 4].copy_from_slice(&name_offsets[i + 1].to_le_bytes());
        sh_table[sh_off + 4..sh_off + 8].copy_from_slice(&SHT_PROGBITS.to_le_bytes());
        sh_table[sh_off + 8..sh_off + 12].copy_from_slice(&sh_flags.to_le_bytes());
        sh_table[sh_off + 12..sh_off + 16].copy_from_slice(&load_addr.to_le_bytes());
        sh_table[sh_off + 16..sh_off + 20].copy_from_slice(&out_offsets[i].to_le_bytes());
        sh_table[sh_off + 20..sh_off + 24].copy_from_slice(&seg_size.to_le_bytes());
        sh_table[sh_off + 32..sh_off + 36].copy_from_slice(&align.to_le_bytes());
    }

    let shstr_sh_off = (count + 1) * 40;
    sh_table[shstr_sh_off..shstr_sh_off + 4]
        .copy_from_slice(&name_offsets[count + 1].to_le_bytes());
    sh_table[shstr_sh_off + 4..shstr_sh_off + 8].copy_from_slice(&SHT_STRTAB.to_le_bytes());
    sh_table[shstr_sh_off + 16..shstr_sh_off + 20]
        .copy_from_slice(&(shstr_offset as u32).to_le_bytes());
    sh_table[shstr_sh_off + 20..shstr_sh_off + 24]
        .copy_from_slice(&(shstrtab.len() as u32).to_le_bytes());
    sh_table[shstr_sh_off + 32..shstr_sh_off + 36].copy_from_slice(&1u32.to_le_bytes());

    let mut suffix = Vec::with_capacity(shstrtab.len() + shstr_pad as usize + sh_table.len());
    suffix.extend_from_slice(&shstrtab);
    suffix.resize(suffix.len() + shstr_pad as usize, 0);
    suffix.extend_from_slice(&sh_table);

    Ok(SegmentElfTables {
        prefix,
        suffix,
        paddings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_minimal_arm_elf() -> Vec<u8> {
        // Minimal ELF32 LE ARM image with .shstrtab, .text, .data, .symtab, .strtab and 1 PT_LOAD.
        let mut buf = vec![0u8; 512];
        buf[0..7].copy_from_slice(&[0x7f, b'E', b'L', b'F', 1, 1, 1]);
        buf[16..18].copy_from_slice(&2u16.to_le_bytes());
        buf[18..20].copy_from_slice(&EM_ARM.to_le_bytes());
        buf[20..24].copy_from_slice(&1u32.to_le_bytes());
        buf[28..32].copy_from_slice(&52u32.to_le_bytes()); // e_phoff
        buf[32..36].copy_from_slice(&256u32.to_le_bytes()); // e_shoff
        buf[40..42].copy_from_slice(&52u16.to_le_bytes());
        buf[42..44].copy_from_slice(&32u16.to_le_bytes());
        buf[44..46].copy_from_slice(&1u16.to_le_bytes()); // phnum
        buf[46..48].copy_from_slice(&40u16.to_le_bytes());
        buf[48..50].copy_from_slice(&5u16.to_le_bytes()); // shnum
        buf[50..52].copy_from_slice(&4u16.to_le_bytes()); // shstrndx

        // PT_LOAD at offset 52 covering .text (0x0800_0000, offset 128, size 4)
        buf[52..56].copy_from_slice(&1u32.to_le_bytes());
        buf[56..60].copy_from_slice(&128u32.to_le_bytes());
        buf[60..64].copy_from_slice(&0x0800_0000u32.to_le_bytes());
        buf[64..68].copy_from_slice(&0x0800_0000u32.to_le_bytes());
        buf[68..72].copy_from_slice(&4u32.to_le_bytes());
        buf[72..76].copy_from_slice(&4u32.to_le_bytes());
        buf[76..80].copy_from_slice(&5u32.to_le_bytes());

        // .text payload at 128
        buf[128..132].copy_from_slice(&[0x01, 0x02, 0x03, 0x04]);

        // .strtab at 136: "\0g_val\0main\0_end\0_estack\0"
        let strtab = b"\0g_val\0main\0_end\0_estack\0";
        buf[136..136 + strtab.len()].copy_from_slice(strtab);

        // .shstrtab at 168: "\0.text\0.bss\0.symtab\0.strtab\0.shstrtab\0"
        let shstr = b"\0.text\0.bss\0.symtab\0.strtab\0.shstrtab\0";
        buf[168..168 + shstr.len()].copy_from_slice(shstr);

        // .symtab at 208 (3 symbols * 16 = 48 bytes):
        // sym 0: g_val (STT_OBJECT, 0x2000_0000, size 4, shndx 2)
        buf[208..212].copy_from_slice(&1u32.to_le_bytes());
        buf[212..216].copy_from_slice(&0x2000_0000u32.to_le_bytes());
        buf[216..220].copy_from_slice(&4u32.to_le_bytes());
        buf[220] = (1 << 4) | STT_OBJECT;
        buf[222..224].copy_from_slice(&2u16.to_le_bytes());
        // sym 1: main (STT_FUNC, 0x0800_0001 Thumb, size 4, shndx 1)
        buf[224..228].copy_from_slice(&7u32.to_le_bytes());
        buf[228..232].copy_from_slice(&0x0800_0001u32.to_le_bytes());
        buf[232..236].copy_from_slice(&4u32.to_le_bytes());
        buf[236] = (1 << 4) | STT_FUNC;
        buf[238..240].copy_from_slice(&1u16.to_le_bytes());
        // sym 2: _end at 0x2000_0010, sym 3: _estack at 0x2000_1000
        // put symtab at offset 456 instead? No, let's place 4 symbols at 448 (64 bytes, 448+64=512).
        let sym_off = 448;
        let sym_data: [(u32, u32, u32, u8, u16); 4] = [
            (1, 0x2000_0000, 4, (1 << 4) | STT_OBJECT, 2),
            (7, 0x0800_0001, 4, (1 << 4) | STT_FUNC, 1),
            (12, 0x2000_0010, 0, (1 << 4) | STT_NOTYPE, 2),
            (17, 0x2000_1000, 0, (1 << 4) | STT_NOTYPE, SHN_ABS),
        ];
        for (idx, (nm, val, sz, info, shndx)) in sym_data.into_iter().enumerate() {
            let o = sym_off + idx * 16;
            buf[o..o + 4].copy_from_slice(&nm.to_le_bytes());
            buf[o + 4..o + 8].copy_from_slice(&val.to_le_bytes());
            buf[o + 8..o + 12].copy_from_slice(&sz.to_le_bytes());
            buf[o + 12] = info;
            buf[o + 14..o + 16].copy_from_slice(&shndx.to_le_bytes());
        }

        // Section headers at 256 (5 * 40 = 200 -> 456; oops collides with 448, resize buf!)
        buf.resize(600, 0);
        // Move symtab to 500
        let sym_off = 500;
        for (idx, (nm, val, sz, info, shndx)) in sym_data.into_iter().enumerate() {
            let o = sym_off + idx * 16;
            buf[o..o + 4].copy_from_slice(&nm.to_le_bytes());
            buf[o + 4..o + 8].copy_from_slice(&val.to_le_bytes());
            buf[o + 8..o + 12].copy_from_slice(&sz.to_le_bytes());
            buf[o + 12] = info;
            buf[o + 14..o + 16].copy_from_slice(&shndx.to_le_bytes());
        }
        // shnum = 6: null, .text, .bss, .symtab, .strtab, .shstrtab
        buf[48..50].copy_from_slice(&6u16.to_le_bytes());
        buf[50..52].copy_from_slice(&5u16.to_le_bytes());

        let mut write_sh = |idx: usize,
                            name: u32,
                            ty: u32,
                            flags: u32,
                            addr: u32,
                            off: u32,
                            size: u32,
                            link: u32,
                            entsize: u32| {
            let o = 256 + idx * 40;
            buf[o..o + 4].copy_from_slice(&name.to_le_bytes());
            buf[o + 4..o + 8].copy_from_slice(&ty.to_le_bytes());
            buf[o + 8..o + 12].copy_from_slice(&flags.to_le_bytes());
            buf[o + 12..o + 16].copy_from_slice(&addr.to_le_bytes());
            buf[o + 16..o + 20].copy_from_slice(&off.to_le_bytes());
            buf[o + 20..o + 24].copy_from_slice(&size.to_le_bytes());
            buf[o + 24..o + 28].copy_from_slice(&link.to_le_bytes());
            buf[o + 36..o + 40].copy_from_slice(&entsize.to_le_bytes());
        };
        write_sh(1, 1, SHT_PROGBITS, 6, 0x0800_0000, 128, 4, 0, 0);
        write_sh(2, 7, SHT_NOBITS, 3, 0x2000_0000, 132, 16, 0, 0);
        write_sh(3, 12, SHT_SYMTAB, 0, 0, sym_off as u32, 64, 4, 16);
        write_sh(4, 20, SHT_STRTAB, 0, 0, 136, strtab.len() as u32, 0, 0);
        write_sh(5, 28, SHT_STRTAB, 0, 0, 168, shstr.len() as u32, 0, 0);
        buf
    }

    #[test]
    fn parses_symbols_sections_and_probe_rs_summary() {
        let elf = build_minimal_arm_elf();
        let syms = parse_elf_symbols(&elf).unwrap();
        assert!(syms.warnings.is_empty());
        assert_eq!(syms.symbols.len(), 1);
        assert_eq!(syms.symbols[0].name, "g_val");
        assert_eq!(syms.symbols[0].address, 0x2000_0000);
        assert_eq!(syms.functions.len(), 1);
        assert_eq!(syms.functions[0].name, "main");
        assert_eq!(syms.functions[0].address, 0x0800_0000);

        let secs = parse_elf_sections(&elf).unwrap();
        assert_eq!(secs.sections[1].name, ".text");
        assert_eq!(secs.runtime_regions.as_ref().unwrap()[0].start, 0x2000_0010);
        assert_eq!(secs.runtime_regions.as_ref().unwrap()[0].end, 0x2000_1000);

        let summary = probe_rs_parse_elf(&elf).unwrap();
        assert_eq!(summary.ram, vec![(0x2000_0000, 0x2000_0010)]);
        assert_eq!(summary.heap_stack, Some((0x2000_0010, 0x2000_1000)));
        assert_eq!(summary.flash, vec![(0x0800_0000, 128, 4)]);
    }

    #[test]
    fn preserves_symtab_order_for_same_address_functions() {
        let mut elf = build_minimal_arm_elf();
        // Replace .strtab (offset 136) and .symtab (offset 500) with two aliases at 0x0800_0000.
        let strtab = b"\0Default_Handler\0NMI_Handler\0";
        elf[136..136 + strtab.len()].copy_from_slice(strtab);
        let sym_off = 500;
        let entries: [(u32, u32, u32, u8, u16); 2] = [
            (1, 0x0800_0001, 4, (1 << 4) | STT_FUNC, 1),
            (17, 0x0800_0001, 4, (1 << 4) | STT_FUNC, 1),
        ];
        for (idx, (nm, val, sz, info, shndx)) in entries.into_iter().enumerate() {
            let o = sym_off + idx * 16;
            elf[o..o + 4].copy_from_slice(&nm.to_le_bytes());
            elf[o + 4..o + 8].copy_from_slice(&val.to_le_bytes());
            elf[o + 8..o + 12].copy_from_slice(&sz.to_le_bytes());
            elf[o + 12] = info;
            elf[o + 14..o + 16].copy_from_slice(&shndx.to_le_bytes());
        }
        // Update .symtab sh_size (entry 3 at 256 + 3*40 = 376, size at +20) and .strtab sh_size (entry 4 at 416).
        elf[376 + 20..376 + 24].copy_from_slice(&32u32.to_le_bytes());
        elf[416 + 20..416 + 24].copy_from_slice(&(strtab.len() as u32).to_le_bytes());

        let parsed = parse_elf_symbols(&elf).unwrap();
        let names: Vec<&str> = parsed.functions.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, vec!["Default_Handler", "NMI_Handler"]);
    }

    #[test]
    fn parses_riscv_ch32v_and_preserves_e_flags_in_segment_elf() {
        let mut elf = build_minimal_arm_elf();
        // Switch header to EM_RISCV with EF_RISCV_RVC | EF_RISCV_RVE (0x11)
        elf[18..20].copy_from_slice(&EM_RISCV.to_le_bytes());
        elf[36..40].copy_from_slice(&0x0000_0011u32.to_le_bytes());
        // Relocate PT_LOAD and .text to 0x0000_0000 (CH32V flash alias)
        elf[60..64].copy_from_slice(&0x0000_0000u32.to_le_bytes());
        elf[64..68].copy_from_slice(&0x0000_0000u32.to_le_bytes());
        elf[256 + 40 + 12..256 + 40 + 16].copy_from_slice(&0x0000_0000u32.to_le_bytes());
        // Replace .strtab with CH32V symbols: $x, g_small, main, _end, _eusrstack
        elf.resize(700, 0);
        let str_off = 600usize;
        let strtab = b"\0$x\0g_small\0main\0_end\0_eusrstack\0";
        elf[str_off..str_off + strtab.len()].copy_from_slice(strtab);
        elf[416 + 16..416 + 20].copy_from_slice(&(str_off as u32).to_le_bytes());
        elf[416 + 20..416 + 24].copy_from_slice(&(strtab.len() as u32).to_le_bytes());
        // Write 5 symbols at offset 500 (5 * 16 = 80 bytes, fits inside 600)
        let sym_off = 500;
        let entries: [(u32, u32, u32, u8, u16); 5] = [
            (1, 0x0000_0000, 0, STT_NOTYPE, 1),            // $x mapping symbol
            (4, 0x2000_0000, 4, (1 << 4) | STT_OBJECT, 2), // g_small
            (12, 0x0000_0102, 8, (1 << 4) | STT_FUNC, 1),  // main (RV32C 2-byte aligned)
            (17, 0x2000_0010, 0, (1 << 4) | STT_NOTYPE, 2), // _end
            (22, 0x2000_0800, 0, (1 << 4) | STT_NOTYPE, SHN_ABS), // _eusrstack
        ];
        for (idx, (nm, val, sz, info, shndx)) in entries.into_iter().enumerate() {
            let o = sym_off + idx * 16;
            elf[o..o + 4].copy_from_slice(&nm.to_le_bytes());
            elf[o + 4..o + 8].copy_from_slice(&val.to_le_bytes());
            elf[o + 8..o + 12].copy_from_slice(&sz.to_le_bytes());
            elf[o + 12] = info;
            elf[o + 14..o + 16].copy_from_slice(&shndx.to_le_bytes());
        }
        elf[376 + 20..376 + 24].copy_from_slice(&80u32.to_le_bytes());

        let syms = parse_elf_symbols(&elf).unwrap();
        assert!(syms.warnings.is_empty());
        assert_eq!(syms.symbols.len(), 1);
        assert_eq!(syms.symbols[0].name, "g_small");
        assert_eq!(syms.functions.len(), 1);
        assert_eq!(syms.functions[0].name, "main");
        assert_eq!(syms.functions[0].address, 0x0000_0102);

        let secs = parse_elf_sections(&elf).unwrap();
        let regions = secs.runtime_regions.as_ref().unwrap();
        assert_eq!(regions[0].start, 0x2000_0010);
        assert_eq!(regions[0].end, 0x2000_0800);

        let plan = inspect_elf_load_tables(
            &elf[..52],
            &elf[52..84],
            Some(&elf[256..256 + 6 * 40]),
            elf.len() as u64,
            0,
            ElfLoadMode::Gdb,
        )
        .unwrap();
        assert_eq!(plan.machine, EM_RISCV);
        assert_eq!(plan.flags, 0x11);
        let tables = build_segment_elf_tables(&SegmentElfSpec {
            machine: plan.machine,
            entry: plan.entry,
            flags: plan.flags,
            segments: plan
                .segments
                .iter()
                .map(|s| SegmentElfEntry {
                    file_offset: s.file_offset,
                    load_addr: s.load_addr,
                    size: s.size,
                    flags: s.flags,
                })
                .collect(),
        })
        .unwrap();
        assert_eq!(
            u16::from_le_bytes(tables.prefix[18..20].try_into().unwrap()),
            EM_RISCV
        );
        assert_eq!(
            u32::from_le_bytes(tables.prefix[36..40].try_into().unwrap()),
            0x11
        );

        // probe-rs remains Cortex-M ARM-only
        assert!(probe_rs_parse_elf(&elf).is_err());
        assert!(probe_rs_load_segments(&elf).is_err());
    }

    #[test]
    fn parses_xtensa_esp32_preserves_odd_func_address_and_heap_range() {
        let mut elf = build_minimal_arm_elf();
        elf[18..20].copy_from_slice(&EM_XTENSA.to_le_bytes());
        elf[36..40].copy_from_slice(&0x0000_0300u32.to_le_bytes());
        // Relocate PT_LOAD & .text to 0x4008_0000 (IRAM), .bss to 0x3fcb_0000 (DRAM)
        elf[60..64].copy_from_slice(&0x4008_0000u32.to_le_bytes());
        elf[64..68].copy_from_slice(&0x4008_0000u32.to_le_bytes());
        elf[256 + 40 + 12..256 + 40 + 16].copy_from_slice(&0x4008_0000u32.to_le_bytes());
        elf[256 + 80 + 12..256 + 80 + 16].copy_from_slice(&0x3fcb_0000u32.to_le_bytes());
        // ESP-IDF .strtab (place at offset 580 after extending buf so there is plenty of space)
        elf.resize(700, 0);
        let str_off = 600usize;
        let strtab = b"\0g_esp\0xt_odd\0_heap_start\0_heap_end\0";
        elf[str_off..str_off + strtab.len()].copy_from_slice(strtab);
        elf[416 + 16..416 + 20].copy_from_slice(&(str_off as u32).to_le_bytes());
        elf[416 + 20..416 + 24].copy_from_slice(&(strtab.len() as u32).to_le_bytes());

        let sym_off = 500usize;
        let entries: [(u32, u32, u32, u8, u16); 4] = [
            (1, 0x3fcb_0000, 4, (1 << 4) | STT_OBJECT, 2),  // g_esp
            (7, 0x4008_0003, 12, (1 << 4) | STT_FUNC, 1),   // xt_odd (odd 24-bit instruction addr)
            (14, 0x3fcb_0010, 0, (1 << 4) | STT_NOTYPE, 2), // _heap_start
            (26, 0x3fce_0000, 0, (1 << 4) | STT_NOTYPE, SHN_ABS), // _heap_end
        ];
        for (idx, (nm, val, sz, info, shndx)) in entries.into_iter().enumerate() {
            let o = sym_off + idx * 16;
            elf[o..o + 4].copy_from_slice(&nm.to_le_bytes());
            elf[o + 4..o + 8].copy_from_slice(&val.to_le_bytes());
            elf[o + 8..o + 12].copy_from_slice(&sz.to_le_bytes());
            elf[o + 12] = info;
            elf[o + 14..o + 16].copy_from_slice(&shndx.to_le_bytes());
        }
        elf[376 + 20..376 + 24].copy_from_slice(&64u32.to_le_bytes());

        let syms = parse_elf_symbols(&elf).unwrap();
        assert!(syms.warnings.is_empty());
        assert_eq!(syms.functions.len(), 1);
        assert_eq!(syms.functions[0].name, "xt_odd");
        assert_eq!(syms.functions[0].address, 0x4008_0003);

        let secs = parse_elf_sections(&elf).unwrap();
        let regions = secs.runtime_regions.as_ref().unwrap();
        assert_eq!(regions[0].start, 0x3fcb_0010);
        assert_eq!(regions[0].end, 0x3fce_0000);

        let plan = inspect_elf_load_tables(
            &elf[..52],
            &elf[52..84],
            Some(&elf[256..256 + 6 * 40]),
            elf.len() as u64,
            0,
            ElfLoadMode::Openocd,
        )
        .unwrap();
        assert_eq!(plan.machine, EM_XTENSA);
        assert_eq!(plan.flags, 0x300);
        assert!(probe_rs_load_segments(&elf).is_err());
    }

    #[test]
    fn warns_and_rejects_unsupported_elf32_machine() {
        let mut elf = build_minimal_arm_elf();
        elf[18..20].copy_from_slice(&elf::EM_386.to_le_bytes());
        let syms = parse_elf_symbols(&elf).unwrap();
        assert_eq!(syms.warnings.len(), 1);
        assert!(syms.warnings[0].contains("e_machine=0x3"));
        let err = inspect_elf_load_tables(
            &elf[..52],
            &elf[52..84],
            None,
            elf.len() as u64,
            0,
            ElfLoadMode::Validate,
        )
        .unwrap_err();
        assert!(err.message.contains("ARM, RISC-V, or Xtensa"));
    }
}
