"use strict";
// Error-code diagnostics for ELF, variables, sampling, charts, writes, SVD, and peripherals.

const DIAGNOSTICS_DATA = {
    // --- ELF, Variables, Sampling, Charts & Memory ---
    ELF_NOT_CONFIGURED: [
        "firmware",
        "EmberProbe 尚未选择用于解析变量的 ELF。",
        ["先用 {{config}} 选择最新构建的 ELF 后重试。"],
        false
    ],
    ELF_READ_FAILED: [
        "firmware",
        "当前 ELF 不存在、不可读或正在被构建过程替换。",
        ["确认 ELF 路径有效并等待构建完成后重试；旧 ELF 已删除时可通过 {{config}} 更新路径。"],
        true
    ],
    ELF_CHANGED: [
        "firmware",
        "采样期间 ELF 已变化，旧变量地址不再可信。",
        ["重新发起读取，让 EmberProbe 按最新 ELF 重新绑定变量。"],
        true
    ],
    ELF_FILE_INVALID: [
        "firmware",
        "目标文件不是有效的 ELF 可执行镜像。",
        ["确认指向链接生成的 .elf/.axf 文件而非 .bin/.hex。"],
        false
    ],
    ELF_LOADING: ["firmware", "ELF 符号与 DWARF 索引正在后台加载中。", ["稍等片刻后重试。"], true],
    ELF_READ_CANCELLED: ["cancelled", "ELF 读取已取消。", ["按需重试。"], true],
    ELF_REQUIRED: ["firmware", "当前操作需要已配置的 ELF 文件。", ["先通过 {{config}} 绑定 ELF 文件。"], false],
    ELF_TOO_LARGE: [
        "firmware",
        "ELF 文件体积超出安全解析上限。",
        ["检查构建产物是否异常膨胀或裁剪无用调试段。"],
        false
    ],
    ELF_SYMBOL_BUDGET_EXCEEDED: [
        "firmware",
        "ELF 符号数量超出解析预算。",
        ["使用过滤查询或减少多余符号后重试。"],
        false
    ],
    ELF_TARGET_MISMATCH: [
        "firmware",
        "当前工作区 ELF 与目标芯片正在运行的固件摘要不一致，已拒绝高风险写入。",
        ["先用 flash_program 烧录最新 ELF，或切回与板上固件一致的 ELF 后重试。"],
        false
    ],
    ELF_METADATA_UNAVAILABLE: [
        "firmware",
        "ELF 缺少段表或内存分析所需的元数据。",
        ["使用完整链接输出重新构建 ELF 后重试。"],
        false
    ],
    DWARF_BUDGET_EXCEEDED: [
        "firmware",
        "DWARF 类型或布局展开超出安全预算。",
        ["缩小变量展开深度或直接读取标量叶子成员。"],
        false
    ],
    DWARF_PARSE_FAILED: [
        "firmware",
        "ELF 中的 DWARF 调试信息解析失败。",
        ["确认使用标准 Debug 编译选项（-g）重新构建 ELF。"],
        false
    ],
    HEX_BUDGET_EXCEEDED: ["firmware", "Intel HEX 文件解析超出安全预算。", ["检查构建产物是否完整。"], false],
    INVALID_COMPOSITE_LAYOUT: [
        "variable_resolution",
        "复合变量的 DWARF 布局无效。",
        ["检查构建调试信息并尝试直接读取标量字段。"],
        false
    ],
    INVALID_LAYOUT_HANDLE: [
        "variable_resolution",
        "DWARF 布局句柄无效。",
        ["重新调用 variables_list 获取最新布局。"],
        false
    ],
    STALE_LAYOUT_HANDLE: [
        "variable_resolution",
        "ELF 已更新，旧的布局句柄已失效。",
        ["重新调用 variables_list 或 variables_list。"],
        true
    ],
    LAYOUT_EXPANSION_LIMIT: [
        "variable_resolution",
        "变量成员展开超过数量或深度上限。",
        ["指定更精确的子成员路径后重试。"],
        false
    ],
    INVALID_SESSION: ["firmware", "ELF 解析工作会话已失效。", ["重试当前读取操作。"], true],
    CPP_DIAGNOSTICS_TRUNCATED: [
        "firmware",
        "C++ 符号诊断数量过多已被截断。",
        ["优先使用 variables_list 按前缀查询目标符号。"],
        false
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
    DUPLICATE_VARIABLE: ["input", "同一次请求中重复指定了相同的变量。", ["去重变量列表后重试。"], false],
    INVALID_VARIABLE: [
        "variable_resolution",
        "变量定义不完整或地址/宽度非法。",
        ["用 {{list}} 核对符号信息后重试。"],
        false
    ],
    INVALID_VARIABLE_NAME: ["input", "变量名语法无效。", ["核对变量或成员路径语法后重试。"], false],
    NO_VARIABLES: ["input", "请求未提供任何变量名称。", ["至少传入 1 个变量名后重试。"], false],
    INVALID_DESTINATION: ["input", "监视列表目标位置无效。", ["destination 仅支持 sidebar、chart 或 both。"], false],
    UNSUPPORTED_VARIABLE: [
        "variable_resolution",
        "变量不是受支持的标量（或尝试写入整个复合类型）。",
        ["写入时请指定单个标量叶子路径，如 sensor.x 或 buf[0]。"],
        false
    ],
    UNSUPPORTED_VARIABLE_TYPE: ["variable_resolution", "变量类型不受支持。", ["改用标准整数或浮点标量成员。"], false],
    COMPOSITE_LAYOUT_MISSING: [
        "variable_resolution",
        "变量是复合类型，但当前 ELF 缺少可用的 DWARF 布局信息，无法展开成员。",
        [
            "使用包含 DWARF 调试信息的 Debug 构建重新编译（-g 且不 strip），并重新选择 ELF 后重试。",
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
    AGENT_READ_CANCELLED: ["cancelled", "Agent 采样已被用户或其他操作取消。", ["仅在仍需要数据时重新发起读取。"], true],
    AGENT_READ_BUSY: ["resource_conflict", "已有 Agent 临时读取会话正在运行。", ["等待当前读取结束后重试。"], true],
    SAMPLE_DURATION_TOO_LONG: [
        "input",
        "请求的总采样时长（count × intervalMs）超出单次调用上限。",
        ["减少 count 或缩短 intervalMs，或使用 sampling_control 启动后台连续采样后用 chart_history_query 查询。"],
        false
    ],
    INVALID_SAMPLE_FREQUENCY: [
        "configuration",
        "采样频率超出允许范围或步进不是 0.1 Hz。",
        ["通过 sampling_control(action: configure) 设置合法频率。"],
        false
    ],
    LIVE_ADDRESS_NOT_RAM: [
        "write_safety",
        "目标地址不在可访问或可写的 RAM 区间内。",
        ["确认变量位于 RAM（.data/.bss/heap/stack），读取外设请使用 {{peripheralRead}}。"],
        false
    ],
    LIVE_LAYOUT_UNSUPPORTED: [
        "variable_resolution",
        "该运行时容器或对象布局不受实时读取支持。",
        ["在调试暂停态用 debug_inspect 查看完整对象。"],
        false
    ],
    LIVE_MEMBER_MISSING: [
        "variable_resolution",
        "目标运行时对象中不存在该成员或元素。",
        ["核对容器大小与成员路径后重试。"],
        false
    ],
    LIVE_MEMORY_UNAVAILABLE: [
        "target_connection",
        "无法从目标读取该动态对象的内存。",
        ["确认指针有效、目标已上电且内存可访问。"],
        true
    ],
    LIVE_MEMORY_UNSUPPORTED: [
        "backend",
        "当前后端会话不支持该实时内存读取方式。",
        ["改在调试暂停态读取或核对后端能力。"],
        false
    ],
    LIVE_NULL_POINTER: [
        "variable_resolution",
        "解引用路径遇到空指针（NULL）。",
        ["确认固件已初始化该指针后再读取或写入。"],
        false
    ],
    LIVE_OBJECT_CHANGED: [
        "variable_resolution",
        "读取期间动态容器或指针结构被固件修改。",
        ["稍后重试读取，或在调试暂停态检查一致性快照。"],
        true
    ],
    LIVE_POINTER_CYCLE: [
        "variable_resolution",
        "指针链存在环路，已中止解引用。",
        ["缩短解引用深度或检查固件链表完整性。"],
        false
    ],
    LIVE_READ_BUDGET_EXCEEDED: [
        "sampling",
        "单次读取的字节数、指针跳数或时间超出安全预算。",
        ["拆分请求为更小的变量批次或减少展开深度。"],
        false
    ],
    LIVE_READ_CANCELLED: ["cancelled", "实时内存读取已被取消。", ["按需重试。"], true],
    LIVE_READ_QUIESCE_TIMEOUT: [
        "sampling",
        "等待后台采样循环暂停以便写入时超时。",
        ["稍后重试，或先停止实时采样后再写入。"],
        true
    ],
    LIVE_TARGET_POLL_FAILED: [
        "target_connection",
        "目标运行态轮询失败，连接可能已断开。",
        ["检查探针连接与目标供电，通过 {{method:sampling.status}} 确认状态。"],
        true
    ],
    SAMPLING_ARCHIVE_DICTIONARY_FULL: [
        "live_watch",
        "图表历史归档的变量字典已达上限。",
        ["清空不需要的历史记录后继续采样。"],
        false
    ],
    SAMPLING_CLOCK_RECONNECT_FAILED: [
        "sampling",
        "自适应降频后未能重连采样会话。",
        ["检查 SWD 接线与供电，手动降低采样时钟后重启采样。"],
        true
    ],
    SAMPLING_CLOCK_RESTORE_FAILED: [
        "sampling",
        "恢复原采样时钟时失败。",
        ["用 {{method:sampling.status}} 检查当前状态。"],
        true
    ],
    SAMPLING_HOST_BACKLOG: [
        "sampling",
        "宿主处理采样数据积压超限，会话已保护性停止。",
        ["降低采样频率或减少同时监视的变量数量。"],
        true
    ],
    SAMPLING_RECOVERY_IDENTITY_UNCONFIRMED: [
        "sampling",
        "断线恢复时无法确认目标设备身份，已拒绝自动续采。",
        ["用 {{chipRead}} 或 probe_list 确认探针与目标后重新启动采样。"],
        false
    ],
    LIVE_PANEL_NOT_OPEN: [
        "live_watch",
        "指定的实时图表面板未打开或未就绪，无法读取该面板的历史缓冲。",
        [
            '若 details.backgroundHistoryAvailable 为真，省略 panelId 重试 chart_history_query / chart_export_csv 读取后台历史；否则用 {{method:workspace.status}}（sections: ["charts"]）确认可用来源或打开实时图表面板。'
        ],
        true
    ],
    INVALID_PANEL_ID: [
        "input",
        "指定的图表面板 ID 无效。",
        ['用 {{method:workspace.status}}（sections: ["charts"]）查看有效的 panelId。'],
        false
    ],
    RESULT_CURSOR_STALE: [
        "input",
        "结果游标已过期，或当前工具与工程窗口和原请求不一致。",
        ["核对原工具和工作区。已过期的快照无法恢复，不要自动重复采样或变更操作。"],
        false
    ],
    HISTORY_CURSOR_STALE: [
        "live_watch",
        "图表历史游标已过期或历史已被清空/切换面板。",
        ["不带 cursor 重新调用 chart_history_query 获取最新区间与游标。"],
        true
    ],
    CHART_FFT_SUPERSEDED: [
        "cancelled",
        "FFT 计算被更新的请求取代。",
        ["若仍需结果请重新调用 chart_history_query(mode: fft)。"],
        true
    ],
    CHART_HISTORY_RESTORE_CANCELLED: ["cancelled", "图表历史恢复已取消。", ["按需重试。"], true],
    CHART_VIEW_INVALID: [
        "input",
        "图表查询区间或视图参数无效。",
        ["检查 from/to、lastSeconds 与 points 参数。"],
        false
    ],
    CHART_VIEW_TOO_LARGE: [
        "input",
        "请求的图表点数或时间窗口超出单次预算。",
        ["缩小时间范围或减少 maxPoints 后重试。"],
        false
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
    CSV_EXPORT_CANCELLED: [
        "cancelled",
        "导出期间工作区或图表状态发生变化，导出已中止。",
        ['用 {{method:workspace.status}}（sections: ["charts"]）核对后重试。'],
        true
    ],
    EXPORT_PATH_INVALID: [
        "input",
        "CSV 导出路径不合法或位于工作区之外。",
        ["提供当前工作区内的相对 .csv 文件路径。"],
        false
    ],
    MEMORY_ANALYSIS_CHANGED: [
        "firmware",
        "内存分析期间 ELF 或链接脚本发生了变化。",
        ["重新调用 elf_analyze 获取最新分析结果。"],
        true
    ],
    INVALID_MEMORY_LAYOUT_PATH: [
        "input",
        "指定的链接脚本（.ld）或映射文件（.map）路径无效。",
        ["传入工作区内的 .ld/.map 相对路径，或传空字符串恢复自动检测。"],
        false
    ],

    // --- Variable Writes ---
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
    WRITE_CONNECTION_CHANGED: [
        "write_safety",
        "规划与执行写入之间物理探针或目标连接发生变化，已中止写入。",
        ["重新确认探针连接并重新发起写入计划。"],
        false
    ],
    RUNTIME_WRITE_DISABLED: [
        "write_safety",
        "当前配置或会话禁止运行态写入变量。",
        ["在调试暂停态执行写入，或由用户确认开启允许运行态写入。"],
        false
    ],
    NEEDS_RUNTIME_READ: [
        "write_safety",
        "该动态目标需要在写入前先解析运行时指针地址。",
        ["确认目标会话支持运行态读取或在调试暂停态重试。"],
        false
    ],
    INVALID_WRITE_PLAN: [
        "write_safety",
        "写入计划校验失败（地址、对齐或字节长度不合法）。",
        ["核对变量路径与类型后重新发起写入。"],
        false
    ],
    WRITE_FAILED: [
        "write_safety",
        "底层硬件写入内存命令失败。",
        ["先只读确认目标当前值，检查探针连接与供电后再决定是否重试。"],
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

    // --- SVD & Peripherals ---
    SVD_NOT_CONFIGURED: [
        "configuration",
        "当前工作区没有绑定 SVD 文件。",
        ["使用 {{configSvd}} 选择 SVD，或调用 svd_download 下载官方 SVD。"],
        false
    ],
    SVD_READ_FAILED: ["configuration", "已绑定的 SVD 文件不存在或不可读。", ["重新选择 SVD 后重试。"], true],
    SVD_NOT_FOUND: [
        "configuration",
        "SVD 库中未找到匹配条目或文件。",
        ["调用 svd_list 检查本地库或用 svd_download 下载。"],
        false
    ],
    SVD_CANDIDATE_AMBIGUOUS: [
        "input",
        "官方 CMSIS-Pack 中匹配到多个候选设备 SVD，非交互模式下需要显式指定 device。",
        ['从 details.candidates 中选出准确型号，重新调用 svd_download(device: "...")。'],
        false
    ],
    SVD_LICENSE_REQUIRED: [
        "user_decision",
        "下载官方 CMSIS-Pack SVD 需要明确接受厂商许可协议。",
        ["向用户展示 details.licenseUrl / details.vendor，经同意后重新调用 svd_download(acceptLicense: true)。"],
        false
    ],
    SVD_DOWNLOAD_BUSY: [
        "resource_conflict",
        "已有官方 SVD 下载任务正在进行。",
        ["等待当前下载完成后用 svd_list 查看结果。"],
        true
    ],
    SVD_LIBRARY_BUSY: ["resource_conflict", "SVD 本地库正在更新中。", ["稍后重试。"], true],
    SVD_BINDING_CHANGED: [
        "configuration",
        "操作期间工作区的 SVD 绑定发生了变化。",
        ["用 svd_list 确认当前绑定后重试。"],
        true
    ],
    SVD_CHANGED: ["configuration", "SVD 文件内容在读取期间发生了变化。", ["重试当前外设查询或读取。"], true],
    SVD_BUDGET_EXCEEDED: [
        "configuration",
        "SVD 展开节点数超出安全解析预算。",
        ["检查 SVD 文件是否异常庞大或损坏。"],
        false
    ],
    SVD_PARSER_BUSY: ["resource_conflict", "SVD 解析工作线程正忙。", ["稍后重试。"], true],
    SVD_PARSE_TIMEOUT: ["timeout", "SVD XML 解析超时。", ["检查 SVD 文件大小与完整性后重试。"], true],
    SVD_TOO_LARGE: ["configuration", "下载或导入的 SVD 文件体积超出上限。", ["选择标准芯片 SVD 文件。"], false],
    SVD_NOT_IN_PACK: [
        "configuration",
        "下载的 CMSIS-Pack 中未包含目标设备的 SVD 文件。",
        ["改用 svd_download 指定其他型号或手动绑定本地 SVD。"],
        false
    ],
    SVD_DEVICE_MISMATCH: [
        "configuration",
        "所选 SVD 与当前目标芯片型号不匹配。",
        ["选择与当前 MCU 一致的 SVD 文件。"],
        false
    ],
    SVD_VENDOR_MISMATCH: [
        "configuration",
        "所选 SVD 与当前目标芯片厂商不匹配。",
        ["选择与当前 MCU 厂商一致的 SVD 文件。"],
        false
    ],
    NO_SVD_CANDIDATE: [
        "configuration",
        "官方索引中未找到匹配当前 MCU 的 SVD 候选项。",
        ["可传入更具体的 device 名称或手动绑定本地 SVD。"],
        false
    ],
    INVALID_SVD_ID: [
        "input",
        "SVD 库哈希 ID 格式无效。",
        ["调用 svd_list 获取 64 位十六进制 hash，或传空字符串清除绑定。"],
        false
    ],
    INVALID_SVD_ADDRESS: ["configuration", "SVD 寄存器地址无效或越界。", ["检查 SVD 文件完整性。"], false],
    INVALID_SVD_DERIVATION: [
        "configuration",
        "SVD derivedFrom 继承关系无效或存在循环。",
        ["更换合规的 SVD 文件。"],
        false
    ],
    INVALID_SVD_DIMENSION: ["configuration", "SVD dim/dimIndex 维度定义无效。", ["更换合规的 SVD 文件。"], false],
    INVALID_SVD_FIELD: ["configuration", "SVD 位域范围定义无效。", ["更换合规的 SVD 文件。"], false],
    INVALID_SVD_SIZE: ["configuration", "SVD 文件或寄存器位宽无效。", ["更换合规的 SVD 文件。"], false],
    INVALID_SVD_STRUCTURE: ["configuration", "SVD XML 结构缺少必需元素。", ["更换合规的 SVD 文件。"], false],
    INVALID_SVD_VALUE: ["configuration", "SVD 数值或枚举定义无效。", ["更换合规的 SVD 文件。"], false],
    INVALID_SVD_WRITE_CONSTRAINT: ["configuration", "SVD writeConstraint 定义无效。", ["更换合规的 SVD 文件。"], false],
    INVALID_SVD_XML: ["configuration", "SVD XML 格式无效。", ["更换合规的 SVD 文件。"], false],
    UNSUPPORTED_SVD_ENDIAN: ["configuration", "不支持该 SVD 声明的字节序。", ["仅支持 little/big 字节序。"], false],
    UNSUPPORTED_SVD_REGISTER_SIZE: [
        "configuration",
        "不支持该 SVD 寄存器位宽（仅支持 8/16/32/64 位）。",
        ["检查 SVD 定义。"],
        false
    ],
    UNSAFE_XML: ["configuration", "XML 包含被禁止的 DTD/实体等不安全结构。", ["请使用干净的官方 SVD 文件。"], false],
    INVALID_XML: ["configuration", "下载或解析的 XML 文件格式错误。", ["重试下载或检查源包完整性。"], false],
    INVALID_PACK: ["configuration", "下载的 CMSIS-Pack 归档无效或已损坏。", ["稍后重试下载。"], true],
    DUPLICATE_PACK_ENTRY: [
        "configuration",
        "CMSIS-Pack 归档包含重复路径条目，已拒绝解压。",
        ["更换干净的官方包源。"],
        false
    ],
    UNSAFE_ARCHIVE_ENTRY: [
        "configuration",
        "归档包含路径穿越等不安全条目，已拒绝解压。",
        ["检查下载源完整性。"],
        false
    ],
    UNSAFE_PACK_LINK: ["configuration", "归档包含不安全符号链接，已拒绝解压。", ["检查下载源完整性。"], false],
    UNSAFE_PACK_PATH: ["configuration", "归档包含非法路径，已拒绝解压。", ["检查下载源完整性。"], false],
    UNSAFE_SOURCE: ["configuration", "下载源地址不在受信任的白名单内。", ["仅从官方白名单下载。"], false],
    INSECURE_SOURCE: ["configuration", "下载源未使用 HTTPS，已拒绝。", ["仅支持 HTTPS 下载源。"], false],
    CHECKSUM_MISMATCH: ["configuration", "下载文件校验和不匹配。", ["重试下载，若持续失败请检查网络环境。"], true],
    HTTP_ERROR: ["network", "下载官方资源时远端返回 HTTP 错误。", ["检查网络连接后稍后重试。"], true],
    TOO_MANY_REDIRECTS: ["network", "下载请求重定向次数过多。", ["检查代理或网络配置后重试。"], true],
    DOWNLOAD_TIMEOUT: ["timeout", "下载官方资源超时。", ["检查网络连接后重试。"], true],
    DOWNLOAD_TOO_LARGE: ["network", "下载资源体积超过安全上限。", ["中止下载并核对来源。"], false],
    DOWNLOAD_CANCELLED: ["cancelled", "下载任务已取消。", ["按需重试。"], true],
    LICENSE_DECLINED: ["user_decision", "用户未同意许可协议，已取消下载。", ["经用户同意后再重新发起。"], false],
    SVD_TARGET_NOT_FOUND: [
        "peripheral_resolution",
        "SVD 中没有匹配的外设、寄存器或字段路径。",
        [
            "检查 details.invalidTargets 中的全部无效路径。",
            "使用 {{peripheralList}} 查看当前 SVD 的实际命名后，一次性修正整批请求。"
        ],
        false
    ],
    NO_PERIPHERAL_TARGETS: ["input", "未提供要读取的外设寄存器目标。", ["传入至少 1 个 SVD 寄存器或外设路径。"], false],
    NO_PERIPHERAL_WRITES: ["input", "未提供要写入的外设寄存器目标。", ["传入至少 1 项写入目标和值。"], false],
    DUPLICATE_PERIPHERAL_WRITE: [
        "input",
        "同一次写入请求中重复修改了同一寄存器或字段。",
        ["合并同一寄存器的写入项后重试。"],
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
    PERIPHERAL_ACCESS_BUSY: ["resource_conflict", "外设访问通道正被其他请求占用。", ["等待当前请求完成后重试。"], true],
    PERIPHERAL_ACCESS_UNSUPPORTED: [
        "backend",
        "当前活动会话不支持直接访问外设寄存器。",
        ["在调试暂停态或支持的采样会话中重试。"],
        false
    ],
    PERIPHERAL_ADDRESS_UNALIGNED: [
        "peripheral_safety",
        "外设寄存器地址未按宽度对齐。",
        ["检查 SVD 地址偏移定义。"],
        false
    ],
    PERIPHERAL_SAMPLING_REQUIRED: [
        "debug_state",
        "外设寄存器读写需要活动的采样会话或已暂停的调试会话。",
        ["先启动实时采样，或通过 {{debugStart}} 与 {{debugPause}} 暂停调试会话后重试。"],
        true
    ],
    PERIPHERAL_VALUE_CHANGED: [
        "peripheral_safety",
        "读改写期间目标外设寄存器值发生变化，已中止写入以防覆盖其他位。",
        ["先用 {{peripheralRead}} 确认当前寄存器值后再重新提交写入。"],
        true
    ],
    PERIPHERAL_WRITE_CONSTRAINT_VIOLATION: [
        "peripheral_value",
        "写入值违反了 SVD 中声明的 writeConstraint 范围或允许集合。",
        ["按 SVD 约束修正数值后重试。"],
        false
    ],
    PERIPHERAL_WRITE_PARTIAL: [
        "peripheral_safety",
        "批量外设写入中仅部分寄存器写入完成，后续写入中断。",
        ["先用 {{peripheralRead}} 读取所有目标寄存器的当前值后再决定下一步。"],
        false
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
    ]
};

module.exports = { DIAGNOSTICS_DATA };
