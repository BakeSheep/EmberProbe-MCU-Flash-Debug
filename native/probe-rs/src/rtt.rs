use crate::memory::{self, Range};
use anyhow::{Result, ensure};
use probe_rs::MemoryInterface;
use serde::Deserialize;
use serde_json::{Value, json};
use std::fmt;

const ID: &[u8; 16] = b"SEGGER RTT\0\0\0\0\0\0";
const HEADER: usize = 24;
const DESCRIPTOR: usize = 24;
const MAX_CHANNELS: usize = 256;
const MAX_SELECTED: usize = 16;
const MAX_SCAN: usize = 32 * 1024;
const MAX_INPUT: usize = 1024;
const MODES: [&str; 3] = ["skip", "trim", "block"];

#[derive(Debug)]
pub struct RttError(pub &'static str, &'static str);
impl fmt::Display for RttError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.1)
    }
}
impl std::error::Error for RttError {}

const MISSING: fn() -> RttError = || {
    RttError(
        "RTT_CONTROL_BLOCK_NOT_FOUND",
        "SEGGER RTT control block was not found",
    )
};
const INVALID: fn() -> RttError = || {
    RttError(
        "RTT_INVALID_LAYOUT",
        "RTT control block or channel has an invalid layout",
    )
};
const RAM_REQUIRED: fn() -> RttError = || {
    RttError(
        "RTT_NATIVE_RAM_REQUIRED",
        "RTT control block and buffers must be within verified writable ELF RAM",
    )
};
const STALE: fn() -> RttError = || {
    RttError(
        "RTT_IDENTITY_CHANGED",
        "RTT control block or channel changed",
    )
};
const CHANNEL: fn() -> RttError =
    || RttError("RTT_UNKNOWN_CHANNEL", "RTT channel is not initialized");

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    Start {
        address: u64,
        size: usize,
        exact: bool,
    },
    Channels,
    Poll {
        channel: usize,
        count: usize,
    },
    PollBatch {
        channels: Vec<usize>,
    },
    Send {
        channel: usize,
        bytes: Vec<u8>,
    },
    Snapshot {
        channels: Vec<usize>,
    },
    SetMode {
        channel: usize,
        mode: String,
    },
    Stop,
}

fn allowed(ranges: &[(u64, u64)], address: u64, size: usize) -> bool {
    size > 0
        && address.checked_add(size as u64).is_some_and(|end| {
            ranges
                .iter()
                .any(|&(start, stop)| address >= start && end <= stop)
        })
}

fn read(core: &mut dyn MemoryInterface, address: u64, bytes: &mut [u8]) -> Result<()> {
    memory::read(
        core,
        &Range {
            address,
            count: bytes.len(),
        },
        bytes,
    )
}

fn word(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap())
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Header {
    address: u64,
    up: usize,
    down: usize,
}
impl Header {
    fn decode(address: u64, bytes: &[u8; HEADER], ram: &[(u64, u64)]) -> Result<Self> {
        ensure!(bytes.starts_with(ID), MISSING());
        let up = word(bytes, 16) as usize;
        let down = word(bytes, 20) as usize;
        ensure!(up <= MAX_CHANNELS && down <= MAX_CHANNELS, INVALID());
        ensure!(
            allowed(ram, address, HEADER + (up + down) * DESCRIPTOR),
            RAM_REQUIRED()
        );
        Ok(Self { address, up, down })
    }
    fn end(self) -> u64 {
        self.address + (HEADER + (self.up + self.down) * DESCRIPTOR) as u64
    }
    fn slot(self, down: bool, index: usize) -> Result<u64> {
        ensure!(index < if down { self.down } else { self.up }, CHANNEL());
        Ok(self.address + (HEADER + (index + if down { self.up } else { 0 }) * DESCRIPTOR) as u64)
    }
}

#[derive(Clone, Copy)]
struct Channel {
    slot: u64,
    name: u64,
    buffer: u64,
    size: usize,
    write: usize,
    read: usize,
    flags: u32,
}
impl Channel {
    fn decode(header: Header, slot: u64, bytes: &[u8], ram: &[(u64, u64)]) -> Result<Option<Self>> {
        let channel = Self {
            slot,
            name: word(bytes, 0) as u64,
            buffer: word(bytes, 4) as u64,
            size: word(bytes, 8) as usize,
            write: word(bytes, 12) as usize,
            read: word(bytes, 16) as usize,
            flags: word(bytes, 20),
        };
        if channel.size == 0 || channel.buffer == 0 {
            return Ok(None);
        }
        ensure!(
            channel.size >= 2
                && (channel.buffer >= header.end()
                    || channel.buffer + channel.size as u64 <= header.address)
                && channel.write < channel.size
                && channel.read < channel.size
                && channel.flags & 3 < 3,
            INVALID()
        );
        ensure!(allowed(ram, channel.buffer, channel.size), RAM_REQUIRED());
        Ok(Some(channel))
    }
    fn same(self, other: Self) -> bool {
        (self.slot, self.name, self.buffer, self.size)
            == (other.slot, other.name, other.buffer, other.size)
    }
    fn used(self) -> usize {
        (self.write + self.size - self.read) % self.size
    }
    fn mode(self) -> &'static str {
        MODES[(self.flags & 3) as usize]
    }
    fn snapshot(self, index: usize) -> Value {
        json!({"index": index, "descriptorAddress": self.slot, "nameAddress": self.name, "bufferAddress": self.buffer,
            "size": self.size, "flags": self.flags, "mode": self.mode(), "writeOffset": self.write, "readOffset": self.read,
            "usedBytes": self.used(), "capacity": self.size - 1})
    }
}

struct Attachment {
    header: Header,
    up: Vec<Option<Channel>>,
    down: Vec<Option<Channel>>,
}

#[derive(Default)]
pub struct Rtt {
    attached: Option<Attachment>,
}

fn header(core: &mut dyn MemoryInterface, address: u64, ram: &[(u64, u64)]) -> Result<Header> {
    ensure!(address % 4 == 0, INVALID());
    ensure!(allowed(ram, address, HEADER), RAM_REQUIRED());
    let mut bytes = [0; HEADER];
    read(core, address, &mut bytes)?;
    Header::decode(address, &bytes, ram)
}

fn scan(
    core: &mut dyn MemoryInterface,
    address: u64,
    size: usize,
    ram: &[(u64, u64)],
) -> Result<Header> {
    ensure!(
        (16..=MAX_SCAN).contains(&size)
            && address < 0x100000000
            && address + size as u64 <= 0x100000000,
        INVALID()
    );
    for &(start, stop) in ram {
        let low = start.max(address).next_multiple_of(4);
        let high = stop.min(address + size as u64);
        let mut cursor = low;
        while cursor + ID.len() as u64 <= high {
            let count = (high - cursor).min(memory::MAX_BYTES as u64) as usize;
            let mut bytes = vec![0; count];
            read(core, cursor, &mut bytes)?;
            for offset in (0..=count - ID.len()).step_by(4) {
                if bytes[offset..offset + ID.len()] == *ID {
                    match header(core, cursor + offset as u64, ram) {
                        Ok(found) => return Ok(found),
                        Err(error) if error.is::<RttError>() => (),
                        Err(error) => return Err(error),
                    }
                }
            }
            if cursor + count as u64 == high {
                break;
            }
            cursor += (count - ID.len()) as u64;
        }
    }
    Err(MISSING().into())
}

fn name(core: &mut dyn MemoryInterface, address: u64, ranges: &[(u64, u64)]) -> Result<String> {
    let size = ranges
        .iter()
        .find(|&&(start, end)| address >= start && address < end)
        .map_or(0, |&(_, end)| (end - address).min(64) as usize);
    if size == 0 {
        return Ok(String::new());
    }
    let mut bytes = [0; 64];
    read(core, address, &mut bytes[..size])?;
    let end = bytes[..size]
        .iter()
        .position(|&byte| byte == 0)
        .unwrap_or(size);
    Ok(String::from_utf8_lossy(&bytes[..end]).into_owned())
}

fn list(
    core: &mut dyn MemoryInterface,
    address: Header,
    ram: &[(u64, u64)],
    readable: &[(u64, u64)],
) -> Result<(Attachment, Value)> {
    let mut raw = vec![0; (address.up + address.down) * DESCRIPTOR];
    let stride = memory::MAX_BYTES / DESCRIPTOR * DESCRIPTOR;
    for (index, bytes) in raw.chunks_mut(stride).enumerate() {
        read(
            core,
            address.address + (HEADER + index * stride) as u64,
            bytes,
        )?;
    }
    let mut channels = Vec::with_capacity(address.up + address.down);
    let mut lists = [Vec::new(), Vec::new()];
    for (slot, bytes) in raw.chunks_exact(DESCRIPTOR).enumerate() {
        let down = slot >= address.up;
        let index = if down { slot - address.up } else { slot };
        let item = Channel::decode(address, address.slot(down, index)?, bytes, ram)?;
        if let Some(item) = item {
            lists[usize::from(down)].push(
                json!({"index": index, "name": name(core, item.name, readable)?,
                "size": item.size, "flags": item.flags, "mode": item.mode()}),
            );
        }
        channels.push(item);
    }
    ensure!(header(core, address.address, ram)? == address, STALE());
    let down = channels.split_off(address.up);
    let [up_list, down_list] = lists;
    Ok((
        Attachment {
            header: address,
            up: channels,
            down,
        },
        json!({"up": up_list, "down": down_list}),
    ))
}

impl Attachment {
    fn poll(
        &self,
        core: &mut dyn MemoryInterface,
        ram: &[(u64, u64)],
        channel: usize,
        up: Channel,
        count: usize,
    ) -> Result<Vec<u8>> {
        let total = count.min(up.used());
        if total == 0 {
            return Ok(Vec::new());
        }
        let (first, second) = split(up.read, total, up.size);
        let mut bytes = vec![0; total];
        read(core, up.buffer + up.read as u64, &mut bytes[..first])?;
        if second > 0 {
            read(core, up.buffer, &mut bytes[first..])?;
        }
        self.check(core, ram)?;
        ensure!(
            self.current(core, ram, false, channel)?.read == up.read,
            STALE()
        );
        core.write_word_32(up.slot + 16, ((up.read + total) % up.size) as u32)?;
        core.flush()?;
        Ok(bytes)
    }

    fn current(
        &self,
        core: &mut dyn MemoryInterface,
        ram: &[(u64, u64)],
        down: bool,
        index: usize,
    ) -> Result<Channel> {
        let expected = (if down { &self.down } else { &self.up })
            .get(index)
            .copied()
            .flatten()
            .ok_or_else(CHANNEL)?;
        let mut bytes = [0; DESCRIPTOR];
        read(core, expected.slot, &mut bytes)?;
        let actual = Channel::decode(self.header, expected.slot, &bytes, ram)?.ok_or_else(STALE)?;
        ensure!(expected.same(actual), STALE());
        Ok(actual)
    }
    fn check(&self, core: &mut dyn MemoryInterface, ram: &[(u64, u64)]) -> Result<()> {
        ensure!(
            header(core, self.header.address, ram)? == self.header,
            STALE()
        );
        Ok(())
    }
}

fn split(offset: usize, count: usize, size: usize) -> (usize, usize) {
    (
        count.min(size - offset),
        count.saturating_sub(size - offset),
    )
}

// Satisfy small/empty rings first; divide the remaining budget among busy channels.
fn poll_budget(available: &[usize]) -> Vec<usize> {
    let mut order: Vec<_> = (0..available.len()).collect();
    order.sort_by_key(|&i| available[i]);
    let mut result = vec![0; available.len()];
    let mut remaining = memory::MAX_BYTES;
    for (n, i) in order.into_iter().enumerate() {
        result[i] = available[i].min(remaining / (available.len() - n));
        remaining -= result[i];
    }
    result
}

impl Rtt {
    pub fn run(
        &mut self,
        core: &mut dyn MemoryInterface,
        ram: &[(u64, u64)],
        readable: &[(u64, u64)],
        request: Request,
    ) -> Result<Value> {
        match request {
            Request::Stop => {
                self.attached = None;
                return Ok(json!({}));
            }
            Request::Start {
                address,
                size,
                exact,
            } => {
                self.attached = None;
                let found = if exact {
                    header(core, address, ram)?
                } else {
                    scan(core, address, size, ram)?
                };
                let (session, channels) = list(core, found, ram, readable)?;
                self.attached = Some(session);
                return Ok(json!({"address": found.address, "channels": channels}));
            }
            _ => (),
        }
        let attached = self
            .attached
            .as_ref()
            .ok_or(RttError("RTT_NOT_RUNNING", "RTT is not attached"))?;
        attached.check(core, ram)?;
        match request {
            Request::Channels => {
                let found = attached.header;
                let (session, channels) = list(core, found, ram, readable)?;
                self.attached = Some(session);
                Ok(json!({"address": found.address, "channels": channels}))
            }
            Request::Poll { channel, count } => {
                ensure!((1..=memory::MAX_BYTES).contains(&count), INVALID());
                let up = attached.current(core, ram, false, channel)?;
                Ok(json!({"bytes":attached.poll(core, ram, channel, up, count)?}))
            }
            Request::PollBatch { channels } => {
                ensure!(
                    !channels.is_empty()
                        && channels.len() <= MAX_SELECTED
                        && channels
                            .iter()
                            .enumerate()
                            .all(|(i, channel)| !channels[..i].contains(channel)),
                    INVALID()
                );
                let up = channels
                    .iter()
                    .map(|&index| attached.current(core, ram, false, index))
                    .collect::<Result<Vec<_>>>()?;
                let sizes = poll_budget(&up.iter().map(|c| c.used()).collect::<Vec<_>>());
                let mut chunks = Vec::new();
                for ((channel, descriptor), count) in channels.into_iter().zip(up).zip(sizes) {
                    match attached.poll(core, ram, channel, descriptor, count) {
                        Ok(bytes) => chunks.push(json!({"channel": channel, "bytes": bytes})),
                        Err(error) => {
                            // Earlier read offsets are already committed. Deliver that prefix before recovery.
                            eprintln!("RTT channel {channel}: {error:#}");
                            return Ok(json!({"chunks": chunks, "failedChannel": channel}));
                        }
                    }
                }
                Ok(json!({"chunks": chunks}))
            }
            Request::Send { channel, bytes } => {
                ensure!((1..=MAX_INPUT).contains(&bytes.len()), INVALID());
                let down = attached.current(core, ram, true, channel)?;
                let count = bytes.len().min(down.size - down.used() - 1);
                ensure!(
                    count > 0,
                    RttError("RTT_INPUT_BUSY", "RTT down buffer is full")
                );
                let bytes = &bytes[..count];
                let (first, second) = split(down.write, bytes.len(), down.size);
                core.write_8(down.buffer + down.write as u64, &bytes[..first])?;
                if second > 0 {
                    core.write_8(down.buffer, &bytes[first..])?;
                }
                attached.check(core, ram)?;
                ensure!(
                    attached.current(core, ram, true, channel)?.write == down.write,
                    STALE()
                );
                core.write_word_32(
                    down.slot + 12,
                    ((down.write + bytes.len()) % down.size) as u32,
                )?;
                core.flush()?;
                Ok(json!({"written": bytes.len()}))
            }
            Request::Snapshot { channels } => {
                ensure!(channels.len() <= MAX_SELECTED, INVALID());
                let mut values = Vec::with_capacity(channels.len());
                for index in channels {
                    values.push(attached.current(core, ram, false, index)?.snapshot(index));
                }
                attached.check(core, ram)?;
                Ok(json!({"snapshot":{"channels": values}}))
            }
            Request::SetMode { channel, mode } => {
                let requested = MODES
                    .iter()
                    .position(|&value| value == mode)
                    .ok_or(RttError("RTT_INVALID_MODE", "Invalid RTT channel mode"))?
                    as u32;
                let before = attached.current(core, ram, false, channel)?;
                let flags = (before.flags & !3) | requested;
                if flags == before.flags {
                    return Ok(json!({"channel": before.snapshot(channel), "changed": false}));
                }
                attached.check(core, ram)?;
                ensure!(
                    attached.current(core, ram, false, channel)?.flags == before.flags,
                    RttError(
                        "RTT_VALUE_CHANGED",
                        "RTT channel flags changed before writing"
                    )
                );
                core.write_word_32(before.slot + 20, flags)?;
                core.flush()?;
                attached.check(core, ram)?;
                let after = attached.current(core, ram, false, channel)?;
                ensure!(
                    after.flags == flags,
                    RttError("RTT_READBACK_MISMATCH", "RTT mode read-back differs")
                );
                Ok(json!({"channel": after.snapshot(channel), "changed": true}))
            }
            Request::Start { .. } | Request::Stop => unreachable!(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batched_poll_shares_the_byte_budget_and_reclaims_idle_capacity() {
        assert_eq!(poll_budget(&[0, 8192, 0]), [0, 4096, 0]);
        assert_eq!(poll_budget(&[8192, 8, 8192]), [2044, 8, 2044]);
        assert_eq!(poll_budget(&[1, 2, 3]), [1, 2, 3]);
    }

    #[test]
    fn rtt_header_and_ring_are_limited_to_verified_ram() {
        let ram = [(0x20000000, 0x20001000)];
        let mut raw = [0; HEADER];
        raw[..ID.len()].copy_from_slice(ID);
        raw[16] = 1;
        raw[20] = 1;
        let header = Header::decode(0x20000000, &raw, &ram).unwrap();
        assert_eq!(header.slot(true, 0).unwrap(), 0x20000030);
        assert!(Header::decode(0x20000fe0, &raw, &ram).is_err());
        let slot = header.slot(false, 0).unwrap();
        let mut descriptor = [0; DESCRIPTOR];
        descriptor[4..8].copy_from_slice(&0x20000100_u32.to_le_bytes());
        descriptor[8] = 32;
        descriptor[12] = 4;
        descriptor[16] = 30;
        let entry = Channel::decode(header, slot, &descriptor, &ram)
            .unwrap()
            .unwrap();
        assert_eq!(entry.used(), 6);
        assert_eq!(split(entry.read, entry.used(), entry.size), (2, 4));
        for address in [0x40000000_u32, 0x20000020, 0x20000ff0] {
            descriptor[4..8].copy_from_slice(&address.to_le_bytes());
            assert!(Channel::decode(header, slot, &descriptor, &ram).is_err());
        }
    }
}
