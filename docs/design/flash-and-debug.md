# 烧录与调试启动设计

用户行为见[烧录与下载](../guide/flash-debug.md#烧录与下载)。

## 多镜像离线计划

打开「其他配置」时发现镜像候选项。侧栏下载时另行检查固定位置的部署配置。宿主按当前工作区上下文限定搜索目录，最多列出 128 个镜像。Webview 只接收可见性，不传入路径、地址或执行选项。点击后重新发现，使用两端已有的选择框、输入框和消息框。配置为工作区内的 `.vscode/emberprobe.json` 或 `emberprobe.json`，路径相对工作区根目录。示例地址只用于说明格式，需按链接脚本和板级设计确认。

```json
{
  "schemaVersion": 1,
  "profiles": [{
    "id": "example",
    "target": "STM32F407VG",
    "partitions": [
      { "id": "boot", "role": "bootloader", "kind": "flash", "address": "0x08000000", "size": "0x4000" },
      { "id": "app", "role": "application", "kind": "flash", "address": "0x08004000", "size": "0x1c000" }
    ],
    "images": [
      { "id": "first", "role": "bootloader", "partition": "boot", "file": "build/boot.bin", "address": "0x08000000" },
      { "id": "main", "role": "application", "partition": "app", "file": "build/app.elf" }
    ]
  }]
}
```

配置文件不超过 128 KiB，每个列表最多 32 项，ID 在各自列表内唯一。每个方案至少包含一个应用镜像，默认排除引导镜像。仅接受显式 Flash 分区，不推断硬件布局。BIN 必须指定地址，ELF 和 HEX 可指定有符号偏移量。校验符号链接解析后的文件边界。所选镜像总计不超过 64 MiB，在同一份内存数据上计算 SHA-256 并复用现有 WASM 解析。按半开区间检查所有段的边界和重叠，界面显示首尾字节地址，每个镜像最多列出四段。

计划摘要用于比较两次预览。它不授予烧录权限，也不证明与实际目标兼容。侧栏下载读取配置并重新构建计划，不从 Webview 接收路径或授权。无配置时沿用原单 ELF 行为。部署要求显式 target、匹配的内置工具与目标、已选 USB 探针和唯一匹配的应用 ELF。STM32F407VG 使用仓库锁定的 stm32f2x.c 扇区表，双存储区 GD32 使用 flash_targets.rs 约束的两组页大小。仅接受完整扇区分区，首分区保留给引导程序。应用和全量部署分开确认，确认后重新计算摘要。已有实时采样或 RTT 占用时拒绝部署。

执行使用已有 WASM 段表和临时 ELF 生成器，校验每段物理地址、长度、内容和总字节数，拒绝未映射节。两个后端共用已有下载租约和 FlashService。probe-rs 通过 NativeFlashService 一次编程、校验和复位，复合镜像成功后清除单 ELF 记录。

OpenOCD 部署仅接受内置运行时、标准 USB 接口和与 STM32F407VG 对应的 stm32f4x.cfg。按锁定版本的 FLASH_WRITE_GAP_SECTOR 规则列出镜像触及的完整扇区。确认后重新枚举 USB，核对设备 ID、序列号和启动参数中的序列号过滤器，禁止自动换探针。启动前清除单 ELF 记录，即使操作中断也不会误报旧镜像匹配。下载快照必须与已确认的加载范围和暂存摘要一致。复用单次 OpenOCD 下载流程，关闭自动提速重试。复位和擦除前在同一进程核对 Cortex-M4、DEV_ID 0x413、可读取的 UID、容量寄存器和 1 MiB 内部 Flash Bank。检查可排除部分错误配置，无法唯一识别封装、板型或预先绑定芯片 UID。仅当退出成功且收到目标检查、校验和复位阶段标记时报告成功。没有新增 Agent 权限或记忆授权。该路径经过模拟测试，尚未通过实板验证。

### 外部存储示例

对应 [#57](https://github.com/BakeSheep/EmberProbe-MCU-Flash-Debug/issues/57) 的存储模型。下列摘要和 UID 是无效占位值，不能据此授权。工作区 `.vscode/emberprobe.json` 中的 `board` 是自定义的板型和版本标识。此示例预留 128 KiB 片内引导区，外部应用分区为 1 MiB，实际长度须按板级设计核实。

```json
{
  "schemaVersion": 1,
  "profiles": [{
    "id": "qspi",
    "target": "STM32H750VB",
    "externalLoader": {
      "board": "example-revA",
      "layout": "STM32H750VB-W25Q128-QSPI2",
      "symbols": "build/app.elf",
      "file": "loaders/board.stldr",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000000"
    },
    "partitions": [
      { "id": "boot", "role": "bootloader", "kind": "flash", "address": "0x08000000", "size": 131072 },
      { "id": "app", "role": "application", "kind": "flash", "address": "0x90000000", "size": 1048576 }
    ],
    "images": [
      { "id": "app", "role": "application", "partition": "app", "file": "build/app.bin", "address": "0x90000000" }
    ]
  }]
}
```

独立核实来源后，在当前机器的用户设置中登记唯一匹配的授权。UID 使用 OpenOCD 读取的三个 32 位字，按地址递增顺序分别格式化为八位十六进制再拼接。SHA-256 须与可信交付记录比对，不能只复制工作区的声明。删除此项可撤销后续授权。

```json
{
  "emberprobe.trustedExternalFlash": [{
    "board": "example-revA",
    "layout": "STM32H750VB-W25Q128-QSPI2",
    "uid": "000000000000000000000000",
    "sha256": "0000000000000000000000000000000000000000000000000000000000000000",
    "applicationBytes": 1048576
  }]
}
```

仅使用 `inspect().globalValue`，不向工作区设置快照或 Agent 暴露授权列表。确认时和启动前重查授权。ELF 的文件段应位于 AXI SRAM，可含 DTCM 数据。其摘要参与计划校验，写入源只有外部 BIN。该流程不自动证明 BIN 与符号文件对应。

使用现有 WASM 读取 ARM ELF 和 StorageInfo。要求单个固定地址的 AXI SRAM 可执行节、栈与返回断点空间、Init、SectorErase、Write 和 Read，16 MiB 容量、256 字节页、统一的 4 或 64 KiB 扇区、擦除值 0xFF。加载器负责板级初始化。元数据不证明代码可信或外设存在。拒绝缺少用户授权、USB 身份不明确、非内置工具、额外 Flash 预设和片内外混写。

下载复用 FlashService、私有快照和现有探针租约。固定命令在同一进程检查 Cortex-M7、DEV_ID、UID、容量寄存器和驱动返回的 Bank。仅向指定 Bank 发出按扇区擦除、写入与读回比对命令，失败时不自动重试或复位。成功后不登记单 ELF 匹配。测试使用合成加载器、虚拟目标和替代硬件命令，未验证实板接线、加载器行为、上电启动或外部数据保持。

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
