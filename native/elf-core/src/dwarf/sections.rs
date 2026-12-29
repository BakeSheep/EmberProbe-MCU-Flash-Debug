//! ELF debug section extraction, bounded zlib/zstd decompression, and bounded
//! DWARF abbreviation scanning backed by `object`, `flate2`, `ruzstd`, and `gimli`.

use std::borrow::Cow;
use std::collections::HashMap;
use std::io::Read;

use flate2::read::ZlibDecoder;
use gimli::{
    Abbreviations, DebugAbbrev, DebugAbbrevOffset, EndianSlice, LittleEndian as GimliLE, Reader,
};
use object::LittleEndian as LE;
use object::elf::{CompressionHeader32, ELFCOMPRESS_ZLIB, ELFCOMPRESS_ZSTD, SHF_COMPRESSED};
use ruzstd::decoding::StreamingDecoder;

use serde::Serialize;

use super::model::{DEFAULT_MAX_SECTION_BYTES, Diagnostic, DwarfError, append_diagnostic};
use crate::elf::{
    SectionEntry, read_elf32_header, read_pod, read_section_entries, read_section_names,
};

pub const MAX_DWARF_SECTION_BYTES: usize = DEFAULT_MAX_SECTION_BYTES;
pub const MAX_ABBREVIATIONS: usize = 100_000;
pub const MAX_ATTRS_PER_ABBREV: usize = 1_000;

const REQUIRED_DWARF_SECTIONS: [&str; 7] = [
    ".debug_info",
    ".debug_abbrev",
    ".debug_str",
    ".debug_line_str",
    ".debug_str_offsets",
    ".debug_types",
    ".debug_addr",
];

#[derive(Debug, Clone)]
pub struct SectionBudget {
    pub decoded: usize,
    pub max: usize,
}

impl Default for SectionBudget {
    fn default() -> Self {
        Self {
            decoded: 0,
            max: MAX_DWARF_SECTION_BYTES,
        }
    }
}

#[derive(Debug, Clone)]
pub struct AbbrevBudget {
    pub abbrevs: usize,
    pub attrs: usize,
    pub max_abbrevs: usize,
    pub max_attrs: usize,
}

#[derive(Debug, Clone)]
pub struct DebugSection<'a> {
    pub data: Cow<'a, [u8]>,
}

/// Validates RFC 8878 standard zstd frame header and returns `(header_end, window_size, content_size, checksum_size)`.
fn zstd_frame_header(
    payload: &[u8],
    offset: usize,
) -> Result<(usize, u128, Option<u128>, usize), DwarfError> {
    if offset + 5 > payload.len() {
        return Err(DwarfError::other(
            "DWARF_SECTION_INVALID",
            "Truncated zstd DWARF frame header",
        ));
    }
    if &payload[offset..offset + 4] != b"\x28\xb5\x2f\xfd" {
        return Err(DwarfError::other(
            "DWARF_SECTION_INVALID",
            "Invalid zstd DWARF frame magic",
        ));
    }
    let flags = payload[offset + 4];
    if (flags & 0x08) != 0 {
        return Err(DwarfError::other(
            "DWARF_SECTION_INVALID",
            "Invalid zstd DWARF frame descriptor",
        ));
    }
    let single_segment = (flags & 0x20) != 0;
    let content_size_flag = flags >> 6;
    let dict_flag = flags & 0x03;
    let dict_bytes = [0usize, 1, 2, 4][usize::from(dict_flag)];
    let content_bytes = if single_segment && content_size_flag == 0 {
        1usize
    } else {
        [0usize, 2, 4, 8][usize::from(content_size_flag)]
    };

    let mut p = offset + 5;
    let mut window_descriptor: Option<u8> = None;
    if !single_segment {
        if p >= payload.len() {
            return Err(DwarfError::other(
                "DWARF_SECTION_INVALID",
                "Truncated zstd DWARF window descriptor",
            ));
        }
        window_descriptor = Some(payload[p]);
        p += 1;
    }
    if p + dict_bytes + content_bytes > payload.len() {
        return Err(DwarfError::other(
            "DWARF_SECTION_INVALID",
            "Truncated zstd DWARF frame header",
        ));
    }
    p += dict_bytes;

    let content_size = match content_bytes {
        0 => None,
        1 => Some(u128::from(payload[p])),
        2 => Some(u128::from(u16::from_le_bytes([payload[p], payload[p + 1]])) + 256),
        4 => Some(u128::from(u32::from_le_bytes([
            payload[p],
            payload[p + 1],
            payload[p + 2],
            payload[p + 3],
        ]))),
        8 => Some(u128::from(u64::from_le_bytes([
            payload[p],
            payload[p + 1],
            payload[p + 2],
            payload[p + 3],
            payload[p + 4],
            payload[p + 5],
            payload[p + 6],
            payload[p + 7],
        ]))),
        _ => unreachable!(),
    };
    p += content_bytes;

    let window_size = if let Some(wd) = window_descriptor {
        let exponent = u32::from(wd >> 3);
        let mantissa = u128::from(wd & 0x07);
        let base: u128 = 1u128 << (10 + exponent);
        base + (base >> 3) * mantissa
    } else {
        content_size.unwrap_or(0)
    };

    let checksum_size = if (flags & 0x04) != 0 { 4 } else { 0 };
    Ok((p, window_size, content_size, checksum_size))
}

/// Walks block headers to isolate the exact byte range of one standard zstd frame.
fn zstd_frame_end(payload: &[u8], start: usize, checksum_size: usize) -> Result<usize, DwarfError> {
    let mut p = start;
    loop {
        if p + 3 > payload.len() {
            return Err(DwarfError::other(
                "DWARF_SECTION_INVALID",
                "Truncated zstd DWARF block header",
            ));
        }
        let block = u32::from(payload[p])
            | (u32::from(payload[p + 1]) << 8)
            | (u32::from(payload[p + 2]) << 16);
        p += 3;
        let last = (block & 1) != 0;
        let block_type = (block >> 1) & 3;
        if block_type == 3 {
            return Err(DwarfError::other(
                "DWARF_SECTION_INVALID",
                "Invalid zstd DWARF block type",
            ));
        }
        let encoded_len = if block_type == 1 {
            1usize
        } else {
            (block >> 3) as usize
        };
        if encoded_len > payload.len().saturating_sub(p) {
            return Err(DwarfError::other(
                "DWARF_SECTION_INVALID",
                "Truncated zstd DWARF block payload",
            ));
        }
        p += encoded_len;
        if last {
            break;
        }
    }
    if checksum_size > payload.len().saturating_sub(p) {
        return Err(DwarfError::other(
            "DWARF_SECTION_INVALID",
            "Truncated zstd DWARF frame checksum",
        ));
    }
    Ok(p + checksum_size)
}

/// Decompresses a zstd-encoded DWARF section frame-by-frame with strict pre-decode
/// window, content-size, and streaming output bounds.
pub fn decompress_zstd_bounded(
    payload: &[u8],
    output_limit: usize,
    window_limit: usize,
) -> Result<Vec<u8>, DwarfError> {
    if payload.is_empty() {
        return Err(DwarfError::other(
            "DWARF_SECTION_INVALID",
            "Truncated zstd DWARF frame header",
        ));
    }
    let mut out: Vec<u8> = Vec::new();
    let mut offset: usize = 0;

    while offset < payload.len() {
        if offset + 4 > payload.len() {
            return Err(DwarfError::other(
                "DWARF_SECTION_INVALID",
                "Truncated zstd DWARF frame header",
            ));
        }
        let magic = u32::from_le_bytes([
            payload[offset],
            payload[offset + 1],
            payload[offset + 2],
            payload[offset + 3],
        ]);
        // Skippable frames: 0x184D2A50..=0x184D2A5F
        if (0x184d_2a50..=0x184d_2a5f).contains(&magic) {
            if offset + 8 > payload.len() {
                return Err(DwarfError::other(
                    "DWARF_SECTION_INVALID",
                    "Truncated zstd DWARF skippable frame",
                ));
            }
            let skip_len = u32::from_le_bytes([
                payload[offset + 4],
                payload[offset + 5],
                payload[offset + 6],
                payload[offset + 7],
            ]) as usize;
            offset += 8;
            if skip_len > payload.len().saturating_sub(offset) {
                return Err(DwarfError::other(
                    "DWARF_SECTION_INVALID",
                    "Truncated zstd DWARF skippable frame",
                ));
            }
            offset += skip_len;
            continue;
        }

        let (header_end, window_size, content_size, checksum_size) =
            zstd_frame_header(payload, offset)?;
        if window_size > window_limit as u128 {
            return Err(DwarfError::budget("DWARF zstd window budget exceeded"));
        }
        let remaining = output_limit.saturating_sub(out.len());
        if let Some(cs) = content_size {
            if cs > remaining as u128 {
                return Err(DwarfError::budget(
                    "DWARF zstd content size budget exceeded",
                ));
            }
        }
        let frame_end = zstd_frame_end(payload, header_end, checksum_size)?;
        let frame_slice = &payload[offset..frame_end];

        let mut decoder = StreamingDecoder::new(frame_slice).map_err(|e| {
            DwarfError::other(
                "DWARF_SECTION_INVALID",
                format!("Invalid zstd DWARF frame: {e}"),
            )
        })?;
        let mut buf = [0u8; 16_384];
        loop {
            let n = decoder.read(&mut buf).map_err(|e| {
                DwarfError::other(
                    "DWARF_SECTION_INVALID",
                    format!("Invalid zstd DWARF payload: {e}"),
                )
            })?;
            if n == 0 {
                break;
            }
            if out.len().saturating_add(n) > output_limit {
                return Err(DwarfError::budget("DWARF zstd output budget exceeded"));
            }
            out.extend_from_slice(&buf[..n]);
        }

        offset = frame_end;
    }

    Ok(out)
}

fn inflate_zlib_bounded(payload: &[u8], limit: usize) -> Result<Vec<u8>, DwarfError> {
    let mut decoder = ZlibDecoder::new(payload);
    let mut out = Vec::new();
    let mut buf = [0u8; 16_384];
    loop {
        let n = decoder.read(&mut buf).map_err(|e| {
            DwarfError::other(
                "DWARF_SECTION_INVALID",
                format!("Invalid zlib DWARF payload: {e}"),
            )
        })?;
        if n == 0 {
            break;
        }
        if out.len().saturating_add(n) > limit {
            return Err(DwarfError::budget(
                "DWARF decompressed section budget exceeded",
            ));
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

/// Extracts and optionally decompresses one ELF debug section, borrowing uncompressed
/// slices directly from `buf` (`Cow::Borrowed`) and allocating only for compressed sections.
pub fn debug_section_data_cow<'a>(
    buf: &'a [u8],
    offset: usize,
    size: usize,
    flags: u32,
    name: &str,
    shared: &mut SectionBudget,
) -> Result<Cow<'a, [u8]>, DwarfError> {
    if offset > buf.len() || size > buf.len() - offset {
        return Err(DwarfError::other(
            "DWARF_SECTION_INVALID",
            format!("Truncated DWARF section: {name}"),
        ));
    }
    let raw = &buf[offset..offset + size];
    let mut data: Option<Vec<u8>> = None;
    let window_limit = shared.max.min(MAX_DWARF_SECTION_BYTES);
    let remaining = shared
        .max
        .saturating_sub(shared.decoded)
        .min(MAX_DWARF_SECTION_BYTES);

    if (flags & SHF_COMPRESSED) != 0 {
        if raw.len() < 12 {
            return Err(DwarfError::other(
                "DWARF_SECTION_INVALID",
                format!("Truncated compressed DWARF header: {name}"),
            ));
        }
        let chdr = read_pod::<CompressionHeader32<LE>>(raw, 0).ok_or_else(|| {
            DwarfError::other(
                "DWARF_SECTION_INVALID",
                format!("Truncated compressed DWARF header: {name}"),
            )
        })?;
        let ch_type = chdr.ch_type.get(LE);
        let expected_size = chdr.ch_size.get(LE) as usize;
        if expected_size > remaining {
            return Err(DwarfError::budget(
                "DWARF decompressed section budget exceeded",
            ));
        }
        let payload = &raw[12..];
        let decoded = match ch_type {
            ELFCOMPRESS_ZLIB => inflate_zlib_bounded(payload, remaining)?,
            ELFCOMPRESS_ZSTD => decompress_zstd_bounded(payload, remaining, window_limit)?,
            other => {
                return Err(DwarfError::other(
                    "DWARF_UNSUPPORTED",
                    format!("Unsupported DWARF compression type {other}: {name}"),
                ));
            }
        };
        if decoded.len() != expected_size {
            return Err(DwarfError::other(
                "DWARF_SECTION_INVALID",
                format!("Decompressed DWARF section size mismatch: {name}"),
            ));
        }
        data = Some(decoded);
    } else if name.starts_with(".zdebug_") && raw.len() >= 4 && &raw[..4] == b"ZLIB" {
        if raw.len() < 12 {
            return Err(DwarfError::other(
                "DWARF_SECTION_INVALID",
                format!("Truncated legacy compressed DWARF header: {name}"),
            ));
        }
        let expected_u64 = u64::from_be_bytes([
            raw[4], raw[5], raw[6], raw[7], raw[8], raw[9], raw[10], raw[11],
        ]);
        if expected_u64 > remaining as u64 {
            return Err(DwarfError::budget(
                "DWARF decompressed section budget exceeded",
            ));
        }
        let expected_size = expected_u64 as usize;
        let decoded = inflate_zlib_bounded(&raw[12..], remaining)?;
        if decoded.len() != expected_size {
            return Err(DwarfError::other(
                "DWARF_SECTION_INVALID",
                format!("Decompressed DWARF section size mismatch: {name}"),
            ));
        }
        data = Some(decoded);
    }

    if let Some(decoded) = data {
        shared.decoded = shared.decoded.saturating_add(decoded.len());
        if shared.decoded > shared.max {
            return Err(DwarfError::budget(
                "DWARF decompressed section budget exceeded",
            ));
        }
        Ok(Cow::Owned(decoded))
    } else {
        Ok(Cow::Borrowed(raw))
    }
}

/// Extracts and optionally decompresses one ELF debug section, enforcing per-section and
/// shared decompression budgets. Matches `src/dwarf/binary.js::debugSectionData`.
pub fn debug_section_data(
    buf: &[u8],
    offset: usize,
    size: usize,
    flags: u32,
    name: &str,
    shared: &mut SectionBudget,
) -> Result<Vec<u8>, DwarfError> {
    debug_section_data_cow(buf, offset, size, flags, name, shared).map(Cow::into_owned)
}

/// Reads and normalizes required DWARF sections from an ELF32 LE buffer.
pub fn read_debug_sections<'a>(
    elf: &'a [u8],
    diagnostics: &mut Vec<Diagnostic>,
    shared: &mut SectionBudget,
) -> Result<HashMap<String, DebugSection<'a>>, DwarfError> {
    let header = match read_elf32_header(elf) {
        Ok(h) => h,
        Err(e) => {
            append_diagnostic(
                diagnostics,
                Diagnostic::simple("DWARF_INVALID_ELF", "sections", e.message),
            )?;
            return Ok(HashMap::new());
        }
    };
    let entries: Vec<SectionEntry> = match read_section_entries(elf, &header) {
        Ok(e) => e,
        Err(e) => {
            append_diagnostic(
                diagnostics,
                Diagnostic::simple("DWARF_INVALID_ELF", "sections", e.message),
            )?;
            return Ok(HashMap::new());
        }
    };
    let names = read_section_names(elf, &entries, header.shstrndx);
    let mut sections: HashMap<String, DebugSection<'a>> = HashMap::new();

    for (entry, original_name) in entries.iter().zip(names.into_iter()) {
        if !original_name.starts_with(".debug_") && !original_name.starts_with(".zdebug_") {
            continue;
        }
        let normalized = if let Some(rest) = original_name.strip_prefix(".zdebug_") {
            format!(".debug_{rest}")
        } else {
            original_name.clone()
        };
        let normalized = normalized
            .strip_suffix(".dwo")
            .unwrap_or(&normalized)
            .to_string();
        if !REQUIRED_DWARF_SECTIONS.contains(&normalized.as_str()) {
            continue;
        }
        match debug_section_data_cow(
            elf,
            entry.offset as usize,
            entry.size as usize,
            entry.flags,
            &original_name,
            shared,
        ) {
            Ok(data) => {
                if (normalized == ".debug_info" || normalized == ".debug_types")
                    && let Some(prev) = sections.get_mut(&normalized)
                {
                    prev.data.to_mut().extend_from_slice(&data);
                } else {
                    sections.insert(normalized, DebugSection { data });
                }
            }
            Err(err) if err.code == "DWARF_BUDGET_EXCEEDED" => return Err(err),
            Err(err) => {
                let code = if err.code == "DWARF_UNSUPPORTED"
                    || err.message.to_ascii_lowercase().contains("unsupported")
                {
                    "DWARF_UNSUPPORTED"
                } else {
                    "DWARF_SECTION_INVALID"
                };
                append_diagnostic(
                    diagnostics,
                    Diagnostic::simple(code, "sections", err.message).with_section(original_name),
                )?;
            }
        }
    }

    Ok(sections)
}

/// Validates and bounds an abbreviation table at `offset` BEFORE handing the slice to
/// `gimli::Abbreviations::parse`, enforcing per-call and global abbreviation/attribute caps.
pub fn parse_abbreviations_bounded(
    abbrev_bytes: &[u8],
    offset: usize,
    global_budget: Option<&mut AbbrevBudget>,
) -> Result<Abbreviations, DwarfError> {
    if offset > abbrev_bytes.len() {
        return Err(DwarfError::other(
            "DWARF_CU_INVALID",
            "Truncated DWARF abbreviation table",
        ));
    }

    // Pull-based pre-scan using `gimli::EndianSlice` LEB128 readers to enforce all budgets
    // before `gimli::Abbreviations::parse` allocates memory.
    let mut reader = EndianSlice::new(&abbrev_bytes[offset..], GimliLE);
    let mut local_abbrevs: usize = 0;
    let mut global = global_budget;

    loop {
        if reader.is_empty() {
            break;
        }
        let code = reader.read_uleb128().map_err(|_| {
            DwarfError::other("DWARF_CU_INVALID", "Truncated DWARF abbreviation table")
        })?;
        if code == 0 {
            break;
        }
        local_abbrevs += 1;
        if local_abbrevs > MAX_ABBREVIATIONS {
            return Err(DwarfError::budget("DWARF abbreviation budget exceeded"));
        }
        if let Some(ref mut g) = global {
            g.abbrevs += 1;
            if g.abbrevs > g.max_abbrevs {
                return Err(DwarfError::budget(
                    "DWARF global abbreviation budget exceeded",
                ));
            }
        }
        let _tag = reader.read_uleb128().map_err(|_| {
            DwarfError::other("DWARF_CU_INVALID", "Truncated DWARF abbreviation table")
        })?;
        let _has_children = reader.read_u8().map_err(|_| {
            DwarfError::other("DWARF_CU_INVALID", "Truncated DWARF abbreviation table")
        })?;

        let mut attr_count: usize = 0;
        loop {
            if reader.is_empty() {
                return Err(DwarfError::other(
                    "DWARF_CU_INVALID",
                    "Truncated DWARF abbreviation table",
                ));
            }
            let at = reader.read_uleb128().map_err(|_| {
                DwarfError::other("DWARF_CU_INVALID", "Truncated DWARF abbreviation table")
            })?;
            let form = reader.read_uleb128().map_err(|_| {
                DwarfError::other("DWARF_CU_INVALID", "Truncated DWARF abbreviation table")
            })?;
            if at == 0 && form == 0 {
                break;
            }
            if form == 0x21 {
                // DW_FORM_implicit_const carries an inline SLEB128 constant in .debug_abbrev.
                let _implicit = reader.read_sleb128().map_err(|_| {
                    DwarfError::other("DWARF_CU_INVALID", "Truncated DWARF abbreviation table")
                })?;
            }
            attr_count += 1;
            if attr_count > MAX_ATTRS_PER_ABBREV {
                return Err(DwarfError::budget(
                    "DWARF abbreviation attribute budget exceeded",
                ));
            }
            if let Some(ref mut g) = global {
                g.attrs += 1;
                if g.attrs > g.max_attrs {
                    return Err(DwarfError::budget("DWARF global attribute budget exceeded"));
                }
            }
        }
    }

    let debug_abbrev = DebugAbbrev::new(abbrev_bytes, GimliLE);
    debug_abbrev
        .abbreviations(DebugAbbrevOffset(offset))
        .map_err(|e| {
            DwarfError::other(
                "DWARF_CU_INVALID",
                format!("Truncated DWARF abbreviation table: {e}"),
            )
        })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AbbrevAttrInfo {
    pub at: u16,
    pub form: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub implicit: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AbbrevEntryInfo {
    pub code: u64,
    pub tag: u16,
    pub has_children: bool,
    pub attrs: Vec<AbbrevAttrInfo>,
}

/// Parses and returns a serializable summary of a DWARF abbreviation table (for `parseAbbrev` API parity).
pub fn parse_abbreviations_summary(
    abbrev_bytes: &[u8],
    offset: usize,
) -> Result<Vec<AbbrevEntryInfo>, DwarfError> {
    let abbrevs = parse_abbreviations_bounded(abbrev_bytes, offset, None)?;
    let mut out = Vec::new();
    let mut reader = EndianSlice::new(&abbrev_bytes[offset..], GimliLE);
    while !reader.is_empty() {
        let Ok(code) = reader.read_uleb128() else {
            break;
        };
        if code == 0 {
            break;
        }
        let _ = reader.read_uleb128();
        let _ = reader.read_u8();
        loop {
            let at = reader.read_uleb128().unwrap_or(0);
            let form = reader.read_uleb128().unwrap_or(0);
            if at == 0 && form == 0 {
                break;
            }
            if form == 0x21 {
                let _ = reader.read_sleb128();
            }
        }
        if let Some(ab) = abbrevs.get(code) {
            let attrs = ab
                .attributes()
                .iter()
                .map(|spec| AbbrevAttrInfo {
                    at: spec.name().0,
                    form: spec.form().0,
                    implicit: spec.implicit_const_value(),
                })
                .collect();
            out.push(AbbrevEntryInfo {
                code,
                tag: ab.tag().0,
                has_children: ab.has_children(),
                attrs,
            });
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex_bytes(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    fn zstd_section(ch_size: u32, frame: &[u8]) -> Vec<u8> {
        let mut sec = Vec::with_capacity(12 + frame.len());
        sec.extend_from_slice(&ELFCOMPRESS_ZSTD.to_le_bytes());
        sec.extend_from_slice(&ch_size.to_le_bytes());
        sec.extend_from_slice(&1u32.to_le_bytes());
        sec.extend_from_slice(frame);
        sec
    }

    #[test]
    fn zstd_decompression_and_bomb_protection() {
        let payload = hex_bytes("28b52ffd045879000044574152462d7a7374642d746573741a9e4eec");
        let skip = hex_bytes("502a4d1804000000deadbeef");

        let mut budget = SectionBudget::default();
        let sec = zstd_section(15, &payload);
        let decoded = debug_section_data(
            &sec,
            0,
            sec.len(),
            SHF_COMPRESSED,
            ".debug_info",
            &mut budget,
        )
        .unwrap();
        assert_eq!(decoded, b"DWARF-zstd-test");

        // Lying ch_size rejected
        let lying = zstd_section(4096, &payload);
        assert!(
            debug_section_data(
                &lying,
                0,
                lying.len(),
                SHF_COMPRESSED,
                ".debug_info",
                &mut SectionBudget::default()
            )
            .is_err()
        );

        // Skippable frames + multi-frame
        let mut multi = Vec::new();
        multi.extend_from_slice(&payload);
        multi.extend_from_slice(&skip);
        multi.extend_from_slice(&payload);
        multi.extend_from_slice(&skip);
        let sec_multi = zstd_section(30, &multi);
        let decoded_multi = debug_section_data(
            &sec_multi,
            0,
            sec_multi.len(),
            SHF_COMPRESSED,
            ".debug_info",
            &mut SectionBudget::default(),
        )
        .unwrap();
        assert_eq!(decoded_multi, b"DWARF-zstd-testDWARF-zstd-test");

        // 64 MiB window & exponent overflow rejected before decode
        let bad_frames = [
            hex_bytes("28b52ffda000000004010000"),
            hex_bytes("28b52ffd0080010000"),
            hex_bytes("28b52ffd00ff010000"),
            hex_bytes("28b52ffda0ffffffff"),
        ];
        for bad in &bad_frames {
            let mut combined = Vec::new();
            combined.extend_from_slice(&payload);
            combined.extend_from_slice(bad);
            let sec_bad = zstd_section(15, &combined);
            let err = debug_section_data(
                &sec_bad,
                0,
                sec_bad.len(),
                SHF_COMPRESSED,
                ".debug_info",
                &mut SectionBudget::default(),
            )
            .unwrap_err();
            assert_eq!(err.code, "DWARF_BUDGET_EXCEEDED");
        }
    }

    #[test]
    fn abbrev_table_enforces_attr_budget_and_truncation() {
        let make = |count: usize, terminated: bool| {
            let mut buf = vec![1u8, 17, 0];
            for _ in 0..count {
                buf.push(1);
                buf.push(1);
            }
            if terminated {
                buf.extend_from_slice(&[0, 0, 0]);
            }
            buf
        };
        let ok = parse_abbreviations_bounded(&make(1000, true), 0, None).unwrap();
        assert_eq!(ok.get(1).unwrap().attributes().len(), 1000);
        assert_eq!(
            parse_abbreviations_bounded(&make(1001, true), 0, None)
                .unwrap_err()
                .code,
            "DWARF_BUDGET_EXCEEDED"
        );
        assert!(parse_abbreviations_bounded(&make(1, false), 0, None).is_err());
    }
}
