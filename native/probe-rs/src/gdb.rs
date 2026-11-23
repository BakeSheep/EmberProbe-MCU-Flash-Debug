use anyhow::{Context, Result};
use gdbstub::{
    arch::{Arch, Registers},
    common::Signal,
    stub::{GdbStub, SingleThreadStopReason, state_machine::GdbStubStateMachine},
    target::{
        Target, TargetError, TargetResult,
        ext::{
            base::{BaseOps, singlethread::*},
            breakpoints::*,
            monitor_cmd::{ConsoleOutput, MonitorCmd, MonitorCmdOps},
        },
    },
};
use probe_rs::{Core, CoreStatus, HaltReason, MemoryInterface, RegisterId};
use std::{
    collections::BTreeSet,
    io::{ErrorKind, Read},
    net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    time::Duration,
};

const HALT_TIMEOUT: Duration = Duration::from_secs(1);
const PACKET_BYTES: usize = 8192;

pub(crate) enum CortexM {}

#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct RegisterFile([u32; 17]);

impl Registers for RegisterFile {
    type ProgramCounter = u32;

    fn pc(&self) -> u32 {
        self.0[15]
    }

    fn gdb_serialize(&self, mut write: impl FnMut(Option<u8>)) {
        for value in self.0 {
            for byte in value.to_le_bytes() {
                write(Some(byte));
            }
        }
    }

    fn gdb_deserialize(&mut self, bytes: &[u8]) -> Result<(), ()> {
        if bytes.len() != self.0.len() * 4 {
            return Err(());
        }
        for (value, chunk) in self.0.iter_mut().zip(bytes.chunks_exact(4)) {
            *value = u32::from_le_bytes(chunk.try_into().map_err(|_| ())?);
        }
        Ok(())
    }
}

impl Arch for CortexM {
    type Usize = u32;
    type Registers = RegisterFile;
    type BreakpointKind = usize;
    type RegId = ();

    fn target_description_xml() -> Option<&'static str> {
        Some(include_str!("gdb-cortex-m.xml"))
    }
}

pub(crate) struct DebugCore<'a> {
    pub(crate) core: Core<'a>,
    pub(crate) write_epoch: u32,
    ram: Vec<(u64, u64)>,
    breakpoints: BTreeSet<u64>,
    stepped: bool,
}

impl<'a> DebugCore<'a> {
    pub(crate) fn new(core: Core<'a>, ram: Vec<(u64, u64)>) -> Self {
        Self {
            core,
            write_epoch: 0,
            ram,
            breakpoints: BTreeSet::new(),
            stepped: false,
        }
    }

    fn stopped(&mut self) -> Result<Option<SingleThreadStopReason<u32>>> {
        Ok(match self.core.status()? {
            CoreStatus::Halted(_) if std::mem::take(&mut self.stepped) => {
                Some(SingleThreadStopReason::DoneStep)
            }
            CoreStatus::Halted(HaltReason::Exception) => {
                Some(SingleThreadStopReason::Signal(Signal::SIGSEGV))
            }
            CoreStatus::Halted(_) => Some(SingleThreadStopReason::Signal(Signal::SIGTRAP)),
            CoreStatus::LockedUp => Some(SingleThreadStopReason::Signal(Signal::SIGSEGV)),
            _ => None,
        })
    }

    fn set_breakpoint(&mut self, address: u32) -> TargetResult<bool, Self> {
        let address = u64::from(address & !1);
        self.core.set_hw_breakpoint(address).map_err(nonfatal)?;
        self.breakpoints.insert(address);
        Ok(true)
    }

    fn remove_breakpoint(&mut self, address: u32) -> TargetResult<bool, Self> {
        let address = u64::from(address & !1);
        if self.breakpoints.contains(&address) {
            self.core.clear_hw_breakpoint(address).map_err(nonfatal)?;
            self.breakpoints.remove(&address);
        }
        Ok(true)
    }
}

impl Drop for DebugCore<'_> {
    fn drop(&mut self) {
        for &address in &self.breakpoints {
            let _ = self.core.clear_hw_breakpoint(address);
        }
    }
}

fn nonfatal<E>(_: impl std::error::Error) -> TargetError<E> {
    TargetError::NonFatal
}

impl Target for DebugCore<'_> {
    type Arch = CortexM;
    type Error = probe_rs::Error;

    fn base_ops(&mut self) -> BaseOps<'_, Self::Arch, Self::Error> {
        BaseOps::SingleThread(self)
    }

    fn support_breakpoints(&mut self) -> Option<BreakpointsOps<'_, Self>> {
        Some(self)
    }

    fn support_monitor_cmd(&mut self) -> Option<MonitorCmdOps<'_, Self>> {
        Some(self)
    }
}

impl SingleThreadBase for DebugCore<'_> {
    fn read_registers(&mut self, regs: &mut RegisterFile) -> TargetResult<(), Self> {
        for (index, value) in regs.0.iter_mut().enumerate() {
            *value = self
                .core
                .read_core_reg(RegisterId(index as u16))
                .map_err(nonfatal)?;
        }
        Ok(())
    }

    fn write_registers(&mut self, regs: &RegisterFile) -> TargetResult<(), Self> {
        for (index, &value) in regs.0.iter().enumerate() {
            self.core
                .write_core_reg(RegisterId(index as u16), value)
                .map_err(nonfatal)?;
        }
        Ok(())
    }

    fn read_addrs(&mut self, address: u32, data: &mut [u8]) -> TargetResult<usize, Self> {
        self.core.read(u64::from(address), data).map_err(nonfatal)?;
        Ok(data.len())
    }

    fn write_addrs(&mut self, address: u32, data: &[u8]) -> TargetResult<(), Self> {
        let address = u64::from(address);
        let end = address + data.len() as u64;
        // Flash programming is handled by the checked launch transaction, never via GDB's load command.
        if !((address >= 0x4000_0000 && end <= 0x6000_0000)
            || self
                .ram
                .iter()
                .any(|(start, limit)| address >= *start && end <= *limit))
        {
            return Err(TargetError::NonFatal);
        }
        self.core.write_8(address, data).map_err(nonfatal)?;
        self.core.flush().map_err(nonfatal)
    }

    fn support_resume(&mut self) -> Option<SingleThreadResumeOps<'_, Self>> {
        Some(self)
    }
}

impl SingleThreadResume for DebugCore<'_> {
    fn resume(&mut self, _signal: Option<Signal>) -> Result<(), Self::Error> {
        self.write_epoch = self.write_epoch.wrapping_add(1);
        self.stepped = false;
        self.core.run()
    }

    fn support_single_step(&mut self) -> Option<SingleThreadSingleStepOps<'_, Self>> {
        Some(self)
    }
}

impl SingleThreadSingleStep for DebugCore<'_> {
    fn step(&mut self, _signal: Option<Signal>) -> Result<(), Self::Error> {
        self.write_epoch = self.write_epoch.wrapping_add(1);
        self.core.step()?;
        self.stepped = true;
        Ok(())
    }
}

impl Breakpoints for DebugCore<'_> {
    fn support_hw_breakpoint(&mut self) -> Option<HwBreakpointOps<'_, Self>> {
        Some(self)
    }

    // Map GDB's ordinary source breakpoints to a hardware comparator even without a Flash memory map.
    fn support_sw_breakpoint(&mut self) -> Option<SwBreakpointOps<'_, Self>> {
        Some(self)
    }
}

impl HwBreakpoint for DebugCore<'_> {
    fn add_hw_breakpoint(&mut self, address: u32, _kind: usize) -> TargetResult<bool, Self> {
        self.set_breakpoint(address)
    }

    fn remove_hw_breakpoint(&mut self, address: u32, _kind: usize) -> TargetResult<bool, Self> {
        self.remove_breakpoint(address)
    }
}

impl SwBreakpoint for DebugCore<'_> {
    fn add_sw_breakpoint(&mut self, address: u32, _kind: usize) -> TargetResult<bool, Self> {
        self.set_breakpoint(address)
    }

    fn remove_sw_breakpoint(&mut self, address: u32, _kind: usize) -> TargetResult<bool, Self> {
        self.remove_breakpoint(address)
    }
}

impl MonitorCmd for DebugCore<'_> {
    fn handle_monitor_cmd(
        &mut self,
        command: &[u8],
        mut output: ConsoleOutput<'_>,
    ) -> Result<(), Self::Error> {
        if command == b"reset halt" {
            self.write_epoch = self.write_epoch.wrapping_add(1);
            self.core.reset_and_halt(HALT_TIMEOUT)?;
            for &address in &self.breakpoints {
                self.core.set_hw_breakpoint(address)?;
            }
        } else {
            gdbstub::target::ext::monitor_cmd::outputln!(
                output,
                "Supported monitor command: reset halt"
            );
        }
        Ok(())
    }
}

pub(crate) struct Server<'a> {
    listener: Option<TcpListener>,
    state: Option<GdbStubStateMachine<'static, DebugCore<'a>, TcpStream>>,
    poll_at: f64,
    closed: bool,
}

impl Server<'_> {
    pub(crate) fn bind() -> Result<(Self, SocketAddr)> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let address = listener.local_addr()?;
        Ok((
            Self {
                listener: Some(listener),
                state: None,
                poll_at: 0.0,
                closed: false,
            },
            address,
        ))
    }
}

// Read at most one peer byte per step while the engine bounds how many steps get each turn.
fn next_byte(stream: &mut TcpStream) -> std::io::Result<Option<u8>> {
    stream.set_nonblocking(true)?;
    let mut bytes = [0];
    let result = stream.read(&mut bytes);
    stream.set_nonblocking(false)?;
    match result {
        Ok(1) => Ok(Some(bytes[0])),
        Ok(_) => Err(std::io::ErrorKind::UnexpectedEof.into()),
        Err(error) if error.kind() == ErrorKind::WouldBlock => Ok(None),
        Err(error) => Err(error),
    }
}

impl<'a> Server<'a> {
    pub(crate) fn running(&self) -> bool {
        matches!(self.state, Some(GdbStubStateMachine::Running(_)))
    }

    pub(crate) fn process(&mut self, target: &mut DebugCore<'a>, now: f64) -> Result<()> {
        if self.closed {
            return Ok(());
        }
        let result = self.process_connected(target, now);
        if result
            .as_ref()
            .err()
            .and_then(|error| error.downcast_ref::<std::io::Error>())
            .is_some_and(|error| {
                matches!(
                    error.kind(),
                    ErrorKind::UnexpectedEof
                        | ErrorKind::ConnectionReset
                        | ErrorKind::ConnectionAborted
                )
            })
        {
            self.closed = true;
            return Ok(());
        }
        result
    }

    fn process_connected(&mut self, target: &mut DebugCore<'a>, now: f64) -> Result<()> {
        if let Some(listener) = &self.listener {
            let (stream, _) = match listener.accept() {
                Ok(connection) => connection,
                Err(error) if error.kind() == ErrorKind::WouldBlock => return Ok(()),
                Err(error) => return Err(error.into()),
            };
            self.listener = None;
            stream.set_write_timeout(Some(HALT_TIMEOUT))?;
            if !target.core.core_halted()? {
                target.core.halt(HALT_TIMEOUT)?;
            }
            self.state = Some(
                GdbStub::builder(stream)
                    .packet_buffer_size(PACKET_BYTES)
                    .build()?
                    .run_state_machine(target)
                    .map_err(|error| anyhow::anyhow!("{error}"))?,
            );
        }
        for _ in 0..256 {
            let state = self.state.take().context("GDB connection is unavailable")?;
            let next = match state {
                GdbStubStateMachine::Idle(mut idle) => match next_byte(idle.borrow_conn())? {
                    Some(byte) => idle.incoming_data(target, byte),
                    None => {
                        self.state = Some(idle.into());
                        break;
                    }
                },
                GdbStubStateMachine::Running(mut running) => {
                    match next_byte(running.borrow_conn())? {
                        Some(byte) => running.incoming_data(target, byte),
                        None => {
                            if now >= self.poll_at || target.stepped {
                                self.poll_at = now + 8.0;
                                if let Some(reason) = target.stopped()? {
                                    self.state = Some(
                                        running
                                            .report_stop(target, reason)
                                            .map_err(|error| anyhow::anyhow!("{error}"))?,
                                    );
                                    continue;
                                }
                            }
                            self.state = Some(running.into());
                            break;
                        }
                    }
                }
                GdbStubStateMachine::CtrlCInterrupt(interrupt) => {
                    if !target.core.core_halted()? {
                        target.core.halt(HALT_TIMEOUT)?;
                    }
                    interrupt.interrupt_handled(
                        target,
                        Some(SingleThreadStopReason::Signal(Signal::SIGINT)),
                    )
                }
                GdbStubStateMachine::Disconnected(_) => {
                    self.closed = true;
                    break;
                }
            };
            self.state = Some(next.map_err(|error| anyhow::anyhow!("{error}"))?);
        }
        Ok(())
    }
}
