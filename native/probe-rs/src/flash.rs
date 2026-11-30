use crate::{
    engine::{Probe, compare_flash_chunk, reply, verify_flash_range},
    flash_images::{self, Image},
    memory::Elf,
    protocol::Request,
};
use anyhow::{Context, Result, ensure};
use probe_rs::{
    Core, MemoryInterface, Permissions, Session,
    config::{Registry, Target},
    flashing::{DownloadOptions, FlashLoader},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fmt,
    sync::mpsc::{Receiver, SyncSender},
};

const FLASH_START: u64 = 0x0800_0000;

struct Chip {
    name: &'static str,
    algorithm: &'static str,
    id_address: u64,
    id: u32,
    size_address: u64,
    size_kib: u16,
    uid_address: u64,
}

fn chip(name: &str) -> Result<Chip> {
    Ok(match name {
        "STM32H750VB" | "STM32H750VBTx" => Chip {
            name: "STM32H750VB",
            algorithm: "stm32h7x_2048",
            id_address: 0x5c00_1000,
            id: 0x450,
            size_address: 0x1ff1_e880,
            size_kib: 128,
            uid_address: 0x1ff1_e800,
        },
        "STM32F407VG" | "STM32F407VGTx" => Chip {
            name: "STM32F407VG",
            algorithm: "stm32f4xx_1024",
            id_address: 0xe004_2000,
            id: 0x413,
            size_address: 0x1fff_7a22,
            size_kib: 1024,
            uid_address: 0x1fff_7a10,
        },
        _ => {
            return Err(FlashError(
                "PROBE_RS_FLASH_UNSUPPORTED",
                "No supported internal Flash geometry for this MCU".into(),
            )
            .into());
        }
    })
}

#[derive(Debug)]
pub(crate) struct FlashError(pub(crate) &'static str, pub(crate) String);

impl fmt::Display for FlashError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.1)
    }
}
impl std::error::Error for FlashError {}

#[derive(Debug)]
pub(crate) struct FlashFailure {
    pub(crate) error: FlashError,
    pub(crate) details: Value,
}
impl fmt::Display for FlashFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.error.fmt(f)
    }
}
impl std::error::Error for FlashFailure {}

fn image_results(count: usize, verified: usize, unknown: bool) -> Vec<Value> {
    (0..count)
        .map(|index| {
            json!({"index": index, "state": if index < verified { "verified" }
        else if unknown { "unknown" } else { "notStarted" }})
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Prepare {
    chip: String,
    probe: Probe,
    elf: String,
    elf_sha256: String,
}

pub(crate) struct FlashPlan {
    chip: Chip,
    registry: Registry,
    target: Target,
    loader: FlashLoader,
    images: Vec<flash_images::ImageData>,
    image_bytes: usize,
    algorithm_sha256: String,
}

pub(crate) struct Prepared {
    plan: FlashPlan,
    uid: String,
    pub(crate) session: Session,
    pub(crate) speed_khz: u32,
    pub(crate) probe_label: String,
}

pub(crate) fn observe_chip(
    core: &mut dyn MemoryInterface,
    name: &str,
) -> Result<Option<(u32, u16)>> {
    let Ok(chip) = chip(name) else {
        return Ok(None);
    };
    Ok(Some((
        core.read_word_32(chip.id_address)? & 0xfff,
        core.read_word_16(chip.size_address)?,
    )))
}

fn identify(core: &mut Core<'_>, chip: &Chip) -> Result<String> {
    let id = core.read_word_32(chip.id_address)? & 0xfff;
    let size = core.read_word_16(chip.size_address)?;
    if id != chip.id || size != chip.size_kib {
        return Err(FlashError(
            "PROBE_TARGET_MISMATCH",
            format!(
                "Expected {} device ID 0x{:03x} with {} KiB Flash, read 0x{id:03x} with {size} KiB",
                chip.name, chip.id, chip.size_kib
            ),
        )
        .into());
    }
    let mut uid = [0u32; 3];
    core.read_32(chip.uid_address, &mut uid)?;
    ensure!(
        uid != [0; 3] && uid != [u32::MAX; 3],
        "MCU unique ID is unavailable"
    );
    Ok(format!("{:08x}{:08x}{:08x}", uid[0], uid[1], uid[2]))
}

fn plan_elf(params: Prepare) -> Result<(FlashPlan, Probe)> {
    let plan = plan_images(
        &params.chip,
        &[Image {
            file: params.elf,
            sha256: params.elf_sha256,
            format: "elf".to_owned(),
            offset: 0,
            address: None,
        }],
    )?;
    ensure!(params.probe.protocol == "swd", "Native Flash requires SWD");
    Ok((plan, params.probe))
}

pub(crate) fn plan_images(chip_name: &str, images: &[Image]) -> Result<FlashPlan> {
    let chip = chip(chip_name)?;
    let limit = FLASH_START + u64::from(chip.size_kib) * 1024;
    let data = flash_images::read(images, FLASH_START..limit)?;
    let registry = Registry::from_builtin_families();
    let target = registry.get_target_by_name(chip.name)?;
    ensure!(target.cores.len() == 1, "Native Flash requires one core");
    ensure!(
        target.memory_map.iter().any(|region| region
            .as_nvm_region()
            .is_some_and(|bank| bank.range == (FLASH_START..limit))),
        "Built-in target has a different internal Flash bank"
    );
    let raw = target
        .flash_algorithms
        .iter()
        .find(|algorithm| algorithm.name == chip.algorithm)
        .context("Missing built-in Flash algorithm")?;
    let props = &raw.flash_properties;
    ensure!(
        props.address_range.start == FLASH_START
            && props.address_range.end >= limit
            && props.page_size > 0
            && limit.is_multiple_of(u64::from(props.page_size)),
        "Built-in algorithm does not cover the Flash bank"
    );
    let last = props
        .sectors
        .iter()
        .rev()
        .find(|sector| sector.address < limit - FLASH_START)
        .context("Missing erase geometry for the Flash bank")?;
    ensure!(
        last.size > 0 && (limit - FLASH_START - last.address).is_multiple_of(last.size),
        "An erase sector crosses the Flash bank boundary"
    );
    let algorithm_sha256 = format!("{:x}", Sha256::digest(serde_json::to_vec(raw)?));
    let mut loader = target.flash_loader();
    let mut image_bytes = 0;
    for (address, bytes) in data.iter().flatten() {
        image_bytes += bytes.len();
        loader.add_data(*address, bytes)?;
    }
    Ok(FlashPlan {
        chip,
        registry,
        target,
        loader,
        images: data,
        image_bytes,
        algorithm_sha256,
    })
}

impl FlashPlan {
    fn identity(&self) -> Value {
        json!({
            "chip": self.chip.name, "algorithm": self.chip.algorithm,
            "algorithmSha256": self.algorithm_sha256, "imageBytes": self.image_bytes
        })
    }

    pub(crate) fn attach(self, probe: &Probe) -> Result<Prepared> {
        ensure!(probe.protocol == "swd", "Native Flash requires SWD");
        let (probe, probe_label, speed_khz) = probe.open()?;
        let mut session = probe.attach_with_registry(
            self.target.clone(),
            Permissions::default(),
            &self.registry,
        )?;
        let uid = identify(&mut session.core(0)?, &self.chip)?;
        Ok(Prepared {
            plan: self,
            uid,
            session,
            speed_khz,
            probe_label,
        })
    }

    pub(crate) fn check_elf(
        &self,
        elf: &Elf,
        verify_uncovered: impl FnMut(u64, &[u8]) -> Result<()>,
    ) -> Result<()> {
        let blocks: Vec<_> = self.loader.data().collect();
        check_elf_overlay(elf, &blocks, verify_uncovered)
    }
}

// Bytes covered by the new image must match its symbols. Everything else must already match the target.
fn check_elf_overlay(
    elf: &Elf,
    blocks: &[(u64, &[u8])],
    mut verify_uncovered: impl FnMut(u64, &[u8]) -> Result<()>,
) -> Result<()> {
    for &(start, offset, size) in &elf.flash {
        let end = start + size as u64;
        let expected = &elf.bytes[offset..offset + size];
        let mut cursor = start;
        let first = blocks.partition_point(|(base, bytes)| *base + bytes.len() as u64 <= start);
        let expected_slice =
            |from: u64, to: u64| &expected[(from - start) as usize..(to - start) as usize];
        for &(base, bytes) in blocks[first..].iter().take_while(|(base, _)| *base < end) {
            if cursor < base {
                verify_uncovered(cursor, expected_slice(cursor, base))?;
                cursor = base;
            }
            let limit = end.min(base + bytes.len() as u64);
            let actual = &bytes[(cursor - base) as usize..(limit - base) as usize];
            compare_flash_chunk(cursor, expected_slice(cursor, limit), actual)?;
            cursor = limit;
        }
        if cursor < end {
            verify_uncovered(cursor, expected_slice(cursor, end))?;
        }
    }
    Ok(())
}

impl Prepared {
    pub(crate) fn verify_debug_elf(&mut self, elf: &Elf) -> Result<()> {
        let mut core = self.session.core(0)?;
        self.plan.check_elf(elf, |address, expected| {
            verify_flash_range(&mut core, address, expected)
        })
    }

    pub(crate) fn perform(&mut self, program: bool, halt_after: bool) -> Result<Value> {
        let count = self.plan.images.len();
        let fail = |code, phase, message, verified, verified_bytes, unknown| FlashFailure {
            error: FlashError(code, message),
            details: json!({ "flashPhase": phase, "imageResults": image_results(count, verified, unknown),
                "verifiedBytes": verified_bytes, "resultUnknown": unknown, "reset": false }),
        };
        let confirmed = self
            .session
            .core(0)
            .map_err(anyhow::Error::from)
            .and_then(|mut core| identify(&mut core, &self.plan.chip));
        match confirmed {
            Ok(uid) if uid == self.uid => (),
            Ok(_) => {
                return Err(fail(
                    "PROBE_TARGET_MISMATCH",
                    "preflight",
                    "MCU unique ID changed after Flash preparation".into(),
                    0,
                    0,
                    false,
                )
                .into());
            }
            Err(error) => {
                return Err(fail(
                    "PROBE_TARGET_MISMATCH",
                    "preflight",
                    error.to_string(),
                    0,
                    0,
                    false,
                )
                .into());
            }
        }
        if program {
            let mut options = DownloadOptions::new();
            options.keep_unwritten_bytes = true;
            options
                .preferred_algos
                .push(self.plan.chip.algorithm.to_owned());
            self.plan
                .loader
                .commit(&mut self.session, options)
                .map_err(|error| {
                    fail(
                        "PROBE_RS_FLASH_RESULT_UNKNOWN",
                        "program",
                        format!("Flash programming did not complete: {error:#}"),
                        0,
                        0,
                        true,
                    )
                })?;
        }
        let verify_code = if program {
            "PROBE_RS_FLASH_RESULT_UNKNOWN"
        } else {
            "PROBE_RS_FLASH_VERIFY_FAILED"
        };
        let mut core = self.session.core(0).map_err(|error| {
            fail(
                verify_code,
                "verify",
                format!("Flash read-back could not start: {error:#}"),
                0,
                0,
                true,
            )
        })?;
        let mut verified_bytes = 0;
        for (index, image) in self.plan.images.iter().enumerate() {
            for (address, data) in image {
                verify_flash_range(&mut core, *address, data).map_err(|error| {
                    fail(
                        verify_code,
                        "verify",
                        format!("Flash read-back failed: {error:#}"),
                        index,
                        verified_bytes,
                        true,
                    )
                })?;
                verified_bytes += data.len();
            }
        }
        if program {
            let reset = if halt_after {
                core.reset_and_halt(std::time::Duration::from_secs(1))
                    .map(|_| ())
            } else {
                core.reset()
            };
            reset.map_err(|error| {
                fail(
                    "PROBE_RS_FLASH_RESET_FAILED",
                    "reset",
                    format!("Flash was written and verified, but reset failed: {error:#}"),
                    count,
                    verified_bytes,
                    false,
                )
            })?;
        }
        Ok(json!({"verifiedBytes": verified_bytes, "reset": program,
            "imageResults": image_results(count, count, false)}))
    }
}

pub(crate) fn run(
    first: Request,
    rx: Receiver<Result<Request>>,
    tx: SyncSender<Vec<u8>>,
) -> Result<()> {
    let (plan, probe) = match serde_json::from_value(first.params)
        .map_err(anyhow::Error::from)
        .and_then(plan_elf)
    {
        Ok(plan) => plan,
        Err(error) => return reply(&tx, first.id, Err(error)),
    };
    reply(&tx, first.id, Ok(plan.identity()))?;
    let Ok(attach) = rx.recv() else { return Ok(()) };
    let attach = attach?;
    let mut prepared = match (attach.method.as_str(), attach.params.is_null()) {
        ("stop", true) => return reply(&tx, attach.id, Ok(Value::Null)),
        ("flash.attach", true) => match plan.attach(&probe) {
            Ok(prepared) => prepared,
            Err(error) => return reply(&tx, attach.id, Err(error)),
        },
        _ => {
            return reply(
                &tx,
                attach.id,
                Err(anyhow::anyhow!("Invalid Flash attachment")),
            );
        }
    };
    reply(
        &tx,
        attach.id,
        Ok(json!({ "uid": prepared.uid, "speedKhz": prepared.speed_khz })),
    )?;
    if let Ok(request) = rx.recv() {
        let request = request?;
        let result = match (request.method.as_str(), request.params.is_null()) {
            ("flash.program", true) => prepared.perform(true, false),
            ("flash.verify", true) => prepared.perform(false, false),
            ("stop", true) => Ok(Value::Null),
            _ => Err(anyhow::anyhow!("Invalid Flash operation")),
        };
        drop(prepared);
        reply(&tx, request.id, result)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_results_keep_original_order_and_only_claim_verified_images() {
        assert_eq!(
            image_results(3, 2, true),
            vec![
                json!({"index": 0, "state": "verified"}),
                json!({"index": 1, "state": "verified"}),
                json!({"index": 2, "state": "unknown"})
            ]
        );
        assert_eq!(image_results(1, 0, false)[0]["state"], "notStarted");
    }

    #[test]
    fn flash_is_limited_to_the_builtin_chips() {
        assert!(chip("STM32C593RGT6").is_err());
        assert!(chip("STM32H750VB").is_ok());
    }

    #[test]
    fn debug_elf_guard_checks_staged_bytes_and_reads_only_uncovered_spans() {
        let elf = Elf {
            bytes: (1..=9).collect(),
            ram: vec![],
            flash: vec![(0x100, 0, 9)],
        };
        let blocks: &[(u64, &[u8])] = &[(0xff, &[0, 1, 2]), (0x104, &[5, 6]), (0x108, &[9, 10])];
        let mut uncovered = Vec::new();
        check_elf_overlay(&elf, blocks, |address, bytes| {
            uncovered.push((address, bytes.to_vec()));
            Ok(())
        })
        .unwrap();
        assert_eq!(uncovered, [(0x102, vec![3, 4]), (0x106, vec![7, 8])]);
        let error = check_elf_overlay(&elf, &[(0x104, &[0])], |_, _| Ok(())).unwrap_err();
        assert!(error.to_string().contains("0x00000104"));
        let error =
            check_elf_overlay(&elf, blocks, |_, _| anyhow::bail!("target mismatch")).unwrap_err();
        assert_eq!(error.to_string(), "target mismatch");
    }
}
