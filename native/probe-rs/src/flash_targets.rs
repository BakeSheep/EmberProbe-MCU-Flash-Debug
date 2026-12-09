use crate::flash::FlashError;
use anyhow::{Result, ensure};
use probe_rs::{
    MemoryInterface,
    config::{Registry, Target},
    flashing::FlashAlgorithm,
};
use probe_rs_target::RawFlashAlgorithm;
use serde::Deserialize;
use std::{collections::BTreeMap, ops::Range, sync::LazyLock};

pub(crate) const FLASH_START: u64 = 0x0800_0000;
const GD32_BANK1: u64 = 0x0808_0000;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Profile {
    Stm32h750,
    Stm32f407,
    Stm32c53x,
    Stm32c55x,
    Stm32c59x,
    Gd32f10x,
    Gd32f10xDual,
    Gd32f1x0,
    Gd32f3x0,
    Gd32f30x,
    Gd32f30xDual,
    Ch32f103,
    Apm32e030,
    Apm32e103,
    Apm32f030,
    Apm32f051,
    Apm32f072,
    Apm32f091,
    Apm32f103,
    Apm32f10xCl,
    Apm32f40xPage,
    Apm32f40xSector,
    Apm32f411,
    Apm32f42x,
    Apm32f465,
}

#[derive(Deserialize)]
struct Layout {
    profile: Profile,
    algorithm: String,
    kib: u16,
    chips: Vec<String>,
    #[serde(default)]
    aliases: BTreeMap<String, String>,
}

static LAYOUTS: LazyLock<Vec<Layout>> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../src/hardware/native-flash-targets.json"
    ))
    .expect("Invalid internal Flash target table")
});

pub(crate) struct Chip {
    pub(crate) name: &'static str,
    layout: &'static Layout,
}

impl Chip {
    pub(crate) fn find(name: &str) -> Option<Self> {
        for layout in LAYOUTS.iter() {
            let canonical = layout.aliases.get(name).map_or(name, String::as_str);
            if let Some(name) = layout.chips.iter().find(|chip| chip.as_str() == canonical) {
                return Some(Self { name, layout });
            }
        }
        None
    }

    pub(crate) fn range(&self) -> Range<u64> {
        FLASH_START..FLASH_START + u64::from(self.layout.kib) * 1024
    }

    pub(crate) fn algorithm(&self) -> &'static str {
        &self.layout.algorithm
    }

    pub(crate) fn target(&self, registry: &Registry) -> Result<Target> {
        let target = registry.get_target_by_name(self.name)?;
        ensure!(
            target.name == self.name
                && target.cores.len() == 1
                && target.cores[0].core_type.is_cortex_m(),
            "Native Flash requires the exact built-in single-core Cortex-M target"
        );
        let range = self.range();
        let mut banks = target
            .memory_map
            .iter()
            .filter_map(|region| region.as_nvm_region())
            .filter(|bank| bank.range.start < range.end && bank.range.end > range.start)
            .collect::<Vec<_>>();
        banks.sort_by_key(|bank| bank.range.start);
        let expected = if self.layout.profile.gd32_dual_bank() {
            vec![range.start..GD32_BANK1, GD32_BANK1..range.end]
        } else {
            vec![range]
        };
        ensure!(
            banks.iter().map(|bank| &bank.range).eq(expected.iter()),
            "Built-in target has a different internal Flash layout"
        );
        let algorithm = self.flash_algorithm(&target)?;
        for bank in expected {
            validate_geometry(algorithm, &bank)?;
        }
        if self.layout.profile.gd32_dual_bank() {
            let sectors = &algorithm.flash_properties.sectors;
            ensure!(
                sectors.len() == 2
                    && sectors[0].size == 2048
                    && sectors[1].address == GD32_BANK1 - FLASH_START
                    && sectors[1].size == 4096,
                "GD32 extra-density targets require different erase pages on the two banks"
            );
        }
        FlashAlgorithm::assemble_from_raw_with_core(algorithm, &target.cores[0].name, &target)?;
        Ok(target)
    }

    pub(crate) fn flash_algorithm<'a>(&self, target: &'a Target) -> Result<&'a RawFlashAlgorithm> {
        let mut algorithms = target
            .flash_algorithms
            .iter()
            .filter(|algorithm| algorithm.name == self.algorithm());
        let algorithm = algorithms
            .next()
            .ok_or_else(|| anyhow::anyhow!("Missing built-in Flash algorithm"))?;
        ensure!(
            algorithms.next().is_none(),
            "Ambiguous built-in Flash algorithm"
        );
        Ok(algorithm)
    }

    pub(crate) fn observe(&self, core: &mut dyn MemoryInterface) -> Result<(u32, u16)> {
        let identity = self.layout.profile.identity(self.layout.kib);
        let (id, size) = identity.read(core)?;
        Ok((id & identity.mask, size))
    }

    pub(crate) fn identify(&self, core: &mut dyn MemoryInterface) -> Result<String> {
        let identity = self.layout.profile.identity(self.layout.kib);
        let (raw_id, size) = identity.read(core)?;
        let id = raw_id & identity.mask;
        let mismatch = |message| FlashError("PROBE_TARGET_MISMATCH", message);
        if !identity.ids.contains(&id) || size != self.layout.kib {
            return Err(mismatch(format!(
                "Expected {} with {} KiB Flash, read device ID 0x{id:08x} with {size} KiB",
                self.name, self.layout.kib
            ))
            .into());
        }
        if let Some(expected) = identity.core {
            let cpuid = core.read_word_32(0xe000_ed00)?;
            if cpuid >> 24 != 0x41 || (cpuid >> 4) & 0xfff != expected {
                return Err(
                    mismatch(format!("Core 0x{cpuid:08x} does not match {}", self.name)).into(),
                );
            }
        }
        if let Some(designer) = self.layout.profile.designer() {
            designer.require(core, self.name)?;
        }
        if matches!(self.layout.profile, Profile::Gd32f10x) && raw_id >> 16 == 0x1303 {
            return Err(mismatch(format!("GD32F1x0 revision does not match {}", self.name)).into());
        }
        // CH32F103 and APM32F103 can share DBGMCU_IDCODE. In the WCH FMC,
        // FLASH_CTLR[15] resets to 1 and bits [31:20] are reserved and read zero.
        if matches!(self.layout.profile, Profile::Ch32f103)
            && core.read_word_32(0x4002_2010)? & 0xfff0_8000 != 0x8000
        {
            return Err(
                mismatch("WCH Flash control register signature does not match".into()).into(),
            );
        }
        let mut uid = [0u32; 3];
        core.read_32(identity.uid_address, &mut uid)?;
        if uid == [0; 3] || uid == [u32::MAX; 3] {
            return Err(mismatch("MCU unique ID is unavailable".into()).into());
        }
        Ok(format!("{:08x}{:08x}{:08x}", uid[0], uid[1], uid[2]))
    }
}

pub(crate) fn resolve_generic_target(
    name: &str,
    registry: &Registry,
) -> Result<(Target, Vec<Range<u64>>)> {
    let target = registry.get_target_by_name(name).map_err(|error| {
        FlashError(
            "PROBE_RS_FLASH_NO_ALGORITHM",
            format!("Target {name} is not available for native Flash: {error}"),
        )
    })?;
    ensure!(
        target.cores.len() == 1 && target.cores[0].core_type.is_cortex_m(),
        "Native Flash requires a single Cortex-M core"
    );
    let mut banks: Vec<Range<u64>> = target
        .memory_map
        .iter()
        .filter_map(|region| region.as_nvm_region())
        .filter(|bank| bank.range.start < bank.range.end)
        .map(|bank| bank.range.clone())
        .collect();
    banks.sort_by_key(|bank| (bank.start, bank.end));
    if banks.is_empty() || target.flash_algorithms.is_empty() {
        return Err(FlashError(
            "PROBE_RS_FLASH_NO_ALGORITHM",
            format!("Target {} does not define a native Flash algorithm", target.name),
        )
        .into());
    }
    Ok((target, banks))
}

pub(crate) fn select_algorithms<'a>(
    target: &'a Target,
    data: &[crate::flash_images::ImageData],
) -> Result<Vec<&'a RawFlashAlgorithm>> {
    let core_name = &target.cores[0].name;
    let usable: Vec<&RawFlashAlgorithm> = target
        .flash_algorithms
        .iter()
        .filter(|algorithm| {
            let range = &algorithm.flash_properties.address_range;
            range.start < range.end
                && FlashAlgorithm::assemble_from_raw_with_core(algorithm, core_name, target).is_ok()
        })
        .collect();
    if usable.is_empty() {
        return Err(FlashError(
            "PROBE_RS_FLASH_NO_ALGORITHM",
            format!("Target {} has no usable native Flash algorithm", target.name),
        )
        .into());
    }
    let mut selected: Vec<&RawFlashAlgorithm> = Vec::new();
    for (address, bytes) in data.iter().flatten() {
        let end = *address + bytes.len() as u64;
        let mut cursor = *address;
        while cursor < end {
            let best = usable
                .iter()
                .copied()
                .filter(|algorithm| {
                    let range = &algorithm.flash_properties.address_range;
                    range.start <= cursor && cursor < range.end
                })
                .max_by_key(|algorithm| {
                    let already = selected.iter().any(|c| c.name == algorithm.name);
                    (
                        algorithm.default,
                        already,
                        algorithm.flash_properties.address_range.end,
                    )
                })
                .ok_or_else(|| {
                    FlashError(
                        "PROBE_RS_FLASH_NO_ALGORITHM",
                        format!(
                            "No Flash algorithm covers {cursor:#010x}..{end:#010x} on {}",
                            target.name
                        ),
                    )
                })?;
            if !selected.iter().any(|chosen| chosen.name == best.name) {
                selected.push(best);
            }
            cursor = end.min(best.flash_properties.address_range.end);
        }
    }
    if selected.is_empty() {
        return Err(FlashError(
            "PROBE_RS_FLASH_NO_ALGORITHM",
            format!("Target {} has no usable native Flash algorithm", target.name),
        )
        .into());
    }
    Ok(selected)
}

pub(crate) fn read_cpuid(core: &mut dyn MemoryInterface, chip: &str) -> Result<u32> {
    let cpuid = core.read_word_32(0xe000_ed00)?;
    if cpuid == 0 || cpuid == u32::MAX {
        return Err(FlashError(
            "PROBE_TARGET_MISMATCH",
            format!("Core CPUID is unavailable for {chip}"),
        )
        .into());
    }
    Ok(cpuid)
}

fn validate_geometry(algorithm: &RawFlashAlgorithm, bank: &Range<u64>) -> Result<()> {
    let props = &algorithm.flash_properties;
    let base = props.address_range.start;
    let page_size = u64::from(props.page_size);
    ensure!(
        base <= bank.start
            && bank.end <= props.address_range.end
            && page_size != 0
            && (bank.start - base).is_multiple_of(page_size)
            && (bank.end - base).is_multiple_of(page_size),
        "Built-in algorithm does not cover the Flash bank"
    );
    let sectors = &props.sectors;
    ensure!(
        sectors.first().is_some_and(|first| first.address == 0),
        "Missing first erase sector"
    );
    for (index, sector) in sectors.iter().enumerate() {
        let start = base
            .checked_add(sector.address)
            .ok_or_else(|| anyhow::anyhow!("Invalid sector address"))?;
        let end = match sectors.get(index + 1) {
            Some(next) => base
                .checked_add(next.address)
                .ok_or_else(|| anyhow::anyhow!("Invalid sector end"))?,
            None => props.address_range.end,
        };
        ensure!(
            start < end
                && end <= props.address_range.end
                && sector.size > 0
                && sector.size.is_multiple_of(page_size)
                && (end - start).is_multiple_of(sector.size),
            "Invalid erase sector geometry"
        );
        let overlap_start = start.max(bank.start);
        let overlap_end = end.min(bank.end);
        if overlap_start < overlap_end {
            ensure!(
                (overlap_start - start).is_multiple_of(sector.size)
                    && (overlap_end - start).is_multiple_of(sector.size),
                "An erase sector crosses the Flash bank boundary"
            );
        }
    }
    Ok(())
}

enum Capacity {
    Halfword(u64),
    Word(u64),
}

struct Identity {
    core: Option<u32>,
    id_address: u64,
    mask: u32,
    ids: &'static [u32],
    size: Capacity,
    uid_address: u64,
}

impl Identity {
    fn read(&self, core: &mut dyn MemoryInterface) -> Result<(u32, u16)> {
        let id = core.read_word_32(self.id_address)?;
        let size = match self.size {
            Capacity::Halfword(address) => core.read_word_16(address)?,
            Capacity::Word(address) => core.read_word_32(address)? as u16,
        };
        Ok((id, size))
    }
}

impl Profile {
    fn gd32_dual_bank(self) -> bool {
        matches!(self, Self::Gd32f10xDual | Self::Gd32f30xDual)
    }

    fn designer(self) -> Option<Designer> {
        match self {
            Self::Stm32f407 => Some(Designer::StMicroelectronics),
            Self::Gd32f10x | Self::Gd32f10xDual | Self::Gd32f30x | Self::Gd32f30xDual => {
                Some(Designer::GigaDevice)
            }
            // Some APM32 device/revision IDs are shared with STM32 and other compatible parts.
            Self::Apm32f030
            | Self::Apm32f051
            | Self::Apm32f072
            | Self::Apm32f091
            | Self::Apm32f103
            | Self::Apm32f40xSector
            | Self::Apm32f42x
            | Self::Apm32f465 => Some(Designer::Geehy),
            _ => None,
        }
    }

    fn identity(self, kib: u16) -> Identity {
        use Capacity::{Halfword, Word};
        const F0: (Option<u32>, u64, u32, Capacity, u64) = (
            Some(0xc60),
            0x4001_5800,
            0xffff_0fff,
            Word(0x1fff_f7cc),
            0x1fff_f7ac,
        );
        const F1: (Option<u32>, u64, u32, Capacity, u64) = (
            Some(0xc23),
            0xe004_2000,
            0xffff_0fff,
            Halfword(0x1fff_f7e0),
            0x1fff_f7e8,
        );
        const F4: (Option<u32>, u64, u32, Capacity, u64) = (
            Some(0xc24),
            0xe004_2000,
            0xffff_0fff,
            Halfword(0x1fff_7a22),
            0x1fff_7a10,
        );
        let apm = |(core, id_address, mask, size, uid_address), ids| Identity {
            core,
            id_address,
            mask,
            ids,
            size,
            uid_address,
        };
        let (core, id_address, mask, ids, size, uid_address): (_, _, _, &'static [u32], _, _) =
            match self {
                Self::Stm32h750 => (
                    None,
                    0x5c00_1000,
                    0xfff,
                    &[0x450],
                    Halfword(0x1ff1_e880),
                    0x1ff1_e800,
                ),
                Self::Stm32f407 => (
                    Some(0xc24),
                    0xe004_2000,
                    0xfff,
                    &[0x413],
                    Halfword(0x1fff_7a22),
                    0x1fff_7a10,
                ),
                Self::Stm32c53x | Self::Stm32c55x | Self::Stm32c59x => {
                    let ids: &'static [u32] = match self {
                        Self::Stm32c53x => &[0x44f],
                        Self::Stm32c55x => &[0x44e],
                        _ => &[0x45a],
                    };
                    (
                        Some(0xd21),
                        0x4402_4000,
                        0xfff,
                        ids,
                        Word(0x08ff_f80c),
                        0x08ff_f800,
                    )
                }
                Self::Gd32f10x => {
                    let ids: &'static [u32] = match kib {
                        ..=32 => &[0x410, 0x412],
                        ..=128 => &[0x410],
                        _ => &[0x414],
                    };
                    (
                        Some(0xc23),
                        0xe004_2000,
                        0xfff,
                        ids,
                        Word(0x1fff_f7e0),
                        0x1fff_f7e8,
                    )
                }
                Self::Gd32f10xDual => (
                    Some(0xc23),
                    0xe004_2000,
                    0xfff,
                    &[0x430],
                    Word(0x1fff_f7e0),
                    0x1fff_f7e8,
                ),
                Self::Gd32f1x0 => (
                    Some(0xc23),
                    0xe004_2000,
                    0xffff_0fff,
                    &[0x1303_0410],
                    Word(0x1fff_f7e0),
                    0x1fff_f7ac,
                ),
                Self::Gd32f3x0 => (
                    Some(0xc24),
                    0xe004_2000,
                    0xffff_0fff,
                    &[0x1704_0410],
                    Word(0x1fff_f7e0),
                    0x1fff_f7ac,
                ),
                Self::Gd32f30x => (
                    Some(0xc24),
                    0xe004_2000,
                    0xfff,
                    &[0x414],
                    Word(0x1fff_f7e0),
                    0x1fff_f7e8,
                ),
                Self::Gd32f30xDual => (
                    Some(0xc24),
                    0xe004_2000,
                    0xfff,
                    &[0x430],
                    Word(0x1fff_f7e0),
                    0x1fff_f7e8,
                ),
                Self::Ch32f103 => (
                    Some(0xc23),
                    0xe004_2000,
                    0xffff_0fff,
                    &[0x2000_0410],
                    Halfword(0x1fff_f7e0),
                    0x1fff_f7e8,
                ),
                Self::Apm32e030 => return apm(F0, &[0x0010_0440]),
                Self::Apm32e103 => return apm(F1, &[0x000a_0414]),
                Self::Apm32f030 => {
                    let ids: &'static [u32] = match kib {
                        32 => &[0x1000_0444],
                        64 => &[0x1001_0440],
                        _ => &[0x1000_0442],
                    };
                    return apm(F0, ids);
                }
                Self::Apm32f051 => return apm(F0, &[0x1000_0440, 0x1001_0440]),
                Self::Apm32f072 => {
                    return apm(F0, &[0x1000_0448, 0x1001_0448, 0x2000_0448, 0x2001_0448]);
                }
                Self::Apm32f091 => return apm(F0, &[0x1000_0442]),
                Self::Apm32f103 if kib <= 128 => {
                    return apm(F1, &[0x0000_0410, 0x2000_0410, 0x2001_0410, 0x2003_0410]);
                }
                Self::Apm32f103 => return apm(F1, &[0x1000_0414, 0x1001_0414]),
                Self::Apm32f10xCl => return apm(F1, &[0x0014_0418]),
                Self::Apm32f40xPage => (
                    Some(0xc24),
                    0xe004_2000,
                    0xffff_0fff,
                    &[0x001d_0012],
                    Halfword(0x1fff_f7e0),
                    0x1fff_f7e8,
                ),
                Self::Apm32f40xSector => {
                    return apm(
                        F4,
                        &[
                            0x1000_0413,
                            0x1001_0413,
                            0x1003_0413,
                            0x1007_0413,
                            0x100f_0413,
                            0x101f_0413,
                        ],
                    );
                }
                Self::Apm32f411 => return apm(F4, &[0x0015_0431, 0x0015_0433]),
                Self::Apm32f42x => return apm(F4, &[0x1000_0419, 0x2000_0419]),
                Self::Apm32f465 => (
                    Some(0xc24),
                    0xe004_2000,
                    0xfff,
                    &[0x413],
                    Halfword(0x1fff_7a22),
                    0x1fff_7a10,
                ),
            };
        Identity {
            core,
            id_address,
            mask,
            ids,
            size,
            uid_address,
        }
    }
}

enum Designer {
    StMicroelectronics,
    GigaDevice,
    Geehy,
}

impl Designer {
    fn require(self, core: &mut dyn MemoryInterface, chip: &str) -> Result<()> {
        let bank = core.read_word_32(0xe00f_ffd0)? & 0xf;
        let pid1 = core.read_word_32(0xe00f_ffe4)?;
        let pid2 = core.read_word_32(0xe00f_ffe8)?;
        let identity = ((pid2 & 7) << 4) | ((pid1 >> 4) & 15);
        let matches = match self {
            Self::StMicroelectronics => (bank, identity) == (0, 0x20),
            Self::GigaDevice => matches!((bank, identity), (6, 0x48) | (7, 0x51)),
            Self::Geehy => (bank, identity) == (11, 0x23),
        };
        if pid2 & 8 == 0 || !matches {
            return Err(FlashError(
                "PROBE_TARGET_MISMATCH",
                format!("CoreSight designer does not match {chip}"),
            )
            .into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use probe_rs::{Permissions, flashing::DownloadOptions, probe::fake_probe::FakeProbe};
    use std::collections::BTreeSet;

    struct IdentityRegisters(BTreeMap<u64, u32>);

    impl MemoryInterface for IdentityRegisters {
        fn supports_native_64bit_access(&mut self) -> bool {
            false
        }

        fn supports_8bit_transfers(&self) -> Result<bool, probe_rs::Error> {
            Ok(false)
        }

        fn flush(&mut self) -> Result<(), probe_rs::Error> {
            Ok(())
        }

        fn read_8(&mut self, _: u64, _: &mut [u8]) -> Result<(), probe_rs::Error> {
            unreachable!()
        }

        fn read_16(&mut self, address: u64, data: &mut [u16]) -> Result<(), probe_rs::Error> {
            for (offset, value) in data.iter_mut().enumerate() {
                let address = address + offset as u64 * 2;
                *value = (self.0[&(address & !3)] >> ((address & 2) * 8)) as u16;
            }
            Ok(())
        }

        fn read_32(&mut self, address: u64, data: &mut [u32]) -> Result<(), probe_rs::Error> {
            for (offset, value) in data.iter_mut().enumerate() {
                *value = self.0[&(address + offset as u64 * 4)];
            }
            Ok(())
        }

        fn read_64(&mut self, _: u64, _: &mut [u64]) -> Result<(), probe_rs::Error> {
            unreachable!()
        }

        fn write_8(&mut self, _: u64, _: &[u8]) -> Result<(), probe_rs::Error> {
            unreachable!()
        }

        fn write_16(&mut self, _: u64, _: &[u16]) -> Result<(), probe_rs::Error> {
            unreachable!()
        }

        fn write_32(&mut self, _: u64, _: &[u32]) -> Result<(), probe_rs::Error> {
            unreachable!()
        }

        fn write_64(&mut self, _: u64, _: &[u64]) -> Result<(), probe_rs::Error> {
            unreachable!()
        }
    }

    #[test]
    fn ch32_requires_the_wch_flash_controller_on_a_shared_device_id() -> Result<()> {
        let mut core = IdentityRegisters(BTreeMap::from([
            (0xe004_2000, 0x2000_0410),
            (0xe000_ed00, 0x410f_c231),
            (0x1fff_f7e0, 64),
            (0x1fff_f7e8, 1),
            (0x1fff_f7ec, 2),
            (0x1fff_f7f0, 3),
            (0x4002_2010, 0x8080),
        ]));
        let chip = Chip::find("CH32F103C8U6").unwrap();
        assert_eq!(chip.identify(&mut core)?, "000000010000000200000003");
        for control in [0x80, u32::MAX] {
            core.0.insert(0x4002_2010, control);
            let error = chip.identify(&mut core).unwrap_err();
            assert_eq!(
                error.downcast_ref::<FlashError>().unwrap().0,
                "PROBE_TARGET_MISMATCH"
            );
        }
        Ok(())
    }

    #[test]
    fn stm32f407_and_apm32f407_require_their_own_coresight_designer() -> Result<()> {
        let mut core = IdentityRegisters(BTreeMap::from([
            (0xe004_2000, 0x1000_6413),
            (0xe000_ed00, 0x410f_c241),
            (0x1fff_7a20, 1024 << 16),
            (0x1fff_7a10, 1),
            (0x1fff_7a14, 2),
            (0x1fff_7a18, 3),
            (0xe00f_ffd0, 0),
            (0xe00f_ffe4, 0x04),
            (0xe00f_ffe8, 0x0a),
        ]));
        let stm = Chip::find("STM32F407VG").unwrap();
        let apm = Chip::find("APM32F407VG").unwrap();
        assert_eq!(stm.identify(&mut core)?, "000000010000000200000003");
        assert!(apm.identify(&mut core).is_err());
        core.0.insert(0xe00f_ffd0, 11);
        core.0.insert(0xe00f_ffe4, 0x34);
        assert_eq!(apm.identify(&mut core)?, "000000010000000200000003");
        assert!(stm.identify(&mut core).is_err());
        Ok(())
    }

    #[test]
    fn every_flash_entry_resolves_its_exact_target_geometry() {
        let registry = Registry::from_builtin_families();
        let mut names = BTreeSet::new();
        for layout in LAYOUTS.iter() {
            for name in &layout.chips {
                assert!(names.insert(name));
                Chip::find(name)
                    .unwrap()
                    .target(&registry)
                    .unwrap_or_else(|err| panic!("{name}: {err:#}"));
            }
            for (alias, name) in &layout.aliases {
                assert!(names.insert(alias));
                assert_eq!(Chip::find(alias).unwrap().name, name);
                let target = registry
                    .get_target_by_name(alias)
                    .unwrap_or_else(|err| panic!("{alias}: {err:#}"));
                let canonical = registry.get_target_by_name(name).unwrap();
                assert_eq!(target.memory_map, canonical.memory_map, "{alias}");
            }
        }
    }

    #[test]
    fn gd32_cross_bank_images_use_the_last_2k_and_first_4k_sectors() -> Result<()> {
        let registry = Registry::from_builtin_families();
        for name in ["GD32F101RG", "GD32F103RF", "GD32F303ZG"] {
            let chip = Chip::find(name).unwrap();
            let target = chip.target(&registry)?;
            let raw = chip.flash_algorithm(&target)?;
            let algorithm =
                FlashAlgorithm::assemble_from_raw_with_core(raw, &target.cores[0].name, &target)?;
            let end_of_bank0 = algorithm.sector_info(GD32_BANK1 - 1).unwrap();
            assert_eq!(
                (end_of_bank0.base_address, end_of_bank0.size),
                (GD32_BANK1 - 2048, 2048)
            );
            let start_of_bank1 = algorithm.sector_info(GD32_BANK1).unwrap();
            assert_eq!(
                (start_of_bank1.base_address, start_of_bank1.size),
                (GD32_BANK1, 4096)
            );
            assert!(validate_geometry(raw, &(GD32_BANK1..GD32_BANK1 + 2048)).is_err());

            let mut loader = target.flash_loader();
            loader.add_data(GD32_BANK1 - 2, &[1, 2, 3, 4])?;
            assert!(
                loader
                    .add_data(chip.range().end - 2, &[1, 2, 3, 4])
                    .is_err()
            );
            let mut session = FakeProbe::with_mocked_core()
                .into_probe()
                .attach_with_registry(target, Permissions::default(), &registry)?;
            let mut options = DownloadOptions::new();
            options.dry_run = true;
            options.keep_unwritten_bytes = true;
            options.preferred_algos.push(chip.algorithm().to_owned());
            loader.commit(&mut session, options)?;
        }
        Ok(())
    }

    #[test]
    fn generic_targets_resolve_and_reject_missing_algorithms() -> Result<()> {
        let registry = Registry::from_builtin_families();
        assert!(Chip::find("nrf51822_xxAC").is_none());
        let (target, banks) = resolve_generic_target("nrf51822_xxAC", &registry)?;
        assert!(!banks.is_empty());
        let data = vec![vec![(banks[0].start, vec![1, 2, 3, 4])]];
        let algorithms = select_algorithms(&target, &data)?;
        assert!(!algorithms.is_empty());
        let error = resolve_generic_target("APM32F003F6", &registry).unwrap_err();
        assert_eq!(
            error.downcast_ref::<FlashError>().unwrap().0,
            "PROBE_RS_FLASH_NO_ALGORITHM"
        );
        Ok(())
    }
}
