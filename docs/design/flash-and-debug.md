# 烧录与调试启动设计

用户行为见[烧录与下载](../guide/flash-debug.md#烧录与下载)。

## 烧录命令

侧边栏下载与 Agent `flash.execute` 共用 `src/hardware/openocdFlash.js` 生成的 OpenOCD 命令。整体由 OpenOCD 自带的 `program <elf> verify reset exit` 执行，在 `flash write_image erase` 前后控制烧录时钟。

每次下载都正常执行擦除、写入、校验和复位运行，即使镜像与目标 Flash 完全一致也会重新烧录。烧录前不再通过 CRC 比较跳过擦写，Agent 结果为 `programming.unchanged: false`。

内置 OpenOCD 的 HPM、LPC1850/4350/4370 和 FM4 原始目标缺少默认 Bank 或器件参数。侧栏下载和 MCP 编程遇到这些目标时提示[对应的烧录配置](openocd-build.md#板级烧录入口)，不自动替换工作区选择。独立校验仍按目标的可读映射执行。

[板级烧录入口](openocd-build.md#板级烧录入口)和已有的 GD32、APM32、CH32 和 AT32 专用目标写入前检查整份镜像。侧栏与 Agent 从授权或下载快照读取 ELF 的文件段和加载地址。托管 GDB 在首个下载命令之前检查全部镜像，并从已检查的快照下载。ELF 使用文件内容的加载地址，HEX 和 BIN 同时考虑配置中的偏移或基址。检查只采用当前 OpenOCD 目标探测到的 Flash Bank。区间落入空洞、超出 Flash 边界或 Bank 无法探测时停止该批下载，首个擦除或写入尚未开始。

## probe-rs 烧录与校验

原生 launch 在复位并暂停目标时即记录恢复责任。即使 GDB 尚未连接，停止会话也会尝试恢复目标。普通 attach 保留连接前已暂停的状态。helper 退出后，宿主释放租约；若恢复失败或缺少目标清理回执，停止操作报告错误，提示目标状态未知。无法确认进程退出时继续保留租约。

多镜像操作的失败回执保留失败阶段、各镜像已校验或结果未知的状态、已校验字节数及复位结果，供宿主诊断。

侧栏下载、右键下载及 Agent 烧录和校验通过 `NativeFlashService` 使用独立事务。使用[内置型号及算法表](native-sampling.md#随附目标和烧录算法)，要求显式选择带可验证序列号的 USB 探针并使用 SWD。单核调试 launch 复用原生事务，并在烧录后继续使用原探针会话。不支持的目标、指定自定义 YAML 或 helper 版本过旧时，以烧录提示卡反馈。`loadFiles: []` 跳过烧录能力检查。未显式设置 `adapterSpeedKhz` 时，probe-rs 烧录与调试 launch 按探针类型默认请求更高 SWD 时钟（ST-Link / J-Link 8000 kHz，CMSIS-DAP 4000 kHz；超出探针支持上限时由 helper 阶梯降频），并复用随附 helper 校验时的摘要避免重复哈希。侧栏下载时复用 `"EmberProbe"` 伪终端实时输出连接信息、分阶段百分比进度与最终写入/校验耗时统计。

helper 检查私有 ELF 快照的 SHA-256，读取所有非空 PT_LOAD 的物理加载地址。包含加载数据的分配节需要有完整的 PT_LOAD 文件偏移和虚拟地址映射，否则在打开探针前拒绝镜像。每个加载段必须完整落入内部 Flash Bank，区间不得重叠。锁定版本的内置算法必须覆盖整个 Bank，且擦除边界不能越过 Bank。完成镜像检查后才打开探针，复核设备 ID、出厂 Flash 容量及 UID。H750 依据 [RM0433](https://www.st.com/resource/en/reference_manual/dm00314099.pdf)，F407 依据 [RM0090](https://www.st.com/resource/en/reference_manual/dm00031020.pdf)。

Agent 生成计划时只检查镜像、helper、算法和已选 USB 探针的系统枚举信息。一次性确认绑定后端、探针、MCU 型号、请求时钟、helper 和算法摘要及 ELF 指纹。确认后取得探针租约，重建同一计划，再连接目标并读取设备身份和实际时钟。连接会清除硬件断点，并可能改变 MCU 的调试设置。记住的授权还绑定首次成功烧录时的 MCU UID 和实际时钟，后续执行在擦写前复核两者，变化后重新确认。烧录和校验从已经检查的 Session 消费一次计划，执行前再次核对 MCU UID。校验逐字节比对 Flash，保持核的运行状态。烧录擦除镜像涉及的扇区，保留扇区中镜像范围外的字节，读回通过后复位并记录固件指纹。侧栏下载终端关闭时取消 helper，确认进程退出后才归还探针租约。若取消时已开始擦写，清除固件指纹并报告结果未知。

写入开始后，如果通信中断或读回失败，清除旧固件记录并报告失败阶段。结果按输入镜像索引保留已完整读回的条目，其余受影响项为未知。全部读回后复位失败时，单独报告复位失败和已确认的镜像。进程退出确认前保留探针租约，失败不会自动重写或切换后端。

调试 launch 接受默认 ELF 或显式 `loadFiles`，最多 32 个 ELF、Intel HEX、BIN 文件，总输入上限 64 MiB。非空区间必须落入内部 Bank。复制每段数据前检查重叠和累计加载字节数，累计上限为内部 Bank 容量。ELF 和 HEX 应用有符号偏移，BIN 需要基址。连接目标前对比新镜像与主 ELF 的重叠区段，擦写前对比板上未被覆盖的主 ELF 区段。烧录后读回整批镜像并复位到暂停，再读回比对主 ELF 的全部 Flash 区段，包括擦除扇区内由烧录器保留的数据。校验通过后才向宿主交付 GDB 端点。启动请求一旦可能擦写，缺少有效回执时清除旧固件记录并报告结果未知。helper 明确报告的擦写前失败保留旧记录。F5 的 `preLaunchTask` 结束后才进入上述过程，GDB 执行的 `preLaunchCommands` 不能用于原生烧录预处理。

## 烧录时钟

target 脚本的速度偏保守（例如 STM32F1 为 1 MHz，STM32H7 在 reset-init 后为 4 MHz）。`reset init` 完成目标时钟配置后，EmberProbe 为写入提高 SWD 时钟：

| 探针 | 请求 | 实际 |
| --- | --- | --- |
| ST-Link（`hla`、`st-link`） | 24000 kHz | V2/V2-1 钳制为 4 MHz，V3 为 24 MHz |
| J-Link | 15000 kHz | 驱动按型号上限降低 |
| CMSIS-DAP（HID） | 4000 kHz | 保守上限，避免纯 HID 探针流水线包失配 |
| CMSIS-DAP（其他） | 10000 kHz | 固件取其最快可用分频 |
| TCP 后端（无线 / 网络 DAP、ST-Link TCP） | — | 不自动提速，保持脚本时钟并放宽下载超时 |
| 其他 | — | 脚本时钟 |

非零的 `emberprobe.adapterSpeedKhz` 替代表中数值并在高 RTT 链路上覆盖默认跳过保护。仅在 Cortex-M 且使用 SWD（`swd`、`hla_swd`、`dapdirect_swd`）时提速；自动提速前若连续 3 次基线单字 CPUID 读取的中位耗时 ≥ 3000 µs（如 USB Dongle 型无线调试器）则跳过提速，切频后须连续 3 次 CPUID 读回与原时钟一致才保留新时钟；校验失败后恢复原时钟，执行 `arp_examine`，并确认时钟读回和基线 CPUID。无论是在提速试探阶段还是后续降速重试阶段，恢复或校验失败时均输出 `EP_FLASH_STAGE=speed_fallback` 与错误行后中止下载，使诊断基于恢复阶段输出而不被提速阶段暂态报错遮蔽。提速后写入或 OpenOCD 最终 `verify_image` 失败时，恢复原时钟并 `arp_examine`、重新 `reset init` 并重写、重新校验一次；若降速重烧仍失败，诊断优先基于 `EP_FLASH_STAGE=speed_fallback`（含该阶段行）起的日志片段，避免提速阶段暂态报错掩盖真实原因。高速写入成功时仍只校验一次。JTAG、RISC-V 等目标保持脚本时钟。TCP 后端的独立烧录超时放宽至 240 s，托管 GDB 的下载与校验命令每条最多等待 120 s。启动看门狗在原有 60 s 基础上为每个下载文件预留 120 s。默认镜像启用提速时，为下载、校验和一次降速重试各预留 120 s。

此前 APM32F407 + J-Link V9（钳制为 12 MHz；F4 脚本在 reset-init 后已是 8 MHz）的测量中，完整擦写耗时基本不变。脚本时钟较低的目标（STM32F1 1 MHz、STM32H7 4 MHz）提速收益更大。擦除时间由 Flash 本身决定，不受探针时钟影响。连线较长或无屏蔽时可能每次都触发降速重烧，此时请设置较低的 `adapterSpeedKhz`。

## 调试启动下载

Agent Bridge 的 `debug.start`（MCP 入口 `debug_control`）默认请求时限为 795 s，包含 360 s 驱动准备、默认镜像在 TCP 上提速下载时最长 420 s 的启动窗口，以及 15 s 的调试状态确认。调用方可以显式指定请求时限。

托管 `launch` 经 GDB 下载。第一次 `monitor reset halt` 后，默认可执行文件总是通过 `-target-download` 下载，随后再次复位再启动；固件相同也会重新下载。当 ELF 的 `PT_LOAD` 加载段内存在未被 `SHF_ALLOC` 非 `SHT_NOBITS` 节覆盖的非零数据（例如 Keil / Arm Compiler 6 scatter-loading 放在 `ER_IROM1` 尾部的压缩初始化数据）时，`DebugImages` 会按原 ELF 的全部 `PT_LOAD` 段（含单段与多段）生成临时加载用 ELF，在保持原 ELF 符号表不变的前提下通过 `-file-exec-file` 切换执行文件完成 `-target-download` 与 `compare-sections` 校验，随后切回原 ELF 并清理临时目录；`loadFiles` 中的此类 ELF 同样走段完整加载，Flash 边界检查同步覆盖完整 `PT_LOAD` 范围。满足上文的提速条件（Cortex-M 且使用 SWD、CPUID 读回一致）时，通过 OpenOCD（`monitor`）提高 SWD 时钟，输出 `EP_FLASH_STAGE=program_boost` 并在 `compare-sections` 校验后或回退时输出 `EP_FLASH_STAGE=program` 恢复脚本时钟。在 `program_boost` 试探提速阶段，调试托管会话对 `CMSIS-DAP command/transfer count mismatch` 与 `target communication error` 暂不立即中止 OpenOCD，以便 `DebugImages` 降速重试；而硬 USB/HID 传输失败（如 `hid_write`、`ReadFile`、`LIBUSB_ERROR_*`）仍立即判定探针通信失败。若 `-target-download`、`compare-sections` 或 `restoreDownloadClock` 遇到远端断开（如 `Remote connection closed`、`target disconnected`、`"monitor" command not supported by this target.` 等），`DebugImages` 立即中止下载流程并上抛错误，不再尝试执行 `restoreDownloadClock` 或回退 `monitor reset halt`。尝试提速后，只有 OpenOCD 明确确认维持或恢复了基线时钟，GDB 才按基线时钟继续下载。提速后的时钟恢复也须等待 OpenOCD 确认，收到确认后才能降速重试或完成启动。显式 `loadFiles` 按顺序下载；`loadFiles: []` 仍按明确配置跳过下载，attach 从不写入。

默认镜像下载以 GDB 当前的执行文件为准。执行 `preLaunchCommands` 后通过 GDB/MI 查询执行文件，生成快照和检查 Flash 边界时使用该文件，下载后恢复 GDB 的原选择。钩子选用其他文件时，固件记录按自定义镜像处理。

GDB 也会加载位于所有 `PT_LOAD` 之外的独立节，例如存放校准数据的 `.calibration`。这类节按 `sh_addr` 加上镜像偏移参与 Flash 边界检查。普通镜像由 GDB 按节下载。生成 scatter-loading 临时 ELF 时，下载计划会把独立的 `SHT_PROGBITS` 数据一并写入，供 GDB 下载和校验。如果独立节与其他载荷的文件范围或地址范围冲突，或合成时无法保留特殊节的语义，下载会在写入前报错。

识别镜像格式时，在同一文件句柄上读取文件头，并核对读取前后的大小和修改时间。文件头读取不完整或默认镜像与 GDB 打开时的记录不符，均在发送下载命令前报错。小端 ARM ELF32 通常生成快照，再从快照解析加载段、检查地址范围并复制段数据。无需 Flash 边界检查时，超过 64 MiB 的普通镜像可在有界加载段检查后直接交由 GDB 下载。段映射歧义会阻止下载。镜像快照、加载段有效载荷累计大小与合成文件总大小各自限制为 64 MiB。普通下载中不适用此段规划的格式仍交由 GDB 处理。

烧录和 GDB 下载通过 OpenOCD `capture` 收集切频命令的驱动日志。若驱动报告 `Unable to set adapter speed`，即使命令返回成功也视为切频失败。校验恢复时钟时同时检查命令结果、频率读回与基线 CPUID。

调试启动收敛前（`DebugLaunch.lifecycle.pending`）若托管 OpenOCD 断开，启动失败通知保留完整结构化诊断 `error`（同时剥离仅用于采样的 `live.probeDisconnected`）；`NoticeService` 生成弹窗摘要时优先展示 `diagnostic.likelyCause`。

## 烧录前构建（CMake / GNU Make）

启用 `emberprobe.flash.buildBeforeFlash` 后，侧栏下载命令（`src/services/flashCommand.js`）在静态预检通过后调用 `src/services/preFlashBuild.js`（`runPreFlashBuild`）自动编译目标（`flash.buildBeforeFlash` 与 `flash.make` 均列入 `AGENT_FORBIDDEN_KEYS`，不可由 Agent 修改）：

- **工作区脏文档保存**：`saveWorkspaceDocuments` 仅保存属于所选 ELF 所属受信任工作区根（多根匹配时取最长路径）的已修改编辑器缓冲，拒绝未命名脏文档（`workspace_sync` 通过 `skipUntitled: true` 复用同一保存函数，而 `runPreFlashBuild` 本身仅限 UI 烧录按钮触发，不暴露给 MCP）。
- **构建入口与回退**：
  - **GNU Make（仅 VS Code）**：当工作区或用户设置配置了 `emberprobe.flash.make`（`cwd`、`target`、`elf`）时，`makePlan` 校验 Makefile 存在性、目标名格式与 `cwd`/`elf` 位于工作区内且 `elf` 与侧栏选中 ELF 规范身份一致，通过 `make` 子进程在伪终端流式输出并编译，编译结束后再以 `inspectElf` 校验产物有效；关闭终端或取消时经 `src/services/processTree.js` 的 `killTree` 终止整棵进程树。
  - **CMake（默认）**：未配置 `emberprobe.flash.make` 时，优先调用 CLion 宿主的 `workspace.buildBeforeFlash` 桥接（CLion 侧见 [CLion 移植设计](../development/clion.md)，仅支持项目内单配置 Ninja 构建）或单根 VS Code 的 CMake Tools `cmake.build`；多根工作区或启用 `fallbackToCli` 时，通过 `findCmakeBuildDir`（向上最多 5 层并匹配 `CANDIDATE_BUILD_DIRS`）在对应根目录内定位 `CMakeCache.txt` 并执行 `cmake --build`。
- **取消与脱敏诊断**：支持 `AbortSignal` 与 `context.onAbort` 取消构建；采集最多 8 KiB 输出尾部（`TAIL_MAX_BYTES = 8192`），经 `sanitizeBuildTail` 剥离 ANSI 控制序列、脱敏凭据（token/password）并遮蔽工作区/用户主目录路径，随结构化字段 `tool`、`stage`、`buildDir`、`exitCode`、`code` 与 `diagnosticTail` 反馈。
- **构建后一致性复核**：构建结束后若用户期间修改了配置或选中镜像，通过 `flash.selectionChanged` 终止本次下载，避免烧录与构建不一致的产物。

## GDB 预热

Windows 上 GDB 冷启动可能需要数秒。隔离的 VS Code 扩展宿主连接内存 ARM 模拟目标时，首次 MI 响应用时 5.45 秒，第二次 46 毫秒；先完成版本预热后，下一次 MI 启动为 48 毫秒。这是宿主侧测量，不代表实板验收。EmberProbe 在激活、选择 ELF、授予工作区信任及修改工具链设置后立即调度隐藏的 `<gdb> --version` 预热，仅在已信任且已选择 ELF 的工作区执行。同一可执行文件的成功预热复用十分钟。查找顺序与正式启动一致：设置、记住的目录、进程 PATH、刷新的 Windows 系统／用户 PATH、ST 安装；不弹出提示，也不运行登录 shell。托管调试将预热与 OpenOCD／SVD 解析并行，然后在停止采样、取得探针前等候预热完成。打开工程后立刻调试仍可能等待首次冷启动；提前预热才会将这部分耗时移出调试启动。预热失败后继续正常启动 GDB；30 秒预算到期即结束等待，即使子进程退出未确认也不会无限等待或重复启动预热进程，原进程仍保留用于清理。

## 启动耗时记录

调试配置阶段优先使用显式 `svdFile`，否则校验现有绑定或自动发现 SVD。发现结果随首次会话的 `svdPath` 传给外部 Peripheral Viewer。发现失败时记录诊断，调试继续启动。同一工作区的并发请求共用一次扫描。自动绑定前会重新核对设备身份与绑定版本，以免覆盖扫描期间的手动选择。SVD 库按文件摘要缓存 XML 校验结果，型号匹配在缓存之后执行。

在 launch 配置中设置 `"performanceTrace": true`，调试控制台会输出 launch 各阶段耗时（`gdbStart`、`gdbSetup`、`symbols`、`connect`、`preHooks`、`reset` 或 `halt`、`download`、`postDownloadReset`、`postHooks`、`threads`）、固件是否已烧录（`programmed`）或未请求下载（`none`）、提速下载时的实际时钟 `downloadClockKhz` 及是否回退（`speedFallback`），以及从 `launch` 开始到入口断点的 `entryStop.sinceLaunchMs`。托管 launch 还会以 `startup` 输出适配器启动前扩展侧的耗时（`tools`：工具链查找，`openocd`：OpenOCD 与 SVD 解析，`prepare`：停止采样，`preflight`：探针预检，`server`：OpenOCD 启动至 GDB 端口就绪）及其总和 `startupMs`，并以 `entryStop.sinceStartMs` 给出从调试命令开始到入口断点的墙钟时间。记录只含耗时，不含路径、表达式或目标数据。

托管调试新增 `startup.warmup`，表示启动时尚需等候的预热时间；`gdbWarmup` 记录预热状态及包含后台工作的完整耗时。因此，已完成且耗时数秒的预热可以对应零毫秒的启动等待。转交适配器前仅保留已知状态名与非负整数耗时，不包含可执行文件路径。

`gdbWarmup.state: "ready"` 仅确认独立的 `--version` 进程成功退出，正式 MI 进程仍会重新创建。后续完整扩展配置下的 F407 实测中，预热就绪后 `gdbStart` 仍用时 5.50 秒。计时从配置处理函数内部开始，不包含此前的 F5／扩展激活排队时间，因此隔离测试不能证明用户从点击到入口断点的完整耗时。

## 内置 OpenOCD 运行时

Windows x64、Linux x64 与 macOS ARM64 上默认 `openocdPath` 使用内置运行时，只解压一次到扩展全局存储中以压缩包 SHA-256 命名的目录，因此扩展更新后只有内置压缩包变化时才会重新解压。其 `openocd --version` 校验在每个扩展宿主中只执行一次，可执行文件大小与修改时间不变时直接复用，之后的烧录、调试与实时查看不再额外启动 OpenOCD 进程。

Agent 烧录与校验和侧栏共用扩展宿主的运行时选择。MCP 在线烧录预检优先经由只读 Bridge 路由 `flash.plan` → `BackendRouter` 解析后端与运行时路径，仅对不支持 `supportsFlashPlan` 的旧宿主回退 `config.get({ resolveOpenOcd: true })`；授权计划和实际执行绑定该路径。显式配置的外部版本仍优先。内置版本从随包 scripts 目录加载配置，并在 OpenOCD 子进程中清除继承的 `OPENOCD_SCRIPTS`。

## Bootloader 与多镜像部署架构

多镜像部署模块位于 `src/deployment/`，由 `src/composition.js` 组合 `DeploymentController`（`src/services/deploymentController.js`），前端视图位于 `src/webview/sidebar/bootloaderView.js`（挂在烧录卡片下方的「其他」区 `#memoryAnalysisSection` 内，外加烧录主按钮下方的激活状态条 `#deploymentBar`）。`DeploymentController.offlineProfiles()` 同时支撑只读 Bridge 路由 `deployment.list`（供 MCP `flash_plan` 发现可用部署方案）。

### 模块职责与通用化设计

- **`src/deployment/schema.js`**：解析 `.vscode/emberprobe.json` 或 `emberprobe.json`（`schemaVersion: 1`），统一校验工作区内相对路径、文件大小上限（配置 128 KiB，镜像累计 64 MiB）、32 位地址/偏移、大小写不敏感 SHA-256 及容错 UID 格式（兼容带 `0x`、空格或连字符的芯片信息复制文本）；`deploymentError` 统一将 `i18nKey` 写入 `error.code` 供结构化诊断使用。
- **`src/deployment/stldr.js`**：按 OpenOCD `stldr.c` ABI 通用解析任意 ARM `.stldr` ELF 加载器（验证 `Init`/`SectorErase`/`Write` 导出符号、可选 `Read`/`MassErase`/`Verify`/`CheckSum`、`StorageInfo` 最多 10 组非等长扇区表、重定位与固定地址模式），并按非等长扇区表精确计算外设擦除范围（`sectorSpanForRange`）。
- **`src/deployment/imageStaging.js`**：统一支持 ELF、Intel HEX 与 BIN，在物理地址空间校验重叠、分区边界和受保护 Bootloader 区间；为片内合并生成临时 ELF，为片外输出合并连续切片与去重擦除扇区组；检测应用镜像与符号 ELF 的修改时间漂移（`buildDrift`）；在 `stage()` 落盘时按 SHA-256 复核无 TOCTOU 篡改。
- **`src/deployment/openocdScript.js`**：
  - **最终镜像预检** 在同一个 OpenOCD 进程先用 `test_image` 解析暂存的片内 ELF 和所有片外 BIN（含转换后的 HEX 数据），核对每段地址、长度和段数，并在首次擦写前检查片外 Bank。解析失败、未知输出或计划不符会中止整次部署。该检查验证布局，内容校验仍依赖源摘要、暂存回读和烧录后的 verify。
  - **运行时通用片内扇区保护**：不依赖芯片白名单，在 `reset init` 后遍历当前目标所有非 `ep.external` 的内部 Bank，调用 `flash probe` 与 `flash info <bank> sectors` 解析真实扇区边界；若镜像越界输出 `EP_FLASH_BOUNDS_ERROR`，若任何待擦写扇区与受保护 Bootloader 区间重叠（或无法解析扇区表）则输出 `EP_BOOTLOADER_GUARD_ERROR` 并立即中止。
  - **通用片外与混合部署**：通过 `flash bank ep.external stldr 0 0 1 1 [target current]` 与 `stldr set_loader` 注册片外 Bank，运行时复核驱动名、基址与容量；支持纯片内、纯片外以及「勾选同时刷写 Bootloader 时的片内 Bootloader + 片外应用」同事务烧录、逐片校验与 `reset run`，并由 `src/openocdRunner.js` 强校验 `EP_DEPLOYMENT_OK`、`** Verified OK **` 与 `EP_FLASH_STAGE=reset_run` 标记。
  - **RAM / work-area 诊断**：单 ELF 下载若加载段与 Cortex-M 默认 OpenOCD `work-area`（`0x20000000`）重叠或为纯 RAM 镜像，自动关闭提速并在校验失败诊断中给出明确建议与停机提示。
- **`src/deployment/trustStore.js`**：仅从 `ConfigurationTarget.Global`（用户设置 `emberprobe.trustedExternalFlash`）读写片外 `.stldr` 信任记录，绑定 `sha256 + base + size`（可选芯片 `uid`）。`src/workspaceSettings.js` 将 `trustedExternalFlash` 列入 `AGENT_FORBIDDEN_KEYS`，工作区设置和 Agent 均不可授予或修改信任。
- **`src/deployment/wizard.js`**：分别搜索工作区镜像与 `.stldr`，上限各为 128 和 32。片外向导还列出 STM32CubeProgrammer 常见安装目录下的加载器，支持本机文件选择。工作区外的加载器经解析和用户确认后，将已校验的字节以独占创建方式导入 `.vscode/emberprobe/loaders/`。重用已有文件时核对完整 SHA-256，配置只保存工作区相对路径和摘要。导入不授予执行信任。
- **离线分区检查** 使用 ELF 物理加载段、HEX 地址或 BIN 指定地址，在导入加载器或保存向导方案前检查重叠和片外范围。对能匹配内置 STM32 容量表的目标，按芯片容量校验片内范围。STM32H750VB 和 STM32F407VG 另有已知擦除扇区边界。仅保护时拒绝共用扇区，有 Bootloader 文件且本次明确同时写入时允许共用扇区，镜像实际字节仍不得重叠。链接脚本中的应用区长度不作为芯片容量。未知布局保留后端检查。

### 烧录、后端与调试协同不变量

- **部署选择**：首次读取有效配置时记住首个方案 ID。`deployment.activeProfileId` 为空字符串表示显式关闭，`:pending` 表示已开启但尚未选定方案。后者与合法 ID 的语法互斥。侧栏按宿主返回的 `enabled` 呈现开关。待配置或 ID 失效时，下载预检和默认调试启动均中止，直到用户选定方案或关闭开关。侧栏合并相邻的物理加载段，在烧录提示卡片中报告首个与 Bootloader 分区重叠的连续地址区间，实际下载仍由部署计划和扇区检查把关。
- **编译前静态预检**：`flashCommand.js` 在 `buildBeforeFlash` 的 CMake 或 Make 构建之前先执行 `preflightForFlash`，配置错误或未信任加载器立即中止，避免无效编译。
- **RTT 与实时查看自动让出**：部署下载复用 `probeCoordinator.assertAvailable("download", ["rtt", "liveWatch"])`，自动暂停并恢复 RTT 和实时采样，不拒绝并发请求。
- **分层确认与单次 Bootloader 开关**：`includeBootloader` 默认关闭，仅存在于内存并在下载成功后自动复位为关闭；勾选覆盖 Bootloader、存在构建漂移或首次执行时强制弹出模态确认，常规仅更新应用支持选择「本会话自动确认」（变更配置、加载器或后端时自动失效）。
- **后端隔离与 SPI 能力声明**：`src/backends/contract.js` 与 `src/backends/router.js` 将多镜像能力拆分为 `flashDeployment`（门禁 `hasFlashDeploymentFacet`：`download` + `prepareDeploymentIdentity`）与 `externalFlash`（门禁 `hasExternalFlashFacet`：额外要求 `supportsExternalDeployment: true` + `checkExternalLoader`）。`openocd` 两项均为 `available`，`probe-rs` 仅片内 `flashDeployment` 可用（`externalFlash` 返回 `unsupported`），`near-dap`、`xrdap`、`external-gdb` 两项均为 `unsupported`。`src/services/`、`src/controllers/` 与 `src/webview/` 不出现后端 ID 字面量，仅消费 `BackendRouter` / `backendStatus.capabilities`；各芯片系列支持明细见 [OpenOCD 分系列表](debug-openocd.md#bootloader-与片外-stldr-支持)。
- **调试衔接**：`src/debug/session.js` 新增通用 `postDownloadReset`（默认 `true`）与 `entryBreakpointType`（`auto` / `hardware` / `software`）。`DebugLaunch` 在保留原有 `msg.configIncomplete` 优先于工作区检查的前提下，按激活方案策略执行 `deployThenReset`（先调用部署下载，再以 `loadFiles: []` + 硬件入口断点启动 GDB）、`ramDirectLoad`（设 `postDownloadReset: false` 并通过 `postLaunchCommands` 写入 `VTOR`/`$sp`/`$pc`）或 `noDownload`。

### 验证边界

- 单元测试、JSON Schema 与内置 Linux OpenOCD `noinit` Tcl 测试验证了配置校验、`.stldr` 非等长扇区解析、Intel HEX/ELF/BIN 合并、片内扇区重叠拦截、片外信任隔离、CLion 侧车全局配置持久化以及调试策略转换。
- 实板片外 QSPI/OSPI/FMC `.stldr` 算法执行、片内非均匀扇区实板擦写与 Bootloader 跳转至应用入口硬件断点仍需在目标硬件上单独完成 HIL 验收。
