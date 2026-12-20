use crate::engine;
use anyhow::{Result, bail, ensure};
use defmt_decoder::{DecodeError, Encoding, Locations, Table};
use serde::Deserialize;
use serde_json::json;
use std::io::{self, BufRead, BufReader, Write};

const MAX_ELF_BYTES: usize = 128 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 512 * 1024;
const MAX_FRAMES_PER_FEED: usize = 4096;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Command {
    Feed { hex: String },
    Reset,
    Close,
}

fn decode_hex(input: &str) -> Result<Vec<u8>> {
    let bytes = input.as_bytes();
    ensure!(
        bytes.len().is_multiple_of(2),
        "Hex payload must have even length"
    );
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let hi = hex_nibble(pair[0])?;
        let lo = hex_nibble(pair[1])?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn hex_nibble(byte: u8) -> Result<u8> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => bail!("Invalid hex character in defmt payload"),
    }
}

fn read_bounded_line(reader: &mut impl BufRead, out: &mut String) -> Result<bool> {
    out.clear();
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(false);
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            ensure!(
                buf.len() + pos + 1 <= MAX_LINE_BYTES,
                "defmt command exceeds line budget"
            );
            buf.extend_from_slice(&available[..pos]);
            reader.consume(pos + 1);
            break;
        }
        let len = available.len();
        ensure!(
            buf.len() + len <= MAX_LINE_BYTES,
            "defmt command exceeds line budget"
        );
        buf.extend_from_slice(available);
        reader.consume(len);
    }
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    *out = String::from_utf8(buf)?;
    Ok(true)
}

fn write_json_line(writer: &mut impl Write, value: &serde_json::Value) -> Result<()> {
    serde_json::to_writer(&mut *writer, value)?;
    writer.write_all(b"\n")?;
    writer.flush()?;
    Ok(())
}

fn encoding_name(encoding: Encoding) -> &'static str {
    match encoding {
        Encoding::Rzcobs => "rzcobs",
        Encoding::Raw => "raw",
        _ => "unknown",
    }
}

fn run_stream(
    table: &Table,
    locations: Option<&Locations>,
    reader: &mut impl BufRead,
    writer: &mut impl Write,
) -> Result<()> {
    let can_recover = table.encoding().can_recover();
    write_json_line(
        writer,
        &json!({
            "event": "ready",
            "encoding": encoding_name(table.encoding()),
            "hasTimestamp": table.has_timestamp(),
            "locations": locations.is_some(),
        }),
    )?;

    let mut decoder = table.new_stream_decoder();
    let mut line = String::new();
    while read_bounded_line(reader, &mut line)? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let command: Command = match serde_json::from_str(trimmed) {
            Ok(cmd) => cmd,
            Err(error) => {
                write_json_line(
                    writer,
                    &json!({
                        "ok": false,
                        "error": {
                            "code": "RTT_DEFMT_INIT_FAILED",
                            "message": format!("Invalid defmt command: {error}")
                        }
                    }),
                )?;
                continue;
            }
        };
        match command {
            Command::Close => {
                write_json_line(writer, &json!({ "ok": true }))?;
                break;
            }
            Command::Reset => {
                decoder = table.new_stream_decoder();
                write_json_line(writer, &json!({ "ok": true }))?;
            }
            Command::Feed { hex } => {
                let bytes = match decode_hex(&hex) {
                    Ok(bytes) => bytes,
                    Err(error) => {
                        write_json_line(
                            writer,
                            &json!({
                                "ok": false,
                                "error": {
                                    "code": "RTT_DEFMT_INIT_FAILED",
                                    "message": format!("{error:#}")
                                }
                            }),
                        )?;
                        continue;
                    }
                };
                decoder.received(&bytes);
                let mut frames = Vec::new();
                let mut malformed: u64 = 0;
                for _ in 0..MAX_FRAMES_PER_FEED {
                    match decoder.decode() {
                        Ok(frame) => {
                            let location = locations.and_then(|map| map.get(&frame.index()));
                            let mut entry = json!({
                                "level": frame.level().map(|level| level.as_str()),
                                "timestamp": frame.display_timestamp().map(|ts| ts.to_string()),
                                "message": frame.display_message().to_string(),
                            });
                            if let Some(loc) = location {
                                entry["file"] = json!(loc.file.to_string_lossy());
                                entry["line"] = json!(loc.line);
                                entry["module"] = json!(loc.module);
                            }
                            frames.push(entry);
                        }
                        Err(DecodeError::UnexpectedEof) => break,
                        Err(DecodeError::Malformed) => {
                            malformed += 1;
                            if !can_recover {
                                decoder = table.new_stream_decoder();
                                break;
                            }
                        }
                    }
                }
                write_json_line(
                    writer,
                    &json!({
                        "ok": true,
                        "frames": frames,
                        "malformed": malformed,
                    }),
                )?;
            }
        }
    }
    Ok(())
}

pub fn run_cli(elf_path: &str) -> Result<()> {
    let mut stdout = io::stdout().lock();
    let elf_bytes = match engine::bounded_file(elf_path, MAX_ELF_BYTES) {
        Ok(bytes) => bytes,
        Err(error) => {
            let _ = write_json_line(
                &mut stdout,
                &json!({
                    "event": "error",
                    "code": "RTT_DEFMT_INIT_FAILED",
                    "message": format!("Failed to read ELF: {error:#}")
                }),
            );
            return Err(error);
        }
    };
    let table = match Table::parse(&elf_bytes) {
        Ok(Some(table)) => table,
        Ok(None) => {
            let _ = write_json_line(
                &mut stdout,
                &json!({
                    "event": "error",
                    "code": "RTT_DEFMT_TABLE_MISSING",
                    "message": "ELF does not contain a .defmt section"
                }),
            );
            bail!("ELF does not contain a .defmt section");
        }
        Err(error) => {
            let _ = write_json_line(
                &mut stdout,
                &json!({
                    "event": "error",
                    "code": "RTT_DEFMT_INIT_FAILED",
                    "message": format!("Failed to parse defmt table: {error:#}")
                }),
            );
            return Err(error);
        }
    };
    let locations = table.get_locations(&elf_bytes).ok().filter(|map| {
        !map.is_empty() && (table.is_empty() || map.len() >= table.indices().count())
    });
    let mut stdin = BufReader::new(io::stdin().lock());
    run_stream(&table, locations.as_ref(), &mut stdin, &mut stdout)
}

#[cfg(test)]
mod tests {
    use super::*;
    use defmt_decoder::Location;
    use std::collections::BTreeMap;
    use std::io::Cursor;
    use std::path::PathBuf;

    fn sample_table(encoding: &str, with_timestamp: bool) -> Table {
        let timestamp = if with_timestamp {
            json!({
                "string": { "tag": "Timestamp", "string": "{=u32:ms}" },
                "raw_symbol": "ts"
            })
        } else {
            json!(null)
        };
        serde_json::from_value(json!({
            "timestamp": timestamp,
            "entries": {
                "0": {
                    "string": { "tag": "Info", "string": "hello {=u8}" },
                    "raw_symbol": "sym0"
                },
                "1": {
                    "string": { "tag": "Warn", "string": "warn {=u16}" },
                    "raw_symbol": "sym1"
                }
            },
            "bitflags": {},
            "encoding": encoding
        }))
        .unwrap()
    }

    #[test]
    fn hex_decoding_accepts_valid_and_rejects_malformed() {
        assert_eq!(decode_hex("").unwrap(), Vec::<u8>::new());
        assert_eq!(decode_hex("00aF10").unwrap(), vec![0x00, 0xaf, 0x10]);
        assert!(decode_hex("0").is_err());
        assert!(decode_hex("zz").is_err());
    }

    #[test]
    fn bounded_line_reader_rejects_oversized_input() {
        let huge = "a".repeat(MAX_LINE_BYTES + 1);
        let mut cursor = Cursor::new(huge.as_bytes());
        let mut out = String::new();
        assert!(read_bounded_line(&mut cursor, &mut out).is_err());
    }

    #[test]
    fn stream_decodes_raw_frames_split_across_feeds_with_locations_and_resets() {
        let table = sample_table("Raw", false);
        let mut locations: Locations = BTreeMap::new();
        locations.insert(
            0,
            Location {
                file: PathBuf::from("src/main.rs"),
                line: 42,
                module: "app".to_string(),
            },
        );
        let input = concat!(
            "{\"op\":\"feed\",\"hex\":\"0000\"}\n",
            "{\"op\":\"feed\",\"hex\":\"2a01000401\"}\n",
            "{\"op\":\"reset\"}\n",
            "{\"op\":\"feed\",\"hex\":\"000007\"}\n",
            "{\"op\":\"close\"}\n"
        );
        let mut reader = Cursor::new(input.as_bytes());
        let mut output = Vec::new();
        run_stream(&table, Some(&locations), &mut reader, &mut output).unwrap();
        let lines: Vec<serde_json::Value> = String::from_utf8(output)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(lines.len(), 6);
        assert_eq!(lines[0]["event"], "ready");
        assert_eq!(lines[0]["encoding"], "raw");
        assert_eq!(lines[0]["locations"], true);
        assert_eq!(lines[1]["frames"].as_array().unwrap().len(), 0);
        assert_eq!(lines[2]["frames"][0]["level"], "info");
        assert_eq!(lines[2]["frames"][0]["message"], "hello 42");
        assert_eq!(lines[2]["frames"][0]["file"], "src/main.rs");
        assert_eq!(lines[2]["frames"][0]["line"], 42);
        assert_eq!(lines[2]["frames"][1]["level"], "warn");
        assert_eq!(lines[2]["frames"][1]["message"], "warn 260");
        assert_eq!(lines[3]["ok"], true);
        assert_eq!(lines[4]["frames"][0]["message"], "hello 7");
        assert_eq!(lines[5]["ok"], true);
    }

    #[test]
    fn stream_decodes_rzcobs_frames_and_recovers_after_malformed_prefix() {
        let table = sample_table("Rzcobs", true);
        // Frame 0 ("hello 42", timestamp 5 ms): raw bytes = [0x00, 0x00, 0x05, 0x00, 0x00, 0x00, 0x2a]
        // Encoded as rzCOBS + 0x00 frame delimiter: [0x05, 0x2a, 0x3b, 0x00]
        // Preceded by a corrupt rzCOBS frame [0xff, 0x00] to verify recovery within the same feed.
        let input = concat!(
            "{\"op\":\"feed\",\"hex\":\"ff00052a3b00\"}\n",
            "{\"op\":\"close\"}\n"
        );
        let mut reader = Cursor::new(input.as_bytes());
        let mut output = Vec::new();
        run_stream(&table, None, &mut reader, &mut output).unwrap();
        let lines: Vec<serde_json::Value> = String::from_utf8(output)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(lines[0]["event"], "ready");
        assert_eq!(lines[0]["encoding"], "rzcobs");
        assert_eq!(lines[0]["hasTimestamp"], true);
        assert_eq!(lines[1]["malformed"], 1);
        assert_eq!(lines[1]["frames"].as_array().unwrap().len(), 1);
        assert_eq!(lines[1]["frames"][0]["level"], "info");
        assert_eq!(lines[1]["frames"][0]["message"], "hello 42");
        assert!(lines[1]["frames"][0]["timestamp"].as_str().is_some());
    }
}
