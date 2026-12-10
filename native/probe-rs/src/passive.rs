//! Standalone sampling owns only the debug port and memory AP. A probe-rs Session
//! takes control of the core and clears its breakpoint comparators on attach and drop.
use anyhow::{Context, Result, ensure};
use probe_rs::{
    Core, CoreStatus, HaltReason, MemoryInterface,
    architecture::arm::{
        ApV2Address, ArmDebugInterface, FullyQualifiedApAddress, dp::DpAddress,
        memory::ArmMemoryInterface, sequences::ArmDebugSequence,
    },
    config::Target,
    probe::{Probe, WireProtocol},
};
use probe_rs_target::{ApAddress, CoreAccessOptions};
use serde_json::{Value, json};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};

const CPUID_ADDRESS: u64 = 0xE000_ED00;
const CPUID_BASELINE_SAMPLES: usize = 5;
const CPUID_VERIFY_SAMPLES: usize = 3;
const CPUID_VERIFY_MAX_MS: f64 = 5.0;
const HIGH_RTT_CPUID_MEDIAN_MS: f64 = 3.0;
const HIGH_RTT_CPUID_JITTER_MS: f64 = 2.0;
const TUNING_BUDGET: Duration = Duration::from_millis(600);
const STEP_MAX_ELAPSED: Duration = Duration::from_millis(250);
const BENCH_WORD_READS: usize = 24;
const BENCH_WARMUP_READS: usize = 2;
const IMPROVEMENT_RATIO: f64 = 0.05;
const IMPROVEMENT_MIN_SAVED_MS: f64 = 0.30;
const SLOWDOWN_RATIO: f64 = 1.10;
const TAIL_REGRESSION_RATIO: f64 = 1.15;
const SPIKE_RATIO: f64 = 4.0;
const SPIKE_MIN_MS: f64 = 2.0;
const MAX_PLATEAU_STEPS: usize = 2;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ProbeKind {
    StLink,
    JLink,
    CmsisDapV2,
    CmsisDapV1,
}

impl ProbeKind {
    pub(crate) fn sampling_ladder(self) -> &'static [u32] {
        match self {
            Self::StLink => &[2000, 4000, 8000, 12000, 24000],
            Self::JLink => &[2000, 4000, 8000, 12000, 15000, 20000, 24000],
            Self::CmsisDapV2 => &[2000, 4000, 8000, 10000, 12000],
            Self::CmsisDapV1 => &[2000, 4000],
        }
    }
}

pub(crate) trait LiveMemory: MemoryInterface {
    fn status(&mut self) -> Result<CoreStatus>;
}

impl LiveMemory for Core<'_> {
    fn status(&mut self) -> Result<CoreStatus> {
        Ok(Core::status(self)?)
    }
}

pub(crate) struct PassivePort {
    interface: Option<Box<dyn ArmDebugInterface>>,
    reconnect_probe: Option<Probe>,
    sequence: Arc<dyn ArmDebugSequence>,
    dp: DpAddress,
    ap: FullyQualifiedApAddress,
}

impl PassivePort {
    pub(crate) fn open(mut probe: Probe, target: &Target) -> Result<Self> {
        let [core] = target.cores.as_slice() else {
            anyhow::bail!("Passive access requires one Cortex-M core")
        };
        ensure!(
            core.core_type.is_cortex_m(),
            "Passive access requires Cortex-M"
        );
        let CoreAccessOptions::Arm(options) = &core.core_access_options else {
            anyhow::bail!("Missing Cortex-M memory AP")
        };
        let dp = options
            .targetsel
            .map_or(DpAddress::Default, DpAddress::Multidrop);
        let ap = match options.ap {
            ApAddress::V1(index) => FullyQualifiedApAddress::v1_with_dp(dp, index),
            ApAddress::V2(address) => {
                FullyQualifiedApAddress::v2_with_dp(dp, ApV2Address::new(address))
            }
        };
        if let Some(chain) = target
            .jtag
            .as_ref()
            .and_then(|jtag| jtag.scan_chain.clone())
            && let Some(jtag) = probe.try_as_jtag_probe()
        {
            jtag.set_expected_scan_chain(&chain)?;
        }
        probe.attach_to_unspecified()?;
        if probe.protocol() == Some(WireProtocol::Jtag)
            && let Some(jtag) = probe.try_as_jtag_probe()
            && !jtag.scan_chain()?.is_empty()
        {
            jtag.select_target(options.jtag_tap.unwrap_or(0))?;
        }
        // Only initialize the transport. Vendor unlock, reset and core-start/stop
        // sequences may change firmware execution and belong to managed debugging.
        let sequence = crate::arm_access::passive_sequence(target);
        let mut interface = probe
            .try_into_arm_debug_interface(sequence.clone())
            .map_err(|(_, error)| error)?;
        interface.select_debug_port(dp)?;
        Ok(Self {
            interface: Some(interface),
            reconnect_probe: None,
            sequence,
            dp,
            ap,
        })
    }

    pub(crate) fn set_speed(&mut self, speed_khz: u32) -> Result<u32> {
        if let Some(interface) = &mut self.interface {
            interface.flush()?;
            if let Some(dap) = interface.try_dap_probe_mut() {
                return Ok(dap.set_speed(speed_khz)?);
            }
        }
        let mut probe = self
            .interface
            .take()
            .map(|interface| interface.close())
            .or_else(|| self.reconnect_probe.take())
            .context("Passive port closed")?;
        // ST-LINK returns an attached Probe when its ARM interface is closed.
        // Re-enter debug transport without running a target reset or vendor sequence.
        let actual = match (|| -> Result<u32> {
            probe.detach()?;
            let actual = probe.set_speed(speed_khz)?;
            probe.attach_to_unspecified()?;
            Ok(actual)
        })() {
            Ok(actual) => actual,
            Err(error) => {
                self.reconnect_probe = Some(probe);
                return Err(error);
            }
        };
        let mut restored = match probe.try_into_arm_debug_interface(self.sequence.clone()) {
            Ok(interface) => interface,
            Err((probe, error)) => {
                self.reconnect_probe = Some(probe);
                return Err(error.into());
            }
        };
        if let Err(error) = restored.select_debug_port(self.dp) {
            self.reconnect_probe = Some(restored.close());
            return Err(error.into());
        }
        self.interface = Some(restored);
        Ok(actual)
    }

    pub(crate) fn memory(&mut self) -> Result<PassiveMemory<'_>> {
        let interface = self.interface.as_mut().context("Passive port closed")?;
        Ok(PassiveMemory(interface.memory_interface(&self.ap)?))
    }
}

trait SpeedProbe {
    fn set_speed(&mut self, speed_khz: u32) -> Result<u32>;
    fn sample_cpuid(&mut self, count: usize) -> Result<Vec<(u32, f64)>>;
    fn benchmark_reads(&mut self, address: u64, count: usize) -> Result<Vec<f64>>;
}

struct PassiveSpeedProbe<'a> {
    port: &'a mut PassivePort,
}

impl SpeedProbe for PassiveSpeedProbe<'_> {
    fn set_speed(&mut self, speed_khz: u32) -> Result<u32> {
        self.port.set_speed(speed_khz)
    }

    fn sample_cpuid(&mut self, count: usize) -> Result<Vec<(u32, f64)>> {
        let mut memory = self.port.memory()?;
        let mut results = Vec::with_capacity(count);
        for _ in 0..count {
            let started = Instant::now();
            let cpuid = memory.read_word_32(CPUID_ADDRESS)?;
            results.push((cpuid, started.elapsed().as_secs_f64() * 1000.0));
        }
        Ok(results)
    }

    fn benchmark_reads(&mut self, address: u64, count: usize) -> Result<Vec<f64>> {
        let mut memory = self.port.memory()?;
        for _ in 0..BENCH_WARMUP_READS {
            let _ = memory.read_word_32(address)?;
        }
        let mut samples = Vec::with_capacity(count);
        for _ in 0..count {
            let started = Instant::now();
            let _ = memory.read_word_32(address)?;
            samples.push(started.elapsed().as_secs_f64() * 1000.0);
        }
        Ok(samples)
    }
}

fn median(values: &mut [f64]) -> f64 {
    values.sort_by(|a, b| a.total_cmp(b));
    let mid = values.len() / 2;
    if values.len() % 2 == 1 {
        values[mid]
    } else {
        (values[mid - 1] + values[mid]) / 2.0
    }
}

fn bench_stats(mut samples: Vec<f64>) -> (f64, f64, f64, f64) {
    let total_ms: f64 = samples.iter().sum();
    let median_ms = median(&mut samples);
    let p95_idx = ((samples.len() as f64 * 0.95).ceil() as usize)
        .saturating_sub(1)
        .min(samples.len().saturating_sub(1));
    let p95_ms = samples[p95_idx];
    let max_ms = *samples.last().unwrap_or(&0.0);
    (total_ms, median_ms, p95_ms, max_ms)
}

fn select_bench_address(ram: &[(u64, u64)]) -> u64 {
    for &(start, end) in ram {
        let aligned = (start + 3) & !3;
        if aligned + 4 <= end {
            return aligned;
        }
    }
    CPUID_ADDRESS
}

fn verify_cpuid(probe: &mut impl SpeedProbe, expected: u32) -> bool {
    match probe.sample_cpuid(CPUID_VERIFY_SAMPLES) {
        Ok(samples) if samples.len() == CPUID_VERIFY_SAMPLES => samples
            .iter()
            .all(|&(value, ms)| value == expected && ms <= CPUID_VERIFY_MAX_MS),
        _ => false,
    }
}

fn restore_verified_speed(
    probe: &mut impl SpeedProbe,
    preferred_khz: u32,
    baseline_khz: u32,
    expected_cpuid: u32,
) -> Result<u32> {
    let mut candidates = vec![preferred_khz];
    for floor in [baseline_khz, 2000, 1000] {
        if !candidates.contains(&floor) {
            candidates.push(floor);
        }
    }
    for candidate in candidates {
        if let Ok(actual) = probe.set_speed(candidate)
            && verify_cpuid(probe, expected_cpuid)
        {
            return Ok(actual);
        }
    }
    anyhow::bail!("Failed to restore a verified SWD clock after adaptive speed probing")
}

fn tune_with_probe(
    probe: &mut impl SpeedProbe,
    ladder: &[u32],
    baseline_khz: u32,
    ram: &[(u64, u64)],
    budget: Duration,
) -> Result<(u32, Value)> {
    let started = Instant::now();
    let baseline_reads = probe.sample_cpuid(CPUID_BASELINE_SAMPLES)?;
    ensure!(
        baseline_reads.len() == CPUID_BASELINE_SAMPLES,
        "Incomplete baseline CPUID read"
    );
    let expected_cpuid = baseline_reads[0].0;
    ensure!(
        expected_cpuid != 0 && expected_cpuid != u32::MAX,
        "Invalid baseline CPUID during adaptive clock tuning"
    );
    if baseline_reads
        .iter()
        .any(|&(value, _)| value != expected_cpuid)
    {
        return Ok((
            baseline_khz,
            json!({
                "state": "unchanged",
                "reason": "baseline_unstable",
                "baselineKhz": baseline_khz,
                "effectiveKhz": baseline_khz
            }),
        ));
    }
    let mut cpuid_times: Vec<f64> = baseline_reads.iter().map(|&(_, ms)| ms).collect();
    let min_ms = cpuid_times.iter().copied().fold(f64::INFINITY, f64::min);
    let max_ms = cpuid_times
        .iter()
        .copied()
        .fold(f64::NEG_INFINITY, f64::max);
    let median_ms = median(&mut cpuid_times);
    let jitter_ms = (max_ms - min_ms).max(0.0);
    if median_ms >= HIGH_RTT_CPUID_MEDIAN_MS || jitter_ms >= HIGH_RTT_CPUID_JITTER_MS {
        return Ok((
            baseline_khz,
            json!({
                "state": "unchanged",
                "reason": "high_rtt",
                "baselineKhz": baseline_khz,
                "effectiveKhz": baseline_khz
            }),
        ));
    }

    let bench_addr = select_bench_address(ram);
    let (mut best_total_ms, _, mut best_p95_ms, _) =
        bench_stats(probe.benchmark_reads(bench_addr, BENCH_WORD_READS)?);
    let mut best_khz = baseline_khz;
    let mut current_khz = baseline_khz;
    let mut plateau = 0usize;
    let mut reason = "max_reached";

    for &candidate in ladder {
        if candidate <= best_khz {
            continue;
        }
        if started.elapsed() >= budget {
            reason = "budget";
            break;
        }
        let step_started = Instant::now();
        let actual_khz = match probe.set_speed(candidate) {
            Ok(actual) => actual,
            Err(_) => {
                current_khz =
                    restore_verified_speed(probe, best_khz, baseline_khz, expected_cpuid)?;
                best_khz = current_khz;
                reason = "step_failed";
                break;
            }
        };
        current_khz = actual_khz;
        if actual_khz <= best_khz {
            reason = "probe_clamped";
            break;
        }
        if !verify_cpuid(probe, expected_cpuid) {
            current_khz = restore_verified_speed(probe, best_khz, baseline_khz, expected_cpuid)?;
            best_khz = current_khz;
            reason = "verify_failed";
            break;
        }
        let samples = match probe.benchmark_reads(bench_addr, BENCH_WORD_READS) {
            Ok(samples) if samples.len() == BENCH_WORD_READS => samples,
            _ => {
                current_khz =
                    restore_verified_speed(probe, best_khz, baseline_khz, expected_cpuid)?;
                best_khz = current_khz;
                reason = "step_failed";
                break;
            }
        };
        let (cand_total_ms, cand_median_ms, cand_p95_ms, cand_max_ms) = bench_stats(samples);
        let unstable = step_started.elapsed() > STEP_MAX_ELAPSED
            || cand_p95_ms > best_p95_ms * TAIL_REGRESSION_RATIO
            || (cand_max_ms > cand_median_ms * SPIKE_RATIO && cand_max_ms > SPIKE_MIN_MS);
        if unstable {
            current_khz = restore_verified_speed(probe, best_khz, baseline_khz, expected_cpuid)?;
            best_khz = current_khz;
            reason = "unstable";
            break;
        }
        if cand_total_ms > best_total_ms * SLOWDOWN_RATIO {
            current_khz = restore_verified_speed(probe, best_khz, baseline_khz, expected_cpuid)?;
            best_khz = current_khz;
            reason = "slowdown";
            break;
        }
        let saved = best_total_ms - cand_total_ms;
        if saved >= IMPROVEMENT_MIN_SAVED_MS && saved >= best_total_ms * IMPROVEMENT_RATIO {
            best_khz = actual_khz;
            best_total_ms = cand_total_ms;
            best_p95_ms = cand_p95_ms;
            plateau = 0;
        } else {
            plateau += 1;
            if plateau >= MAX_PLATEAU_STEPS {
                current_khz =
                    restore_verified_speed(probe, best_khz, baseline_khz, expected_cpuid)?;
                best_khz = current_khz;
                reason = "plateau";
                break;
            }
        }
    }

    if current_khz != best_khz {
        best_khz = restore_verified_speed(probe, best_khz, baseline_khz, expected_cpuid)?;
    }
    let state = if best_khz > baseline_khz {
        "tuned"
    } else if best_khz < baseline_khz {
        "fallback"
    } else {
        "unchanged"
    };
    Ok((
        best_khz,
        json!({
            "state": state,
            "reason": reason,
            "baselineKhz": baseline_khz,
            "effectiveKhz": best_khz
        }),
    ))
}

pub(crate) fn tune_sampling_speed(
    port: &mut PassivePort,
    kind: ProbeKind,
    baseline_khz: u32,
    ram: &[(u64, u64)],
) -> Result<(u32, Value)> {
    let mut probe = PassiveSpeedProbe { port };
    tune_with_probe(
        &mut probe,
        kind.sampling_ladder(),
        baseline_khz,
        ram,
        TUNING_BUDGET,
    )
}

pub(crate) struct PassiveMemory<'a>(Box<dyn ArmMemoryInterface + 'a>);

impl LiveMemory for PassiveMemory<'_> {
    fn status(&mut self) -> Result<CoreStatus> {
        // Cortex-M DHCSR status fields can be sampled without enabling halting debug.
        let status = self.read_word_32(0xe000_edf0)?;
        Ok(if status & (1 << 17) != 0 {
            CoreStatus::Halted(HaltReason::Unknown)
        } else if status & (1 << 19) != 0 {
            CoreStatus::LockedUp
        } else if status & (1 << 18) != 0 {
            CoreStatus::Sleeping
        } else {
            CoreStatus::Running
        })
    }
}

// Preserve each requested transfer width and convert the ARM interface's error type.
impl MemoryInterface for PassiveMemory<'_> {
    fn supports_native_64bit_access(&mut self) -> bool {
        self.0.supports_native_64bit_access()
    }
    fn supports_8bit_transfers(&self) -> Result<bool, probe_rs::Error> {
        Ok(self.0.supports_8bit_transfers()?)
    }
    fn flush(&mut self) -> Result<(), probe_rs::Error> {
        Ok(self.0.flush()?)
    }
    fn read_8(&mut self, address: u64, data: &mut [u8]) -> Result<(), probe_rs::Error> {
        Ok(self.0.read_8(address, data)?)
    }
    fn write_8(&mut self, address: u64, data: &[u8]) -> Result<(), probe_rs::Error> {
        Ok(self.0.write_8(address, data)?)
    }
    fn read_16(&mut self, address: u64, data: &mut [u16]) -> Result<(), probe_rs::Error> {
        Ok(self.0.read_16(address, data)?)
    }
    fn write_16(&mut self, address: u64, data: &[u16]) -> Result<(), probe_rs::Error> {
        Ok(self.0.write_16(address, data)?)
    }
    fn read_32(&mut self, address: u64, data: &mut [u32]) -> Result<(), probe_rs::Error> {
        Ok(self.0.read_32(address, data)?)
    }
    fn write_32(&mut self, address: u64, data: &[u32]) -> Result<(), probe_rs::Error> {
        Ok(self.0.write_32(address, data)?)
    }
    fn read_64(&mut self, address: u64, data: &mut [u64]) -> Result<(), probe_rs::Error> {
        Ok(self.0.read_64(address, data)?)
    }
    fn write_64(&mut self, address: u64, data: &[u64]) -> Result<(), probe_rs::Error> {
        Ok(self.0.write_64(address, data)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use probe_rs::{config::Registry, probe::fake_probe::FakeProbe};
    #[test]
    fn opens_reads_and_releases_a_running_core_through_its_memory_ap() -> Result<()> {
        let target = Registry::from_builtin_families().get_target_by_name("STM32F407VG")?;
        let mut port = PassivePort::open(FakeProbe::with_mocked_core().into_probe(), &target)?;
        let mut memory = port.memory()?;
        assert!(matches!(memory.status()?, CoreStatus::Running));
        assert_eq!(memory.read_word_32(0x2000_0000)?, 0);
        drop(memory);
        assert!(matches!(port.memory()?.status()?, CoreStatus::Running));
        Ok(())
    }

    struct MockSpeedProbe {
        current: u32,
        history: Vec<u32>,
        cpuid_ms: f64,
        fail_speed_above: u32,
        corrupt_cpuid_above: u32,
        clamp_max: u32,
        spike_above: u32,
        read_ms: Box<dyn Fn(u32) -> f64>,
    }

    impl SpeedProbe for MockSpeedProbe {
        fn set_speed(&mut self, speed_khz: u32) -> Result<u32> {
            self.history.push(speed_khz);
            if speed_khz > self.fail_speed_above {
                anyhow::bail!("unsupported speed {speed_khz}");
            }
            self.current = speed_khz.min(self.clamp_max);
            Ok(self.current)
        }

        fn sample_cpuid(&mut self, count: usize) -> Result<Vec<(u32, f64)>> {
            let cpuid = if self.current > self.corrupt_cpuid_above {
                0xDEAD_BEEF
            } else {
                0x411F_C271
            };
            Ok(vec![(cpuid, self.cpuid_ms); count])
        }

        fn benchmark_reads(&mut self, _address: u64, count: usize) -> Result<Vec<f64>> {
            let base = (self.read_ms)(self.current);
            let mut out = vec![base; count];
            if self.current > self.spike_above
                && let Some(last) = out.last_mut()
            {
                *last = (base * 6.0).max(3.5);
            }
            Ok(out)
        }
    }

    #[test]
    fn adaptive_tuning_climbs_ladder_stops_on_plateau_and_reverts_on_failure() {
        let ram = [(0x2000_0000, 0x2000_1000)];
        let mut fast = MockSpeedProbe {
            current: 1000,
            history: vec![],
            cpuid_ms: 0.2,
            fail_speed_above: 24000,
            corrupt_cpuid_above: 24000,
            clamp_max: 24000,
            spike_above: 24000,
            read_ms: Box::new(|khz| match khz {
                1000 => 0.50,
                2000 => 0.38,
                4000 => 0.30,
                8000 => 0.21,
                _ => 0.208,
            }),
        };
        let (speed, report) = tune_with_probe(
            &mut fast,
            ProbeKind::CmsisDapV2.sampling_ladder(),
            1000,
            &ram,
            Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(speed, 8000);
        assert_eq!(fast.current, 8000);
        assert_eq!(report["state"], "tuned");
        assert_eq!(report["reason"], "plateau");

        let mut spikey_12m = MockSpeedProbe {
            current: 1000,
            history: vec![],
            cpuid_ms: 0.2,
            fail_speed_above: 24000,
            corrupt_cpuid_above: 24000,
            clamp_max: 24000,
            spike_above: 10000,
            read_ms: Box::new(|khz| match khz {
                1000 => 0.50,
                2000 => 0.38,
                4000 => 0.30,
                8000 => 0.21,
                10000 => 0.14,
                _ => 0.12,
            }),
        };
        let (speed, report) = tune_with_probe(
            &mut spikey_12m,
            ProbeKind::CmsisDapV2.sampling_ladder(),
            1000,
            &ram,
            Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(speed, 10000);
        assert_eq!(spikey_12m.current, 10000);
        assert_eq!(report["state"], "tuned");
        assert_eq!(report["reason"], "unstable");

        let mut high_rtt = MockSpeedProbe {
            current: 1000,
            history: vec![],
            cpuid_ms: 4.5,
            fail_speed_above: 24000,
            corrupt_cpuid_above: 24000,
            clamp_max: 24000,
            spike_above: 24000,
            read_ms: Box::new(|_| 1.0),
        };
        let (speed, report) = tune_with_probe(
            &mut high_rtt,
            ProbeKind::CmsisDapV2.sampling_ladder(),
            1000,
            &ram,
            Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(speed, 1000);
        assert_eq!(report["state"], "unchanged");
        assert_eq!(report["reason"], "high_rtt");
        assert!(high_rtt.history.is_empty());

        let mut unstable = MockSpeedProbe {
            current: 1000,
            history: vec![],
            cpuid_ms: 0.2,
            fail_speed_above: 24000,
            corrupt_cpuid_above: 4000,
            clamp_max: 24000,
            spike_above: 24000,
            read_ms: Box::new(|khz| 500.0 / khz as f64),
        };
        let (speed, report) = tune_with_probe(
            &mut unstable,
            ProbeKind::CmsisDapV2.sampling_ladder(),
            1000,
            &ram,
            Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(speed, 4000);
        assert_eq!(unstable.current, 4000);
        assert_eq!(report["state"], "tuned");
        assert_eq!(report["reason"], "verify_failed");

        let mut clamped = MockSpeedProbe {
            current: 1000,
            history: vec![],
            cpuid_ms: 0.2,
            fail_speed_above: 24000,
            corrupt_cpuid_above: 24000,
            clamp_max: 4000,
            spike_above: 24000,
            read_ms: Box::new(|khz| 500.0 / khz as f64),
        };
        let (speed, report) = tune_with_probe(
            &mut clamped,
            ProbeKind::StLink.sampling_ladder(),
            1000,
            &ram,
            Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(speed, 4000);
        assert_eq!(report["state"], "tuned");
        assert_eq!(report["reason"], "probe_clamped");
    }
}
