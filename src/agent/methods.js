"use strict";
// Bridge methods by side effect: read-only methods may be retried once after a transport timeout if their preconditions
// still hold. Any other (state-changing) method has an unknown result after a timeout: query the actual state and never
// resend automatically. Unknown methods are treated as state-changing.
const READ_ONLY_METHODS = new Set([
    "workspace.status",
    "cubemx.inspect",
    "cubemx.query",
    "config.get",
    "context.get",
    "build.status",
    "variables.describe",
    "chart.fft",
    "deployment.list",
    "probe.list",
    "elf.analyze",
    "memory.source.get",
    "svd.list",
    "debug.status",
    "sampling.status",
    "rtt.status",
    "rtt.read",
    "debug.snapshot",
    "debug.inspect",
    "rtos.status",
    "rtos.snapshot",
    "debug.breakpoints.list",
    "peripherals.list",
    "debug.evaluate",
    "memory.read",
    "variables.list",
    "watch.list",
    "chart.panels.list",
    "chart.history.status",
    "chart.history.query"
]);

// Observation methods do not change the target, workspace or extension state, but may touch hardware or install a USB
// driver the first time, so they are not in the retryable read-only set. MCP tools derive readOnlyHint from these two
// sets.
const OBSERVATION_METHODS = new Set([
    ...READ_ONLY_METHODS,
    "project.discover",
    "openocd.check",
    "probe.scan.targets",
    "cubemx.detect",
    "cubemx.status",
    "chip.read",
    "fault.read",
    "variables.read",
    "variables.sample",
    "peripherals.read",
    "rtt.input.permission",
    "deployment.plan",
    "flash.permission",
    "variables.write.permission",
    "cubemx.permission"
]);

module.exports = { READ_ONLY_METHODS, OBSERVATION_METHODS };
