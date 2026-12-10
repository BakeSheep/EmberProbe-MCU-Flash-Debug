use crate::flash::FlashError;
use anyhow::{Context, Result, ensure};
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
const STM32C5_FLASH_SIZE_REGISTER: u64 = 0x08ff_f80c;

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
            let cpuid = core
                .read_word_32(0xe000_ed00)
                .context("Read Cortex-M CPUID at 0xe000ed00")?;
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
        core.read_32(identity.uid_address, &mut uid)
            .with_context(|| format!("Read MCU UID at {:#010x}", identity.uid_address))?;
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
            format!(
                "Target {} does not define a native Flash algorithm",
                target.name
            ),
        )
        .into());
    }
    Ok((target, banks))
}

fn region_has_data(region: &Range<u64>, data: &[crate::flash_images::ImageData]) -> bool {
    region.start < region.end
        && data.iter().flatten().any(|(address, bytes)| {
            !bytes.is_empty()
                && *address < region.end
                && address.saturating_add(bytes.len() as u64) > region.start
        })
}

fn algorithm_matches_region(
    algorithm: &RawFlashAlgorithm,
    region: &Range<u64>,
    core_name: &String,
) -> bool {
    let range = &algorithm.flash_properties.address_range;
    range.start < range.end
        && range.start <= region.start
        && region.end <= range.end
        && (algorithm.cores.is_empty() || algorithm.cores.contains(core_name))
}

pub(crate) fn select_algorithms<'a>(
    target: &'a Target,
    data: &[crate::flash_images::ImageData],
) -> Result<Vec<&'a RawFlashAlgorithm>> {
    let touched: Vec<(&Range<u64>, &String)> = target
        .memory_map
        .iter()
        .filter_map(|region| region.as_nvm_region())
        .filter(|region| region_has_data(&region.range, data))
        .map(|region| {
            let core_name = region.cores.first().ok_or_else(|| {
                FlashError(
                    "PROBE_RS_FLASH_NO_ALGORITHM",
                    format!(
                        "Flash region {:#010x}..{:#010x} on {} has no core access",
                        region.range.start, region.range.end, target.name
                    ),
                )
            })?;
            if target.core_index_by_name(core_name).is_none() {
                return Err(FlashError(
                    "PROBE_RS_FLASH_NO_ALGORITHM",
                    format!(
                        "Flash region {:#010x}..{:#010x} on {} references unknown core {core_name}",
                        region.range.start, region.range.end, target.name
                    ),
                )
                .into());
            }
            Ok((&region.range, core_name))
        })
        .collect::<Result<_>>()?;
    if touched.is_empty() {
        return Err(FlashError(
            "PROBE_RS_FLASH_NO_ALGORITHM",
            format!(
                "Target {} has no Flash region covering the load image",
                target.name
            ),
        )
        .into());
    }
    let mut ordered: Vec<&Range<u64>> = touched.iter().map(|(range, _)| *range).collect();
    ordered.sort_by_key(|range| (range.start, range.end));
    for pair in ordered.windows(2) {
        if pair[0].end > pair[1].start {
            return Err(FlashError(
                "PROBE_RS_FLASH_RANGE",
                format!(
                    "Target {} defines overlapping Flash regions {:#010x}..{:#010x} and {:#010x}..{:#010x}",
                    target.name, pair[0].start, pair[0].end, pair[1].start, pair[1].end
                ),
            )
            .into());
        }
    }
    let usable: Vec<&RawFlashAlgorithm> = target
        .flash_algorithms
        .iter()
        .filter(|algorithm| {
            let range = &algorithm.flash_properties.address_range;
            range.start < range.end
                && touched.iter().any(|(region, region_core)| {
                    algorithm_matches_region(algorithm, region, region_core)
                        && FlashAlgorithm::assemble_from_raw_with_core(
                            algorithm,
                            region_core,
                            target,
                        )
                        .is_ok()
                })
        })
        .collect();
    if usable.is_empty() {
        return Err(FlashError(
            "PROBE_RS_FLASH_NO_ALGORITHM",
            format!(
                "Target {} has no usable native Flash algorithm",
                target.name
            ),
        )
        .into());
    }
    let mut selected: Vec<&RawFlashAlgorithm> = Vec::new();
    for (region, region_core) in &touched {
        let best = usable
            .iter()
            .copied()
            .filter(|algorithm| {
                algorithm_matches_region(algorithm, region, region_core)
                    && FlashAlgorithm::assemble_from_raw_with_core(algorithm, region_core, target)
                        .is_ok()
            })
            .max_by_key(|algorithm| {
                let already = selected.iter().any(|chosen| chosen.name == algorithm.name);
                let covered = touched
                    .iter()
                    .filter(|(other, other_core)| {
                        algorithm_matches_region(algorithm, other, other_core)
                    })
                    .count();
                (
                    already,
                    algorithm.default,
                    covered,
                    algorithm.flash_properties.address_range.end,
                )
            })
            .ok_or_else(|| {
                FlashError(
                    "PROBE_RS_FLASH_NO_ALGORITHM",
                    format!(
                        "No Flash algorithm covers region {:#010x}..{:#010x} on {}",
                        region.start, region.end, target.name
                    ),
                )
            })?;
        if !selected.iter().any(|chosen| chosen.name == best.name) {
            selected.push(best);
        }
    }
    // Drop any earlier narrower choice superseded by a later wider choice so
    // FlashLoader::get_flash_algorithm_for_region never hits MultiplePreferredAlgos.
    let mut index = 0;
    while index < selected.len() {
        let candidate = selected[index];
        let superseded = touched.iter().all(|(region, region_core)| {
            !algorithm_matches_region(candidate, region, region_core)
                || selected.iter().enumerate().any(|(other_index, other)| {
                    other_index != index && algorithm_matches_region(other, region, region_core)
                })
        });
        if superseded {
            selected.remove(index);
        } else {
            index += 1;
        }
    }
    for (region, region_core) in &touched {
        let matching = target
            .flash_algorithms
            .iter()
            .filter(|algorithm| {
                algorithm_matches_region(algorithm, region, region_core)
                    && selected.iter().any(|chosen| chosen.name == algorithm.name)
            })
            .count();
        if matching != 1 {
            return Err(FlashError(
                "PROBE_RS_FLASH_NO_ALGORITHM",
                format!(
                    "Ambiguous Flash algorithm selection for region {:#010x}..{:#010x} on {}",
                    region.start, region.end, target.name
                ),
            )
            .into());
        }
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
        let id = core
            .read_word_32(self.id_address)
            .with_context(|| format!("Read MCU device ID at {:#010x}", self.id_address))?;
        let size = match self.size {
            Capacity::Halfword(address) => core
                .read_word_16(address)
                .with_context(|| format!("Read 16-bit Flash size at {address:#010x}"))?,
            Capacity::Word(address) => core
                .read_word_32(address)
                .map(|word| word as u16)
                .with_context(|| format!("Read 32-bit Flash size at {address:#010x}"))?,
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
                        // RM0522: FLASH_SIZE occupies the low halfword of this register.
                        Halfword(STM32C5_FLASH_SIZE_REGISTER),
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
    fn stm32c5_identity_requires_the_observed_flash_size() -> Result<()> {
        let mut core = IdentityRegisters(BTreeMap::from([
            (0x4402_4000, 0x1001_645a),
            (STM32C5_FLASH_SIZE_REGISTER, 512),
            (0xe000_ed00, 0x410f_d214),
            (0x08ff_f800, 1),
            (0x08ff_f804, 2),
            (0x08ff_f808, 3),
        ]));
        let re = Chip::find("STM32C593RET6").unwrap();
        let rg = Chip::find("STM32C593RGT6").unwrap();
        assert_eq!(re.observe(&mut core)?, (0x45a, 512));
        assert_eq!(re.identify(&mut core)?, "000000010000000200000003");
        let mismatch = rg.identify(&mut core).unwrap_err();
        assert_eq!(
            mismatch.downcast_ref::<FlashError>().unwrap().0,
            "PROBE_TARGET_MISMATCH"
        );
        core.0.insert(STM32C5_FLASH_SIZE_REGISTER, 1024);
        assert_eq!(rg.observe(&mut core)?, (0x45a, 1024));
        assert_eq!(rg.identify(&mut core)?, "000000010000000200000003");
        Ok(())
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

    #[test]
    fn select_algorithms_requires_full_nvm_region_coverage_like_flash_loader() -> Result<()> {
        let registry = Registry::from_builtin_families();
        let (ra2, banks) = resolve_generic_target("R7FA2E1A7", &registry)?;
        let small = vec![vec![(banks[0].start, vec![1, 2, 3, 4])]];
        let error = select_algorithms(&ra2, &small).unwrap_err();
        assert_eq!(
            error.downcast_ref::<FlashError>().unwrap().0,
            "PROBE_RS_FLASH_NO_ALGORITHM"
        );

        // An uncovered OTP region must not block main Flash, but writing into OTP must fail in preflight.
        let (h5, _) = resolve_generic_target("STM32H563ZI", &registry)?;
        let bank1_only = vec![vec![(FLASH_START, vec![1, 2, 3, 4])]];
        assert_eq!(select_algorithms(&h5, &bank1_only)?.len(), 1);
        let otp = vec![vec![(0x08ff_f000, vec![1, 2, 3, 4])]];
        let otp_error = select_algorithms(&h5, &otp).unwrap_err();
        assert_eq!(
            otp_error.downcast_ref::<FlashError>().unwrap().0,
            "PROBE_RS_FLASH_NO_ALGORITHM"
        );
        Ok(())
    }

    #[test]
    fn select_algorithms_rejects_overlapping_regions_and_deduplicates_superseded_algos()
    -> Result<()> {
        use probe_rs_target::{MemoryRegion, NvmRegion};

        let registry = Registry::from_builtin_families();
        let (base, _) = resolve_generic_target("nrf51822_xxAC", &registry)?;

        // Overlapping touched NVM regions are rejected up front.
        let mut overlapping = base.clone();
        let first_nvm = overlapping
            .memory_map
            .iter()
            .find_map(MemoryRegion::as_nvm_region)
            .unwrap()
            .clone();
        let mut second_nvm = first_nvm.clone();
        second_nvm.name = Some("OVERLAP".to_owned());
        second_nvm.range = first_nvm.range.start + 0x1000..first_nvm.range.end;
        overlapping.memory_map.push(MemoryRegion::Nvm(second_nvm));
        let overlap_data = vec![vec![(first_nvm.range.start + 0x1000, vec![1, 2, 3, 4])]];
        let overlap_error = select_algorithms(&overlapping, &overlap_data).unwrap_err();
        assert_eq!(
            overlap_error.downcast_ref::<FlashError>().unwrap().0,
            "PROBE_RS_FLASH_RANGE"
        );

        // A wider algorithm covering both banks must supersede a narrower bank-1 default
        // so FlashLoader::commit does not hit MultiplePreferredAlgos.
        let mut dual = base.clone();
        let original = dual
            .memory_map
            .iter()
            .find_map(MemoryRegion::as_nvm_region)
            .unwrap()
            .clone();
        let mid = original.range.start + (original.range.end - original.range.start) / 2;
        dual.memory_map
            .retain(|region| region.as_nvm_region().is_none());
        dual.memory_map.push(MemoryRegion::Nvm(NvmRegion {
            name: Some("BANK_1".to_owned()),
            range: original.range.start..mid,
            ..original.clone()
        }));
        dual.memory_map.push(MemoryRegion::Nvm(NvmRegion {
            name: Some("BANK_2".to_owned()),
            range: mid..original.range.end,
            ..original.clone()
        }));
        let mut full_algo = dual.flash_algorithms[0].clone();
        full_algo.name = "full_flash".to_owned();
        full_algo.default = false;
        let mut bank1_algo = dual.flash_algorithms[0].clone();
        bank1_algo.name = "bank1_only".to_owned();
        bank1_algo.default = true;
        bank1_algo.flash_properties.address_range = original.range.start..mid;
        dual.flash_algorithms = vec![bank1_algo, full_algo];

        let cross_bank = vec![vec![
            (original.range.start, vec![1, 2, 3, 4]),
            (mid, vec![5, 6, 7, 8]),
        ]];
        let selected = select_algorithms(&dual, &cross_bank)?;
        assert_eq!(selected.len(), 1);
        assert_eq!(selected[0].name, "full_flash");
        let preferred: Vec<String> = selected.into_iter().map(|algo| algo.name.clone()).collect();

        let mut loader = dual.flash_loader();
        loader.add_data(original.range.start, &[1, 2, 3, 4])?;
        loader.add_data(mid, &[5, 6, 7, 8])?;
        let mut session = FakeProbe::with_mocked_core()
            .into_probe()
            .attach_with_registry(dual, Permissions::default(), &registry)?;
        let mut options = DownloadOptions::new();
        options.dry_run = true;
        options.keep_unwritten_bytes = true;
        options.preferred_algos.extend(preferred);
        loader.commit(&mut session, options)?;
        Ok(())
    }

    #[test]
    fn patched_builtin_targets_plan_and_dry_run_commit_cleanly() -> Result<()> {
        let registry = Registry::from_builtin_families();
        let dry_run =
            |name: &str, segments: &[(u64, &[u8])], expected_algo: &str| -> Result<Target> {
                let (target, _) = resolve_generic_target(name, &registry)?;
                let data = vec![
                    segments
                        .iter()
                        .map(|(addr, bytes)| (*addr, bytes.to_vec()))
                        .collect(),
                ];
                let selected = select_algorithms(&target, &data)?;
                assert_eq!(
                    selected
                        .iter()
                        .map(|algo| algo.name.as_str())
                        .collect::<Vec<_>>(),
                    vec![expected_algo],
                    "{name}"
                );
                let mut loader = target.flash_loader();
                for (addr, bytes) in segments {
                    loader.add_data(*addr, bytes)?;
                }
                let mut session = FakeProbe::with_mocked_core()
                    .into_probe()
                    .attach_with_registry(target.clone(), Permissions::default(), &registry)?;
                let mut options = DownloadOptions::new();
                options.dry_run = true;
                options.keep_unwritten_bytes = true;
                options
                    .preferred_algos
                    .extend(selected.into_iter().map(|algo| algo.name.clone()));
                loader.commit(&mut session, options)?;
                Ok(target)
            };

        for name in [
            "GD32F403RG",
            "GD32F403RI",
            "GD32F403RK",
            "GD32F403VG",
            "GD32F403VI",
            "GD32F403VK",
            "GD32F403ZG",
            "GD32F403ZI",
            "GD32F403ZK",
        ] {
            let target = dry_run(name, &[(GD32_BANK1 - 2, &[1, 2, 3, 4])], "gd32f403_dual")?;
            let raw = target
                .flash_algorithms
                .iter()
                .find(|algo| algo.name == "gd32f403_dual")
                .unwrap();
            let assembled =
                FlashAlgorithm::assemble_from_raw_with_core(raw, &target.cores[0].name, &target)?;
            assert_eq!(assembled.sector_info(GD32_BANK1 - 1).unwrap().size, 2048);
            assert_eq!(assembled.sector_info(GD32_BANK1).unwrap().size, 4096);
        }

        for (name, bank2_start) in [
            ("STM32U375CE", 0x0804_0000),
            ("STM32U375KE", 0x0804_0000),
            ("STM32U375RE", 0x0804_0000),
            ("STM32U375VE", 0x0804_0000),
            ("STM32U375CG", 0x0808_0000),
            ("STM32U375KG", 0x0808_0000),
            ("STM32U375RG", 0x0808_0000),
            ("STM32U375VG", 0x0808_0000),
            ("STM32U385CG", 0x0808_0000),
            ("STM32U385KG", 0x0808_0000),
            ("STM32U385RG", 0x0808_0000),
            ("STM32U385VG", 0x0808_0000),
        ] {
            dry_run(
                name,
                &[(FLASH_START, &[1, 2, 3, 4]), (bank2_start, &[5, 6, 7, 8])],
                "stm32u3xx_1m_0800",
            )?;
        }

        for name in ["STM32U5F7VI", "STM32U5F9VI", "STM32U5F9ZI"] {
            dry_run(
                name,
                &[(FLASH_START, &[1, 2, 3, 4]), (0x0810_0000, &[5, 6, 7, 8])],
                "stm32u5fx_2m_0800",
            )?;
        }

        dry_run(
            "AT32F437ZDT7",
            &[(FLASH_START, &[1, 2, 3, 4]), (0x0806_fffc, &[5, 6, 7, 8])],
            "at32f435_448",
        )?;

        for name in ["STM32WLE4C8", "STM32WLE4J8", "STM32WLE5C8", "STM32WLE5J8"] {
            dry_run(name, &[(FLASH_START, &[1, 2, 3, 4])], "stm32wlxx_cm4")?;
        }
        Ok(())
    }
}
