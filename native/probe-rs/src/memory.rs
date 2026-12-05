use crate::passive::LiveMemory;
use anyhow::{Context, Result, ensure};
use probe_rs::{CoreStatus, MemoryInterface};
use serde::{Deserialize, Serialize};
pub const MAX_BYTES: usize = 4096;
pub const MAX_RANGES: usize = 64;
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Range {
    pub address: u64,
    pub count: usize,
}
pub struct Elf {
    pub bytes: Vec<u8>,
    pub ram: Vec<(u64, u64)>,
    pub heap_stack: Option<(u64, u64)>,
    pub flash: Vec<(u64, usize, usize)>,
}
fn word(data: &[u8], at: usize) -> Result<u32> {
    Ok(u32::from_le_bytes(
        data.get(at..at + 4).context("Truncated ELF")?.try_into()?,
    ))
}
fn half(data: &[u8], at: usize) -> Result<u16> {
    Ok(u16::from_le_bytes(
        data.get(at..at + 2).context("Truncated ELF")?.try_into()?,
    ))
}
fn conventional_ram(start: u64, end: u64) -> bool {
    (start >= 0x20000000 && end <= 0x40000000) || (start >= 0x10000000 && end <= 0x10080000)
}
// Newlib `_sbrk` allocates from `_end`/`end` up to `_estack`, beyond `._user_heap_stack`.
// Mirror `src/elfSymbols.js` `linkerHeapStackRange` and bind it to physical target RAM later.
fn linker_heap_stack_range(
    bytes: &[u8],
    sections: usize,
    stride: usize,
    count: usize,
    allocated: &[(u64, u64, u32)],
) -> Result<Option<(u64, u64)>> {
    let mut symtab = None;
    for index in 0..count {
        let at = sections + index * stride;
        if word(bytes, at + 4)? == 2 {
            symtab = Some((
                word(bytes, at + 16)? as usize,
                word(bytes, at + 20)? as usize,
                word(bytes, at + 24)? as usize,
                word(bytes, at + 36)? as usize,
            ));
            break;
        }
    }
    let Some((sym_off, sym_size, link, raw_entsize)) = symtab else {
        return Ok(None);
    };
    if link >= count {
        return Ok(None);
    }
    let str_at = sections + link * stride;
    let str_off = word(bytes, str_at + 16)? as usize;
    let str_size = word(bytes, str_at + 20)? as usize;
    if sym_off
        .checked_add(sym_size)
        .is_none_or(|end| end > bytes.len())
        || str_off
            .checked_add(str_size)
            .is_none_or(|end| end > bytes.len())
    {
        return Ok(None);
    }
    let entsize = if raw_entsize == 0 { 16 } else { raw_entsize };
    if entsize < 16 {
        return Ok(None);
    }
    let sym_count = (sym_size / entsize).min(200_000);
    let mut end_sym = None;
    let mut alt_end_sym = None;
    let mut estack_sym = None;
    for index in 0..sym_count {
        if end_sym.is_some() && alt_end_sym.is_some() && estack_sym.is_some() {
            break;
        }
        let off = sym_off + index * entsize;
        if half(bytes, off + 14)? == 0 {
            continue;
        }
        let name_rel = word(bytes, off)? as usize;
        if name_rel >= str_size {
            continue;
        }
        let name_start = str_off + name_rel;
        let name_limit = (str_off + str_size).min(name_start + 9);
        let slice = &bytes[name_start..name_limit];
        let Some(nul) = slice.iter().position(|&b| b == 0) else {
            continue;
        };
        match &slice[..nul] {
            b"_end" if end_sym.is_none() => end_sym = Some(word(bytes, off + 4)? as u64),
            b"end" if alt_end_sym.is_none() => alt_end_sym = Some(word(bytes, off + 4)? as u64),
            b"_estack" if estack_sym.is_none() => estack_sym = Some(word(bytes, off + 4)? as u64),
            _ => {}
        }
    }
    let (Some(start), Some(end)) = (end_sym.or(alt_end_sym), estack_sym) else {
        return Ok(None);
    };
    if end <= start || end - start > 0x100_0000 || !conventional_ram(start, end) {
        return Ok(None);
    }
    let anchored = allocated
        .iter()
        .any(|&(s, e, flags)| (flags & 3) == 3 && start >= s && start <= e);
    let overlaps_readonly = allocated
        .iter()
        .any(|&(s, e, flags)| (flags & 1) == 0 && s < end && e > start);
    if !anchored || overlaps_readonly {
        return Ok(None);
    }
    Ok(Some((start, end)))
}
pub fn parse_elf(bytes: Vec<u8>) -> Result<Elf> {
    let flash = elf_load_segments(&bytes)?;
    let (sections, stride, count) = elf_sections(&bytes)?;
    ensure!(count > 0, "ELF has no sections");
    let mut ram = Vec::new();
    let mut allocated = Vec::new();
    for index in 0..count {
        let at = sections + index * stride;
        let flags = word(&bytes, at + 8)?;
        let address = word(&bytes, at + 12)? as u64;
        let size = word(&bytes, at + 20)? as u64;
        let end = address + size;
        if flags & 2 != 0 && size > 0 {
            allocated.push((address, end, flags));
        }
        if flags & 3 == 3 && size > 0 && conventional_ram(address, end) {
            ram.push((address, end));
        }
    }
    ensure!(!ram.is_empty(), "No writable allocated SRAM sections");
    let heap_stack = linker_heap_stack_range(&bytes, sections, stride, count, &allocated)?;
    Ok(Elf {
        bytes,
        ram,
        heap_stack,
        flash,
    })
}
fn elf_sections(bytes: &[u8]) -> Result<(usize, usize, usize)> {
    let offset = word(bytes, 32)? as usize;
    let stride = half(bytes, 46)? as usize;
    let count = half(bytes, 48)? as usize;
    ensure!(
        (count == 0 && offset == 0)
            || (offset >= 52
                && stride >= 40
                && (1..=16384).contains(&count)
                && offset
                    .checked_add(stride * count)
                    .is_some_and(|end| end <= bytes.len())),
        "ELF section budget"
    );
    Ok((offset, stride, count))
}

pub(crate) fn elf_load_segments(bytes: &[u8]) -> Result<Vec<(u64, usize, usize)>> {
    ensure!(
        (52..=64 * 1024 * 1024).contains(&bytes.len()),
        "ELF byte budget"
    );
    ensure!(
        &bytes[..6] == b"\x7fELF\x01\x01" && half(bytes, 18)? == 40,
        "Expected ARM ELF32 LE"
    );
    let header = word(bytes, 28)? as usize;
    let stride = half(bytes, 42)? as usize;
    let count = half(bytes, 44)? as usize;
    ensure!(
        stride >= 32 && count <= 1024 && header + stride * count <= bytes.len(),
        "ELF segment budget"
    );
    let mut flash = Vec::new();
    let mut mappings = Vec::new();
    for index in 0..count {
        let at = header + index * stride;
        if word(bytes, at)? != 1 {
            continue;
        }
        let offset = word(bytes, at + 4)? as usize;
        let address = word(bytes, at + 12)? as u64;
        let size = word(bytes, at + 16)? as usize;
        ensure!(
            offset
                .checked_add(size)
                .is_some_and(|end| end <= bytes.len()),
            "Invalid ELF segment"
        );
        if size > 0 {
            flash.push((address, offset, size));
            mappings.push((word(bytes, at + 8)? as u64, offset, size));
        }
    }
    // A file-backed allocated section outside its load mapping has no verified LMA.
    // Such a section may still be loaded by GDB.
    let (sections, stride, count) = elf_sections(bytes)?;
    for index in 0..count {
        let at = sections + index * stride;
        let size = word(bytes, at + 20)? as usize;
        if size == 0 || word(bytes, at + 8)? & 2 == 0 || word(bytes, at + 4)? == 8 {
            continue;
        }
        let address = word(bytes, at + 12)? as u64;
        let offset = word(bytes, at + 16)? as usize;
        let covered = mappings.iter().any(|&(base, start, len)| {
            offset.checked_sub(start).is_some_and(|delta| {
                delta <= len && size <= len - delta && address == base + delta as u64
            })
        });
        if !covered {
            return Err(crate::flash::FlashError(
                "PROBE_RS_FLASH_ELF_UNMAPPED",
                format!("ELF section {index} at {address:#010x} is outside its PT_LOAD mapping"),
            )
            .into());
        }
    }
    Ok(flash)
}
// The ELF alone cannot authorize reads: require the selected target's physical memory map too.
pub fn bind_regions(elf: &mut Elf, ram: &[(u64, u64)], flash: &[(u64, u64)]) -> Result<()> {
    elf.ram
        .retain(|(start, end)| ram.iter().any(|(a, b)| start >= a && end <= b));
    elf.heap_stack = elf
        .heap_stack
        .filter(|(start, end)| ram.iter().any(|(a, b)| start >= a && end <= b));
    ensure!(
        !elf.ram.is_empty(),
        "ELF SRAM is outside the selected target"
    );
    // An ELF load segment can span neighbouring banks. Validate the whole segment
    // before admitting it, then verify each slice with its original file offset.
    let mut banks = flash.to_vec();
    banks.sort_unstable();
    let mut verified = Vec::new();
    for &(start, offset, size) in &elf.flash {
        let end = start + size as u64;
        let mut cursor = start;
        for &(base, limit) in &banks {
            if limit <= cursor || base >= end {
                continue;
            }
            ensure!(base <= cursor, "ELF Flash segment crosses unmapped memory");
            let next = limit.min(end);
            verified.push((
                cursor,
                offset + (cursor - start) as usize,
                (next - cursor) as usize,
            ));
            cursor = next;
            if cursor == end {
                break;
            }
        }
        ensure!(
            cursor == start || cursor == end,
            "ELF Flash segment crosses unmapped memory"
        );
    }
    elf.flash = verified;
    let total: usize = elf.flash.iter().map(|(_, _, size)| size).sum();
    ensure!(
        total > 0 && total <= 16 * 1024 * 1024,
        "ELF Flash verification budget (1 byte..16 MiB)"
    );
    Ok(())
}
pub fn validate_ranges(ranges: &[Range], ram: &[(u64, u64)]) -> Result<usize> {
    ensure!(ranges.len() <= MAX_RANGES, "Range count budget exceeded");
    let mut total = 0usize;
    for range in ranges {
        ensure!(
            range.count > 0 && range.count <= MAX_BYTES,
            "Read byte budget"
        );
        let end = range
            .address
            .checked_add(range.count as u64)
            .context("Address overflow")?;
        ensure!(
            ram.iter()
                .any(|(start, stop)| range.address >= *start && end <= *stop),
            "LIVE_ADDRESS_NOT_RAM"
        );
        total += range.count;
        ensure!(total <= MAX_BYTES, "Per-cycle byte budget exceeded");
    }
    Ok(total)
}
// Never widen ranges. Naturally aligned words use the library's widest read interface.
pub fn read(core: &mut dyn MemoryInterface, range: &Range, output: &mut [u8]) -> Result<()> {
    ensure!(output.len() == range.count, "Read output shape mismatch");
    if access_width(range.address, range.count) == 4 {
        let mut words = [0u32; MAX_BYTES / 4];
        core.read_32(range.address, &mut words[..range.count / 4])?;
        for (word, bytes) in words.iter().zip(output.chunks_exact_mut(4)) {
            bytes.copy_from_slice(&word.to_le_bytes());
        }
    } else if access_width(range.address, range.count) == 2 {
        let mut words = [0u16; MAX_BYTES / 2];
        core.read_16(range.address, &mut words[..range.count / 2])?;
        for (word, bytes) in words.iter().zip(output.chunks_exact_mut(2)) {
            bytes.copy_from_slice(&word.to_le_bytes());
        }
    } else {
        core.read_8(range.address, output)?;
    }
    Ok(())
}

fn access_width(address: u64, count: usize) -> usize {
    [4, 2]
        .into_iter()
        .find(|width| address % *width as u64 == 0 && count % width == 0)
        .unwrap_or(1)
}

pub(crate) fn write_bytes(core: &mut dyn MemoryInterface, address: u64, data: &[u8]) -> Result<()> {
    match access_width(address, data.len()) {
        4 => {
            let words: Vec<_> = data
                .chunks_exact(4)
                .map(|bytes| u32::from_le_bytes(bytes.try_into().unwrap()))
                .collect();
            core.write_32(address, &words)?;
        }
        2 => {
            let words: Vec<_> = data
                .chunks_exact(2)
                .map(|bytes| u16::from_le_bytes(bytes.try_into().unwrap()))
                .collect();
            core.write_16(address, &words)?;
        }
        _ => core.write_8(address, data)?,
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WriteWord {
    address: u64,
    bytes: [u8; 4],
}

fn validate_word(address: u64, ram: &[(u64, u64)]) -> Result<()> {
    ensure!(
        address % 4 == 0,
        "Write address must be aligned to four bytes"
    );
    validate_ranges(&[Range { address, count: 4 }], ram)?;
    Ok(())
}

pub fn write_word(core: &mut dyn LiveMemory, ram: &[(u64, u64)], word: WriteWord) -> Result<()> {
    validate_word(word.address, ram)?;
    ensure!(
        matches!(core.status()?, CoreStatus::Running | CoreStatus::Sleeping),
        "Target is not running"
    );
    core.write_word_32(word.address, u32::from_le_bytes(word.bytes))?;
    core.flush()?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Descriptor {
    address: u64,
    bytes: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GuardedWrite {
    address: u64,
    bytes: Vec<u8>,
    expected: Vec<u8>,
    checks: Vec<Descriptor>,
    epoch: u32,
}

pub fn write_guarded(
    core: &mut dyn LiveMemory,
    ram: &[(u64, u64)],
    readable: &[(u64, u64)],
    write: GuardedWrite,
    epoch: u32,
) -> Result<serde_json::Value> {
    let range = Range {
        address: write.address,
        count: write.bytes.len(),
    };
    validate_ranges(std::slice::from_ref(&range), ram)?;
    ensure!(
        matches!(range.count, 1 | 2 | 4)
            && range.address % range.count as u64 == 0
            && write.expected.len() == range.count
            && write.checks.len() <= 32,
        "Invalid native variable write"
    );
    let checks: Vec<_> = write
        .checks
        .iter()
        .map(|check| Range {
            address: check.address,
            count: check.bytes.len(),
        })
        .collect();
    validate_ranges(&checks, readable)?;
    ensure!(
        checks
            .iter()
            .all(|check| check.address + check.count as u64 <= range.address
                || range.address + range.count as u64 <= check.address),
        "Variable write overlaps its descriptors"
    );
    if epoch != write.epoch || !matches!(core.status()?, CoreStatus::Running | CoreStatus::Sleeping)
    {
        return Ok(serde_json::json!({"written": false}));
    }
    if range.count < 4 && !core.supports_8bit_transfers()? {
        return Ok(serde_json::json!({"written": false, "unsupportedWidth": true}));
    }
    for (location, check) in checks.iter().zip(write.checks.iter()) {
        let mut bytes = vec![0; location.count];
        read(core, location, &mut bytes)?;
        if bytes != check.bytes {
            return Ok(serde_json::json!({"written": false}));
        }
    }
    let mut value = [0; 4];
    read(core, &range, &mut value[..range.count])?;
    if value[..range.count] != write.expected
        || !matches!(core.status()?, CoreStatus::Running | CoreStatus::Sleeping)
    {
        return Ok(serde_json::json!({"written": false}));
    }
    match write.bytes.as_slice() {
        [byte] => core.write_word_8(range.address, *byte)?,
        [a, b] => core.write_word_16(range.address, u16::from_le_bytes([*a, *b]))?,
        [a, b, c, d] => core.write_word_32(range.address, u32::from_le_bytes([*a, *b, *c, *d]))?,
        _ => unreachable!("Width checked"),
    }
    core.flush()?;
    let readback = read(core, &range, &mut value[..range.count])
        .ok()
        .map(|()| &value[..range.count]);
    Ok(serde_json::json!({"written": true, "readback": readback}))
}

pub fn validate_peripherals(ranges: &[Range]) -> Result<()> {
    validate_ranges(ranges, &[(0x40000000, 0x60000000)])?;
    for range in ranges {
        ensure!(
            matches!(range.count, 1 | 2 | 4) && range.address % range.count as u64 == 0,
            "Peripheral access requires aligned 8/16/32-bit registers"
        );
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PeripheralWrite {
    range: Range,
    expected: Vec<u8>,
    bytes: Vec<u8>,
}

#[derive(Debug)]
pub(crate) struct PeripheralWritePreflight;

impl std::fmt::Display for PeripheralWritePreflight {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Peripheral write was refused before the write started")
    }
}

pub fn write_peripheral(
    core: &mut dyn LiveMemory,
    write: PeripheralWrite,
) -> Result<serde_json::Value> {
    let PeripheralWrite {
        range,
        expected,
        bytes,
    } = write;
    let mut before = [0; 4];
    let mut check = || -> Result<()> {
        validate_peripherals(std::slice::from_ref(&range))?;
        ensure!(
            expected.len() == range.count && bytes.len() == range.count,
            "Invalid peripheral write shape"
        );
        ensure!(
            matches!(core.status()?, CoreStatus::Running | CoreStatus::Sleeping),
            "Target is not running"
        );
        read(core, &range, &mut before[..range.count])
    };
    check().context(PeripheralWritePreflight)?;
    if before[..range.count] != expected {
        return Ok(serde_json::json!({"changed": true}));
    }
    match bytes.as_slice() {
        [byte] => core.write_word_8(range.address, *byte)?,
        [low, high] => core.write_word_16(range.address, u16::from_le_bytes([*low, *high]))?,
        [a, b, c, d] => core.write_word_32(range.address, u32::from_le_bytes([*a, *b, *c, *d]))?,
        _ => unreachable!("Peripheral access widths already validated"),
    }
    core.flush()?;
    match read(core, &range, &mut before[..range.count]) {
        Ok(()) => {
            Ok(serde_json::json!({"bytesWritten": range.count, "readBack": &before[..range.count]}))
        }
        Err(error) => {
            Ok(serde_json::json!({"bytesWritten": range.count, "readBackError": error.to_string()}))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn aligned_debug_access_uses_the_register_width_without_widening() {
        let register = 0x580244e0;
        assert_eq!(access_width(register, 4), 4);
        assert_eq!(access_width(register, 2), 2);
        assert_eq!(access_width(register + 2, 2), 2);
        assert_eq!(access_width(register + 1, 1), 1);
        assert_eq!(access_width(register + 1, 4), 1);
        assert_eq!(access_width(register, 8), 4);
    }

    #[test]
    fn peripheral_access_requires_the_peripheral_window_and_a_natural_width() {
        for count in [1, 2, 4] {
            assert!(
                validate_peripherals(&[Range {
                    address: 0x40000000,
                    count
                }])
                .is_ok()
            );
        }
        for (address, count) in [
            (0x20000000, 4),
            (0x40000001, 2),
            (0x40000000, 8),
            (0x60000000, 1),
        ] {
            assert!(validate_peripherals(&[Range { address, count }]).is_err());
        }
    }
    #[test]
    fn word_writes_require_alignment_and_verified_ram() {
        let ram = [(0x20000000, 0x20000008)];
        assert!(validate_word(0x20000004, &ram).is_ok());
        assert!(validate_word(0x20000001, &ram).is_err());
        assert!(validate_word(0x20000008, &ram).is_err());
        assert!(validate_word(0x40000000, &ram).is_err());
        assert!(
            serde_json::from_str::<WriteWord>(r#"{"address":536870912,"bytes":[1,2,3]}"#).is_err()
        );
    }
    #[test]
    fn target_map_binds_ram_and_flash_including_zero_based_flash() {
        let mut elf = Elf {
            bytes: vec![],
            ram: vec![(0x20000000, 0x20000004), (0x30000000, 0x30000004)],
            heap_stack: Some((0x20000004, 0x20001000)),
            flash: vec![(0, 0, 4), (0x40000000, 0, 4)],
        };
        assert!(bind_regions(&mut elf, &[(0x20000000, 0x20001000)], &[(0, 1024)]).is_ok());
        assert_eq!(elf.ram, vec![(0x20000000, 0x20000004)]);
        assert_eq!(elf.heap_stack, Some((0x20000004, 0x20001000)));
        assert_eq!(elf.flash, vec![(0, 0, 4)]);
        elf.heap_stack = Some((0x20000004, 0x20002000));
        assert!(bind_regions(&mut elf, &[(0x20000000, 0x20001000)], &[(0, 1024)]).is_ok());
        assert_eq!(elf.heap_stack, None);
        assert!(bind_regions(&mut elf, &[(0x20000000, 0x20001000)], &[]).is_err());
    }
    #[test]
    fn verifies_both_banks_and_rejects_partial_flash_coverage() {
        let start = 0x080f_ffc0;
        let ram = [(0x20000000, 0x20000004)];
        let make = || Elf {
            bytes: vec![0; 199],
            ram: ram.to_vec(),
            heap_stack: None,
            flash: vec![(start, 7, 128), (start + 256, 135, 64)],
        };
        let banks = [(start + 64, start + 512), (start - 128, start + 64)];
        let mut elf = make();
        bind_regions(&mut elf, &ram, &banks).unwrap();
        assert_eq!(
            elf.flash,
            [(start, 7, 64), (start + 64, 71, 64), (start + 256, 135, 64)]
        );
        for incomplete in [
            vec![banks[0]],
            vec![banks[1]],
            vec![banks[1], (start + 65, start + 512)],
        ] {
            assert!(bind_regions(&mut make(), &ram, &incomplete).is_err());
        }
    }
    #[test]
    fn bounded_sram_only() {
        let ram = [(0x20000000, 0x20010000)];
        assert!(
            validate_ranges(
                &[Range {
                    address: 0x20000001,
                    count: 3
                }],
                &ram
            )
            .is_ok()
        );
        assert!(
            validate_ranges(
                &[Range {
                    address: 0x40000000,
                    count: 4
                }],
                &ram
            )
            .is_err()
        );
        assert!(
            validate_ranges(
                &[Range {
                    address: u64::MAX,
                    count: 4
                }],
                &ram
            )
            .is_err()
        );
        assert!(
            validate_ranges(
                &[
                    Range {
                        address: 0x20000000,
                        count: 4096
                    },
                    Range {
                        address: 0x20001000,
                        count: 4
                    }
                ],
                &ram
            )
            .is_err()
        );
        assert!(parse_elf(Vec::new()).is_err());
    }
    #[test]
    fn rejects_file_backed_allocated_sections_without_a_load_mapping() {
        let mut bytes = vec![0u8; 512];
        bytes[..6].copy_from_slice(b"\x7fELF\x01\x01");
        bytes[18..20].copy_from_slice(&40u16.to_le_bytes());
        let put_word = |bytes: &mut [u8], at: usize, value: u32| {
            bytes[at..at + 4].copy_from_slice(&value.to_le_bytes());
        };
        let flash = 0x0800_0000;
        put_word(&mut bytes, 28, 52);
        put_word(&mut bytes, 32, 128);
        bytes[42..50].copy_from_slice(&[32, 0, 1, 0, 40, 0, 3, 0]);
        let segment = 52;
        for (index, value) in [1, 256, flash, flash, 4, 4].into_iter().enumerate() {
            put_word(&mut bytes, segment + index * 4, value);
        }
        let text = 128 + 40;
        for (index, value) in [1, 6, flash, 256, 4].into_iter().enumerate() {
            put_word(&mut bytes, text + 4 + index * 4, value);
        }
        let calibration = text + 40;
        put_word(&mut bytes, calibration + 8, 2);
        put_word(&mut bytes, calibration + 16, 260);
        put_word(&mut bytes, calibration + 20, 4);
        put_word(&mut bytes, calibration + 4, 1);
        for address in [flash + 0x1000, flash + 0x20_000, flash + 4] {
            put_word(&mut bytes, calibration + 12, address);
            assert_eq!(
                elf_load_segments(&bytes)
                    .unwrap_err()
                    .downcast_ref::<crate::flash::FlashError>()
                    .unwrap()
                    .0,
                "PROBE_RS_FLASH_ELF_UNMAPPED"
            );
        }
        put_word(&mut bytes, segment + 16, 8);
        put_word(&mut bytes, segment + 20, 8);
        assert_eq!(
            elf_load_segments(&bytes).unwrap(),
            [(u64::from(flash), 256, 8)]
        );
        // Initialized RAM can have different virtual and physical load addresses.
        let ram = 0x2000_0000;
        put_word(&mut bytes, segment + 8, ram);
        put_word(&mut bytes, text + 12, ram);
        put_word(&mut bytes, calibration + 12, ram + 4);
        assert_eq!(
            elf_load_segments(&bytes).unwrap(),
            [(u64::from(flash), 256, 8)]
        );
    }
    #[test]
    fn extracts_linker_heap_stack_range_from_elf_symtab() {
        let mut bytes = vec![0u8; 512];
        bytes[..6].copy_from_slice(b"\x7fELF\x01\x01");
        bytes[18..20].copy_from_slice(&40u16.to_le_bytes()); // EM_ARM
        let shoff = 64usize;
        bytes[32..36].copy_from_slice(&(shoff as u32).to_le_bytes());
        bytes[42..44].copy_from_slice(&32u16.to_le_bytes());
        bytes[46..48].copy_from_slice(&40u16.to_le_bytes());
        bytes[48..50].copy_from_slice(&4u16.to_le_bytes());
        let put_sh = |buf: &mut [u8],
                      idx: usize,
                      ty: u32,
                      flags: u32,
                      addr: u32,
                      off: u32,
                      size: u32,
                      link: u32,
                      entsize: u32| {
            let at = shoff + idx * 40;
            buf[at + 4..at + 8].copy_from_slice(&ty.to_le_bytes());
            buf[at + 8..at + 12].copy_from_slice(&flags.to_le_bytes());
            buf[at + 12..at + 16].copy_from_slice(&addr.to_le_bytes());
            buf[at + 16..at + 20].copy_from_slice(&off.to_le_bytes());
            buf[at + 20..at + 24].copy_from_slice(&size.to_le_bytes());
            buf[at + 24..at + 28].copy_from_slice(&link.to_le_bytes());
            buf[at + 36..at + 40].copy_from_slice(&entsize.to_le_bytes());
        };
        let str_off = 256usize;
        let strtab = b"\0_end\0_estack\0";
        bytes[str_off..str_off + strtab.len()].copy_from_slice(strtab);
        let sym_off = 300usize;
        let put_sym = |buf: &mut [u8], idx: usize, name: u32, value: u32, shndx: u16| {
            let at = sym_off + idx * 16;
            buf[at..at + 4].copy_from_slice(&name.to_le_bytes());
            buf[at + 4..at + 8].copy_from_slice(&value.to_le_bytes());
            buf[at + 14..at + 16].copy_from_slice(&shndx.to_le_bytes());
        };
        put_sym(&mut bytes, 1, 1, 0x2000_f878, 1);
        put_sym(&mut bytes, 2, 6, 0x2002_0000, 1);
        put_sh(&mut bytes, 1, 8, 3, 0x2000_0000, 0, 0xf878, 0, 0);
        put_sh(&mut bytes, 2, 2, 0, 0, sym_off as u32, 48, 3, 16);
        put_sh(
            &mut bytes,
            3,
            3,
            0,
            0,
            str_off as u32,
            strtab.len() as u32,
            0,
            0,
        );
        let elf = parse_elf(bytes).unwrap();
        assert_eq!(elf.heap_stack, Some((0x2000_f878, 0x2002_0000)));
    }
}
