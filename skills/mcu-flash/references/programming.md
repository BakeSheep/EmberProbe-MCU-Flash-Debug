# Programming firmware

Use `scripts/program.js` from the Skill directory. Do not construct an OpenOCD shell command manually.

1. Run preflight without `--execute`:

    ```bash
    node <skill-dir>/scripts/program.js --workspace <workspace>
    ```

2. Report the selected ELF and SHA-256, target, probe and backend. For OpenOCD also report the executable and compatibility result. For probe-rs include the selected USB probe, MCU model and algorithm from the authorization plan. Tell the user that attaching can clear hardware breakpoints and change MCU debug settings. Stop if preflight is incomplete.
3. If `flashAuthorization.authorized` is `true` with `mode: "full"`, the explicit sidebar grant covers this plan: report it and run `--execute` without `--confirmation-id`. With `mode: "workspace"`, report the remembered permission and `trustedExpiresAt` and likewise execute without an ID. Otherwise show the returned `flashAuthorization` plan and ask the user to approve. When `choices` includes `workspace`, offer it: it covers rebuilt images at the same ELF path for 24 hours with the same hardware and backend settings. For probe-rs the remembered grant also binds the MCU UID and actual link speed checked after attachment. The initial request is not approval, and a confirmation ID must not be reused for a changed plan.
4. When confirmation is required, only after explicit approval repeat the same command with:

    ```bash
    node <skill-dir>/scripts/program.js --workspace <workspace> --execute --confirmation-id <id>
    ```

    Add `--remember` only when the user chose the workspace option. Never infer it from a request to flash.

Use `--permission` to inspect the remembered programming permission and `--reset-permission` to revoke it. Flash verification needs its own one-time confirmation unless the Bridge applies the sidebar full-access grant.

When confirmation is required, the Agent conversation is the operation confirmation surface. Show the actual image digest
and connection plan there and wait for the user's answer; EmberProbe does not display a
second operation approval dialog. A returned ID alone is not a human answer. Denial ends the
operation and must not be bypassed through a direct tool invocation. Flash verification has
its own confirmation plan. Its ID cannot program Flash.

OpenOCD uses `program ... verify reset exit`. probe-rs checks all ELF load ranges, programs internal Flash, verifies read-back and resets the MCU. Report the ELF fingerprint, exit code, and concise result. On failure, include the actionable diagnostic.

For OpenOCD, explicit `--elf`, `--target`, `--probe`, and `--openocd` values take precedence over workspace/USB detection. For probe-rs, pass `--elf` to override the image and keep the workspace's MCU and USB probe selection. Never guess values that detection cannot establish.
