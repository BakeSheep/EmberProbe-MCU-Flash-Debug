//! Intel HEX record parsing backed by the `ihex` crate.
//!
//! Shared between the native `emberprobe-probe-rs` binary and the JS/WASM
//! `flashImageBounds` implementation.

use std::fmt;

use ihex::{ReaderError, Record};

/// Exclusive 32-bit address upper bound (4 GiB).
pub const ELF32_ADDRESS_LIMIT: u64 = 0x1_0000_0000;

/// Alias retained for existing callers referencing the 32-bit upper bound.
pub const ARM32_ADDRESS_LIMIT: u64 = ELF32_ADDRESS_LIMIT;

/// Maximum coalesced load ranges allowed in `parse_hex_ranges`.
pub const MAX_HEX_RANGES: usize = 4096;

/// Structured error returned by Intel HEX parsing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HexError {
    InvalidUtf8,
    InvalidMarker,
    InvalidRecord,
    TruncatedRecord,
    InvalidLengthOrChecksum,
    UnsupportedRecord,
    MissingEof,
    RelocationOutOfRange,
    RangeBudgetExceeded,
    Callback(String),
}

impl HexError {
    /// Returns the error message expected by EmberProbe's JS `flashImageBounds` contract.
    pub fn js_message(&self) -> String {
        match self {
            HexError::InvalidUtf8 | HexError::InvalidMarker | HexError::InvalidRecord => {
                "Invalid Intel HEX record".to_string()
            }
            HexError::TruncatedRecord => "Truncated Intel HEX record".to_string(),
            HexError::InvalidLengthOrChecksum => "Invalid Intel HEX length or checksum".to_string(),
            HexError::UnsupportedRecord => {
                "Unsupported Intel HEX record type or length".to_string()
            }
            HexError::MissingEof => "Intel HEX end-of-file record is missing".to_string(),
            HexError::RelocationOutOfRange => {
                "Load image relocation exceeds the 32-bit address range".to_string()
            }
            HexError::RangeBudgetExceeded => "Intel HEX load range budget exceeded".to_string(),
            HexError::Callback(msg) => msg.clone(),
        }
    }

    /// Returns the error message expected by `native/probe-rs/src/flash_images.rs`.
    pub fn probe_rs_message(&self) -> String {
        match self {
            HexError::InvalidUtf8 => "Invalid UTF-8 in Intel HEX".to_string(),
            HexError::InvalidMarker => "Invalid Intel HEX marker".to_string(),
            HexError::InvalidRecord | HexError::TruncatedRecord => {
                "Invalid Intel HEX record".to_string()
            }
            HexError::InvalidLengthOrChecksum => "Invalid Intel HEX length or checksum".to_string(),
            HexError::UnsupportedRecord => "Unsupported Intel HEX record".to_string(),
            HexError::MissingEof => "Intel HEX record is missing EOF".to_string(),
            HexError::RelocationOutOfRange => "Flash address overflow".to_string(),
            HexError::RangeBudgetExceeded => {
                "Native Flash load data exceeds the block budget".to_string()
            }
            HexError::Callback(msg) => msg.clone(),
        }
    }
}

impl fmt::Display for HexError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.js_message())
    }
}

impl std::error::Error for HexError {}

/// Parses an Intel HEX image from raw UTF-8 bytes and invokes `on_data(address, payload)`
/// for every non-empty Data (`0x00`) record in file order.
///
/// Enforces:
/// - Strict leading `:` marker, ASCII hex digits, even byte count, max 521 chars (`: + 260*2`).
/// - Strict checksum and byte-count verification via `ihex::Record::from_record_string`.
/// - Zero 16-bit address field on non-data records (`01`, `02`, `03`, `04`, `05`).
/// - No non-empty records after the EOF (`01`) record.
/// - Mandatory EOF (`01`) record before end of input.
pub fn parse_hex_records<E>(
    bytes: &[u8],
    mut on_data: impl FnMut(u64, &[u8]) -> Result<(), E>,
) -> Result<(), Result<HexError, E>> {
    let text = std::str::from_utf8(bytes).map_err(|_| Ok(HexError::InvalidUtf8))?;
    let mut base: u64 = 0;
    let mut ended = false;

    for raw_line in text.split('\n') {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if !line.starts_with(':') {
            return Err(Ok(HexError::InvalidMarker));
        }
        let hex_body = &line[1..];
        if ended
            || hex_body.len() > 520
            || hex_body.len() % 2 != 0
            || !hex_body.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(Ok(HexError::InvalidRecord));
        }
        if hex_body.len() < 10 {
            return Err(Ok(HexError::TruncatedRecord));
        }

        // `ihex::Record::from_record_string` checks checksum, payload length, and record type.
        // We check the 16-bit address field on non-data records as well, matching EmberProbe's
        // strict Intel HEX validation rules.
        let address_digits = &hex_body[2..6];
        let record = Record::from_record_string(line).map_err(|err| {
            Ok(match err {
                ReaderError::MissingStartCode => HexError::InvalidMarker,
                ReaderError::RecordTooShort => HexError::TruncatedRecord,
                ReaderError::RecordTooLong
                | ReaderError::RecordNotEvenLength
                | ReaderError::ContainsInvalidCharacters => HexError::InvalidRecord,
                ReaderError::ChecksumMismatch(_, _) | ReaderError::PayloadLengthMismatch => {
                    HexError::InvalidLengthOrChecksum
                }
                ReaderError::UnsupportedRecordType(_) | ReaderError::InvalidLengthForType => {
                    HexError::UnsupportedRecord
                }
            })
        })?;

        match record {
            Record::Data { offset, value } => {
                if value.is_empty() {
                    continue;
                }
                let addr = base + u64::from(offset);
                on_data(addr, &value).map_err(Err)?;
            }
            Record::EndOfFile => {
                if address_digits != "0000" {
                    return Err(Ok(HexError::UnsupportedRecord));
                }
                ended = true;
            }
            Record::ExtendedSegmentAddress(segment) => {
                if address_digits != "0000" {
                    return Err(Ok(HexError::UnsupportedRecord));
                }
                base = u64::from(segment) << 4;
            }
            Record::ExtendedLinearAddress(upper) => {
                if address_digits != "0000" {
                    return Err(Ok(HexError::UnsupportedRecord));
                }
                base = u64::from(upper) << 16;
            }
            Record::StartSegmentAddress { .. } | Record::StartLinearAddress(_) => {
                if address_digits != "0000" {
                    return Err(Ok(HexError::UnsupportedRecord));
                }
            }
        }
    }

    if !ended {
        return Err(Ok(HexError::MissingEof));
    }
    Ok(())
}

/// Parses an Intel HEX file into relocated half-open ARM32 ranges `[start, end)`.
///
/// Adjacent records in file order are merged immediately. When `collect` is `false`,
/// all records and ARM32 relocation bounds are validated without storing ranges or
/// enforcing `MAX_HEX_RANGES`.
pub fn parse_hex_ranges(
    bytes: &[u8],
    offset: i64,
    collect: bool,
) -> Result<Vec<[u64; 2]>, HexError> {
    let mut ranges: Vec<[u64; 2]> = Vec::new();
    let res = parse_hex_records(bytes, |addr, data| -> Result<(), HexError> {
        let relocated = addr
            .checked_add_signed(offset)
            .ok_or(HexError::RelocationOutOfRange)?;
        let end = relocated
            .checked_add(data.len() as u64)
            .ok_or(HexError::RelocationOutOfRange)?;
        if end > ELF32_ADDRESS_LIMIT {
            return Err(HexError::RelocationOutOfRange);
        }
        if !collect {
            return Ok(());
        }
        if let Some(last) = ranges.last_mut() {
            if last[1] == relocated {
                last[1] = end;
                return Ok(());
            }
        }
        ranges.push([relocated, end]);
        if ranges.len() > MAX_HEX_RANGES {
            return Err(HexError::RangeBudgetExceeded);
        }
        Ok(())
    });

    match res {
        Ok(()) => Ok(ranges),
        Err(Ok(err)) | Err(Err(err)) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_relocates_hex_ranges() {
        let hex = b":020000040800F2\n:01001000AA45\n:01001100BB33\n:00000001FF\n";
        let ranges = parse_hex_ranges(hex, 0x100, true).unwrap();
        assert_eq!(ranges, vec![[0x0800_0110, 0x0800_0112]]);
    }

    #[test]
    fn rejects_trailing_record_after_eof() {
        let hex = b":020000040800F2\n:01001000AA45\n:00000001FF\n:01001000AA45\n";
        assert_eq!(parse_hex_ranges(hex, 0, true), Err(HexError::InvalidRecord));
    }

    #[test]
    fn rejects_nonzero_address_on_non_data_records() {
        // Extended linear address with non-zero address 0x0001 (checksum adjusted)
        let hex = b":020001040800F1\n:00000001FF\n";
        assert_eq!(
            parse_hex_ranges(hex, 0, true),
            Err(HexError::UnsupportedRecord)
        );
    }

    #[test]
    fn rejects_arm32_overflow() {
        let hex = b":02000004FFFFFC\n:02FFFF00AABB9B\n:00000001FF\n";
        assert_eq!(
            parse_hex_ranges(hex, 0, true),
            Err(HexError::RelocationOutOfRange)
        );
    }
}
