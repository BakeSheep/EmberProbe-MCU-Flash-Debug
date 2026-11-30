use crate::clock::{Clock, SystemClock};
use crate::{
    flash,
    flash_images::Image,
    gdb::{DebugCore, Server},
    memory::{self, Elf, Range},
    passive::{LiveMemory, PassiveMemory, PassivePort},
    protocol::{self, Batch, Request},
    rtt,
};
use anyhow::{Context, Result, bail, ensure};
use probe_rs::{
    CoreStatus, MemoryInterface, Permissions,
    config::Registry,
    probe::{
        DebugProbeInfo, WireProtocol, cmsisdap::CmsisDapFactory, jlink::JLinkFactory, list::Lister,
        stlink::StLinkFactory,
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

pub(crate) fn probe_catalog() -> Value {
    let devices: Vec<_> = Lister::new().list_all().iter().filter_map(|info| {
        let family = usb_family(info)?;
        let serial = info.serial_number.as_deref().filter(|value| !value.is_empty() && value.len() <= 256)?;
        Some(json!({"family": family, "serial": serial, "vid": format!("{:04x}", info.vendor_id),
            "pid": format!("{:04x}", info.product_id), "name": info.identifier.chars().take(256).collect::<String>()}))
    }).take(257).collect();
    json!({"protocol": 1, "devices": devices})
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChipRead {
    chip: String,
    target_description: Option<String>,
    probe: Probe,
}

fn registry(description: Option<&str>) -> Result<Registry> {
    let mut registry = Registry::from_builtin_families();
    if let Some(description) = description {
        let yaml = bounded_file(description, 4 * 1024 * 1024)?;
        registry.add_target_family_from_yaml(std::str::from_utf8(&yaml)?)?;
    }
    Ok(registry)
}

fn chip_info(core: &mut dyn LiveMemory, chip: &str) -> Result<Value> {
    let cpuid = core.read_word_32(0xE000_ED00)?;
    let target_state = match core.status()? {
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
        ensure!(
            !self.serial.is_empty() && self.serial.len() <= 256,
            "Exact probe serial required"
        );
        ensure!(
            (1..=50000).contains(&self.speed_khz),
            "Invalid SWD/JTAG speed"
        );
        let infos = Lister::new().list_all();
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
        let [selected] = matched.as_slice() else {
            return Err(ProbeSelectionError {
                ambiguous: !matched.is_empty(),
            }
            .into());
        };
        let mut probe = selected.open()?;
        probe.select_protocol(match self.protocol.as_str() {
            "swd" => WireProtocol::Swd,
            "jtag" => WireProtocol::Jtag,
            _ => bail!("Invalid transport"),
        })?;
        let speed = probe.set_speed(self.speed_khz)?;
        Ok((probe, selected.to_string(), speed))
    }
}

#[derive(Debug)]
struct ProbeSelectionError {
    ambiguous: bool,
}
impl std::fmt::Display for ProbeSelectionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(if self.ambiguous {
            "More than one USB probe matches the selected identity"
        } else {
            "The selected USB probe was not found by probe-rs"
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
    fn validate(&self, elf: &Elf) -> Result<()> {
        ensure!(
            self.generation > 0 && self.recipes.len() == 4,
            "Invalid plan generation/recipes"
        );
        ensure!(
            self.graph_interval_ms.is_finite() && (5.0..=10000.0).contains(&self.graph_interval_ms),
            "Invalid interval"
        );
        for recipe in &self.recipes {
            memory::validate_ranges(recipe, &elf.ram)?;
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
                Some(selection) if selection.ambiguous => "PROBE_RS_PROBE_AMBIGUOUS",
                Some(_) => "PROBE_RS_PROBE_NOT_FOUND",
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
        let usb = Probe {
            vendor_id: init.vendor_id,
            product_id: init.product_id,
            serial: init.serial,
            speed_khz: init.speed_khz,
            protocol: init.protocol,
        };
        let (connection, description, speed);
        let mut programmed = None;
        let mut reset = false;
        if let Some(debug) = &init.debug
            && !debug.images.is_empty()
        {
            ensure!(
                debug.launch && init.target_description.is_none(),
                "Native debug programming requires a built-in target"
            );
            let plan = flash::plan_images(&init.chip, &debug.images)?;
            plan.check_elf(&elf, |_, _| Ok(()))
                .map_err(debug_elf_error)?;
            let mut prepared = plan.attach(&usb)?;
            prepared.verify_debug_elf(&elf).map_err(debug_elf_error)?;
            may_have_programmed = true;
            programmed = Some(prepared.perform(true, true)?);
            speed = prepared.speed_khz;
            connection = Connection::Debug(prepared.session);
            description = prepared.probe_label;
        } else {
            let (probe, label, link_speed) = usb.open()?;
            connection = if debugging {
                Connection::Debug(probe.attach_with_registry(
                    target,
                    Permissions::default(),
                    &registry,
                )?)
            } else {
                Connection::Sampling(PassivePort::open(probe, &target)?)
            };
            description = label;
            speed = link_speed;
            reset = init.debug.as_ref().is_some_and(|debug| debug.launch);
        }
        Ok((
            connection,
            elf,
            description,
            speed,
            ram,
            reset,
            programmed,
            init.chip,
        ))
    })();
    let (mut connection, elf, description, speed, ram, reset, programmed, session_chip) =
        match initialized {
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
    let (mut endpoint, gdb_target) = match &mut connection {
        Connection::Sampling(port) => {
            let mut memory = port.memory()?;
            if !matches!(memory.status()?, CoreStatus::Running | CoreStatus::Sleeping) {
                return reply(
                    &tx,
                    first.id,
                    Err(anyhow::anyhow!(
                        "Target is halted; sampling does not resume it"
                    )),
                );
            }
            (Endpoint::Sampling(memory), None)
        }
        Connection::Debug(session) => {
            let target = DebugCore::new(session.core(0)?, ram, programmed.is_some())?;
            let (server, address) = Server::bind()?;
            (Endpoint::Debug(target, server), Some(address.to_string()))
        }
    };
    let compared = match verify_flash(endpoint.memory(), &elf) {
        Ok(count) => count,
        Err(error) if debugging => {
            let details = programmed.clone().map_or(Value::Null, |outcome| json!({
                "flashPhase": "debugElf", "verifiedBytes": outcome["verifiedBytes"], "reset": outcome["reset"],
                "imageResults": outcome["imageResults"], "resultUnknown": false
            }));
            return reply_with_details(&tx, first.id, Err(debug_elf_error(error)), details);
        }
        Err(error) => return reply(&tx, first.id, Err(error)),
    };
    if reset && let Endpoint::Debug(target, _) = &mut endpoint {
        target.reset_for_launch()?;
    }
    let mut runtime_ranges = elf.ram.clone();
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
        "speedKhz": speed, "elfSha256": format!("{:x}", Sha256::digest(&elf.bytes)), "verifiedBytes": compared,
        "ramRanges": elf.ram.iter().map(|(start, end)| json!({"start": start, "end": end})).collect::<Vec<_>>(),
        "runtimeRanges": runtime_ranges.iter().map(|(start, end)| json!({"start": start, "end": end})).collect::<Vec<_>>(),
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
    loop {
        let (write_epoch, can_sample) = match &mut endpoint {
            Endpoint::Debug(target, server) => {
                server.process(target, clock.now_ms())?;
                (target.write_epoch, server.running())
            }
            Endpoint::Sampling(_) => (0, true),
        };
        let core = endpoint.memory();
        match rx.try_recv() {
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
                        next.validate(&elf)?;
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
                            &elf.ram
                        };
                        memory::validate_ranges(&ranges, allowed)?;
                        let start = clock.now_ms();
                        let bytes = read_ranges(core, &ranges)?;
                        Ok(json!({"bytes": bytes, "t": epoch + (start + clock.now_ms()) / 2.0}))
                    })(),
                    "writeEpoch" => Ok(json!(write_epoch)),
                    "writeGuarded" => (|| -> Result<Value> {
                        let write: memory::GuardedWrite = serde_json::from_value(request.params)?;
                        memory::write_guarded(core, &elf.ram, &runtime_ranges, write, write_epoch)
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
                    clock.sleep(Duration::from_millis(1));
                    continue;
                }
                Err(TrySendError::Disconnected(_)) => break,
            }
        }
        if batch.is_some() && (clock.now_ms() - batch_started >= 8.0 || held) {
            pending = Some(batch.take().unwrap().finish());
            continue;
        }
        let Some(current) = &plan else {
            clock.sleep(Duration::from_millis(1));
            continue;
        };
        if !can_sample {
            schedule.graph = None;
            schedule.sidebar = None;
        }
        if held || !current.enabled || !can_sample || (!current.graph && !current.sidebar) {
            clock.sleep(Duration::from_millis(1));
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
            clock.sleep(schedule.delay(current, start).min(if debugging {
                Duration::from_millis(1)
            } else {
                Duration::from_millis(10)
            }));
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
