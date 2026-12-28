"use strict";

const { publisher, name } = require("../package.json");

const repository = "https://github.com/BakeSheep/EmberProbe-MCU-Flash-Debug";
const extensionId = `${publisher}.${name}`;

const settings = Object.assign(
    {},
    ...require("../package.json").contributes.configuration.map((group) => group.properties)
);
const memory = settings["emberprobe.chartHistoryMaxMiB"].default;
const archive = settings["emberprobe.samplingArchiveMaxMiB"].default;
const platforms = ["Windows x64", "Linux x64", "macOS ARM64"];

const guides = {
    config: "getting-started.md#openocd-与目标配置",
    flash: "flash-debug.md#烧录与下载",
    debug: "flash-debug.md#调试方式",
    "sampling-modes": "variables.md#采样频率",
    "sampling-states": "variables.md#实时采样与历史",
    variables: "variables.md#添加嵌套变量",
    waveform: "waveform.md",
    write: "variables.md#从查看列表写入",
    agent: "agent.md",
    peripheral: "peripherals.md",
    rtos: "flash-debug.md#freertos-任务面板",
    memory: "flash-debug.md",
    chip: "getting-started.md#探针连接",
    rtt: "flash-debug.md#rtt-日志"
};

const links = {
    github: repository,
    vsx: `https://open-vsx.org/extension/${publisher}/${name}`,
    install: `vscode:extension/${extensionId}`,
    marketplace: `https://marketplace.visualstudio.com/items?itemName=${extensionId}`,
    docs: `${repository}/blob/master/docs/guide/getting-started.md`,
    docsEn: `${repository}/blob/master/README_EN.md`
};

// Representative series with matching scripts in the bundled OpenOCD.
const chipVendors = [
    [
        "STMicroelectronics",
        "STM32",
        [
            "STM32C0",
            "STM32F0/F1/F2/F3/F4/F7",
            "STM32G0/G4",
            "STM32H5/H7",
            "STM32N6",
            "STM32L0/L1/L4/L5",
            "STM32U0/U3/U5",
            "STM32WB/WBA/WL",
            "STM32MP13/MP15"
        ]
    ],
    [
        "GigaDevice",
        "GD32",
        ["GD32F101/F103", "GD32F130/F150", "GD32F303", "GD32F310/F330/F350", "GD32E23x", "GD32VF103"]
    ],
    ["Geehy", "APM32", ["APM32E030/E103", "APM32F0x/F1x/F4x"]],
    ["Artery", "AT32", ["AT32F403A/F407/F407A", "AT32F413/F415", "AT32F421/F423/F425", "AT32F435/F437", "AT32WB415"]],
    ["WCH", "CH32", ["CH32F103"]],
    ["Raspberry Pi", "RP", ["RP2040", "RP2350"]],
    ["Nordic Semiconductor", "nRF", ["nRF51", "nRF52"]],
    ["Nuvoton", "NuMicro", ["NuMicro M0", "NuMicro M4"]],
    ["HPMicro", "HPM", ["HPM5100", "HPM5300", "HPM6360"]]
];

const agentClients = [
    ["claudecode", "Claude Code"],
    ["codex", "Codex"],
    ["geminicli", "Gemini CLI"],
    ["opencode", "OpenCode"],
    ["githubcopilot", "GitHub Copilot"],
    ["cursor", "Cursor"],
    ["antigravity", "Antigravity"],
    ["deepseek", "DeepSeek Harness"],
    ["workbuddy", "WorkBuddy"]
];

// VS Code Copilot is built in. Other named clients and generic JSON follow mcpClientConfig.
const clientNames = {
    claude: "Claude Code",
    codex: "Codex",
    gemini: "Gemini CLI",
    grokbuild: "Grok Build",
    opencode: "OpenCode",
    cursor: "Cursor",
    antigravity: "Antigravity",
    copilotCli: "GitHub Copilot CLI",
    dsh: "DeepSeek Harness",
    kimi: "Kimi Code",
    mcode: "MiniMax Code",
    workbuddy: "WorkBuddy",
    codebuddy: "CodeBuddy CLI",
    hermes: "Hermes Agent",
    pi: "Pi",
    omp: "Oh My Pi",
    zcode: "ZCode",
    qoder: "Qoder CLI",
    json: "JSON"
};
const otherClients = Object.values(clientNames).filter((name) => !agentClients.some(([, label]) => label === name));

const mcpTools = {
    config: [
        "config_get",
        "config_set",
        "project_discover",
        "openocd_check",
        "probe_list",
        "probe_select",
        "probe_scan_targets"
    ],
    target: ["chip_read", "target_control", "fault_read"],
    flash: ["deployment_plan", "flash_program", "flash_verify"],
    variables: ["variables_list", "variables_read", "variables_write"],
    watch: ["chart_panels_list", "watch_add", "watch_list", "watch_remove"],
    sampling: [
        "variables_sample",
        "sampling_status",
        "sampling_control",
        "sampling_configure",
        "chart_history_status",
        "chart_history_clear",
        "variables_export_csv"
    ],
    debug: ["debug_status", "debug_select", "debug_start", "debug_control"],
    inspect: ["debug_inspect", "debug_evaluate", "memory_read", "debug_breakpoints_list", "debug_breakpoints_update"],
    rtos: ["rtos_status", "rtos_snapshot"],
    peripherals: ["svd_list", "svd_bind", "svd_download", "peripherals_list", "peripherals_read", "peripherals_write"],
    rtt: ["rtt_status", "rtt_read", "rtt_control", "rtt_configure", "rtt_record", "rtt_write"],
    elf: ["elf_analyze", "memory_source_get", "memory_source_set"],
    cubemx: [
        "cubemx_detect",
        "cubemx_inspect",
        "cubemx_query",
        "cubemx_candidate",
        "cubemx_check",
        "cubemx_prepare",
        "cubemx_start",
        "cubemx_execute",
        "cubemx_status",
        "cubemx_cancel"
    ],
    permission: ["permission_get", "permission_reset"]
};

// Copy says what the visitor gets, not how to operate it or how it works; facts still follow docs/guide/.
// `chapters` runs in the order of use. A chapter's id defaults to its recording in website/capture/scenes.js.
const content = {
    zh: {
        htmlLang: "zh-CN",
        title: "EmberProbe · VS Code 中的 MCU 烧录、调试与波形分析",
        description:
            "在 VS Code 中烧录和调试 STM32 等 Cortex-M 芯片及部分 RISC-V 目标。运行时观测变量、调整可写参数并回读，分析波形和 FFT，按授权接入 MCP Agent。",
        skip: "跳到正文",
        language: "English",
        navLabel: "主导航",
        projectLabel: "项目链接",
        subtitle: "在 VS Code 中烧录、调试 MCU，实时查看变量和波形",
        install: "安装到 VS Code",
        marketplace: "在网页中查看",
        installTitle: "安装到 VS Code · EmberProbe",
        installDescription: "在桌面 VS Code 安装 EmberProbe，或访问网页商店。",
        installHeading: "安装 EmberProbe",
        installAttempt: "已请求打开 VS Code",
        installLead: "在电脑上用 VS Code 1.85 或更高版本安装。也可打开网页商店查看扩展。",
        installCommandHint: "在 VS Code 按 Ctrl+P（macOS 为 ⌘P），输入以下命令安装。",
        tour: "打开引导教程",
        heroAlt: "EmberProbe 模拟界面，侧栏显示可调参数，波形窗口同时显示采样曲线和 FFT 频谱",
        mediaNote: "界面与录屏使用模拟数据",
        menu: "目录",
        watchClips: "查看录屏",
        videoError: "视频无法播放。",
        player: { pause: "暂停", play: "播放", enlarge: "放大", exit: "退出放大" },
        chapters: [
            {
                id: "config",
                nav: "配置",
                title: "从工程识别固件和芯片",
                lead: "在 VS Code 1.85+ 调试 STM32 等 Cortex-M 芯片及部分 RISC-V 目标。按硬件选择 OpenOCD、probe-rs 或 Near-DAP，符合条件时自动接入 XR-DAP。",
                alt: "点击自动检测配置后填入固件和脚本，刷新探针列表显示内核型号，再选择探针",
                support: {
                    title: "OpenOCD 接口与安装包",
                    probes: {
                        label: "调试器",
                        items: [
                            "J-Link",
                            "ST-Link",
                            "CMSIS-DAP",
                            "DAPLink",
                            "XDS110",
                            "Nu-Link",
                            "TI-ICDI",
                            "FTDI",
                            "KitProg",
                            "CH347",
                            "CK-Link"
                        ]
                    },
                    chips: "部分内置 OpenOCD 目标配置示例",
                    systems: { label: "操作系统", items: platforms },
                    note: "脚本不保证实板兼容，请核对具体型号和探针。三个平台均含 probe-rs，macOS 需另装 OpenOCD。"
                }
            },
            {
                id: "flash",
                nav: "烧录",
                title: "一键烧录所选固件",
                lead: "可开启烧录前 CMake 编译，默认关闭。通过 SWD 连接 Cortex-M 时，OpenOCD 可自动提速。",
                alt: "点击烧录后，侧栏显示当前阶段，终端输出烧录日志和摘要"
            },
            {
                id: "debug",
                nav: "调试",
                title: "集成断点调试",
                lead: "内置调试器，断点、单步、调用栈、变量和寄存器一应俱全。",
                alt: "设置断点后复位调试，停在 main，继续运行命中断点并单步，停止后用不复位调试附加到目标",
                points: [
                    ["工具链自动寻找", "调试通常需要本机有匹配的工具链。可自动查找 ARM GDB，也可指定路径。"],
                    ["复位调试", "下载所选固件，从头运行并停在 main。"],
                    ["不复位调试", "附加会暂停目标，不复位、不下载。请确认 ELF 与板上固件匹配。"],
                    ["原生 VS Code 调试体验", "熟悉的调试工具栏、变量与调用栈视图，调试控制台直接输入 GDB 命令。"]
                ]
            },
            {
                id: "sampling",
                nav: "采样",
                zone: {
                    title: "实时采样与波形",

                    stats: [
                        ["不限速", "仅独立采样可选"],
                        ["C / C++", "常见类型与部分 STL"],
                        ["非侵入", "运行时读取变量"],
                        ["零代码", "无需在固件中埋点"]
                    ],
                    modes: {
                        id: "sampling-modes",
                        title: "侧栏与波形窗口，按需选择",
                        lead: "随手看一眼用侧栏，细看和留存用波形窗口。",
                        cards: [
                            {
                                kind: "sidebar",
                                name: "侧栏观测",
                                fit: "时效要求低 · 无需导出",
                                rate: "20 Hz",
                                rateNote: "目标刷新率，繁忙时会降低",
                                shot: "mode-sidebar",
                                alt: "侧栏实时读写：查看列表显示 g_sensor_temp、g_motor_rpm、g_bus_voltage 的当前值，写入列表可调 g_target_rpm 和 g_pid_kp",
                                facts: [
                                    ["数据", "当前数值", "实时读写，写后自动回读"],
                                    ["记录", "即时观测", "结构体展开才读，折叠即停"],
                                    ["窗口", "侧栏常驻", "与调试器并排，无需切换"]
                                ]
                            },
                            {
                                kind: "chart",
                                name: "波形图采样",
                                fit: "时效要求高 · 需要导出",
                                rate: "不限速",
                                rateNote: "自定义频率，独立采样可不限速",
                                shot: "mode-chart",
                                alt: "波形窗口：左侧是三个变量的当前值，右侧是归一化后的历史曲线和时间轴",
                                facts: [
                                    ["数据", "实时曲线", "当前值与历史波形同时看"],
                                    ["记录", "本次会话", "退出前按变量和时间段导出 CSV"],
                                    ["窗口", "独立波形窗口", "多个窗口，各自独立"]
                                ]
                            }
                        ],
                        silent: {
                            title: "静默采样",
                            scope: "仅波形窗口",
                            text: "隐藏的曲线和结构体成员照常记录，重新显示即可看到隐藏期间的历史。",
                            steps: ["隐藏曲线", "持续记录", "CSV 导出"]
                        }
                    },
                    states: {
                        id: "sampling-states",
                        title: "全场景采样",
                        lead: "不开调试、调试运行、断点暂停，三种状态都能采样。",
                        items: [
                            {
                                id: "sampling-standalone",
                                name: "独立运行",
                                tag: "不限速",
                                text: "仅独立采样可选不限速。实际速率取决于探针、变量数、地址分布和运行环境。",
                                alt: "在波形窗口把采样率拖到不限速，开始采样后曲线持续绘制"
                            },
                            {
                                id: "sampling-debug",
                                name: "调试运行中",
                                tag: "按请求频率",
                                text: "边调试边看曲线。调试启动时采样暂停，程序继续运行后按请求频率接着采。",
                                alt: "采样中用不复位调试附加到目标，采样暂停；点继续运行后曲线恢复绘制"
                            },
                            {
                                id: "sampling-break",
                                name: "断点暂停时",
                                tag: "每停一次读一组",
                                text: "每次命中断点或单步停下，都读取一组当前值，配合单步观察变量变化。",
                                alt: "命中断点后单步执行，侧栏数值随每次停下刷新；回到波形窗口，每次停下对应一个采样点"
                            }
                        ]
                    },
                    types: {
                        id: "variables",
                        title: "查看 C/C++ 变量",
                        lead: "从固件的调试信息自动解析地址和类型，按名称搜索即可添加。同名 static 变量会标出来源文件。",
                        gallery: [
                            {
                                id: "type-basic",
                                name: "基本类型",
                                text: "整数、浮点、布尔和 const 常量，按声明的类型读取，直接显示数值。",
                                alt: "侧栏查看列表：g_sensor_temp、g_motor_rpm、g_error_count、g_motor_enabled、g_temp_limit 及其类型和数值"
                            },
                            {
                                id: "type-struct",
                                name: "结构体与数组",
                                text: "结构体、数组和结构体数组逐层展开，每个成员都标出类型和数值。",
                                alt: "侧栏中展开的 g_imu 结构体和 g_sensors 结构体数组，显示各成员的类型和数值"
                            },
                            {
                                id: "type-enum",
                                name: "枚举",
                                text: "自动读取枚举定义，显示成员名加数值。带作用域的成员和同值成员也能读懂。",
                                alt: "侧栏中 g_motor_mode 显示 MODE_RUN(1)，g_app_state 显示 .Active / .Ready(3)"
                            },
                            {
                                id: "type-pointer",
                                name: "指针解引用与 C++ 引用",
                                text: "侧栏和波形窗口可逐层展开数据指针。C++ 引用直接显示目标值或成员。函数指针显示函数名，字符串指针可直接查看文本。",
                                alt: "侧栏中 g_active_sensor 展开为 g_sensors[1] 的成员，C++ 引用 g_target_rpm_ref 直接显示目标转速"
                            },
                            {
                                id: "type-class",
                                name: "C++ 类与标准库",
                                text: "类成员、std::atomic、unique_ptr、std::function 各显示为一行，编译器和标准库的内部成员默认隐藏。",
                                alt: "侧栏中展开的 app::Motor 对象 g_motor，显示 name、state、speed、driver、on_fault，并提示已隐藏 2 个内部成员"
                            },
                            {
                                id: "type-stl",
                                name: "STL 容器",
                                text: "在 EmberProbe 查看列表中展开 vector 等容器，实时读出元素及当前值。optional 的值也可直接查看。",
                                alt: "EmberProbe 侧栏查看列表中，g_rpm_history 的 vector 展开三个元素，g_speed_limit 的 optional 显示当前值"
                            }
                        ]
                    },
                    chart: {
                        id: "waveform",
                        title: "完整的绘图工具",
                        lead: "冻结显示时后台继续采样。可回看本次会话的历史，退出前请导出 CSV。",
                        alt: "把采样率调到不限速，冻结图表，拖动历史时间轴，选择曲线和范围导出 CSV，再打开 FFT 频谱",
                        features: [
                            ["缩放与归一化", "切换时间窗口，一键归一化，量级不同的曲线放在一起比较。"],
                            ["多个波形窗口", "每个窗口有独立的变量列表。退出时删除临时归档，重启不会恢复原始采样点。"],
                            ["DEC / HEX / BIN", "按变量切换显示进制，不影响采样和导出。"],
                            ["实时 FFT", "用频谱光标检查峰值，导出频谱数据。"],
                            [
                                "大容量历史",
                                `默认内存预算 ${memory} MiB，临时磁盘上限 ${archive} MiB。达到上限可能暂停，写入失败可能留下缺口。`
                            ],
                            ["自由导出 CSV", "按窗口选择变量和时间段，导出仍可用的原始采样点。"]
                        ],
                        shots: [
                            {
                                id: "chart-menu",

                                alt: "波形窗口中 g_motor_rpm 的右键菜单，含类型、进制 DEC/HEX/BIN、增益和曲线样式"
                            },
                            {
                                id: "chart-export",

                                alt: "导出 CSV 对话框，勾选三条曲线并选择时间范围"
                            }
                        ]
                    }
                }
            },
            {
                id: "write",
                clip: "variables",
                nav: "写入",
                title: "调整可写变量，自动回读",
                lead: "OpenOCD 独立采样时，对齐的 32 位写入可不停核，其他写入可能短暂停核。调试运行中另有限制。",
                alt: "侧栏搜索 g_target_rpm 并加入查看和写入列表，把目标转速改为 2400，观察实际转速上升",
                points: [
                    ["变量与对象成员", "输入新值或拖动滑块，调整全局变量和可写成员。"],
                    ["运行时定位", "可调整指针所指对象的可写标量成员。写入堆对象前需设置有效堆边界。"],
                    ["回读确认", "写入前复核目标，写入后回读。动态目标的地址或类型变化时，对应的写入项会停用。"]
                ],
                shot: {
                    id: "write-member",
                    alt: "侧栏写入列表中，已修改 g_active_sensor 指向的对象成员并显示回读结果"
                }
            },
            {
                id: "agent",
                nav: "Agent",
                title: "用 MCP 接入 Agent",
                lead: "内置 MCP 服务器，Agent 可以帮你烧录、读写变量、调试、查看外设和生成 CubeMX 代码。",
                alt: "在侧栏为 Gemini CLI 安装 MCP 服务器，升级 Codex 配置，再查看完全允许 Agent 操作开关",
                points: [
                    ["MCP 一键接入", "安装 MCP 配置不会自动授权连接硬件。VS Code 内置提供 Copilot 集成。"],
                    [
                        "敏感操作默认确认",
                        "烧录、写入等默认需确认。按明确要求可记住部分授权 24 小时。可信工作区可在界面开启完全允许，仍有安全检查。"
                    ],
                    ["MCP 工作流提示", "内置烧录、变量调试和故障排查等六个工作流。"]
                ]
            }
        ],
        agent: {
            clientsTitle: "部分 Agent 客户端",
            clientList: `其他配置选项包括 ${otherClients.join("、")}。`,
            capabilitiesTitle: "MCP 能力",
            capabilities: [
                ["config", "工程配置", "读取与更新工程配置，列出并选择已连接的调试器。"],
                ["target", "芯片与运行状态", "读取芯片信息与故障现场，独立暂停、继续或复位目标。"],
                ["flash", "固件烧录与校验", "烧录 ELF 固件、校验 Flash 内容，并复位运行。"],
                ["variables", "变量读写", "搜索全局与静态变量，通过 C++ 引用或指针读取成员，写入可写标量并回读。"],
                ["watch", "观测列表", "列出波形窗口，添加、查看或移除侧栏与指定窗口中的观测变量。"],
                ["sampling", "实时采样与导出", "控制和配置实时采样，查看、清除或导出指定窗口的波形历史。"],
                ["debug", "调试控制", "查看和选择会话，启动或附加调试，暂停、继续、单步、重启与停止。"],
                ["inspect", "断点与现场查看", "管理断点与数据断点，暂停时查看线程、调用栈、变量与原始内存。"],
                ["rtos", "FreeRTOS 任务", "查看 RTOS 支持状态，暂停时读取任务状态、优先级与栈使用。"],
                ["peripherals", "外设寄存器", "按 SVD 搜索外设、寄存器与位域，读取或写入数值。"],
                ["rtt", "RTT 日志", "启停 RTT，选择采集来源并将固件日志保存到工作区。向固件输入默认需确认。"],
                ["elf", "内存占用", "分析 ELF 的 Flash、RAM、内存区域、段与大符号占用。"],
                [
                    "cubemx",
                    "CubeMX 代码生成",
                    "查看与检查工程，准备配置改动并生成代码，跟踪或取消操作；支持 .ioc 与 .ioc2。"
                ],
                ["permission", "操作权限", "查看或清除已记住的工程授权与待确认请求。"]
            ],
            groups: [
                [
                    "setup",
                    "连接与配置",
                    "从识别调试器到检查芯片和内存，为操作做好准备。",
                    ["config", "target", "elf", "permission"]
                ],
                ["flash", "烧录与校验", "可离线预览实验性多镜像方案。预览不授权烧录。", ["flash"]],
                ["watch", "变量与波形", "读写变量、持续采样，回看波形并导出记录。", ["variables", "watch", "sampling"]],
                ["debug", "断点与调试", "控制程序执行，查看断点现场与 FreeRTOS 任务。", ["debug", "inspect", "rtos"]],
                ["peripherals", "外设与日志", "查看和修改外设寄存器，通过 RTT 读取固件输出。", ["peripherals", "rtt"]],
                ["cubemx", "CubeMX 代码生成", "检查工程、准备配置改动，并跟踪代码生成。", ["cubemx"]]
            ],
            toolsLabel: "MCP 工具",
            detailsLabel: "查看工具明细"
        },
        tools: {
            id: "tools",
            nav: "工具",
            title: "更多工具",
            lead: "侧栏里的其他实用工具。",
            items: [
                {
                    id: "peripheral",
                    title: "外设寄存器",
                    lead: "借助 SVD 查看和修改寄存器与位域。采样时展开外设可持续刷新。",
                    alt: "展开 TIM2 外设，寄存器值持续刷新，再展开 CR1 查看位域"
                },
                {
                    id: "rtos",
                    title: "FreeRTOS 任务",
                    lead: "暂停单核小端 ARM32 目标后查看任务和优先级。栈统计取决于固件。",
                    alt: "调试暂停时刷新任务表，再展开 ControlTask 查看详情"
                },
                {
                    id: "memory",
                    title: "内存占用",
                    lead: "FLASH、RAM 和各内存区域用了多少，一目了然。",
                    alt: "刷新内存占用，显示 FLASH、RAM 和 CCMRAM 的用量"
                },
                {
                    id: "chip",
                    title: "芯片信息",
                    lead: "探针空闲时读取内核、器件 ID 和容量等信息。唯一 ID 取决于目标。",
                    alt: "读取芯片信息，展开详情查看器件 ID、唯一 ID 和调试连接"
                },
                {
                    id: "rtt",
                    title: "RTT 日志",
                    lead: "固件接入 RTT 后，可搜索日志、跳转源码、保存和发送命令。Rust defmt 需匹配的 ELF 和支持的后端。",
                    alt: "在侧栏启动 RTT，底部的 RTT 终端持续显示固件日志；开启保存日志后，在输入框发送 status 命令并收到固件回应"
                }
            ]
        },
        source: "源代码",
        releases: "版本更新",
        issues: "问题反馈",
        license: "MIT 许可证",
        demoTitle: "EmberProbe 引导教程",
        simulation: "模拟环境，不连接硬件",
        back: "返回官网",
        reset: "重新开始",
        tourTitle: "引导教程",
        tourExit: "退出教程",
        tourResume: "重新开始本章",
        tourPreparing: "正在准备模拟环境",
        tourSkip: "跳过此步",
        tourLocate: "定位当前步骤",
        tourBlocked: "请先完成前面的操作，或点击本章标题重新开始。",
        tourMissing: "教程数据加载失败。请重试或查看录屏。",
        tourNext: "下一步",
        tourNextChapter: "下一章",
        tourChapterDone: "本章完成。",
        tourAllDone: "全部章节已完成。退出教程后可以继续在编辑器中操作。",
        mobileHint: "请在宽度超过 900 像素的桌面窗口学习教程。也可以先看录屏，或手动加载模拟器。",
        loadEditor: "加载模拟器",
        tourError: "模拟器未就绪，请重试或选择其他章节。",
        retry: "重试",
        skipped: "已跳过",
        tourPartial: "本章有跳过的步骤。",
        mobileLink: "在首页查看操作录屏",
        noScript: "引导教程需要启用 JavaScript。"
    },
    en: {
        htmlLang: "en",
        title: "EmberProbe · MCU flashing, debugging and waveforms in VS Code",
        description:
            "Flash and debug STM32 and other Cortex-M chips plus select RISC-V targets in VS Code. Watch live variables, tune writable values with readback, explore FFT spectra and authorize MCP agents.",
        skip: "Skip to content",
        language: "中文",
        navLabel: "Main navigation",
        projectLabel: "Project links",
        subtitle: "Flash and debug MCUs in VS Code. Watch live variables and waveforms.",
        install: "Install in VS Code",
        marketplace: "View in Marketplace",
        installTitle: "Install in VS Code · EmberProbe",
        installDescription: "Install the EmberProbe extension by opening its Marketplace page directly in VS Code.",
        installHeading: "Install EmberProbe",
        installAttempt: "Requested to open VS Code",
        installLead: "Install with VS Code 1.85 or later on your computer, or view the extension in a web store.",
        installCommandHint: "Run in VS Code Quick Open (Ctrl+P or ⌘P on macOS).",
        tour: "Open the guided tour",
        heroAlt: "EmberProbe simulation with tuning controls, live waveforms and an FFT spectrum",
        mediaNote: "Screenshots and recordings use simulated data",
        menu: "Menu",
        watchClips: "Watch recordings",
        videoError: "Video unavailable.",
        player: { pause: "Pause", play: "Play", enlarge: "Enlarge", exit: "Exit enlarged view" },
        chapters: [
            {
                id: "config",
                nav: "Setup",
                title: "One-click setup. No launch.json.",
                lead: "Use VS Code 1.85+ for STM32 and other Cortex-M chips or select RISC-V targets. Choose OpenOCD, probe-rs or Near-DAP for your hardware. XR-DAP connects automatically on eligible setups.",
                alt: "Auto-detect fills in the firmware and scripts, a refresh shows each probe's core, then a probe is selected",
                support: {
                    title: "OpenOCD interfaces and extension packages",
                    probes: {
                        label: "Debug probes",
                        items: [
                            "J-Link",
                            "ST-Link",
                            "CMSIS-DAP",
                            "DAPLink",
                            "XDS110",
                            "Nu-Link",
                            "TI-ICDI",
                            "FTDI",
                            "KitProg",
                            "CH347",
                            "CK-Link"
                        ]
                    },
                    chips: "Sample targets in bundled OpenOCD scripts",
                    systems: { label: "Operating systems", items: platforms },
                    note: "Check the exact device and probe. A script alone does not guarantee board support. All three packages include probe-rs. Install OpenOCD separately on macOS."
                }
            },
            {
                id: "flash",
                nav: "Flash",
                title: "Flash the selected firmware",
                lead: "Optional CMake builds before flashing are off by default. OpenOCD can raise the SWD speed automatically on Cortex-M.",
                alt: "After Flash is clicked, the sidebar shows the current stage and the terminal shows the log and a summary"
            },
            {
                id: "debug",
                nav: "Debug",
                title: "Built-in breakpoint debugging",
                lead: "A built-in debugger with breakpoints, stepping, call stack, variables, and registers.",
                alt: "A breakpoint is set, reset debugging stops at main, Continue reaches the breakpoint, then stepping, stopping, and attaching without a reset",
                points: [
                    [
                        "Finds your toolchain",
                        "Most setups need a matching local toolchain. EmberProbe can find ARM GDB or use a path you provide."
                    ],
                    ["Debug with reset", "Downloads the selected firmware, runs from the start, and stops at main."],
                    [
                        "Debug without reset",
                        "Attaching halts the target without resetting or flashing it. Match the ELF to the running firmware."
                    ],
                    [
                        "Native VS Code debugging",
                        "The familiar debug toolbar, variable and call stack views, and a debug console that takes GDB commands."
                    ]
                ]
            },
            {
                id: "sampling",
                nav: "Sampling",
                zone: {
                    title: "Live sampling and waveforms",

                    stats: [
                        ["Unlimited", "Standalone option"],
                        ["C / C++", "Common types and select STL"],
                        ["Non-intrusive", "Read variables while running"],
                        ["Zero code", "No instrumentation"]
                    ],
                    modes: {
                        id: "sampling-modes",
                        title: "Sidebar or waveform window, as the job needs",
                        lead: "Glance at values in the sidebar; study and keep them in the waveform window.",
                        cards: [
                            {
                                kind: "sidebar",
                                name: "Sidebar watch",
                                fit: "Low time resolution · No export",
                                rate: "20 Hz",
                                rateNote: "Target refresh rate, lower under load",
                                shot: "mode-sidebar",
                                alt: "Sidebar live read and write: the watch list shows current values of g_sensor_temp, g_motor_rpm and g_bus_voltage, and the write list adjusts g_target_rpm and g_pid_kp",
                                facts: [
                                    ["Data", "Current values", "Live reads and writes, with readback"],
                                    ["History", "Live view only", "Read structs while open; stop when folded"],
                                    ["Window", "In the sidebar", "Beside the debugger, no switching"]
                                ]
                            },
                            {
                                kind: "chart",
                                name: "Waveform sampling",
                                fit: "High time resolution · Export needed",
                                rate: "Unlimited",
                                rateNote: "Custom rate, uncapped in standalone mode",
                                shot: "mode-chart",
                                alt: "Waveform window: current values of three variables on the left, normalized history curves and a timeline on the right",
                                facts: [
                                    ["Data", "Live curves", "Current values and history together"],
                                    ["History", "Current session", "Export a range to CSV before exiting"],
                                    ["Window", "Separate charts", "Several windows, each independent"]
                                ]
                            }
                        ],
                        silent: {
                            title: "Silent sampling",
                            scope: "Waveform window",
                            text: "Hidden curves and struct members keep recording. Show them again to see the history you missed.",
                            steps: ["Hide curves", "Keep recording", "Export CSV"]
                        }
                    },
                    states: {
                        id: "sampling-states",
                        title: "Sampling in every state",
                        lead: "Without a debugger, while debugging, at a breakpoint: all three states sample.",
                        items: [
                            {
                                id: "sampling-standalone",
                                name: "Standalone",
                                tag: "Unlimited",
                                text: "Only standalone sampling can run uncapped. Throughput depends on the probe, variable count, address layout and host load.",
                                alt: "The waveform window's sample rate is dragged to unlimited, sampling starts and the curves keep drawing"
                            },
                            {
                                id: "sampling-debug",
                                name: "While debugging",
                                tag: "Requested rate",
                                text: "Watch curves as you debug. Sampling pauses as debugging starts and resumes at the requested rate once the program runs.",
                                alt: "During sampling the debugger attaches without reset and sampling pauses; after Continue the curves draw again"
                            },
                            {
                                id: "sampling-break",
                                name: "At a breakpoint",
                                tag: "One set per stop",
                                text: "Every breakpoint hit or step reads one set of current values, so you can follow changes step by step.",
                                alt: "A breakpoint is hit and stepped over, the sidebar values refresh at each stop, and back in the waveform window each stop is one sample"
                            }
                        ]
                    },
                    types: {
                        id: "variables",
                        title: "Inspect C/C++ variables",
                        lead: "Search variables by name using the firmware's debug information. Static variables with the same name show their source files.",
                        gallery: [
                            {
                                id: "type-basic",
                                name: "Basic types",
                                text: "Integers, floats, booleans and const values are read by their declared type and shown as plain numbers.",
                                alt: "Sidebar watch list: g_sensor_temp, g_motor_rpm, g_error_count, g_motor_enabled and g_temp_limit with their types and values"
                            },
                            {
                                id: "type-struct",
                                name: "Structs and arrays",
                                text: "Structs, arrays and arrays of structs open level by level, with each member's type and value.",
                                alt: "The g_imu struct and the g_sensors array of structs open in the sidebar, showing each member's type and value"
                            },
                            {
                                id: "type-enum",
                                name: "Enums",
                                text: "Enum definitions are read automatically and shown as member name plus value, including scoped and same-valued members.",
                                alt: "In the sidebar, g_motor_mode shows MODE_RUN(1) and g_app_state shows .Active / .Ready(3)"
                            },
                            {
                                id: "type-pointer",
                                name: "Pointer dereferencing and C++ references",
                                text: "Expand data pointers one level at a time in the sidebar or waveform window. C++ references show their target values or members directly. Function pointers show names, and string pointers preview text.",
                                alt: "The sidebar expands g_active_sensor into the fields of g_sensors[1] and shows the target speed directly through g_target_rpm_ref"
                            },
                            {
                                id: "type-class",
                                name: "C++ classes and std",
                                text: "Class members, std::atomic, unique_ptr and std::function each read as one row. Compiler and library internals are hidden by default.",
                                alt: "The app::Motor object g_motor open in the sidebar, showing name, state, speed, driver and on_fault, with 2 internal members hidden"
                            },
                            {
                                id: "type-stl",
                                name: "STL containers",
                                text: "Expand vectors and other supported containers in the EmberProbe watch list to see their elements live. Inspect the current value of an optional directly.",
                                alt: "The EmberProbe sidebar watch list expands three vector elements in g_rpm_history and shows the current optional value in g_speed_limit"
                            }
                        ]
                    },
                    chart: {
                        id: "waveform",
                        title: "A complete plotting toolkit",
                        lead: "Freeze the view while sampling continues. Review this session’s history and export CSV before exiting.",
                        alt: "The sample rate is set to unlimited, the chart is frozen, the history timeline is dragged, curves and a range are chosen for CSV export, then FFT opens",
                        features: [
                            [
                                "Zoom and normalize",
                                "Switch time windows and normalize in one click to compare curves of any scale."
                            ],
                            [
                                "Multiple windows",
                                "Each window has its own variables. Temporary archives are deleted on exit. Restarting does not restore raw samples."
                            ],
                            [
                                "DEC / HEX / BIN",
                                "Change a variable's display base without touching sampling or export."
                            ],
                            ["Live FFT", "Inspect peaks with spectrum cursors and export the spectrum."],
                            [
                                "Large history",
                                `Defaults are ${memory} MiB of memory and ${archive} MiB of temporary disk space. Limits can pause sampling. Failed writes can leave gaps.`
                            ],
                            [
                                "Export CSV freely",
                                "Choose variables and a time range in each window to export available raw samples."
                            ]
                        ],
                        shots: [
                            {
                                id: "chart-menu",

                                alt: "The right-click menu for g_motor_rpm in the waveform window, with type, DEC/HEX/BIN base, gain and curve style"
                            },
                            {
                                id: "chart-export",

                                alt: "The CSV export dialog with three curves selected and a time range"
                            }
                        ]
                    }
                }
            },
            {
                id: "write",
                clip: "variables",
                nav: "Write",
                title: "Tune writable values with readback",
                lead: "Standalone OpenOCD sampling supports aligned 32-bit writes without halting. Other writes may briefly halt the core. Debug sessions have additional limits.",
                alt: "The sidebar adds g_target_rpm to the watch and write lists, sets it to 2400 and shows the measured speed rising",
                points: [
                    [
                        "Variables and object members",
                        "Enter a value or drag a slider to tune writable globals and members."
                    ],
                    [
                        "Find members at runtime",
                        "Tune writable scalars reached through pointers. Heap writes require valid heap bounds."
                    ],
                    [
                        "Read-back verification",
                        "EmberProbe checks the target before writing and reads it back afterward. The write card is disabled if a dynamic target's address or type changes."
                    ]
                ],
                shot: {
                    id: "write-member",
                    alt: "The sidebar Write list shows a changed member of the object pointed to by g_active_sensor and the value read back"
                }
            },
            {
                id: "agent",
                nav: "Agent",
                title: "Connect your Agent with MCP",
                lead: "A built-in MCP server lets Agents flash, read and write variables, debug, inspect peripherals, and generate CubeMX code for you.",
                alt: "The MCP server is installed for Gemini CLI in the sidebar, the Codex configuration is upgraded, and the Allow all Agent operations switch is shown",
                points: [
                    [
                        "One-click MCP setup",
                        "VS Code provides Copilot integration. Installing an MCP configuration does not grant hardware access."
                    ],
                    [
                        "Confirmation by default",
                        "Flashing and writes normally require confirmation. On explicit request, some approvals last 24 hours. Allow all in a trusted workspace still enforces safeguards."
                    ],
                    [
                        "MCP workflow prompts",
                        "Six built-in workflows cover tasks like flashing, variable debugging, and fault triage."
                    ]
                ]
            }
        ],
        agent: {
            clientsTitle: "Selected Agent clients",
            clientList: `Additional configuration options include ${otherClients.join(", ")}.`,
            capabilitiesTitle: "MCP capabilities",
            capabilities: [
                [
                    "config",
                    "Workspace setup",
                    "Read and update workspace settings, and list or select connected debug probes."
                ],
                [
                    "target",
                    "Chip and target state",
                    "Read chip identity and fault state; halt, resume, or reset outside a debug session."
                ],
                ["flash", "Flash and verify", "Program ELF firmware, verify Flash contents, then reset and run."],
                [
                    "variables",
                    "Variable access",
                    "Find global and static variables, read members through C++ references or pointers, and write mutable scalars with readback."
                ],
                [
                    "watch",
                    "Watch lists",
                    "List waveform panels and manage watched variables in the sidebar or a selected panel."
                ],
                [
                    "sampling",
                    "Sampling and export",
                    "Control and configure live sampling, then inspect, clear, or export history for a selected panel."
                ],
                [
                    "debug",
                    "Debug control",
                    "Inspect and select sessions, launch or attach, pause, continue, step, restart, and stop."
                ],
                [
                    "inspect",
                    "Breakpoints and inspection",
                    "Manage breakpoints and data breakpoints; inspect threads, stacks, variables, and raw memory while paused."
                ],
                [
                    "rtos",
                    "FreeRTOS tasks",
                    "Check RTOS awareness and read task states, priorities, and stack use while paused."
                ],
                [
                    "peripherals",
                    "Peripheral registers",
                    "Search SVD peripherals, registers, and fields, then read or write their values."
                ],
                [
                    "rtt",
                    "RTT logs",
                    "Start or stop RTT, choose channels, and record firmware output to the workspace. Firmware input asks for approval by default."
                ],
                ["elf", "Memory usage", "Analyze ELF Flash, RAM, memory regions, sections, and largest symbols."],
                [
                    "cubemx",
                    "CubeMX generation",
                    "Inspect and check projects, prepare configuration changes, generate code, and track or cancel operations. Supports .ioc and .ioc2."
                ],
                [
                    "permission",
                    "Permissions",
                    "Inspect or clear remembered workspace permissions and pending confirmations."
                ]
            ],
            groups: [
                [
                    "setup",
                    "Connect and configure",
                    "Find probes, inspect the chip, and check memory before you begin.",
                    ["config", "target", "elf", "permission"]
                ],
                [
                    "flash",
                    "Flash and verify",
                    "Preview experimental multi-image deployments offline. A preview grants no permission to flash.",
                    ["flash"]
                ],
                [
                    "watch",
                    "Variables and waveforms",
                    "Read and write values, capture samples, and export the history.",
                    ["variables", "watch", "sampling"]
                ],
                [
                    "debug",
                    "Breakpoints and debugging",
                    "Control execution and inspect paused state and FreeRTOS tasks.",
                    ["debug", "inspect", "rtos"]
                ],
                [
                    "peripherals",
                    "Peripherals and logs",
                    "Read and write peripheral registers, and follow firmware RTT output.",
                    ["peripherals", "rtt"]
                ],
                [
                    "cubemx",
                    "CubeMX generation",
                    "Check projects, prepare configuration changes, and track code generation.",
                    ["cubemx"]
                ]
            ],
            toolsLabel: "MCP tools",
            detailsLabel: "Explore the tools"
        },
        tools: {
            id: "tools",
            nav: "Tools",
            title: "More tools",
            lead: "More handy tools in the sidebar.",
            items: [
                {
                    id: "peripheral",
                    title: "Peripheral registers",
                    lead: "Inspect and edit registers and bit fields with SVD. Expanded peripherals can refresh during sampling.",
                    alt: "The TIM2 peripheral is expanded, register values keep refreshing, and CR1 is expanded to show its bit fields"
                },
                {
                    id: "rtos",
                    title: "FreeRTOS tasks",
                    lead: "Halt a single-core little-endian ARM32 target to see tasks and priorities. Stack statistics depend on firmware.",
                    alt: "The task table is refreshed during a debug pause, and ControlTask is expanded to show details"
                },
                {
                    id: "memory",
                    title: "Memory usage",
                    lead: "How much FLASH, RAM, and each memory region is used, at a glance.",
                    alt: "Memory usage is refreshed, showing FLASH, RAM, and CCMRAM"
                },
                {
                    id: "chip",
                    title: "Chip information",
                    lead: "Use an idle probe to read core and device details. Available fields, including the unique ID, depend on the target.",
                    alt: "Chip information is read, and the details show device ID, unique ID, and the debug connection"
                },
                {
                    id: "rtt",
                    title: "RTT logs",
                    lead: "With RTT in firmware, search logs, jump to source, save output and send commands. Rust defmt needs a matching ELF and a compatible backend.",
                    alt: "RTT is started from the sidebar and the RTT terminal in the bottom panel streams the firmware log; log saving is turned on, then a status command is sent from the input box and the firmware answers"
                }
            ]
        },
        source: "Source",
        releases: "Releases",
        issues: "Issues",
        license: "MIT License",
        demoTitle: "EmberProbe guided tour",
        simulation: "Simulation only. No hardware connection.",
        back: "Back to website",
        reset: "Start over",
        tourTitle: "Guided tour",
        tourExit: "Exit tour",
        tourResume: "Restart chapter",
        tourPreparing: "Preparing the simulation",
        tourSkip: "Skip this step",
        tourLocate: "Locate current step",
        tourBlocked: "Check the preceding steps or click the chapter title to start again.",
        tourMissing: "Could not load the tour. Retry or watch the recordings.",
        tourNext: "Next",
        tourNextChapter: "Next chapter",
        tourChapterDone: "Chapter complete.",
        tourAllDone: "All chapters are complete. Exit the tour to keep using the editor.",
        mobileHint:
            "Use a desktop window wider than 900 pixels for the tour. Watch recordings or load the simulation to explore.",
        loadEditor: "Load simulation",
        tourError: "The simulation is unavailable. Retry or choose another chapter.",
        retry: "Retry",
        skipped: "Skipped",
        tourPartial: "Some steps were skipped.",
        mobileLink: "See the recordings on the home page",
        noScript: "Enable JavaScript to use the guided tour."
    }
};

module.exports = { content, guides, links, extensionId, chipVendors, agentClients, clientNames, mcpTools };
