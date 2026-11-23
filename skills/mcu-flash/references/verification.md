# Verifying existing Flash

Use `scripts/verify.js` from the Skill directory. OpenOCD briefly halts the core while comparing and restores the original running state. probe-rs reads Flash while preserving the current core state.

The sidebar full-access workspace grant is an alternative to per-operation confirmation. If the Bridge
reports `authorized: true` and `mode: "full"`, keep the detected plan and execute with `--execute`
without a confirmation ID. Never infer this permission or enable it yourself. Otherwise follow the
confirmation steps below.

First run detection only:

```bash
node <skill-dir>/scripts/verify.js --workspace <workspace>
```

Report the selected ELF and SHA-256, target, probe, backend,
and returned `verificationAuthorization` plan. Include the executable and compatibility result for OpenOCD
or the selected USB probe, MCU model and algorithm from the probe-rs plan. For probe-rs, tell the user that attaching can clear hardware breakpoints and change MCU debug settings. Stop if preflight is incomplete. If the plan could not be issued, the preflight
carries `verificationAuthorizationError` and the script exits 1; report it and stop. When `confirmationRequired` is true, ask the user in the Agent conversation to approve this one verification,
explaining any effects on the current target. Only after approval run:

```bash
node <skill-dir>/scripts/verify.js --workspace <workspace> --execute --confirmation-id <id>
```

For OpenOCD, explicit `--elf`, `--target`, `--probe`, and `--openocd` values take precedence over automatic detection. OpenOCD verification disables the target work area. For probe-rs, use `--elf` to override the image and keep the workspace's MCU and USB probe selection.

No second VS Code operation approval dialog appears. Confirmation IDs are one-time and
bound to verification, the image digest and connection; changed or expired plans require
fresh detection and a new human answer. A verification ID cannot authorize programming.

The final JSON line contains `verified`, `elf`, `elfSha256`, and mismatch `detail`. Exit code 0 means Flash matches the ELF. Exit code 1 with `verified: false` means it differs; report the detail and offer the programming workflow, but do not program without a separate explicit request and its confirmation.
