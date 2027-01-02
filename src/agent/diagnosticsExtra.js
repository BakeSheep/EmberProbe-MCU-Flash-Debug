"use strict";
// Additional error-code diagnostics covering RTT internals, Near-DAP, external GDB,
// shared debug groups, sampling archive, probe drivers, and multi-image deployment.
// Each entry is [category, likelyCause, suggestedActions, retryable].

const DIAGNOSTICS_EXTRA = {
    // --- Bridge HTTP / Core ---
    BRIDGE_ERROR: [
        "extension",
        "Agent Bridge 执行请求时发生未分类的内部错误。",
        ["检查 message、details 与 EmberProbe 扩展日志后再决定是否重试。"],
        false
    ],
    BAD_REQUEST: ["input", "发送到 Agent Bridge 的 HTTP 请求格式无效。", ["检查请求参数与编码后重试。"], false],
    UNAUTHORIZED: [
        "permission",
        "Agent Bridge 身份令牌校验失败。",
        ["重新调用 workspace_list 获取最新窗口连接信息后重试。"],
        false
    ],
    FORBIDDEN_HOST: [
        "permission",
        "Agent Bridge 拒绝了非本机回环来源的请求。",
        ["仅通过本机回环 MCP 服务器访问 EmberProbe Agent Bridge。"],
        false
    ],
    NOT_FOUND: [
        "extension",
        "请求的 Agent Bridge 端点不存在。",
        ["确认扩展与 MCP 服务器版本一致并重新加载窗口。"],
        false
    ],

    // --- Debug, Breakpoints, Inspection & Groups ---
    DEBUG_START_FAILED: [
        "debug_state",
        "启动或附加调试会话失败。",
        ["先用 {{debugStatus}} 与 {{config}} 检查 ELF、探针、MCU 配置及扩展日志，不要自动重复启动。"],
        false
    ],
    DEBUG_STOP_FAILED: [
        "debug_state",
        "停止当前调试会话失败。",
        ["用 {{debugStatus}} 检查会话是否仍在运行，必要时在 IDE 调试工具栏中手动停止。"],
        false
    ],
    INVALID_BREAKPOINT: [
        "input",
        "断点位置或参数无效（缺少 file/line/function，或行列号不是正整数）。",
        ["检查 type 与对应的 file/line/column、function 或 variable 参数后重试。"],
        false
    ],
    INVALID_BREAKPOINT_ACTION: ["input", "不支持的断点操作类型。", ["仅支持 add、remove、enable 或 disable。"], false],
    DEBUG_EVALUATION_FAILED: [
        "debug_value",
        "在当前暂停栈帧中求值表达式失败。",
        ["确认符号在当前作用域内可见、未优化掉且路径有效；复杂对象可改用 debug_inspect(action: variables) 展开。"],
        false
    ],
    DEBUG_THREAD_NOT_CURRENT: [
        "debug_state",
        "不能对处于阻塞/非运行态的 RTOS 任务执行单步（仅当前在 CPU 上运行的任务可单步）。",
        ["对当前运行任务（debug_status.threadId）执行单步，或在目标任务代码处设断点后执行 continue。"],
        false
    ],
    MEMORY_READ_FAILED: [
        "debug_value",
        "通过调试器读取目标内存区间失败（地址不可访问、总线错误或未映射）。",
        ["核对地址范围是否位于当前目标已映射的 Code/SRAM 区域，缩小区间后重试。"],
        false
    ],
    DEBUG_GROUP_BUSY: [
        "resource_conflict",
        "共享调试服务器仍被同组其他核心会话占用或正在初始化。",
        ["等待其他核心初始化或停止同组会话后再操作。"],
        true
    ],
    DEBUG_GROUP_CONFLICT: [
        "debug_configuration",
        "共享调试组配置冲突（目标、探针或端口设置不一致）。",
        ["核对多核共享调试组的配置，确保所有核心共享兼容的探针与目标脚本。"],
        false
    ],
    DEBUG_GROUP_NOT_READY: [
        "debug_state",
        "共享调试服务器尚未准备就绪。",
        ["等待主核心调试服务器启动完成后再加入从核心会话。"],
        true
    ],
    DEBUG_GROUP_CORE_BUSY: [
        "resource_conflict",
        "该目标核心已存在活动或待启动的 GDB 会话。",
        ["先停止该核心已有的调试会话再重新启动。"],
        false
    ],
    EXTERNAL_GDB_INVALID: [
        "debug_configuration",
        "外部 GDB 服务器配置无效（主机、端口或超时参数非法）。",
        ["在设置中修正 emberprobe.experimental.externalGdb 配置后重试。"],
        false
    ],
    EXTERNAL_GDB_DISABLED: [
        "debug_configuration",
        "外部 GDB 调试支持未启用。",
        ["按需在 IDE 设置中启用 emberprobe.experimental.externalGdb.enabled。"],
        false
    ],
    EXTERNAL_GDB_BUSY: [
        "resource_conflict",
        "外部 GDB 通道正忙，当前探针或会话尚未释放。",
        ["等待或停止当前的外部 GDB 会话后重试。"],
        true
    ],
    EXTERNAL_GDB_PROBE_HELD: [
        "resource_conflict",
        "物理探针当前正由外部 GDB 会话独占持有。",
        ["先释放或停止外部 GDB 会话，再执行 EmberProbe 硬件操作。"],
        false
    ],
    EXTERNAL_GDB_CLEANUP_PENDING: [
        "resource_conflict",
        "外部 GDB 会话正在清理资源，尚未完全释放。",
        ["稍等清理完成后通过 {{debugStatus}} 核对状态再重试。"],
        true
    ],

    // --- Variables, ELF, SVD, Peripherals, History & Sampling ---
    POINTER_MISALIGNED: [
        "variable_resolution",
        "指针目标地址未按其指向类型的自然对齐边界对齐，已拒绝解引用以防硬件总线异常或撕裂读。",
        ["检查指针值是否已正确初始化，或改读字节视图（u8）与原始内存进行排查。"],
        false
    ],
    LIVE_POINTER_MISALIGNED: [
        "variable_resolution",
        "运行时指针目标地址未按指向类型的自然对齐边界对齐，已拒绝解引用以防硬件总线异常或撕裂读。",
        ["检查指针值是否有效且按目标类型自然对齐，或改用字节数组/原始内存查看。"],
        false
    ],
    NO_WATCH_VARIABLES: [
        "live_watch",
        "当前监视列表为空，无法启动持续采样。",
        ["先调用 watch_update（action: add）添加要采样的变量，再调用 sampling_control（action: start）。"],
        false
    ],
    WRITE_CONNECTION_REQUIRED: [
        "write_safety",
        "变量写入计划缺少有效的硬件连接标识。",
        ["先确认探针或调试会话已连接，再重新发起写入。"],
        false
    ],
    PERIPHERAL_READ_FAILED: [
        "peripheral_safety",
        "读取外设寄存器失败（目标总线错误、外设时钟未使能或连接中断）。",
        ["确认目标外设时钟已使能且调试连接正常，必要时单寄存器重试。"],
        false
    ],
    SVD_PARSE_FAILED: [
        "configuration",
        "SVD 文件解析失败（XML 语法错误或结构不符合 CMSIS-SVD 规范）。",
        ["检查所选 SVD 文件是否完整，或通过 svd_download 获取官方 SVD。"],
        false
    ],
    LAYOUT_EXPANSION_FAILED: [
        "variable_resolution",
        "展开符号的 DWARF 成员布局失败。",
        ["检查 ELF 调试信息完整性，或改用更具体的叶子路径重试。"],
        false
    ],
    DWARF_COMPANION_MISSING: [
        "firmware",
        "ELF 引用的分离 DWARF 调试文件（.dwp/.dwo/.debug）缺失或无法读取。",
        ["确认构建产物及配套调试文件完整，或使用带完整 -g 调试信息的 ELF。"],
        false
    ],
    SAMPLING_ARCHIVE_CLOSED: [
        "history",
        "采样历史归档已关闭，无法继续读写。",
        ['用 {{method:workspace.status}}（sections: ["charts", "sampling"]）检查采样与归档状态。'],
        false
    ],
    SAMPLING_ARCHIVE_FULL: [
        "history",
        "采样历史归档已达到磁盘容量上限，新样本已停止写入。",
        ["导出所需 CSV 后调用 chart_history_clear 清理旧历史，或增大 emberprobe.samplingArchiveMaxMiB。"],
        false
    ],
    SAMPLING_ARCHIVE_READ_FAILED: [
        "history",
        "读取采样历史归档文件失败。",
        ['用 {{method:workspace.status}}（sections: ["charts"]）检查归档健康状态与错误详情。'],
        false
    ],
    SAMPLING_ARCHIVE_WRITE_FAILED: [
        "history",
        "写入采样历史归档文件失败（磁盘空间不足或权限受限）。",
        ["检查临时目录/工作区磁盘空间与文件权限后重试。"],
        false
    ],
    HISTORY_CANCELLED: [
        "cancelled",
        "图表历史查询在完成前被取消。",
        ["确认仍需查询后再重新发起 chart_history_query。"],
        true
    ],
    CSV_EXPORT_TOO_LARGE: [
        "live_watch",
        "CSV 导出数据量超出允许上限。",
        ["缩小时间范围或减少变量列表，并使用 outputPath 导出到工作区文件。"],
        false
    ],
    EXPORT_IN_PROGRESS: [
        "resource_conflict",
        "已有 CSV 导出任务正在进行。",
        ["等待当前导出完成后再发起新的 chart_export_csv。"],
        true
    ],

    // --- RTT Internals & defmt ---
    RTT_READ_FAILED: [
        "rtt_connection",
        "读取 RTT 通道数据失败。",
        ["用 {{method:rtt.status}} 核对 RTT 状态与通道信息后重试。"],
        false
    ],
    RTT_INPUT_PARTIAL: [
        "rtt_input",
        "RTT 下行输入仅部分写入目标缓冲，剩余字节未能发送。",
        ["先用 {{method:rtt.read}} 检查目标响应并核对已写入字节数，不要盲目整段重发。"],
        false
    ],
    RTT_INPUT_RESULT_UNKNOWN: [
        "rtt_input",
        "RTT 下行输入发送期间连接异常，无法确认固件是否已收到全部字节。",
        ["先用 {{method:rtt.read}} 检查固件输出与游标，再决定是否重新发送。"],
        false
    ],
    RTT_CONTROL_FAILED: [
        "rtt_connection",
        "执行 RTT 控制命令失败。",
        ["用 {{method:rtt.status}} 检查会话状态与后端日志后再决定是否重启 RTT。"],
        false
    ],
    RTT_ACCESS_UNSUPPORTED: [
        "rtt_support",
        "当前硬件后端或会话不支持该 RTT 内存访问操作。",
        ['用 {{method:workspace.status}}（sections: ["capabilities", "rtt"]）检查当前后端的 RTT 能力。'],
        false
    ],
    RTT_TARGET_INVALID: [
        "rtt_firmware",
        "RTT 目标控制块或通道元数据无效。",
        ["确认固件已正确初始化 SEGGER RTT 且所选 ELF 与当前固件匹配。"],
        false
    ],
    RTT_EXACT_ADDRESS_REQUIRED: [
        "rtt_configuration",
        "当前操作需要精确的 RTT 控制块地址（ELF 中的 _SEGGER_RTT 符号或显式配置的 rtt.controlBlockAddress）。",
        ["选择带符号的 ELF 或通过 {{config}} 配置 rtt.controlBlockAddress 后重试。"],
        false
    ],
    RTT_STREAM_STALLED: [
        "rtt_connection",
        "RTT 上行缓冲有数据滞留但流读取停滞。",
        ["用 {{method:rtt.status}} 检查连接与目标状态，必要时停止并重启 RTT。"],
        false
    ],
    RTT_DISCONNECTED: [
        "rtt_connection",
        "RTT 传输连接已断开。",
        ["用 {{method:rtt.status}} 确认会话状态，按需重新启动 RTT。"],
        false
    ],
    RTT_CHANNEL_UNINITIALIZED: [
        "rtt_firmware",
        "目标 RTT 通道尚未被固件初始化（缓冲地址或大小为 0）。",
        ["确认固件已启动并初始化对应 RTT 通道，再用 {{method:rtt.status}} 核对。"],
        false
    ],
    RTT_INVALID_CHANNEL: ["input", "RTT 通道编号无效（须为 0..255）。", ["传入合法的通道编号后重试。"], false],
    RTT_INVALID_EXPECTED: [
        "rtt_input",
        "RTT 目标模式校验的预期状态无效。",
        ["重新读取 RTT 状态后再发起通道模式修改。"],
        false
    ],
    RTT_INVALID_MODE: [
        "rtt_configuration",
        "RTT 通道阻塞/丢弃模式值无效。",
        ["检查 rtt.channels 中的 mode 配置项。"],
        false
    ],
    RTT_INVALID_PORTS: ["rtt_configuration", "RTT 端口列表配置无效。", ["检查 RTT 端口配置与可用性。"], false],
    RTT_INVALID_SERVERS: ["rtt_connection", "RTT 服务端口绑定信息无效。", ["重新启动 RTT 会话以重建端口绑定。"], false],
    RTT_MODE_TARGET_CHANGED: [
        "rtt_state",
        "修改 RTT 通道模式前检测到目标状态或控制块已变化，已中止操作。",
        ["用 {{method:rtt.status}} 核对最新控制块信息后再重试。"],
        false
    ],
    RTT_READBACK_MISMATCH: [
        "rtt_state",
        "RTT 控制块写入后回读校验不一致。",
        ["检查固件是否同时改写了 RTT 控制块，不要自动重复写入。"],
        false
    ],
    RTT_TARGET_BUDGET_EXCEEDED: [
        "rtt_connection",
        "单次 RTT 目标控制块读写超出安全预算。",
        ["减少同时操作的通道数后重试。"],
        false
    ],
    RTT_VALUE_CHANGED: [
        "rtt_state",
        "RTT 控制块字段在读取与修改之间已变化。",
        ["重新检查 {{method:rtt.status}} 后再决定是否重做操作。"],
        false
    ],
    RTT_DEFMT_ELF_REQUIRED: [
        "rtt_configuration",
        "解码 defmt 格式的 RTT 日志需要先选择对应的固件 ELF。",
        ["通过 {{config}} 配置当前固件的 ELF 后重启 RTT。"],
        false
    ],
    RTT_DEFMT_HELPER_UNAVAILABLE: [
        "environment",
        "缺少用于解码 defmt 日志的 emberprobe-probe-rs helper。",
        ["在 EmberProbe 侧边栏安装或配置 probe-rs helper 后重试。"],
        false
    ],
    RTT_DEFMT_HELPER_OLD: [
        "environment",
        "当前 emberprobe-probe-rs helper 版本过旧，不支持 defmt 解码。",
        ["更新 EmberProbe 及其内置 probe-rs helper 后重试。"],
        false
    ],
    RTT_DEFMT_TABLE_MISSING: [
        "rtt_firmware",
        "当前 ELF 中不包含 defmt 字符串表，无法按 defmt 格式解码。",
        ["确认固件启用了 defmt 链接脚本并选择了对应 ELF，或将通道格式改为普通文本。"],
        false
    ],
    RTT_DEFMT_INIT_FAILED: [
        "rtt_connection",
        "初始化或运行 defmt 解码器失败。",
        ["检查 ELF 与 probe-rs helper 健康状态后重试。"],
        false
    ],

    // --- CubeMX, Hardware Backends, Drivers & Transport ---
    CUBEMX_OPERATION_INTERRUPTED: [
        "cubemx",
        "上一次 CubeMX 操作因扩展重启而中断，状态未完成。",
        ["先调用 cubemx_inspect（mode: status）查看中断记录和恢复信息，确认项目文件状态后再决定是否重试。"],
        false
    ],
    TARGET_IDENTITY_UNAVAILABLE: [
        "target_connection",
        "未能读取到目标芯片身份信息（IDCODE/UID 不可用）。",
        ["检查目标供电、复位与 SWD 接线，再调用 {{chipRead}} 重新确认芯片身份。"],
        true
    ],
    PROBE_RS_REQUEST_FAILED: [
        "hardware",
        "probe-rs helper 执行底层请求失败。",
        ["检查 message、探针连接与目标供电，再用 {{method:workspace.status}} 核对后端状态。"],
        false
    ],
    XRDAP_NATIVE_ERROR: [
        "hardware",
        "XR-DAP 原生驱动或固件调用失败。",
        ["检查 XR-DAP 探针 USB/网络连接与固件版本后重试。"],
        false
    ],
    TCP_DAP_PROTOCOL: [
        "hardware",
        "TCP CMSIS-DAP 桥接协议错误或响应异常。",
        ["检查网络探针连接与服务端版本后重试。"],
        false
    ],
    SERIAL_UNSUPPORTED_PLATFORM: [
        "environment",
        "当前操作系统平台不支持串口传输操作。",
        ["在受支持的操作系统平台上使用该功能或切换传输方式。"],
        false
    ],
    SWD_FAULT: [
        "target_connection",
        "SWD 总线返回 FAULT 响应（地址不可访问、未对齐或目标已进入低功耗）。",
        ["检查目标供电、时钟与访问地址合法性后再重试。"],
        false
    ],
    SWD_INVALID_ARG: ["input", "SWD 读写请求参数非法（地址、宽度或长度超出限制）。", ["检查请求参数后重试。"], false],
    SWD_PROTOCOL: [
        "target_connection",
        "SWD 通信协议错误或链路同步丢失。",
        ["检查 SWD 接线、适当降低采样时钟频率后重试。"],
        true
    ],
    PROBE_BACKEND_AMBIGUOUS: [
        "configuration",
        "所选探针同时匹配多个硬件后端，无法自动判定。",
        ["在设置或侧边栏中明确选择目标硬件后端后重试。"],
        false
    ],
    PROBE_ENDPOINT_INVALID: [
        "configuration",
        "网络探针端点地址格式无效。",
        ["检查端点地址格式（如 tcp:host:port 或配置项）后重试。"],
        false
    ],
    PROBE_SELECTION_UNSUPPORTED: [
        "configuration",
        "当前硬件后端不支持该探针选择方式。",
        ["使用 probe_list 查看当前后端支持的设备后通过 probe_select 选择。"],
        false
    ],
    PROBE_DRIVER_HELPER_MISSING: [
        "environment",
        "缺少 Windows USB 驱动辅助程序，无法切换或恢复探针驱动。",
        ["重新安装 EmberProbe 扩展或手动通过 Zadig 管理 USB 驱动。"],
        false
    ],
    PROBE_DRIVER_RESTORE_UNAVAILABLE: [
        "environment",
        "没有可用于恢复的原始 USB 驱动记录。",
        ["在 Windows 设备管理器中手动恢复探针驱动。"],
        false
    ],
    PROBE_DRIVER_ROLLBACK_FAILED: [
        "environment",
        "探针 USB 驱动回滚失败。",
        ["在 Windows 设备管理器中检查探针驱动状态，必要时重新插拔探针。"],
        false
    ],
    NEARDAP_BINARY_UNAVAILABLE: [
        "environment",
        "Near-DAP 辅助组件不可用或缺失。",
        ["检查 Near-DAP 插件与平台二进制安装状态。"],
        false
    ],
    NEARDAP_CANCELLED: ["cancelled", "Near-DAP 操作已取消。", ["确认仍需执行后再重试。"], true],
    NEARDAP_CLOSED: ["target_connection", "Near-DAP 传输连接已关闭。", ["检查无线/USB 探针连接后重新建立会话。"], true],
    NEARDAP_PEER_MISMATCH: [
        "target_connection",
        "连接的 Near-DAP 设备与预期配对身份不一致。",
        ["核对选中的 Near-DAP 设备并重新配对或通过 probe_select 选择正确设备。"],
        false
    ],
    NEARDAP_SCAN_UNSUPPORTED: [
        "environment",
        "当前环境或固件不支持 Near-DAP 设备扫描。",
        ["手动配置设备端点或更新 Near-DAP 固件。"],
        false
    ],
    NEARDAP_STATUS: [
        "hardware",
        "Near-DAP 探针返回了非零错误状态。",
        ["查看 message 中的设备状态码，检查目标连接与供电后重试。"],
        false
    ],
    NEARDAP_STREAM_STALLED: [
        "target_connection",
        "Near-DAP 数据流长时间无响应已停滞。",
        ["检查无线信号质量、探针供电与采样速率后重试。"],
        true
    ],
    NEARDAP_SWD_FAULT: [
        "target_connection",
        "Near-DAP 在访问目标 SWD 总线时发生故障。",
        ["检查目标供电、SWD 接线与访问地址合法性。"],
        false
    ],
    NEARDAP_TIMEOUT: [
        "target_connection",
        "Near-DAP 请求超时未收到设备响应。",
        ["检查网络连通性与探针状态后重试。"],
        true
    ],
    NEARDAP_UNSUPPORTED_FIRMWARE: [
        "environment",
        "Near-DAP 探针固件版本不受支持。",
        ["升级 Near-DAP 探针固件至兼容版本后重试。"],
        false
    ],
    NEARDAP_UNSUPPORTED_PLAN: [
        "configuration",
        "当前采样或写入计划超出 Near-DAP 设备硬件限制。",
        ["减少同时采样的变量数量或调整采样配置后重试。"],
        false
    ],
    NEARDAP_WIFI_CONNECT: [
        "target_connection",
        "无法通过 Wi-Fi 连接到 Near-DAP 探针。",
        ["确认主机与探针处于同一网络且地址可达后重试。"],
        true
    ],
    NEARDAP_WIFI_FAILED: ["hardware", "Near-DAP Wi-Fi 配置操作失败。", ["检查 SSID、密码与设备状态后重试。"], false],
    NEARDAP_WIFI_PARAM_INVALID: [
        "input",
        "Near-DAP Wi-Fi 参数无效。",
        ["检查 SSID、密码与端口参数格式后重试。"],
        false
    ],
    NEARDAP_WIFI_TIMEOUT: ["target_connection", "Near-DAP Wi-Fi 连接或配网超时。", ["检查网络信号并重试。"], true],
    NEARDAP_WIFI_UNAVAILABLE: [
        "environment",
        "当前 Near-DAP 设备或固件不支持 Wi-Fi 传输。",
        ["改用 USB 连接或确认设备 Wi-Fi 已启用。"],
        false
    ],
    NEARDAP_WRITE_FAILED: [
        "write_safety",
        "Near-DAP 写入目标内存失败。",
        ["先只读确认目标当前值，检查探针连接后再决定是否重试。"],
        false
    ],

    // --- Multi-image Deployment ---
    "deployment.address": [
        "configuration",
        "多镜像部署配置中的烧录地址格式或对齐无效。",
        ["修正 .vscode/emberprobe.json 中的镜像起始地址后重新调用 flash_plan。"],
        false
    ],
    "deployment.backend": [
        "configuration",
        "当前硬件后端不支持所选多镜像部署方案。",
        ["切换到支持该部署方案的后端，或调整 .vscode/emberprobe.json 配置。"],
        false
    ],
    "deployment.bin": [
        "configuration",
        "二进制（.bin）镜像缺少显式烧录地址或配置无效。",
        ["在 .vscode/emberprobe.json 中为 .bin 镜像指定合法的 address 后重试。"],
        false
    ],
    "deployment.bootProtected": [
        "write_safety",
        "所选部署范围触及受保护的 Bootloader 分区。",
        ["确认是否真的需要刷写受保护分区，仅在用户明确要求时选择 scope: all。"],
        false
    ],
    "deployment.changed": [
        "firmware",
        "多镜像部署中的镜像文件或配置在规划与执行之间发生了变化。",
        ["重新调用 flash_plan 生成新的部署计划后再执行。"],
        false
    ],
    "deployment.debugNeedsSymbols": [
        "debug_configuration",
        "多镜像部署用于启动调试时至少需要一个包含调试符号的 ELF 镜像。",
        ["在部署方案中指定用于调试符号的 ELF 文件后再启动调试。"],
        false
    ],
    "deployment.empty": [
        "configuration",
        "所选部署方案或范围中不包含任何可烧录镜像。",
        ["检查 .vscode/emberprobe.json 中的 profile 与 scope 定义。"],
        false
    ],
    "deployment.externalBackend": [
        "configuration",
        "当前硬件后端不支持此外部 Flash 下载算法。",
        ["检查外部 Flash loader 类型与当前激活的硬件后端是否匹配。"],
        false
    ],
    "deployment.format": [
        "configuration",
        "部署镜像文件格式不受支持（仅支持 ELF、HEX、BIN）。",
        ["核对 .vscode/emberprobe.json 中的镜像格式与文件扩展名。"],
        false
    ],
    "deployment.loaderFormat": [
        "configuration",
        "外部 Flash 下载算法文件（.stldr/.FLM）格式无效或不受支持。",
        ["检查外部 Flash 算法文件是否完整且与目标芯片匹配。"],
        false
    ],
    "deployment.loaderHash": [
        "configuration",
        "外部 Flash 下载算法的 SHA-256 摘要校验不匹配或缺失。",
        ["核对 .vscode/emberprobe.json 中的 loaderHash 与实际算法文件。"],
        false
    ],
    "deployment.loaderTrust": [
        "permission",
        "外部 Flash 下载算法尚未列入受信任列表，已拒绝执行。",
        ["请用户在 IDE 设置 emberprobe.trustedExternalFlash 中信任该算法摘要后重试。"],
        false
    ],
    "deployment.missing": [
        "configuration",
        "多镜像部署引用的镜像或算法文件不存在。",
        ["先构建缺失的镜像产物或修正 .vscode/emberprobe.json 中的路径。"],
        false
    ],
    "deployment.openocdProbe": [
        "configuration",
        "OpenOCD 多镜像部署缺少有效的探针接口配置。",
        ["先通过 {{config}} 或 probe_select 选择有效探针后重试。"],
        false
    ],
    "deployment.openocdTarget": [
        "configuration",
        "OpenOCD 多镜像部署缺少有效的 MCU target 脚本配置。",
        ["通过 {{config}} 配置合法的 mcu target 脚本后重试。"],
        false
    ],
    "deployment.outside": [
        "configuration",
        "镜像地址区间超出了声明的分区或片上 Flash 边界。",
        ["核对链接脚本地址与 .vscode/emberprobe.json 中的分区范围。"],
        false
    ],
    "deployment.outsideExternal": [
        "configuration",
        "外部 Flash 镜像地址超出了所选外部 Flash 算法覆盖的地址范围。",
        ["核对外部 Flash 基址、容量与链接脚本布局。"],
        false
    ],
    "deployment.overlap": [
        "configuration",
        "多镜像部署中的两个或多个镜像地址区间存在重叠。",
        ["修正链接脚本或 .vscode/emberprobe.json 中的镜像地址避免重叠。"],
        false
    ],
    "deployment.parse": [
        "firmware",
        "解析部署镜像（ELF/HEX）内容失败。",
        ["检查镜像文件是否损坏并重新构建后重试。"],
        false
    ],
    "deployment.partition": [
        "configuration",
        "多镜像部署引用了不存在或无效的分区定义。",
        ["检查 .vscode/emberprobe.json 中的 partitions 与镜像分区引用。"],
        false
    ],
    "deployment.path": [
        "configuration",
        "多镜像部署配置中的文件路径无效或超出工作区边界。",
        ["改用工作区内的有效相对路径后重试。"],
        false
    ],
    "deployment.probeIdentity": [
        "configuration",
        "多镜像部署需要有效的探针序列号或身份绑定。",
        ["用 probe_list 核对探针并通过 probe_select 重新选择后重试。"],
        false
    ],
    "deployment.ramImage": [
        "configuration",
        "RAM 镜像仅用于加载运行，不支持当前烧录或校验模式。",
        ["核对镜像的存储类型与操作模式后重试。"],
        false
    ],
    "deployment.size": [
        "configuration",
        "部署配置中的分区或镜像大小字段无效。",
        ["修正 .vscode/emberprobe.json 中的大小数值后重试。"],
        false
    ],
    "deployment.target": [
        "configuration",
        "多镜像部署缺少有效的目标芯片名称配置。",
        ["核对探针后端的目标芯片配置后重试。"],
        false
    ],
    "deployment.transfer": [
        "hardware",
        "准备或传输外部 Flash 部署镜像数据失败。",
        ["检查目标内存缓冲区配置与探针连接后重试。"],
        false
    ],
    "deployment.uidInvalid": [
        "configuration",
        "部署方案中的目标芯片 UID 约束格式无效。",
        ["修正 .vscode/emberprobe.json 中的预期芯片 UID 十六进制格式。"],
        false
    ],
    "deployment.wizardNoImage": [
        "configuration",
        "部署配置向导未选择任何镜像。",
        ["至少添加一个可烧录镜像后再保存部署配置。"],
        false
    ]
};

module.exports = { DIAGNOSTICS_EXTRA };
