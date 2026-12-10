use crate::{
    engine::{Probe, compare_flash_chunk, reply, verify_flash_range, verify_flash_range_progress},
    flash_images::{self, Image},
    flash_targets::Chip,
    gdb::reset_and_halt_for_launch,
    memory::Elf,
    protocol::{self, Request},
};
use anyhow::{Result, ensure};
use probe_rs::{
    MemoryInterface, Permissions, Session,
    config::{Registry, Target},
    flashing::{DownloadOptions, FlashLoader, FlashProgress, ProgressEvent, ProgressOperation},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fmt,
    sync::mpsc::{Receiver, SyncSender},
    time::{Duration, Instant},
};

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
    #[serde(default)]
    target_description: Option<String>,
    probe: Probe,
    elf: String,
    elf_sha256: String,
}

enum PlanTarget {
    Known(Chip),
    Generic { chip_name: String },
}

enum PreparedCheck {
    KnownUid(String),
    GenericCpuid(u32),
}

pub(crate) struct FlashPlan {
    plan_target: PlanTarget,
    registry: Registry,
    target: Target,
    loader: FlashLoader,
    images: Vec<flash_images::ImageData>,
    image_bytes: usize,
    algorithm_name: String,
    preferred_algos: Vec<String>,
    algorithm_sha256: String,
}

pub(crate) struct Prepared {
    plan: FlashPlan,
    uid: Option<String>,
    check: PreparedCheck,
    pub(crate) session: Session,
    pub(crate) speed_khz: u32,
    pub(crate) probe_label: String,
}

pub(crate) fn observe_chip(
    core: &mut dyn MemoryInterface,
    name: &str,
) -> Result<Option<(u32, u16)>> {
    let Some(chip) = Chip::find(name) else {
        return Ok(None);
    };
    chip.observe(core).map(Some)
}

fn plan_elf(params: Prepare) -> Result<(FlashPlan, Probe)> {
    let custom_description = params.target_description.is_some();
    let registry = crate::engine::registry(params.target_description.as_deref())?;
    let plan = plan_images_with_registry(
        &params.chip,
        &[Image {
            file: params.elf,
            sha256: params.elf_sha256,
            format: "elf".to_owned(),
            offset: 0,
            address: None,
        }],
        registry,
        custom_description,
    )?;
    ensure!(params.probe.protocol == "swd", "Native Flash requires SWD");
    Ok((plan, params.probe))
}

pub(crate) fn plan_images_with_registry(
    chip_name: &str,
    images: &[Image],
    registry: Registry,
    custom_description: bool,
) -> Result<FlashPlan> {
    let (plan_target, target, data, algorithm_name, preferred_algos, algorithm_sha256) =
        if !custom_description
            && let Some(chip) = Chip::find(chip_name)
        {
            let data = flash_images::read(images, &[chip.range()])?;
            let target = chip.target(&registry)?;
            let raw = chip.flash_algorithm(&target)?;
            let algorithm_sha256 = format!("{:x}", Sha256::digest(serde_json::to_vec(raw)?));
            let algorithm_name = chip.algorithm().to_owned();
            (
                PlanTarget::Known(chip),
                target,
                data,
                algorithm_name.clone(),
                vec![algorithm_name],
                algorithm_sha256,
            )
        } else {
            let (target, banks) =
                crate::flash_targets::resolve_generic_target(chip_name, &registry)?;
            let data = flash_images::read(images, &banks)?;
            let algorithms = crate::flash_targets::select_algorithms(&target, &data)?;
            let algorithm_bytes = if algorithms.len() == 1 {
                serde_json::to_vec(algorithms[0])?
            } else {
                serde_json::to_vec(&algorithms)?
            };
            let algorithm_sha256 = format!("{:x}", Sha256::digest(algorithm_bytes));
            let preferred_algos: Vec<String> = algorithms
                .iter()
                .map(|algorithm| algorithm.name.clone())
                .collect();
            let algorithm_name = preferred_algos.join("+");
            (
                PlanTarget::Generic {
                    chip_name: chip_name.to_owned(),
                },
                target,
                data,
                algorithm_name,
                preferred_algos,
                algorithm_sha256,
            )
        };
    let mut loader = target.flash_loader();
    let mut image_bytes = 0;
    for (address, bytes) in data.iter().flatten() {
        image_bytes += bytes.len();
        loader.add_data(*address, bytes)?;
    }
    Ok(FlashPlan {
        plan_target,
        registry,
        target,
        loader,
        images: data,
        image_bytes,
        algorithm_name,
        preferred_algos,
        algorithm_sha256,
    })
}

impl FlashPlan {
    fn chip_name(&self) -> &str {
        match &self.plan_target {
            PlanTarget::Known(chip) => chip.name,
            PlanTarget::Generic { chip_name } => chip_name,
        }
    }

    fn identity(&self) -> Value {
        json!({
            "chip": self.chip_name(), "algorithm": self.algorithm_name,
            "algorithmSha256": self.algorithm_sha256, "imageBytes": self.image_bytes
        })
    }

    pub(crate) fn attach(self, probe: &Probe) -> Result<Prepared> {
        ensure!(probe.protocol == "swd", "Native Flash requires SWD");
        let (probe, probe_label, speed_khz) = probe.open()?;
        let mut session = probe.attach_with_registry(
            crate::arm_access::managed_target(self.target.clone()),
            Permissions::default(),
            &self.registry,
        )?;
        let (uid, check) = {
            let mut core = session.core(0)?;
            match &self.plan_target {
                PlanTarget::Known(chip) => {
                    let uid = chip.identify(&mut core)?;
                    (Some(uid.clone()), PreparedCheck::KnownUid(uid))
                }
                PlanTarget::Generic { chip_name } => {
                    let cpuid = crate::flash_targets::read_cpuid(&mut core, chip_name)?;
                    (None, PreparedCheck::GenericCpuid(cpuid))
                }
            }
        };
        Ok(Prepared {
            plan: self,
            uid,
            check,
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

fn emit_progress(tx: Option<&SyncSender<Vec<u8>>>, body: Value) {
    if let Some(tx) = tx {
        let _ = tx.try_send(protocol::control(&body));
    }
}

fn operation_index(operation: ProgressOperation) -> usize {
    match operation {
        ProgressOperation::Fill => 0,
        ProgressOperation::Erase => 1,
        ProgressOperation::Program => 2,
        ProgressOperation::Verify => 3,
    }
}

fn operation_phase(operation: ProgressOperation) -> &'static str {
    match operation {
        ProgressOperation::Fill => "fill",
        ProgressOperation::Erase => "erase",
        ProgressOperation::Program => "program",
        ProgressOperation::Verify => "verify",
    }
}

struct ProgressTracker<'a> {
    tx: Option<&'a SyncSender<Vec<u8>>>,
    totals: [u64; 4],
    done: [u64; 4],
    elapsed: [Duration; 4],
    started_at: [Option<Instant>; 4],
    last_emit: Option<Instant>,
}

impl<'a> ProgressTracker<'a> {
    fn new(tx: Option<&'a SyncSender<Vec<u8>>>) -> Self {
        Self {
            tx,
            totals: [0; 4],
            done: [0; 4],
            elapsed: [Duration::ZERO; 4],
            started_at: [None; 4],
            last_emit: None,
        }
    }

    fn handle(&mut self, event: ProgressEvent) {
        match event {
            ProgressEvent::AddProgressBar {
                operation,
                total: Some(total),
            } => {
                self.totals[operation_index(operation)] =
                    self.totals[operation_index(operation)].saturating_add(total);
            }
            ProgressEvent::Started(operation) => {
                let idx = operation_index(operation);
                self.started_at[idx] = Some(Instant::now());
                self.last_emit = None;
                emit_progress(
                    self.tx,
                    json!({
                        "event": "flashProgress",
                        "phase": operation_phase(operation),
                        "state": "start",
                        "done": self.done[idx],
                        "total": self.totals[idx]
                    }),
                );
            }
            ProgressEvent::Progress {
                operation,
                size,
                time,
            } => {
                let idx = operation_index(operation);
                self.done[idx] = self.done[idx].saturating_add(size);
                self.elapsed[idx] += time;
                let now = Instant::now();
                let total = self.totals[idx];
                let should_emit = self.last_emit.is_none_or(|prev| {
                    now.saturating_duration_since(prev) >= Duration::from_millis(100)
                }) || (total > 0 && self.done[idx] >= total);
                if should_emit {
                    self.last_emit = Some(now);
                    emit_progress(
                        self.tx,
                        json!({
                            "event": "flashProgress",
                            "phase": operation_phase(operation),
                            "state": "progress",
                            "done": self.done[idx],
                            "total": total
                        }),
                    );
                }
            }
            ProgressEvent::Finished(operation) => {
                let idx = operation_index(operation);
                let elapsed_ms = self.phase_ms(idx);
                let total = self.totals[idx].max(self.done[idx]);
                emit_progress(
                    self.tx,
                    json!({
                        "event": "flashProgress",
                        "phase": operation_phase(operation),
                        "state": "done",
                        "done": self.done[idx],
                        "total": total,
                        "elapsedMs": elapsed_ms
                    }),
                );
            }
            _ => {}
        }
    }

    fn phase_ms(&self, idx: usize) -> u64 {
        let reported = self.elapsed[idx].as_millis() as u64;
        if reported > 0 {
            reported
        } else {
            self.started_at[idx]
                .map(|started| started.elapsed().as_millis() as u64)
                .unwrap_or(0)
        }
    }

    fn durations_ms(&self) -> (u64, u64, u64) {
        (self.phase_ms(0), self.phase_ms(1), self.phase_ms(2))
    }
}

impl Prepared {
    pub(crate) fn verify_debug_elf(&mut self, elf: &Elf) -> Result<()> {
        let mut core = self.session.core(0)?;
        self.plan.check_elf(elf, |address, expected| {
            verify_flash_range(&mut core, address, expected)
        })
    }

    pub(crate) fn perform(
        &mut self,
        program: bool,
        halt_after: bool,
        progress_tx: Option<&SyncSender<Vec<u8>>>,
    ) -> Result<Value> {
        let overall_start = Instant::now();
        let count = self.plan.images.len();
        let fail = |code, phase, message, verified, verified_bytes, unknown| FlashFailure {
            error: FlashError(code, message),
            details: json!({ "flashPhase": phase, "imageResults": image_results(count, verified, unknown),
                "verifiedBytes": verified_bytes, "resultUnknown": unknown, "reset": false }),
        };
        let verify_result: Result<(), (&'static str, String)> =
            match (&self.plan.plan_target, &self.check) {
                (PlanTarget::Known(chip), PreparedCheck::KnownUid(expected_uid)) => match self
                    .session
                    .core(0)
                    .map_err(anyhow::Error::from)
                    .and_then(|mut core| chip.identify(&mut core))
                {
                    Ok(uid) if uid == *expected_uid => Ok(()),
                    Ok(_) => Err((
                        "PROBE_TARGET_MISMATCH",
                        "MCU unique ID changed after Flash preparation".into(),
                    )),
                    Err(error) => Err(("PROBE_TARGET_MISMATCH", format!("{error:#}"))),
                },
                (
                    PlanTarget::Generic { chip_name },
                    PreparedCheck::GenericCpuid(expected_cpuid),
                ) => match self
                    .session
                    .core(0)
                    .map_err(anyhow::Error::from)
                    .and_then(|mut core| crate::flash_targets::read_cpuid(&mut core, chip_name))
                {
                    Ok(cpuid) if cpuid == *expected_cpuid => Ok(()),
                    Ok(_) => Err((
                        "PROBE_TARGET_MISMATCH",
                        "Core CPUID changed after Flash preparation".into(),
                    )),
                    Err(error) => Err(("PROBE_TARGET_MISMATCH", error.to_string())),
                },
                _ => Err((
                    "PROBE_TARGET_MISMATCH",
                    "Flash target identity state mismatch".into(),
                )),
            };
        if let Err((code, message)) = verify_result {
            return Err(fail(code, "preflight", message, 0, 0, false).into());
        }
        let mut fill_ms = 0u64;
        let mut erase_ms = 0u64;
        let mut program_ms = 0u64;
        if program {
            let mut tracker = ProgressTracker::new(progress_tx);
            {
                let mut options = DownloadOptions::new();
                options.keep_unwritten_bytes = true;
                options
                    .preferred_algos
                    .extend(self.plan.preferred_algos.iter().cloned());
                options.progress = FlashProgress::new(|event| tracker.handle(event));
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
            (fill_ms, erase_ms, program_ms) = tracker.durations_ms();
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
        let verify_start = Instant::now();
        let verify_total = self.plan.image_bytes as u64;
        emit_progress(
            progress_tx,
            json!({
                "event": "flashProgress",
                "phase": "verify",
                "state": "start",
                "done": 0,
                "total": verify_total
            }),
        );
        let mut verified_bytes = 0usize;
        let mut verify_last_emit: Option<Instant> = None;
        for (index, image) in self.plan.images.iter().enumerate() {
            for (address, data) in image {
                let base_verified = verified_bytes;
                let mut chunk_verified = 0usize;
                verify_flash_range_progress(&mut core, *address, data, |chunk| {
                    chunk_verified += chunk;
                    let done = (base_verified + chunk_verified) as u64;
                    let now = Instant::now();
                    if verify_last_emit.is_none_or(|prev| {
                        now.saturating_duration_since(prev) >= Duration::from_millis(100)
                    }) || done >= verify_total
                    {
                        verify_last_emit = Some(now);
                        emit_progress(
                            progress_tx,
                            json!({
                                "event": "flashProgress",
                                "phase": "verify",
                                "state": "progress",
                                "done": done,
                                "total": verify_total
                            }),
                        );
                    }
                })
                .map_err(|error| {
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
        let verify_ms = verify_start.elapsed().as_millis() as u64;
        emit_progress(
            progress_tx,
            json!({
                "event": "flashProgress",
                "phase": "verify",
                "state": "done",
                "done": verified_bytes as u64,
                "total": verify_total,
                "elapsedMs": verify_ms
            }),
        );
        if program {
            emit_progress(
                progress_tx,
                json!({
                    "event": "flashProgress",
                    "phase": "reset",
                    "state": "start"
                }),
            );
            let reset = if halt_after {
                reset_and_halt_for_launch(&mut core)
            } else {
                core.reset().map_err(anyhow::Error::from)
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
            emit_progress(
                progress_tx,
                json!({
                    "event": "flashProgress",
                    "phase": "reset",
                    "state": "done"
                }),
            );
        }
        Ok(json!({
            "verifiedBytes": verified_bytes,
            "reset": program,
            "imageResults": image_results(count, count, false),
            "elapsedMs": overall_start.elapsed().as_millis() as u64,
            "fillMs": fill_ms,
            "eraseMs": erase_ms,
            "programMs": program_ms,
            "verifyMs": verify_ms
        }))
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
            ("flash.program", true) => prepared.perform(true, false, Some(&tx)),
            ("flash.verify", true) => prepared.perform(false, false, Some(&tx)),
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
    fn profiled_and_generic_builtin_chips_are_distinguished() {
        assert!(Chip::find("STM32F407ZG").is_none());
        assert!(Chip::find("STM32H750VB").is_some());
        let registry = Registry::from_builtin_families();
        assert!(crate::flash_targets::resolve_generic_target("nrf51822_xxAC", &registry).is_ok());
    }

    #[test]
    fn debug_elf_guard_checks_staged_bytes_and_reads_only_uncovered_spans() {
        let elf = Elf {
            bytes: (1..=9).collect(),
            ram: vec![],
            heap_stack: None,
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

    #[test]
    fn progress_tracker_emits_start_progress_and_done_events_with_durations() {
        let (tx, rx) = std::sync::mpsc::sync_channel(16);
        let mut tracker = ProgressTracker::new(Some(&tx));
        tracker.handle(ProgressEvent::AddProgressBar {
            operation: ProgressOperation::Program,
            total: Some(4096),
        });
        tracker.handle(ProgressEvent::Started(ProgressOperation::Program));
        tracker.handle(ProgressEvent::Progress {
            operation: ProgressOperation::Program,
            size: 2048,
            time: Duration::from_millis(120),
        });
        tracker.handle(ProgressEvent::Progress {
            operation: ProgressOperation::Program,
            size: 2048,
            time: Duration::from_millis(130),
        });
        tracker.handle(ProgressEvent::Finished(ProgressOperation::Program));
        assert_eq!(tracker.durations_ms(), (0, 0, 250));
        let frames: Vec<Value> = rx
            .try_iter()
            .map(|frame| serde_json::from_slice(&frame[5..]).unwrap())
            .collect();
        assert_eq!(frames.len(), 4);
        assert_eq!(frames[0]["phase"], "program");
        assert_eq!(frames[0]["state"], "start");
        assert_eq!(frames[1]["state"], "progress");
        assert_eq!(frames[1]["done"], 2048);
        assert_eq!(frames[2]["done"], 4096);
        assert_eq!(frames[3]["state"], "done");
        assert_eq!(frames[3]["elapsedMs"], 250);
    }
}
