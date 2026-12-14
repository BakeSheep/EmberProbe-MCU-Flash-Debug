# 设置与界面

在 VS Code 设置页搜索 `@ext:BakeSheep.emberprobe` 可查看 5 类插件设置。波形背景可在[绘图设置](waveform.md#波形图背景图标)中调整。下表中的设置键省略了 `emberprobe.` 前缀。

MCP 的 `config_get` 读取全部设置，`config_set` 接受表中的设置键。例如 `{"values":{"rtt.timestamps":true,"sampleFrequencyHz":50}}`。带点的键直接写在 `values` 中。硬件后端和 probe-rs 的型号、描述文件及程序路径由用户在 VS Code 设置或侧栏中选择。更改工具路径、GDB 脚本、外部 GDB 或 RTT 日志文件设置时，请在 VS Code 确认显示的值。若 `rtt.channels` 包含 `mode`，保存前也需要确认。这些模式会在下次从 VS Code 启动 RTT 时写入目标 RAM。CubeMX 路径保存到用户设置，其他项保存到工作区。多根工作区的外部 GDB 设置保存到 Bridge 所属文件夹。

| 分组 | 设置 | 用途 |
| --- | --- | --- |
| 工具与路径 | `openocdPath` | OpenOCD 路径。Windows/Linux x64 上留空或填 `openocd` 使用内置版本 |
| | `gdbPath` | ARM GDB 路径 |
| | `armToolchainPath` | 工具链 bin 目录 |
| | `armToolchainPrefix` | 工具链前缀 |
| | `objdumpPath` | ARM objdump 路径 |
| | `cubemxPath` | STM32CubeMX 路径 |
| | `cubemx2Path` | STM32CubeMX2 启动器路径 |
| 连接与调试 | `tclPort` | Tcl-RPC 端口；未设置时随机分配 |
| | `adapterSpeedKhz` | 调试和烧录的链路时钟 |
| | `transport` | 传输协议 |
| | `cmsisDapQuirk` | CMSIS-DAP 兼容模式。停止探针会话后可用 MCP `config_set` 设置为 `auto`、`enable` 或 `disable` |
| | `rtos` | 调试时的 RTOS 感知 |
| | `prettyPrintingMode` | 内置、GDB 或原始字段显示 |
| | `prettyPrinterFiles` | 明确指定的 GDB Python 打印脚本 |
| 采样与波形 | `sampleFrequencyHz` | 波形目标采样频率 |
| | `samplingAdapterSpeedKhz` | 独立采样的链路时钟 |
| | `backend` | 工作区硬件后端，可选 OpenOCD 或 probe-rs |
| | `probeRsChip` | probe-rs 使用的确切 MCU 型号 |
| | `probeRsTargetDescription` | 供采样、烧录和调试使用的目标 YAML 文件。留空使用内置目标 |
| | `probeRsNativePath` | 在用户设置中指定 probe-rs 程序的绝对路径，留空使用随附程序 |
| | `chartHistoryMaxMiB` | 波形历史的内存预算 |
| | `samplingArchiveMaxMiB` | 采样归档的磁盘上限 |
| RTT 日志 | `rtt.channels` | 读取的 up 通道及其模式、格式、编码、down 通道 |
| | `rtt.autoStart` | 调试或采样开始时自动附加 RTT |
| | `rtt.controlBlockAddress` | 控制块地址；未设置时自动定位 |
| | `rtt.searchRange` | 控制块搜索范围 |
| | `rtt.pollingIntervalMs` | 轮询间隔，默认 10 ms；0 使用 100 ms |
| | `rtt.encoding` | 通道的默认文本编码 |
| | `rtt.virtualTerminals` | 解析通道 0 的虚拟终端切换 |
| | `rtt.timestamps` | 每行添加主机接收时间 |
| | `rtt.input.mode` | 按行输入或按键立即发送 |
| | `rtt.input.lineEnding` | 按行输入时的行尾 |
| | `rtt.logFile.enabled` | 保存日志文件 |
| | `rtt.logFile.directory` | 日志目录 |
| | `rtt.logFile.maxBytes` | 单个日志文件的上限 |
| | `rtt.logFile.raw` | 保存原始字节而不是文本 |
| | `rtt.logFile.stripAnsi` | 日志中去除 ANSI 序列 |
| 实验功能 | `experimental.externalGdb.enabled` | 启用外部 GDB 附加 |
| | `experimental.externalGdb.target` | 外部服务器地址和端口 |
| | `experimental.externalGdb.connectionMode` | 外部 GDB 连接模式 |

探针不在设置中选择，而是在侧栏“已连接调试器”一行点选，见[探针连接](getting-started.md#探针连接)。

使用 probe-rs 时，可在侧栏 **MCU 配置 → 自动检测配置** 从 `.ioc` 或 `.ioc2` 填写 MCU 型号。
工作区有多个 CubeMX 工程时，优先使用已选工程。无法确定唯一型号时，点击配置提示卡上的 **选择型号**。

## Near-DAP 连接配置（星闪无线 / USB 有线 / Wi-Fi）

使用支持星闪配对和 Wi-Fi 推流的 Near-DAP 统一固件。修改硬件后端或连接方式前，先结束正在运行的采样或调试会话。星闪无线与 USB 有线串口连接目前支持 Windows 和 Linux；macOS 可使用 Wi-Fi 无线连接。

在侧栏 **MCU 配置 → 硬件后端** 中选择 **Near-DAP**，然后展开 **已连接调试器** 点击 Near-DAP 卡片上的 **配置** 按钮（也可点击配置提示卡的 **配置** 按钮，或从命令面板运行 **EmberProbe: 配置 Near-DAP 连接（星闪 / USB 有线 / Wi-Fi）**），按需要选择连接方式：

- **星闪无线连接**：主机端板卡插电脑 USB，目标端板卡接芯片 SWD，两块板卡通过星闪无线通信。
- **USB 有线直连**：单块板卡同时连接电脑 USB 和目标芯片 SWD，不经过无线转发，无需配对。
- **Wi-Fi 无线连接**：目标端板卡连入 2.4 GHz 局域网 Wi-Fi 后，电脑通过局域网直连，无需插主机端 USB。首次使用时可选择 **通过 USB 为板卡配网**；板卡已连入 Wi-Fi 且已知 IP 时，可直接选择已保存地址、搜索局域网板卡或手动输入 IP。

**扫描板卡。** 侧栏后台不会主动打开串口或发送局域网广播；点击 Near-DAP 卡片上的 **扫描** 按钮、点击“已连接调试器”刷新图标（↻）或打开连接配置向导时，才会主动探测已连接的 USB 与局域网 Wi-Fi 板卡并更新状态。

**星闪配对。** 多组板卡同时使用时，在连接配置中选择 **星闪目标板配对与绑定**（或从命令面板运行 **EmberProbe: Near-DAP 星闪目标板配对**），扫描附近目标板并锁定绑定。两块板都接入电脑 USB 时，可以启用双向绑定。选择永久保存后，绑定在断电后保留。

**Wi-Fi 配网与关闭。** 首次配网需将目标端板卡临时接到电脑 USB，按步骤选择电脑局域网 IP、输入 2.4 GHz Wi-Fi 名称与密码，并可选择仅本次生效（凭据仅保存在板卡内存，断电清除）或保存到板卡（断电重启后自动重连，直至关闭 Wi-Fi 模式）。配网成功后插件自动将工作区后端切换为 Near-DAP 并启用 Wi-Fi 连接，目标板独立供电时即可拔掉 USB 线。需要退出 Wi-Fi 模式时，将目标板接回 USB，在配置菜单中选择 **关闭板卡 Wi-Fi 模式**（或运行 **EmberProbe: Near-DAP 关闭板卡 Wi-Fi 模式**）。

星闪无线、USB 有线和 Wi-Fi 模式均支持免 USB/IP 直连：包括独立高速实时采样（板端硬件定时推流最多 48 项，超出部分自动由主机轮询）、提速烧录（默认自动尝试 8 MHz 快速 SWD，失败时自动降回原时钟重烧），以及通过本机 CMSIS-DAP TCP 桥（Wi-Fi 模式直连板端 TCP）直接进行 GDB 调试和 RTT 日志。数据断点与多核调试暂不由 Near-DAP 提供，需要时请切换到 OpenOCD 或 probe-rs。

| 设置 | 用途 |
| --- | --- |
| `backend` | 设为 `near-dap` 启用 Near-DAP 工作区硬件后端 |
| `nearDap.mode` | 连接方式：`sle` 为星闪无线，`wired` 为 USB 有线直连，`wifi` 为 Wi-Fi 无线 |
| `nearDap.port` | 星闪无线或 USB 有线模式使用的串口。填 `auto` 自动识别唯一串口，多块板卡时选择具体串口 |
| `nearDap.wifiHost` | Wi-Fi 模式下目标板的局域网地址，可省略默认端口 `4441` |
| `nearDap.peer` | 星闪无线模式的目标板 MAC。留空沿用板端绑定，填 `ANY` 解除本次连接的限制 |
| `nearDap.peerSave` | 将 `nearDap.peer` 指定的绑定永久写入板卡 |
| `nearDap.unlimitedFrequencyHz` | 不限速采样时板端硬件定时器的目标采样率（Hz） |
| `nearDap.baudrate` | 星闪无线与 USB 有线模式下的高速串口波特率 |
| `nearDap.sleInterval` | 星闪无线模式的连接间隔（单位 0.125 ms） |
| `nearDap.memoryAp` | 目标 Cortex-M 芯片的 MEM-AP 索引 |

通过 MCP 更改连接与目标相关设置时，需在 VS Code 中逐次确认。

## 已移除的设置

| 旧设置 | 现在的做法 |
| --- | --- |
| `probeSerial` | 在侧栏“已连接调试器”中选择设备。旧设置不再锁定或覆盖侧栏选择 |
| `sampleIntervalMs` | 用 `sampleFrequencyHz` 设置频率 |
| `maxSamples` | 波形历史保留最近 30 分钟，并受内存和磁盘预算约束 |
| `enablePrettyPrinting` | 用 `prettyPrintingMode: "raw"` 查看原始字段 |
| `prettyPrinterPath` | 用 `prettyPrintingMode: "gdb"` 加 `prettyPrinterFiles` 加载脚本 |
| `memory.regionKinds` | 内存区域按链接器名称自动分类，无法识别的区域归为其他类型并提示 |
| `mcp.toolsets` | MCP 固定提供全部工具，不再筛选 |

旧配置不会被自动改写，留在设置文件里不起作用，可以手动删除。

## 页面滚轮缩放

单独放大或缩小 EmberProbe 的侧栏和波形窗口，不影响 VS Code 其他部分。

1. 在 VS Code 设置中开启 **Editor: Mouse Wheel Zoom**（`editor.mouseWheelZoom`）。
2. 把鼠标移到侧栏或波形窗口上，按住 Ctrl 滚动滚轮：向上放大，向下缩小。macOS 也支持 Command＋滚轮。

- 缩放范围是 50%～200%，只影响鼠标所在的页面。
- 侧栏和每个波形窗口分别保存比例，重新打开时继续使用。
- 关闭设置后保留当前比例，但不再响应缩放手势。
- 普通滚轮的作用不变，仍用于滚动页面、调整写入滑块和缩放波形坐标轴。
- VS Code 的 Ctrl＋+/- 快捷键仍然缩放整个窗口。
