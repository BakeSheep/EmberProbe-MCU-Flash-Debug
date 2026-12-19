"use strict";

const path = require("path");
const { createRequire } = require("module");
const { SYSTEM_CLOCK } = require("../samplingClock");

const loadPackagedDependency = createRequire(path.join(__dirname, "sampling-timer", "entry.cjs"));
const loadDevelopmentDependency = createRequire(__filename);

const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const OPEN_EXISTING = 3;
const FILE_FLAG_OVERLAPPED = 0x40000000;
const PURGE_TXABORT = 0x0001;
const PURGE_RXABORT = 0x0002;
const PURGE_TXCLEAR = 0x0004;
const PURGE_RXCLEAR = 0x0008;
const MAXDWORD = 0xffffffff;
const EV_RXCHAR = 1;
const WAIT_TIMEOUT = 258;
const RX_IDLE_MS = 20;
const MAX_SYNC_RX_SPINS = 4;
const ERROR_IO_INCOMPLETE = 996;
const ERROR_IO_PENDING = 997;
const ERROR_OPERATION_ABORTED = 995;
const NTSTATUS_CANCELLED = 0xc0000120;
const COMSTAT_BYTES = 12;
const COMSTAT_IN_QUE_OFFSET = 4;

const PTR_SIZE = process.arch === "ia32" || process.arch === "arm" ? 4 : 8;
const INVALID_HANDLE = PTR_SIZE === 8 ? 0xffffffffffffffffn : 0xffffffffn;
const OVERLAPPED_BYTES = PTR_SIZE * 2 + 8 + PTR_SIZE;
const OVERLAPPED_EVENT_OFFSET = PTR_SIZE * 2 + 8;

// Linux x86_64/arm64 termios2 constants for arbitrary baud rates (e.g. 2000000).
const LINUX_O_RDWR = 2;
const LINUX_O_NOCTTY = 0x100;
const LINUX_O_NONBLOCK = 0x800;
const LINUX_O_CLOEXEC = 0x80000;
const LINUX_TCGETS2 = 0x802c542a;
const LINUX_TCSETS2 = 0x402c542b;
const LINUX_TCFLSH = 0x540b;
const LINUX_TIOCEXCL = 0x540c;
const LINUX_TIOCNXCL = 0x540d;
const LINUX_TIOCMBIC = 0x5417;
const LINUX_TIOCM_DTR = 0x0002;
const LINUX_TIOCM_RTS = 0x0004;
const LINUX_TCIFLUSH = 0;
const LINUX_BOTHER = 0x1000;
const LINUX_CBAUD = 0x100f;
const LINUX_CSIZE = 0x0030;
const LINUX_CS8 = 0x0030;
const LINUX_CSTOPB = 0x0040;
const LINUX_CREAD = 0x0080;
const LINUX_PARENB = 0x0100;
const LINUX_HUPCL = 0x0400;
const LINUX_CLOCAL = 0x0800;
const LINUX_CRTSCTS = 0x80000000;
const LINUX_POLLIN = 0x0001;
const LINUX_POLLERR = 0x0008;
const LINUX_POLLHUP = 0x0010;
const LINUX_POLLNVAL = 0x0020;
const LINUX_EAGAIN = 11;
const LINUX_EINTR = 4;

const WIN32_COM_PORT_RE = /^(?:\\\\\.\\)?COM[1-9]\d{0,2}$/i;
const LINUX_TTY_PORT_RE = /^\/dev\/tty(?:USB|ACM|S|AMA|XR)\d{1,3}$/;
const LINUX_SERIAL_BY_ID_RE = /^\/dev\/serial\/by-(?:id|path)\/[A-Za-z0-9._:@+-]+$/;

let cachedWin32Api = null;
let cachedLinuxApi = null;

function loadKoffi() {
    try {
        return loadPackagedDependency("koffi");
    } catch {
        return loadDevelopmentDependency("koffi");
    }
}

function callAsync(fn, ...args) {
    return new Promise((resolve, reject) => {
        fn.async(...args, (err, res) => {
            if (err) reject(err);
            else resolve(res);
        });
    });
}

function ioError(message, details = {}, errorCode = "SERIAL_IO") {
    return Object.assign(new Error(message), { code: errorCode, ...details });
}

function isValidWin32SerialPort(value) {
    return WIN32_COM_PORT_RE.test(value);
}

function isValidLinuxSerialPort(value) {
    if (LINUX_TTY_PORT_RE.test(value)) return true;
    if (!LINUX_SERIAL_BY_ID_RE.test(value)) return false;
    const base = path.posix.basename(value);
    return base !== "." && base !== ".." && !base.includes("..");
}

function normalizeSerialPortName(raw, options = {}) {
    const trimmed = String(raw || "")
        .replace(/^serial:/i, "")
        .trim();
    if (!trimmed || trimmed.length > 260 || /[\x00-\x1f\x7f]/.test(trimmed)) return "";
    if (trimmed.toLowerCase() === "auto") return options.allowAuto === false ? "" : "auto";
    if (isValidWin32SerialPort(trimmed) || isValidLinuxSerialPort(trimmed)) return trimmed;
    return "";
}

function validateSerialPort(value, label = "Serial") {
    if (value === undefined || value === null || value === "") return "";
    if (typeof value !== "string") {
        throw Object.assign(new Error(`${label} port must be a string`), { code: "INVALID_CONFIG_VALUE" });
    }
    const trimmed = value.trim();
    if (!trimmed) return "";
    const clean = normalizeSerialPortName(trimmed);
    if (!clean) {
        throw Object.assign(
            new Error(
                `Invalid ${label.toLowerCase()} port: ${trimmed}. Use "auto", a Windows COM port (e.g. COM17), or a Linux serial device (e.g. /dev/ttyUSB0).`
            ),
            { code: "INVALID_CONFIG_VALUE" }
        );
    }
    return clean;
}

function win32DevicePath(port, errorCode = "SERIAL_IO") {
    const clean = normalizeSerialPortName(port, { allowAuto: false });
    if (!clean || !isValidWin32SerialPort(clean)) {
        throw ioError(`Invalid Windows serial port name: ${String(port || "")}`, {}, errorCode);
    }
    return clean.startsWith("\\\\.\\") ? clean : `\\\\.\\${clean}`;
}

function linuxDevicePath(port, errorCode = "SERIAL_IO") {
    const clean = normalizeSerialPortName(port, { allowAuto: false });
    if (!clean || !isValidLinuxSerialPort(clean)) {
        throw ioError(`Invalid Linux serial port name: ${String(port || "")}`, {}, errorCode);
    }
    return clean;
}

function getWin32SerialApi(loadDep = loadKoffi) {
    if (cachedWin32Api) return cachedWin32Api;
    const koffi = loadDep();
    const k32 = koffi.load("kernel32.dll");
    let winmm = null;
    try {
        const lib = koffi.load("winmm.dll");
        winmm = {
            timeBeginPeriod: lib.func("uint32 __stdcall timeBeginPeriod(uint32)"),
            timeEndPeriod: lib.func("uint32 __stdcall timeEndPeriod(uint32)")
        };
    } catch {
        winmm = null;
    }
    cachedWin32Api = {
        CreateFileW: k32.func(
            "uintptr_t __stdcall CreateFileW(str16, uint32, uint32, void *, uint32, uint32, uintptr_t)"
        ),
        CloseHandle: k32.func("int __stdcall CloseHandle(uintptr_t)"),
        CreateEventW: k32.func("uintptr_t __stdcall CreateEventW(void *, int, int, void *)"),
        ResetEvent: k32.func("int __stdcall ResetEvent(uintptr_t)"),
        GetOverlappedResult: k32.func("int __stdcall GetOverlappedResult(uintptr_t, void *, void *, int)"),
        CancelIoEx: k32.func("int __stdcall CancelIoEx(uintptr_t, void *)"),
        GetCommState: k32.func("int __stdcall GetCommState(uintptr_t, void *)"),
        SetCommState: k32.func("int __stdcall SetCommState(uintptr_t, void *)"),
        SetCommTimeouts: k32.func("int __stdcall SetCommTimeouts(uintptr_t, void *)"),
        SetCommMask: k32.func("int __stdcall SetCommMask(uintptr_t, uint32)"),
        WaitCommEvent: k32.func("int __stdcall WaitCommEvent(uintptr_t, void *, void *)"),
        WaitForSingleObject: k32.func("uint32 __stdcall WaitForSingleObject(uintptr_t, uint32)"),
        SetupComm: k32.func("int __stdcall SetupComm(uintptr_t, uint32, uint32)"),
        PurgeComm: k32.func("int __stdcall PurgeComm(uintptr_t, uint32)"),
        ClearCommError: k32.func("int __stdcall ClearCommError(uintptr_t, void *, void *)"),
        ReadFile: k32.func("int __stdcall ReadFile(uintptr_t, void *, uint32, void *, void *)"),
        WriteFile: k32.func("int __stdcall WriteFile(uintptr_t, void *, uint32, void *, void *)"),
        GetLastError: k32.func("uint32 __stdcall GetLastError()"),
        winmm
    };
    return cachedWin32Api;
}

function getLinuxSerialApi(loadDep = loadKoffi) {
    if (cachedLinuxApi) return cachedLinuxApi;
    const koffi = loadDep();
    const libc = koffi.load("libc.so.6");
    cachedLinuxApi = {
        koffi,
        open: libc.func("int open(const char *, int)"),
        close: libc.func("int close(int)"),
        read: libc.func("intptr_t read(int, void *, size_t)"),
        write: libc.func("intptr_t write(int, const void *, size_t)"),
        ioctlPtr: libc.func("int ioctl(int, unsigned long, void *)"),
        ioctlInt: libc.func("int ioctl(int, unsigned long, int)"),
        poll: libc.func("int poll(void *, unsigned long, int)")
    };
    return cachedLinuxApi;
}

function writeHandleToOverlapped(ovBuf, eventHandle) {
    ovBuf.fill(0);
    if (PTR_SIZE === 8) ovBuf.writeBigUInt64LE(BigInt(eventHandle), OVERLAPPED_EVENT_OFFSET);
    else ovBuf.writeUInt32LE(Number(eventHandle) >>> 0, OVERLAPPED_EVENT_OFFSET);
}

function isInvalidHandle(handle) {
    if (handle === null || handle === undefined) return true;
    const bi = BigInt(handle);
    return bi === 0n || bi === INVALID_HANDLE;
}

/**
 * Full-duplex overlapped Windows serial port backed by Kernel32 via koffi.
 * Keeps DTR/RTS disabled so CH330N RTS# does not reset the WS63 target.
 */
class Win32SerialPort {
    constructor(port, baudrate = 115200, { api = null, clock = SYSTEM_CLOCK, errorCode = "SERIAL_IO" } = {}) {
        this.port = normalizeSerialPortName(port);
        this.baudrate = Number(baudrate) || 115200;
        this.clock = clock;
        this.errorCode = errorCode;
        this.api = api || getWin32SerialApi();
        this._handle = null;
        this._rxEvent = null;
        this._waitEvent = null;
        this._txEvent = null;
        this._rxBuf = Buffer.allocUnsafe(32768);
        this._rxOv = Buffer.alloc(OVERLAPPED_BYTES);
        this._waitOv = Buffer.alloc(OVERLAPPED_BYTES);
        this._txOv = Buffer.alloc(OVERLAPPED_BYTES);
        this._rxCount = Buffer.alloc(4);
        this._waitCount = Buffer.alloc(4);
        this._rxMask = Buffer.alloc(4);
        this._commErrors = Buffer.alloc(4);
        this._comstat = Buffer.alloc(COMSTAT_BYTES);
        this._waitingRx = false;
        this._waitCancelling = false;
        this._txCount = Buffer.alloc(4);
        this._lineBuf = Buffer.alloc(0);
        this._rxInFlight = null;
        this._txQueue = Promise.resolve();
        this._txBufRef = null;
        this._closed = false;
        this._cancelling = false;
        this._timer1ms = false;
        this._open();
    }

    _ioError(message, details = {}) {
        return ioError(message, details, this.errorCode);
    }

    _configureDcb(handle, baudrate) {
        const dcb = Buffer.alloc(28);
        dcb.writeUInt32LE(28, 0);
        if (!this.api.GetCommState(handle, dcb)) {
            throw this._ioError(`GetCommState failed on ${this.port} (Win32 error ${this.api.GetLastError()})`);
        }
        dcb.writeUInt32LE(baudrate >>> 0, 4);
        // fBinary=1, fParity=0, flow control off, fDtrControl=0, fRtsControl=0 (never pulse WS63 EN).
        dcb.writeUInt32LE(0x00000001, 8);
        dcb[18] = 8; // ByteSize
        dcb[19] = 0; // NOPARITY
        dcb[20] = 0; // ONESTOPBIT
        if (!this.api.SetCommState(handle, dcb)) {
            throw this._ioError(
                `SetCommState(${baudrate}) failed on ${this.port} (Win32 error ${this.api.GetLastError()})`
            );
        }
    }

    _open() {
        const device = win32DevicePath(this.port, this.errorCode);
        const handle = this.api.CreateFileW(
            device,
            GENERIC_READ | GENERIC_WRITE,
            0,
            null,
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED,
            0
        );
        if (isInvalidHandle(handle)) {
            throw this._ioError(`Failed to open serial port ${this.port} (Win32 error ${this.api.GetLastError()})`);
        }
        this._handle = handle;
        try {
            this._rxEvent = this.api.CreateEventW(null, 1, 0, null);
            this._waitEvent = this.api.CreateEventW(null, 1, 0, null);
            this._txEvent = this.api.CreateEventW(null, 1, 0, null);
            if (isInvalidHandle(this._rxEvent) || isInvalidHandle(this._waitEvent) || isInvalidHandle(this._txEvent)) {
                throw this._ioError(`CreateEventW failed on ${this.port} (Win32 error ${this.api.GetLastError()})`);
            }
            this.api.SetupComm(handle, 131072, 32768);
            this._configureDcb(handle, this.baudrate);

            const timeouts = Buffer.alloc(20);
            timeouts.writeUInt32LE(MAXDWORD, 0); // ReadIntervalTimeout
            // Leave both read totals zero. The CH341S64 first-byte timeout
            // path can crash in a read DPC. Only wait when a bulk read is empty.
            timeouts.writeUInt32LE(0, 12); // WriteTotalTimeoutMultiplier
            timeouts.writeUInt32LE(1000, 16); // WriteTotalTimeoutConstant
            if (!this.api.SetCommTimeouts(handle, timeouts)) {
                throw this._ioError(`SetCommTimeouts failed on ${this.port} (Win32 error ${this.api.GetLastError()})`);
            }
            if (!this.api.SetCommMask(handle, EV_RXCHAR)) {
                throw this._ioError(`SetCommMask failed on ${this.port} (Win32 error ${this.api.GetLastError()})`);
            }
            if (this.api.winmm && this.api.winmm.timeBeginPeriod(1) === 0) {
                this._timer1ms = true;
            }
            this.flushInput();
        } catch (error) {
            void this.close();
            throw error;
        }
    }

    async setBaudrate(baudrate) {
        const target = Number(baudrate);
        await this._txQueue.catch(() => {});
        if (this._rxInFlight) {
            this.cancelIo();
            await this._rxInFlight.catch(() => {});
        }
        if (this._waitingRx) await this._cancelRxWait();
        if (this._closed || this._handle === null) throw this._ioError("Serial port is closed");
        if (target !== this.baudrate) {
            this._configureDcb(this._handle, target);
            this.baudrate = target;
        }
        this.flushInput();
    }

    flushInput() {
        this._lineBuf = Buffer.alloc(0);
        if (this._handle !== null && !this._closed) {
            // PurgeComm(PURGE_RXABORT) cancels pending reads, not WaitCommEvent.
            // Explicitly cancel any armed wait and reap synchronously when possible,
            // or defer async reaping before _waitOv is ever reused.
            if (this._waitingRx) {
                this._waitCancelling = true;
                this.api.CancelIoEx(this._handle, this._waitOv);
                if (typeof this.api.GetOverlappedResult === "function") {
                    const done = this.api.GetOverlappedResult(this._handle, this._waitOv, this._waitCount, 0);
                    if (done || this.api.GetLastError() !== ERROR_IO_INCOMPLETE) {
                        this._waitingRx = false;
                        this._waitCancelling = false;
                    }
                }
            }
            this.api.PurgeComm(this._handle, PURGE_RXCLEAR | PURGE_RXABORT);
        }
    }

    cancelIo() {
        if (this._handle !== null && !this._closed) {
            this._cancelling = true;
            this.api.CancelIoEx(this._handle, null);
        }
    }

    write(data) {
        const chunk = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data || []);
        if (!chunk.length) return Promise.resolve();
        const op = this._txQueue.then(() => this._writeLocked(chunk));
        this._txQueue = op.catch(() => {});
        return op;
    }

    async _writeLocked(data) {
        if (this._closed || this._handle === null || this._txEvent === null)
            throw this._ioError("Serial port is closed");
        let offset = 0;
        while (offset < data.length) {
            if (this._closed || this._handle === null) throw this._ioError("Serial port is closed");
            const slice = offset === 0 ? data : Buffer.from(data.subarray(offset));
            this._txCount.writeUInt32LE(0, 0);
            this.api.ResetEvent(this._txEvent);
            writeHandleToOverlapped(this._txOv, this._txEvent);
            // Retain a strong JS reference to the slice until overlapped kernel I/O completes.
            this._txBufRef = slice;
            try {
                const ok = this.api.WriteFile(this._handle, slice, slice.length, this._txCount, this._txOv);
                if (!ok) {
                    // On Windows, koffi.errno() reads CRT errno rather than Win32 GetLastError().
                    const err = this.api.GetLastError();
                    if (err === ERROR_IO_PENDING) {
                        const ok2 = await callAsync(
                            this.api.GetOverlappedResult,
                            this._handle,
                            this._txOv,
                            this._txCount,
                            1
                        );
                        if (!ok2) {
                            throw this._ioError(`WriteFile(overlapped) failed on ${this.port}`);
                        }
                    } else {
                        throw this._ioError(`WriteFile failed on ${this.port} (Win32 error ${err})`);
                    }
                }
            } finally {
                this._txBufRef = null;
            }
            const written = this._txCount.readUInt32LE(0);
            if (written === 0) throw this._ioError(`WriteFile wrote 0 bytes on ${this.port}`);
            offset += written;
        }
    }

    async readSome(maxBytes = 16384) {
        if (this._closed || this._handle === null || this._rxEvent === null || this._waitEvent === null) {
            return Buffer.alloc(0);
        }
        if (this._rxInFlight) throw this._ioError("Concurrent serial reads are not supported");
        this._cancelling = false;
        const n = Math.max(1, Math.min(maxBytes, this._rxBuf.length));
        // Keep synchronous bulk reads out of the asynchronous wait machinery.
        // When a wait is armed, still probe cbInQue defensively so a driver that
        // drops EV_RXCHAR cannot starve buffered RX bytes across ticks.
        let count = 0;
        if (!this._waitingRx || (!this._waitCancelling && this._queuedRxBytes() > 0)) {
            count = this._startRead(n);
            if (count > 0) return this._takeRead(count);
        }
        const task = this._finishRead(n, count);
        this._rxInFlight = task;
        try {
            return await task;
        } finally {
            if (this._rxInFlight === task) this._rxInFlight = null;
        }
    }

    _takeRead(count) {
        // A full, completed buffer can pass straight to the parser. Replace it
        // before another ReadFile, so later reads never overwrite returned bytes.
        if (count === this._rxBuf.length) {
            const full = this._rxBuf;
            this._rxBuf = Buffer.allocUnsafe(count);
            return full;
        }
        return Buffer.from(this._rxBuf.subarray(0, count));
    }

    _resetRx() {
        if (!this.api.ResetEvent(this._rxEvent)) throw this._ioError(`ResetEvent failed on ${this.port}`);
        writeHandleToOverlapped(this._rxOv, this._rxEvent);
    }

    _resetWait() {
        if (!this.api.ResetEvent(this._waitEvent)) throw this._ioError(`ResetEvent failed on ${this.port}`);
        writeHandleToOverlapped(this._waitOv, this._waitEvent);
    }

    _queuedRxBytes() {
        if (!this.api.ClearCommError || this._closed || this._handle === null) return 0;
        this._commErrors.writeUInt32LE(0, 0);
        this._comstat.fill(0);
        if (!this.api.ClearCommError(this._handle, this._commErrors, this._comstat)) return 0;
        return this._comstat.readUInt32LE(COMSTAT_IN_QUE_OFFSET);
    }

    async _reapWaitOverlapped() {
        this.api.CancelIoEx(this._handle, this._waitOv);
        await callAsync(this.api.GetOverlappedResult, this._handle, this._waitOv, this._waitCount, 1);
        this._waitingRx = false;
        this._waitCancelling = false;
    }

    async _cancelRxWait() {
        // An idle tick may leave a native wait alive without a JS read in flight.
        // CancelIoEx only requests cancellation. Reap it before releasing the buffers.
        const task = this._reapWaitOverlapped();
        this._rxInFlight = task;
        try {
            await task;
        } finally {
            if (this._rxInFlight === task) this._rxInFlight = null;
        }
    }

    async _waitRx(ms) {
        const status = await callAsync(this.api.WaitForSingleObject, this._waitEvent, ms);
        if (status === WAIT_TIMEOUT) {
            return this._queuedRxBytes() > 0 ? "queued" : "timeout";
        }
        if (status !== 0) throw this._ioError(`WaitForSingleObject failed on ${this.port}`);
        // Only query the result synchronously once the manual-reset event is signalled.
        const ok = this.api.GetOverlappedResult(this._handle, this._waitOv, this._waitCount, 0);
        this._waitingRx = false;
        this._waitCancelling = false;
        if (!ok) {
            const err = this.api.GetLastError();
            if (err === ERROR_OPERATION_ABORTED || this._closed || this._cancelling) return "idle";
            throw this._ioError(`WaitCommEvent failed on ${this.port} (Win32 error ${err})`);
        }
        return (this._rxMask.readUInt32LE(0) & EV_RXCHAR) !== 0 ? "ready" : "idle";
    }

    // Nonnegative byte count for immediate completion, -1 for pending ReadFile.
    _startRead(n) {
        this._resetRx();
        this._rxCount.writeUInt32LE(0, 0);
        if (this.api.ReadFile(this._handle, this._rxBuf, n, this._rxCount, this._rxOv)) {
            return this._rxCount.readUInt32LE(0);
        }
        const err = this.api.GetLastError();
        if (err === ERROR_IO_PENDING) return -1;
        if (err === ERROR_OPERATION_ABORTED) {
            this._cancelling = true;
            return 0;
        }
        throw this._ioError(`ReadFile failed on ${this.port} (Win32 error ${err})`);
    }

    _armRx() {
        this._resetWait();
        this._rxMask.writeUInt32LE(0, 0);
        if (this.api.WaitCommEvent(this._handle, this._rxMask, this._waitOv)) {
            return (this._rxMask.readUInt32LE(0) & EV_RXCHAR) !== 0;
        }
        const err = this.api.GetLastError();
        if (err === ERROR_OPERATION_ABORTED) return false;
        if (err !== ERROR_IO_PENDING) {
            throw this._ioError(`WaitCommEvent failed on ${this.port} (Win32 error ${err})`);
        }
        this._waitingRx = true;
        this._waitCancelling = false;
        return true;
    }

    async _finishRead(n, count) {
        let deadline = null;
        let syncSpins = 0;
        if (this._waitCancelling && this._waitingRx && !this._closed) {
            await this._reapWaitOverlapped();
            if (!this._closed && !this._cancelling) count = this._startRead(n);
        }
        while (!this._closed && !this._cancelling) {
            if (count < 0) {
                const done = await callAsync(this.api.GetOverlappedResult, this._handle, this._rxOv, this._rxCount, 1);
                syncSpins = 0;
                if (!done) {
                    const status = this._rxOv.readUInt32LE(0);
                    if (this._closed || this._cancelling || status === NTSTATUS_CANCELLED) break;
                    throw this._ioError(
                        `ReadFile(overlapped) failed on ${this.port} (NTSTATUS 0x${status.toString(16)})`
                    );
                }
                count = this._rxCount.readUInt32LE(0);
            }
            if (count) return this._takeRead(count);

            // A latched event may describe bytes already drained. Retry within
            // the same tick (capped to prevent synchronous spin), preserving a
            // pending wait across idle ticks and probing cbInQue defensively.
            const now = this.clock.monotonicMs?.() ?? this.clock.now();
            deadline ??= now + RX_IDLE_MS;
            if (this._closed || this._cancelling || now >= deadline) break;
            if (!this._waitingRx) {
                if (!this._armRx()) break;
                if (!this._waitingRx) {
                    if (++syncSpins > MAX_SYNC_RX_SPINS) break;
                    count = this._startRead(n);
                    continue;
                }
                if (this._queuedRxBytes() > 0) {
                    if (++syncSpins > MAX_SYNC_RX_SPINS) break;
                    count = this._startRead(n);
                    continue;
                }
            }
            const state = await this._waitRx(Math.ceil(deadline - now));
            syncSpins = 0;
            if (state === "timeout" || state === "idle") break;
            if (this._closed || this._cancelling) break;
            count = this._startRead(n);
            if (state === "queued" && count === 0) break;
        }
        return Buffer.alloc(0);
    }

    async readLine(timeoutMs) {
        if (this._closed || this._handle === null) throw this._ioError("Serial port is closed");
        const now = () => this.clock.monotonicMs?.() ?? this.clock.now();
        const deadline = now() + timeoutMs;
        while (!this._closed) {
            const nl = this._lineBuf.indexOf(0x0a);
            if (nl >= 0) {
                const line = this._lineBuf
                    .subarray(0, nl + 1)
                    .toString("ascii")
                    .trim();
                this._lineBuf =
                    nl + 1 < this._lineBuf.length ? Buffer.from(this._lineBuf.subarray(nl + 1)) : Buffer.alloc(0);
                return line;
            }
            if (now() >= deadline) return null;
            const chunk = await this.readSome(1024);
            if (chunk.length) {
                this._lineBuf = this._lineBuf.length ? Buffer.concat([this._lineBuf, chunk]) : chunk;
            }
        }
        return null;
    }

    async close() {
        if (this._closed) return;
        this._closed = true;
        if (this._handle !== null) {
            this._cancelling = true;
            try {
                this.api.CancelIoEx(this._handle, null);
                this.api.PurgeComm(this._handle, PURGE_RXABORT | PURGE_TXABORT | PURGE_RXCLEAR | PURGE_TXCLEAR);
            } catch {
                // Best-effort abort during close.
            }
        }
        await Promise.all([this._rxInFlight?.catch(() => {}), this._txQueue.catch(() => {})]);
        if (this._waitingRx) await this._cancelRxWait();
        this.closeIdle();
    }

    // Only after all pending reads, writes and overlapped waits have drained.
    closeIdle() {
        this._closed = true;
        if (this._timer1ms && this.api.winmm) {
            try {
                this.api.winmm.timeEndPeriod(1);
            } catch {
                // Ignore timer release errors.
            }
            this._timer1ms = false;
        }
        if (this._handle !== null) {
            this.api.CloseHandle(this._handle);
            this._handle = null;
        }
        if (this._rxEvent !== null && !isInvalidHandle(this._rxEvent)) {
            this.api.CloseHandle(this._rxEvent);
            this._rxEvent = null;
        }
        if (this._waitEvent !== null && !isInvalidHandle(this._waitEvent)) {
            this.api.CloseHandle(this._waitEvent);
            this._waitEvent = null;
        }
        if (this._txEvent !== null && !isInvalidHandle(this._txEvent)) {
            this.api.CloseHandle(this._txEvent);
            this._txEvent = null;
        }
    }
}

/**
 * POSIX serial port for Linux (termios2 arbitrary baud support up to 2 Mbps) via koffi + libc.
 */
class LinuxSerialPort {
    constructor(port, baudrate = 115200, { api = null, clock = SYSTEM_CLOCK, errorCode = "SERIAL_IO" } = {}) {
        this.port = normalizeSerialPortName(port);
        this.baudrate = Number(baudrate) || 115200;
        this.clock = clock;
        this.errorCode = errorCode;
        this.api = api || getLinuxSerialApi();
        this._fd = -1;
        this._rxBuf = Buffer.allocUnsafe(32768);
        this._pollFd = Buffer.alloc(8);
        this._lineBuf = Buffer.alloc(0);
        this._txQueue = Promise.resolve();
        this._rxInFlight = null;
        this._closed = false;
        this._open();
    }

    _ioError(message, details = {}) {
        return ioError(message, details, this.errorCode);
    }

    _configureTermios2(fd, baudrate) {
        // struct termios2 on Linux x86_64/arm64 is 44 bytes:
        // c_iflag(0), c_oflag(4), c_cflag(8), c_lflag(12), c_line(16), c_cc[19](17..35), c_ispeed(36), c_ospeed(40).
        const t = Buffer.alloc(44);
        if (this.api.ioctlPtr(fd, LINUX_TCGETS2, t) < 0) {
            throw this._ioError(`TCGETS2 failed on ${this.port} (errno ${this.api.koffi.errno()})`);
        }
        t.writeUInt32LE(0, 0); // c_iflag: raw input
        t.writeUInt32LE(0, 4); // c_oflag: raw output
        let cflag = t.readUInt32LE(8);
        cflag &= ~(LINUX_CBAUD | LINUX_CSIZE | LINUX_PARENB | LINUX_CSTOPB | LINUX_CRTSCTS | LINUX_HUPCL);
        cflag |= LINUX_CS8 | LINUX_CREAD | LINUX_CLOCAL | LINUX_BOTHER;
        t.writeUInt32LE(cflag >>> 0, 8);
        t.writeUInt32LE(0, 12); // c_lflag: raw non-canonical
        t.writeUInt32LE(baudrate >>> 0, 36); // c_ispeed
        t.writeUInt32LE(baudrate >>> 0, 40); // c_ospeed
        if (this.api.ioctlPtr(fd, LINUX_TCSETS2, t) < 0) {
            throw this._ioError(`TCSETS2(${baudrate}) failed on ${this.port} (errno ${this.api.koffi.errno()})`);
        }
    }

    _open() {
        const device = linuxDevicePath(this.port, this.errorCode);
        const fd = this.api.open(device, LINUX_O_RDWR | LINUX_O_NOCTTY | LINUX_O_NONBLOCK | LINUX_O_CLOEXEC);
        if (fd < 0) {
            throw this._ioError(`Failed to open serial port ${device} (errno ${this.api.koffi.errno()})`);
        }
        this._fd = fd;
        try {
            if (this.api.ioctlInt(fd, LINUX_TIOCEXCL, 0) < 0) {
                throw this._ioError(`TIOCEXCL failed on ${device} (errno ${this.api.koffi.errno()})`);
            }
            this._configureTermios2(fd, this.baudrate);
            // De-assert DTR and RTS immediately so CH340/CH330N auto-reset circuits do not hold WS63 in reset.
            const modemMask = Buffer.alloc(4);
            modemMask.writeUInt32LE(LINUX_TIOCM_DTR | LINUX_TIOCM_RTS, 0);
            this.api.ioctlPtr(fd, LINUX_TIOCMBIC, modemMask);
            this.flushInput();
        } catch (error) {
            void this.close();
            throw error;
        }
    }

    async setBaudrate(baudrate) {
        const target = Number(baudrate);
        await this._txQueue.catch(() => {});
        if (this._rxInFlight) await this._rxInFlight.catch(() => {});
        if (this._closed || this._fd < 0) throw this._ioError("Serial port is closed");
        if (target !== this.baudrate) {
            this._configureTermios2(this._fd, target);
            this.baudrate = target;
        }
        this.flushInput();
    }

    flushInput() {
        this._lineBuf = Buffer.alloc(0);
        if (this._fd >= 0 && !this._closed) {
            this.api.ioctlInt(this._fd, LINUX_TCFLSH, LINUX_TCIFLUSH);
        }
    }

    cancelIo() {
        // Poll uses a 20 ms timeout so cancellation completes promptly.
    }

    write(data) {
        const chunk = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data || []);
        if (!chunk.length) return Promise.resolve();
        const op = this._txQueue.then(() => this._writeLocked(chunk));
        this._txQueue = op.catch(() => {});
        return op;
    }

    async _writeLocked(data) {
        if (this._closed || this._fd < 0) throw this._ioError("Serial port is closed");
        let offset = 0;
        while (offset < data.length) {
            if (this._closed || this._fd < 0) throw this._ioError("Serial port is closed");
            const slice = offset === 0 ? data : Buffer.from(data.subarray(offset));
            const n = await callAsync(this.api.write, this._fd, slice, slice.length);
            if (n < 0) {
                const err = this.api.koffi.errno();
                if (err === LINUX_EAGAIN || err === LINUX_EINTR) {
                    await new Promise((resolve) => this.clock.schedule(resolve, 1));
                    continue;
                }
                throw this._ioError(`write failed on ${this.port} (errno ${err})`);
            }
            if (n === 0) throw this._ioError(`write returned 0 bytes on ${this.port}`);
            offset += n;
        }
    }

    async readSome(maxBytes = 16384) {
        if (this._closed || this._fd < 0) return Buffer.alloc(0);
        const task = this._readSomeImpl(maxBytes);
        this._rxInFlight = task;
        try {
            return await task;
        } finally {
            if (this._rxInFlight === task) this._rxInFlight = null;
        }
    }

    async _readSomeImpl(maxBytes) {
        if (this._closed || this._fd < 0) return Buffer.alloc(0);
        this._pollFd.writeInt32LE(this._fd, 0);
        this._pollFd.writeInt16LE(LINUX_POLLIN, 4);
        this._pollFd.writeInt16LE(0, 6);
        const ready = await callAsync(this.api.poll, this._pollFd, 1, 20);
        if (this._closed || this._fd < 0) return Buffer.alloc(0);
        if (ready < 0) {
            const err = this.api.koffi.errno();
            if (err === LINUX_EINTR) return Buffer.alloc(0);
            throw this._ioError(`poll failed on ${this.port} (errno ${err})`);
        }
        if (ready === 0) return Buffer.alloc(0);
        const revents = this._pollFd.readUInt16LE(6);
        const hangupOrError = (revents & (LINUX_POLLERR | LINUX_POLLHUP | LINUX_POLLNVAL)) !== 0;
        if (hangupOrError && (revents & LINUX_POLLIN) === 0) {
            throw this._ioError(`Serial port disconnected (${this.port}, revents=0x${revents.toString(16)})`);
        }
        const n = Math.max(1, Math.min(maxBytes, this._rxBuf.length));
        const got = this.api.read(this._fd, this._rxBuf, n);
        if (got === 0) {
            throw this._ioError(`Serial port disconnected (EOF) on ${this.port}`);
        }
        if (got < 0) {
            const err = this.api.koffi.errno();
            if (!hangupOrError && (err === LINUX_EAGAIN || err === LINUX_EINTR || this._closed)) {
                return Buffer.alloc(0);
            }
            if (this._closed) return Buffer.alloc(0);
            throw this._ioError(`read failed on ${this.port} (errno ${err})`);
        }
        return Buffer.from(this._rxBuf.subarray(0, got));
    }

    async readLine(timeoutMs) {
        if (this._closed || this._fd < 0) throw this._ioError("Serial port is closed");
        const now = () => this.clock.monotonicMs?.() ?? this.clock.now();
        const deadline = now() + timeoutMs;
        while (!this._closed) {
            const nl = this._lineBuf.indexOf(0x0a);
            if (nl >= 0) {
                const line = this._lineBuf
                    .subarray(0, nl + 1)
                    .toString("ascii")
                    .trim();
                this._lineBuf =
                    nl + 1 < this._lineBuf.length ? Buffer.from(this._lineBuf.subarray(nl + 1)) : Buffer.alloc(0);
                return line;
            }
            if (now() >= deadline) return null;
            const chunk = await this.readSome(1024);
            if (chunk.length) {
                this._lineBuf = this._lineBuf.length ? Buffer.concat([this._lineBuf, chunk]) : chunk;
            }
        }
        return null;
    }

    async close() {
        if (this._closed) return;
        this._closed = true;
        await Promise.all([this._rxInFlight?.catch(() => {}), this._txQueue.catch(() => {})]);
        this.closeIdle();
    }

    closeIdle() {
        this._closed = true;
        if (this._fd >= 0) {
            try {
                this.api.ioctlInt(this._fd, LINUX_TIOCNXCL, 0);
            } catch {
                // Best-effort release of exclusive tty lock before close.
            }
            this.api.close(this._fd);
            this._fd = -1;
        }
    }
}

function isSerialTransportAvailable(platform = process.platform, loadDep = loadKoffi) {
    if (platform !== "win32" && platform !== "linux") return false;
    try {
        loadDep();
        return true;
    } catch {
        return false;
    }
}

function openSerialPort(port, baudrate = 115200, options = {}) {
    const platform = options.platform || process.platform;
    if (platform === "win32") return new Win32SerialPort(port, baudrate, options);
    if (platform === "linux") return new LinuxSerialPort(port, baudrate, options);
    throw Object.assign(new Error(`Native serial transport is unsupported on ${platform}`), {
        code: options.unsupportedCode || "SERIAL_UNSUPPORTED_PLATFORM"
    });
}

module.exports = {
    Win32SerialPort,
    LinuxSerialPort,
    LINUX_TIOCMBIC,
    LINUX_TIOCM_DTR,
    LINUX_TIOCM_RTS,
    getLinuxSerialApi,
    loadKoffi,
    isValidWin32SerialPort,
    isValidLinuxSerialPort,
    normalizeSerialPortName,
    validateSerialPort,
    win32DevicePath,
    linuxDevicePath,
    isSerialTransportAvailable,
    openSerialPort
};
