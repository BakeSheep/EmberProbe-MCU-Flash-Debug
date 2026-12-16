"""Windows loopback regression for a local build and, optionally, unpatched OpenOCD."""
import socket
import struct
import subprocess
import sys
import tempfile
import time

HEADER = struct.Struct("<4sHBB")
TAG = b"DAPP\x01"
INFO = {240: b"\x11\x00", 4: b"2.1.0\x00", 3: b"TEST\x00", 255: b"\x00\x04", 254: b"\x04"}


def read_exact(conn, length):
    result = bytearray()
    while len(result) < length:
        chunk = conn.recv(length - len(result))
        if not chunk:
            raise EOFError
        result.extend(chunk)
    return bytes(result)


def serve(conn, mode, requests):
    conn.settimeout(3)
    start = time.perf_counter()
    for _ in range(32):
        sig, length, kind, reserved = HEADER.unpack(read_exact(conn, 8))
        assert (sig, kind, reserved) == (b"DAP\0", 1, 0) and 0 < length <= 1024
        req = read_exact(conn, length)
        requests.append((req, time.perf_counter() - start))
        if mode == "closed":
            conn.sendall(b"DA")
            return
        if mode == "invalid":
            conn.sendall(HEADER.pack(b"DAP\0", 65535, 2, 0))
            return
        if req[0] == 0:
            value = INFO.get(req[1], b"")
            payload = bytes([0, len(value)]) + value
            if req[1] == 255 and mode != "plain":
                payload += TAG
        elif req[0] == 2:
            payload = b"\x02\x01"
        else:
            payload = req[:1] + b"\0"
        frame = HEADER.pack(b"DAP\0", len(payload), 2, 0) + payload
        if mode == "split":
            for part in (frame[:3], frame[3:8], frame[8:9], frame[9:]):
                conn.sendall(part)
                time.sleep(0.002)
        else:
            conn.sendall(frame)


def check(binary, mode):
    with socket.socket() as server, tempfile.TemporaryFile() as output:
        server.bind(("127.0.0.1", 0))
        server.listen(1)
        server.settimeout(5)
        args = [binary]
        for cmd in (
            "adapter driver cmsis-dap", "cmsis-dap backend tcp", "cmsis-dap tcp host 127.0.0.1",
            f"cmsis-dap tcp port {server.getsockname()[1]}", "cmsis-dap tcp min_timeout 1",
            "transport select swd", "gdb port disabled", "tcl port disabled", "telnet port disabled",
            "adapter speed 8000", "init", "shutdown",
        ):
            args.extend(["-c", cmd])
        with subprocess.Popen(args, stdout=output, stderr=subprocess.STDOUT) as proc:
            requests = []
            try:
                conn, _ = server.accept()
                with conn:
                    serve(conn, mode, requests)
            except (EOFError, ConnectionError):
                pass
            finally:
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()
                    raise
            output.seek(0)
            log = output.read()
            assert requests, log
            delay = requests[0][1]
            print(mode, "first request (s)", round(delay, 4), "10035", log.count(b"10035"), "rc", proc.returncode)
            if mode != "legacy":
                assert delay < 0.25 and b"10035" not in log, log
            if mode in ("closed", "invalid"):
                assert proc.returncode and len(requests) == 1, log
            else:
                expected = b"\x00\xfe" + (TAG if mode == "split" else b"")
                assert [q for q, _ in requests if q.startswith(b"\x00\xfe")] == [expected]
                assert proc.returncode == 0, log


if __name__ == "__main__":
    if not __debug__ or len(sys.argv) not in (2, 3):
        raise SystemExit("python check-loopback.py PATCHED_EXE [LEGACY_EXE]")
    for case in ("plain", "split", "closed", "invalid"):
        check(sys.argv[1], case)
    if len(sys.argv) == 3:
        check(sys.argv[2], "legacy")

