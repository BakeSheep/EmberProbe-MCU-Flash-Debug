//! Standalone sampling owns only the debug port and memory AP. A probe-rs Session
//! takes control of the core and clears its breakpoint comparators on attach and drop.
use anyhow::{Result, ensure};
use probe_rs::{
    Core, CoreStatus, HaltReason, MemoryInterface,
    architecture::arm::{
        ApV2Address, ArmDebugInterface, FullyQualifiedApAddress, dp::DpAddress,
        memory::ArmMemoryInterface, sequences::DefaultArmSequence,
    },
    config::Target,
    probe::{Probe, WireProtocol},
};
use probe_rs_target::{ApAddress, CoreAccessOptions};

pub(crate) trait LiveMemory: MemoryInterface {
    fn status(&mut self) -> Result<CoreStatus>;
}

impl LiveMemory for Core<'_> {
    fn status(&mut self) -> Result<CoreStatus> {
        Ok(Core::status(self)?)
    }
}

pub(crate) struct PassivePort {
    interface: Box<dyn ArmDebugInterface>,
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
        let mut interface = probe
            .try_into_arm_debug_interface(DefaultArmSequence::create())
            .map_err(|(_, error)| error)?;
        interface.select_debug_port(dp)?;
        Ok(Self { interface, ap })
    }
    pub(crate) fn memory(&mut self) -> Result<PassiveMemory<'_>> {
        Ok(PassiveMemory(self.interface.memory_interface(&self.ap)?))
    }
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
}
