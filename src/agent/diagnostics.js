"use strict";
// Minimal core diagnostics for cross-layer, hardware, and safety errors whose recovery action is not
// obvious from the error code and message alone. Every other error relies on throw-site metadata
// (code, message, retryable, stage, details) plus prefix-based category inference in client.js.
// Each entry is [category, hint, retryable].

const DIAGNOSTICS = Object.freeze({
    // --- Bridge & workspace lifecycle ---
    BRIDGE_UNAVAILABLE: [
        "connection",
        "Start EmberProbe with Agent access enabled in the IDE, or call workspace_list to select an active window.",
        true
    ],
    BRIDGE_AMBIGUOUS: [
        "connection",
        "Multiple windows match; call workspace_list and pass an explicit workspaceId.",
        false
    ],
    BRIDGE_TIMEOUT: ["timeout", "Query current state before deciding; never auto-retry state-changing calls.", false],
    CONTEXT_STALE: ["session", "Window closed, restarted, or workspace changed; call workspace_list to rebind.", true],
    TOOLSET_DISABLED: [
        "configuration",
        "Tool belongs to an inactive toolset; bind a matching workspace or enable it via EMBERPROBE_MCP_TOOLSETS.",
        false
    ],

    // --- Probe & target hardware ---
    PROBE_BUSY: [
        "resource_conflict",
        "Another operation owns the probe; check workspace_status(sections: ['overview']) and wait or stop it first.",
        true
    ],
    PROBE_TARGET_MISMATCH: [
        "user_decision",
        "Target identity differs from the bound board; verify physical hardware or call probe_select(rebindTarget: true).",
        false
    ],
    TARGET_IDENTITY_ALL_ZERO: [
        "target_connection",
        "Read all-zero IDCODE/UID; target may be unpowered, in low-power sleep/WFI, or miswired. Check power/reset and retry chip_read.",
        true
    ],
    PROBE_DRIVER_UNSUPPORTED: [
        "probe_driver",
        "Probe USB driver is incompatible with the selected backend; switch driver in the host UI or change backend.",
        false
    ],
    TARGET_NOT_CONNECTED: [
        "target_connection",
        "Probe is reachable but target MCU did not respond; check target power, SWD/JTAG wiring, and target config.",
        true
    ],
    TARGET_UNPOWERED: [
        "target_connection",
        "Target voltage is missing or too low; check board power and VCC/GND connections.",
        true
    ],
    CHIP_NOT_READ: ["target_connection", "Call chip_read once before issuing target_control.", true],
    CHIP_INFO_STALE: ["target_connection", "Probe or target configuration changed; re-run chip_read first.", true],

    // --- Flash & write safety ---
    FLASH_CONFIRMATION_REQUIRED: [
        "confirmation",
        "Explicit flash confirmation is required; run flash_program first, then debug_control(action: 'attach').",
        false
    ],
    FLASH_CONFIRMATION_INVALID: [
        "user_decision",
        "Confirmation expired, consumed, or inputs/target changed; request a new confirmation plan.",
        false
    ],
    ELF_TARGET_MISMATCH: [
        "firmware",
        "Workspace ELF digest differs from target firmware; flash the current ELF or switch to the matching ELF.",
        false
    ],
    ELF_CHANGED_DURING_FLASH_CONFIRMATION: [
        "firmware",
        "ELF changed after approval; re-run flash_plan/flash_program to confirm the new image.",
        false
    ],
    WRITE_VERIFY_FAILED: [
        "verification",
        "Readback after write did not match; inspect target state before retrying.",
        false
    ],
    PERIPHERAL_WRITE_VERIFY_FAILED: [
        "verification",
        "Register readback after write did not match; inspect register state before retrying.",
        false
    ],
    DEPLOYMENT_UNVERIFIED: [
        "firmware",
        "Multi-image deployment verification failed or was incomplete; verify with flash_verify or chip_read.",
        false
    ],

    // --- Debug, RTOS, RTT, history & SVD ---
    DEBUG_SESSION_NOT_ACTIVE: [
        "debug_state",
        "Start or attach a debug session via debug_control before inspecting.",
        true
    ],
    DEBUG_SESSION_CONFLICT: [
        "resource_conflict",
        "Multiple debug sessions active; select one with workspace_config(debugSession) or stop extras.",
        true
    ],
    TARGET_NOT_PAUSED: ["debug_state", "Pause the target with debug_control(action: 'pause') first.", true],
    DEBUG_THREAD_NOT_CURRENT: [
        "debug_state",
        "Cannot step a blocked RTOS thread; step the active CPU thread or set a breakpoint and continue.",
        false
    ],
    DEBUG_INSPECTION_STALE: [
        "debug_state",
        "Target execution or session changed; refresh handles via debug_inspect.",
        true
    ],
    NO_WATCH_VARIABLES: [
        "configuration",
        "Add at least one variable with watch_update before starting continuous sampling.",
        false
    ],
    HISTORY_CURSOR_STALE: [
        "state",
        "Chart archive changed or cursor expired; restart chart_history_query without cursor.",
        true
    ],
    RESULT_CURSOR_STALE: ["state", "Result snapshot expired or mismatched; re-run the original tool call.", true],
    RTT_WAIT_LIMIT_EXCEEDED: [
        "resource_conflict",
        "Too many concurrent rtt_read waiters on this channel; wait for pending reads to finish.",
        true
    ],
    SVD_CANDIDATE_AMBIGUOUS: [
        "user_decision",
        "Multiple official SVD candidates matched; pass an explicit device name from details.",
        false
    ],
    SVD_LICENSE_REQUIRED: [
        "user_decision",
        "Official CMSIS-Pack requires explicit license acceptance; show details to the user and pass acceptLicense: true.",
        false
    ],
    CUBEMX_OPERATION_INTERRUPTED: [
        "state",
        "Previous CubeMX job was interrupted by host restart; inspect cubemx_inspect(mode: 'status') before retrying.",
        false
    ]
});

module.exports = { DIAGNOSTICS };
