use crate::{engine::bounded_file, memory::elf_load_segments};
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, ops::Range};

const MAX_FILES: usize = 32;
const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_BLOCKS: usize = 32_768;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Image {
    pub(crate) file: String,
    pub(crate) sha256: String,
    pub(crate) format: String,
    #[serde(default)]
    pub(crate) offset: i64,
    pub(crate) address: Option<u64>,
}

// Sparse interval map keyed by segment start address. Detects overlap across files and
// coalesces adjacent records owned by the same image regardless of input order or Flash base.
struct Blocks {
    segments: BTreeMap<u64, (u8, Vec<u8>)>,
    total_bytes: usize,
}

impl Blocks {
    fn new() -> Self {
        Self {
            segments: BTreeMap::new(),
            total_bytes: 0,
        }
    }

    fn insert(&mut self, start: u64, bytes: &[u8], image: u8) -> Result<()> {
        if bytes.is_empty() {
            return Ok(());
        }
        let end = start
            .checked_add(bytes.len() as u64)
            .context("Flash range overflow")?;
        let left_key = if let Some((&prev_start, (prev_owner, prev_data))) =
            self.segments.range(..=start).next_back()
        {
            let prev_end = prev_start + prev_data.len() as u64;
            if prev_end > start {
                return Err(crate::flash::FlashError(
                    "PROBE_RS_FLASH_RANGE",
                    format!("Flash image load ranges overlap at {start:#010x}"),
                )
                .into());
            }
            (prev_end == start && *prev_owner == image).then_some(prev_start)
        } else {
            None
        };
        let right_key =
            if let Some((&next_start, (next_owner, _))) = self.segments.range(start..).next() {
                if next_start < end {
                    return Err(crate::flash::FlashError(
                        "PROBE_RS_FLASH_RANGE",
                        format!("Flash image load ranges overlap at {next_start:#010x}"),
                    )
                    .into());
                }
                (next_start == end && *next_owner == image).then_some(next_start)
            } else {
                None
            };
        let total_bytes = self
            .total_bytes
            .checked_add(bytes.len())
            .context("Native Flash load data exceeds the byte budget")?;
        ensure!(
            total_bytes <= MAX_BYTES,
            "Native Flash load data exceeds the byte budget"
        );
        self.total_bytes = total_bytes;
        let right_tail = right_key
            .and_then(|key| self.segments.remove(&key))
            .map(|(_, data)| data);
        if let Some(key) = left_key {
            let (_, left_data) = self
                .segments
                .get_mut(&key)
                .expect("left segment must exist");
            left_data.extend_from_slice(bytes);
            if let Some(tail) = right_tail {
                left_data.extend_from_slice(&tail);
            }
        } else {
            let mut data =
                Vec::with_capacity(bytes.len() + right_tail.as_ref().map_or(0, Vec::len));
            data.extend_from_slice(bytes);
            if let Some(tail) = right_tail {
                data.extend_from_slice(&tail);
            }
            self.segments.insert(start, (image, data));
        }
        Ok(())
    }

    fn into_images(self, image_count: usize) -> Result<Vec<ImageData>> {
        ensure!(
            self.segments.len() <= MAX_BLOCKS,
            "Native Flash load data exceeds the block budget"
        );
        let mut images = vec![Vec::new(); image_count];
        for (address, (owner, data)) in self.segments {
            images[usize::from(owner - 1)].push((address, data));
        }
        Ok(images)
    }
}

pub(crate) type ImageData = Vec<(u64, Vec<u8>)>;

fn merge_banks(banks: &[Range<u64>]) -> Result<Vec<Range<u64>>> {
    let mut sorted: Vec<Range<u64>> = banks
        .iter()
        .filter(|bank| bank.start < bank.end)
        .cloned()
        .collect();
    ensure!(!sorted.is_empty(), "Invalid Flash bank");
    sorted.sort_by_key(|bank| (bank.start, bank.end));
    let mut merged: Vec<Range<u64>> = Vec::with_capacity(sorted.len());
    for bank in sorted {
        if let Some(last) = merged.last_mut()
            && bank.start <= last.end
        {
            last.end = last.end.max(bank.end);
        } else {
            merged.push(bank);
        }
    }
    Ok(merged)
}

pub(crate) fn read(images: &[Image], banks: &[Range<u64>]) -> Result<Vec<ImageData>> {
    ensure!(
        (1..=MAX_FILES).contains(&images.len()),
        "Native Flash image count exceeded"
    );
    let banks = merge_banks(banks)?;
    let mut limit = MAX_BYTES;
    let mut blocks = Blocks::new();
    for (index, image) in images.iter().enumerate() {
        let mut has_data = false;
        let bytes = bounded_file(&image.file, limit)?;
        limit -= bytes.len();
        ensure!(
            format!("{:x}", Sha256::digest(&bytes)) == image.sha256,
            "Flash image {} changed",
            index + 1
        );
        let mut append = |address: u64, bytes: &[u8]| {
            let start = address
                .checked_add_signed(image.offset)
                .context("Flash address overflow")?;
            let end = start
                .checked_add(bytes.len() as u64)
                .context("Flash range overflow")?;
            if !banks
                .iter()
                .any(|bank| bank.start <= start && end <= bank.end)
            {
                return Err(crate::flash::FlashError(
                    "PROBE_RS_FLASH_RANGE",
                    format!(
                        "Flash image {} range {start:#010x}..{end:#010x} is outside Flash memory",
                        index + 1
                    ),
                )
                .into());
            }
            blocks.insert(start, bytes, (index + 1) as u8)?;
            has_data |= !bytes.is_empty();
            Ok(())
        };
        match (image.format.as_str(), image.address) {
            ("elf", None) => {
                for (address, offset, len) in elf_load_segments(&bytes)? {
                    append(address, &bytes[offset..offset + len])?;
                }
            }
            ("hex", None) => hex(&bytes, append)?,
            ("bin", Some(address)) if image.offset == 0 && !bytes.is_empty() => {
                append(address, &bytes)?
            }
            _ => bail!("Invalid native Flash image {}", index + 1),
        }
        ensure!(has_data, "Flash image {} contains no load data", index + 1);
    }
    blocks.into_images(images.len())
}

fn hex(bytes: &[u8], mut append: impl FnMut(u64, &[u8]) -> Result<()>) -> Result<()> {
    let mut base = 0;
    let mut ended = false;
    for line in std::str::from_utf8(bytes)?
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        let encoded = line.strip_prefix(':').context("Invalid Intel HEX marker")?;
        ensure!(
            !ended && (10..=520).contains(&encoded.len()) && encoded.len() % 2 == 0,
            "Invalid Intel HEX record"
        );
        let record: Vec<u8> = encoded
            .as_bytes()
            .chunks_exact(2)
            .map(|chunk| {
                let text = std::str::from_utf8(chunk)?;
                Ok(u8::from_str_radix(text, 16)?)
            })
            .collect::<Result<_>>()?;
        let len = usize::from(record[0]);
        ensure!(
            record.len() == len + 5
                && record.iter().fold(0u8, |sum, byte| sum.wrapping_add(*byte)) == 0,
            "Invalid Intel HEX length or checksum"
        );
        let offset = u64::from(u16::from_be_bytes([record[1], record[2]]));
        let data = &record[4..4 + len];
        match (record[3], offset, data) {
            (0, _, []) => {}
            (0, _, _) => append(base + offset, data)?,
            (1, 0, []) => ended = true,
            (kind @ (2 | 4), 0, [high, low]) => {
                base =
                    u64::from(u16::from_be_bytes([*high, *low])) << if kind == 2 { 4 } else { 16 };
            }
            (3 | 5, 0, [_, _, _, _]) => {}
            _ => bail!("Unsupported Intel HEX record"),
        }
    }
    ensure!(ended, "Intel HEX record is missing EOF");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_checks_address_and_checksum() {
        let mut blocks = Vec::new();
        hex(
            b":020000040800F2\n:020010000102EB\n:00000001FF\n",
            |address, bytes| {
                blocks.push((address, bytes.to_vec()));
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(blocks, [(0x08000010, vec![1, 2])]);
        assert!(hex(b":020010000102EA\n:00000001FF", |_, _| Ok(())).is_err());
        assert!(hex(b":020010000102EB", |_, _| Ok(())).is_err());
    }

    #[test]
    fn checks_overlaps_and_preserves_image_ownership() {
        let base = 0x0800_0000;
        let mut blocks = Blocks::new();
        blocks.insert(base + 8, &[2; 4], 2).unwrap();
        assert!(blocks.insert(base + 6, &[0; 3], 1).is_err());
        assert!(blocks.insert(base + 9, &[0; 2], 2).is_err());
        assert!(blocks.insert(base + 8, &[0; 4], 2).is_err());
        blocks.insert(base + 4, &[1; 4], 1).unwrap();
        blocks.insert(base, &[1; 4], 1).unwrap();
        blocks.insert(base + 14, &[3; 2], 1).unwrap();
        assert_eq!(
            blocks.into_images(2).unwrap(),
            [
                vec![(base, vec![1; 8]), (base + 14, vec![3; 2])],
                vec![(base + 8, vec![2; 4])]
            ]
        );
    }

    #[test]
    fn full_f407_hex_coalesces_sixteen_byte_records() {
        use std::fmt::Write;
        fn record(hex: &mut String, kind: u8, offset: u16, bytes: &[u8]) {
            let mut data = vec![bytes.len() as u8, (offset >> 8) as u8, offset as u8, kind];
            data.extend_from_slice(bytes);
            data.push(0u8.wrapping_sub(data.iter().fold(0u8, |a, b| a.wrapping_add(*b))));
            hex.push(':');
            for byte in data {
                write!(hex, "{byte:02X}").unwrap();
            }
            hex.push('\n');
        }
        let base = 0x0800_0000;
        let capacity = 1024 * 1024;
        let mut image = String::new();
        for bank in (0..16).rev() {
            record(&mut image, 4, 0, &[8, bank]);
            for offset in (0..=0xfff0).step_by(16) {
                record(&mut image, 0, offset, &[bank; 16]);
            }
        }
        record(&mut image, 1, 0, &[]);
        let mut blocks = Blocks::new();
        hex(image.as_bytes(), |address, bytes| {
            blocks.insert(address, bytes, 1)
        })
        .unwrap();
        let images = blocks.into_images(1).unwrap();
        assert_eq!(images[0].len(), 1);
        let (address, bytes) = &images[0][0];
        assert_eq!((*address, bytes.len()), (base, capacity));
        for (bank, page) in bytes.chunks_exact(65536).enumerate() {
            assert!(page.iter().all(|byte| *byte == bank as u8));
        }
    }

    #[test]
    fn still_bounds_the_number_of_disjoint_load_ranges() {
        let mut blocks = Blocks::new();
        for index in 0..=MAX_BLOCKS {
            blocks.insert((index * 2) as u64, &[1], 1).unwrap();
        }
        assert!(blocks.into_images(1).is_err());
    }

    #[test]
    fn merge_banks_combines_adjacent_and_preserves_disjoint_banks() {
        let merged = merge_banks(&[
            0x0808_0000..0x0810_0000,
            0x0000_0000..0x0004_0000,
            0x0800_0000..0x0808_0000,
        ])
        .unwrap();
        assert_eq!(
            merged,
            vec![0x0000_0000..0x0004_0000, 0x0800_0000..0x0810_0000]
        );
        assert!(merge_banks(&[]).is_err());
    }
}
