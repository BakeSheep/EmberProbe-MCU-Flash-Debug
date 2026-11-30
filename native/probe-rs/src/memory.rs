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
pub fn parse_elf(bytes: Vec<u8>) -> Result<Elf> {
    let flash = elf_load_segments(&bytes)?;
    let sections = word(&bytes, 32)? as usize;
    let stride = half(&bytes, 46)? as usize;
    let count = half(&bytes, 48)? as usize;
    ensure!(
        stride >= 40 && count > 0 && count <= 16384 && sections + stride * count <= bytes.len(),
        "ELF section budget"
    );
    let mut ram = Vec::new();
    for index in 0..count {
        let at = sections + index * stride;
        let address = word(&bytes, at + 12)? as u64;
        let size = word(&bytes, at + 20)? as u64;
        let end = address + size;
        let conventional = (address >= 0x20000000 && end <= 0x40000000)
            || (address >= 0x10000000 && end <= 0x10080000);
        if word(&bytes, at + 8)? & 3 == 3 && size > 0 && conventional {
            ram.push((address, end));
        }
    }
    ensure!(!ram.is_empty(), "No writable allocated SRAM sections");
    Ok(Elf { bytes, ram, flash })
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
        }
    }
    Ok(flash)
}
// The ELF alone cannot authorize reads: require the selected target's physical memory map too.
pub fn bind_regions(elf: &mut Elf, ram: &[(u64, u64)], flash: &[(u64, u64)]) -> Result<()> {
    elf.ram
        .retain(|(start, end)| ram.iter().any(|(a, b)| start >= a && end <= b));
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
            flash: vec![(0, 0, 4), (0x40000000, 0, 4)],
        };
        assert!(bind_regions(&mut elf, &[(0x20000000, 0x20001000)], &[(0, 1024)]).is_ok());
        assert_eq!(elf.ram, vec![(0x20000000, 0x20000004)]);
        assert_eq!(elf.flash, vec![(0, 0, 4)]);
        assert!(bind_regions(&mut elf, &[(0x20000000, 0x20001000)], &[]).is_err());
    }
    #[test]
    fn verifies_both_banks_and_rejects_partial_flash_coverage() {
        let start = 0x080f_ffc0;
        let ram = [(0x20000000, 0x20000004)];
        let make = || Elf {
            bytes: vec![0; 199],
            ram: ram.to_vec(),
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
}
