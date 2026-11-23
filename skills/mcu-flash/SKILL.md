---
name: mcu-flash
description: Program MCU firmware or verify on-chip Flash against the workspace ELF using the workspace hardware backend. Use when the user asks to flash, download, program, burn, verify, compare, or confirm firmware on an attached target.
---

# MCU Flash

## Before you run

- **MCP first**: if this session provides EmberProbe MCP tools (such as `flash_program`), use them; the scripts here are the fallback. The authorization and hardware rules on this page apply to both.
- **Applies to**: programming/downloading/burning firmware, or verifying on-chip Flash against the workspace ELF.
- **Requires**: the EmberProbe Agent Bridge, the configured hardware backend, a connected probe, a powered target, and a resolvable ELF.
- **Preconditions**: the probe is free (not sampling, downloading, or debugging); ELF, target, and probe are resolved — never guess a missing one; programming and verification need separate user authorization in the Agent conversation; programming may use a 24-hour workspace permission the user explicitly chose, verification is one-time unless the Bridge explicitly authorizes the sidebar full-access grant.
- **Side effects**: programming rewrites target Flash and resets the target. OpenOCD verification briefly halts a running target and restores its prior run state. probe-rs verification keeps the target in its prior state.
- **Success evidence**: preflight reports the selected ELF, ELF SHA-256, target, probe, and hardware backend. A verify success does not establish that programming ran.

For failure handling, retry limits, cross-skill routing, and result scoping, read [../_emberprobe/agent-workflow.md](../_emberprobe/agent-workflow.md).

Choose exactly one operation from the user's request:

- To program, download, burn, or flash firmware, read [references/programming.md](references/programming.md) and use `scripts/program.js`.
- To compare existing on-chip Flash with the local ELF without programming it, read [references/verification.md](references/verification.md) and use `scripts/verify.js`.

Programming includes read-back verification. If the user asks to flash and confirm success in one request, run the programming workflow and report its verification result.

Both operations must complete preflight first and report the selected ELF, ELF SHA-256, target, probe, and hardware backend. Never guess a missing target or probe. Do not run either operation while EmberProbe is sampling, downloading, or debugging because the probe has a single owner.

## probe-rs compatibility

Use the workspace's selected USB probe, MCU and SWD settings. The supported built-in targets are STM32H750VB and STM32F407VG. Report the selected USB probe, MCU model and Flash algorithm from the authorization plan. Attaching can clear hardware breakpoints and change MCU debug settings. EmberProbe attaches only after approval and checks the actual MCU UID and link speed before using a remembered grant. If programming is interrupted and the result is unknown, stop and report it before any further write.

## OpenOCD compatibility

- Preflight `ready` requires a readable ELF, compatible executable, valid interface/target scripts, compiled adapter support and a resolved connection identity. Report `diagnostics` and `notes` when false; do not execute or request confirmation.
- `--transport auto|swd|jtag|hla_swd|hla_jtag` overrides the workspace transport. Missing values use the workspace setting, then `auto`. Keep the same transport for confirmation and execution.
- J-Link `auto` resolves to SWD for known Cortex-M targets, otherwise the interface script default, validated with `noinit`. Preserve the resolved transport reported by preflight; do not retry other protocols on failure. `--probe-serial <serial>` selects the physical probe: J-Link uses a decimal integer; CMSIS-DAP/ST-Link preserve exact strings, case and leading zeros. `--adapter-speed-khz <integer>` sets kHz and caps requests in target reset events while preserving their initialization and any lower speed (`0` keeps script defaults). Report and preserve these values from preflight through confirmation and execution. A changed identity invalidates confirmation.
- Multiple detected probe types require an explicit `--probe`. Same-family J-Link, CMSIS-DAP and ST-Link probes use their serial numbers; duplicate/unreadable identities must be resolved before proceeding. Use `mcu-config --probes` to inspect OS metadata. Never fall back to a different serial when the selected device is absent.
- Flash failures report the last known stage and a bounded OpenOCD log tail. Timeout/output-limit results are unknown; do not automatically repeat a write. Managed flashing retains probe ownership until the OpenOCD process has closed.
- Windows J-Link USB failures may indicate a legacy SEGGER driver binding. Explain the reported diagnostic; do not automatically replace drivers or retry flashing.

## Execution safety

The OpenOCD backend uses the executable resolved by EmberProbe. The default uses the bundled runtime on Windows and Linux x64. An explicit `--openocd` must match the resolved executable or the configured default name; a mismatch returns `OPENOCD_EXECUTABLE_MISMATCH`. The probe-rs backend uses its configured helper. ELF inputs must be regular ELF32 little-endian files no larger than 64 MiB. The extension hashes bounded reads and programs only a private snapshot matching the authorized digest.
