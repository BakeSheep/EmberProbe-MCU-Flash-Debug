"use strict";

const assert = require("assert");
const { scenario } = require("./helpers/scenario");
const { render } = require("./helpers/render-webview");
const { getModernWebviewContent } = require("../src/modernView");
const { CLIENTS } = require("../src/services/mcpClientConfig");
const { ICONS: MCP_CLIENT_ICONS } = require("../src/webview/sidebar/mcpClientIcons");

const configured = { elf: "app.elf", debugger: "interface/stlink.cfg", mcu: "stm32f4x.cfg" };

scenario("Sidebar badges and controls stay centred without nudging titles or clipping wrapped actions", () => {
    const view = render(getModernWebviewContent(configured, "en"), {}, { keepStyles: true });
    try {
        const style = (selector) => view.window.getComputedStyle(view.document.querySelector(selector));
        for (const label of [".config-title", ".build-version", ".config-card > summary > .tag"]) {
            assert.strictEqual(style(label).transform, "none", label);
        }
        for (const button of [".action", "#langToggle", "#chipRead", ".config-card > summary > .tag"]) {
            assert.strictEqual(style(button).alignItems, "center", button);
            assert.strictEqual(style(button).justifyContent, "center", button);
        }
        assert.strictEqual(style(".attach-debug").height, "auto");
        assert.strictEqual(style(".svd-config-row").flexWrap, "wrap");
        for (const [input, action] of [
            ["#varSearch", "#varUserOnly"],
            ["#peripheralFilter", "#peripheralFormat"],
            ["#rtosFilter", "#rtosRefresh"]
        ]) {
            assert.strictEqual(style(input).height, style(action).height, input);
        }
    } finally {
        view.close();
    }
});

scenario("Show installed CubeMX versions inline and mismatched requirements in the configuration notice", () => {
    for (const [state, versions] of [
        ["version-mismatch", ["1.11.0"]],
        ["version-mismatch", ["1.13.0", "1.11.0"]],
        ["missing", []],
        ["unknown", []],
        ["installed", ["1.12.1", "1.13.0"]]
    ]) {
        const required = "1.12.1";
        const page = render(
            getModernWebviewContent(
                {
                    ...configured,
                    cubemxStatus: "CubeMX 已就绪",
                    cubemxFirmware: { family: "H7", requiredVersion: required, versions, state }
                },
                "zh"
            ),
            {},
            { keepStyles: true }
        );
        try {
            const row = page.document.querySelector(".cubemx-config-row");
            assert.strictEqual(row.parentElement, page.document.querySelector("#otherConfig > .tree"));
            assert.strictEqual(row.previousElementSibling.dataset.command, "mcu-vscode.selectIoc");
            assert.strictEqual(row.querySelector(".cubemx-firmware-label").textContent, "CubeMX / 固件包");
            assert.strictEqual(row.querySelector(".cubemx-package-name").textContent, "STM32Cube H7");
            assert.strictEqual(row.querySelector(".cubemx-current-version").textContent, versions.join(", ") || "—");
            assert.ok(!row.textContent.includes("需求") && !row.textContent.includes("已就绪"));
            assert.strictEqual(row.querySelector("details, select"), null);
            assert.strictEqual(row.querySelectorAll("button").length, 1);
            assert.strictEqual(row.querySelector(".tag").textContent, "可选");

            const notice = page.document.querySelector('[data-notice-id="cubemx-firmware"]');
            if (state === "version-mismatch") {
                assert.strictEqual(notice.closest("details").id, "otherConfig");
                assert.ok(page.document.getElementById("noticeConfig").hidden);
                assert.ok(notice.classList.contains("notice--warning"));
                assert.strictEqual(notice.querySelector(".notice-title").textContent, "固件包版本不匹配");
                assert.strictEqual(
                    notice.querySelector("li").textContent,
                    `STM32Cube H7 需要 ${required}，已安装 ${versions.join(", ")}。`
                );
            } else assert.strictEqual(notice, null);

            const refresh = row.querySelector(".cubemx-refresh");
            assert.strictEqual(page.window.getComputedStyle(refresh).borderRadius, "4px");
            refresh.click();
            assert.strictEqual(page.messages.at(-1).cmd, "mcu-vscode.refreshCubeMxFirmware");
            page.send({ type: "setLang", lang: "en" });
            assert.strictEqual(refresh.title, "Recheck firmware");
            assert.strictEqual(
                page.document.getElementById(refresh.getAttribute("aria-labelledby")).textContent,
                "Recheck firmware"
            );
            assert.strictEqual(row.querySelector(".tag").textContent, "Optional");
            if (notice) {
                assert.strictEqual(
                    page.document.querySelector("#noticeFirmware li").textContent,
                    `STM32Cube H7 requires ${required}. Installed versions ${versions.join(", ")}.`
                );
            }
            page.assertHealthy();
        } finally {
            page.close();
        }
    }
});

scenario("Keep tool failures visible without repeating successful CubeMX detection", () => {
    for (const [status, error, expected] of [
        ["CubeMX 已就绪", "", ""],
        ["CubeMX is ready", "", ""],
        ["已找到 CubeMX2 安装", "", ""],
        ["未找到 CubeMX", "", "未找到 CubeMX"],
        ["CubeMX 已就绪", '<invalid path>"', "固件包待确认"]
    ]) {
        const page = render(getModernWebviewContent({ cubemxStatus: status, cubemxFirmwareError: error }, "zh"));
        try {
            const message = page.document.querySelector(".cubemx-status");
            assert.strictEqual(message.textContent, expected);
            if (error) assert.strictEqual(message.title, error);
            assert.strictEqual(page.document.querySelector('[data-command="mcu-vscode.installCubeMxFirmware"]'), null);
            page.assertHealthy();
        } finally {
            page.close();
        }
    }
});

scenario("List all installed CubeMX2 pack versions and warn only for incompatible packs", () => {
    const packs = [
        { name: "stm32c5xx_dfp", requiredVersion: "^2.1.0", versions: ["2.0.0"], state: "version-mismatch" },
        { name: "cmsis", requiredVersion: "6.0.0", versions: ["6.0.0"], state: "installed" },
        { name: "hal", requiredVersion: "1.0.0", versions: ["1.1.0"], state: "version-mismatch" },
        { name: "conditional", requiredVersion: "${VERSION}", versions: ["2.0.0"], state: "unknown" }
    ];
    const page = render(getModernWebviewContent({ cubemxFirmware: { generator: "cubemx2", packs } }, "en"));
    try {
        const row = page.document.querySelector(".cubemx-config-row");
        assert.strictEqual(row.querySelector(".cubemx-firmware-label").textContent, "CubeMX2 / Packs");
        assert.strictEqual(row.querySelector("details, select"), null);
        assert.deepStrictEqual(
            Array.from(row.querySelectorAll(".cubemx-package-name"), (name) => name.textContent),
            packs.map(({ name }) => name)
        );
        assert.deepStrictEqual(
            Array.from(row.querySelectorAll(".cubemx-current-version"), (version) => version.textContent),
            packs.map(({ versions }) => versions.join(", "))
        );
        assert.deepStrictEqual(
            Array.from(page.document.querySelectorAll("#noticeFirmware li"), (item) => item.textContent),
            [
                "stm32c5xx_dfp requires ^2.1.0. Installed versions 2.0.0.",
                "hal requires 1.0.0. Installed versions 1.1.0."
            ]
        );
        page.assertHealthy();
    } finally {
        page.close();
    }
});

scenario("MCU configuration puts hardware backend first under manual config with unique Codicon icons", () => {
    const view = render(
        getModernWebviewContent({ ...configured, backend: "probe-rs", probeRsChip: "STM32C593RGT6" }, "zh")
    );
    try {
        view.assertHealthy();
        const row = (command) =>
            view.document.querySelector(`#mcuConfigSection [data-command="mcu-vscode.${command}"]`);
        const treeChildren = Array.from(view.document.querySelector("#mcuConfigSection > .tree").children);
        assert.equal(treeChildren[0].dataset.command, "mcu-vscode.autoDetect");
        assert.ok(treeChildren[1].classList.contains("tree-divider"));
        assert.equal(treeChildren[2].dataset.command, "mcu-vscode.selectBackend");
        const mcuIcons = Array.from(
            view.document.querySelectorAll("#mcuConfigSection svg.codicon-svg"),
            (icon) => icon.innerHTML
        );
        assert.equal(mcuIcons.length, 9);
        assert.equal(new Set(mcuIcons).size, 9, "Every MCU configuration item must use a distinct Codicon");
        assert.equal(row("selectBackend").querySelector("small").textContent, "probe-rs");
        assert.equal(row("selectProbeRsChip").querySelector("small").textContent, "STM32C593RGT6");
        assert.equal(row("selectProbeRsChip").hidden, false);
        assert.equal(row("selectMcuCore").hidden, true);
        assert.equal(view.document.getElementById("mcuConfigSummary").textContent, "STM32C593RGT6 · ST-Link");
        row("selectProbeRsChip").click();
        assert.ok(view.messages.some((message) => message.cmd === "mcu-vscode.selectProbeRsChip"));
        row("selectBackend").click();
        assert.ok(view.messages.some((message) => message.cmd === "mcu-vscode.selectBackend"));
        view.send({ type: "setLang", lang: "en" });
        assert.ok(row("selectProbeRsChip").textContent.includes("probe-rs MCU model"));
        // OpenOCD notices must not appear while probe-rs is selected.
        view.send({ type: "openocdStatus", state: "missing", key: "oc.errNotFoundPath" });
        assert.equal(view.document.getElementById("noticeGlobal").hidden, true);
    } finally {
        view.close();
    }
    const openocd = render(getModernWebviewContent({ ...configured, backend: "openocd" }, "en"));
    try {
        openocd.assertHealthy();
        const row = (command) =>
            openocd.document.querySelector(`#mcuConfigSection [data-command="mcu-vscode.${command}"]`);
        assert.equal(row("selectMcuCore").hidden, false);
        assert.equal(row("selectProbeRsChip").hidden, true);
        openocd.send({ type: "openocdStatus", state: "missing", key: "oc.errNotFoundPath" });
        assert.equal(openocd.document.getElementById("noticeGlobal").hidden, false);
        openocd.send({
            type: "backendStatus",
            backend: "probe-rs",
            displayName: "probe-rs",
            usesLegacyHealthChannel: false,
            configFields: [
                {
                    id: "probeRsChip",
                    labelKey: "native.chip",
                    value: "STM32H750VB",
                    required: true,
                    selectCommand: "mcu-vscode.selectProbeRsChip"
                }
            ],
            chip: "STM32H750VB"
        });
        assert.equal(row("selectMcuCore").hidden, true);
        assert.equal(row("selectProbeRsChip").hidden, false);
        assert.equal(openocd.document.getElementById("noticeGlobal").hidden, true);
    } finally {
        openocd.close();
    }
    const missing = render(getModernWebviewContent({ ...configured, backend: "probe-rs" }, "en"));
    try {
        missing.assertHealthy();
        assert.equal(missing.document.getElementById("mcuConfigSummary").textContent, "");
    } finally {
        missing.close();
    }
});

scenario("A backend settings notification updates the chip row and summary in place", () => {
    const page = render(getModernWebviewContent(configured, "en"));
    try {
        const chip = page.document.querySelector('[data-command="mcu-vscode.selectProbeRsChip"] .row-copy > small');
        const summary = page.document.getElementById("mcuConfigSummary");
        const probeRsFields = (chip) => [
            {
                id: "probeRsChip",
                labelKey: "native.chip",
                value: chip,
                required: true,
                selectCommand: "mcu-vscode.selectProbeRsChip"
            }
        ];
        page.send({
            type: "probeOperationStatus",
            backend: {
                backend: "probe-rs",
                displayName: "probe-rs",
                configFields: probeRsFields("STM32F407VGTx"),
                chip: "STM32F407VGTx",
                pending: false
            },
            operations: {}
        });
        assert.equal(chip.textContent, "STM32F407VGTx");
        assert.match(summary.textContent, /STM32F407VGTx/);
        page.send({
            type: "backendStatus",
            backend: "probe-rs",
            displayName: "probe-rs",
            configFields: probeRsFields(""),
            chip: "",
            pending: false
        });
        assert.equal(chip.dataset.i18n, "common.notSelected");
        assert.equal(summary.textContent, "");
        page.assertHealthy();
    } finally {
        page.close();
    }
});

scenario("Explain unavailable hardware actions and offer a switch when the probe is idle", () => {
    const page = render(getModernWebviewContent(configured, "zh"));
    try {
        const status = {
            type: "backendStatus",
            backend: "probe-rs",
            capabilities: { flash: { state: "unsupported", reason: "backend.flash", action: "switchToOpenOcd" } }
        };
        page.send(status);
        const download = page.document.querySelector('[data-command="mcu-vscode.download"]');
        const noticeId = download.getAttribute("aria-describedby");
        const card = () => page.document.getElementById(noticeId);
        assert.match(card().textContent, /暂不支持烧录/);
        assert.equal(card().parentElement.id, "noticeFlash");
        assert.ok(card().matches(".notice"));
        const messageCount = page.messages.length;
        download.click();
        assert.equal(page.messages.length, messageCount);
        card().querySelector(".notice-action").click();
        assert.equal(page.messages.at(-1).cmd, "mcu-vscode.switchToOpenOcd");
        page.send({ type: "probeOperationStatus", operations: { liveWatch: true }, backend: status });
        assert.equal(card().querySelector(".notice-action").disabled, true);
        page.send({ type: "setLang", lang: "en" });
        assert.match(card().textContent, /Flashing is unavailable/);
        page.send({ type: "backendStatus", backend: "openocd", unavailable: {} });
        assert.equal(card(), null);
        assert.equal(download.hasAttribute("aria-disabled"), false);
        page.assertHealthy();
    } finally {
        page.close();
    }
});

scenario("Explain blocked sampling in the sidebar and keep its stop control available during a backend switch", () => {
    const page = render(getModernWebviewContent(configured, "en"));
    try {
        const toggle = page.document.getElementById("liveToggle");
        const status = { type: "backendStatus", backend: "probe-rs" };
        for (const [reason, action] of [
            ["native.chipRequired", "selectChip"],
            ["backend.helperUnavailable", "installHelper"]
        ]) {
            page.send({ ...status, capabilities: { sampling: { state: "blocked", reason, action } } });
            const card = page.document.getElementById(toggle.getAttribute("aria-describedby"));
            assert.ok(card?.matches("#noticeConfig .notice"));
            const before = page.messages.length;
            toggle.click();
            assert.equal(page.messages.length, before);
        }
        page.send({
            ...status,
            pending: true,
            capabilities: {
                sampling: { state: "blocked", reason: "backend.switchPending", action: "stopProbeSession" }
            }
        });
        assert.equal(toggle.hasAttribute("aria-disabled"), false);
        toggle.click();
        assert.equal(page.messages.at(-1).type, "liveToggle");
        page.send({ ...status, pending: false, capabilities: { sampling: { state: "available" } } });
        assert.equal(page.document.getElementById("noticeConfig").hidden, true);
        page.assertHealthy();
    } finally {
        page.close();
    }
});

scenario("Keep probe-rs detection available and consolidate capability cards in their feature sections", () => {
    const page = render(getModernWebviewContent(configured, "en"));
    try {
        const blocked = { state: "blocked", reason: "native.chipRequired", action: "selectChip" };
        const autoDetect = page.document.querySelector(".auto-row");
        page.send({
            type: "backendStatus",
            backend: "probe-rs",
            displayName: "probe-rs",
            autoDetectDescriptionKey: "sb.autoDetectProbeRsDesc",
            usesLegacyHealthChannel: false,
            configFields: [
                {
                    id: "probeRsChip",
                    labelKey: "native.chip",
                    value: "",
                    required: true,
                    selectCommand: "mcu-vscode.selectProbeRsChip"
                }
            ],
            capabilities: {
                autoDetect: { state: "available" },
                flash: blocked,
                debug: blocked,
                chip: blocked,
                sampling: blocked,
                peripherals: blocked,
                rtt: blocked,
                rtos: { state: "unsupported", reason: "backend.rtos", action: "switchToOpenOcd" },
                dataBreakpoints: { state: "unsupported", reason: "backend.dataBreakpoints", action: "switchToOpenOcd" }
            }
        });
        assert.equal(autoDetect.getAttribute("aria-disabled"), null);
        assert.match(autoDetect.textContent, /CubeMX project/);
        autoDetect.click();
        assert.equal(page.messages.at(-1).cmd, "mcu-vscode.autoDetect");
        assert.equal(page.document.querySelector(".backend-hint"), null);
        assert.equal(page.document.querySelectorAll("#noticeConfig > .notice").length, 1);
        assert.match(page.document.querySelector("#noticeRtos > .notice").textContent, /RTOS task inspection/);
        assert.equal(page.document.getElementById("noticeLive").hidden, true);
        page.send({
            type: "notice",
            area: "config",
            id: "mcu-vscode.autoDetect",
            notice: {
                level: "warning",
                key: "native.detectNoMatch",
                params: { model: "STM32C593RET6", project: "example.ioc2" },
                actions: [{ label: { key: "native.pickChip" }, command: "mcu-vscode.selectProbeRsChip" }]
            }
        });
        const result = page.document.querySelector("#noticeConfig .notice--warning");
        assert.match(result.textContent, /STM32C593RET6 in example\.ioc2/);
        result.querySelector(".notice-action").click();
        assert.equal(page.messages.at(-1).cmd, "mcu-vscode.selectProbeRsChip");

        // probe-rs hides the RTOS pause hint and omits target-state controls/banner in chip info.
        assert.equal(page.document.getElementById("rtosStatus").textContent.trim(), "");
        page.send({
            type: "rtosDebugStatus",
            state: "paused",
            sessionId: "native",
            stopEpoch: 1,
            supported: false,
            backendUnsupported: true
        });
        assert.equal(
            page.messages.some((message) => message.type === "rtosRefresh"),
            false
        );

        page.send({
            type: "chipInfo",
            info: {
                backend: "probe-rs",
                core: "Cortex-M7",
                targetState: "running",
                omitTargetState: true,
                targetLabelKey: "chip.configuredModel",
                titleFallbackField: "deviceId",
                capabilities: { targetControl: false }
            }
        });
        assert.equal(page.document.querySelector(".chip-state-stat"), null);
        assert.equal(page.document.querySelector('[data-chip-action="pause"]'), null);
        assert.equal(page.document.getElementById("native-chip-controls"), null);
        assert.equal(page.document.querySelector(".backend-hint"), null);
        page.send({ type: "chipInfo", info: { core: "Cortex-M7", targetState: "running" } });
        assert.ok(page.document.querySelector(".chip-state-stat"));
        assert.ok(page.document.querySelector('[data-chip-action="pause"]'));
        assert.equal(page.document.getElementById("native-chip-controls"), null);
        page.assertHealthy();
    } finally {
        page.close();
    }
});

scenario("Keep CubeMX executable paths in machine-wide User settings rather than the sidebar", () => {
    const properties = Object.assign(
        {},
        ...require("../package.json").contributes.configuration.map((group) => group.properties)
    );
    for (const key of ["emberprobe.cubemxPath", "emberprobe.cubemx2Path"]) {
        assert.strictEqual(properties[key].scope, "machine");
        assert.strictEqual(properties[key].type, "string");
        assert.strictEqual(properties[key].default, "");
    }
    const sidebar = render(getModernWebviewContent(configured, "zh"));
    try {
        sidebar.assertHealthy();
        assert.strictEqual(sidebar.document.querySelector('[data-command="mcu-vscode.selectCubeMx"]'), null);
        assert.strictEqual(sidebar.document.querySelector('[data-command="mcu-vscode.selectCubeMx2"]'), null);
        assert.ok(sidebar.document.querySelector('#otherConfig [data-command="mcu-vscode.selectIoc"]'));
    } finally {
        sidebar.close();
    }
});

// MCU configuration is a folded card above flash/debug whose row names the chip family and probe.
let view = render(getModernWebviewContent(configured, "zh"), {}, { keepStyles: true });
try {
    view.assertHealthy();
    const doc = view.document;
    const config = doc.getElementById("mcuConfigSection");
    assert.strictEqual(config.nextElementSibling.id, "agentConfigSection");
    assert.strictEqual(config.nextElementSibling.nextElementSibling.id, "flashDebugSection");
    assert.strictEqual(config.previousElementSibling.id, "kittyLinkSection");
    assert.strictEqual(config.previousElementSibling.previousElementSibling.id, "probeConfig");
    assert.strictEqual(config.previousElementSibling.previousElementSibling.previousElementSibling.id, "noticeGlobal");
    assert.strictEqual(config.open, false, "the configuration card is folded on first use");
    const summary = doc.getElementById("mcuConfigSummary");
    assert.strictEqual(summary.textContent, "STM32F4x · ST-Link");
    assert.strictEqual(config.querySelector("summary .config-title").textContent, "MCU 配置");
    view.send({ type: "setLang", lang: "en" });
    assert.strictEqual(config.querySelector("summary .config-title").textContent, "MCU Configuration");
    assert.strictEqual(summary.textContent, "STM32F4x · ST-Link", "a language change keeps the summary");
    view.send({ type: "debuggerConfig", debugger: "jlink.cfg" });
    assert.strictEqual(summary.textContent, "STM32F4x · J-Link");
    view.send({ type: "debuggerConfig", debugger: "" });
    assert.strictEqual(summary.textContent, "", "an incomplete configuration names nothing");

    // Agent integrations have their own peer card and fold independently of MCU configuration.
    const agents = doc.getElementById("agentConfigSection");
    assert.strictEqual(agents.open, false);
    assert.strictEqual(agents.parentElement, config.parentElement);
    assert.strictEqual(doc.getElementById("agentWorkspaceAccess").closest("details"), agents);
    assert.strictEqual(doc.getElementById("skillStatus"), null);
    const optional = agents.querySelector(":scope > summary > .tag");
    assert.strictEqual(optional.textContent, "Optional");
    assert.strictEqual(view.window.getComputedStyle(optional).borderRadius, "4px");
    // MCP clients sit in their own dropdown, folded until asked for.
    const mcpMenu = doc.getElementById("mcpClientsSection");
    assert.strictEqual(mcpMenu.parentElement.closest("details"), agents);
    assert.strictEqual(mcpMenu.open, false);
    const mcpList = doc.getElementById("mcpClientList");
    assert.strictEqual(mcpList.closest("details"), mcpMenu);
    const mcpListStyle = view.window.getComputedStyle(mcpList);
    assert.strictEqual(mcpListStyle.overflowY, "auto");
    assert.strictEqual(mcpListStyle.overflowX, "hidden");
    assert.match(mcpListStyle.maxHeight, /220px/);
    const mcpLabel = doc.getElementById("mcpLabel");
    const checkMcpConnection = doc.getElementById("mcpCheckConnection");
    const mcpNotice = () => doc.querySelector('[data-notice-id="mcp-connection"]');
    assert.strictEqual(mcpLabel.textContent, "MCP server");
    assert.strictEqual(mcpLabel.nextElementSibling, checkMcpConnection);
    assert.ok(checkMcpConnection.querySelector("svg"));
    assert.strictEqual(checkMcpConnection.title, "Recheck MCP connection");
    checkMcpConnection.click();
    assert.strictEqual(mcpMenu.open, true, "refresh reveals the connection status inside the server section");
    assert.deepStrictEqual(view.messages.at(-1), { type: "checkMcpConnection" });
    assert.strictEqual(checkMcpConnection.disabled, true);
    assert.strictEqual(mcpNotice().closest("details"), mcpMenu);
    assert.strictEqual(mcpNotice().querySelector(".notice-text").textContent, "Checking…");
    view.send({ type: "mcpConnection", state: "connected", toolCount: 42 });
    assert.strictEqual(checkMcpConnection.disabled, false);
    assert.strictEqual(mcpNotice().querySelector(".notice-text").textContent, "MCP connected · 42 tools");
    assert.ok(view.messages.some((message) => message.type === "getMcpClients"));
    view.send({
        type: "mcpClients",
        busy: "",
        clients: [
            { client: "copilot", state: "builtin", actions: [], files: [] },
            { client: "claude", state: "installed", actions: ["uninstall"], files: ["/home/.claude.json"] },
            { client: "codex", state: "outdated", actions: ["upgrade", "uninstall"], files: ["/home/config.toml"] },
            { client: "gemini", state: "notInstalled", actions: ["install"], files: [] },
            { client: "json", state: "invalid", actions: ["copy"], files: [], error: "broken file" }
        ]
    });
    const client = (name) => agents.querySelector(`[data-client="${name}"]`);
    const actions = (name) => [...client(name).querySelectorAll("button")].map((button) => button.textContent);
    assert.deepStrictEqual(actions("claude"), ["Remove"]);
    assert.deepStrictEqual(actions("codex"), ["Upgrade", "Remove"]);
    assert.deepStrictEqual(actions("gemini"), ["Install"]);
    assert.strictEqual(client("claude").querySelector("small").textContent, "Installed");
    assert.strictEqual(client("claude").querySelector("small").title, "/home/.claude.json");
    assert.strictEqual(client("codex").querySelector("small").textContent, "Outdated");
    assert.strictEqual(client("copilot").querySelector("small").textContent, "Built in");
    assert.deepStrictEqual(actions("copilot"), []);
    assert.strictEqual(client("json").querySelector("small").title, "broken file");
    view.send({ type: "setLang", lang: "zh" });
    assert.deepStrictEqual(actions("codex"), ["升级", "移除"]);
    assert.strictEqual(checkMcpConnection.title, "重新检测 MCP 连通性");
    assert.strictEqual(mcpNotice().querySelector(".notice-text").textContent, "MCP 已连通 · 42 个工具");
    for (const [state, error] of [
        ["initialize", "无法启动或初始化 EmberProbe MCP 服务器。"],
        ["tools", "MCP 服务器未返回工具列表。"],
        ["timeout", "MCP 连通性检测超时。"]
    ]) {
        checkMcpConnection.click();
        view.send({ type: "mcpConnection", state });
        assert.strictEqual(checkMcpConnection.disabled, false);
        assert.strictEqual(mcpNotice().getAttribute("role"), "alert");
        assert.strictEqual(mcpNotice().querySelector(".notice-text").textContent, error);
    }
    checkMcpConnection.click();
    mcpMenu.open = false;
    view.send({ type: "mcpConnection", state: "connected", toolCount: 42 });
    assert.ok(mcpNotice().classList.contains("notice--success"));
    assert.strictEqual(mcpNotice().closest("details"), mcpMenu);
    assert.strictEqual(mcpMenu.open, false, "a completed check respects a subsequent collapse");
    client("codex").querySelector('[data-action="upgrade"]').click();
    assert.deepStrictEqual(view.messages.at(-1), { type: "mcpClientAction", client: "codex", action: "upgrade" });
    assert.ok(
        [...agents.querySelectorAll("#mcpClientList button")].every((button) => button.disabled),
        "one change runs at a time"
    );
    assert.strictEqual(config.open, false, "installing the MCP server needs no MCU configuration");
    mcpList.scrollTop = 96;
    view.send({
        type: "mcpClients",
        busy: "",
        clients: [
            { client: "copilot", state: "builtin", actions: [], files: [] },
            { client: "claude", state: "installed", actions: ["uninstall"], files: ["/home/.claude.json"] }
        ]
    });
    assert.strictEqual(mcpList.scrollTop, 96, "re-rendering client status keeps the list scroll position");
    view.send({ type: "mcpClients", clients: [], busy: "", error: "write failed" });
    assert.strictEqual(doc.getElementById("mcpClientError").textContent, "write failed");
    view.messages.length = 0;
    agents.open = true;
    agents.dispatchEvent(new view.window.Event("toggle"));
    assert.deepStrictEqual(view.messages.at(-1), { type: "getMcpClients" });
    view.messages.length = 0;
    view.window.dispatchEvent(new view.window.Event("focus"));
    assert.ok(view.messages.some((message) => message.type === "getMcpClients"));
    agents.open = false;
    view.messages.length = 0;
    view.window.dispatchEvent(new view.window.Event("focus"));
    assert.ok(!view.messages.some((message) => message.type === "getMcpClients"), "a folded card reads no files");

    // An operation that needs the configuration opens the card while it is incomplete.
    doc.querySelector('[data-command="mcu-vscode.download"]').click();
    assert.strictEqual(config.open, true);
    assert.strictEqual(view.getState().sections.mcuConfigSection, true);
} finally {
    view.close();
}

// A complete configuration stays folded when an operation runs.
view = render(getModernWebviewContent(configured, "en"));
try {
    view.document.querySelector('[data-command="mcu-vscode.download"]').click();
    assert.strictEqual(view.document.getElementById("mcuConfigSection").open, false);
} finally {
    view.close();
}

// The status line and the flash notices share one box; a notice takes the status line's place.
view = render(getModernWebviewContent({}, "en"));
try {
    const doc = view.document;
    const box = doc.querySelector("#flashDebugSection > .flash-notice-box");
    assert.ok(box.contains(doc.getElementById("statusText")));
    assert.ok(box.contains(doc.getElementById("noticeFlash")));
    view.send({ type: "initSuccess" });
    assert.strictEqual(doc.getElementById("statusText").textContent, "Extension service ready");
    assert.strictEqual(doc.getElementById("flashStatus").dataset.state, "ready");
    view.send({ type: "notice", area: "flash", id: "mcu-vscode.download", notice: { level: "info", busy: true } });
    assert.strictEqual(doc.getElementById("noticeFlash").hidden, false);
    view.send({ type: "noticeClear", area: "flash", id: "mcu-vscode.download" });
    assert.strictEqual(doc.getElementById("noticeFlash").hidden, true);
} finally {
    view.close();
}
scenario("Workspace access stays first, follows host state and can retry failed changes", () => {
    const page = render(getModernWebviewContent({}, "zh"));
    try {
        const doc = page.document;
        const control = doc.getElementById("agentWorkspaceAccess");
        const row = doc.querySelector("#agentConfigSection .agent-block > :first-child");
        assert.ok(row.contains(control));
        assert.strictEqual(row.nextElementSibling.id, "mcpClientsSection");
        assert.strictEqual(control.getAttribute("aria-labelledby"), "agentWorkspaceAccessLabel");
        assert.strictEqual(doc.getElementById("agentWorkspaceAccessLabel").textContent, "工作区 Agent 访问");
        assert.strictEqual(control.disabled, true, "wait for authoritative access and workspace availability");
        page.send({ type: "agentAccess", enabled: false });
        assert.strictEqual(control.disabled, true);
        page.send({ type: "agentPermissions", fullAccess: false, available: true });
        assert.strictEqual(control.disabled, false, "workspace access is available before configuring a client");
        control.click();
        assert.deepStrictEqual(page.messages.at(-1), {
            type: "executeCommand",
            cmd: "mcu-vscode.enableAgentAccess"
        });
        const count = page.messages.length;
        control.click();
        assert.strictEqual(page.messages.length, count, "ignore repeated clicks while saving");
        assert.strictEqual(control.getAttribute("aria-checked"), "false", "do not assume enabling succeeded");
        page.send({ type: "agentPermissions", fullAccess: false, available: true });
        assert.strictEqual(control.disabled, true, "permission refresh does not finish the access command");
        page.send({ type: "commandError", cmd: "mcu-vscode.enableAgentAccess" });
        assert.strictEqual(control.disabled, false, "failed changes can be retried");
        control.click();
        page.send({ type: "agentAccess", enabled: true });
        page.send({ type: "commandSuccess", cmd: "mcu-vscode.enableAgentAccess" });
        assert.strictEqual(control.getAttribute("aria-checked"), "true");
        assert.strictEqual(control.disabled, false);
        assert.strictEqual(doc.querySelector('#noticeGlobal [data-notice-id="agent-access"]'), null);
        control.click();
        assert.strictEqual(page.messages.at(-1).cmd, "mcu-vscode.disableAgentAccess");
        page.send({ type: "agentAccess", enabled: false });
        page.send({ type: "commandSuccess", cmd: "mcu-vscode.disableAgentAccess" });
        assert.strictEqual(control.getAttribute("aria-checked"), "false");
        page.send({ type: "agentAccess", enabled: true });
        assert.strictEqual(control.getAttribute("aria-checked"), "true", "show access enabled through MCP trust");
        page.send({ type: "agentPermissions", fullAccess: false, available: false });
        assert.strictEqual(control.disabled, true, "no access changes without an open, trusted workspace");
        page.send({ type: "setLang", lang: "en" });
        assert.strictEqual(doc.getElementById("agentWorkspaceAccessLabel").textContent, "Workspace Agent access");
        assert.strictEqual(control.getAttribute("aria-checked"), "true", "language changes preserve host state");
        page.assertHealthy();
    } finally {
        page.close();
    }
});
scenario("Offer workspace Skill cleanup in the global notice and clear it after removal", () => {
    const page = render(getModernWebviewContent({}, "zh"));
    try {
        const cmd = "mcu-vscode.removeLegacySkills";
        const notice = () => page.document.querySelector(`#noticeGlobal [data-notice-id="${cmd}"]`);
        page.send({
            type: "notice",
            area: "global",
            id: cmd,
            notice: {
                level: "warning",
                key: "agent.legacySkillsFound",
                dismissible: false,
                actions: [{ label: { key: "agent.legacySkillsRemove" }, command: cmd }]
            }
        });
        assert.strictEqual(
            notice().querySelector(".notice-text").textContent,
            "EmberProbe Agent Skills已不受支持，建议删除不受支持的Skills并换用MCP工具"
        );
        const action = notice().querySelector(".notice-action");
        assert.strictEqual(action.textContent, "删除");
        action.click();
        assert.deepStrictEqual(page.messages.at(-1), { type: "executeCommand", cmd });
        page.send({ type: "setLang", lang: "en" });
        assert.strictEqual(
            notice().querySelector(".notice-text").textContent,
            "EmberProbe Agent Skills are no longer supported. We recommend deleting them and switching to MCP tools."
        );
        assert.strictEqual(notice().querySelector(".notice-action").textContent, "Delete");
        page.send({ type: "noticeClear", area: "global", id: cmd });
        assert.strictEqual(notice(), null);
        page.assertHealthy();
    } finally {
        page.close();
    }
});
scenario("Full-access switch uses confirmed host state and reports failure without retaining a grant", () => {
    const page = render(getModernWebviewContent({}, "zh"));
    try {
        const control = page.document.getElementById("agentFullAccess");
        assert.strictEqual(control.disabled, true);
        assert.ok(page.messages.some((message) => message.type === "getAgentPermissions"));
        page.send({ type: "agentPermissions", fullAccess: false, available: true });
        control.click();
        assert.deepStrictEqual(page.messages.at(-1), { type: "setAgentFullAccess", enabled: true });
        assert.strictEqual(control.disabled, true);
        assert.strictEqual(control.getAttribute("aria-checked"), "false", "wait for the host to persist the grant");
        page.send({ type: "agentPermissions", fullAccess: true, available: true });
        assert.strictEqual(control.getAttribute("aria-checked"), "true");
        control.click();
        assert.deepStrictEqual(page.messages.at(-1), { type: "setAgentFullAccess", enabled: false });
        page.send({ type: "agentPermissions", fullAccess: false, available: true, error: "save failed" });
        assert.strictEqual(control.getAttribute("aria-checked"), "false");
        assert.strictEqual(control.disabled, false);
        assert.strictEqual(page.document.getElementById("agentPermissionError").textContent, "save failed");
        page.send({ type: "agentPermissions", fullAccess: false, available: false });
        assert.strictEqual(control.disabled, true);
        assert.strictEqual(page.document.getElementById("agentPermissionError").hidden, true);
        page.send({ type: "setLang", lang: "en" });
        assert.strictEqual(
            page.document.getElementById("agentFullAccessLabel").textContent,
            "Allow all Agent operations"
        );
        page.assertHealthy();
    } finally {
        page.close();
    }
});
scenario("MCP client rows render monochrome theme-colored vector icons for every supported client", () => {
    const allClients = ["copilot", ...CLIENTS];
    for (const id of allClients) {
        assert.ok(Object.hasOwn(MCP_CLIENT_ICONS, id), `missing vector icon definition for MCP client "${id}"`);
    }
    const page = render(getModernWebviewContent(configured, "en"), {}, { keepStyles: true });
    try {
        page.send({
            type: "mcpClients",
            busy: "",
            clients: [
                ...allClients.map((client, index) => ({
                    client,
                    state:
                        client === "copilot"
                            ? "builtin"
                            : client === "json"
                              ? "manual"
                              : index % 4 === 1
                                ? "installed"
                                : index % 4 === 2
                                  ? "outdated"
                                  : index % 4 === 3
                                    ? "invalid"
                                    : "notInstalled",
                    actions: client === "copilot" ? [] : [client === "json" ? "copy" : "install"],
                    files: []
                })),
                { client: "unknownClient", state: "notInstalled", actions: ["install"], files: [] }
            ]
        });
        for (const client of [...allClients, "unknownClient"]) {
            const row = page.document.querySelector(`#mcpClientList [data-client="${client}"]`);
            assert.ok(row, `row missing for ${client}`);
            const svg = row.querySelector(":scope > svg.mcp-client-icon");
            assert.ok(svg, `vector icon missing for ${client}`);
            assert.strictEqual(svg.nextElementSibling?.className, "row-copy");
            assert.strictEqual(svg.getAttribute("aria-hidden"), "true");
            assert.ok(svg.getAttribute("viewBox"));
            const paths = svg.querySelectorAll("path");
            assert.ok(paths.length >= 1, `vector icon must contain path geometry for ${client}`);
            for (const path of paths) assert.ok(path.getAttribute("d")?.trim().length > 5);
            // Icons must inherit extension theme colors rather than embedding official brand colors.
            assert.strictEqual(svg.getAttribute("fill"), "currentColor");
            assert.strictEqual(
                /#[0-9a-f]{3,8}|rgb\(|hsl\(|url\(|fill=|stroke=|style=/i.test(svg.innerHTML),
                false,
                `icon markup for ${client} must not embed hardcoded brand colors`
            );
            const iconStyle = page.window.getComputedStyle(svg);
            assert.strictEqual(iconStyle.width, "14px");
            assert.strictEqual(iconStyle.height, "14px");
            assert.strictEqual(row.querySelector(".mcp-client-name")?.id, `mcpClient-${client}`);
            const button = row.querySelector("button");
            if (button) assert.strictEqual(button.getAttribute("aria-describedby"), `mcpClient-${client}`);
        }
        page.assertHealthy();
    } finally {
        page.close();
    }
});

scenario(
    "Deployment status distinguishes pending, missing and overlapping profiles without relabeling the selector",
    () => {
        const page = render(getModernWebviewContent(configured, "zh"));
        try {
            const block = page.document.getElementById("bootloaderBlock");
            const bar = page.document.getElementById("deploymentBar");
            const profiles = ["internal-app", "internal-app-2"].map((id) => ({
                id,
                name: "片内 Bootloader + 应用",
                mode: "internal",
                hasBootloader: true,
                appFile: "app.elf"
            }));
            const pending = {
                type: "deploymentState",
                trustedWorkspace: true,
                enabled: true,
                activeProfileId: "",
                activeMode: "external",
                profiles
            };
            page.send(pending);
            assert.strictEqual(block.querySelector("#deploymentEnabledToggle").getAttribute("aria-checked"), "true");
            assert.ok(block.querySelector('[data-dep-action="wizardExternal"]'));
            const flash = page.document.getElementById("noticeFlash");
            assert.match(flash.querySelector('[data-notice-id="deployment-state"]').textContent, /已阻止烧录/);
            assert.doesNotMatch(block.textContent, /已阻止烧录/);
            page.send({ ...pending, error: "方案已删除" });
            block.querySelector('[data-dep-action="pickProfile"]').click();
            assert.deepStrictEqual(page.messages.at(-1), { type: "deploymentAction", action: "pickProfile" });
            const range = "0x08000000–0x080050EF";
            const overlapping = {
                ...pending,
                activeProfileId: "internal-app",
                activeMode: "internal",
                storageBars: [{ kind: "internal", overflow: true, bootOverlap: range }]
            };
            page.send(overlapping);
            page.send(overlapping);
            assert.ok(bar.classList.contains("is-err"));
            assert.doesNotMatch(bar.textContent, /地址重叠|已保护/);
            assert.strictEqual(block.querySelector('[role="alert"]'), null);
            const card = () => flash.querySelector('[data-notice-id="deployment-overlap"]');
            assert.strictEqual(flash.hidden, false);
            assert.strictEqual(flash.childElementCount, 1);
            assert.ok(card().matches('.notice.notice--error[role="alert"]'));
            assert.match(card().querySelector(".notice-title").textContent, /地址重叠/);
            assert.ok(card().querySelector(".notice-text").textContent.includes(range));
            assert.match(card().textContent, /链接脚本/);
            page.send({ type: "setLang", lang: "en" });
            assert.match(card().textContent, /Bootloader address overlap/);
            assert.ok(card().textContent.includes(range));
            page.send({ type: "setLang", lang: "zh" });
            page.send({
                type: "notice",
                area: "flash",
                id: "mcu-vscode.download",
                notice: { level: "info", busy: true }
            });
            page.send({
                type: "notice",
                area: "flash",
                id: "mcu-vscode.download",
                notice: {
                    level: "error",
                    error: { key: "deployment.bootProtected", diagnostic: { message: "app.elf" } }
                }
            });
            assert.strictEqual(flash.childElementCount, 1);
            assert.match(card().querySelector(".notice-diagnostic").textContent, /app.elf/);
            const picker = block.querySelector("#deploymentProfileSelect");
            assert.deepStrictEqual(
                Array.from(picker.options, (o) => [o.value, o.text]),
                profiles.map((p) => [p.id, p.name])
            );
            picker.selectedIndex = 1;
            picker.dispatchEvent(new page.window.Event("change"));
            assert.deepStrictEqual(page.messages.at(-1), {
                type: "deploymentSelectProfile",
                profileId: "internal-app-2"
            });
            page.send({ type: "notice", area: "flash", id: "other", notice: { level: "warning", message: "other" } });
            page.send({
                ...overlapping,
                activeProfileId: "internal-app-2",
                storageBars: [{ kind: "internal", overflow: true }]
            });
            assert.strictEqual(card(), null);
            assert.ok(flash.querySelector('[data-notice-id="other"]'));
            page.send({ type: "noticeClear", area: "flash", id: "other" });
            page.send(overlapping);
            page.send({ ...pending, enabled: false });
            assert.strictEqual(flash.hidden, true);
            assert.strictEqual(block.querySelector("#deploymentEnabledToggle").getAttribute("aria-checked"), "false");
            assert.strictEqual(bar.hidden, true);
            page.assertHealthy();
        } finally {
            page.close();
        }
    }
);

scenario("Deployment scopes and shared notice actions follow the selected application and one-shot switch", () => {
    const page = render(getModernWebviewContent(configured, "zh"));
    try {
        const block = page.document.getElementById("bootloaderBlock");
        const flash = page.document.getElementById("noticeFlash");
        const status = () => page.document.querySelector("#deploymentBar .deployment-bar-state").textContent;
        const update = (profile = {}, state = {}) =>
            page.send({
                type: "deploymentState",
                enabled: true,
                activeProfileId: "a",
                profiles: [
                    { id: "a", mode: "internal", name: "A", appFile: "app.bin", hasBootloaderFile: true, ...profile }
                ],
                ...state
            });
        update();
        assert.strictEqual(block.querySelector('[data-dep-mode="internal"]').textContent, "片内应用");
        assert.strictEqual(block.querySelector('[data-dep-mode="external"]').textContent, "片外应用");
        assert.strictEqual(status(), "仅烧录 APP");
        update({ extraImageCount: 2 });
        assert.strictEqual(status(), "烧录 APP + 2 个镜像");
        update({ mode: "external", loaderTrusted: true });
        assert.strictEqual(status(), "仅烧录片外 APP");
        update({ mode: "external", loaderError: "加载器校验失败" });
        assert.match(flash.textContent, /加载器校验失败/);
        assert.doesNotMatch(block.textContent, /加载器校验失败/);
        const partitionIssue = { key: "deployment.singleSector", params: { item: "STM32H750VB" } };
        update({}, { storageBars: [{ kind: "internal", partitionIssue }] });
        assert.strictEqual(flash.childElementCount, 1);
        assert.match(flash.textContent, /只有一个擦除扇区/);
        update({}, { storageBars: [{ kind: "internal", partitionIssue, bootOverlap: "0x08000000–0x0800001F" }] });
        assert.strictEqual(flash.childElementCount, 1);
        assert.match(flash.textContent, /0x08000000–0x0800001F.*只有一个擦除扇区/);
        update({}, { storageBars: [{ kind: "internal", partitionIssue }] });
        assert.strictEqual(status(), "请检查配置");
        page.send({
            type: "notice",
            area: "flash",
            id: "deployment",
            notice: { level: "error", error: { ...partitionIssue, diagnostic: { message: "sector" } } }
        });
        assert.strictEqual(flash.childElementCount, 1);
        assert.match(flash.querySelector(".notice-diagnostic").textContent, /sector/);
        update({}, { includeBootloader: true });
        assert.strictEqual(status(), "烧录全部镜像");
        assert.strictEqual(flash.hidden, true);
        page.send({
            type: "backendStatus",
            backend: "probe-rs",
            capabilities: { flashDeployment: { state: "unsupported", action: "switchToOpenOcd" } }
        });
        flash.querySelector('[data-notice-id="deployment-backend"] .notice-action').click();
        assert.deepStrictEqual(page.messages.at(-1), { type: "executeCommand", cmd: "mcu-vscode.switchToOpenOcd" });
        page.send({ type: "deploymentState", enabled: false, profiles: [] });
        assert.strictEqual(flash.hidden, true);
        page.assertHealthy();
    } finally {
        page.close();
    }
});

scenario("Bootloader experimental tag stays beside the title across state and language changes", () => {
    const page = render(getModernWebviewContent(configured, "zh"));
    try {
        const tag = () => page.document.querySelector("#bootloaderBlockTitle + .tag")?.textContent;
        assert.strictEqual(tag(), "实验性");
        page.send({ type: "deploymentState", enabled: true, trustedWorkspace: true, profiles: [] });
        assert.strictEqual(tag(), "实验性");
        assert.ok(page.document.querySelector("#bootloaderBlockTitle + .tag + #deploymentEnabledToggle"));
        page.send({ type: "setLang", lang: "en" });
        assert.strictEqual(tag(), "Experimental");
        page.send({ type: "deploymentState", trustedWorkspace: false, profiles: [] });
        assert.strictEqual(tag(), "Experimental");
        assert.strictEqual(page.document.getElementById("deploymentEnabledToggle"), null);
        page.assertHealthy();
    } finally {
        page.close();
    }
});

scenario("Bootloader multi-image controls live under Flash -> Other and drive the active status bar", () => {
    const page = render(getModernWebviewContent(configured, "zh"), {}, { keepStyles: true });
    try {
        const block = page.document.getElementById("bootloaderBlock");
        const bar = page.document.getElementById("deploymentBar");
        const other = page.document.getElementById("memoryAnalysisSection");
        assert.ok(block && bar && other);
        assert.strictEqual(block.parentElement, other);
        assert.strictEqual(block.nextElementSibling?.id, "memoryUsageBlock");
        assert.strictEqual(page.document.querySelector("#otherConfig #bootloaderBlock"), null);
        assert.strictEqual(bar.hidden, true);

        page.send({
            type: "deploymentState",
            trustedWorkspace: true,
            hasConfig: true,
            configFile: ".vscode/emberprobe.json",
            error: "",
            activeProfileId: "ext-qspi",
            includeBootloader: false,
            debugStrategy: "deployThenReset",
            candidateLoaders: 1,
            profiles: [
                {
                    id: "ext-qspi",
                    name: "W25Q128 QSPI",
                    mode: "external",
                    hasBootloader: true,
                    hasBootloaderFile: true,
                    bootloaderRange: "0x08000000–0x0801FFFF (128 KiB)",
                    appFile: "build/app.elf",
                    loaderFile: "loaders/w25q128.stldr",
                    loaderName: "W25Q128_H750",
                    loaderRange: "0x90000000–0x90FFFFFF (16 MiB)",
                    loaderTrusted: false,
                    loaderError: "",
                    loaderSha256Short: "12345678"
                }
            ]
        });
        assert.strictEqual(bar.hidden, false);
        assert.ok(bar.classList.contains("is-warn"));
        assert.ok(bar.textContent.includes("W25Q128 QSPI"));
        assert.strictEqual(block.querySelector("#deploymentEnabledToggle")?.getAttribute("aria-checked"), "true");
        assert.ok(block.querySelector(".dep-usage-bar"));
        assert.ok(block.querySelector('[data-dep-action="trustLoader"]'));

        block.querySelector('[data-dep-action="trustLoader"]').click();
        assert.deepStrictEqual(page.messages.at(-1), { type: "deploymentAction", action: "trustLoader" });

        block.querySelector("#deploymentIncludeBootloader").click();
        assert.deepStrictEqual(page.messages.at(-1), { type: "deploymentSetIncludeBootloader", enabled: true });

        block.querySelector('[data-dep-mode="internal"]').click();
        assert.deepStrictEqual(page.messages.at(-1), { type: "deploymentSelectMode", mode: "internal" });

        block.querySelector('[data-dep-strategy="ramDirectLoad"]').click();
        assert.deepStrictEqual(page.messages.at(-1), {
            type: "deploymentSetDebugStrategy",
            strategy: "ramDirectLoad"
        });

        bar.querySelector("#deploymentBarExit").click();
        assert.deepStrictEqual(page.messages.at(-1), { type: "deploymentSetEnabled", enabled: false });

        page.assertHealthy();
    } finally {
        page.close();
    }
});

scenario("Sidebar toolbar renders a transparent theme-colored SVG logo", () => {
    const page = render(getModernWebviewContent(configured, "zh"), {}, { keepStyles: true });
    try {
        const mark = page.document.querySelector(".toolbar .mark");
        assert.ok(mark, "toolbar mark exists");
        assert.strictEqual(mark.textContent.trim(), "");
        const svg = mark.querySelector("svg");
        assert.ok(svg, "toolbar mark renders inline SVG");
        assert.strictEqual(svg.getAttribute("aria-hidden"), "true");
        assert.match(svg.outerHTML, /currentColor/);
        assert.doesNotMatch(svg.outerHTML, /#[0-9a-fA-F]{3,6}|rgb\(/);
        const styles = page.document.querySelector("style")?.textContent || "";
        const markRule = styles.match(/\.mark\{[^}]+\}/)?.[0] || "";
        assert.ok(markRule.includes("background:transparent"), `mark uses transparent background: ${markRule}`);
        assert.ok(markRule.includes("color:inherit"), `mark inherits theme color: ${markRule}`);
        page.assertHealthy();
    } finally {
        page.close();
    }
});

console.log("Sidebar layout: peer MCU/Agent cards, confirmed permissions and shared flash notices");
