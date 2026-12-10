use probe_rs::{
    Error, Permissions, Session,
    architecture::arm::{
        ApAddress, ArmDebugInterface, ArmError, DapAccess, DapProbe, FullyQualifiedApAddress,
        component::TraceSink,
        dp::DpAddress,
        memory::{ArmMemoryInterface, CoresightComponent},
        sequences::{ArmDebugSequence, DebugEraseSequence, DefaultArmSequence},
    },
    config::{DebugSequence, Target},
};
use probe_rs_target::CoreType;
use std::sync::Arc;

#[derive(Debug)]
struct NonCacheableAp1 {
    inner: Arc<dyn ArmDebugSequence>,
}

impl NonCacheableAp1 {
    fn wrap(inner: Arc<dyn ArmDebugSequence>) -> Arc<dyn ArmDebugSequence> {
        Arc::new(Self { inner })
    }
}

impl ArmDebugSequence for NonCacheableAp1 {
    fn ahb_ap_cacheable(&self, ap: &FullyQualifiedApAddress) -> bool {
        // Cacheable AP1 transfers fault on non-cacheable factory/OTP Flash areas
        // on STM32C5, STM32H5, and STM32WBA Cortex-M33 parts.
        !matches!(ap.ap(), ApAddress::V1(1)) && self.inner.ahb_ap_cacheable(ap)
    }

    fn reset_hardware_assert(&self, interface: &mut dyn DapProbe) -> Result<(), ArmError> {
        self.inner.reset_hardware_assert(interface)
    }

    fn reset_hardware_deassert(
        &self,
        probe: &mut dyn ArmDebugInterface,
        default_ap: &FullyQualifiedApAddress,
    ) -> Result<(), ArmError> {
        self.inner.reset_hardware_deassert(probe, default_ap)
    }

    fn debug_port_setup(
        &self,
        interface: &mut dyn DapProbe,
        dp: DpAddress,
    ) -> Result<(), ArmError> {
        self.inner.debug_port_setup(interface, dp)
    }

    fn debug_port_start(
        &self,
        interface: &mut dyn DapAccess,
        dp: DpAddress,
    ) -> Result<(), ArmError> {
        self.inner.debug_port_start(interface, dp)
    }

    fn debug_core_start(
        &self,
        interface: &mut dyn ArmDebugInterface,
        core_ap: &FullyQualifiedApAddress,
        core_type: CoreType,
        debug_base: Option<u64>,
        cti_base: Option<u64>,
    ) -> Result<(), ArmError> {
        self.inner
            .debug_core_start(interface, core_ap, core_type, debug_base, cti_base)
    }

    fn reset_catch_set(
        &self,
        core: &mut dyn ArmMemoryInterface,
        core_type: CoreType,
        debug_base: Option<u64>,
    ) -> Result<(), ArmError> {
        self.inner.reset_catch_set(core, core_type, debug_base)
    }

    fn reset_catch_clear(
        &self,
        core: &mut dyn ArmMemoryInterface,
        core_type: CoreType,
        debug_base: Option<u64>,
    ) -> Result<(), ArmError> {
        self.inner.reset_catch_clear(core, core_type, debug_base)
    }

    fn trace_start(
        &self,
        interface: &mut dyn ArmDebugInterface,
        components: &[CoresightComponent],
        sink: &TraceSink,
    ) -> Result<(), ArmError> {
        self.inner.trace_start(interface, components, sink)
    }

    fn reset_system(
        &self,
        interface: &mut dyn ArmMemoryInterface,
        core_type: CoreType,
        debug_base: Option<u64>,
    ) -> Result<(), ArmError> {
        self.inner.reset_system(interface, core_type, debug_base)
    }

    fn debug_device_unlock(
        &self,
        interface: &mut dyn ArmDebugInterface,
        default_ap: &FullyQualifiedApAddress,
        permissions: &Permissions,
    ) -> Result<(), ArmError> {
        self.inner
            .debug_device_unlock(interface, default_ap, permissions)
    }

    fn recover_support_start(
        &self,
        interface: &mut dyn ArmMemoryInterface,
    ) -> Result<(), ArmError> {
        self.inner.recover_support_start(interface)
    }

    fn debug_core_stop(
        &self,
        interface: &mut dyn ArmMemoryInterface,
        core_type: CoreType,
    ) -> Result<(), ArmError> {
        self.inner.debug_core_stop(interface, core_type)
    }

    fn debug_port_stop(&self, interface: &mut dyn DapProbe, dp: DpAddress) -> Result<(), ArmError> {
        self.inner.debug_port_stop(interface, dp)
    }

    fn debug_port_connect(
        &self,
        interface: &mut dyn DapProbe,
        dp: DpAddress,
    ) -> Result<(), ArmError> {
        self.inner.debug_port_connect(interface, dp)
    }

    fn prepare_running_on_ram(
        &self,
        session: &mut Session,
        vector_table_addr: u64,
        core_id: usize,
    ) -> Result<(), Error> {
        self.inner
            .prepare_running_on_ram(session, vector_table_addr, core_id)
    }

    fn on_attach(
        &self,
        interface: &mut dyn ArmDebugInterface,
        ap: &FullyQualifiedApAddress,
        core_type: CoreType,
    ) -> Result<(), ArmError> {
        self.inner.on_attach(interface, ap, core_type)
    }

    fn debug_erase_sequence(&self) -> Option<Arc<dyn DebugEraseSequence>> {
        self.inner.debug_erase_sequence()
    }

    fn allowed_access_ports(&self) -> Vec<u8> {
        self.inner.allowed_access_ports()
    }
}

fn disables_ap1_cacheability(target: &Target) -> bool {
    let name = target.name.as_str();
    ["STM32C5", "STM32H5", "STM32WBA"].iter().any(|prefix| {
        name.len() >= prefix.len() && name[..prefix.len()].eq_ignore_ascii_case(prefix)
    })
}

pub(crate) fn passive_sequence(target: &Target) -> Arc<dyn ArmDebugSequence> {
    let sequence = DefaultArmSequence::create();
    if disables_ap1_cacheability(target) {
        NonCacheableAp1::wrap(sequence)
    } else {
        sequence
    }
}

pub(crate) fn managed_target(mut target: Target) -> Target {
    if disables_ap1_cacheability(&target)
        && let DebugSequence::Arm(inner) = target.debug_sequence
    {
        target.debug_sequence = DebugSequence::Arm(NonCacheableAp1::wrap(inner));
    }
    target
}

#[cfg(test)]
mod tests {
    use super::*;
    use probe_rs::config::Registry;

    #[derive(Debug)]
    struct SpySequence {
        ports: Vec<u8>,
        disable_ap0: bool,
    }

    impl ArmDebugSequence for SpySequence {
        fn ahb_ap_cacheable(&self, ap: &FullyQualifiedApAddress) -> bool {
            !(self.disable_ap0 && matches!(ap.ap(), ApAddress::V1(0)))
        }

        fn allowed_access_ports(&self) -> Vec<u8> {
            self.ports.clone()
        }
    }

    #[test]
    fn disables_cacheability_on_stm32c5_h5_wba_ap1_and_preserves_vendor_sequence()
    -> anyhow::Result<()> {
        let registry = Registry::from_builtin_families();
        let ap0 = FullyQualifiedApAddress::v1_with_default_dp(0);
        let ap1 = FullyQualifiedApAddress::v1_with_default_dp(1);
        for (name, cacheable_ap1, vendor_marker) in [
            ("STM32C593RET6", false, None),
            ("STM32H563ZI", false, Some("Stm32Armv8")),
            ("STM32WBA52CG", false, Some("Stm32")),
            ("STM32F407VG", true, None),
            ("STM32H750VB", true, Some("Stm32h7")),
        ] {
            let target = registry.get_target_by_name(name)?;
            let DebugSequence::Arm(before) = target.debug_sequence.clone() else {
                panic!("Expected an Arm target");
            };
            let before_debug = format!("{before:?}");
            let passive = passive_sequence(&target);
            let DebugSequence::Arm(managed) = managed_target(target).debug_sequence else {
                panic!("Expected an Arm target");
            };
            assert!(
                format!("{managed:?}").contains(&before_debug),
                "{name} lost inner sequence {before_debug}: {managed:?}"
            );
            if let Some(marker) = vendor_marker {
                assert!(
                    format!("{managed:?}").contains(marker),
                    "{name} lost vendor sequence {marker}: {managed:?}"
                );
            }
            for sequence in [passive, managed] {
                assert!(sequence.ahb_ap_cacheable(&ap0), "{name}");
                assert_eq!(sequence.ahb_ap_cacheable(&ap1), cacheable_ap1, "{name}");
            }
        }
        Ok(())
    }

    #[test]
    fn non_cacheable_wrapper_delegates_to_inner_sequence() {
        let ap0 = FullyQualifiedApAddress::v1_with_default_dp(0);
        let ap1 = FullyQualifiedApAddress::v1_with_default_dp(1);
        let wrapped = NonCacheableAp1::wrap(Arc::new(SpySequence {
            ports: vec![0, 1],
            disable_ap0: true,
        }));
        assert_eq!(wrapped.allowed_access_ports(), vec![0, 1]);
        assert!(!wrapped.ahb_ap_cacheable(&ap0));
        assert!(!wrapped.ahb_ap_cacheable(&ap1));
    }
}
