"use strict";
// Prints the workspace Flash plan first. Only --execute programs the ELF.
const fs = require("fs");
const { call } = require("../../_emberprobe/agent-client");
const {
    parseArgs,
    preflight,
    emit,
    safeFlashPlan,
    authorizeFlash,
    flashRequest,
    flashBridgeTimeoutMs
} = require("../../_emberprobe/flash-common");

function fail(message) {
    process.stderr.write(message + "\n");
    process.exit(1);
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    if (options.permission || options["reset-permission"]) {
        if (options.execute || options.remember || options["confirmation-id"])
            fail("--permission and --reset-permission cannot be combined with programming arguments.");
        emit(
            await call(options.workspace, "flash.permission", {
                action: options["reset-permission"] ? "reset" : "status"
            })
        );
        return;
    }
    if (options.remember && !(options.execute && options["confirmation-id"]))
        fail("--remember requires --execute --confirmation-id <id> after the user chose the workspace option.");
    const result = await preflight(options);
    if (!result.ready) {
        emit(result);
        if (options.execute) fail("Flash preflight failed: " + result.notes.join(" "));
        return;
    }
    if (!fs.existsSync(result.elf)) fail(`ELF not found: ${result.elf}`);
    if (!safeFlashPlan(result)) fail("Unsafe OpenOCD configuration path.");
    let authorization;
    try {
        // Without an ID, execution proceeds only under a remembered workspace permission for this plan.
        authorization =
            options.execute && options["confirmation-id"] ? { authorized: true } : await authorizeFlash(result);
    } catch (error) {
        if (!options.execute) {
            emit({
                ...result,
                flashAuthorization: {
                    unavailable: true,
                    code: error.code || "BRIDGE_UNAVAILABLE",
                    message: "Execution requires one-time authorization from the EmberProbe extension Bridge"
                }
            });
            return;
        }
        fail(
            `EmberProbe flash authorization failed (${error.code || error.message}). Open the trusted workspace and reinstall its EmberProbe Agent Skills.`
        );
    }
    emit({ ...result, flashAuthorization: authorization });
    if (!options.execute) return;
    if (!authorization || authorization.authorized !== true) {
        fail(
            "Flash confirmation is required. Show the preflight details to the user, then rerun with --execute --confirmation-id <id> (add --remember only if the user chose the workspace option) after explicit approval."
        );
    }
    if (result.backend !== "probe-rs" && !result.openocdCompatible) {
        fail(
            `Incompatible OpenOCD ${result.openocdVersion || "(unknown version)"}; EmberProbe requires ${result.minimumOpenocdVersion} or newer. Upgrade OpenOCD${process.platform === "win32" ? " or select EmberProbe's bundled xPack build" : ""}.`
        );
    }
    const executed = await call(
        result.workspace,
        "flash.execute",
        {
            ...flashRequest(result),
            confirmationId: options["confirmation-id"],
            remember: !!options.remember
        },
        flashBridgeTimeoutMs(result)
    );
    for (const line of executed.lines || []) process.stdout.write(line + "\n");
    emit(executed);
    process.exitCode = executed.code;
}

if (require.main === module)
    main().catch((error) => {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
    });
