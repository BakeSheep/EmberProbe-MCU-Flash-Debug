"use strict";
const http = require("http");
const { locate } = require("./bridgeLocator");
const { DEFAULT_IMAGE_START_AND_STATE_TIMEOUT_MS } = require("../debug/timeouts");

const DIAGNOSTICS = {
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
        true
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
    BRIDGE_UNAVAILABLE: [
        "extension",
        "EmberProbe 扩展未激活、当前工作区未启用 Agent 访问，或找不到包含当前目录的 Agent Bridge。",
        [
            "确认已安装并启用 EmberProbe 扩展，并在 VS Code 中打开包含当前目录的工作区。",
            "若 details.bridgeDisabledFor 非空，请在 EmberProbe 侧边栏为该工作区启用 Agent 访问。",
            "在 VS Code 中重新加载当前工作区后重试。"
        ],
        true
    ],
    BRIDGE_AMBIGUOUS: [
        "extension",
        "多个 EmberProbe 窗口打开了同一文件夹，无法确定应连接哪一个。",
        [
            "从 details.instances 中按 hostApp、pid、startedAt 选择目标窗口，设置环境变量 EMBERPROBE_BRIDGE_INSTANCE=<instanceId> 后重试。",
            "或关闭多余的窗口后重试；EmberProbe 不会自动挑选实例。"
        ],
        false
    ],
    BRIDGE_PROTOCOL_MISMATCH: [
        "extension",
        "Agent Bridge 与当前 MCP 服务器的协议版本不兼容。",
        [
            "重新加载 VS Code，并从 EmberProbe 侧边栏检查客户端的 MCP 配置。",
            "若扩展版本较旧，请更新 EmberProbe 扩展并重新加载窗口。"
        ],
        false
    ],
    BRIDGE_DESCRIPTOR_INVALID: [
        "extension",
        "Agent Bridge 描述文件无效或来自不兼容版本。",
        ["重新加载 VS Code 窗口，让 EmberProbe 重建 Bridge。", "从 EmberProbe 侧边栏检查 MCP 连接。"],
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
    CONFIG_INCOMPLETE: [
        "configuration",
        "EmberProbe 尚未配置调试器或 MCU 目标。",
        ["使用 {{config}} 读取并补全 debugger 与 mcu 配置。"],
        false
    ],
    OPENOCD_NOT_READY: [
        "environment",
        "OpenOCD 未安装、路径无效或尚未通过 EmberProbe 检测。",
        ["在 EmberProbe 侧边栏安装 OpenOCD，或修正 openocdPath。"],
        false
    ],
    PROBE_BUSY: [
        "resource_conflict",
        "调试探针正被下载、调试、芯片信息读取或另一个采样任务占用。",
        [
            "等待当前操作结束，或先停止占用探针的操作后重试。",
            "若 details.activeOperation 为 debug 且 debugState 为 running，请用户暂停目标后重试。"
        ],
        true
    ],
    PROBE_NOT_FOUND: [
        "probe_connection",
        "OpenOCD 未找到或无法打开配置的调试探针。",
        ["检查探针 USB 连接与驱动。", "确认所选调试器型号正确，并关闭其他调试软件。"],
        true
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
    TCL_PORT_IN_USE: [
        "resource_conflict",
        "OpenOCD Tcl 端口被其他进程占用。",
        ["关闭残留 OpenOCD/调试会话，或更换 EmberProbe tclPort。"],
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
    OPENOCD_CONNECTION_TIMEOUT: [
        "connection_timeout",
        "OpenOCD 与探针或 MCU 通信超时。",
        ["检查 USB、目标供电和调试接线，必要时降低 adapter speed。"],
        true
    ],
    OPENOCD_CONFIG_INVALID: [
        "configuration",
        "OpenOCD 找不到所选探针或目标配置脚本。",
        ["检查 EmberProbe 调试器、MCU target 与 openocdPath 配置。"],
        false
    ],
    ELF_NOT_CONFIGURED: [
        "firmware",
        "EmberProbe 尚未选择用于解析变量的 ELF。",
        ["在侧边栏选择最新构建的 ELF 后重试。"],
        false
    ],
    ELF_READ_FAILED: [
        "firmware",
        "当前 ELF 不存在、不可读或正在被构建过程替换。",
        ["确认 ELF 路径有效并等待构建完成后重试。"],
        true
    ],
    ELF_CHANGED: [
        "firmware",
        "采样期间 ELF 已变化，旧变量地址不再可信。",
        ["重新发起读取，让 EmberProbe 按最新 ELF 重新绑定变量。"],
        true
    ],
    VARIABLE_NOT_FOUND: [
        "variable_resolution",
        "当前最新 ELF 中没有该变量。",
        ["确认变量名，必要时使用 {{list}} 检查 ELF 符号。"],
        false
    ],
    AMBIGUOUS_VARIABLE: [
        "variable_resolution",
        "变量名的大小写无关匹配不唯一。",
        ["使用 {{list}} 查看候选项并提供精确名称。"],
        false
    ],
    VARIABLE_AMBIGUOUS: [
        "variable_resolution",
        "同名变量（如各 .c 文件中的 static）分布在多个编译单元，EmberProbe 拒绝默认选择其中一项。",
        [
            "从 details.candidates 中按源文件选择目标，改用其 name（如 main.c::g_cfg）或 '路径后缀'::变量名 重试。",
            "写入前必须确认所选编译单元就是用户要修改的变量。"
        ],
        false
    ],
    AGENT_READ_CANCELLED: ["cancelled", "Agent 采样已被用户或其他操作取消。", ["仅在仍需要数据时重新发起读取。"], true],
    OPENOCD_START_FAILED: [
        "openocd",
        "OpenOCD 未能建立采样连接。",
        ["根据 details.openocdTail 判断探针、目标供电、接线或配置问题。"],
        true
    ],
    WRITE_CONFIRMATION_INVALID: [
        "user_decision",
        "变量写入确认已过期、已使用，或写入内容发生变化。",
        ["重新请求写入摘要，并在聊天中获得用户明确授权后使用新的 confirmationId。"],
        false
    ],
    WRITE_NOT_ALLOWED: [
        "write_safety",
        "目标不可写入：可能不在可写 RAM（.data/.bss 或 linker heap-stack）内，或是 const、指针本体、容器内部字段、越界元素、只读键/集合或位域。",
        [
            "确认目标是可变的非 const 标量成员或容器可写元素（map 仅允许写 .second，set/字符串/指针本体只读）。",
            "裸指针与动态成员需通过 -> 或 .value 显式解引用到可写 RAM 中的标量叶子。"
        ],
        false
    ],
    WRITE_TARGET_CHANGED: [
        "write_safety",
        "动态写入目标的指针/容器描述符、目标世代或连接状态在规划与执行之间发生变化，EmberProbe 已中止以防写错地址。",
        [
            "检查 details.written、details.writtenItems 与 details.resultUnknown 核对目标内存是否已部分改动。",
            "请先重新读取变量当前值再决定是否重试，并重新请求写入计划，不要复用旧的 confirmationId。"
        ],
        false
    ],
    LIVE_WRITE_BUDGET_EXCEEDED: [
        "write_safety",
        "动态写入前后的描述符校验次数、字节数或事务时间超出单批安全预算。",
        [
            "减少单次写入的变量数量或缩短深层链表/多容器路径，拆分为多批小请求。",
            "在调试暂停态或较低总线负载下重试，避免超时。"
        ],
        false
    ],
    WRITE_TYPE_UNKNOWN: [
        "write_safety",
        "ELF 中缺少可验证的 DWARF 标量类型，EmberProbe 拒绝猜测写入编码。",
        ["使用包含 DWARF 调试信息的 Debug ELF 重新构建并选择固件。"],
        false
    ],
    ELF_CHANGED_DURING_WRITE_CONFIRMATION: [
        "write_safety",
        "请求确认后 ELF 已变化，旧变量地址不再可信。",
        ["检查新的 ELF 和写入目标后，重新提交写入请求并再次确认。"],
        false
    ],
    INVALID_WRITE_VALUE: [
        "write_safety",
        "写入值超出目标类型范围或非法。",
        ["按变量类型（u8/i8/u16/i16/u32/i32/f32/u64/i64/f64）提供范围内的值；64 位整数请使用十进制字符串保持精度。"],
        false
    ],
    LIVE_PANEL_NOT_OPEN: [
        "live_watch",
        "没有可用的实时图表面板，无法读取其历史缓冲。",
        ["打开“实时变量图表”面板并采集数据后重试。"],
        true
    ],
    INVALID_CSV_RANGE: [
        "live_watch",
        "CSV 导出时间范围无效。",
        [
            "优先使用 {{last}}，或使用带日期且以 Z 结尾的 ISO 8601 UTC 时间戳。",
            "检查 details.requestedRange.resolvedUtc 中的实际区间。"
        ],
        false
    ],
    CSV_SERIES_NOT_FOUND: [
        "live_watch",
        "所选曲线不在目标图表面板的历史缓冲中。",
        ["检查变量名和 {{panel}} 编号，或省略 {{csvVariables}} 导出全部有数据的曲线。"],
        false
    ],
    CSV_EXPORT_EMPTY: [
        "live_watch",
        "所选曲线或时间区间内没有可导出的采样点；常见原因是把 UTC 时刻作为本机 HH:MM 传入。",
        [
            "优先用 {{last}} 指定相对区间，或传入以 Z 结尾的完整 ISO 8601 UTC 时间戳。",
            "检查 details.requestedRange.resolvedUtc 与 localTimeZone，再判断是否需要扩大范围。"
        ],
        true
    ],
    CSV_EXPORT_TIMEOUT: ["live_watch", "读取图表历史缓冲超时。", ["确认目标图表面板仍然打开，然后重试一次。"], true],
    WRITE_VERIFY_FAILED: [
        "write_safety",
        "写入后回读不一致，固件可能在每个循环中重写该变量。",
        ["向用户说明变量被固件持续覆写的可能，不要盲目重试。"],
        true
    ],
    WRITE_READBACK_FAILED: [
        "write_safety",
        "写入命令已执行，但随后回读失败，无法确认目标中的当前值。",
        ["先只读确认该变量的当前值，再决定是否重试；回读持续失败时检查调试连接和采样负载。"],
        false
    ],
    UNSUPPORTED_VARIABLE: [
        "variable_resolution",
        "变量不是受支持的标量（或尝试写入整个复合类型）。",
        ["写入时请指定单个标量叶子路径，如 sensor.x 或 buf[0]。"],
        false
    ],
    COMPOSITE_LAYOUT_MISSING: [
        "variable_resolution",
        "变量是复合类型，但当前 ELF 缺少可用的 DWARF 布局信息，无法展开成员。",
        [
            "使用包含 DWARF 调试信息的 Debug 构建重新编译（-g 且不 strip），并在 EmberProbe 侧边栏重新选择 ELF 后重试。",
            "单个标量变量的读取不受影响。"
        ],
        false
    ],
    INVALID_VARIABLE_PATH: [
        "variable_resolution",
        "变量成员路径无效：基名不是复合类型，或路径无法在布局中解析。",
        ["确认路径写法，如 sensor.x、buf[0]、buf[1:5]。", "使用 {{list}} 检查 ELF 符号与展开能力。"],
        false
    ],
    CONFIG_KEY_FORBIDDEN: [
        "configuration",
        "该配置键不允许通过 Agent Bridge 修改（如 backend、samplingBackend、probeRsChip、probeRsNativePath、probeRsTargetDescription）。",
        ["硬件后端及 probe-rs 芯片/helper 等安全敏感配置请在 VS Code 设置或 EmberProbe 侧边栏中由用户修改。"],
        false
    ],
    CONFIG_UPDATE_CANCELLED: [
        "cancelled",
        "调用取消或工作区变化，设置未开始保存。",
        ["用 {{config}} 核对当前设置。"],
        false
    ],
    CONFIG_UPDATE_STALE: ["configuration", "待保存的设置在确认期间被修改。", ["用 {{config}} 查看当前值。"], false],
    FAULT_READ_FAILED: [
        "target_connection",
        "未能读取到故障寄存器。",
        ["检查探针连接与目标供电，确认 MCU target 配置与实际芯片一致。"],
        true
    ],
    SVD_NOT_CONFIGURED: [
        "configuration",
        "当前工作区没有绑定 SVD 文件。",
        ["使用 {{configSvd}} 选择 SVD，或在 EmberProbe 侧边栏选择/下载官方 SVD。"],
        false
    ],
    SVD_READ_FAILED: ["configuration", "已绑定的 SVD 文件不存在或不可读。", ["重新选择 SVD 后重试。"], true],
    SVD_TARGET_NOT_FOUND: [
        "peripheral_resolution",
        "SVD 中没有匹配的外设、寄存器或字段路径。",
        [
            "检查 details.invalidTargets 中的全部无效路径。",
            "使用 {{peripheralList}} 查看当前 SVD 的实际命名后，一次性修正整批请求。"
        ],
        false
    ],
    PERIPHERAL_READ_SIDE_EFFECT: [
        "peripheral_safety",
        "该寄存器的 SVD 声明读取会清除或改变硬件状态。",
        ["检查 SVD 中为该寄存器声明的读取副作用。"],
        false
    ],
    PERIPHERAL_READ_NOT_ALLOWED: [
        "peripheral_safety",
        "目标寄存器不允许读取。",
        ["检查 SVD 中的 access 属性并改用可读状态寄存器。"],
        false
    ],
    TARGET_NOT_PAUSED: [
        "debug_state",
        "SVD 外设读写或当前调试操作需要芯片已暂停。",
        ["使用 {{debugPause}} 暂停当前 EmberProbe 调试会话后重试。"],
        true
    ],
    INVALID_PERIPHERAL_WRITE_VALUE: [
        "peripheral_value",
        "写入值不是目标位宽内的数字，也不匹配该字段在 SVD 中声明的可精确写入枚举。",
        ["改用十进制或十六进制数值。", "如果 details.allowedEnumerations 非空，使用其中的枚举名。"],
        false
    ],
    PERIPHERAL_WRITE_NOT_ALLOWED: [
        "peripheral_safety",
        "目标不是普通 read-write 寄存器/字段，已拒绝写入。",
        ["检查 SVD access 属性，选择允许普通写入和回读的目标。"],
        false
    ],
    PERIPHERAL_WRITE_SEMANTICS_UNSUPPORTED: [
        "peripheral_safety",
        "SVD 声明了特殊写入语义，EmberProbe 拒绝猜测读改写行为。",
        ["请根据芯片参考手册在受控调试环境中手动处理。"],
        false
    ],
    PERIPHERAL_WRITE_CONFIRMATION_INVALID: [
        "user_decision",
        "外设写入确认已过期、已使用，或 SVD/会话/寄存器值/写入计划已变化。",
        ["重新请求写入计划，展示新的寄存器变化并再次获得用户确认。"],
        false
    ],
    PERIPHERAL_WRITE_VERIFY_FAILED: [
        "peripheral_safety",
        "外设写入后回读值不一致。",
        ["不要盲目重试；检查硬件自清零、时钟/复位状态和 SVD 是否匹配。"],
        true
    ],
    DEBUG_SESSION_NOT_ACTIVE: [
        "debug_state",
        "当前工作区没有活动的 EmberProbe 调试会话。",
        ["使用 {{debugStart}} 启动调试后重试。"],
        true
    ],
    DEBUG_SESSION_CONFLICT: [
        "resource_conflict",
        "当前工作区匹配到多个 EmberProbe 调试会话。",
        ["在 VS Code 中停止不需要的调试会话，保留唯一目标后重试。"],
        true
    ],
    DEBUG_ACTION_UNSUPPORTED: [
        "debug_capability",
        "当前调试会话不支持请求的操作或未声明对应 DAP 能力。",
        ["查看 debug.status 的 capabilities，确认当前会话的 DAP 能力后再选择操作。"],
        false
    ],
    DEBUG_STATE_INVALID: [
        "debug_state",
        "请求的调试操作与当前运行/暂停状态不匹配。",
        ["先使用 {{debugStatus}} 读取实际状态再选择控制命令。"],
        true
    ],
    INVALID_DEBUG_START: [
        "debug_configuration",
        "调试启动参数无效：attach 必须是布尔值。",
        ["启动时省略 attach 进行复位调试，或传 true 以不复位方式附加。"],
        false
    ],
    INVALID_DEBUG_THREAD: [
        "debug_configuration",
        "调试线程 ID 必须是正整数。",
        ["省略 {{thread}} 让 EmberProbe 使用当前停止线程，或提供有效 ID。"],
        false
    ],
    DEBUG_MEMORY_READ_UNSUPPORTED: [
        "debug_capability",
        "当前调试会话未声明 DAP readMemory 能力。",
        ["确认当前调试会话支持内存读取后重试。"],
        false
    ],
    DEBUG_MEMORY_WRITE_UNSUPPORTED: [
        "debug_capability",
        "当前调试会话未声明 DAP writeMemory 能力。",
        ["确认当前调试会话支持内存写入后重试。"],
        false
    ],
    DEBUG_CONTROL_TIMEOUT: [
        "debug_state",
        "调试适配器未在限时内返回期望的运行/暂停事件。",
        [
            "先运行 {{debugStatus}} 确认实际状态，不要自动重复发送原命令。",
            "如果目标仍在运行，且 {{pause}} 或 {{restart}} 也返回 DEBUG_CONTROL_TIMEOUT，由用户明确执行 {{stop}}，再执行 {{start}} 重建会话。"
        ],
        true
    ],
    DEBUG_CONTROL_BUSY: [
        "debug_state",
        "上一个调试控制操作尚未被 DAP 事件确认完成。",
        ["先运行 {{debugStatus}} 确认状态，再决定是否发送新操作；不要并发或自动重试。"],
        true
    ],
    DEBUG_INSPECTION_STALE: [
        "debug_state",
        "暂停上下文已变化，旧帧或变量句柄不可复用。",
        ["读取当前状态，并在暂停后重新列出线程、调用栈和作用域。"],
        false
    ],
    DEBUG_EXPRESSION_REJECTED: [
        "debug_configuration",
        "表达式不是无副作用的变量路径：含赋值、自增/自减或函数调用。",
        ["改用变量或成员路径，如 sensor.pos.y、buf[3]、*ptr；修改变量请走写入确认流程。"],
        false
    ],
    MEMORY_REGION_NOT_ALLOWED: [
        "peripheral_safety",
        "原始内存读取只允许 Code 与 SRAM 区（0x00000000–0x3FFFFFFF）；外设、外部设备与系统区的读取可能有副作用。",
        ["读取外设寄存器使用 {{peripheralRead}}，它按 SVD 拒绝读有副作用的寄存器。"],
        false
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
    DEBUG_INSPECTION_INVALID: [
        "debug_configuration",
        "检查动作或分页参数无效。",
        ["使用 threads/stack/scopes/variables，分页数量限制为 1–100。"],
        false
    ],
    DEBUG_INSPECTION_UNSUPPORTED: [
        "debug_capability",
        "暂停对象检查和 RTOS 结构化快照需要原生 EmberProbe 调试器。",
        ["检查所选会话的调试器类型；不自动切换或重启会话。"],
        false
    ],
    DEBUG_TASK_EXITED: [
        "debug_state",
        "请求的任务已不在当前线程列表中。",
        ["重新读取线程列表并明确选择任务，不能用 TCB 地址代替线程 ID。"],
        false
    ],
    DEBUG_STATE_TRANSITION: [
        "debug_state",
        "调试执行控制正在进行。",
        ["等待控制操作完成，读取状态后再检查暂停数据。"],
        false
    ],
    DEBUG_INSPECTION_LIMIT: [
        "debug_state",
        "本次暂停的对象检查句柄已达到上限。",
        ["报告已读取的范围；下一次暂停后只展开必要对象。"],
        false
    ],
    BREAKPOINT_PATH_OUTSIDE_WORKSPACE: [
        "debug_safety",
        "源码断点路径超出了当前工作区。",
        ["使用当前项目内的源文件相对路径。"],
        false
    ],
    BREAKPOINT_SOURCE_NOT_FOUND: [
        "debug_configuration",
        "指定的断点源文件不存在。",
        ["检查 {{source}} 路径与工作区。"],
        false
    ],
    DATA_BREAKPOINT_SESSION_UNSUPPORTED: [
        "debug_configuration",
        "数据断点只能用于 EmberProbe 内置调试器会话。",
        ["使用 {{debugStart}} 启动内置调试器；不要改用外部 GDB 服务器。"],
        false
    ],
    DATA_BREAKPOINT_UNSUPPORTED: [
        "debug_value",
        "该变量不能设置数据断点：只支持 ELF 中的全局标量或叶子路径。",
        ["用 {{list}} 选择 1、2 或 4 字节的标量成员；结构体、位域和运行时显示路径不受支持。"],
        false
    ],
    DATA_BREAKPOINT_UNAVAILABLE: [
        "debug_value",
        "无法解析该变量的固定存储地址，或其宽度/对齐不适合硬件观察点。",
        ["根据 message 选择 1、2 或 4 字节且地址对齐的变量。"],
        false
    ],
    DATA_BREAKPOINT_FAILED: [
        "debug_resources",
        "调试器未能设置或更新数据断点，常见原因是硬件观察点比较器已用完。",
        ["先用 {{breakpoints}} 查看现有数据断点，按用户意见移除不需要的后再试。"],
        false
    ],
    BREAKPOINT_NOT_FOUND: [
        "debug_configuration",
        "没有找到要删除或切换的断点。",
        ["先使用 {{breakpoints}} 列出当前断点。"],
        false
    ],
    BACKEND_UNSUPPORTED: [
        "backend",
        "当前硬件后端不支持该操作。",
        ["用 {{config}} 查看当前后端与能力矩阵，必要时由用户在侧边栏切换硬件后端后重试。"],
        false
    ],
    BACKEND_BLOCKED: [
        "backend",
        "当前硬件后端尚未满足该操作的前置条件（如缺少芯片型号、helper 不可用或传输协议不匹配）。",
        ["根据 message 与 details 在侧边栏完成后端配置或修复 helper 后重试。"],
        false
    ],
    BACKEND_NOT_FOUND: [
        "backend",
        "请求的硬件后端未注册或不可用。",
        ["用 {{config}} 确认已注册的硬件后端并重新选择。"],
        false
    ],
    BACKEND_INVALID: ["backend", "硬件后端配置或连接标识无效。", ["检查后端设置与连接参数后重试。"], false],
    PROBE_SESSION_MISSING: [
        "probe_session",
        "当前没有可用于该操作的活动硬件会话。",
        ["先启动实时采样或调试会话后再重试。"],
        false
    ],
    PROBE_SESSION_STALE: [
        "probe_session",
        "当前硬件会话已过期或所属连接已变更。",
        ["重新读取状态或重连会话后再执行该操作。"],
        false
    ],
    PROBE_CONFIGURATION_BUSY: [
        "probe_busy",
        "当前仍有活动的探针会话或待生效的后端切换，暂时不能修改连接配置或启动新操作。",
        ["先停止当前采样、RTT 或调试会话，再修改配置或重试操作。"],
        true
    ],
    PROBE_CONFIGURATION_CHANGED: [
        "configuration",
        "操作执行或准备期间，硬件后端或探针连接配置已发生变化。",
        ["用 {{config}} 核对当前配置后重新发起操作。"],
        true
    ],
    FLASH_CONFIRMATION_REQUIRED: [
        "confirmation",
        "在 probe-rs 后端下，烧录必须走显式 Flash 确认流程，不能通过无 attach 的 debug_start 隐式烧录。",
        ["先调用 flash_program 完成带确认的烧录，再使用 debug_start（attach: true）附加调试。"],
        false
    ],
    DEBUG_ELF_SESSION_MISMATCH: [
        "configuration",
        "当前工作区选中的 ELF 与 probe-rs 会话校验的固件不一致。",
        ["用 {{config}} 重新选择与目标固件一致的 ELF，或重新烧录并重启会话。"],
        false
    ],
    ENDPOINT_INVALID: [
        "configuration",
        "端点地址格式无效（支持 usb、usb:<serial>、tcp:<host>:<port>、serial:<path>）。",
        ["核对端点格式并在设置中修正后重试。"],
        false
    ],
    PROBE_RS_NOT_INSTALLED: [
        "backend",
        "未找到可用的 probe-rs helper 组件。",
        ["在 VS Code 设置中检查 emberprobe.probeRsNativePath，重新安装对应平台扩展包，或切换回 OpenOCD 后端。"],
        false
    ],
    PROBE_RS_PACKAGE_INVALID: [
        "backend",
        "内置 probe-rs helper 包校验失败或清单不完整。",
        ["重新安装 EmberProbe 扩展，或在用户设置中指定有效的绝对路径 helper。"],
        false
    ],
    PROBE_RS_HELPER_PATH_INVALID: [
        "configuration",
        "emberprobe.probeRsNativePath 必须是绝对路径。",
        ["在用户设置中填入 probe-rs helper 的完整绝对路径，或留空使用内置版本。"],
        false
    ],
    PROBE_RS_CHIP_REQUIRED: [
        "configuration",
        "尚未为 probe-rs 后端选择具体的 MCU 型号（emberprobe.probeRsChip）。",
        ["请用户在 EmberProbe 侧边栏的 MCU 配置中选择精确的 probe-rs 芯片型号。"],
        false
    ],
    PROBE_RS_TARGET_INVALID: [
        "configuration",
        "自定义 probe-rs 目标 YAML 文件不可读或超出限制。",
        ["检查 emberprobe.probeRsTargetDescription 路径与文件大小后重试。"],
        false
    ],
    PROBE_RS_CATALOG_INVALID: [
        "backend",
        "probe-rs helper 返回了无效的探针或芯片目录数据。",
        ["检查 probe-rs helper 版本或切换回内置版本后重试。"],
        false
    ],
    PROBE_RS_PROBE_AMBIGUOUS: [
        "probe_selection",
        "多个已连接的探针匹配同一 USB 身份，probe-rs 无法唯一区分。",
        ["仅保留需要使用的一个探针后重新扫描并选择。"],
        false
    ],
    PROBE_RS_PROBE_INVENTORY_INCOMPLETE: [
        "probe_selection",
        "USB 枚举未完成，无法确认所选探针身份。",
        ["刷新已连接探针列表并确认 USB 连接稳定后重试。"],
        true
    ],
    PROBE_RS_HELPER_OLD: [
        "backend",
        "当前 probe-rs helper 版本过旧，不支持该操作。",
        ["更新扩展自带或用户配置的 probe-rs helper 后重试。"],
        false
    ],
    PROBE_RS_FAILED: [
        "target_connection",
        "probe-rs helper 执行硬件操作失败。",
        ["检查探针连接、芯片型号与目标供电，查看诊断详情后重试。"],
        true
    ],
    PROBE_RS_TIMEOUT: [
        "timeout",
        "probe-rs helper 响应超时。",
        ["先查询当前状态确认硬件状态，再检查探针连接或降低 SWD 时钟。"],
        true
    ],
    XRDAP_NATIVE_UNAVAILABLE: [
        "backend",
        "当前平台或扩展包未加载可用的 XR-DAP 原生库。",
        ["若同时支持 OpenOCD 将自动回退；否则请检查对应平台的扩展安装包。"],
        false
    ],
    XRDAP_OPENOCD_UNAVAILABLE: [
        "configuration",
        "当前显式配置的 XR-DAP 端点没有对应的 OpenOCD 接口回退路径。",
        ["核对 emberprobe.xrdap.spec 与探针连接，或在侧边栏选择匹配的 OpenOCD 接口脚本。"],
        false
    ],
    XRDAP_UNSUPPORTED_FIRMWARE: [
        "backend",
        "当前 XR-DAP 探针固件不支持该采样或写入功能。",
        ["升级 XR-DAP 探针固件，或使用 OpenOCD 回退模式。"],
        false
    ],
    XRDAP_UNSUPPORTED_PLAN: [
        "sampling",
        "当前监视计划超出 XR-DAP 硬件采样约束（如超过 32 项或包含非 RAM 地址）。",
        ["精简监视项至 32 个以内并仅监视可写 RAM 地址，或继续使用 OpenOCD 采样。"],
        false
    ],
    XRDAP_IO: [
        "target_connection",
        "XR-DAP 传输层发生 I/O 通信错误。",
        ["检查 USB/串口/TCP 链路稳定性与供电后重试。"],
        true
    ],
    XRDAP_TIMEOUT: [
        "timeout",
        "XR-DAP 探针通信超时。",
        ["检查探针连接与目标供电，必要时降低采样时钟频率后重试。"],
        true
    ],
    XRDAP_PROTOCOL: [
        "target_connection",
        "XR-DAP 协议解析或帧同步异常。",
        ["重新插拔探针或确认 XR-DAP 固件与扩展版本兼容后重试。"],
        true
    ],
    XRDAP_TARGET: [
        "target_connection",
        "XR-DAP 访问目标 MCU 内存或 SWD 链路失败。",
        ["检查目标供电、SWD 接线与复位状态后重试。"],
        true
    ],
    XRDAP_STATUS: [
        "target_connection",
        "XR-DAP 返回了硬件错误状态。",
        ["查看 details 中的底层状态并检查目标芯片连接。"],
        true
    ],
    XRDAP_SAMPLING_STOPPED: [
        "sampling",
        "XR-DAP 探针端采样已停止。",
        ["检查 sampling_status 并按需重新启动采样。"],
        true
    ],
    RTT_XRDAP_UNSUPPORTED: [
        "rtt",
        "当前 XR-DAP 探针固件或 RTT 控制块配置不支持在 XR-DAP 上直接运行 RTT。",
        ["配置精确 RTT 控制块地址或固件符号，或切换回 OpenOCD 采样后再启动 RTT。"],
        false
    ]
};

// Bridge methods by side effect: read-only methods may be retried once after a transport timeout if their preconditions
// still hold. Any other (state-changing) method has an unknown result after a timeout: query the actual state and never
// resend automatically. Unknown methods are treated as state-changing.
const READ_ONLY_METHODS = new Set([
    "cubemx.inspect",
    "cubemx.query",
    "config.get",
    "probe.list",
    "elf.analyze",
    "memory.source.get",
    "svd.list",
    "debug.status",
    "debug.inspect",
    "rtos.status",
    "rtos.snapshot",
    "debug.breakpoints.list",
    "peripherals.list",
    "debug.evaluate",
    "memory.read",
    "variables.list",
    "kittylink.slots",
    "watch.list",
    "chart.panels.list",
    "chart.history.status"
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
    "sampling.status",
    "rtt.status",
    "rtt.read",
    "uart.status",
    "kittylink.slots",
    "rtt.input.permission",
    "deployment.plan",
    "flash.permission",
    "variables.write.permission",
    "cubemx.permission"
]);

// These calls may perform a one-time USB driver installation before reading hardware.
const DRIVER_SETUP_METHODS = new Set([
    "chip.read",
    "target.control",
    "fault.read",
    "peripherals.read",
    "variables.read",
    "variables.sample",
    "variables.write",
    "variables.exportCsv",
    "sampling.start",
    "rtt.start",
    "debug.start",
    "flash.execute",
    "flash.program",
    "flash.verify"
]);

// Queries that confirm the real outcome after a state-changing call times out; unlisted methods get a generic hint.
const STATUS_QUERY_FOR = {
    "rtt.start": "rtt.status",
    "rtt.stop": "rtt.status",
    "rtt.configure": "rtt.status",
    "rtt.record": "rtt.status",
    "rtt.write": "rtt.read",
    "uart.configure": "uart.status",
    "kittylink.connectAll": "kittylink.slots",
    "uart.close": "uart.status",
    "uart.read": "uart.status",
    "uart.write": "uart.status",
    "chip.read": "probe.list",
    "fault.read": "probe.list",
    "peripherals.read": "probe.list",
    "variables.read": "probe.list",
    "variables.sample": "probe.list",
    "variables.exportCsv": "probe.list",
    "cubemx.execute": "cubemx.inspect",
    "config.set": "config.get",
    "probe.select": "probe.list",
    "probe.scan.targets": "probe.list",
    "svd.bind": "svd.list",
    "svd.download": "svd.list",
    "memory.source.set": "memory.source.get",
    "debug.start": "debug.status",
    "debug.control": "debug.status",
    "target.control": "chip.read",
    "watch.add": "watch.list",
    "watch.remove": "watch.list",
    "chart.history.clear": "chart.history.status",
    "sampling.configure": "sampling.status",
    "debug.breakpoints.update": "debug.breakpoints.list",
    "peripherals.write": "peripherals.read",
    "variables.write": "variables.read"
};

function isReadOnlyMethod(method) {
    return READ_ONLY_METHODS.has(method);
}

// RTOS snapshots and paused-object inspection are only provided by the native emberprobe debugger.
function requiresNativeSession(operation) {
    return typeof operation === "string" && (operation.startsWith("rtos.") || operation === "debug.inspect");
}

// Diagnostic placeholders render tool and parameter names and attach the corresponding Bridge actions.
const RENDERINGS = {
    config: { label: "config_get 与 config_set 工具", methods: ["config.get", "config.set"] },
    configSvd: { label: "config_set（values.svd）", methods: ["config.set"] },
    list: { label: "variables_list（query）", methods: ["variables.list"] },
    chipRead: { label: "chip_read", methods: ["chip.read"] },
    peripheralRead: { label: "peripherals_read", methods: ["peripherals.read"] },
    peripheralList: { label: "peripherals_list（query）", methods: ["peripherals.list"] },
    debugStart: { label: "debug_start", methods: ["debug.start"] },
    debugPause: { label: "debug_control（action: pause）", methods: ["debug.control"] },
    debugStatus: { label: "debug_status", methods: ["debug.status"] },
    pause: { label: "debug_control（action: pause）", methods: ["debug.control"] },
    restart: { label: "debug_control（action: restart）", methods: ["debug.control"] },
    stop: { label: "debug_control（action: stop）", methods: ["debug.control"] },
    start: { label: "debug_start", methods: ["debug.start"] },
    thread: { label: "threadId", methods: [] },
    source: { label: "file 参数", methods: [] },
    breakpoints: { label: "debug_breakpoints_list", methods: ["debug.breakpoints.list"] },
    last: { label: "lastSeconds", methods: [] },
    panel: { label: "panelId", methods: [] },
    csvVariables: { label: "variables", methods: [] }
};

function renderSuggestions(texts, methodLabel = (method) => method) {
    const methods = new Set();
    const suggestedActions = texts.map((text) =>
        String(text).replace(/\{\{([a-zA-Z]+)(?::([^}]*))?\}\}/g, (match, key, value) => {
            if (key === "method") {
                if (value) methods.add(value);
                if (value) return methodLabel(value);
                return "对应的状态查询工具";
            }
            const rendering = RENDERINGS[key];
            if (!rendering) return match;
            for (const method of rendering.methods) methods.add(method);
            return rendering.label;
        })
    );
    return { suggestedActions, actions: Array.from(methods, (method) => ({ method })) };
}

function diagnosticForError(error, context = {}) {
    let code = error?.code || "UNKNOWN_ERROR";
    if (code === "ECONNREFUSED" || code === "ECONNRESET") code = "BRIDGE_UNAVAILABLE";
    const preset = DIAGNOSTICS[code] || [];
    const details = { ...(error?.details || {}) };
    let retryable = error?.retryable ?? preset[3] ?? false;
    let suggestedActions = error?.suggestedActions || preset[2] || ["保留本诊断并检查 EmberProbe 与当前硬件后端日志。"];
    // RTOS snapshots and paused-object inspection need a native emberprobe session; suggested actions must say how to
    // start one.
    if (requiresNativeSession(context.operation || details.method)) {
        if (code === "DEBUG_SESSION_NOT_ACTIVE" && !error?.suggestedActions)
            suggestedActions = [
                "RTOS 快照与暂停对象检查需要原生 emberprobe 调试会话：使用 {{debugStart}} 启动后重试。"
            ];
        else if (code === "DEBUG_SESSION_CONFLICT" && !error?.suggestedActions)
            suggestedActions = ["在 VS Code 中停止多余的调试会话，保留唯一的原生 emberprobe 会话后重试。"];
        else if (code === "TARGET_NOT_PAUSED" && !error?.suggestedActions)
            suggestedActions = ["使用 {{debugPause}} 暂停原生 emberprobe 会话后重试。"];
    }
    // A transport timeout has no server result: read-only methods may be retried once if preconditions are unchanged;
    // state-changing methods have an unknown result, so query the actual state, never resend automatically, and never
    // claim the request was cancelled.
    if (code === "BRIDGE_TIMEOUT") {
        const method = details.method || context.operation || "";
        const readOnly = isReadOnlyMethod(method);
        details.resultUnknown = !readOnly;
        if (error?.retryable === undefined) retryable = readOnly;
        if (!error?.suggestedActions)
            suggestedActions = readOnly
                ? [
                      "超时只说明未在预算内收到响应，不代表请求失败；先区分事实与假设。",
                      "这是只读查询：前置条件不变时最多重试一次，仍超时则保留诊断并检查 Bridge 与扩展状态。"
                  ]
                : [
                      "超时只说明未在预算内收到响应；这是状态变更请求，成败未知，需核对实际状态后再判断。",
                      `先用 {{method:${STATUS_QUERY_FOR[method] || ""}}} 核对实际状态，再决定下一步；不要自动重发该请求。`,
                      "确认未生效且前置条件允许后，才可重新发起。"
                  ];
    }
    const rendered = renderSuggestions(suggestedActions, context.methodLabel);
    return {
        ok: false,
        type: "diagnostic",
        operation: context.operation || "",
        error: {
            code,
            category: error?.category || preset[0] || "unknown",
            stage: error?.stage || context.stage || "request",
            message: error?.message || String(error),
            likelyCause:
                error?.likelyCause || preset[1] || "当前错误未能自动归类，请结合 message 与 details 继续判断。",
            retryable,
            suggestedActions: rendered.suggestedActions,
            actions: rendered.actions,
            details
        }
    };
}

// Client labels are URI-encoded for the Bridge audit log. Authentication uses the separate bearer token.
function channelHeaders(channel) {
    const headers = { "X-EmberProbe-Channel": "mcp" };
    if (channel.client) headers["X-EmberProbe-Client"] = encodeURIComponent(channel.client);
    return headers;
}

function send(located, channel, method, params, budget, signal) {
    const info = located.descriptor;
    const body = Buffer.from(JSON.stringify({ method, params: params || {} }));
    const startedAt = Date.now();
    return new Promise((resolve, reject) => {
        const request = http.request(
            {
                host: info.host,
                port: info.port,
                path: "/v1/call",
                method: "POST",
                headers: {
                    Authorization: `Bearer ${info.token}`,
                    "Content-Type": "application/json",
                    "Content-Length": body.length,
                    ...channelHeaders(channel)
                },
                timeout: budget,
                signal
            },
            (response) => {
                const chunks = [];
                response.on("data", (chunk) => chunks.push(chunk));
                response.on("end", () => {
                    try {
                        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                        if (!payload.ok) {
                            const error = new Error(payload.error?.message || "Agent Bridge request failed");
                            Object.assign(error, payload.error || {});
                            reject(error);
                        } else resolve(payload.result);
                    } catch (error) {
                        reject(error);
                    }
                });
            }
        );
        request.on("timeout", () =>
            request.destroy(
                Object.assign(new Error("Agent Bridge request timed out"), {
                    code: "BRIDGE_TIMEOUT",
                    details: { method, timeoutMs: budget, elapsedMs: Date.now() - startedAt }
                })
            )
        );
        request.on("error", (error) => {
            // Connection failures (ECONNREFUSED, ECONNRESET, ...) keep the original transport error code and method
            // context; diagnosticForError maps them to BRIDGE_UNAVAILABLE, described separately from request timeouts.
            const err = /** @type {NodeJS.ErrnoException & { details?: Record<string, unknown> }} */ (error);
            if (err && typeof err === "object" && !err.details)
                err.details = { method, transportError: err.code || "transport" };
            reject(err);
        });
        request.end(body);
    });
}

// Timeout errors report the effective (clamped) timeout budget and start time so agents can judge elapsed time and
// recovery.
function requestBudget(method, timeoutMs) {
    let defaultMs = DRIVER_SETUP_METHODS.has(method) ? 360000 : 20000;
    if (method === "config.set") defaultMs = 120000;
    if (method === "uart.read") defaultMs = 40000;
    if (method === "debug.start") defaultMs += DEFAULT_IMAGE_START_AND_STATE_TIMEOUT_MS;
    return Math.max(1000, Math.min(2147483647, Number(timeoutMs) || defaultMs));
}

// A refused registry connection never reached the Bridge. Retry discovery when its window is closing.
async function callVia(channel, workspace, method, params, timeoutMs, signal) {
    const budget = requestBudget(method, timeoutMs);
    const exclude = new Set();
    let refused;
    for (;;) {
        let located;
        try {
            located = locate(workspace, { exclude, instance: channel.instance, registryDir: channel.registryDir });
        } catch (error) {
            if (refused && error.code === "BRIDGE_UNAVAILABLE" && !error.details?.bridgeDisabledFor) throw refused;
            throw error;
        }
        try {
            const result = await send(located, channel, method, params, budget, signal);
            if (located.secondaryRoot && result && typeof result === "object" && !Array.isArray(result))
                return { ...result, bridge: { workspace: located.primaryWorkspace, notice: "BRIDGE_SECONDARY_ROOT" } };
            return result;
        } catch (error) {
            if (error?.code === "ECONNREFUSED" && located.source === "registry" && !exclude.has(located.instanceId)) {
                exclude.add(located.instanceId);
                refused = error;
                continue;
            }
            if (error?.code === "BRIDGE_TIMEOUT" && DRIVER_SETUP_METHODS.has(method)) {
                try {
                    const inventory = await callVia(channel, workspace, "probe.list", {}, 20000);
                    error.details = { ...error.details, driverInventory: inventory };
                } catch (queryError) {
                    error.details = {
                        ...error.details,
                        driverStatusQueryError: String(queryError?.code || queryError?.message || queryError)
                    };
                }
            }
            throw error;
        }
    }
}

function call(workspace, method, params, timeoutMs) {
    return callVia({}, workspace, method, params, timeoutMs);
}

module.exports = {
    call,
    callVia,
    diagnosticForError,
    isReadOnlyMethod,
    READ_ONLY_METHODS,
    OBSERVATION_METHODS,
    DRIVER_SETUP_METHODS,
    STATUS_QUERY_FOR,
    DIAGNOSTICS,
    RENDERINGS,
    renderSuggestions
};
