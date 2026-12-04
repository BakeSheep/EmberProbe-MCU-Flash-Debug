use crate::gdb_registers::{Layout, Register, RegisterFile};
use crate::memory::{self, Range};
use anyhow::{Context, Result};
use gdbstub::{
    arch::Arch,
    common::Signal,
    conn::Connection,
    stub::{
        DisconnectReason, GdbStub, GdbStubError, SingleThreadStopReason,
        state_machine::GdbStubStateMachine,
    },
    target::{
        Target, TargetError, TargetResult,
        ext::{
            base::{
                BaseOps,
                single_register_access::{SingleRegisterAccess, SingleRegisterAccessOps},
                singlethread::*,
            },
            breakpoints::*,
            monitor_cmd::{ConsoleOutput, MonitorCmd, MonitorCmdOps},
            target_description_xml_override::{
                TargetDescriptionXmlOverride, TargetDescriptionXmlOverrideOps,
            },
        },
    },
};
use probe_rs::{Core, CoreStatus, HaltReason, MemoryInterface, VectorCatchCondition};
use std::{
    collections::BTreeSet,
    io::{self, BufRead, BufReader, ErrorKind},
    net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    time::Duration,
};

const HALT_TIMEOUT: Duration = Duration::from_secs(1);
const PACKET_BYTES: usize = 8192;
const INPUT_BYTES_PER_TURN: usize = 4096;

pub(crate) fn reset_and_halt_for_launch(core: &mut Core<'_>) -> Result<()> {
    if let Err(error) = core.reset_and_halt(HALT_TIMEOUT) {
        // Flash programming can leave the PC in the RAM algorithm. Restart from
        // the reset vector when recovering from a partially completed reset.
        core.disable_vector_catch(VectorCatchCondition::CoreReset)
            .and_then(|_| core.reset())
            .and_then(|_| {
                if core.core_halted()? {
                    core.run()?;
                }
                Ok(())
            })
            .with_context(|| format!("Unable to restore the target after reset failed: {error}"))?;
        return Err(error.into());
    }
    Ok(())
}

pub(crate) enum CortexM {}

impl Arch for CortexM {
    type Usize = u32;
    type Registers = RegisterFile;
    type BreakpointKind = usize;
    type RegId = Register;
}

pub(crate) struct DebugCore<'a> {
    pub(crate) core: Core<'a>,
    pub(crate) write_epoch: u32,
    ram: Vec<(u64, u64)>,
    breakpoints: BTreeSet<u64>,
    stepped: bool,
    resume_on_stop: bool,
    registers: Layout,
    xml: String,
}

impl<'a> DebugCore<'a> {
    pub(crate) fn new(core: Core<'a>, ram: Vec<(u64, u64)>, launched: bool) -> Result<Self> {
        // Register the launch halt before any fallible debug setup.
        let registers = Layout::new(core.core_type(), false);
        let mut target = Self {
            core,
            write_epoch: 0,
            ram,
            breakpoints: BTreeSet::new(),
            stepped: false,
            resume_on_stop: launched,
            registers,
            xml: String::new(),
        };
        target.registers = Layout::new(target.core.core_type(), target.core.fpu_support()?);
        target.xml = target.registers.xml();
        Ok(target)
    }
    pub(crate) fn reset_for_launch(&mut self) -> Result<()> {
        reset_and_halt_for_launch(&mut self.core)?;
        self.resume_on_stop = true;
        Ok(())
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
            CoreStatus::LockedUp => {
                if let Err(error) = self.core.halt(HALT_TIMEOUT) {
                    eprintln!("Unable to halt the locked-up core: {error}");
                }
                Some(SingleThreadStopReason::Signal(Signal::SIGSEGV))
            }
            _ => None,
        })
    }

    fn release(&mut self) -> Result<()> {
        while let Some(address) = self.breakpoints.first().copied() {
            self.core.clear_hw_breakpoint(address)?;
            self.breakpoints.remove(&address);
        }
        if self.resume_on_stop && self.core.core_halted()? {
            self.core
                .run()
                .context("Unable to resume the core at the end of debugging")?;
        }
        self.resume_on_stop = false;
        Ok(())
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
        if let Err(error) = self.release() {
            eprintln!("Debug cleanup failed: {error:#}");
        }
    }
}

fn nonfatal<E, T>(_: T) -> TargetError<E> {
    TargetError::NonFatal
}

impl Target for DebugCore<'_> {
    type Arch = CortexM;
    type Error = probe_rs::Error;

    fn base_ops(&mut self) -> BaseOps<'_, Self::Arch, Self::Error> {
        BaseOps::SingleThread(self)
    }

    fn support_target_description_xml_override(
        &mut self,
    ) -> Option<TargetDescriptionXmlOverrideOps<'_, Self>> {
        Some(self)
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
        regs.read(&mut self.core, &self.registers).map_err(nonfatal)
    }

    fn write_registers(&mut self, regs: &RegisterFile) -> TargetResult<(), Self> {
        regs.write(&mut self.core, &self.registers)
            .map_err(nonfatal)
    }

    fn support_single_register_access(&mut self) -> Option<SingleRegisterAccessOps<'_, (), Self>> {
        Some(self)
    }

    fn read_addrs(&mut self, address: u32, data: &mut [u8]) -> TargetResult<usize, Self> {
        let address = u64::from(address);
        if peripheral_range(address, data.len()) && data.len() <= memory::MAX_BYTES {
            memory::read(
                &mut self.core,
                &Range {
                    address,
                    count: data.len(),
                },
                data,
            )
            .map_err(nonfatal)?;
        } else {
            self.core.read(address, data).map_err(nonfatal)?;
        }
        Ok(data.len())
    }

    fn write_addrs(&mut self, address: u32, data: &[u8]) -> TargetResult<(), Self> {
        let address = u64::from(address);
        let end = address + data.len() as u64;
        // Flash programming is handled by the checked launch transaction, never via GDB's load command.
        if !(peripheral_range(address, data.len())
            || self
                .ram
                .iter()
                .any(|(start, limit)| address >= *start && end <= *limit))
        {
            return Err(TargetError::NonFatal);
        }
        memory::write_bytes(&mut self.core, address, data).map_err(nonfatal)?;
        self.core.flush().map_err(nonfatal)
    }

    fn support_resume(&mut self) -> Option<SingleThreadResumeOps<'_, Self>> {
        Some(self)
    }
}

impl TargetDescriptionXmlOverride for DebugCore<'_> {
    fn target_description_xml(
        &self,
        annex: &[u8],
        offset: u64,
        length: usize,
        buffer: &mut [u8],
    ) -> TargetResult<usize, Self> {
        if annex != b"target.xml" || offset >= self.xml.len() as u64 {
            return Ok(0);
        }
        let bytes = &self.xml.as_bytes()[offset as usize..];
        let count = bytes.len().min(buffer.len()).min(length);
        buffer[..count].copy_from_slice(&bytes[..count]);
        Ok(count)
    }
}

impl SingleRegisterAccess<()> for DebugCore<'_> {
    fn read_register(&mut self, _: (), reg: Register, buf: &mut [u8]) -> TargetResult<usize, Self> {
        if !self.registers.allows(reg) {
            return Ok(0);
        }
        let bytes = buf.get_mut(..reg.len()).ok_or(TargetError::NonFatal)?;
        if reg.read(&mut self.core, bytes).is_err() {
            return Ok(0);
        }
        Ok(bytes.len())
    }

    fn write_register(&mut self, _: (), reg: Register, bytes: &[u8]) -> TargetResult<(), Self> {
        if !self.registers.allows(reg) || bytes.len() != reg.len() {
            return Err(TargetError::NonFatal);
        }
        reg.write(&mut self.core, bytes).map_err(nonfatal)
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

fn peripheral_range(address: u64, count: usize) -> bool {
    address >= 0x4000_0000 && address + count as u64 <= 0x6000_0000
}

pub(crate) struct Server<'a> {
    listener: Option<TcpListener>,
    state: Option<GdbStubStateMachine<'static, DebugCore<'a>, GdbConnection>>,
    poll_at: f64,
    closed: bool,
    cleanup_error: Option<anyhow::Error>,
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
                cleanup_error: None,
            },
            address,
        ))
    }
}

struct GdbConnection(BufReader<TcpStream>);

impl GdbConnection {
    fn wait_readable(&mut self, timeout: Duration) -> io::Result<()> {
        if !self.0.buffer().is_empty() {
            return Ok(());
        }
        self.0.get_ref().set_read_timeout(Some(timeout))?;
        let result = self.0.fill_buf().map(|_| ());
        let _ = self.0.get_ref().set_read_timeout(None);
        match result {
            Ok(()) => Ok(()),
            Err(error)
                if matches!(
                    error.kind(),
                    ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                ) =>
            {
                Ok(())
            }
            Err(error) => Err(error),
        }
    }

    fn next_byte(&mut self) -> io::Result<Option<u8>> {
        if self.0.buffer().is_empty() {
            self.0.get_ref().set_nonblocking(true)?;
            let result = self.0.fill_buf().map(|bytes| bytes.len());
            self.0.get_ref().set_nonblocking(false)?;
            match result {
                Ok(0) => return Err(ErrorKind::UnexpectedEof.into()),
                Err(error)
                    if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) =>
                {
                    return Ok(None);
                }
                Err(error) => return Err(error),
                Ok(_) => {}
            }
        }
        let byte = self.0.buffer()[0];
        self.0.consume(1);
        Ok(Some(byte))
    }
}

impl Connection for GdbConnection {
    type Error = io::Error;

    fn write(&mut self, byte: u8) -> io::Result<()> {
        Connection::write(self.0.get_mut(), byte)
    }

    fn write_all(&mut self, bytes: &[u8]) -> io::Result<()> {
        Connection::write_all(self.0.get_mut(), bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        Connection::flush(self.0.get_mut())
    }

    fn on_session_start(&mut self) -> io::Result<()> {
        self.0.get_ref().set_nodelay(true)
    }
}

fn stub_error(error: GdbStubError<probe_rs::Error, io::Error>) -> anyhow::Error {
    let message = error.to_string();
    match error.into_connection_error() {
        Some((error, _)) => error.into(),
        None => anyhow::anyhow!(message),
    }
}

fn should_resume(launched: bool, initial_status: CoreStatus) -> bool {
    launched || matches!(initial_status, CoreStatus::Running | CoreStatus::Sleeping)
}

fn peer_closed(error: &anyhow::Error) -> bool {
    error.downcast_ref::<io::Error>().is_some_and(|error| {
        matches!(
            error.kind(),
            ErrorKind::UnexpectedEof
                | ErrorKind::ConnectionReset
                | ErrorKind::ConnectionAborted
                | ErrorKind::BrokenPipe
        )
    })
}

impl<'a> Server<'a> {
    pub(crate) fn running(&self) -> bool {
        matches!(self.state, Some(GdbStubStateMachine::Running(_)))
    }

    pub(crate) fn is_idle(&self) -> bool {
        matches!(self.state, Some(GdbStubStateMachine::Idle(_)))
    }

    pub(crate) fn wait_idle(&mut self, timeout: Duration) -> Result<()> {
        if let Some(GdbStubStateMachine::Idle(idle)) = &mut self.state
            && let Err(error) = idle.borrow_conn().wait_readable(timeout)
        {
            let error = anyhow::Error::from(error);
            if !peer_closed(&error) {
                return Err(error);
            }
        }
        Ok(())
    }

    pub(crate) fn process(&mut self, target: &mut DebugCore<'a>, now: f64) -> Result<()> {
        if self.closed {
            return Ok(());
        }
        let result = self.process_connected(target, now);
        if result.as_ref().is_err_and(peer_closed) {
            self.closed = true;
            return Ok(());
        }
        result
    }

    pub(crate) fn release(&mut self, target: &mut DebugCore<'a>) -> Result<()> {
        self.closed = true;
        self.state = None;
        target.release()?;
        self.cleanup_error.take().map_or(Ok(()), Err)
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
            let status = target.core.status()?;
            target.resume_on_stop = should_resume(target.resume_on_stop, status);
            if !status.is_halted() {
                target.core.halt(HALT_TIMEOUT)?;
            }
            self.state = Some(
                GdbStub::builder(GdbConnection(BufReader::with_capacity(
                    INPUT_BYTES_PER_TURN,
                    stream,
                )))
                .packet_buffer_size(PACKET_BYTES)
                .build()?
                .run_state_machine(target)
                .map_err(stub_error)?,
            );
        }
        for _ in 0..INPUT_BYTES_PER_TURN {
            let state = self.state.take().context("GDB connection is unavailable")?;
            let next = match state {
                GdbStubStateMachine::Idle(mut idle) => match idle.borrow_conn().next_byte()? {
                    Some(byte) => idle.incoming_data(target, byte),
                    None => {
                        self.state = Some(idle.into());
                        break;
                    }
                },
                GdbStubStateMachine::Running(mut running) => {
                    match running.borrow_conn().next_byte()? {
                        Some(byte) => running.incoming_data(target, byte),
                        None => {
                            if now >= self.poll_at || target.stepped {
                                self.poll_at = now + 8.0;
                                if let Some(reason) = target.stopped()? {
                                    self.state = Some(
                                        running.report_stop(target, reason).map_err(stub_error)?,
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
                GdbStubStateMachine::Disconnected(disconnected) => {
                    self.closed = true;
                    if disconnected.get_reason() == DisconnectReason::Disconnect
                        && let Err(error) = target.release()
                    {
                        self.cleanup_error = Some(error);
                    }
                    break;
                }
            };
            self.state = Some(next.map_err(stub_error)?);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{io::Write, net::Shutdown};

    #[test]
    fn stop_restores_a_running_attach_or_launched_target() {
        assert!(should_resume(false, CoreStatus::Running));
        assert!(should_resume(false, CoreStatus::Sleeping));
        assert!(!should_resume(
            false,
            CoreStatus::Halted(HaltReason::Request)
        ));
        assert!(!should_resume(false, CoreStatus::LockedUp));
        assert!(should_resume(true, CoreStatus::Halted(HaltReason::Request)));
    }

    #[test]
    fn stopping_before_the_first_gdb_client_restores_a_launch_halt() -> Result<()> {
        use probe_rs::{Permissions, probe::fake_probe::FakeProbe};
        let mut session = FakeProbe::with_mocked_core()
            .into_probe()
            .attach("nrf51822_xxAC", Permissions::default())?;
        let mut core = session.core(0)?;
        core.halt(HALT_TIMEOUT)?;
        let mut target = DebugCore::new(core, vec![], true)?;
        let (mut server, _) = Server::bind()?;
        server.release(&mut target)?;
        assert!(!target.core.core_halted()?);
        Ok(())
    }

    #[test]
    fn gdb_input_is_buffered_and_eof_is_recognized() -> Result<()> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let mut client = TcpStream::connect(listener.local_addr()?)?;
        let (stream, _) = listener.accept()?;
        stream.set_read_timeout(Some(HALT_TIMEOUT))?;
        Write::write_all(&mut client, b"$qSupported#37")?;
        client.shutdown(Shutdown::Write)?;
        let mut ready = [0];
        assert_eq!(stream.peek(&mut ready)?, 1);
        let mut transport = GdbConnection(BufReader::with_capacity(INPUT_BYTES_PER_TURN, stream));
        assert_eq!(transport.next_byte()?, Some(b'$'));
        assert!(!transport.0.buffer().is_empty());
        let mut bytes = vec![b'$'];
        loop {
            match transport.next_byte() {
                Ok(Some(byte)) => bytes.push(byte),
                Ok(None) => anyhow::bail!("all test bytes and EOF should already be queued"),
                Err(error) => {
                    assert!(peer_closed(&error.into()));
                    break;
                }
            }
        }
        assert_eq!(bytes, b"$qSupported#37");
        assert!(peer_closed(&io::Error::from(ErrorKind::BrokenPipe).into()));
        assert!(!peer_closed(&io::Error::from(ErrorKind::TimedOut).into()));
        Ok(())
    }
}
