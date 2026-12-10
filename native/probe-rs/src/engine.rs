use crate::clock::{Clock, SystemClock, TimerResolutionGuard};
use crate::{
    flash,
    flash_images::Image,
    gdb::{DebugCore, Server},
    memory::{self, Elf, Range},
    passive::{self, LiveMemory, PassiveMemory, PassivePort, ProbeKind},
    protocol::{self, Batch, Request},
    rtt,
};
use anyhow::{Context, Result, bail, ensure};
use probe_rs::{
    CoreStatus, MemoryInterface, Permissions,
    config::Registry,
    probe::{
        DebugProbeError, DebugProbeInfo, DebugProbeSelector, ProbeFactory, WireProtocol,
        cmsisdap::CmsisDapFactory, jlink::JLinkFactory, stlink::StLinkFactory,
    },
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    sync::mpsc::{Receiver, SyncSender, TryRecvError, TrySendError},
    time::Duration,
};

pub(crate) fn bounded_file(path: &str, limit: usize) -> Result<Vec<u8>> {
    let file = fs::File::open(path)?;
    ensure!(file.metadata()?.is_file(), "Expected a regular file");
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= limit, "Input file exceeds its byte budget");
    Ok(bytes)
}

fn usb_family(info: &DebugProbeInfo) -> Option<&'static str> {
    if info.is_probe_type::<CmsisDapFactory>() {
        Some("cmsis-dap")
    } else if info.is_probe_type::<StLinkFactory>() {
        Some("stlink")
    } else if info.is_probe_type::<JLinkFactory>() {
        Some("jlink")
    } else {
        None
    }
}

fn list_supported_probes(selector: Option<&DebugProbeSelector>) -> (Vec<DebugProbeInfo>, bool) {
    match selector {
        Some(selector) if selector.vendor_id == 0x1366 => (
            JLinkFactory
                .list_probes()
                .into_iter()
                .map(|probe| probe.info)
                .collect(),
            false,
        ),
        Some(selector) if selector.vendor_id == 0x0483 => {
            let stlink: Vec<_> = StLinkFactory
                .list_probes()
                .into_iter()
                .map(|probe| probe.info)
                .collect();
            if !stlink.is_empty() {
                return (stlink, false);
            }
            let (cmsis_dap, partial) = CmsisDapFactory.list_probes_bounded(Some(selector));
            (
                cmsis_dap.into_iter().map(|probe| probe.info).collect(),
                partial,
            )
        }
        Some(selector) => {
            let (cmsis_dap, partial) = CmsisDapFactory.list_probes_bounded(Some(selector));
            (
                cmsis_dap.into_iter().map(|probe| probe.info).collect(),
                partial,
            )
        }
        None => {
            let (cmsis_dap, partial) = CmsisDapFactory.list_probes_bounded(None);
            let probes = StLinkFactory
                .list_probes()
                .into_iter()
                .chain(JLinkFactory.list_probes())
                .chain(cmsis_dap)
                .map(|probe| probe.info)
                .collect();
            (probes, partial)
        }
    }
}

fn catalog_from_probes(probes: &[DebugProbeInfo], partial: bool) -> Value {
    let devices: Vec<_> = probes.iter().filter_map(|info| {
        let family = usb_family(info)?;
        let serial = info.serial_number.as_deref().filter(|value| !value.is_empty() && value.len() <= 256)?;
        Some(json!({"family": family, "serial": serial, "vid": format!("{:04x}", info.vendor_id),
            "pid": format!("{:04x}", info.product_id), "name": info.identifier.chars().take(256).collect::<String>()}))
    }).take(257).collect();
    json!({"protocol": 1, "partial": partial, "devices": devices})
}

pub(crate) fn probe_catalog() -> Value {
    let (probes, partial) = list_supported_probes(None);
    catalog_from_probes(&probes, partial)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChipRead {
    chip: String,
    target_description: Option<String>,
    probe: Probe,
}

pub(crate) fn registry(description: Option<&str>) -> Result<Registry> {
    let mut registry = Registry::from_builtin_families();
    if let Some(description) = description {
        let yaml = bounded_file(description, 4 * 1024 * 1024)?;
        registry.add_target_family_from_yaml(std::str::from_utf8(&yaml)?)?;
    }
    Ok(registry)
}

fn chip_info(core: &mut dyn LiveMemory, chip: &str) -> Result<Value> {
    let cpuid = core
        .read_word_32(0xE000_ED00)
        .context("Read Cortex-M CPUID at 0xe000ed00")?;
    let target_state = match core.status().context("Read Cortex-M run state")? {
        CoreStatus::Running => "running",
        CoreStatus::Sleeping => "sleeping",
        CoreStatus::Halted(_) => "halted",
        CoreStatus::LockedUp => "locked",
        _ => "unknown",
    };
    let mut info = json!({"cpuid": cpuid, "targetState": target_state});
    if let Some((device_id, flash_kib)) = flash::observe_chip(core, chip)? {
        info["deviceId"] = json!(format!("0x{device_id:03X}"));
        info["flashSize"] = json!(format!("{flash_kib} KiB"));
    }
    Ok(info)
}

fn read_chip(request: ChipRead) -> Result<Value> {
    let registry = registry(request.target_description.as_deref())?;
    let target = registry.get_target_by_name(&request.chip)?;
    ensure!(
        target.cores.len() == 1 && target.cores[0].core_type.is_cortex_m(),
        "Chip info requires one Cortex-M core"
    );
    let (probe, _, _) = request.probe.open()?;
    let mut port = PassivePort::open(probe, &target)?;
    chip_info(&mut port.memory()?, &request.chip)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Init {
    chip: String,
    elf: String,
    elf_sha256: String,
    target_description: Option<String>,
    vendor_id: u16,
    product_id: u16,
    serial: String,
    speed_khz: u32,
    #[serde(default)]
    adaptive_speed: bool,
    protocol: String,
    debug: Option<DebugInit>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DebugInit {
    launch: bool,
    images: Vec<Image>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Probe {
    pub(crate) vendor_id: u16,
    pub(crate) product_id: u16,
    pub(crate) serial: String,
    pub(crate) speed_khz: u32,
    pub(crate) protocol: String,
}

impl Probe {
    pub(crate) fn open(&self) -> Result<(probe_rs::probe::Probe, String, u32)> {
        let (probe, label, speed, _) = self.open_with_kind()?;
        Ok((probe, label, speed))
    }

    pub(crate) fn open_with_kind(
        &self,
    ) -> Result<(probe_rs::probe::Probe, String, u32, ProbeKind)> {
        ensure!(
            !self.serial.is_empty() && self.serial.len() <= 256,
            "Exact probe serial required"
        );
        ensure!(
            (1..=50000).contains(&self.speed_khz),
            "Invalid SWD/JTAG speed"
        );
        // Do not spend the descriptor budget on unrelated CMSIS-DAP identities when opening.
        // J-Link serial normalization is applied below to both the selector and discovered identity.
        let selector = DebugProbeSelector {
            vendor_id: self.vendor_id,
            product_id: self.product_id,
            serial_number: (self.vendor_id != 0x1366).then(|| self.serial.clone()),
            interface: None,
        };
        let (infos, partial) = list_supported_probes(Some(&selector));
        let matched: Vec<_> = infos
            .iter()
            .filter(|info| {
                usb_family(info).is_some()
                    && crate::identity::matches(
                        self.vendor_id,
                        self.product_id,
                        &self.serial,
                        info.vendor_id,
                        info.product_id,
                        info.serial_number.as_deref(),
                    )
            })
            .collect();
        let selected = unique_probe(&matched, partial)?;
        let family = usb_family(selected).unwrap_or("cmsis-dap");
        let mut probe = selected.open()?;
        let kind = match family {
            "stlink" => ProbeKind::StLink,
            "jlink" => ProbeKind::JLink,
            _ => {
                if probe.get_name().starts_with("CMSIS-DAP V2") {
                    ProbeKind::CmsisDapV2
                } else {
                    ProbeKind::CmsisDapV1
                }
            }
        };
        probe.select_protocol(match self.protocol.as_str() {
            "swd" => WireProtocol::Swd,
            "jtag" => WireProtocol::Jtag,
            _ => bail!("Invalid transport"),
        })?;
        let speed = set_probe_speed(&mut probe, self.speed_khz)?;
        Ok((probe, selected.to_string(), speed, kind))
    }
}

fn set_probe_speed(probe: &mut probe_rs::probe::Probe, requested_khz: u32) -> Result<u32> {
    match probe.set_speed(requested_khz) {
        Ok(speed) => Ok(speed),
        Err(DebugProbeError::UnsupportedSpeed(_)) => {
            for candidate in [8000, 4000, 2000, 1000] {
                if candidate >= requested_khz {
                    continue;
                }
                if let Ok(speed) = probe.set_speed(candidate) {
                    return Ok(speed);
                }
            }
            Err(DebugProbeError::UnsupportedSpeed(requested_khz).into())
        }
        Err(error) => Err(error.into()),
    }
}

#[derive(Debug)]
enum ProbeSelectionError {
    Ambiguous,
    Incomplete,
    NotFound,
}

fn unique_probe<'a>(matched: &[&'a DebugProbeInfo], partial: bool) -> Result<&'a DebugProbeInfo> {
    match matched {
        [_, _, ..] => Err(ProbeSelectionError::Ambiguous.into()),
        _ if partial => Err(ProbeSelectionError::Incomplete.into()),
        [selected] => Ok(*selected),
        [] => Err(ProbeSelectionError::NotFound.into()),
    }
}

impl ProbeSelectionError {
    fn code(&self) -> &'static str {
        match self {
            Self::Ambiguous => "PROBE_RS_PROBE_AMBIGUOUS",
            Self::Incomplete => "PROBE_RS_PROBE_INVENTORY_INCOMPLETE",
            Self::NotFound => "PROBE_RS_PROBE_NOT_FOUND",
        }
    }
}
impl std::fmt::Display for ProbeSelectionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Ambiguous => "More than one USB probe matches the selected identity",
            Self::Incomplete => "USB enumeration could not confirm the selected probe",
            Self::NotFound => "The selected USB probe was not found by probe-rs",
        })
    }
}
impl std::error::Error for ProbeSelectionError {}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Plan {
    generation: u32,
    recipes: Vec<Vec<Range>>,
    graph: bool,
    sidebar: bool,
    graph_interval_ms: f64,
    unlimited: bool,
    enabled: bool,
}
impl Plan {
    fn validate(&self, allowed: &[(u64, u64)]) -> Result<()> {
        ensure!(
            self.generation > 0 && self.recipes.len() == 4,
            "Invalid plan generation/recipes"
        );
        ensure!(
            self.graph_interval_ms.is_finite() && (5.0..=10000.0).contains(&self.graph_interval_ms),
            "Invalid interval"
        );
        for recipe in &self.recipes {
            memory::validate_ranges(recipe, allowed)?;
        }
        Ok(())
    }
}

#[derive(Default)]
struct Schedule {
    graph: Option<f64>,
    sidebar: Option<f64>,
    missed: u64,
    reported: u64,
    report_at: f64,
}
impl Schedule {
    fn due(&mut self, plan: &Plan, now: f64) -> u8 {
        fn advance(deadline: &mut Option<f64>, now: f64, period: f64) -> Option<u64> {
            let next = deadline.unwrap_or(now);
            if now < next {
                return None;
            }
            let missed = ((now - next) / period).floor() as u64;
            *deadline = Some(next + (missed as f64 + 1.0) * period);
            Some(missed)
        }
        let graph_slots = if plan.graph && !plan.unlimited {
            advance(&mut self.graph, now, plan.graph_interval_ms)
        } else {
            None
        };
        let sidebar_slots = if plan.sidebar {
            advance(&mut self.sidebar, now, 50.0)
        } else {
            None
        };
        self.missed += if plan.graph {
            graph_slots
        } else {
            sidebar_slots
        }
        .unwrap_or(0);
        let graph = plan.graph && (plan.unlimited || graph_slots.is_some());
        let sidebar = sidebar_slots.is_some();
        u8::from(graph) | (u8::from(sidebar) << 1)
    }
    fn delay(&self, plan: &Plan, now: f64) -> Duration {
        let next = if plan.graph && plan.unlimited {
            now
        } else {
            (if plan.graph {
                self.graph.unwrap_or(now)
            } else {
                f64::INFINITY
            })
            .min(if plan.sidebar {
                self.sidebar.unwrap_or(now)
            } else {
                f64::INFINITY
            })
        };
        Duration::from_secs_f64(((next - now).max(0.0) / 1000.0).min(0.01))
    }
}
pub(crate) fn reply(tx: &SyncSender<Vec<u8>>, id: u32, result: Result<Value>) -> Result<()> {
    reply_with_details(tx, id, result, Value::Null)
}

fn reply_with_details(
    tx: &SyncSender<Vec<u8>>,
    id: u32,
    result: Result<Value>,
    details: Value,
) -> Result<()> {
    let body = match result {
        Ok(result) => json!({"id": id, "ok": true, "result": result}),
        Err(error) => {
            let code = match error.downcast_ref::<ProbeSelectionError>() {
                Some(selection) => selection.code(),
                None => error
                    .downcast_ref::<crate::flash::FlashError>()
                    .map(|error| error.0)
                    .or_else(|| {
                        error
                            .downcast_ref::<flash::FlashFailure>()
                            .map(|failure| failure.error.0)
                    })
                    .or_else(|| error.downcast_ref::<rtt::RttError>().map(|error| error.0))
                    .unwrap_or("PROBE_RS_REQUEST_FAILED"),
            };
            let details = error
                .downcast_ref::<flash::FlashFailure>()
                .map_or(details, |failure| failure.details.clone());
            json!({"id": id, "ok": false, "error": {"code": code, "message": format!("{error:#}"), "details": details}})
        }
    };
    tx.send(protocol::control(&body)).context("Output closed")
}
fn verify_flash(core: &mut dyn MemoryInterface, elf: &Elf) -> Result<usize> {
    let mut compared = 0;
    for &(address, offset, count) in &elf.flash {
        verify_flash_range(core, address, &elf.bytes[offset..offset + count])?;
        compared += count;
    }
    Ok(compared)
}

pub(crate) fn verify_flash_range(
    core: &mut dyn MemoryInterface,
    address: u64,
    expected: &[u8],
) -> Result<()> {
    verify_flash_range_progress(core, address, expected, |_| {})
}

pub(crate) fn verify_flash_range_progress(
    core: &mut dyn MemoryInterface,
    address: u64,
    expected: &[u8],
    mut on_chunk: impl FnMut(usize),
) -> Result<()> {
    let mut actual = [0; memory::MAX_BYTES];
    for (index, expected) in expected.chunks(actual.len()).enumerate() {
        let address = address + (index * actual.len()) as u64;
        let actual = &mut actual[..expected.len()];
        memory::read(
            core,
            &Range {
                address,
                count: actual.len(),
            },
            actual,
        )?;
        compare_flash_chunk(address, expected, actual)?;
        on_chunk(expected.len());
    }
    Ok(())
}

fn debug_elf_error(error: anyhow::Error) -> anyhow::Error {
    flash::FlashError("PROBE_RS_DEBUG_ELF_MISMATCH", format!("{error:#}")).into()
}

pub(crate) fn compare_flash_chunk(address: u64, expected: &[u8], actual: &[u8]) -> Result<()> {
    ensure!(
        expected.len() == actual.len(),
        "Invalid Flash comparison shape"
    );
    if let Some(index) = expected.iter().zip(actual).position(|(a, b)| a != b) {
        let end = (index + 16).min(expected.len());
        bail!(
            "DEBUG_ELF_SESSION_MISMATCH: Flash differs at 0x{:08x}; ELF {:02x?}, target {:02x?}",
            address + index as u64,
            &expected[index..end],
            &actual[index..end]
        );
    }
    Ok(())
}
fn read_ranges(core: &mut dyn MemoryInterface, ranges: &[Range]) -> Result<Vec<u8>> {
    let mut data = vec![0; ranges.iter().map(|range| range.count).sum()];
    let mut offset = 0;
    for range in ranges {
        memory::read(core, range, &mut data[offset..offset + range.count])?;
        offset += range.count;
    }
    Ok(data)
}

enum Connection {
    Sampling(PassivePort),
    Debug(probe_rs::Session),
}

enum Endpoint<'a> {
    Sampling(PassiveMemory<'a>),
    Debug(DebugCore<'a>, Server<'a>),
}
impl Endpoint<'_> {
    fn memory(&mut self) -> &mut dyn LiveMemory {
        match self {
            Self::Sampling(memory) => memory,
            Self::Debug(target, _) => &mut target.core,
        }
    }
    fn release(&mut self) -> Result<()> {
        match self {
            Self::Sampling(_) => Ok(()),
            Self::Debug(target, server) => server.release(target),
        }
    }
}

pub fn run(rx: Receiver<Result<Request>>, tx: SyncSender<Vec<u8>>) -> Result<()> {
    run_with_clock(rx, tx, SystemClock::new())
}
fn run_with_clock(
    rx: Receiver<Result<Request>>,
    tx: SyncSender<Vec<u8>>,
    clock: impl Clock,
) -> Result<()> {
    let first = rx.recv().context("Input closed before initialization")??;
    if first.method == "flash.plan" {
        return crate::flash::run(first, rx, tx);
    }
    if matches!(first.method.as_str(), "chip.readPassive" | "chip.read") {
        return reply(
            &tx,
            first.id,
            serde_json::from_value(first.params)
                .map_err(anyhow::Error::from)
                .and_then(read_chip),
        );
    }
    let programming = first.method == "debug.launch";
    let debugging = programming || first.method == "debug.start";
    ensure!(
        debugging || matches!(first.method.as_str(), "sampling.start" | "start"),
        "First request must initialize the session"
    );
    let mut may_have_programmed = false;
    let initialized = (|| -> Result<_> {
        let init: Init = serde_json::from_value(first.params.clone())?;
        ensure!(
            init.debug.is_some() == debugging,
            "Invalid native debug initialization"
        );
        ensure!(
            init.debug
                .as_ref()
                .is_some_and(|debug| !debug.images.is_empty())
                == programming,
            "Native debug programming requires the debug.launch request"
        );
        ensure!(!init.chip.is_empty(), "Exact chip required");
        let mut elf = memory::parse_elf(bounded_file(&init.elf, 64 * 1024 * 1024)?)?;
        let digest = format!("{:x}", Sha256::digest(&elf.bytes));
        ensure!(digest == init.elf_sha256, "ELF changed during startup");
        let registry = registry(init.target_description.as_deref())?;
        let target = registry.get_target_by_name(&init.chip)?;
        let ram: Vec<_> = target
            .memory_map
            .iter()
            .filter_map(|region| {
                region
                    .as_ram_region()
                    .map(|ram| (ram.range.start, ram.range.end))
            })
            .collect();
        let flash: Vec<_> = target
            .memory_map
            .iter()
            .filter_map(|region| {
                region
                    .as_nvm_region()
                    .map(|nvm| (nvm.range.start, nvm.range.end))
            })
            .collect();
        memory::bind_regions(&mut elf, &ram, &flash)?;
        ensure!(
            target.cores.len() == 1 && (!debugging || target.cores[0].core_type.is_cortex_m()),
            "Native debug requires a single Cortex-M core"
        );
        let adaptive_sampling = init.adaptive_speed && !debugging && init.protocol == "swd";
        let usb = Probe {
            vendor_id: init.vendor_id,
            product_id: init.product_id,
            serial: init.serial,
            speed_khz: init.speed_khz,
            protocol: init.protocol,
        };
        let (connection, description, speed, probe_kind);
        let mut programmed = None;
        let reset = !programming && init.debug.as_ref().is_some_and(|debug| debug.launch);
        if let Some(debug) = &init.debug
            && !debug.images.is_empty()
        {
            ensure!(
                debug.launch,
                "Native debug programming requires the launch request"
            );
            let plan = flash::plan_images_with_registry(
                &init.chip,
                &debug.images,
                registry,
                init.target_description.is_some(),
            )?;
            plan.check_elf(&elf, |_, _| Ok(()))
                .map_err(debug_elf_error)?;
            let mut prepared = plan.attach(&usb)?;
            prepared.verify_debug_elf(&elf).map_err(debug_elf_error)?;
            may_have_programmed = true;
            programmed = Some(prepared.perform(true, true, None)?);
            speed = prepared.speed_khz;
            connection = Connection::Debug(prepared.session);
            description = prepared.probe_label;
            probe_kind = ProbeKind::CmsisDapV1;
        } else {
            let (probe, label, link_speed, kind) = usb.open_with_kind()?;
            connection = if debugging {
                Connection::Debug(probe.attach_with_registry(
                    crate::arm_access::managed_target(target),
                    Permissions::default(),
                    &registry,
                )?)
            } else {
                Connection::Sampling(PassivePort::open(probe, &target)?)
            };
            description = label;
            speed = link_speed;
            probe_kind = kind;
        }
        Ok((
            connection,
            elf,
            digest,
            description,
            speed,
            probe_kind,
            adaptive_sampling,
            ram,
            reset,
            programmed,
            init.chip,
        ))
    })();
    let (
        mut connection,
        elf,
        digest,
        description,
        mut speed,
        probe_kind,
        adaptive_sampling,
        ram,
        reset,
        programmed,
        session_chip,
    ) = match initialized {
        Ok(value) => value,
        Err(error) => {
            let details = if programming && !may_have_programmed {
                json!({"flashPhase": "preflight"})
            } else {
                Value::Null
            };
            return reply_with_details(&tx, first.id, Err(error), details);
        }
    };
    let _timer_guard = TimerResolutionGuard::acquire();
    let mut adaptive_speed = Value::Null;
    let (mut endpoint, gdb_target) = match &mut connection {
        Connection::Sampling(port) => {
            let running = {
                let mut memory = port.memory()?;
                matches!(memory.status()?, CoreStatus::Running | CoreStatus::Sleeping)
            };
            if !running {
                return reply(
                    &tx,
                    first.id,
                    Err(anyhow::anyhow!(
                        "Target is halted; sampling does not resume it"
                    )),
                );
            }
            if adaptive_sampling {
                match passive::tune_sampling_speed(port, probe_kind, speed, &elf.ram) {
                    Ok((tuned_khz, report)) => {
                        speed = tuned_khz;
                        adaptive_speed = report;
                    }
                    Err(error) => return reply(&tx, first.id, Err(error)),
                }
            }
            (Endpoint::Sampling(port.memory()?), None)
        }
        Connection::Debug(session) => {
            let target = DebugCore::new(session.core(0)?, ram, programmed.is_some())?;
            let (server, address) = Server::bind()?;
            (Endpoint::Debug(target, server), Some(address.to_string()))
        }
    };
    // Even bytes preserved by the Flash loader can change during a sector erase and refill.
    let compared = match verify_flash(endpoint.memory(), &elf) {
        Ok(count) => count,
        Err(error) if debugging => {
            let details = programmed.as_ref().map_or(Value::Null, |outcome| json!({
                "flashPhase": "debugElf", "verifiedBytes": outcome["verifiedBytes"], "reset": outcome["reset"],
                "imageResults": outcome["imageResults"], "resultUnknown": false
            }));
            return reply_with_details(&tx, first.id, Err(debug_elf_error(error)), details);
        }
        Err(error) => return reply(&tx, first.id, Err(error)),
    };
    if reset && let Endpoint::Debug(target, _) = &mut endpoint {
        if let Err(error) = target.reset_for_launch() {
            return reply(&tx, first.id, Err(error));
        }
    }
    let mut static_read_ranges = elf.ram.clone();
    static_read_ranges.extend(
        elf.flash
            .iter()
            .map(|(start, _, size)| (*start, *start + *size as u64)),
    );
    let mut runtime_write_ranges = elf.ram.clone();
    if let Some(heap_stack) = elf.heap_stack {
        runtime_write_ranges.push(heap_stack);
    }
    let mut runtime_ranges = runtime_write_ranges.clone();
    runtime_ranges.extend(
        elf.flash
            .iter()
            .map(|(start, _, size)| (*start, *start + *size as u64)),
    );
    reply(
        &tx,
        first.id,
        Ok(
            json!({"protocol": 1, "library": "probe-rs 0.32.0", "probe": description,
        "speedKhz": speed, "adaptiveSpeed": adaptive_speed, "elfSha256": digest, "verifiedBytes": compared,
        "ramRanges": elf.ram.iter().map(|(start, end)| json!({"start": start, "end": end})).collect::<Vec<_>>(),
        "readRanges": static_read_ranges.iter().map(|(start, end)| json!({"start": start, "end": end})).collect::<Vec<_>>(),
        "runtimeRanges": runtime_ranges.iter().map(|(start, end)| json!({"start": start, "end": end})).collect::<Vec<_>>(),
        "runtimeWriteRanges": runtime_write_ranges.iter().map(|(start, end)| json!({"start": start, "end": end})).collect::<Vec<_>>(),
        "gdbTarget": gdb_target, "programmed": programmed,
        "capabilities": {"read": true, "runtimeRead": true, "write": true, "guardedWrite": true, "peripherals": true, "rtt": true, "rttBatch": true}}),
        ),
    )?;
    let epoch = clock.wall_ms() - clock.now_ms();
    let mut rtt_session = rtt::Rtt::default();
    let mut plan: Option<Plan> = None;
    let mut schedule = Schedule::default();
    let mut held = false;
    let mut batch: Option<Batch> = None;
    let mut batch_started = clock.now_ms();
    let mut pending: Option<Vec<u8>> = None;
    let mut queued: Option<Result<Request>> = None;
    loop {
        let (write_epoch, can_sample) = match &mut endpoint {
            Endpoint::Debug(target, server) => {
                server.process(target, clock.now_ms())?;
                (target.write_epoch, server.running())
            }
            Endpoint::Sampling(_) => (0, true),
        };
        let core = endpoint.memory();
        let incoming = match queued.take() {
            Some(request) => Ok(request),
            None => rx.try_recv(),
        };
        match incoming {
            Ok(request) => {
                let request = request?;
                let result = match request.method.as_str() {
                    "plan" => (|| -> Result<Value> {
                        if debugging {
                            plan = None;
                            batch = None;
                            pending = None;
                        }
                        let next: Plan = serde_json::from_value(request.params)?;
                        next.validate(&static_read_ranges)?;
                        plan = Some(next);
                        schedule = Schedule::default();
                        batch = None;
                        pending = None;
                        Ok(json!(true))
                    })(),
                    "chip.read" => {
                        let chip: String = session_chip.clone();
                        chip_info(core, &chip)
                    }
                    "hold" => {
                        schedule.graph = None;
                        schedule.sidebar = None;
                        held = request.params.as_bool().context("Invalid host hold")?;
                        Ok(json!(true))
                    }
                    "read" | "readRuntime" => (|| -> Result<Value> {
                        let ranges: Vec<Range> = serde_json::from_value(request.params)?;
                        let allowed = if request.method == "readRuntime" {
                            &runtime_ranges
                        } else {
                            &static_read_ranges
                        };
                        memory::validate_ranges(&ranges, allowed)?;
                        let start = clock.now_ms();
                        let bytes = read_ranges(core, &ranges)?;
                        Ok(json!({"bytes": bytes, "t": epoch + (start + clock.now_ms()) / 2.0}))
                    })(),
                    "writeEpoch" => Ok(json!(write_epoch)),
                    "writeGuarded" => (|| -> Result<Value> {
                        let write: memory::GuardedWrite = serde_json::from_value(request.params)?;
                        memory::write_guarded(
                            core,
                            &runtime_write_ranges,
                            &runtime_ranges,
                            write,
                            write_epoch,
                        )
                    })(),
                    "writeWord" => (|| -> Result<Value> {
                        ensure!(!debugging, "Native debug writes use the paused GDB session");
                        let word: memory::WriteWord = serde_json::from_value(request.params)?;
                        memory::write_word(core, &elf.ram, word)?;
                        Ok(json!(true))
                    })(),
                    "peripheralRead" => (|| -> Result<Value> {
                        let ranges: Vec<Range> = serde_json::from_value(request.params)?;
                        memory::validate_peripherals(&ranges)?;
                        Ok(json!(read_ranges(core, &ranges)?))
                    })(),
                    "peripheralWrite" => (|| -> Result<Value> {
                        let write: memory::PeripheralWrite = serde_json::from_value(request.params)
                            .context(memory::PeripheralWritePreflight)?;
                        memory::write_peripheral(core, write)
                    })(),
                    "rtt" => (|| -> Result<Value> {
                        let command: rtt::Request = serde_json::from_value(request.params)?;
                        rtt_session.run(core, &elf.ram, &runtime_ranges, command)
                    })(),
                    "stop" => {
                        let released = endpoint.release();
                        reply(&tx, request.id, released.map(|()| json!(true)))?;
                        break;
                    }
                    _ => Err(anyhow::anyhow!("Unsupported native sampling operation")),
                };
                let details = if result
                    .as_ref()
                    .is_err_and(|error| error.is::<memory::PeripheralWritePreflight>())
                {
                    json!({"resultUnknown": false})
                } else {
                    Value::Null
                };
                reply_with_details(&tx, request.id, result, details)?;
                continue;
            }
            Err(TryRecvError::Disconnected) => break,
            Err(TryRecvError::Empty) => {}
        }
        if let Some(frame) = pending.take() {
            match tx.try_send(frame) {
                Ok(()) => {}
                Err(TrySendError::Full(frame)) => {
                    pending = Some(frame);
                    clock.sleep(Duration::from_micros(500));
                    continue;
                }
                Err(TrySendError::Disconnected(_)) => break,
            }
        }
        if batch.is_some() && (clock.now_ms() - batch_started >= 8.0 || held) {
            pending = Some(batch.take().unwrap().finish());
            continue;
        }
        let wait_idle =
            |endpoint: &mut Endpoint<'_>, queued: &mut Option<Result<Request>>| -> Result<bool> {
                match endpoint {
                    Endpoint::Debug(_, server) if server.is_idle() => {
                        server.wait_idle(Duration::from_millis(2))?;
                        Ok(false)
                    }
                    Endpoint::Debug(_, _) => {
                        clock.sleep(Duration::from_millis(1));
                        Ok(false)
                    }
                    Endpoint::Sampling(_) => match rx.recv_timeout(Duration::from_millis(10)) {
                        Ok(request) => {
                            *queued = Some(request);
                            Ok(false)
                        }
                        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => Ok(false),
                        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => Ok(true),
                    },
                }
            };
        let Some(current) = &plan else {
            if wait_idle(&mut endpoint, &mut queued)? {
                break;
            }
            continue;
        };
        if !can_sample {
            schedule.graph = None;
            schedule.sidebar = None;
        }
        if held || !current.enabled || !can_sample || (!current.graph && !current.sidebar) {
            if wait_idle(&mut endpoint, &mut queued)? {
                break;
            }
            continue;
        }
        let start = clock.now_ms();
        let recipe = schedule.due(current, start);
        // Coalesce cumulative telemetry, without blocking the acquisition loop.
        if schedule.missed != schedule.reported && start >= schedule.report_at {
            let event = protocol::control(
                &json!({"event":"samplingStats", "generation":current.generation, "missedDeadlines":schedule.missed}),
            );
            if tx.try_send(event).is_ok() {
                schedule.reported = schedule.missed;
            }
            schedule.report_at = start + 250.0;
        }
        if recipe == 0 {
            // Timed sampling uses Windows high-resolution waitable timer + short tail yield so 200 Hz
            // (5 ms period) is never quantized onto Windows' 15.6 ms timer tick (~64-70 Hz).
            let delay = schedule.delay(current, start).min(if debugging {
                Duration::from_millis(1)
            } else {
                Duration::from_millis(10)
            });
            let deadline = start + delay.as_secs_f64() * 1000.0;
            loop {
                match rx.try_recv() {
                    Ok(request) => {
                        queued = Some(request);
                        break;
                    }
                    Err(TryRecvError::Disconnected) => return Ok(()),
                    Err(TryRecvError::Empty) => {}
                }
                let remaining_ms = deadline - clock.now_ms();
                if remaining_ms <= 0.0 {
                    break;
                }
                if remaining_ms > 0.6 {
                    clock.sleep(Duration::from_secs_f64(
                        ((remaining_ms - 0.4) / 1000.0).min(0.002).max(0.0002),
                    ));
                } else {
                    std::thread::yield_now();
                }
            }
            continue;
        }
        if batch.as_ref().is_some_and(|entry| entry.recipe != recipe) {
            pending = Some(batch.take().unwrap().finish());
        }
        let ranges = &current.recipes[recipe as usize];
        if ranges.is_empty() {
            clock.sleep(Duration::from_millis(1));
            continue;
        }
        let data = match read_ranges(core, ranges) {
            Ok(data) => data,
            Err(error) if debugging => {
                tx.send(protocol::control(&json!({
                    "event": "samplingError", "generation": current.generation,
                    "error": {"code": "PROBE_RS_SAMPLING_FAILED", "message": format!("{error:#}")}
                })))
                .context("Output closed")?;
                plan = None;
                batch = None;
                pending = None;
                continue;
            }
            Err(error) => return Err(error),
        };
        let end = clock.now_ms();
        if batch.is_none() {
            batch = Some(Batch::new(current.generation, recipe, data.len()));
            batch_started = clock.now_ms();
        }
        batch
            .as_mut()
            .unwrap()
            .push(epoch + (start + end) / 2.0, (end - start) as f32, &data);
        if batch.as_ref().unwrap().count >= 64 {
            pending = Some(batch.take().unwrap().finish());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn partial_catalog_keeps_discovered_probes_but_cannot_prove_uniqueness() {
        let probe = DebugProbeInfo::new(
            "CMSIS-DAP",
            0x1a86,
            0x8012,
            Some("fixture".into()),
            &CmsisDapFactory,
            Some(0),
            false,
        );
        let catalog = catalog_from_probes(std::slice::from_ref(&probe), true);
        assert_eq!(catalog["partial"], true);
        assert_eq!(catalog["devices"][0]["serial"], "fixture");
        assert_eq!(
            unique_probe(&[&probe], false).unwrap().identifier,
            "CMSIS-DAP"
        );
        for matched in [&[&probe][..], &[]] {
            assert!(matches!(
                unique_probe(matched, true).unwrap_err().downcast_ref(),
                Some(ProbeSelectionError::Incomplete)
            ));
        }
        assert!(matches!(
            unique_probe(&[&probe, &probe], true)
                .unwrap_err()
                .downcast_ref(),
            Some(ProbeSelectionError::Ambiguous)
        ));
    }

    #[test]
    fn flash_mismatch_reports_the_exact_address_and_bounded_bytes() {
        assert!(compare_flash_chunk(0x08000000, &[1, 2], &[1, 2]).is_ok());
        let error = compare_flash_chunk(0x08001000, &[1, 2, 3], &[1, 9, 3])
            .unwrap_err()
            .to_string();
        assert!(error.contains("0x08001001"));
        assert!(error.contains("ELF [02, 03], target [09, 03]"));
        assert!(compare_flash_chunk(0, &[1], &[]).is_err());
    }
    #[test]
    fn debug_elf_readback_checks_bytes_preserved_by_partial_programming() -> Result<()> {
        use probe_rs::probe::fake_probe::FakeProbe;
        let mut session = FakeProbe::with_mocked_core()
            .into_probe()
            .attach("nrf51822_xxAC", Permissions::default())?;
        let mut core = session.core(0)?;
        let mut elf = Elf {
            bytes: vec![0; 8],
            flash: vec![(0x100, 0, 4), (0x200, 4, 4)],
            ram: vec![],
            heap_stack: None,
        };
        assert_eq!(verify_flash(&mut core, &elf)?, 8);
        elf.bytes[4] = 0x5a;
        let error = verify_flash(&mut core, &elf).unwrap_err();
        assert!(error.to_string().contains("0x00000200"));
        Ok(())
    }

    #[test]
    fn independent_deadlines_skip_missed_ticks() {
        let plan = Plan {
            generation: 1,
            recipes: vec![vec![], vec![], vec![], vec![]],
            graph: true,
            sidebar: true,
            graph_interval_ms: 10.0,
            unlimited: false,
            enabled: true,
        };
        let mut scheduler = Schedule::default();
        assert_eq!(scheduler.due(&plan, 0.0), 3);
        assert_eq!(scheduler.due(&plan, 5.0), 0);
        assert_eq!(scheduler.due(&plan, 10.0), 1);
        assert_eq!(scheduler.due(&plan, 100.0), 3);
        assert_eq!(scheduler.due(&plan, 100.0), 0);
        assert_eq!(scheduler.missed, 8);
        assert_eq!(scheduler.due(&plan, 111.0), 1);
        assert_eq!(scheduler.due(&plan, 120.0), 1);
        assert_eq!(scheduler.missed, 8);
        let unlimited = Plan {
            unlimited: true,
            ..plan.clone()
        };
        let mut all = Schedule::default();
        all.due(&unlimited, 0.0);
        all.due(&unlimited, 1000.0);
        assert_eq!(all.missed, 0);
    }
}
