use gdbstub::arch::{RegId, Registers};
use probe_rs::{Core, CoreType, RegisterId};
use std::{fmt::Write, num::NonZeroUsize};

const FPSCR: u16 = 33;
const FIRST_S: u16 = 64;
const SPECIAL: u16 = 20;
const LAST_GDB_REGISTER: usize = 48;
const REQUIRED_WORDS: usize = 17;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Register {
    Word(u16),
    Special(u8),
    Double(u16),
}

impl Register {
    pub(crate) fn len(self) -> usize {
        if matches!(self, Self::Double(_)) {
            8
        } else {
            4
        }
    }

    pub(crate) fn read(self, core: &mut Core<'_>, buf: &mut [u8]) -> Result<(), probe_rs::Error> {
        let low: u32 = match self {
            Self::Word(id) => core.read_core_reg(RegisterId(id))?,
            Self::Special(shift) => {
                let packed: u32 = core.read_core_reg(RegisterId(SPECIAL))?;
                (packed >> shift) & 0xff
            }
            Self::Double(id) => {
                let high: u32 = core.read_core_reg(RegisterId(id + 1))?;
                buf[4..8].copy_from_slice(&high.to_le_bytes());
                core.read_core_reg(RegisterId(id))?
            }
        };
        buf[..4].copy_from_slice(&low.to_le_bytes());
        Ok(())
    }

    pub(crate) fn write(self, core: &mut Core<'_>, buf: &[u8]) -> Result<(), probe_rs::Error> {
        let low = u32::from_le_bytes(buf[..4].try_into().unwrap());
        match self {
            Self::Word(id) => core.write_core_reg(RegisterId(id), low),
            Self::Special(shift) => {
                let packed: u32 = core.read_core_reg(RegisterId(SPECIAL))?;
                let next = (packed & !(0xff << shift)) | ((low & 0xff) << shift);
                core.write_core_reg(RegisterId(SPECIAL), next)
            }
            Self::Double(id) => {
                let high = u32::from_le_bytes(buf[4..8].try_into().unwrap());
                core.write_core_reg(RegisterId(id), low)?;
                core.write_core_reg(RegisterId(id + 1), high)
            }
        }
    }
}

impl RegId for Register {
    fn from_raw_id(id: usize) -> Option<(Self, Option<NonZeroUsize>)> {
        let register = match id {
            0..=15 => Self::Word(id as u16),
            25..=27 => Self::Word(id as u16 - 9), // xPSR, MSP, PSP
            28 => Self::Special(0),               // PRIMASK
            29 => Self::Special(24),              // CONTROL
            30 => Self::Special(8),               // BASEPRI
            31 => Self::Special(16),              // FAULTMASK
            32..=47 => Self::Double(FIRST_S + 2 * (id as u16 - 32)),
            48 => Self::Word(FPSCR),
            _ => return None,
        };
        Some((register, NonZeroUsize::new(register.len())))
    }
}

pub(crate) struct Layout {
    system_extensions: bool,
    fpu: bool,
}

impl Layout {
    pub(crate) fn new(core_type: CoreType, fpu: bool) -> Self {
        Self {
            system_extensions: !matches!(core_type, CoreType::Armv6m),
            fpu,
        }
    }

    pub(crate) fn allows(&self, reg: Register) -> bool {
        match reg {
            Register::Double(_) | Register::Word(FPSCR) => self.fpu,
            Register::Special(8 | 16) => self.system_extensions,
            _ => true,
        }
    }

    fn registers(&self) -> impl Iterator<Item = Register> + '_ {
        (0..=LAST_GDB_REGISTER).filter_map(|id| {
            let (reg, _) = Register::from_raw_id(id)?;
            self.allows(reg).then_some(reg)
        })
    }

    pub(crate) fn xml(&self) -> String {
        let core = include_str!("gdb-cortex-m.xml");
        let mut xml = core[..core.rfind("</target>").unwrap()].to_owned();
        xml.push_str(concat!(
            "  <feature name=\"org.gnu.gdb.arm.m-system\">\n",
            "    <reg name=\"msp\" bitsize=\"32\" type=\"data_ptr\" regnum=\"26\"/>\n",
            "    <reg name=\"psp\" bitsize=\"32\" type=\"data_ptr\"/>\n",
            "    <reg name=\"primask\" bitsize=\"32\"/>\n",
            "    <reg name=\"control\" bitsize=\"32\"/>\n"
        ));
        if self.system_extensions {
            xml.push_str(concat!(
                "    <reg name=\"basepri\" bitsize=\"32\"/>\n",
                "    <reg name=\"faultmask\" bitsize=\"32\"/>\n"
            ));
        }
        xml.push_str("  </feature>\n");
        if self.fpu {
            xml.push_str("  <feature name=\"org.gnu.gdb.arm.vfp\">\n");
            for index in 0..16 {
                writeln!(xml, "    <reg name=\"d{index}\" bitsize=\"64\" type=\"ieee_double\" regnum=\"{}\"/>", index + 32).unwrap();
            }
            xml.push_str("    <reg name=\"fpscr\" bitsize=\"32\" type=\"int\"/>\n  </feature>\n");
        }
        xml.push_str("</target>\n");
        xml
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct RegisterFile(Vec<Option<u8>>);

impl RegisterFile {
    pub(crate) fn read(
        &mut self,
        core: &mut Core<'_>,
        layout: &Layout,
    ) -> Result<(), probe_rs::Error> {
        self.0.clear();
        for (index, reg) in layout.registers().enumerate() {
            let mut bytes = [0; 8];
            let bytes = &mut bytes[..reg.len()];
            match reg.read(core, bytes) {
                Ok(()) => self.0.extend(bytes.iter().copied().map(Some)),
                Err(error) if index < REQUIRED_WORDS => return Err(error),
                Err(_) => self.0.extend(bytes.iter().map(|_| None)),
            }
        }
        Ok(())
    }

    pub(crate) fn write(&self, core: &mut Core<'_>, layout: &Layout) -> anyhow::Result<()> {
        let mut bytes = self
            .0
            .iter()
            .copied()
            .collect::<Option<Vec<_>>>()
            .unwrap_or_default();
        anyhow::ensure!(
            bytes.len() == layout.registers().map(Register::len).sum::<usize>(),
            "Invalid GDB register packet"
        );
        let mut remaining = bytes.as_mut_slice();
        for reg in layout.registers() {
            let (value, rest) = remaining.split_at_mut(reg.len());
            reg.write(core, value)?;
            remaining = rest;
        }
        Ok(())
    }
}

impl Registers for RegisterFile {
    type ProgramCounter = u32;

    fn pc(&self) -> u32 {
        let mut pc = [0; 4];
        if let Some(bytes) = self.0.get(60..64) {
            for (dst, src) in pc.iter_mut().zip(bytes) {
                *dst = src.unwrap_or_default();
            }
        }
        u32::from_le_bytes(pc)
    }

    fn gdb_serialize(&self, mut write: impl FnMut(Option<u8>)) {
        self.0.iter().copied().for_each(&mut write);
    }

    fn gdb_deserialize(&mut self, bytes: &[u8]) -> Result<(), ()> {
        self.0 = bytes.iter().copied().map(Some).collect();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cortex_m_register_layout_matches_the_xml_with_and_without_fpu() {
        let fpu = Layout::new(CoreType::Armv7em, true);
        let xml = fpu.xml();
        assert!(xml.contains("name=\"d15\" bitsize=\"64\" type=\"ieee_double\" regnum=\"47\""));
        assert!(xml.contains("name=\"fpscr\""));
        assert!(xml.contains("name=\"msp\" bitsize=\"32\" type=\"data_ptr\" regnum=\"26\""));
        assert_eq!(
            fpu.registers().map(Register::len).sum::<usize>(),
            (17 + 6 + 32 + 1) * 4
        );
        assert_eq!(Register::from_raw_id(47).unwrap().0, Register::Double(94));
        assert_eq!(Register::from_raw_id(29).unwrap().0, Register::Special(24));
        let m0 = Layout::new(CoreType::Armv6m, false);
        let xml = m0.xml();
        assert!(!xml.contains("org.gnu.gdb.arm.vfp"));
        assert!(!xml.contains("basepri"));
        assert_eq!(
            m0.registers().map(Register::len).sum::<usize>(),
            (17 + 4) * 4
        );
    }
}
