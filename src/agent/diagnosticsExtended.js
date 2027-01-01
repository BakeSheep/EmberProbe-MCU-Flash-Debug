"use strict";
// Error-code diagnostics for debug, RTOS, CubeMX/CubeMX2, and hardware backends.

const DIAGNOSTICS_EXTENDED = {
    // --- Debug & RTOS ---
    TARGET_NOT_PAUSED: [
        "debug_state",
        "SVD 外设读写或当前调试操作需要芯片已暂停。",
        ["使用 {{debugPause}} 暂停当前 EmberProbe 调试会话后重试。"],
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
        ["使用 workspace_config(debugSession) 选定目标会话，或停止多余的调试会话后重试。"],
        true
    ],
    DEBUG_SESSION_SELECTION_INVALID: [
        "debug_configuration",
        "指定的调试会话选择参数无效或目标会话不存在。",
        ["先用 {{debugStatus}} 查看当前活动会话列表后再选择。"],
        false
    ],
    DEBUG_ACTION_UNSUPPORTED: [
        "debug_capability",
        "当前调试会话不支持请求的操作或未声明对应 DAP 能力。",
        ["先用 {{debugStatus}} 查看 capabilities，确认当前会话能力后再选择操作。"],
        false
    ],
    DEBUG_STATE_INVALID: [
        "debug_state",
        "请求的调试操作与当前运行/暂停状态不匹配。",
        ["先使用 {{debugStatus}} 读取实际状态再选择控制命令。"],
        true
    ],
    DEBUG_STATE_CHANGED: [
        "debug_state",
        "调试会话状态或暂停代次在操作期间发生变化。",
        ["用 {{debugStatus}} 确认当前状态后重新发起检查或写入。"],
        true
    ],
    DEBUG_CONTROL_CANCELLED: ["cancelled", "调试控制请求已取消。", ["用 {{debugStatus}} 核对当前状态。"], true],
    DEBUG_RUNTIME_READ_UNSUPPORTED: [
        "debug_capability",
        "当前多核或调试会话不支持运行态读取内存。",
        ["先使用 {{debugPause}} 暂停目标核心后再读取。"],
        false
    ],
    DEBUG_GROUP_INVALID: [
        "debug_configuration",
        "多核调试服务器组配置无效。",
        ["检查 launch 配置中的 serverGroup 设置。"],
        false
    ],
    DEBUG_SERVER_PATH_INVALID: [
        "debug_configuration",
        "调试服务器或 GDB 可执行文件路径无效。",
        ["通过 {{config}} 核对 gdbPath 与 openocdPath。"],
        false
    ],
    DEBUG_SERVER_STOP_FAILED: ["debug_state", "停止托管调试服务器失败。", ["检查残留调试进程并重试停止。"], true],
    DEBUG_SERVER_UNSUPPORTED: [
        "debug_capability",
        "当前配置不支持所选调试服务器类型。",
        ["检查调试配置与后端兼容性。"],
        false
    ],
    DEBUG_THREAD_INVALID: [
        "debug_configuration",
        "调试线程 ID 无效。",
        ["省略 {{thread}} 或从 debug_inspect(action: threads) 中选择有效 ID。"],
        false
    ],
    DEBUG_THREAD_NOT_FOUND: [
        "debug_state",
        "指定的调试线程已不存在。",
        ["重新调用 debug_inspect(action: threads) 获取当前线程列表。"],
        false
    ],
    INVALID_DEBUG_START: [
        "debug_configuration",
        "调试启动参数无效：attach 必须是布尔值。",
        ["启动时使用 action: start 进行复位调试，或 action: attach 不复位附加。"],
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
    INVALID_MEMORY_RANGE: [
        "input",
        "原始内存读取的地址或长度超出合法范围。",
        ["检查起始地址与字节长度（1..4096）后重试。"],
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
    DEBUG_INSPECTION_INVALID: [
        "debug_configuration",
        "检查动作或分页参数无效。",
        ["使用 snapshot/threads/stack/scopes/variables/evaluate/memory/rtos，分页数量限制为 1–100。"],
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

    // --- CubeMX & CubeMX2 & Project Init ---
    PROJECT_NOT_EMPTY: [
        "cubemx",
        "目标初始化目录非空，为避免覆盖现有源码已拒绝初始化。",
        ["改用工作区内新建或空白的相对子目录后重新调用 cubemx_init。"],
        false
    ],
    PROJECT_TOOL_REQUIRED: [
        "environment",
        "未配置或未检测到初始化所需的 CubeMX / CubeMX2 可执行文件。",
        [
            '先用 {{method:workspace.status}}（sections: ["cubemx"]）检查工具路径，或在 IDE 设置中配置 cubemxPath / cubemx2Path。'
        ],
        false
    ],
    PROJECT_INIT_INVALID: [
        "input",
        "项目初始化参数无效（项目名、MCU/CPN 或目录格式不符合要求）。",
        ["检查 name、directory 以及 cpn/mcu/content 参数后重试。"],
        false
    ],
    CUBEMX_IOC_MISSING: [
        "cubemx",
        "当前工作区未配置或找不到 .ioc / .ioc2 工程文件。",
        ["先通过 {{config}} 设置 iocPath，或调用 cubemx_init 在工作区内初始化新工程。"],
        false
    ],
    CUBEMX_IOC_INVALID: [
        "cubemx",
        ".ioc 文件格式无效、不是 UTF-8 文本或超过 1 MiB 大小限制。",
        ["检查 .ioc 文件完整性与编码后重试。"],
        false
    ],
    CUBEMX_BUSY: [
        "resource_conflict",
        "已有 CubeMX 操作正在运行。",
        ["用 cubemx_inspect(mode: status) 跟踪进度，或通过 cubemx_operation(action: cancel) 取消后再试。"],
        true
    ],
    CUBEMX_CONFIRMATION_INVALID: [
        "user_decision",
        "CubeMX 确认令牌已过期、已使用，或候选工程与计划已变化。",
        ["重新调用 cubemx_prepare 获取最新计划并再次确认。"],
        false
    ],
    CUBEMX_PROJECT_CHANGED: [
        "cubemx",
        "准备与执行之间工程文件已变化，已中止生成以防覆盖改动。",
        ["重新调用 cubemx_prepare 生成最新差异与候选后重试。"],
        false
    ],
    CUBEMX_BASELINE_DRIFT: [
        "cubemx",
        "工作区代码与上一次 CubeMX 生成基线存在漂移，或候选已落后于当前工程。",
        ["先用 cubemx_inspect 与 cubemx_prepare 检查差异并重新规划。"],
        false
    ],
    CUBEMX_GENERATION_FAILED: [
        "cubemx",
        "CubeMX 代码生成失败。",
        ["用 cubemx_inspect(mode: status) 查看 diagnostic 与 failureLine 定位具体配置冲突。"],
        false
    ],
    CUBEMX_CANCELLED: ["cancelled", "CubeMX 操作已取消。", ["用 cubemx_inspect(mode: status) 核对工作区状态。"], false],
    CUBEMX_TIMEOUT: [
        "timeout",
        "CubeMX 操作超时。",
        ["用 cubemx_inspect(mode: status) 核对是否仍在后台运行或需要取消，不要盲目重复发起。"],
        false
    ],
    CUBEMX_START_FAILED: ["environment", "无法启动 CubeMX 进程。", ["检查 cubemxPath 与 Java 运行时配置。"], false],
    CUBEMX_JAVA_MISSING: [
        "environment",
        "未找到运行 CubeMX 所需的 Java 运行时。",
        ["配置可用的 JRE/JDK 或完整的 CubeMX 安装目录。"],
        false
    ],
    CUBEMX_PATH_INVALID: [
        "configuration",
        "配置的 cubemxPath 无效或不可执行。",
        ['用 {{method:workspace.status}}（sections: ["cubemx"]）检查并修正路径。'],
        false
    ],
    CUBEMX_PLATFORM_UNSUPPORTED: [
        "environment",
        "当前操作系统平台不支持该 CubeMX 自动执行路径。",
        ["请查阅对应平台的 CubeMX 支持说明。"],
        false
    ],
    CUBEMX_LAYOUT_UNSUPPORTED: [
        "cubemx",
        "该 CubeMX 工程目录结构暂不受安全沙箱支持。",
        ["检查工程文件位置是否位于工作区根目录或标准子目录中。"],
        false
    ],
    CUBEMX_VERSION_MISMATCH: [
        "cubemx",
        "本机安装的 CubeMX 版本与工程文件声明版本不兼容。",
        ["核对本机 CubeMX 安装版本与 .ioc 版本要求。"],
        false
    ],
    CUBEMX_REQUEST_CONFLICT: [
        "cubemx",
        "相同 requestId 的请求参数与之前不一致。",
        ["使用新的 requestId 重新发起请求。"],
        false
    ],
    CUBEMX_OUTPUT_MISSING: [
        "cubemx",
        "CubeMX 生成结束但未找到预期输出目录或文件。",
        ["查看 cubemx_inspect(mode: status) 日志定位生成路径。"],
        false
    ],
    CUBEMX_OUTPUT_INVALID: [
        "cubemx",
        "CubeMX 沙箱输出包含不安全的符号链接或非法路径，已中止发布。",
        ["检查工程模板与目标路径后重试。"],
        false
    ],
    CUBEMX_OUTPUT_UNCONFIRMED: [
        "cubemx",
        "无法确认 CubeMX 沙箱输出是否完整。",
        ["检查操作日志与工作区文件后再决定是否重试。"],
        false
    ],
    CUBEMX_EXIT_UNCONFIRMED: [
        "cubemx",
        "CubeMX 子进程尚未确认退出。",
        ["等待进程退出并检查 cubemx_inspect(mode: status)。"],
        true
    ],
    CUBEMX_USER_CODE_CHANGED: [
        "cubemx",
        "生成前后 USER CODE 保护块检测到意外变更，已阻止回写工作区。",
        ["检查工程中的 USER CODE 注释标记是否完整。"],
        false
    ],
    CUBEMX_USER_CODE_DISABLED: [
        "cubemx",
        "工程未启用保留用户代码选项，已阻止回写以防覆盖手写源码。",
        ["在工程配置中启用 Keep User Code 选项后再生成。"],
        false
    ],
    CUBEMX_WRITE_FAILED: [
        "cubemx",
        "将 CubeMX 沙箱结果回写到工作区时发生文件 I/O 错误。",
        ["检查工作区文件是否被占用或只读后重试。"],
        true
    ],
    CUBEMX_RECORD_SAVE_FAILED: ["cubemx", "保存 CubeMX 操作记录失败。", ["检查磁盘空间与扩展存储目录权限。"], true],
    CUBEMX_DB_MISSING: [
        "environment",
        "本地 STM32CubeMX 安装目录中缺少对应的 MCU 或 IP XML 数据库文件，或未找到查询目标。",
        [
            "核对 emberprobe.cubemxPath 指向完整的 CubeMX 安装目录，并用 peripherals list / pinout all-pins 确认外设与引脚名称。"
        ],
        false
    ],
    CUBEMX2_MISSING: [
        "environment",
        "未配置或未找到 STM32CubeMX 2 可执行文件。",
        ['用 {{method:workspace.status}}（sections: ["cubemx"]）检查检测状态，或在 IDE 设置中配置 cubemx2Path。'],
        false
    ],
    CUBEMX2_PATH_INVALID: [
        "configuration",
        "配置的 cubemx2Path 无效。",
        ["检查 IDE 设置中的 emberprobe.cubemx2Path。"],
        false
    ],
    CUBEMX2_PLATFORM_UNSUPPORTED: ["environment", "当前平台不支持 STM32CubeMX 2 集成。", ["检查平台支持情况。"], false],
    CUBEMX2_PROJECT_REQUIRED: [
        "cubemx",
        "该操作仅适用于 STM32CubeMX 2（.ioc2）工程。",
        ["经典 .ioc 工程请使用 cubemx_inspect / cubemx_prepare(changes/deletions)；.ioc2 工程请先绑定 iocPath。"],
        false
    ],
    CUBEMX2_PROJECT_INVALID: [
        "cubemx",
        ".ioc2 工程文件或目录结构无效。",
        ["确认 iocPath 指向有效的 .ioc2 工程文件。"],
        false
    ],
    CUBEMX2_OPERATION_INVALID: [
        "input",
        "CubeMX2 命令名或选项参数不符合白名单约束。",
        ["先调用 cubemx_inspect(mode: commands) 查看所有受支持的只读与修改命令及其选项后修正。"],
        false
    ],
    CUBEMX2_COMMAND_FAILED: [
        "cubemx",
        "CubeMX2 CLI 命令返回失败。",
        ["根据 details.stderr / details.stdout 与 cubemx_inspect(mode: commands) 核对命令和选项参数后重试。"],
        false
    ],
    CUBEMX2_PACK_MISSING: [
        "environment",
        "本机 CubeMX2 缺少该芯片系列对应的固件包或器件包。",
        ["在 CubeMX2 中安装对应芯片支持包后重试。"],
        false
    ],
    CUBEMX2_CLI_FAILED: ["cubemx", "调用 CubeMX2 CLI 进程失败。", ["检查 cubemx2Path 与错误详情后重试。"], false],
    CUBEMX2_BACKEND_FAILED: [
        "cubemx",
        "CubeMX2 后台服务进程异常失败。",
        ["重试当前操作，若持续失败请检查 CubeMX2 安装。"],
        true
    ],
    CUBEMX2_EXIT_UNCONFIRMED: ["cubemx", "CubeMX2 后台进程退出未确认。", ["稍后重试并检查系统进程状态。"], true],
    CUBEMX2_BUILD_TARGET_MISSING: [
        "cubemx",
        "CubeMX2 工程缺少有效的生成目标配置。",
        ["先用 cubemx_query 检查工程上下文与目标配置。"],
        false
    ],
    CUBEMX2_OUTPUT_INVALID: [
        "cubemx",
        "CubeMX2 返回的输出格式无效或无法解析。",
        ["查看 details 中的原始输出并核对 CubeMX2 版本。"],
        false
    ],
    CUBEMX2_OUTPUT_TOO_LARGE: [
        "cubemx",
        "CubeMX2 命令输出超过单次安全缓冲限制。",
        ["缩小查询范围或拆分批次调用。"],
        false
    ],
    CUBEMX2_TIMEOUT: ["timeout", "CubeMX2 命令执行超时。", ["稍后重试或拆分批量命令数量。"], true],

    // --- Backends (probe-rs, XR-DAP, NearDAP) ---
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
    BACKEND_ALREADY_REGISTERED: ["backend", "硬件后端 ID 已注册。", ["检查扩展初始化状态。"], false],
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
    DEBUG_ELF_SESSION_MISMATCH: [
        "configuration",
        "当前工作区选中的 ELF 与调试会话校验的固件不一致。",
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
        ["在 IDE 设置中检查 emberprobe.probeRsNativePath，重新安装对应平台扩展包，或切换回 OpenOCD 后端。"],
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
    PROBE_RS_DEBUG_HELPER_OLD: [
        "backend",
        "当前 probe-rs helper 版本过旧，不支持调试功能。",
        ["更新 probe-rs helper 后重试。"],
        false
    ],
    PROBE_RS_FLASH_HELPER_OLD: [
        "backend",
        "当前 probe-rs helper 版本过旧，不支持该烧录模式。",
        ["更新 probe-rs helper 后重试。"],
        false
    ],
    PROBE_RS_PASSIVE_HELPER_OLD: [
        "backend",
        "当前 probe-rs helper 版本过旧，不支持被动枚举。",
        ["更新 probe-rs helper 后重试。"],
        false
    ],
    PROBE_RS_EXITED: ["backend", "probe-rs helper 进程意外退出。", ["检查探针连接与供电后重试。"], true],
    PROBE_RS_PROTOCOL_ERROR: [
        "backend",
        "probe-rs helper 通信协议解析异常。",
        ["重新尝试操作或核对 helper 版本。"],
        true
    ],
    PROBE_RS_LAYOUT_UNSUPPORTED: [
        "backend",
        "当前读取计划超出 probe-rs 后端布局限制。",
        ["减少展开复杂度或改用标量变量读取。"],
        false
    ],
    PROBE_RS_FLASH_REPLAY: [
        "write_safety",
        "检测到重复提交已执行的烧录令牌，已拒绝重放。",
        ["先用 flash_verify 或 {{chipRead}} 核对目标状态，不要重复提交旧 confirmationId。"],
        false
    ],
    PROBE_RS_FLASH_RESULT_UNKNOWN: [
        "timeout",
        "烧录命令已送出但结果未确认。",
        ["先调用 flash_verify 或 {{chipRead}} 核对固件状态，切勿盲目重试。"],
        false
    ],
    PROBE_RS_TARGET_CLEANUP_FAILED: [
        "probe_connection",
        "probe-rs 退出时未能干净释放目标。",
        ["检查探针连接，必要时复位目标板。"],
        true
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
    XRDAP_ABI_MISMATCH: ["backend", "XR-DAP 原生库 ABI 版本不匹配。", ["重新安装匹配的 EmberProbe 扩展包。"], false],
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
    XRDAP_UNSUPPORTED_ITEM: [
        "sampling",
        "该监视项的地址宽度或类型不受 XR-DAP 硬件支持。",
        ["改用 1/2/4 字节对齐的 RAM 标量。"],
        false
    ],
    XRDAP_UNSUPPORTED_TARGET: [
        "backend",
        "当前目标架构不受 XR-DAP 硬件采样支持。",
        ["切换至 OpenOCD 后端重试。"],
        false
    ],
    XRDAP_UNSUPPORTED_WRITE_ITEM: [
        "write_safety",
        "该写入项不受 XR-DAP 写入通道支持。",
        ["在调试暂停态写入或切换至 OpenOCD。"],
        false
    ],
    XRDAP_ITEM: ["sampling", "XR-DAP 监视项配置无效。", ["检查变量地址与字节长度后重试。"], false],
    XRDAP_SAMPLE_READ_FAILED: ["target_connection", "XR-DAP 采样帧读取失败。", ["检查 SWD 接线与供电后重试。"], true],
    XRDAP_WRITE_FAILED: ["write_safety", "XR-DAP 写入目标内存失败。", ["先读取确认当前值，再检查连接稳定性。"], false],
    XRDAP_WRITE_UNAVAILABLE: [
        "write_safety",
        "当前 XR-DAP 会话未开放运行态写入通道。",
        ["检查探针固件或在调试暂停态重试。"],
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
        ["检查 {{method:sampling.status}} 并按需重新启动采样。"],
        true
    ],
    NEARDAP_AMBIGUOUS_PORT: [
        "probe_selection",
        "检测到多个 NearDAP 串口设备，请明确指定端口。",
        ["通过 {{config}} 配置 nearDap.port 或在侧边栏选择设备。"],
        false
    ],
    NEARDAP_BOARD_CHANGED: [
        "probe_selection",
        "NearDAP 远端目标板连接已发生变化。",
        ["重新刷新探针列表并确认目标设备后再操作。"],
        true
    ],
    NEARDAP_BOARD_IDLE: ["target_connection", "NearDAP 目标端当前处于空闲未连接状态。", ["先建立链路后再重试。"], true],
    NEARDAP_FIRMWARE_UPGRADE_REQUIRED: [
        "backend",
        "NearDAP 固件版本过旧，需要升级。",
        ["升级 NearDAP 探针固件后重试。"],
        false
    ],
    NEARDAP_INVALID_ARG: ["input", "NearDAP 参数无效。", ["核对 NearDAP 配置参数后重试。"], false],
    NEARDAP_IO: ["target_connection", "NearDAP 传输层 I/O 通信失败。", ["检查串口或无线网络连接稳定性后重试。"], true],
    NEARDAP_NOT_FOUND: [
        "probe_connection",
        "未找到可用的 NearDAP 设备。",
        ["检查设备供电、串口或无线连接状态。"],
        true
    ],
    NEARDAP_PEER_INVALID: [
        "configuration",
        "NearDAP 对端地址（nearDap.peer）格式无效。",
        ["通过 {{config}} 修正 nearDap.peer 后重试。"],
        false
    ],
    NEARDAP_PORT_REQUIRED: [
        "configuration",
        "尚未选择 NearDAP 串口端口（nearDap.port）。",
        ["通过 {{config}} 或侧边栏指定端口后重试。"],
        false
    ],
    NEARDAP_PROTOCOL: ["target_connection", "NearDAP 协议通信异常。", ["重试操作并确认固件与扩展版本匹配。"], true],
    NEARDAP_SLE_LINK: [
        "target_connection",
        "NearDAP 星闪（SLE）无线链路异常或断开。",
        ["检查设备距离与供电并重新配对连接。"],
        true
    ],
    NEARDAP_UNSUPPORTED_WRITE_ITEM: [
        "write_safety",
        "NearDAP 不支持该写入项的长度或地址对齐。",
        ["改用受支持的对齐 RAM 标量项。"],
        false
    ],
    NEARDAP_WIFI_AP_NOT_FOUND: ["network", "NearDAP 未扫描到目标 Wi-Fi 热点。", ["核对 SSID 与信号覆盖后重试。"], true],
    NEARDAP_WIFI_ASSOC_FAIL: ["network", "NearDAP 关联 Wi-Fi 热点失败。", ["检查无线网络状态后重试。"], true],
    NEARDAP_WIFI_AUTH_FAIL: ["network", "NearDAP Wi-Fi 认证失败。", ["核对 Wi-Fi 密码与加密方式后重试。"], false],
    NEARDAP_WIFI_DHCP_TIMEOUT: ["network", "NearDAP 获取 Wi-Fi IP 地址超时。", ["检查路由器 DHCP 配置后重试。"], true],
    NEARDAP_WIFI_HOST_INVALID: [
        "configuration",
        "NearDAP Wi-Fi 主机地址（nearDap.wifiHost）格式无效。",
        ["通过 {{config}} 修正 nearDap.wifiHost。"],
        false
    ],
    NEARDAP_WIFI_HOST_REQUIRED: [
        "configuration",
        "Wi-Fi 模式下必须配置 nearDap.wifiHost。",
        ["通过 {{config}} 设置目标主机地址后重试。"],
        false
    ]
};

module.exports = { DIAGNOSTICS_EXTENDED };
