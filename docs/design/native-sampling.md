# probe-rs 原生采样

`emberprobe.backend` 选择工作区硬件后端，默认 OpenOCD。probe-rs 提供独立变量采样、带地址与原值复核的变量写入、SVD 外设访问和 RTT。
尚未支持的操作由宿主返回能力限制，侧栏同时展示原因及切换入口。探针占用期间保留已选后端，
设置变更在会话释放后应用。旧 `samplingBackend` 设置仅用于提示用户重新选择。
原生会话持有现有 ProbeCoordinator 租约，不在它占用探针时启动第二个硬件连接。

Rust 子进程使用锁定版本的 probe-rs 库，在进程内按图表和侧栏各自的节拍采样。独立采样、独立 RTT 和空闲时的芯片信息读取通过目标的 ARM 内存访问端口（MEM-AP）访问目标。只有托管调试和烧录建立 probe-rs Session。这样独立连接和断开时可以保留固件运行状态与硬件断点。
控制消息使用有界的私有 stdio 帧，样本用二进制帧批量传输，避免每轮 JavaScript/Rust 请求往返和 Base64。
Worker 保留现有代次、流控、历史和归档行为。旧 DAP 后端不恢复。
启动失败会关闭共享采样意图，`sampling.status.lastStartError` 保留最近启动失败的结构化原因，
下一次启动清除；helper 未确认退出仍保留租约并报告 exit-unconfirmed。独立采样在未显式配置
`samplingAdapterSpeedKhz` 且使用 SWD 时支持自适应采样时钟：helper 在 `PassivePort` 连接后以基线
1000 kHz 测 CPUID 延迟与基线值，高 RTT 链路保持基线，否则按探针类型阶梯升频并逐档校验 CPUID
与 RAM 读速，遇到不支持、校验不符、变慢或平台期即回退到最快稳定档位，并将实际 `speedKhz` 与
`adaptiveSpeed` 结果回报宿主供 Live Watch 展示与复用。原生统计中的
`linkSpeedKhz` 与 `adapterSpeedKhz` 使用 helper 确认的链路时钟，避免把配置默认值 0 当成吞吐测试的实际速度。

目标、探针和 ELF 必须来自明确配置及原生预检。Rust 自行从 ELF 提取允许的可写 RAM 范围，
拒绝外设、越界、过大的帧或读取计划。普通 attach 不复位、不主动暂停或恢复目标。采样会话只能读取 Flash，烧录使用[独立事务](flash-and-debug.md#probe-rs-烧录与校验)。
连接或读取失败不自动重试，进程退出未确认时保留租约；停止、计划替换和执行代次变化废弃旧样本。

静态数据由原生循环采样，独立采样可读取经目标映射校验的 ELF RAM 与只读 Flash 常量。运行时指针和已有 DWARF 布局支持的 STL 容器复用 `RuntimeObjectReader`（并缓存运行时散列读取计划），
单次读取和定时采样都保留遍历预算，并在使用结果前重新读取对象描述符。预取计划失效时，可在同一周期的剩余字节和读取次数预算内重试。运行时读取仅可访问经过
宿主运行时范围及 helper 校验的 RAM（含经目标物理 RAM 绑定的链接器 `_end.._estack` 堆/栈区间）和已逐字节比对的 Flash。运行时轮询的目标周期最短为 50 ms，跟随会话代次与背压，
同一时间最多有一轮。静态图表可以同时使用原生不限速采样。

原生会话的变量写入复用宿主的 ELF/DWARF 写入计划与确认。Worker 串行化写事务，helper 在同一请求中复核 GDB 执行代次、描述符、运行时可写 RAM 范围（ELF 可写节及经物理 RAM 绑定的 `_end.._estack` 堆/栈区间）、运行状态和原值，然后按自然对齐的 8/16/32 位宽度写入并读回。显式堆边界 `_heap_start.._heap_end` 优先于 `_end.._estack`，不完整或冲突的堆边界不能扩展范围。即使 helper 已将栈顶推断区间绑定到物理 RAM，宿主仍按[动态写入规则](dynamic-variable-writes.md)限制节外写入。宿主按 helper 声明的可写范围检查动态写入，并通过运行时读取取得原值。描述符复核可以检测迁移，固件对象的生命周期仍由固件管理。通信失败时保留已经确认的写入和未知结果。SVD 和 RTT 通过同一连接工作。
独立采样和托管调试的变量读写都要求计划使用的 ELF SHA-256 与会话验证的摘要一致。重建或改选 ELF 时暂停旧计划及样本交付，待匹配的 ELF 就绪后恢复读取计划。

宿主发布按功能区分的可用、受阻、后端不支持三态。设置变更推进配置代次，作废一次性硬件确认和旧队列上的请求。调试在工具准备完成及申请探针前复核代次。Live Watch 在等待 ELF 或 RTT 后、申请探针和启动后端前复核代次。芯片读取发布结果前重新核对 MCU 配置和原生会话身份。正在运行的会话保留原连接，探针空闲后应用新后端。选择 probe-rs 时不检测也不展示 OpenOCD 环境状态，选择 OpenOCD 时不检测 probe-rs 环境。

MCU 配置卡将硬件后端放在首位，保留共用 ELF/探针，并按所选后端只显示对应目标项（OpenOCD 目标或 probe-rs 型号）。型号查询使用经过
相同包完整性校验的 helper `--list-chips`，枚举编译进 helper 的 registry 及用户指定的 YAML。查询筛选
单核 Cortex-M，以协议版本、4 MiB 输出、30000 型号和 10 秒超时限制目录。
probe-rs 的自动检测优先读取已选 CubeMX 工程，从 `.ioc` 的料号字段或 `.ioc2` 硬件配置的 `mcuUID`
提取型号，再按目录名称及封装别名匹配。单个目录项匹配时才写入工作区的 `probeRsChip`。
查无结果或结果有歧义时，手动检测在配置提示卡提供型号选择入口。后台检测仅填补空白型号。
`SamplingConfiguration` 负责 QuickPick 与工作区设置写入，复核探针会话空闲、工程选择和设置代次。
侧栏通过各功能区的标准提示卡展示后端限制，共用的配置问题集中显示在 MCU 配置区。芯片信息在 probe-rs 下不展示读取时状态及调试会话控制提示；RTOS 视图在 probe-rs 下仅显示后端不支持提示，不展示暂停提示也不在调试过程中发送任何快照请求。数据断点的可用状态体现在变量右键菜单中。

## 随附目标和烧录算法

`scripts/prepare-probe-rs.js` 从校验过的 probe-rs 0.32.0 源包生成构建目录。`scripts/probe-rs-targets.js`
将 STM32C5、APM32、补齐的 GD32/CH32 目录以及上游目标修正（GD32F403 > 512 KiB 双 Bank 2 KiB/4 KiB 扇区、STM32U3 重叠 Bank 2 地址、STM32U5Fx 2M Bank 2 映射、AT32F437ZDT7 448 KiB 算法、STM32WLE 64 KiB `stm32wlxx_cm4` 算法）编译进同一个 registry。`src/hardware/native-flash-targets.json`
登记具备芯片身份/UID 校验的型号、料号别名、容量和算法；扩展、Agent 和 helper 使用同一份数据。除这些已登记型号外，probe-rs 内置目录中的其余单核 Cortex-M 型号以及通过 `probeRsTargetDescription` 提供的自定义目标 YAML，只要目标定义包含非重叠 NVM 区域且可用 Flash 算法完整覆盖所写 NVM 区域即可直接烧录（附着与执行前通过 CPUID 校验目标），算法未完整覆盖 NVM 区域或未定义 Flash 算法的目标会在预检阶段拒绝烧录。

| 系列 | 资料和实现 |
| --- | --- |
| STM32C5 | [STMicroelectronics STM32C5 DFP 2.1.0](https://github.com/STMicroelectronics/stm32c5xx-dfp/tree/a5f65bc64535cfa723e9d25f58d7ce23d0937aed) 的设备与 Flash 算法，由 probe-rs `target-gen` 0.32.0 转换。C53x/C54x、C55x/C56x 与 C59x/C5Ax 分别绑定对应的算法。`STM32C593RET6` 为 512 KiB，`STM32C593RGT6` 为 1 MiB。随包 `STM32C5-LICENSE.md` 和各平台的依赖声明保留 ST 许可证。 |
| GD32 | 料号来自 GigaDevice 各系列数据手册。根据 [GD32F10x 用户手册](https://www.gd32mcu.com/data/documents/userManual/GD32F10x_User_Manual_Rev3.0.pdf) 与 [GD32F30x 用户手册](https://www.gd32mcu.com/data/documents/userManual/GD32F30x_User_Manual_Rev3.0.pdf#page=43) 修正 XD 算法及同构 `GD32F403`（> 512 KiB）的扇区描述。原算法已按 `0x08080000` 选控制器，Bank 0 和 Bank 1 分别以 2 KiB 和 4 KiB 擦除。F10x XD 校验 GigaDevice CoreSight 标识、只读容量和 `0x430` 设备 ID，设备 ID 以 [GD32F103VK 的寄存器读数](https://mecrisp-stellaris-folkdoc.sourceforge.io/bluepill-diagnostics-v1.6.html#table-device-info) 为依据。GD32F3x0 目录合并重复的同核描述，并补入数据手册明确的 GD32F310CB 与 GD32F350KB。 |
| 上游目录修正 | `scripts/probe-rs-targets.js` 在打包内置目录前同步修正上游 probe-rs 0.32.0 的已知目标缺陷：将 `STM32U3` 全系列重叠的 `BANK_2` 起点（`0x08010000`）修正为紧接 `BANK_1`（`0x08040000` / `0x08080000`）；将 2 MiB `STM32U5F7VI` / `STM32U5F9VI` / `STM32U5F9ZI` 的 `BANK_2` 修正为 `0x08100000..0x08200000` 以匹配 `stm32u5fx_2m_0800`；将 448 KiB `AT32F437ZDT7` 的算法从 `at32f435_256` 改为 `at32f435_448`；为 64 KiB `STM32WLE4C8/J8` / `STM32WLE5C8/J8` 绑定适配其 20 KiB SRAM 的 `stm32wlxx_cm4`。通用烧录预检按 `FlashLoader` 规则校验每个被写入的 `NvmRegion` 均有完整算法覆盖、无重叠区域且无多算法冲突。 |
| CH32F103 | 按 [CH32F103 数据手册](https://www.wch.cn/downloads/CH32F103DS0_PDF.html) 补入 `CH32F103C8U6`，与 C8T6 共用 64 KiB 主 Flash、20 KiB SRAM 和 `ch32-v1-usr`。检查 `FLASH_CTLR.FLOCK` 和保留位以区分相同 `DBGMCU_IDCODE` 的 APM32F103。寄存器定义见 [CH32F103 快速应用手册](https://www.lcdwiki.com/res/CH3202/CH32F103DS1.PDF#page=23)。 |
| APM32 | 目标内存来自 Geehy E030 1.0.5、E1xx 1.0.5、F0xx 1.1.4、F1xx 1.2.2、F4xx 1.0.12、F00x 1.0.7、F035 1.0.4 和 F445/F446 1.0.0 DFP，以及[厂商数据手册和用户手册](https://global.geehy.com/design/document)。F465 使用厂商 V1.1 用户手册和 V1.3 数据手册交叉核对。`native/probe-rs/apm32-flash.c` 按手册实现页式半字编程和扇区式字节编程。启用的算法核对只读容量和保护状态，只擦写主 Flash。共享 STM32 器件编号的 APM32 目标还要求 ROM 表报告 Geehy，只有 Arm 内核标识的版本会被拒绝烧录。 |

APM32E030 的 16/32 KiB 档、APM32F030 的 16 KiB 档、F003/F035、M3514、F070/F071 和 F445/F446
可作采样与附加目标。各档仍需补充可区分芯片的身份或完整 Flash 控制器资料，再启用烧录。
新增烧录能力经过源码和离线验证，具体板卡、探针和系统仍需分别验收。
STM32F407VG 和共用器件编号的 APM32F4 在烧录前各自核对 CoreSight 厂商标识。

`NativeSamplingService` 从原生探针目录复核 USB 身份，系统枚举用于补充系统设备信息。打开前 helper 再枚举并要求 VID/PID/序列号唯一匹配。
probe-rs 0.32.0 的本地补丁优先使用系统缓存的 USB 接口字符串。Windows 上对候选 CMSIS-DAP 接口回退到设备读取，保留 WinUSB Bulk 单接口探针的支持。接口字符串查询每次最多 200 ms，每轮最多 16 次和 2 秒。枚举超限时保留已识别探针，并标记结果不完整。实际打开时仅查询匹配所选身份的设备，无法确认唯一性则拒绝连接。
STM32C5、STM32H5 与 STM32WBA 的 Cortex-M33 AP1 使用不可缓存的 AHB 访问。probe-rs 通过调试序列在创建内存接口时配置 `CSW.Cacheable`（`AmbaAhb3` / `AmbaAhb5Hprot`）并在关闭缓存时清除 `AmbaAhb5` 的 `CombinedHPROT346`；被动读取、重连和托管会话都应用该设置，托管会话通过委托包装保留目标原有的厂商调试序列（如 `Stm32Armv8`）。实测 STM32C5 带缓存属性的 AP1 事务会在读取工厂 Flash 区的容量与 UID 时返回 FAULT；STM32H5 与 STM32WBA 具有同构的 AP1 不可缓存工厂/OTP 区域。STM32C5 容量按 [RM0522 第 50.2 节](https://www.st.com/resource/en/reference_manual/rm0522-stm32c5-series-armbased-32bit-mcus-stmicroelectronics.pdf#page=2559) 读取低 16 位，烧录前仍核对实测容量、设备 ID 和 UID。
采样启动前检查配置和 ELF 指纹，预检无需解析 OpenOCD 路径、接口、目标脚本或 Tcl 端口。
随附 helper 的 SHA-256 通过异步流计算，同时验证同一路径的调用共享一次校验，下一次独立调用重新核对文件。
自定义程序只能通过 VS Code 用户设置指定绝对路径。Agent 不能指定可执行程序或 YAML。
SEGGER VID `1366` 的 J-Link 序列号按非零 u32 十进制身份比较，兼容 USB 描述符的前导零，
例如 `20781318` 与 `000020781318`；VID/PID 仍须相同，多个匹配仍拒绝，其他探针序列号保持逐字节精确匹配。
原生采样环路直接访问探针。调试中的采样借用已有调试会话。芯片信息优先复用现有原生连接，空闲时在独占租约中读取 CPUID 和已知型号的设备 ID 与 Flash 容量。

helper 限定单核 ARM ELF32 小端目标。可读 RAM 是 ELF 已分配、可写 section 与目标 RAM 映射的交集；
不支持无 section ELF、RAM-only 固件或找不到可验证 Flash 段的目标。初始化核对 ELF SHA-256，
只读比较落入目标 NVM 映射的非空 PT_LOAD 物理地址段，总计不超过 16 MiB。跨连续 Flash Bank 的段按 Bank 切分，保留原文件偏移。段与 NVM 部分重叠且含空洞、或读回与 ELF 不一致时，初始化失败。
文件上限为 ELF 64 MiB、YAML 4 MiB、section 16384、program header 1024。

所有帧都有 4 字节小端长度，正文最多 1 MiB。类型 1 为带请求 id 的 JSON 控制帧，
类型 2 为 generation、recipe、点数、每点字节数和样本数组。每点含 f64 毫秒时间戳、f32 读取耗时和原始字节。
时间戳来自一次墙钟与单调时钟锚定后的读取中点，批量传输不改写采样时刻。每批最多 64 点或约 8 ms。
stdin 命令队列 32、stdout 队列 16、JS 在途请求 64，满时暂停生产，不无限积累内存。
初始化超时按操作区分：带烧录的 `debug.launch` 为 120 秒，纯 attach / `debug.start` / `sampling.start` 为 30 秒，普通控制为 5 秒，超时后关闭连接且不重试；停止确认涵盖 helper 实际退出。托管调试运行态若收到 `samplingError` 仅锁定当前采样轮询（`_pollFailureLocked`）降级而不断开 GDB 与 RTT，独立采样则按断线处理。已校验的 `emberprobe-probe-rs` 同时复用于后端无关的 `defmt` RTT 解码子进程，并声明 `rttBatch` 能力以单次 IPC 批量读取多通道。

采样计划预编译 4 组读取配方槽（`[empty, graph, sidebar, combined]`，样本帧携带配方索引 1–3）。静态范围仅在同一允许 RAM section 内合并，
最多扩读 4 字节间隙，每轮最多 4096 字节 / 64 范围（上层仍保留 32 项预算）。对齐范围使用
`read_32`，其次 `read_16`，其余 `read_8`；不扩大到范围以外。无限速环路不经过 JS 定时器或每点 RPC，
有限速按固定截止时间推进。
probe-rs 在每个计划代次内累计错过的图表周期，只有侧栏时统计侧栏周期，最多每 250 ms 上报一次 `missedDeadlines`。不限速图表、主动暂停或宿主挂起的时间不计入。Worker 的 ACK、host hold、归档背压和代次继续生效。

开发与发行构建见 [发布指南](../development/releasing.md)。只读实板测量脚本为
`scripts/measure-probe-rs.js PLAN HELPER SPEED_KHZ OUTPUT`，需 `EMBERPROBE_HIL_CONFIRM=YES`，
专用 JSON 计划指定同一 ELF 指纹、USB 身份、RAM sections、tick 地址和读取布局；每组先预热一秒，
再以 Rust 时间戳统计送达宿主的点数、Hz、队列 gap 与固件 tick。该脚本不属于破坏性 `test:hil`。
测量覆盖 Rust → 二进制 IPC → Worker → 宿主，不包含图表绘制、CSV 或归档磁盘吞吐；原始结果留在
`test-results/`，实板环境和限制追加到本地 `docs/records/`。
