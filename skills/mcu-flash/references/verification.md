# Verifying existing Flash

For a selected deployment profile, add `--profile <id> --scope application` (or explicitly authorized
`all`) to both detection and execution. Verify compares every selected storage image, not runtime RAM.
Success restores the prior run state; failure attempts to keep the target halted. A matching storage
image does not establish successful bootloader handoff or current runtime identity.

Use `scripts/verify.js` from the Skill directory. This operation does not program Flash, but it temporarily halts the core while comparing and restores the original running state.

The sidebar full-access workspace grant is an alternative to per-operation confirmation. If the Bridge
reports `authorized: true` and `mode: "full"`, keep the detected plan and execute with `--execute`
without a confirmation ID. Never infer this permission or enable it yourself. Otherwise follow the
confirmation steps below.

First run detection only:

```bash
node <skill-dir>/scripts/verify.js --workspace <workspace>
```

Report the selected ELF and SHA-256, target, probe, OpenOCD executable, compatibility result,
and returned `verificationAuthorization` plan. Stop if detection is incomplete or OpenOCD is
older than 0.12.0 (no plan is returned then). If the plan could not be issued, the preflight
carries `verificationAuthorizationError` and the script exits 1; report it and stop. When `confirmationRequired` is true, ask the user in the Agent conversation to approve this one verification,
explaining that it temporarily halts and restores the target. Only after approval run:

```bash
node <skill-dir>/scripts/verify.js --workspace <workspace> --execute --confirmation-id <id>
```

Explicit `--elf`, `--target`, `--probe`, and `--openocd` values take precedence over automatic detection. The script disables the target work area so verification cannot overwrite RAM, resolves all launch paths canonically, and restores the prior target state.

No second VS Code operation approval dialog appears. Confirmation IDs are one-time and
bound to verification, the image digest and connection; changed or expired plans require
fresh detection and a new human answer. A verification ID cannot authorize programming.

The final JSON line contains `verified`, `elf`, `elfSha256`, and mismatch `detail`. Exit code 0 means Flash matches the ELF. Exit code 1 with `verified: false` means it differs; report the detail and offer the programming workflow, but do not program without a separate explicit request and its confirmation.
