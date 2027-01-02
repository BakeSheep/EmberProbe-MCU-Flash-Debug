"use strict";
// Centralized error-code diagnostic catalog used by Agent Bridge clients and the MCP server.
// Each entry is [category, likelyCause, suggestedActions, retryable].
const { DIAGNOSTICS_DATA } = require("./diagnosticsData");
const { DIAGNOSTICS_EXTENDED } = require("./diagnosticsExtended");
const { DIAGNOSTICS_EXTRA } = require("./diagnosticsExtra");

const DIAGNOSTICS = {
    FLASH_PREFLIGHT_FAILED: [
        "configuration",
        "烧录预检未通过。",
        ["检查 details.preflight 和 flash_plan 的提示，修正配置后重试。"],
        false
    ],
    FLASH_OPERATION_FAILED: ["hardware", "烧录或校验失败。", ["先检查返回的日志与目标状态，不要自动重复烧录。"], false],
    HISTORY_NOT_RECORDED: [
        "history",
        "尚无归档采样数据。",
        ["通过 workspace_status 的 charts 段核对面板和已记录的变量。"],
        false
    ],
    REQUEST_TOO_LARGE: ["input", "请求超过 Bridge 的大小限制。", ["缩小请求内容或拆分批次。"], false],
    BATCH_FAILED: ["input", "全部批量读取失败。", ["根据 details 中的逐项错误检查请求。"], false],
    // --- RTT ---
    RTT_NOT_RUNNING: [
        "rtt_state",
        "RTT 尚未运行或正在等待主机会话。",
        ["先用 {{method:rtt.status}} 查询状态；按用户要求启动后等待 running 再读取。"],
        false
    ],
    RTT_UNKNOWN_CHANNEL: [
        "rtt_channel",
        "所选 RTT 上行通道不可用。",
        ["用 {{method:rtt.status}} 查看 channels、missingChannels 和 buffers，选择可用通道。"],
        false
    ],
    RTT_MULTICORE_UNSUPPORTED: [
        "rtt_support",
        "RTT 不支持多核调试会话。",
        ["使用单核会话；不要为读取日志自动更改调试配置。"],
        false
    ],
    RTT_CONTROL_BLOCK_UNKNOWN: [
        "rtt_firmware",
        "无法定位 RTT 控制块。",
        ["确认固件集成并初始化 SEGGER RTT，且 ELF 与固件一致。仅按用户要求通过 {{config}} 设置 RTT 地址或搜索范围。"],
        false
    ],
    RTT_CONTROL_BLOCK_AMBIGUOUS: [
        "rtt_configuration",
        "找到多个可能的 RTT 控制块。",
        ["核对 ELF 与固件，仅按用户要求通过 {{config}} 指定控制块地址；不要猜选地址。"],
        false
    ],
    RTT_SCAN_RANGE_TOO_LARGE: [
        "rtt_configuration",
        "RTT 搜索范围超出扫描预算。",
        ["核对 ELF 中的控制块符号，仅按用户要求通过 {{config}} 缩小 RTT 搜索范围或指定地址。"],
        false
    ],
    RTT_SCAN_TIMEOUT: [
        "rtt_connection",
        "RTT 控制块搜索时探针无响应，会话已重置。",
        ["不要自动重复启动；让用户指定控制块地址，或调整 emberprobe.samplingAdapterSpeedKhz。"],
        false
    ],
    RTT_START_TIMEOUT: [
        "rtt_start",
        "RTT 启动重试已耗尽，固件可能尚未初始化控制块或通道。",
        ["先用 {{method:rtt.status}} 核对状态与错误，再检查固件初始化和 ELF；不要自动重复启动。"],
        false
    ],
    RTT_PORT_UNAVAILABLE: [
        "rtt_connection",
        "RTT 数据连接无法建立。",
        ["用 {{method:rtt.status}} 核对状态，检查扩展的连接诊断后再决定是否重试。"],
        false
    ],
    RTT_CHANNEL_DISCONNECTED: [
        "rtt_connection",
        "RTT 通道连接已断开。",
        ["用 {{method:rtt.status}} 核对连接与会话状态。"],
        false
    ],
    RTT_CANCELLED: [
        "rtt_state",
        "RTT 操作因停止或会话变化而取消。",
        ["用 {{method:rtt.status}} 核对当前状态，不要自动重新启动。"],
        false
    ],
    RTT_PARSE_ERROR: [
        "rtt_firmware",
        "RTT 控制块或通道信息无法解析。",
        ["核对固件的 SEGGER RTT 集成、ELF 和扩展的诊断信息。"],
        false
    ],
    RTT_INVALID_ADDRESS: [
        "rtt_configuration",
        "RTT 控制块地址无效。",
        ["仅按用户要求通过 {{config}} 修正 RTT 地址。"],
        false
    ],
    RTT_INPUT_UNAVAILABLE: [
        "rtt_firmware",
        "该 RTT 通道没有 down 缓冲，输入无法送达固件。",
        ["用 {{method:rtt.status}} 查看 channels.down，改用固件配置了 down 缓冲的通道；不要为发送输入修改固件或配置。"],
        false
    ],
    RTT_WRITE_TOO_LARGE: [
        "rtt_input",
        "输入超过 down 缓冲或单次 1024 字节的上限，未发送。",
        ["按 details.maxBytes 缩短输入；不要自行拆分用户的命令，除非用户同意。"],
        false
    ],
    RTT_INPUT_BUSY: [
        "rtt_input",
        "上一次 RTT 输入仍在发送。",
        ["先用 {{method:rtt.read}} 读取固件回复，稍后再发送；不要自动重发。"],
        false
    ],
    RTT_INPUT_CONFIRMATION_INVALID: [
        "user_decision",
        "RTT 输入确认已过期、已使用，或输入、通道、RTT 连接发生变化。",
        ["重新请求发送计划，并在聊天中获得用户明确授权后使用新的 confirmationId。"],
        false
    ],
    RTT_INVALID_RANGE: [
        "rtt_configuration",
        "RTT 搜索范围无效。",
        ["仅按用户要求通过 {{config}} 修正 RTT 搜索范围。"],
        false
    ],
    RTT_INVALID_INTERVAL: [
        "rtt_configuration",
        "RTT 轮询间隔无效。",
        ["仅按用户要求通过 {{config}} 修正 RTT 轮询间隔。"],
        false
    ],
    RTT_INVALID_CHANNELS: [
        "rtt_configuration",
        "RTT 通道选择无效。",
        ["仅按用户要求通过 {{config}} 修正 RTT 通道选择。"],
        false
    ],
    RTT_MODE_REQUIRES_UI_START: [
        "rtt_configuration",
        "RTT 配置了通道模式覆盖，只能由用户在 VS Code 中启动。",
        ["请用户从 EmberProbe 侧栏或命令面板启动 RTT，之后可以继续读取。"],
        false
    ],
    RTT_INVALID_CONTROL_BLOCK: ["rtt_firmware", "RTT 控制块无效。", ["检查固件初始化和控制块地址是否匹配。"], false],
    RTT_CHANNEL_CHANGE_BUSY: [
        "rtt_state",
        "RTT 通道切换正在进行中，暂时无法重复更改。",
        ["稍等当前切换完成后再通过 {{method:rtt.status}} 确认通道状态。"],
        true
    ],
    RTT_IDENTITY_CHANGED: [
        "rtt_state",
        "RTT 控制块或通道代次在操作期间发生变化。",
        ["用 {{method:rtt.status}} 核对新的 generation 后重试读取。"],
        true
    ],
    RTT_INVALID_BUFFER: ["rtt_firmware", "RTT 环形缓冲元数据无效。", ["检查固件 RTT 初始化状态与控制块配置。"], false],
    RTT_INVALID_LAYOUT: [
        "rtt_firmware",
        "RTT 控制块内存布局不受支持。",
        ["检查固件 RTT 库版本与目标内存布局。"],
        false
    ],
    RTT_INVALID_LOG_SIZE: [
        "rtt_configuration",
        "RTT 日志文件大小上限无效。",
        ["通过 {{config}} 设置合法的 rtt.logFile.maxBytes 值。"],
        false
    ],
    RTT_INVALID_OPERATION: [
        "rtt_state",
        "当前 RTT 状态不支持该操作。",
        ["先用 {{method:rtt.status}} 核对当前状态。"],
        false
    ],
    RTT_RECORDING_ACTIVE: [
        "rtt_state",
        "RTT 录制会话已处于活动状态。",
        ["先停止当前录制或通过 {{method:rtt.status}} 查看录制目录。"],
        false
    ],
    RTT_RECORDING_DIRECTORY_EXISTS: [
        "rtt_configuration",
        "目标 RTT 录制目录已存在，为避免覆盖旧记录已拒绝。",
        ["更换新的工作区内相对目录路径后重新启动录制。"],
        false
    ],
    RTT_WAIT_LIMIT_EXCEEDED: [
        "rtt_state",
        "当前窗口挂起的 rtt_read 等待请求过多，已达到并发上限。",
        ["等待已有 rtt_read 返回或降低并发读取数量后重试。"],
        true
    ],
    RTT_XRDAP_UNSUPPORTED: [
        "rtt",
        "当前 XR-DAP 探针固件或 RTT 控制块配置不支持在 XR-DAP 上直接运行 RTT。",
        ["配置精确 RTT 控制块地址或固件符号，或切换回 OpenOCD 采样后再启动 RTT。"],
        false
    ],

    // --- Bridge & Workspace ---
    BRIDGE_UNAVAILABLE: [
        "extension",
        "EmberProbe 扩展未激活、当前工作区未启用 Agent 访问，或找不到包含当前目录的 Agent Bridge。",
        [
            "若当前工作目录不在目标工程内，先调用 workspace_list 选择已打开的项目窗口并传 workspaceId。",
            "确认已安装并启用 EmberProbe 扩展，并在 IDE 中打开目标工作区。",
            "若 details.bridgeDisabledFor 非空，请在 EmberProbe 侧边栏为该工作区启用 Agent 访问。"
        ],
        true
    ],
    BRIDGE_AMBIGUOUS: [
        "extension",
        "多个 EmberProbe 窗口打开了同一文件夹，无法确定应连接哪一个。",
        [
            "先调用 workspace_list 获取目标窗口的 workspaceId，或在环境变量中指定 EMBERPROBE_BRIDGE_INSTANCE。",
            "或关闭多余窗口后重试；EmberProbe 不会自动挑选实例。"
        ],
        false
    ],
    BRIDGE_PROTOCOL_MISMATCH: [
        "extension",
        "Agent Bridge 与当前 MCP 服务器的协议版本不兼容。",
        ["重新加载 IDE 窗口，并从 EmberProbe 侧边栏检查 MCP 配置。", "若扩展版本较旧，请更新 EmberProbe 扩展后重试。"],
        false
    ],
    BRIDGE_DESCRIPTOR_INVALID: [
        "extension",
        "Agent Bridge 描述文件无效或来自不兼容版本。",
        ["重新加载 IDE 窗口，让 EmberProbe 重建 Bridge。"],
        true
    ],
    BRIDGE_TIMEOUT: [
        "extension",
        "Agent Bridge 请求在传输预算内没有返回；缺少服务端结果，具体原因未知。",
        [
            "超时只说明未在传输预算内收到响应；请求可能已生效、未生效或仍在进行，成败未知。",
            "状态变更类请求先用对应查询方法核对实际状态，再决定下一步，不要自动重发。",
            "只读请求在前置条件不变时最多重试一次。"
        ],
        false
    ],
    BRIDGE_SESSION_STOPPED: [
        "probe_session",
        "桥接硬件会话已停止。",
        ["用 {{method:workspace.status}} 确认当前会话状态后按需重新连接。"],
        true
    ],
    BRIDGE_START_CANCELLED: ["cancelled", "桥接硬件会话启动已取消。", ["确认仍需连接后再重试。"], true],
    CONTEXT_STALE: [
        "workspace",
        "指定的 workspaceId 无效、窗口已关闭，或操作期间工作区根目录发生变化。",
        ["先调用 workspace_list 获取当前打开窗口的 workspaceId，再用 {{method:workspace.status}} 核对状态后重试。"],
        true
    ],
    WORKSPACE_UNTRUSTED: [
        "permission",
        "当前工作区未受信任或未开启 Agent 访问，已拒绝执行该操作。",
        ["请用户在 IDE 中信任该工作区，并在 EmberProbe 侧边栏启用 Agent 访问后重试。"],
        false
    ],
    NO_WORKSPACE: [
        "workspace",
        "当前 IDE 窗口未打开工作区文件夹。",
        ["先在 IDE 中打开项目工作区文件夹后重试。"],
        false
    ],
    PATH_OUTSIDE_WORKSPACE: [
        "input",
        "传入的文件或目录路径超出了当前受信任工作区边界（或通过符号链接逃逸）。",
        ["改用当前工作区内的相对路径，不要指向工作区外部或外部符号链接。"],
        false
    ],
    FILE_NOT_FOUND: [
        "input",
        "指定的工作区文件不存在或无法访问。",
        ['先用 {{method:workspace.status}}（sections: ["discover"]）确认实际文件路径后重试。'],
        false
    ],
    INVALID_FILE_TYPE: [
        "input",
        "文件扩展名或格式不符合该字段要求。",
        ["核对允许的文件类型（如 .elf/.axf/.out、.svd、.ioc/.ioc2）后传入正确文件。"],
        false
    ],
    EXTENSION_SHUTTING_DOWN: [
        "extension",
        "EmberProbe 扩展正在关闭或重载，无法受理新请求。",
        ["等待 IDE 窗口重新加载完成后重试。"],
        true
    ],
    WEBVIEW_ASSET_EXTRACTION_FAILED: [
        "extension",
        "扩展内置界面资源解压或校验失败。",
        ["重新安装 EmberProbe 扩展并重新加载 IDE 窗口。"],
        false
    ],
    METHOD_NOT_FOUND: [
        "extension",
        "Agent Bridge 不识别所请求的内部方法，可能存在客户端与扩展版本不一致。",
        ["确认扩展与 MCP 服务器来自同一版本并重新加载窗口。"],
        false
    ],
    INVALID_METHOD: ["input", "Bridge 请求的方法名格式无效。", ["检查调用方参数或升级 MCP 服务器。"], false],
    INVALID_PARAMS: [
        "input",
        "传入的工具参数不符合约束、缺少必填项或包含未知字段。",
        ["根据 message 与工具 Schema 修正参数后重试。"],
        false
    ],
    INVALID_ARGUMENT: ["input", "传入的操作参数值无效。", ["根据 message 核对参数类型与取值范围后重试。"], false],
    INVALID_PERMISSION_ACTION: [
        "input",
        "权限查询或重置动作不受支持。",
        [
            '权限查看请用 {{method:workspace.status}}（sections: ["permissions"]），重置请用 workspace_config.resetPermissions。'
        ],
        false
    ],
    AGENT_PERMISSIONS_BUSY: [
        "permission",
        "工作区 Agent 权限状态正在切换中。",
        ['稍后用 {{method:workspace.status}}（sections: ["permissions"]）确认状态。'],
        true
    ],
    AGENT_SKILLS_RETIRED: [
        "extension",
        "旧版 Agent CLI 技能入口已退役。",
        ["请直接通过 EmberProbe MCP 工具执行操作。"],
        false
    ],
    MCP_BUSY: ["extension", "MCP 注册或配置更新正在进行中。", ["稍等当前操作完成后重试。"], true],
    CONFIRMATION_DENIED: [
        "user_decision",
        "用户拒绝、取消或超时未批准该受保护操作。",
        ["向用户说明操作未执行，仅在用户重新明确同意后再发起。"],
        false
    ],

    // --- Configuration & Build ---
    CONFIG_INCOMPLETE: [
        "configuration",
        "EmberProbe 尚未配置调试器或 MCU 目标。",
        ["使用 {{config}} 读取并补全 debugger 与 mcu 配置。"],
        false
    ],
    CONFIG_KEY_FORBIDDEN: [
        "configuration",
        "该配置键不允许通过 Agent Bridge 修改（如 backend、samplingBackend、probeRsChip、probeRsNativePath、probeRsTargetDescription）。",
        ["硬件后端及 probe-rs 芯片/helper 等安全敏感配置请在 IDE 设置或 EmberProbe 侧边栏中由用户修改。"],
        false
    ],
    CONFIG_UPDATE_CANCELLED: [
        "cancelled",
        "调用取消或工作区变化，设置未开始保存。",
        ["用 {{config}} 核对当前设置。"],
        false
    ],
    CONFIG_UPDATE_STALE: ["configuration", "待保存的设置在确认期间被修改。", ["用 {{config}} 查看当前值。"], false],
    CONFIG_UPDATE_FAILED: [
        "configuration",
        "保存工作区配置时写入失败。",
        ["检查工作区设置文件权限后，用 {{config}} 核对当前值。"],
        true
    ],
    INVALID_CONFIG_VALUE: [
        "configuration",
        "配置项取值不符合类型、范围或路径约束。",
        ["根据 message 修正配置值后通过 {{config}} 重试。"],
        false
    ],
    UNSUPPORTED_CONFIG: [
        "configuration",
        "配置键不受支持或不属于有效的 EmberProbe 设置（支持裸键名如 rtos、rtt.timestamps，也可带 emberprobe. 前缀）。",
        ["用 {{config}} 查看受支持的配置字段后修正键名。"],
        false
    ],
    SETTING_CONFLICT: [
        "configuration",
        "存在相互冲突的扩展设置键。",
        ["检查工作区与用户设置中的重复或冲突配置后重试。"],
        false
    ],
    INVALID_MCU: [
        "configuration",
        "MCU 目标脚本名称无效或不安全。",
        ["使用合法的 OpenOCD target 脚本名称（不带 target/ 前缀，如 stm32f4x.cfg 或 stm32h7x.cfg）后重试。"],
        false
    ],
    INVALID_DEBUGGER: [
        "configuration",
        "调试器接口脚本名称无效或不安全。",
        ["使用合法的 OpenOCD interface 脚本名称（不带 interface/ 前缀，如 cmsis-dap.cfg 或 stlink.cfg）后重试。"],
        false
    ],
    "deployment.profileRequired": [
        "configuration",
        "当前工作区未配置或未选择多镜像部署方案（.vscode/emberprobe.json）；单 ELF 烧录无需传入 profile 或 scope。",
        [
            "若只需烧录单个 ELF，省略 profile 与 scope 直接调用 flash_plan({ elf }) 预检，或直接调用 flash_program({ elf })；多镜像部署请先配置 .vscode/emberprobe.json。"
        ],
        false
    ],
    "deployment.profileMissing": [
        "configuration",
        "指定的部署方案在 .vscode/emberprobe.json 中不存在。",
        [
            "单 ELF 烧录请省略 profile 与 scope 直接调用 flash_plan({ elf }) 或 flash_program({ elf })；如需多镜像部署，先调用无参 flash_plan 查看可用 profiles。"
        ],
        false
    ],
    "deployment.invalid": [
        "input",
        "部署方案配置或参数无效。",
        ["核对 profile/scope 参数与 .vscode/emberprobe.json 格式后重试。"],
        false
    ],
    "deployment.trust": ["permission", "多镜像部署需要受信任的工作区。", ["先在 IDE 中信任当前工作区后重试。"], false],
    BUILD_WORKSPACE_REQUIRED: [
        "build",
        "构建需要单个受信任的工作区文件夹。",
        ["确认 IDE 打开了单一且受信任的项目工作区后重试。"],
        false
    ],
    BUILD_CANCELLED: [
        "cancelled",
        "构建请求已被用户取消或中止。",
        ["用 {{method:build.status}} 确认当前构建状态，按需重新发起。"],
        false
    ],
    "flash.buildFailed": [
        "build",
        "项目构建命令返回非零退出码。",
        [
            "检查 details.stage、details.exitCode 与 details.diagnosticTail 中的报错；若由 IDE CMake Tools 返回 -1 且给出 details.availablePresets，可在 project_build 中显式传入 preset 重试。"
        ],
        false
    ],
    "flash.buildCancelled": [
        "cancelled",
        "CMake/IDE 构建已被取消或中断。",
        ["用 {{method:build.status}} 确认没有残留构建后按需重试。"],
        false
    ],
    "flash.buildCommandMissing": [
        "environment",
        "未找到 cmake 可执行文件或构建工具。",
        ["安装 CMake 并确保其在 PATH 或 IDE 工具链配置中可用后重试。"],
        false
    ],
    "flash.buildDirNotFound": [
        "build",
        "未找到可用的 CMake 构建目录（CMakeCache.txt）或匹配的 preset。",
        ["先配置 CMake 构建目录或在 project_build 中传入有效的 preset（与 CMakePresets.json 一致）。"],
        false
    ],
    "flash.buildBusy": [
        "resource_conflict",
        "当前已有构建任务正在运行。",
        ["用 {{method:build.status}} 等待当前构建结束后重试。"],
        true
    ],
    "flash.buildUntrusted": [
        "permission",
        "工作区未受信任，禁止自动执行构建命令。",
        ["请用户在 IDE 中信任该工作区后重试。"],
        false
    ],
    "flash.saveFailed": [
        "build",
        "构建前未能保存当前工作区中的脏文件（或存在未命名未保存文档）。",
        ["检查 IDE 中是否有未命名或只读的脏文件，手动保存后重试构建。"],
        false
    ],

    // --- OpenOCD, Probe, Target & Flash ---
    OPENOCD_NOT_READY: [
        "environment",
        "OpenOCD 未安装、路径无效或尚未通过 EmberProbe 检测。",
        ["在 EmberProbe 侧边栏安装 OpenOCD，或修正 openocdPath。"],
        false
    ],
    OPENOCD_NOT_FOUND: [
        "environment",
        "找不到可用的 OpenOCD 可执行文件。",
        ["在 EmberProbe 侧边栏安装内置 OpenOCD，或通过 {{config}} 配置有效的 openocdPath。"],
        false
    ],
    OPENOCD_EXECUTABLE_MISMATCH: [
        "configuration",
        "执行阶段解析到的 OpenOCD 可执行文件路径与预检计划不一致。",
        ["重新执行 flash_plan 获取最新预检计划后重试。"],
        true
    ],
    OPENOCD_EXECUTABLE_UNSUPPORTED: [
        "environment",
        "配置的 OpenOCD 可执行文件不受支持或校验失败。",
        ["改用 EmberProbe 内置 OpenOCD 或官方构建版本。"],
        false
    ],
    OPENOCD_SCRIPTS_NOT_FOUND: [
        "environment",
        "找不到 OpenOCD scripts 目录。",
        ["检查 OpenOCD 安装完整性或重新安装内置 OpenOCD。"],
        false
    ],
    OPENOCD_CONFIG_INVALID: [
        "configuration",
        "OpenOCD 找不到所选探针或目标配置脚本。",
        ["检查 EmberProbe 调试器、MCU target 与 openocdPath 配置。"],
        false
    ],
    OPENOCD_CONFIG_NOT_FOUND: [
        "configuration",
        "指定的 OpenOCD 脚本文件不存在。",
        ["用 {{config}} 核对 debugger（不带 interface/ 前缀）与 mcu（不带 target/ 前缀）配置。"],
        false
    ],
    OPENOCD_TARGET_INVALID: [
        "configuration",
        "OpenOCD target 参数无效。",
        ["通过 {{config}} 修正 mcu 目标脚本配置。"],
        false
    ],
    OPENOCD_TRANSPORT_INVALID: [
        "configuration",
        "指定的调试传输协议（transport）不受支持或与探针冲突。",
        ["通过 {{config}} 将 transport 设为 auto、swd 或 jtag 后重试。"],
        false
    ],
    OPENOCD_RESET_CONFIG_INVALID: [
        "configuration",
        "OpenOCD reset_config 参数无效。",
        ["修正复位配置参数后重试。"],
        false
    ],
    OPENOCD_RTOS_INVALID: [
        "configuration",
        "OpenOCD RTOS 配置参数无效。",
        ["核对 emberprobe.rtos 配置项后重试。"],
        false
    ],
    OPENOCD_TCP_INVALID: [
        "configuration",
        "OpenOCD TCP 端口配置无效。",
        ["检查 tclPort 等端口设置是否为合法端口号。"],
        false
    ],
    OPENOCD_TARGET_PORT_INVALID: ["configuration", "调试目标端口配置无效。", ["检查多核/目标端口配置后重试。"], false],
    OPENOCD_FLASH_PRESET_INVALID: [
        "configuration",
        "OpenOCD 烧录预设值无效。",
        ["通过 {{config}} 修正 openocdFlashPreset。"],
        false
    ],
    OPENOCD_FLASH_TARGET_REQUIRED: [
        "configuration",
        "OpenOCD 烧录计划缺少目标 MCU 配置。",
        ["通过 {{config}} 配置 mcu 后重试。"],
        false
    ],
    OPENOCD_CONNECTION_TIMEOUT: [
        "connection_timeout",
        "OpenOCD 与探针或 MCU 通信超时。",
        ["检查 USB、目标供电和调试接线，必要时降低 adapter speed。"],
        true
    ],
    OPENOCD_START_FAILED: [
        "openocd",
        "OpenOCD 未能建立采样或硬件连接。",
        ["根据 details.openocdTail 判断探针、目标供电、接线或配置问题。"],
        true
    ],
    OPENOCD_TIMEOUT: [
        "timeout",
        "OpenOCD 单次命令执行超时。",
        ["检查探针连接、目标供电与复位状态，必要时降低 adapterSpeedKhz。"],
        true
    ],
    OPENOCD_RPC_TIMEOUT: [
        "timeout",
        "OpenOCD Tcl RPC 通道响应超时。",
        ["检查目标是否进入死锁或低功耗状态，必要时停止并重建会话。"],
        true
    ],
    OPENOCD_TCL_ERROR: [
        "openocd",
        "OpenOCD Tcl 命令返回错误。",
        ["查看 message 与 details 判断具体寄存器或目标状态错误。"],
        true
    ],
    OPENOCD_TCL_PROTOCOL_ERROR: ["openocd", "OpenOCD Tcl 协议帧解析异常。", ["停止并重建采样或调试会话后重试。"], true],
    OPENOCD_MEMORY_RESPONSE_ERROR: [
        "openocd",
        "OpenOCD 返回的内存读取格式异常。",
        ["检查目标是否复位或 SWD 通信不稳定。"],
        true
    ],
    OPENOCD_OUTPUT_LIMIT: [
        "openocd",
        "OpenOCD 输出超过安全缓冲上限。",
        ["检查是否发生高频报错循环并核对调试脚本配置。"],
        false
    ],
    TCL_PORT_IN_USE: [
        "resource_conflict",
        "OpenOCD Tcl 端口被其他进程占用。",
        ["关闭残留 OpenOCD/调试会话，或更换 EmberProbe tclPort。"],
        true
    ],
    TCL_PORT_UNAVAILABLE: [
        "resource_conflict",
        "无法为 OpenOCD 分配可用的本地 Tcl 端口。",
        ["检查本地端口占用或通过 {{config}} 更换 tclPort 后重试。"],
        true
    ],
    PROBE_BUSY: [
        "resource_conflict",
        "调试探针正被下载、调试、芯片信息读取或另一个采样任务占用。",
        [
            "根据 details.activeOperation 确认占用方（如 liveWatch、debug、download、rtt），等待完成或先停止对应会话后重试。",
            "若 details.activeOperation 为 debug 且 debugState 为 running，请用户暂停目标后重试。"
        ],
        true
    ],
    STALE_PROBE_LEASE: [
        "resource_conflict",
        "探针租约已被其他操作回收或释放。",
        ["确认当前没有并发硬件操作后重试。"],
        true
    ],
    INVALID_PROBE_OPERATION: ["input", "未知的探针租约操作类型。", ["检查调用方参数。"], false],
    PROBE_NOT_FOUND: [
        "probe_connection",
        "未找到或无法打开配置的调试探针。",
        ["检查探针 USB 连接与驱动。", "确认所选调试器型号正确，并关闭其他调试软件。"],
        true
    ],
    PROBE_PERMISSION_DENIED: [
        "probe_connection",
        "操作系统拒绝访问调试探针。",
        [
            "检查 USB 驱动、权限以及是否有其他程序占用探针。",
            "Linux 上需安装 udev 规则（openocd/contrib/60-openocd.rules，执行 sudo cp 后 udevadm control --reload）或将用户加入 plugdev 等设备组，并重新插拔探针。"
        ],
        true
    ],
    PROBE_SELECTION_REQUIRED: [
        "probe_selection",
        "检测到多个匹配的调试探针或探针选择存在歧义，EmberProbe 拒绝盲选。",
        ["调用 probe_list（可设 scanTargets: true 查看芯片 ID）确认目标探针后，调用 probe_select(deviceId) 显式选择。"],
        false
    ],
    PROBE_SELECTION_INVALID: [
        "probe_selection",
        "传入的探针 deviceId 或参数无效。",
        ["先调用 probe_list 获取精确的 deviceId，再传给 probe_select。"],
        false
    ],
    PROBE_SELECTED_NOT_FOUND: [
        "probe_selection",
        "所选探针已断开或不在当前已连接列表中。",
        ["重新插拔探针，调用 probe_list 刷新列表并重新用 probe_select 选择。"],
        true
    ],
    PROBE_SELECTION_LOCKED: [
        "probe_selection",
        "当前接口脚本已固定设备选择，不允许从探针列表覆盖。",
        ["如需自由切换探针，请更换非固定设备的通用调试器脚本。"],
        false
    ],
    PROBE_SERIAL_INVALID: ["configuration", "探针序列号格式无效。", ["核对 probe_list 中的实际序列号后重试。"], false],
    PROBE_IDENTITY_UNVERIFIED: [
        "probe_selection",
        "当前探针缺少可验证的唯一身份或 USB 清单不完整，拒绝自动放行高风险操作。",
        ["检查 USB 连接并调用 probe_list 刷新清单；若使用匿名/无序列号探针，请按提示完成单次确认。"],
        false
    ],
    PROBE_IDENTITY_AMBIGUOUS: [
        "probe_selection",
        "多个物理探针共享相同的序列号或标识，无法唯一区分。",
        ["仅保留目标探针在线，或使用带唯一序列号的探针后重试。"],
        false
    ],
    PROBE_HLA_UNSUPPORTED: [
        "probe_connection",
        "当前 HLA（高级适配器）接口不支持该底层操作。",
        ["改用支持 DAP/SWD 的调试器或接口脚本后重试。"],
        false
    ],
    PROBE_CAPABILITY_UNKNOWN: [
        "probe_connection",
        "无法确定所选探针的能力边界。",
        ["核对 debugger 配置后重试。"],
        false
    ],
    PROBE_CONNECTION_BUSY_TIMEOUT: [
        "resource_conflict",
        "等待探针连接释放超时。",
        ["检查是否有卡住的采样或调试会话，必要时先停止后再重试。"],
        true
    ],
    PROBE_EXIT_UNCONFIRMED: [
        "probe_connection",
        "上一次探针子进程尚未确认退出，为防止并发抢占硬件已阻止新操作。",
        ["等待数秒后用 {{method:workspace.status}} 检查状态，或关闭残留硬件进程。"],
        true
    ],
    PROBE_TARGET_SCAN_CANCELLED: [
        "cancelled",
        "探针目标芯片扫描已取消。",
        ["按需重新调用 probe_list(scanTargets: true)。"],
        true
    ],
    PROBE_TARGET_MISMATCH: [
        "user_decision",
        "观测到的目标芯片身份与自动模式已记录的芯片不一致，操作已中止。",
        [
            "核对物理连接的目标板与供电状态；若确认已更换为预期开发板，调用 probe_select（rebindTarget: true）重新读取并绑定目标。"
        ],
        false
    ],
    TARGET_IDENTITY_ALL_ZERO: [
        "target_connection",
        "读到的芯片身份字段为全 0，目标可能处于低功耗/WFI、未启用 DBGMCU 时钟、未供电或 SWD 连接异常。",
        ["检查目标供电、复位与 SWD 接线，唤醒目标后重新调用 {{chipRead}} 确认芯片身份。"],
        true
    ],
    PROBE_DRIVER_UNSUPPORTED: [
        "probe_driver",
        "当前探针的 USB 驱动与所选后端不兼容（例如 Windows 上 J-Link 未切换到 WinUSB）。",
        ["请在 EmberProbe 侧边栏按提示切换探针 USB 驱动后重试。"],
        false
    ],
    PROBE_DRIVER_BUSY: ["probe_driver", "探针 USB 驱动切换正在进行中。", ["等待驱动切换完成后重试。"], true],
    PROBE_DRIVER_MISSING: ["probe_driver", "未检测到探针所需的 USB 驱动。", ["安装对应探针驱动后重试。"], false],
    PROBE_DRIVER_NOT_READY: ["probe_driver", "探针 USB 驱动尚未就绪。", ["等待系统完成设备重枚举后重试。"], true],
    PROBE_DRIVER_NOT_SWITCHABLE: [
        "probe_driver",
        "当前探针接口不支持自动切换 USB 驱动。",
        ["按设备管理器或官方工具手动配置驱动。"],
        false
    ],
    PROBE_DRIVER_INVALID_CHOICE: ["input", "无效的 USB 驱动选项。", ["仅可选择 winusb 或 segger。"], false],
    PROBE_DRIVER_SELECTION_CHANGED: [
        "probe_driver",
        "驱动切换前选中的探针已发生变化。",
        ["在侧边栏重新确认探针后再切换驱动。"],
        true
    ],
    PROBE_DRIVER_SELECTION_REQUIRED: [
        "probe_driver",
        "检测到多个 J-Link 探针，需先明确选择要切换驱动的设备。",
        ["在侧边栏选中目标 J-Link 后再操作。"],
        false
    ],
    PROBE_DRIVER_VERIFY_FAILED: [
        "probe_driver",
        "USB 驱动切换后验证未通过。",
        ["重新插拔探针并在侧边栏检查当前驱动状态。"],
        true
    ],
    PROBE_ACTION_UNSUPPORTED: ["backend", "当前后端不支持该探针卡片动作。", ["查看后端能力说明。"], false],
    ADAPTER_SPEED_INVALID: [
        "configuration",
        "SWD/JTAG 时钟频率（adapterSpeedKhz）无效。",
        ["通过 {{config}} 设置合法的整数 kHz 频率。"],
        false
    ],
    CMSIS_DAP_QUIRK_INVALID: ["configuration", "cmsisDapQuirk 配置值无效。", ["通过 {{config}} 修正该设置。"], false],
    DAP_POWER_DOWN_INVALID: [
        "configuration",
        "dapPowerDownOnExit 配置值无效。",
        ["通过 {{config}} 修正该设置。"],
        false
    ],
    TARGET_NOT_CONNECTED: [
        "target_connection",
        "调试器可用，但无法连接目标 MCU。",
        ["检查 MCU 供电及 SWDIO/SWCLK/GND/NRST 接线。", "确认 MCU target 配置与实际芯片一致。"],
        true
    ],
    TARGET_UNPOWERED: [
        "target_connection",
        "目标板未供电或目标电压过低。",
        ["检查目标板电源以及探针 VCC/GND 连接。"],
        true
    ],
    CHIP_NOT_READ: [
        "target_connection",
        "目标控制需要先读取一次芯片信息，以确定探针与目标连接。",
        ["先使用 {{chipRead}} 读取芯片信息，再重试。"],
        true
    ],
    CHIP_INFO_STALE: [
        "target_connection",
        "上次读取芯片信息后，探针或目标配置已变化。",
        ["重新使用 {{chipRead}} 读取芯片信息，确认目标后再重试。"],
        true
    ],
    CHIP_ACTION_INVALID: ["input", "不支持的目标控制动作。", ["仅支持 pause、continue 或 reset。"], false],
    CHIP_CONTROL_FAILED: [
        "target_connection",
        "执行目标暂停/继续/复位失败。",
        ["先用 {{chipRead}} 检查连接与供电后重试。"],
        true
    ],
    CHIP_READ_RUNNING: ["resource_conflict", "已有芯片信息读取正在执行。", ["等待当前读取完成后重试。"], true],
    FAULT_READ_FAILED: [
        "target_connection",
        "未能读取到故障寄存器。",
        ["检查探针连接与目标供电，确认 MCU target 配置与实际芯片一致。"],
        true
    ],
    FLASH_CONFIRMATION_REQUIRED: [
        "confirmation",
        "当前硬件后端要求烧录走显式 Flash 确认流程，不能通过无 attach 的 debug_control（action: start）隐式烧录。",
        ["先调用 flash_program 完成带确认的烧录，再使用 debug_control（action: attach）附加调试。"],
        false
    ],
    FLASH_CONFIRMATION_INVALID: [
        "user_decision",
        "烧录确认已过期、已使用，或烧录参数、目标、探针发生变化。",
        ["重新调用 flash_plan 或 flash_program 获取新的确认计划后再提交。"],
        false
    ],
    ELF_CHANGED_DURING_FLASH_CONFIRMATION: [
        "firmware",
        "授权后到执行前 ELF 文件摘要已发生变化，已中止烧录以防刷入错误固件。",
        ["重新调用 flash_plan / flash_program 核对新 ELF 后再烧录。"],
        false
    ],
    DEPLOYMENT_UNVERIFIED: [
        "firmware",
        "多镜像部署烧录后校验未通过或存在未验证镜像。",
        ["用 flash_verify 或 {{chipRead}} 核对目标状态，不要假设固件已成功写入。"],
        false
    ],
    ...DIAGNOSTICS_DATA,
    ...DIAGNOSTICS_EXTENDED,
    ...DIAGNOSTICS_EXTRA
};

module.exports = { DIAGNOSTICS };
