"use strict";
const { flashPhaseFromLine } = require("./openocdFlash");
const { isTcpPeekDrainContext } = require("./openocdLaunch");
function connectionDetails(options) {
    return {
        probe: options.probe,
        target: options.target,
        transport: options.transport || "auto",
        rtos: options.rtos || "",
        probeSerial: options.probeSerial || "",
        adapterSpeedKhz: options.adapterSpeedKhz || 0,
        ...(options.backendKind ? { backendKind: options.backendKind } : {}),
        ...(options.bridgedTcp ? { bridgedTcp: true } : {}),
        ...(options.cmsisDapTcp ? { cmsisDapTcp: options.cmsisDapTcp } : {}),
        ...(options.adapterBackend ? { adapterBackend: options.adapterBackend } : {}),
        ...(options.cmsisDapQuirk && options.cmsisDapQuirk !== "auto" ? { cmsisDapQuirk: options.cmsisDapQuirk } : {}),
        ...(options.openocdFlashPreset ? { openocdFlashPreset: options.openocdFlashPreset } : {}),
        ...(options.inventory ? { inventory: options.inventory } : {})
    };
}

function parseTargetVoltage(line) {
    const match = String(line || "").match(/(?:target voltage|vtarget)\s*:?\s*=?\s*(\d+(?:\.\d+)?)/i);
    return match ? Number(match[1]) : null;
}

function isBenignUsbTimeoutDrain(line) {
    const text = String(line || "");
    return /\busb timeout @\s*\d+/i.test(text) && !/\b(?:command write usb|usb write) timeout @\s*\d+/i.test(text);
}

const CMSIS_DAP_TCP_HEADER_ERROR_RE = /^(?:Error\s*:\s*)?CMSIS-DAP:\s*error reading header\s*$/i;
const CMSIS_DAP_TCP_PEEK_WOULDBLOCK_RE = /(?:^|\b)Error on socket ['"]peek_socket['"]\s*:\s*WSAGetLastError==10035\b/i;

function isCmsisDapTcpHeaderError(line) {
    return CMSIS_DAP_TCP_HEADER_ERROR_RE.test(String(line || "").trim());
}

function isBenignTcpPeekWouldBlock(line) {
    return CMSIS_DAP_TCP_PEEK_WOULDBLOCK_RE.test(String(line || "").trim());
}

// Upstream OpenOCD cmsis_dap_tcp.c on Windows logs this pair on every cmsis_dap_flush_read() timeout
// because peekall_socket() sets WSASetLastError(WSAEWOULDBLOCK=10035) while cmsis_dap_tcp_read() checks errno.
// Only strip `error reading header` when paired with WSAGetLastError==10035 so real socket errors survive.
// Each OpenOCD process uses its own filter instance so lines never pair across connections.
/**
 * @param {{ enabled?: boolean, onLine?: (line: string) => void }} [options]
 */
function createTcpPeekDrainFilter({ enabled = false, onLine } = {}) {
    const emit = typeof onLine === "function" ? onLine : () => {};
    let pendingHeader = null;
    let sawWouldBlock = false;
    return {
        get hadTcpPeekWouldBlock() {
            return sawWouldBlock;
        },
        feed(line) {
            if (!enabled) {
                emit(line);
                return;
            }
            if (pendingHeader !== null) {
                const held = pendingHeader;
                pendingHeader = null;
                if (isBenignTcpPeekWouldBlock(line)) {
                    sawWouldBlock = true;
                    return;
                }
                emit(held);
            }
            if (isCmsisDapTcpHeaderError(line)) {
                pendingHeader = line;
                return;
            }
            if (isBenignTcpPeekWouldBlock(line)) {
                sawWouldBlock = true;
                return;
            }
            emit(line);
        },
        flush() {
            if (pendingHeader !== null) {
                const held = pendingHeader;
                pendingHeader = null;
                emit(held);
            }
        }
    };
}

function stripBenignTcpPeekDrainLines(lines) {
    const list = Array.isArray(lines) ? lines : [];
    const kept = [];
    const filter = createTcpPeekDrainFilter({ enabled: true, onLine: (line) => kept.push(line) });
    for (const line of list) filter.feed(line);
    filter.flush();
    return kept;
}

// Matches OpenOCD log lines that report an error (excluding Info/Warn/Debug chatter and version banners
// such as Sysprogs's "libusb1 <commit>" line).
function isOpenOcdErrorLine(line) {
    const text = String(line || "");
    if (/\bError\s*:/i.test(text)) return true;
    if (/\b(?:Info|Warn|Debug)\s*:/i.test(text)) return false;
    return /failed|unable to|no device found|\blibusb_(?:open|error_\w+)\b|\blibusb:\s*error\b|already in use|denied|timed out/i.test(
        text
    );
}

function isProbeCommunicationFailure(text) {
    // A bare "USB timeout @" is also the expected 10 ms startup drain. Require the failed-response
    // marker, a USB transport error or an explicit FIFO mismatch before treating it as broken.
    const output = String(text || "");
    return (
        /error (?:writing|reading) (?:usb )?data\b|hid_(?:write|read)(?:_timeout)?(?:\/|(?:\(\))?\s*(?::|failed|error))|libusb_error_(?:io|pipe)/i.test(
            output
        ) ||
        /\berror (?:submitting usb (?:read|write)|handling usb events|reading adapter response)\b|\b(?:command write usb|usb write) timeout @\s*\d+|cmsis[-_]dap (?:command|transfer count) mismatch\b|cmsis[-_]dap command\b(?!\s+cmd_dap_swj_clock\b)[^\n]*\bfailed\b/i.test(
            output
        )
    );
}

function diagnoseProbeCommunication(text, make) {
    // HID writes send probe commands, including CMD_INFO before target access; they are not Flash writes.
    if (isProbeCommunicationFailure(text)) {
        const actions = [
            "先停止 EmberProbe 调试、采样及其他使用该探针的工具，确认相关 OpenOCD 进程已退出。",
            "确认退出后仍失败，可重新插拔探针 USB，再手动重试；系统仍能枚举设备不代表通信正常。",
            "保留原始日志、OpenOCD/HIDAPI 版本及探针固件信息，以区分后端与固件问题。"
        ];
        if (/cmsis[-_]dap (?:command|transfer count) mismatch\b/i.test(String(text || ""))) {
            actions.push(
                "若出现 CMSIS-DAP command/transfer count mismatch，可在设置中将 emberprobe.cmsisDapQuirk 设为 enable，并尝试将 emberprobe.adapterSpeedKhz 设为 1000 或 4000。"
            );
        }
        return make(
            "PROBE_COMMUNICATION_FAILED",
            "probe_connection",
            "OpenOCD 与调试探针通信失败；占用、USB/HID 后端或探针固件异常均有可能。",
            actions,
            false
        );
    }
}

function diagnoseScriptFailure(lines, make) {
    const index = lines.findIndex((line) =>
        /can't read "[^"]+": no such variable|invalid command name "[^"]+"|wrong # args: should be/i.test(line)
    );
    if (index < 0) return;
    const message = lines[index].slice(0, 500);
    const context = lines.slice(Math.max(0, index - 2), index + 3).map((line) => line.slice(0, 500));
    const diagnostic = make(
        "OPENOCD_SCRIPT_ERROR",
        "configuration",
        `OpenOCD Tcl 配置脚本执行失败：${message}`,
        [
            "检查 scriptError 中的首个 Tcl 异常及目标事件上下文。",
            "使用包含修正脚本的 EmberProbe 内置 OpenOCD；自定义脚本需检查变量作用域与命令参数。",
            "修正脚本后再手动重试；重复烧录、调整接线或更换驱动不能修复 Tcl 脚本错误。"
        ],
        false
    );
    return { ...diagnostic, details: { ...diagnostic.details, scriptError: { message, context } } };
}

function diagnoseFlashBounds(lines, make) {
    if (lines.some((line) => line.startsWith("EP_IMAGE_LAYOUT_ERROR "))) {
        return make(
            "DEPLOYMENT_IMAGE_LAYOUT",
            "configuration",
            "OpenOCD 无法确认待烧录镜像的地址和长度与部署计划一致，已在擦除前中止。",
            ["请重新构建并预览部署方案，检查镜像格式和加载地址。"],
            false
        );
    }
    const prefix = "EP_FLASH_BOUNDS_ERROR ";
    const bounds = lines.find((line) => line.startsWith(prefix));
    if (bounds) {
        return make(
            "FLASH_IMAGE_OUT_OF_RANGE",
            "configuration",
            `无法确认整份镜像位于目标 Flash 范围内，烧录已停止。${bounds.slice(prefix.length)}`,
            ["核对所选芯片的 Flash 容量、链接地址和烧录偏移。"],
            false
        );
    }
    const guardPrefix = "EP_BOOTLOADER_GUARD_ERROR ";
    const guard = lines.find((line) => line.startsWith(guardPrefix));
    if (guard) {
        return make(
            "DEPLOYMENT_BOOTLOADER_PROTECTED",
            "configuration",
            `目标擦除扇区与受保护的 Bootloader 区域重叠，已中止下载。${guard.slice(guardPrefix.length)}`,
            [
                "核对应用链接脚本起始地址是否对齐到 Bootloader 之后的完整 Flash 扇区边界。",
                "如确实需要更新 Bootloader，请在侧边栏勾选「同时刷写 Bootloader」后再下载。"
            ],
            false
        );
    }
    if (lines.some((line) => /external flash bank geometry mismatch/i.test(line))) {
        return make(
            "EXTERNAL_FLASH_GEOMETRY_MISMATCH",
            "configuration",
            "片外 Flash 加载器在 OpenOCD 中报告的基址或容量与校验元数据不一致，已中止下载。",
            ["核对 .stldr 文件是否被替换，并重新检查部署配置与片外加载器信任记录。"],
            false
        );
    }
    if (lines.some((line) => /target chip uid does not match trusted loader binding/i.test(line))) {
        return make(
            "TARGET_UID_MISMATCH",
            "target_configuration",
            "当前连接芯片的 UID 与受信任的 .stldr 加载器绑定记录不一致，已拒绝执行片外加载器。",
            ["确认当前连接的开发板是否正确，或在信任记录中重新绑定该芯片 UID。"],
            false
        );
    }
}

const GENERIC_FALLBACK_LINE =
    /^(?:shutdown error|program_error\b|\*\*\s*Programming\s+Failed\s*\*\*$|embedded:startup\.tcl:\d+:\s*Error:\s*$|.+\.cfg:\d+:\s*Error:\s*$)/i;

function diagnoseTcpBridgeFailure(text, tcpContext, make) {
    if (
        !tcpContext ||
        !/cmsis-dap:\s*unable to connect to device|cmsis-dap:\s*unable to find a matching cmsis-dap device|error on socket ['"]failed to connect['"]/i.test(
            text
        )
    ) {
        return null;
    }
    return make(
        "KITTYLINK_BRIDGE_UNAVAILABLE",
        "probe_connection",
        "OpenOCD 无法连接 KittyLink 本地 CMSIS-DAP TCP 桥；这不是电脑 USB 探针未连接。",
        [
            "确认当前 VS Code 窗口仍显示 KittyLink 已连接，并且本地 CMSIS-DAP TCP 端口有效。",
            "重新执行 KittyLink: 连接接收端，再立即烧录或启动调试。",
            "重载 VS Code、切换工作区或断开 KittyLink 后，需要重新连接接收端。"
        ],
        false
    );
}

function fallbackOpenOcdCause(tail, retained = tail) {
    const findSpecific = (items) =>
        items
            .slice()
            .reverse()
            .find(
                (line) =>
                    !/^(?:Info|Debug)\s*:/i.test(line) &&
                    !GENERIC_FALLBACK_LINE.test(line) &&
                    /\berror\b|failed|unable|denied|\bflash bank:/i.test(line)
            );
    return (
        findSpecific(tail) ||
        findSpecific(retained) ||
        tail
            .slice()
            .reverse()
            .find((line) => /\berror\b|failed|unable|denied/i.test(line)) ||
        retained
            .slice()
            .reverse()
            .find((line) => /\berror\b|failed|unable|denied/i.test(line)) ||
        "OpenOCD 未能建立采样连接。"
    );
}

function diagnoseVerifyFailure(details, make) {
    const actions = ["检查原始校验输出、固件与目标配置；烧录失败后目标芯片可能仍处于暂停状态，需要复位或重新烧录。"];
    if (details.ramIssue?.kind === "workAreaOverlap") {
        actions.unshift(
            "检测到 ELF 加载段与 OpenOCD 默认工作区 RAM（0x20000000）重叠，校验阶段可能覆盖镜像数据；请在「烧录 → 其他 → Bootloader」中改用「RAM 直载调试」或调整链接地址。"
        );
    } else if (details.ramIssue?.kind === "ramOnly") {
        actions.unshift(
            "检测到当前 ELF 仅包含 RAM 段，不适合常规 Flash 编程校验；请使用「RAM 直载调试」策略或核对链接脚本。"
        );
    }
    return make("FLASH_VERIFY_FAILED", "verification", "固件校验失败。", actions, false);
}

// Normalizes raw OpenOCD logs into stable machine-readable diagnostics shared by the UI and MCP. Match order
// matters: an unconnected target chip and a missing debug probe are different faults.
function diagnoseOpenOcdFailure(lines, details = {}) {
    const rawRetained = (Array.isArray(lines) ? lines : [lines])
        .map((line) =>
            String(line || "")
                .replace(/\x1b\[[0-9;]*m/g, "")
                .trim()
        )
        .filter(Boolean);
    const tcpContext = isTcpPeekDrainContext(details) || (!details.probe && details.backendKind === "tcp");
    const retained = tcpContext ? stripBenignTcpPeekDrainLines(rawRetained) : rawRetained;
    const hadTcpPeekWouldBlock =
        (tcpContext && details.hadTcpPeekWouldBlock === true) ||
        (tcpContext && rawRetained.some(isBenignTcpPeekWouldBlock));
    const tail = (retained.length ? retained : rawRetained).slice(-8).map((line) => line.slice(0, 500));
    const text = retained.join("\n").toLowerCase();
    const platform = details.platform || process.platform;
    const usbActions = ["检查探针 USB 连接、所选序列号与实际接口。"];
    const driverActions = [...usbActions];
    if (platform === "win32") {
        driverActions.push(
            /j[- ]?link/i.test(details.probe || "")
                ? "旧款 J-Link 的 SEGGER 驱动可能与 OpenOCD 不兼容；核对实际 USB 接口与驱动绑定。替换驱动可能影响原有 SEGGER 工具，请先确认型号和恢复方法。"
                : "核对探针型号与 USB 驱动绑定，勿直接替换其他 USB 接口的驱动。"
        );
    } else if (platform === "linux") {
        driverActions.push("检查 OpenOCD udev 规则和当前用户的设备访问权限。");
    } else {
        driverActions.push("检查系统是否识别探针，以及其他调试软件是否占用设备。");
    }
    const make = (code, category, likelyCause, suggestedActions, retryable = true) => ({
        code,
        category,
        stage: retained.reduce((phase, line) => flashPhaseFromLine(line, phase), details.stage || "openocd_start"),
        message: likelyCause,
        likelyCause,
        retryable,
        suggestedActions,
        details: { ...details, openocdTail: tail }
    });
    // Native aborts must not be reported as wiring/permission errors from earlier output.
    if (
        /buffer overflow detected|stack smashing detected|segmentation fault/.test(text) ||
        ["SIGABRT", "SIGSEGV", "SIGBUS", "SIGILL"].includes(details.signal)
    ) {
        const cmsisHidSerial =
            platform === "linux" && /cmsis[-_]dap/i.test(details.probe || "") && Boolean(details.probeSerial);
        return make(
            "OPENOCD_NATIVE_CRASH",
            "openocd",
            "OpenOCD 进程发生原生崩溃，未能完成当前操作。",
            [
                "保留原始输出、OpenOCD 可执行文件路径和版本，检查该构建及其依赖库。",
                ...(cmsisHidSerial
                    ? [
                          "Linux 的部分 OpenOCD 0.12.0 构建在 CMSIS-DAP HID 序列号匹配时存在缓冲区长度错误；请在侧边栏配置包含上游 e01e180f 修复的 OpenOCD。保留精确探针序列号。"
                      ]
                    : [])
            ],
            false
        );
    }
    if (
        /transport.*(?:not supported|unsupported|invalid|not available|can't|cannot)|(?:can't|cannot|unable to|doesn't support).*transport/.test(
            text
        )
    ) {
        return make(
            "OPENOCD_TRANSPORT_INVALID",
            "configuration",
            "所选传输协议不受探针或 OpenOCD 配置支持。",
            ["核对自动选择结果与接口脚本；特殊接线可在高级设置覆盖 SWD/JTAG 协议。"],
            false
        );
    }
    // RTOS rejection happens before init, so it outranks the generic init/target failure below.
    if (/unknown rtos type|no current target to configure for rtos/.test(text)) {
        return make(
            "OPENOCD_RTOS_INVALID",
            "configuration",
            "OpenOCD 拒绝了 RTOS 配置；调试会话未启动。",
            [
                "核对 emberprobe.rtos 或 launch.json 的 rtos 取值是否在支持列表内（区分大小写）。",
                "确认已选择 MCU target 配置；双核目标需确认当前 target 就是运行 RTOS 的那个核。",
                "确认固件导出了 OpenOCD 需要的内核符号（例如 FreeRTOS 的 uxTopUsedPriority 未被链接器优化掉）。"
            ],
            false
        );
    }
    // USB root causes take precedence over the generic init/target failure that follows.
    if (/libusb_error_busy|(?:usb|device).*(?:resource busy|already in use)/.test(text)) {
        return make(
            "PROBE_BUSY",
            "resource_conflict",
            "调试探针正被其他程序占用。",
            ["结束 Ozone、J-Link Commander 或其他程序中使用该探针的会话，再手动重试。"],
            false
        );
    }
    if (
        /libusb_error_access|libusb.*(?:access|permission)|access denied|permission denied|usb_open.*access/.test(text)
    ) {
        return make(
            "PROBE_PERMISSION_DENIED",
            "probe_connection",
            "操作系统拒绝访问调试探针。",
            [
                platform === "linux"
                    ? "检查 OpenOCD udev 规则和当前用户的设备访问权限。"
                    : "检查设备访问权限和占用情况。"
            ],
            false
        );
    }
    if (/libusb_error_no_device/.test(text)) {
        return make("PROBE_DISCONNECTED", "probe_connection", "USB 探针已断开或设备已不可用。", usbActions, false);
    }
    if (/libusb_error_not_supported/.test(text)) {
        return make(
            "PROBE_DRIVER_UNSUPPORTED",
            "probe_connection",
            "当前 USB 驱动或接口不支持 OpenOCD 所需的访问方式。",
            driverActions,
            false
        );
    }
    if (/libusb_error_not_found/.test(text)) {
        return make(
            "PROBE_NOT_FOUND",
            "probe_connection",
            "OpenOCD 无法打开所需 USB 设备或接口；需核对连接与驱动。",
            [...usbActions, "核对设备是否断开、接口选择与驱动绑定；未找到设备不能单独证明驱动不兼容。"],
            false
        );
    }
    const bridgeFailure = diagnoseTcpBridgeFailure(text, tcpContext, make);
    if (bridgeFailure) return bridgeFailure;
    // Keep explicit busy/access/disconnect diagnostics above, but outrank generic init, timeout and Flash errors.
    const communicationFailure = diagnoseProbeCommunication(text, make);
    if (communicationFailure) return communicationFailure;
    const flashBounds = diagnoseFlashBounds(retained, make);
    if (flashBounds) return flashBounds;
    // Preserve the first Tcl exception even when program_error's traceback fills the displayed log tail.
    const scriptFailure = diagnoseScriptFailure(retained, make);
    if (scriptFailure) return scriptFailure;
    if (
        /(can't find|cannot find|no such file|unknown command|invalid command).*(\.cfg|interface|target)|\.cfg.*(can't find|cannot find)/.test(
            text
        )
    ) {
        return make(
            "OPENOCD_CONFIG_INVALID",
            "configuration",
            "OpenOCD 找不到探针或目标配置脚本。",
            ["检查 EmberProbe 中的调试器与 MCU 目标配置。", "确认 openocdPath 指向完整的 OpenOCD 安装。"],
            false
        );
    }
    if (/address already in use|couldn't bind|can't bind|error .*binding/.test(text)) {
        const bindingLines = retained.filter((line) =>
            /address already in use|couldn't bind|can't bind|error .*binding/i.test(line)
        );
        const binding = bindingLines.find((line) => /\b(gdb|tcl|telnet)\b/i.test(line)) || bindingLines[0];
        const service = binding.match(/\b(gdb|tcl|telnet)\b/i)?.[1]?.toLowerCase();
        const label = { gdb: "GDB", tcl: "Tcl", telnet: "Telnet" }[service] || "服务";
        const port = binding.match(/\bport\s+(\d+)/i)?.[1];
        const diagnostic = make(
            service ? `${service.toUpperCase()}_PORT_IN_USE` : "OPENOCD_PORT_IN_USE",
            "resource_conflict",
            `OpenOCD ${label}端口绑定失败，端口可能已被其他进程占用。`,
            [
                "关闭残留的 OpenOCD 或其他调试会话后重试。",
                service ? `核对 ${label} 端口配置与实际占用该端口的进程。` : "核对日志中的端口和服务配置。"
            ]
        );
        const reportedPort = port ? Number(port) : service === "tcl" ? details.port : undefined;
        return {
            ...diagnostic,
            details: {
                ...diagnostic.details,
                ...(service ? { service } : {}),
                port: reportedPort
            }
        };
    }
    // Probe/open failures must win over the generic 'init failed' that follows.
    if (
        /no (?:j-?link|.*probe).*?(?:device )?found|unable to find.*(?:cmsis|dap|st-?link|j-?link|probe)|no device found|libusb_open.*(?:not found|no device)/.test(
            text
        )
    ) {
        return make(
            "PROBE_NOT_FOUND",
            "probe_connection",
            "OpenOCD 未找到或无法访问所选调试探针。",
            [...usbActions, "关闭可能占用探针的其他调试会话；核对驱动，但不要仅凭此错误替换驱动。"],
            false
        );
    }
    if (/(?:failed|unable) to open.*(?:probe|device)|open failed.*(?:probe|device)/.test(text)) {
        return make(
            "PROBE_OPEN_FAILED",
            "probe_connection",
            "OpenOCD 无法打开调试探针；原因尚未确定。",
            [...usbActions, "保留打开失败的原始日志，分别核对权限、占用和驱动兼容性。"],
            false
        );
    }
    const voltages = retained.map(parseTargetVoltage).filter((volts) => volts !== null);
    if (
        voltages.some((volts) => volts <= 0.5) ||
        /voltage.*too low|unpowered|not powered|target power.*(?:off|low)/.test(text)
    ) {
        return make("TARGET_UNPOWERED", "target_connection", "探针报告参考电压过低；需核对目标供电与测量能力。", [
            "检查目标板电源。",
            "检查探针 VTref/GND 接线；J-Link OB 测量能力未知时，零读数不能单独证明目标断电。"
        ]);
    }
    // HLA cannot create the debug-AP target some scripts (stm32c5x.cfg) declare, or the script refuses HLA itself.
    if (
        /selected adapter does not support debugging this device|selected transport doesn't support this target/.test(
            text
        )
    ) {
        return make(
            "TARGET_ADAPTER_UNSUPPORTED",
            "configuration",
            "目标配置拒绝当前适配器模式（HLA）。",
            ["ST-Link 请改用 interface/stlink.cfg（st-link 驱动），不要使用 stlink-hla.cfg。"],
            false
        );
    }
    if (/no stldr loader file found/.test(text)) {
        return make(
            "FLASH_LOADER_MISSING",
            "configuration",
            "OpenOCD 找不到该芯片的 STM32 flash 加载器（.xldr）。",
            [
                "确认使用 EmberProbe 内置 OpenOCD；外部 OpenOCD 需自备对应 DEV_ID 的加载器。",
                "核对芯片型号与 DEV_ID 是否在内置加载器表中。"
            ],
            false
        );
    }
    if (
        /cannot read idr|error connecting dp|target not examined|init failed|no target connected|dp initialisation failed|unable to connect to target|jtag scan chain interrogation failed|all ones|all zeroes/.test(
            text
        )
    ) {
        const h7Target = /(?:^|\/)stm32h7x\.cfg$/i.test(details.target || "");
        return make(
            "TARGET_NOT_CONNECTED",
            "target_connection",
            "调试器已启动，但无法与目标 MCU 建立 SWD/JTAG 连接。",
            [
                "检查 MCU 供电以及 SWDIO/SWCLK/GND/NRST 接线。",
                "确认所选 MCU target 配置与实际芯片一致。",
                "可尝试降低 adapter speed 后重试。",
                ...(h7Target ? ["STM32H7 若持续无法读取 DP IDR，可在确认 NRST 接线后手动复位或重新上电再试。"] : [])
            ]
        );
    }
    const timeoutText = retained
        .filter((line) => !isBenignUsbTimeoutDrain(line))
        .join("\n")
        .toLowerCase();
    if (/timed? ?out|timeout/.test(timeoutText) || (!retained.length && hadTcpPeekWouldBlock)) {
        return make("OPENOCD_CONNECTION_TIMEOUT", "connection_timeout", "OpenOCD 与探针或目标 MCU 通信超时。", [
            "检查 USB、目标供电和调试接线。",
            "降低 adapter speed 后重试。"
        ]);
    }
    if (/ep_verify fail|verification failed|verify.*failed/.test(text)) {
        return diagnoseVerifyFailure(details, make);
    }
    if (/protected|read out protection|\brdp\b|option byte/.test(text)) {
        return make(
            "TARGET_PROTECTED",
            "target_configuration",
            "目标可能启用了读写保护。",
            ["核对芯片保护状态；解除保护或擦除可能丢失数据，需单独确认。"],
            false
        );
    }
    if (
        /flash write failed|failed erasing|error erasing|write discontinued|(?:failed to write|error writing)[^\n]*\bflash\b/.test(
            text
        )
    ) {
        return make(
            "FLASH_WRITE_FAILED",
            "flash",
            "Flash 写入或擦除失败。",
            ["检查供电稳定性、写保护及目标配置。"],
            false
        );
    }
    return make("OPENOCD_START_FAILED", "openocd", fallbackOpenOcdCause(tail, retained), [
        "检查诊断中的 openocdTail 原始输出。",
        "确认探针、目标板供电、接线和 EmberProbe 配置。"
    ]);
}

function hintForErrors(lines, details = {}) {
    const result = diagnoseOpenOcdFailure(lines, details);
    return result.suggestedActions.join(" ");
}

module.exports = {
    diagnoseOpenOcdFailure,
    hintForErrors,
    parseTargetVoltage,
    connectionDetails,
    isProbeCommunicationFailure,
    isBenignUsbTimeoutDrain,
    isCmsisDapTcpHeaderError,
    isBenignTcpPeekWouldBlock,
    createTcpPeekDrainFilter,
    stripBenignTcpPeekDrainLines,
    isOpenOcdErrorLine
};
