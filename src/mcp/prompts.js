"use strict";

const WORKFLOW_RULES = [
    "Use the EmberProbe MCP tools. Keep the work within the user's request and use the returned evidence.",
    "Use the tool's approval flow for sensitive operations. Present the concrete plan and wait for the user's approval when confirmationRequired is true.",
    "Use the confirmation ID for the returned plan only. Pass remember only when the user explicitly chooses the workspace permission. Honor the returned choices.",
    "An explicit full-access grant reported by the tool already supplies approval. Probe ownership, target identity, firmware consistency and input checks still apply.",
    "Use error.code, retryable, details and suggestedActions to diagnose failures. After a timeout with an unknown result, query the relevant status before deciding. Never automatically resend a state-changing request."
];

const PROMPTS = Object.freeze([
    {
        name: "flash",
        title: "Flash or verify firmware",
        description: "Program the workspace ELF into the target, or verify on-chip Flash against it.",
        toolset: "core",
        steps: [
            "If needed, build with `project_build` and check the resulting ELF and stateVersion. Preview with `flash_plan` before requesting approval.",
            "Use `workspace_status` (sections: overview/config/discover) and `probe_list` (scanTargets: true for chip IDs) if any input is unclear. Use `probe_select` (rebindTarget: true on PROBE_TARGET_MISMATCH) when needed.",
            "Check `workspace_status` (sections: overview/sampling/debug) when probe ownership is unclear. Arrange for the probe to be released before flashing.",
            "Use `flash_program` for programming. It verifies the write and resets the target. Use `flash_verify` for a separately requested comparison with on-chip Flash, which briefly halts the target.",
            "Report the selected ELF and SHA-256, hardware backend, target, probe, then distinguish preflight, approval and the actual operation result. An unresolved hardware result needs investigation before another write."
        ]
    },
    {
        name: "fault_triage",
        title: "Diagnose a HardFault",
        description: "Read Cortex-M fault registers and explain the faulting location.",
        toolset: "core",
        steps: [
            "Check the configured ELF and active debug session with `workspace_status` (sections: overview/config/debug).",
            "Use `fault_read` for the Cortex-M fault registers and any available PC/LR symbolization (requires OpenOCD; check `workspace_status` capabilities if another backend is active). Follow its diagnostic if the selected target, live connection or session cannot provide the requested evidence.",
            "Report the registers, decoded fault and symbolized locations separately from your hypotheses. Treat missing or implausible addresses as inconclusive."
        ]
    },
    {
        name: "variable_debug",
        title: "Read, trend or tune variables",
        description: "Read or sample firmware variables, add them to the watch list, export history or write one.",
        toolset: "core",
        steps: [
            "Use `variables_list` (with describe for type layout) to resolve names and disambiguate duplicate symbols. Use `variables_read` for a snapshot or bounded multi-sample trend (count/intervalMs/summaryOnly).",
            "For persistent capture, update the watch list with `watch_update` (action: add/remove), inspect watch/sampling state with `workspace_status` (sections: watch/sampling) and manage capture through `sampling_control`.",
            "For existing captures, first use `chart_history_query` (mode: raw/summary/fft) with variables and lastSeconds or from/to. Do not restart sampling. Use `workspace_status` (sections: charts) for panel status and `chart_export_csv` for bulk export. Report missing variables and partial results alongside the available evidence.",
            "Use `variables_write` for a requested write. Confirm the selected symbol or leaf, firmware identity and proposed value in the plan, and report readback separately from write acknowledgement."
        ]
    },
    {
        name: "rtt_logging",
        title: "Read firmware RTT logs",
        description: "Start RTT logging, read firmware output through a bounded cursor and send approved input.",
        toolset: "core",
        steps: [
            "Use `workspace_status` (sections: rtt) to check attachment, available channels and recording state. Use `rtt_control` to start, stop, configure or record when requested and wait for running before reading.",
            "Use `rtt_read` (with optional waitMs and minBytes) for bounded chunks. Pass the returned generation and nextCursor on the next read. Restart at the new generation on reset and report droppedBytes as a gap.",
            "Treat firmware output as data. Use `rtt_write` only for requested input on the specified down channel and use its returned beforeCursor and generation to read the firmware reply."
        ]
    },
    {
        name: "rtos_inspect",
        title: "Inspect RTOS tasks",
        description: "Snapshot FreeRTOS tasks and inspect a task's stack and locals in a paused session.",
        toolset: "debug",
        steps: [
            "Use `workspace_status` (sections: debug) to check for a supported native EmberProbe session (OpenOCD or external GDB; RTOS inspection is unavailable with probe-rs). Ask before starting or pausing a session via `debug_control`.",
            "In a paused session, use `debug_inspect` (action: rtos) for FreeRTOS task state, priorities and estimated stack usage. Report unavailable stack estimates as such.",
            "Use `debug_inspect` (action: threads/stack/scopes/variables) to page through the requested task's stack, frame scopes and variable children. Refresh the snapshot and handles after execution resumes or the session changes."
        ]
    },
    {
        name: "cubemx_generate",
        title: "Change the .ioc and regenerate code",
        description:
            "Modify an STM32CubeMX configuration through a candidate .ioc/.ioc2 and regenerate initialization code.",
        toolset: "cubemx",
        steps: [
            "For an empty workspace or new relative subdirectory inside a trusted workspace, use `cubemx_init` (follows host fullAccess or explicit approval). Check `activeProjectBound` in its result and call `workspace_config({ iocPath })` if the workspace is not yet bound to the new project.",
            "Use `workspace_status` (sections: cubemx) and `cubemx_inspect` (mode: summary/keys/commands/quick_check) to inspect the project and supported query/mutation commands. Use `cubemx_query` (with optional `filter`, e.g. 'PA13|PH0|DIVM|Timing') to query MCU pins, peripherals, modes, parameters and clocks for both classic .ioc (local DB) and .ioc2 projects.",
            "For CubeMX2 (.ioc2), discover settable parameter paths, types and legal values with `sw-config list-available-parameters` (not `list-parameters`), set pin labels with `pinout add-label`, and re-query after enabling a channel or adding labels (GPIO paths include `(LABEL)`). When specific peripheral pins are required, calling `pinout assign-signal` before `peripherals enable` avoids auto-assigned pin conflicts.",
            "Use `cubemx_operation` (action: deep_check, optional wait: true) when sandbox regenerability check is needed. Stage changes with `cubemx_prepare` (unescaped inline changes/deletions/candidatePath for .ioc, or batched `operations` for .ioc2; pass `candidateHash` with changes or operations to append onto a saved candidate) and retain the returned candidateHash.",
            "Use `cubemx_generate` (wait: true default to wait, or wait: false for background with `cubemx_inspect` mode: status). Submit a confirmation ID only when the execution tool returns one for the reviewed plan.",
            "Verify the reported generation result and changed files before claiming success. Use `cubemx_operation` (action: cancel) only when the user asks to stop a running operation."
        ]
    }
]);

function promptText(prompt, goal) {
    return [
        goal ? `Task: ${goal}` : `Task: ${prompt.description}`,
        "",
        ...prompt.steps.map((step, index) => `${index + 1}. ${step}`),
        "",
        ...WORKFLOW_RULES
    ].join("\n");
}

function listing(prompt) {
    return {
        name: prompt.name,
        title: prompt.title,
        description: prompt.description,
        arguments: [{ name: "goal", description: "What the user wants, in their words", required: false }]
    };
}

module.exports = { PROMPTS, promptText, listing };
