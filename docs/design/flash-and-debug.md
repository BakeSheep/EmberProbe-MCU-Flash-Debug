# 烧录与调试启动设计

## 结构化部署与启动

以下普通 ELF 流程仍适用于未选择部署配置的工程。部署配置走独立事务，不使用普通下载的降速重烧。用户入口见[烧录与调试指南](../guide/flash-debug.md#bootloader-与外部-flash)。

`deploymentImages` 负责有界读取及 ELF32 ARM PT_LOAD、分配节、HEX/BIN 解析；ELF 存储字节包含 PT_LOAD 头映射，运行身份只覆盖实际分配且有文件内容的节。`deploymentPlan` 校验分区、映射、VMA/LMA、镜像原始字节来源，生成计划及摘要。部署与运行 ELF 合计限制 64 MiB，最多 4096 个存储范围；配置文件各限 1 MiB，路径必须在所选工作区内。

`deploymentService` 管理选择、Bridge 授权和调试快照；Provider 只持有服务和处理生命周期。侧栏、FlashService、AgentFlashService 与 MCP 共用同一计划，`deployment.plan` / `deployment_plan` 只检查本地文件，不开启探针。离线可行不代表目标 bank 已确认。补充 cfg 在已解析的 interface/target 后加载；它们属于可信本地代码，顶层内容快照化，依赖的 source 文件继续按可信脚本语义加载，并非沙箱或递归依赖封装。

一次性授权绑定完整摘要、镜像哈希、范围、运行 ELF、分区、scope、cfg 哈希及物理连接身份。24 小时授权仅忽略镜像摘要，保留路径、范围、分区、scope、启动策略、cfg 和连接；相同布局的重新构建可复用授权，应用授权不能扩大为完整部署。UI 完整部署先展示具体镜像，再核对摘要防止审阅后变化。

`deploymentTransaction` 冻结镜像、运行 ELF 与 cfg，合并为单个 HEX。目标 `reset init` 后重新设置 work-area-backup，探测当前 target 的所有 Flash bank，检查每个存储范围只属于一个 bank；解析真实扇区几何，确保每个被擦扇区完整落在所属声明分区内。全部检查成功才按去重扇区集合擦除，再一次 `flash write_image`（不带 erase），避免后续镜像擦掉前一个镜像的同扇区数据。逐范围 `verify_image` 期间禁用 work area，避免校验器自身覆盖 RAM。

失败不降速重烧、不回滚，也不宣称未修改目标。报告最后阶段、是否开始擦除、每个镜像完整校验与否和已知目标状态；校验到一半或进程超时的镜像标为 unknown。失败尝试 halt；不能确认退出时沿用既有进程所有权保护。成功烧录才 reset run；独立 verify 成功恢复先前运行状态，失败保留暂停。普通 ELF 烧录也新增实际 bank 范围预检，禁止静默跳过 RAM PT_LOAD；work area 与镜像地址重叠时改为禁用 work area 的主机校验，不排除重叠字节。

`debugStartup` 在适配器内执行策略，独立于普通 `debugImages` 的 reset/download/reset。bootloader/reset 策略完成存储事务后，在向量表 Reset_Handler 设置临时硬件断点，复位运行并有界等待指定断点；其他停止和超时均不视为成功。显式 ram 策略只允许 RAM LMA，检查 M3/M4/M7 CPUID 和 GDB 的 MSP/CONTROL/xPSR 描述，复位初始化后禁用 work area，写入初值、逐字节校验，再设置 VTOR 与寄存器，写后不复位。`.data` 的 VMA 初始化和 `.bss` 清零交给应用 reset handler。

重启复用冻结产物；bootloader 模式重新交接而不重复擦写，RAM 模式重新装载。reset/拷贝前禁用原先启用的软件断点，完成运行身份验证后才重新启用；保留原禁用状态，临时硬件断点始终清理。失败保持软件断点禁用，避免在未知内容中恢复旧指令。

运行身份按 VMA 逐字节比较不可写分配节，排除 `.data`、`.bss`。结果绑定会话、执行 epoch、ELF 哈希和校验时间，每块最多 4096 字节，总校验预算 120 秒。继续执行、重启、原始写内存或任意控制台输入立即使证据失效；旧 epoch 或校验代次的读取不能发布 match。历史烧录哈希单独报告 recordStatus，不能变成目标已验证。部署模式的记住变量写权限要求当前 match。

部署的运行比较在每次读取前关闭 GDB 的 `trust-readonly-sections` 并执行 `maintenance flush dcache`。因此，即使用户 hook 修改了 GDB 选项，比较也不会以本地 `.text` 或旧目标缓存作为目标字节。真实 ARM GDB 回归先建立缓存，再从 RSP 目标侧改变代码并开启只读段信任，验证依然必须检出不一致。

普通测试用 FakeClock 和本地二进制夹具；真实 OpenOCD Jim Tcl 测试替换全部硬件命令并使用 noinit；ARM GDB 测试只连接内存 RSP；Extension Host 测试检查 Bridge、配置和快照生命周期。它们不建立 H750、特定 QSPI loader 或实板启动兼容性；实板证据另记。

用户行为见[烧录与下载](../guide/flash-debug.md#烧录与下载)。

## 烧录命令

侧边栏下载与 Agent `flash.execute` 共用 `skills/_emberprobe/openocd-flash.js` 生成的 OpenOCD 命令。整体仍由 OpenOCD 自带的 `program <elf> verify reset exit` 执行，target 复位事件、work-area 备份、最终校验与复位运行保持不变，在其 `flash write_image erase` 前后控制烧录时钟。

每次下载都正常执行擦除、写入、校验和复位运行，即使镜像与目标 Flash 完全一致也会重新烧录。烧录前不再通过 CRC 比较跳过擦写，Agent 结果为 `programming.unchanged: false`。

新增 GD32、APM32、CH32 和 AT32 目标写入前检查整份镜像。侧栏与 Agent 从授权或下载快照读取 ELF 的文件段和加载地址。托管 GDB 在首个下载命令之前检查全部镜像，并从已检查的快照下载。ELF 使用文件内容的加载地址，HEX 和 BIN 同时考虑配置中的偏移或基址。检查只采用当前 OpenOCD 目标探测到的 Flash Bank。区间落入空洞、超出 Flash 边界或 Bank 无法探测时停止该批下载，首个擦除或写入尚未开始。

## 烧录时钟

target 脚本的速度偏保守（例如 STM32F1 为 1 MHz，STM32H7 在 reset-init 后为 4 MHz）。`reset init` 完成目标时钟配置后，EmberProbe 为写入提高 SWD 时钟：

| 探针                        | 请求      | 实际                               |
| --------------------------- | --------- | ---------------------------------- |
| ST-Link（`hla`、`st-link`） | 24000 kHz | V2/V2-1 钳制为 4 MHz，V3 为 24 MHz |
| J-Link | 15000 kHz | 驱动按型号上限降低 |
| CMSIS-DAP（HID） | 4000 kHz | 保守上限，避免纯 HID 探针流水线包失配 |
| CMSIS-DAP（其他） | 10000 kHz | 固件取其最快可用分频 |
| TCP 后端（无线 / 网络 DAP、ST-Link TCP） | — | 不自动提速，保持脚本时钟并放宽下载超时 |
| 其他 | — | 脚本时钟 |

非零的 `emberprobe.adapterSpeedKhz` 替代表中数值并在高 RTT 链路上覆盖默认跳过保护。仅在 Cortex-M 且使用 SWD（`swd`、`hla_swd`、`dapdirect_swd`）时提速；自动提速前若连续 3 次基线单字 CPUID 读取的中位耗时 ≥ 3000 µs（如 USB Dongle 型无线调试器）则跳过提速，切频后须连续 3 次 CPUID 读回与原时钟一致才保留新时钟；校验失败后恢复原时钟，执行 `arp_examine`，并确认时钟读回和基线 CPUID。无论是在提速试探阶段还是后续降速重试阶段，恢复或校验失败时均输出 `EP_FLASH_STAGE=speed_fallback` 与错误行后中止下载，使诊断基于恢复阶段输出而不被提速阶段暂态报错遮蔽。提速后写入或 OpenOCD 最终 `verify_image` 失败时，恢复原时钟并 `arp_examine`、重新 `reset init` 并重写、重新校验一次；若降速重烧仍失败，诊断优先基于 `EP_FLASH_STAGE=speed_fallback`（含该阶段行）起的日志片段，避免提速阶段暂态报错掩盖真实原因。高速写入成功时仍只校验一次。JTAG、RISC-V 等目标保持脚本时钟。TCP 后端的独立烧录超时放宽至 240 s，托管 GDB 的下载与校验命令每条最多等待 120 s。启动看门狗在原有 60 s 基础上为每个下载文件预留 120 s。默认镜像启用提速时，为下载、校验和一次降速重试各预留 120 s。

此前 APM32F407 + J-Link V9（钳制为 12 MHz；F4 脚本在 reset-init 后已是 8 MHz）的测量中，完整擦写耗时基本不变。脚本时钟较低的目标（STM32F1 1 MHz、STM32H7 4 MHz）提速收益更大。擦除时间由 Flash 本身决定，不受探针时钟影响。连线较长或无屏蔽时可能每次都触发降速重烧，此时请设置较低的 `adapterSpeedKhz`。

## 调试启动下载

Agent Bridge 的 `debug.start` 由 MCP 和命令行技能共用。默认请求时限为 795 s，包含 360 s 驱动准备、默认镜像在 TCP 上提速下载时最长 420 s 的启动窗口，以及 15 s 的调试状态确认。调用方可以显式指定请求时限。

托管 `launch` 经 GDB 下载。第一次 `monitor reset halt` 后，默认可执行文件总是通过 `-target-download` 下载，随后再次复位再启动；固件相同也会重新下载。当 ELF 的 `PT_LOAD` 加载段内存在未被 `SHF_ALLOC` 非 `SHT_NOBITS` 节覆盖的非零数据（例如 Keil / Arm Compiler 6 scatter-loading 放在 `ER_IROM1` 尾部的压缩初始化数据）时，`DebugImages` 会按原 ELF 的全部 `PT_LOAD` 段（含单段与多段）生成临时加载用 ELF，在保持原 ELF 符号表不变的前提下通过 `-file-exec-file` 切换执行文件完成 `-target-download` 与 `compare-sections` 校验，随后切回原 ELF 并清理临时目录；`loadFiles` 中的此类 ELF 同样走段完整加载，Flash 边界检查同步覆盖完整 `PT_LOAD` 范围。满足上文的提速条件（Cortex-M 且使用 SWD、CPUID 读回一致）时，通过 OpenOCD（`monitor`）提高 SWD 时钟，输出 `EP_FLASH_STAGE=program_boost` 并在 `compare-sections` 校验后或回退时输出 `EP_FLASH_STAGE=program` 恢复脚本时钟。在 `program_boost` 试探提速阶段，调试托管会话对 `CMSIS-DAP command/transfer count mismatch` 与 `target communication error` 暂不立即中止 OpenOCD，以便 `DebugImages` 降速重试；而硬 USB/HID 传输失败（如 `hid_write`、`ReadFile`、`LIBUSB_ERROR_*`）仍立即判定探针通信失败。若 `-target-download`、`compare-sections` 或 `restoreDownloadClock` 遇到远端断开（如 `Remote connection closed`、`target disconnected`、`"monitor" command not supported by this target.` 等），`DebugImages` 立即中止下载流程并上抛错误，不再尝试执行 `restoreDownloadClock` 或回退 `monitor reset halt`。尝试提速后，只有 OpenOCD 明确确认维持或恢复了基线时钟，GDB 才按基线时钟继续下载。提速后的时钟恢复也须等待 OpenOCD 确认，收到确认后才能降速重试或完成启动。显式 `loadFiles` 按顺序下载；`loadFiles: []` 仍按明确配置跳过下载，attach 从不写入。

默认镜像下载以 GDB 当前的执行文件为准。执行 `preLaunchCommands` 后通过 GDB/MI 查询执行文件，生成快照和检查 Flash 边界时使用该文件，下载后恢复 GDB 的原选择。钩子选用其他文件时，固件记录按自定义镜像处理。

GDB 也会加载位于所有 `PT_LOAD` 之外的独立节，例如存放校准数据的 `.calibration`。这类节按 `sh_addr` 加上镜像偏移参与 Flash 边界检查。普通镜像由 GDB 按节下载。生成 scatter-loading 临时 ELF 时，下载计划会把独立的 `SHT_PROGBITS` 数据一并写入，供 GDB 下载和校验。如果独立节与其他载荷的文件范围或地址范围冲突，或合成时无法保留特殊节的语义，下载会在写入前报错。

识别镜像格式时，在同一文件句柄上读取文件头，并核对读取前后的大小和修改时间。文件头读取不完整或默认镜像与 GDB 打开时的记录不符，均在发送下载命令前报错。小端 ARM ELF32 通常生成快照，再从快照解析加载段、检查地址范围并复制段数据。无需 Flash 边界检查时，超过 64 MiB 的普通镜像可在有界加载段检查后直接交由 GDB 下载。段映射歧义会阻止下载。镜像快照、加载段有效载荷累计大小与合成文件总大小各自限制为 64 MiB。普通下载中不适用此段规划的格式仍交由 GDB 处理。

烧录和 GDB 下载通过 OpenOCD `capture` 收集切频命令的驱动日志。若驱动报告 `Unable to set adapter speed`，即使命令返回成功也视为切频失败。校验恢复时钟时同时检查命令结果、频率读回与基线 CPUID。

调试启动收敛前（`DebugLaunch.lifecycle.pending`）若托管 OpenOCD 断开，启动失败通知保留完整结构化诊断 `error`（同时剥离仅用于采样的 `live.probeDisconnected`）；`NoticeService` 生成弹窗摘要时优先展示 `diagnostic.likelyCause`。

## GDB 预热

Windows 上 GDB 冷启动可能需要数秒。隔离的 VS Code 扩展宿主连接内存 ARM 模拟目标时，首次 MI 响应用时 5.45 秒，第二次 46 毫秒；先完成版本预热后，下一次 MI 启动为 48 毫秒。这是宿主侧测量，不代表实板验收。EmberProbe 在激活、选择 ELF、授予工作区信任及修改工具链设置后立即调度隐藏的 `<gdb> --version` 预热，仅在已信任且已选择 ELF 的工作区执行。同一可执行文件的成功预热复用十分钟。查找顺序与正式启动一致：设置、记住的目录、进程 PATH、刷新的 Windows 系统／用户 PATH、ST 安装；不弹出提示，也不运行登录 shell。托管调试将预热与 OpenOCD／SVD 解析并行，然后在停止采样、取得探针前等候预热完成。打开工程后立刻调试仍可能等待首次冷启动；提前预热才会将这部分耗时移出调试启动。预热失败后继续正常启动 GDB；30 秒预算到期即结束等待，即使子进程退出未确认也不会无限等待或重复启动预热进程，原进程仍保留用于清理。

## 启动耗时记录

调试配置阶段优先使用显式 `svdFile`，否则校验现有绑定或自动发现 SVD。发现结果随首次会话的 `svdPath` 传给外部 Peripheral Viewer。发现失败时记录诊断，调试继续启动。同一工作区的并发请求共用一次扫描。自动绑定前会重新核对设备身份与绑定版本，以免覆盖扫描期间的手动选择。SVD 库按文件摘要缓存 XML 校验结果，型号匹配在缓存之后执行。

在 launch 配置中设置 `"performanceTrace": true`，调试控制台会输出 launch 各阶段耗时（`gdbStart`、`gdbSetup`、`symbols`、`connect`、`preHooks`、`reset` 或 `halt`、`download`、`postDownloadReset`、`postHooks`、`threads`）、固件是否已烧录（`programmed`）或未请求下载（`none`）、提速下载时的实际时钟 `downloadClockKhz` 及是否回退（`speedFallback`），以及从 `launch` 开始到入口断点的 `entryStop.sinceLaunchMs`。托管 launch 还会以 `startup` 输出适配器启动前扩展侧的耗时（`tools`：工具链查找，`openocd`：OpenOCD 与 SVD 解析，`prepare`：停止采样，`preflight`：探针预检，`server`：OpenOCD 启动至 GDB 端口就绪）及其总和 `startupMs`，并以 `entryStop.sinceStartMs` 给出从调试命令开始到入口断点的墙钟时间。记录只含耗时，不含路径、表达式或目标数据。

托管调试新增 `startup.warmup`，表示启动时尚需等候的预热时间；`gdbWarmup` 记录预热状态及包含后台工作的完整耗时。因此，已完成且耗时数秒的预热可以对应零毫秒的启动等待。转交适配器前仅保留已知状态名与非负整数耗时，不包含可执行文件路径。

`gdbWarmup.state: "ready"` 仅确认独立的 `--version` 进程成功退出，正式 MI 进程仍会重新创建。后续完整扩展配置下的 F407 实测中，预热就绪后 `gdbStart` 仍用时 5.50 秒。计时从配置处理函数内部开始，不包含此前的 F5／扩展激活排队时间，因此隔离测试不能证明用户从点击到入口断点的完整耗时。

## 内置 OpenOCD 运行时

Windows 与 Linux x64 上默认 `openocdPath` 使用内置运行时，只解压一次到扩展全局存储中以压缩包 SHA-256 命名的目录，因此扩展更新后只有内置压缩包变化时才会重新解压。其 `openocd --version` 校验在每个扩展宿主中只执行一次，可执行文件大小与修改时间不变时直接复用，之后的烧录、调试与实时查看不再额外启动 OpenOCD 进程。

Agent 烧录与校验和侧栏共用扩展宿主的运行时选择。Skill 与 MCP 的烧录预检通过 `config.get` 请求解析后的路径；授权计划和实际执行绑定该路径。显式配置的外部版本仍优先。内置版本从随包 scripts 目录加载配置，并在 OpenOCD 子进程中清除继承的 `OPENOCD_SCRIPTS`。
