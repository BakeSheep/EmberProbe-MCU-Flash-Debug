# EmberProbe

EmberProbe 是一款 Agent 友好的 Cortex-M 与 RISC-V 调试插件，在 VS Code（及 CLion）中集成固件烧录、断点调试、实时变量观测与波形频谱、RTT 终端和 Agent 辅助开发。

> [安装到 VS Code](https://bakesheep.github.io/EmberProbe-MCU-Flash-Debug/install/) | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=BakeSheep.emberprobe) | [Open VSX](https://open-vsx.org/extension/BakeSheep/emberprobe) | [官网](https://bakesheep.github.io/EmberProbe-MCU-Flash-Debug/) | [English documentation](README_EN.md) | [使用教程](#使用教程)

![实时采样：侧栏读写、PID 波形与实时 FFT 频谱](docs/images/live-watch-waveform.png)

## 功能特性

- **自动识别与多后端**：自动匹配固件、芯片与探针，支持 OpenOCD、probe-rs。
- **一键烧录与多镜像**：支持一键烧录、片内 Bootloader 防误擦与片外 Flash 多镜像部署。
- **内置断点调试**：原生支持复位/不复位调试、GDB 控制台、硬件数据断点与 FreeRTOS 任务视图。
- **实时变量读写**：程序运行时展开查看 C/C++ 变量与常见 STL 容器，支持实时改值并自动回读校验。
- **高速波形与 FFT 频谱**：支持多窗口高频/不限速采样、CSV 导出，以及分屏实时 FFT 频谱分析与光标测量。
- **RTT 终端与 `defmt`**：内置多通道 RTT 终端，支持交互输入、搜索、源码跳转、日志保存与 Rust `defmt` 解码。
- **外设与内存分析**：通过官方或本地 SVD 实时读写外设寄存器，并直观展示 Flash 与 RAM 占用。
- **Agent 辅助开发**：内置 MCP 服务器，一键对接 18+ AI 编程助手，支持确认式烧录调参与 CubeMX 代码生成。

## 环境要求

- Visual Studio Code 1.85 或更高版本
- 另提供 CLion 2026.3+ 配套插件，见 [CLion 插件说明](clion/README.md)
- ARM GDB 工具链（可选，将自动探测）

当前扩展版本为 `0.9.7-beta.1`。

## 使用教程

| 章节 | 内容 |
| --- | --- |
| [一、配置与连接](#一配置与连接) | 一键配置、硬件后端、Debug 构建预设、手动配置、J-Link 配置、ARM 工具链 |
| [二、功能使用](#二功能使用) | 烧录、复位/不复位调试、芯片信息、实时读写、波形图与 FFT、RTT 终端、外设寄存器、RTOS 任务、内存占用 |
| [三、高级功能](#三高级功能) | RTOS 栈使用配置、调用栈任务感知、launch.json、探针与采样设置、C++ 显示、MCP |
| [四、实验性功能](#四实验性功能) | Bootloader 与多镜像部署、外部 GDB Server、多核共享调试组 |
| [常见问题](#常见问题) | 变量读不到、探针被占用、J-Link 打不开、CMSIS-DAP 通信失败等 |

### 一、配置与连接

#### 1. 一键配置

1. **准备后端环境**：Windows x64、Linux x64 与 macOS ARM64 均内置 probe-rs；Windows x64 与 Linux x64 同时内置 OpenOCD，无需单独安装；macOS 使用系统安装的 OpenOCD。使用自定义 OpenOCD 时，可点击 **选择路径** 指定并点击 **重新检测**。
2. **自动检测配置**：展开“MCU 配置”，按需选择 **硬件后端**（默认 OpenOCD），点击 **自动检测配置**，确认以下结果：
   - **ELF 固件**：工作区内最新的 `*.elf`；
   - **MCU 目标**：根据工程中的芯片型号匹配目标配置；
   - **调试器**：识别 ST-Link、CMSIS-DAP/DAPLink、J-Link 等探针；连接了多台或多种探针时，在“已连接调试器”列表中点选。
3. 检测结果有误时，在“手动配置”中调整。

![一键配置：自动检测、刷新内核与 J-Link WinUSB 切换](docs/images/tutorial/01-config.gif)

> **请使用 Debug 预设构建固件**，保留变量、类型与源码调试信息。Release 或去掉调试信息的 ELF 可能导致变量无法展开、局部变量显示 `optimized out`、RTOS 任务缺失等问题。

#### 2. 手动配置（一键配置无误可跳过）

在“MCU 配置 → 手动配置”中选择：

| 配置项 | 说明 |
| --- | --- |
| 硬件后端 | 选择 OpenOCD（默认）、probe-rs 或 Near-DAP |
| ELF 固件 | 要烧录或观测的 `*.elf` |
| 调试器 | 与探针对应的配置，如 `stlink.cfg`、`cmsis-dap.cfg`、`jlink.cfg` |
| MCU 目标 / 芯片型号 | OpenOCD 下选目标配置；probe-rs 下直接搜索具体芯片型号 |
| 已连接调试器 | 列出所有已连接的探针并标出下一次操作使用的设备，点选即固定 |

“其他配置”中的可选项：

| 配置项 | 说明 |
| --- | --- |
| SVD 文件 | 外设寄存器视图需要，可选择本地文件或 **下载官方 SVD**；下载前按提示确认来源许可 |
| .ioc / .ioc2 路径 | 选择 CubeMX 或 CubeMX2 工程。缺少所需固件包时，按侧栏提示补齐 |

配置按工作区保存。更多目标与探针说明见 [OpenOCD 目标配置](docs/guide/getting-started.md#openocd-与目标配置)和[探针连接与选择](docs/guide/getting-started.md#探针连接)。

#### 3. J-Link 配置

Windows 上，OpenOCD 与 probe-rs 使用 J-Link 需要 **WinUSB** 驱动。

1. 选择 `jlink.cfg`，或使用自动检测。
2. 出现驱动不匹配诊断时，在“已连接调试器”中该 J-Link 卡片的驱动下拉框选择 **WinUSB**，按提示完成 Windows 管理员授权。
3. 需要使用 J-Flash、Ozone 等工具时，在同一下拉框选择 **SEGGER** 恢复驱动。

先关闭占用探针的其他软件。不同 J-Link 硬件与固件的兼容性可能不同，详细要求见 [J-Link 兼容性说明](docs/guide/getting-started.md#j-link)。

#### 4. ARM 工具链

烧录、独立实时采样与 RTT 只需所选硬件后端（如内置 OpenOCD 或 probe-rs）；**断点调试**还需要 ARM GDB 工具链，可使用 [Arm GNU Toolchain](https://developer.arm.com/downloads/-/arm-gnu-toolchain-downloads)。

插件依次查找 `emberprobe.armToolchainPath` / `emberprobe.gdbPath` 等设置、之前选定的目录、PATH，以及 ST bundles、STM32CubeCLT 与 STM32CubeIDE 自带的工具链；均未找到时，再提示选择工具链根目录或 `bin` 目录。见 [调试工具链查找](docs/guide/getting-started.md#调试工具链)。

### 二、功能使用

#### 1. 烧录

点击 **烧录**，写入当前 ELF、校验并复位运行。

也可右键工程文件夹选择 **EmberProbe: 下载程序**，或从命令面板执行同名命令。

展开烧录按钮下方的 **其他**，可开启 **烧录前编译**（在下载前自动保存并编译 CMake 工程）；需要片内 Bootloader 保护或片外 Flash 多镜像部署时，可在同区域启用实验性的 **Bootloader / 多镜像**（见第四章）。

![烧录：一键写入校验与终端摘要](docs/images/tutorial/02-flash.gif)

#### 2. 复位调试 / 不复位调试

| 按钮 | 行为 |
| --- | --- |
| **复位调试** | 下载当前固件，复位并运行到 `main` 停下 |
| **不复位调试** | 附加并暂停目标，**不复位、不下载固件**，保留当前现场 |

> 使用“不复位调试”时，选中的 ELF 必须与芯片中正在运行的固件一致。

进入调试后，使用 VS Code 原生界面：

- 继续/暂停、单步、重启与停止；
- 断点、条件断点、调用栈与监视表达式；调试控制台可直接输入 GDB 命令，见 [GDB 控制台](docs/guide/flash-debug.md#gdb-控制台)；
- 展开结构体、数组、枚举，以及 `std::vector`、`std::string` 等常见 STL 容器；
- 侧边栏实时读写、外设与 RTOS 面板跟随当前调试会话，暂停时查看快照。

![调试：断点、复位调试、单步与不复位调试](docs/images/tutorial/03-debug.gif)

#### 3. 芯片信息

展开“芯片信息”，点击 **读取 / 重新读取**：

| 内容 | 说明 |
| --- | --- |
| 芯片身份 | 内核、型号、容量、UID 与原厂校验等信息 |
| 连接信息 | 探针、协议、调试时钟与目标电压 |
| 运行状态 | 查看运行/暂停状态，可继续、暂停或复位运行 |
| 详细信息 | 展开查看芯片修订、设备标识、停止原因与暂停时的寄存器等 |

读取时需独占探针，请先停止冲突的采样、烧录或调试；复位后重新读取以刷新状态。

![芯片信息：读取与详细信息](docs/images/tutorial/04-chip-info.gif)

#### 4. 实时读写

在目标运行时查看 RAM 中的全局/静态变量，支持结构体、数组、枚举、C++ 引用、C++ 类与常见 STL 容器的展开。

![实时读写：搜索变量、采样观测与实时写入](docs/images/tutorial/05-live-read-write.gif)

**写入列表**：

在查看列表中右键可写变量，选择 **加入写入列表**。连接支持写入后，可通过输入框、步进按钮或滑块调整数值，写入后自动回读校验。

**ELF 全部变量**：

- 搜索变量名或成员名，按嵌套树逐层展开结构体、数组与容器，点击 `+` 加入查看列表、`✎` 加入写入列表；
- **仅用户**隐藏常见驱动、RTOS 与库变量，悬停可查看来源；
- 重新编译后点击 **↻** 刷新；

数据指针可按需展开，收起后停止读取。局部变量请在暂停调试时通过变量视图查看。详见[从查看列表写入](docs/guide/variables.md#从查看列表写入)。

**请使用与板上固件匹配的 ELF**，重新编译后确认已更新目标固件。Agent 会根据 EmberProbe 最近一次烧录记录提示差异，其他工具烧录不会更新该记录。

#### 5. 波形图

点击实时读写中的 **图表**，或执行 **EmberProbe: 实时变量查看**，打开波形窗口并添加变量。

![波形图：实时采样、分屏 FFT 频谱、冻结回看与 CSV 导出](docs/images/tutorial/06-waveform.gif)

**波形控件**

| 控件 | 作用 |
| --- | --- |
| 数值栏 | 查看当前值，可折叠或切换为悬浮卡片 |
| 采样频率 | 自由输入采样率或在下拉滑条中选择常用档位与 **不限速** |
| FFT | 打开或关闭分屏实时频谱分析，支持切换幅值单位与线性/对数频率刻度，见 [频谱分析（FFT）](docs/guide/waveform.md#频谱分析fft) |
| 冻结图表 / 恢复实时 | 冻结查看历史，后台继续采样 |
| 归一化 | 将不同量级的曲线缩放到相近高度 |
| 清空历史 | 清空当前窗口历史并释放归档空间 |
| 导出 CSV | 导出所选变量与时间范围的原始采样点 |
| 纵轴适配 | 单次或自动适配纵轴 |
| 绘图设置（齿轮） | 高频绘图优化、指针采样范围、采样时钟与自定义背景图，见 [绘图设置](docs/guide/waveform.md#绘图设置) |

**图表操作**

- 滚轮缩放（坐标轴区域只缩放对应轴），左键拖动平移两轴，中键仅平移时间轴，`Ctrl+Z` / `Cmd+Z` 撤销视图；
- 点击曲线冻结并查看读数，拖动底部时间轴调整显示范围；
- 右键数值栏变量修改类型、进制、临时增益、颜色与线型。

**不限速**仅在独立采样时生效，高频会更快消耗内存与磁盘归档，见 [不限速采样](docs/guide/variables.md#实时采样与历史)。归档在扩展退出后自动删除，需要保留的数据请先导出。

#### 6. RTT 终端

固件集成 SEGGER RTT 后，在侧栏 **RTT 日志** 卡片点击启动，底部面板自动打开 **RTT 终端**：

- 支持多通道切换、按行发送或交互式输入；
- 支持 `Ctrl+F` 搜索、`Ctrl+点击` 跳转源码、保存日志及 Rust `defmt` 解码。详见 [RTT 日志](docs/guide/flash-debug.md#rtt-日志)。

![RTT 终端：实时日志、保存日志与命令交互](docs/images/tutorial/09-rtt.gif)

#### 7. 外设寄存器

先在“其他配置”中选择或下载 **SVD 文件**，采样已连接或调试会话支持时即可展开 **外设寄存器** 查看与修改数值（支持 HEX / DEC / BIN 切换，写入后自动回读）。访问条件与限制见 [外设寄存器](docs/guide/peripherals.md#什么时候可用)。

![外设寄存器：展开位域、实时刷新与格式切换](docs/images/tutorial/07-peripherals.gif)

#### 8. RTOS 任务

在 FreeRTOS 调度器启动后**暂停芯片**，展开 **RTOS 任务** 查看任务状态、优先级、栈使用峰值及详情（停在 `main` 时调度器尚未启动，继续运行后再暂停）。当前支持 OpenOCD 下的小端单核 Cortex-M FreeRTOS，栈使用配置见第三章。

![RTOS 任务：刷新任务列表与查看栈使用详情](docs/images/tutorial/08-rtos-stack.gif)

#### 9. 内存占用

展开 **其他 → 内存占用**，查看 Flash、RAM 及自定义区域的链接占用、节明细与最大符号（数据来自 `.map` 或链接脚本，不代表运行时栈/堆峰值）。

### 三、高级功能

#### 1. 配置 RTOS 栈使用查看

“栈使用”反映任务栈的**历史峰值**（非当前 SP），需在 `FreeRTOSConfig.h` 中开启栈顶记录与栈填充：

```c
#define configRECORD_STACK_HIGH_ADDRESS        1
#define configCHECK_FOR_STACK_OVERFLOW         2
```

缺少栈范围时显示不可用；更多选项见 [RTOS 感知调试](docs/guide/flash-debug.md#rtos-调试)。

#### 2. 调用栈中的 RTOS 任务

将 `emberprobe.rtos` 设为 `FreeRTOS`（区分大小写，也支持 OpenOCD 的其他 RTOS）并重启调试，调用栈即可按任务分组。详见 [RTOS 感知调试](docs/guide/flash-debug.md#rtos-调试)。

#### 3. 使用 launch.json 自定义调试

在 `.vscode/launch.json` 中添加 `emberprobe` 配置即可按 F5 启动，硬件后端、探针与目标沿用侧栏配置：

```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "name": "EmberProbe: Launch",
      "type": "emberprobe",
      "request": "launch",
      "executable": "${workspaceFolder}/build/Debug/app.elf",
      "runToEntryPoint": "main",
      "rtos": "FreeRTOS"
    }
  ]
}
```

`request` 改为 `"attach"` 等同于不复位调试；`rtos` 写 `""` 可关闭当前会话的任务感知。另支持 `loadFiles`、`symbolFiles`、`postDownloadReset`、GDB 钩子等字段，编辑时可借助自动补全查看。

#### 4. 探针高级设置

在 VS Code 设置中搜索 `emberprobe`（完整设置见 [设置与界面](docs/guide/settings.md)）：

| 设置 | 说明 |
| --- | --- |
| `emberprobe.transport` | 传输协议：`auto`（默认）、`swd` 或 `jtag` |
| `emberprobe.adapterSpeedKhz` | 调试与烧录时钟，`0` 使用默认值；不稳定时可降低 |
| `emberprobe.samplingAdapterSpeedKhz` | 独立采样时钟，与上一项均为 `0` 时自动选频 |
| `emberprobe.cmsisDapQuirk` | 纯 HID CMSIS-DAP 出现命令失配时设为 `enable` |
| `emberprobe.dapPowerDownOnExit` | OpenOCD 退出时下电 DAP，便于低功耗目标睡眠 |
| `emberprobe.openocdFlashPreset` | 双 Bank / 外部 Flash（QSPI、OSPI）烧录预设 |
| `emberprobe.openocdPath` | 自定义 OpenOCD 可执行文件路径 |

#### 5. 采样频率与历史容量

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `emberprobe.sampleFrequencyHz` | 30 | 波形默认频率（侧栏固定 20 Hz） |
| `emberprobe.chartHistoryMaxMiB` | 512 | 内存历史预算，更早数据自动从磁盘读取 |
| `emberprobe.samplingArchiveMaxMiB` | 4096 | 临时磁盘归档上限，退出后自动删除 |

详细规则见 [实时变量采样说明](docs/guide/variables.md#实时采样与历史)。

#### 6. C++ 变量显示

默认隐藏编译器与标准库内部成员，单变量可切换“显示原始成员”，见 [指针与 C++ 成员](docs/guide/variables.md#指针与-c-成员)。暂停调试时可通过 `emberprobe.prettyPrintingMode` 在 `builtin`、`gdb` 与 `raw` 间切换。

#### 7. MCP 与 CubeMX 代码生成

- **一键接入**：在受信任工作区展开 **Agent 配置**，开启 **工作区 Agent 访问**，在 **MCP 服务器** 为 18+ 主流客户端一键安装或复制配置，见 [MCP 说明](docs/guide/agent.md#mcp-服务器)。
- **安全确认**：烧录、写入、RTT 输入与 CubeMX 生成默认先展示计划待确认，常用操作可记住 24 小时，也可按需开启工作区级 **完全允许 Agent 操作**，见 [Agent 权限](docs/guide/agent.md#agent-权限)。
- **CubeMX 生成**：支持 `.ioc` 与 `.ioc2` 工程，生成前展示变更计划，确认后写回，见 [CubeMX 代码生成说明](docs/guide/agent.md#cubemx-代码生成)。

### 四、实验性功能

以下功能默认关闭或标注为实验性，尚未完成全部实板验收。

#### 1. Bootloader 与多镜像部署

在烧录按钮下方 **其他 → Bootloader / 多镜像** 开启，支持片内 Bootloader 防误擦保护与片外 Flash（`.stldr`）多镜像部署，按向导生成配置后可在卡片底部切换 **部署复位 / RAM 直载 / 仅附着**。详见 [Bootloader 与多镜像部署](docs/guide/flash-debug.md#bootloader-与多镜像部署片内--片外-flash)。

#### 2. 外部 GDB Server

开启 `emberprobe.experimental.externalGdb.enabled` 并配置地址，通过 `launch.json` 附加到已运行的外部 GDB Server（不支持下载、复位及运行期采样，结束后请关闭开关释放探针保护）。详见 [外部 GDB Server](docs/guide/flash-debug.md#外部-gdb-server)。

#### 3. 多核共享调试组

在 `launch.json` 中通过 `serverGroup`、`numberOfProcessors`、`targetProcessor` 让多核会话共用一个 OpenOCD（先启动首核，初始化完成后再 attach 其他核）。详见 [多核共享 OpenOCD](docs/guide/flash-debug.md#多核调试)。

### 常见问题

| 现象 | 处理 |
| --- | --- |
| 变量无法展开或 `optimized out` | 用 Debug 预设重建，确认选中 Debug 目录下的 ELF，再点变量列表 **↻** |
| 提示探针被占用 / 无法同时进行 | 先停止冲突的采样或调试，或关闭 Ozone、CubeIDE 等占用探针的软件 |
| J-Link `Failed to open device` | 参照 [J-Link 配置](docs/guide/getting-started.md#j-link) 切换 WinUSB 驱动，并确认无其他软件占用 |
| CMSIS-DAP 通信失败 / `command mismatch` | 将 `emberprobe.cmsisDapQuirk` 设为 `enable` 并降低 `emberprobe.adapterSpeedKhz` 后重连 |
| 读取芯片信息超时 / 目标电压异常 | 检查 SWD 接线、供电与 VTref，或在设置中降低 `emberprobe.adapterSpeedKhz` |
| 外设寄存器无数值 | 确认已绑定 SVD，并核对[当前连接是否支持外设访问](docs/guide/peripherals.md#什么时候可用) |
| RTOS 任务为空 | 停在 `main` 时调度器未启动，继续运行后再暂停；确认使用 Debug 构建 |
| 调试启动超时 | 检查 GDB 能否在终端启动，或在设置中指定 `emberprobe.gdbPath` |

## 更多文档

- [更新记录](CHANGELOG.md)
- [CLion 插件说明](clion/README.md)
- 使用指南：[开始使用](docs/guide/getting-started.md)、[烧录与调试](docs/guide/flash-debug.md)、[变量与采样](docs/guide/variables.md)、[波形](docs/guide/waveform.md)、[外设寄存器](docs/guide/peripherals.md)、[Agent](docs/guide/agent.md)、[设置与界面](docs/guide/settings.md)

## 许可证与归属

扩展代码采用 MIT 许可证。运行时依赖及随附的 OpenOCD、probe-rs、XR-DAP 等第三方组件许可证与源码信息见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
