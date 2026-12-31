# Change Log

All notable changes to the EmberProbe extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## [Unreleased]

### CLion 分平台安装包 / Platform-specific CLion packages

- CLion 按 Windows x64、Linux x64 和 macOS ARM64 分发。OpenOCD 完整对应源码可从插件更新说明中的链接单独下载。
- Ship separate CLion packages for Windows x64, Linux x64 and macOS ARM64. Download the full corresponding OpenOCD source separately from the link in the plugin change notes.

## [0.9.22] - 2026-12-31

### KittyLink 传输流水线 / KittyLink transport pipeline

- KittyLink 端到端启用 4 深度 DAP 流水线：修复包长钳制后的 DAPP v1 协商，允许同一 KLY1 连接多请求在途，并保持响应顺序；网关按连接流水读取、批量下发同槽请求，发送端 `0x87` Hub 支持异步无线窗口和旧固件单包回退。
- Enable a four-deep end-to-end KittyLink DAP pipeline: preserve DAPP v1 negotiation after packet-size clamping, allow multiple in-flight requests per KLY1 connection with ordered replies, batch same-slot gateway requests, and add an asynchronous transmitter `0x87` Hub window with legacy single-packet fallback.

## [0.9.21] - 2026-12-29

### KittyLink 虚拟串口 / KittyLink virtual COM

- KittyLink 目标串口面板新增外部 COM 口复制按钮，并明确 `clientPort` 供 VOFA、外部串口工具和 Agent 使用；`bridgePort` 固定作为 EmberProbe 内部桥接口。状态接口同步增加 `externalComPort` 与 `internalBridgePort` 字段。
- Add an external COM copy action in the KittyLink target UART panel and clarify that `clientPort` is for VOFA, external serial tools, and Agents while `bridgePort` stays internal to EmberProbe. Add `externalComPort` and `internalBridgePort` status fields.

## [0.9.9] - 2026-12-29

### CLion 2026.3+ 正式发布与原生体验 / CLion 2026.3+ plugin release and native workflows

- 正式在 GitHub Release 与 JetBrains Marketplace 发布 CLion 2026.3+ 跨平台插件包（`emberprobe-clion.zip`），复用与 VS Code 一致的侧栏、Live Watch 波形/FFT、RTT 终端与 MCP Agent 能力，并统一插件描述。
- Publish the cross-platform CLion 2026.3+ plugin (`emberprobe-clion.zip`) on GitHub Releases and JetBrains Marketplace, reusing the shared sidebar, Live Watch waveforms/FFT, RTT terminal, and MCP Agent workflow with a unified plugin description.

- 完善 CLion 原生集成：后台串行启动与重启 Sidecar（支持后台进度与取消）、新增 **EmberProbe Output** 工具窗（分通道显示下载、芯片诊断、审计与 DAP 输出）、Run 窗口展示 CMake 构建失败并支持点击源码跳转、RTT 工具栏与 Tools 菜单快捷键绑定、按断点身份同步移动/禁用/条件/全局静音并按暂停代次丢弃过期调试数据、同步浅色/深色主题与 JCEF 光标样式，以及隔离多项目并发状态与外部烧录器授权锁。
- Refine CLion native workflows: serialize background Sidecar startup/restart with IDE progress and cancellation, add the **EmberProbe Output** tool window (separating flash, chip diagnostics, audit, and DAP channels), surface CMake build failures in the Run window with clickable source links, expose shared RTT toolbar and Tools menu actions for Keymap binding, synchronize breakpoint moves/disables/conditions/global mute while discarding stale stop data, sync light/dark themes and JCEF cursors, and lock shared multi-project state and external flasher trust updates.

### 波形、界面与缓存一致性 / Waveforms, UI, and cache consistency

- 波形曲线颜色与线型改为独立保存，并从 0.9.9 起启用全新的工作区样式缓存（不再读取旧版缓存，由后续版本继续继承）；背景图标与显示状态改为原子保存；隔离侧栏、Live Watch 与 RTT Webview 资源缓存，避免旧内容或空白视图。
- Save Live Watch curve color and line style independently in a fresh v2 workspace style cache starting in 0.9.9 (ignoring legacy pre-0.9.9 cache and carrying the new cache forward to future releases), persist background icon and toggle state atomically, and isolate sidebar, Live Watch, and RTT webview caches against stale or empty views.

- 改进文件缓存与工具恢复：修复 SVD 损坏导入恢复、在 ELF/DWARF/MAP/LD 文件身份变化时失效缓存，以及 OpenOCD 路径变更后的版本校验与损坏安装自动修复。
- Improve file-backed cache and tool recovery: recover corrupted SVD imports, invalidate ELF/DWARF/MAP/LD caches on file identity changes, and revalidate OpenOCD paths while repairing incomplete installations.

### 修复 / Fixed

- 修复大型 C++ 固件在 ELF/DWARF WASM 解析中内存过度放大并触发 512 MiB OOM 的问题：压缩类型与字符串表内存、设置 384 MiB 软预算并回滚至部分结果、隔离过期 Worker 代次、增加布局看门狗与单次点击重试，并改进内存超限诊断与编译参数建议。（Fixes #85）
- Fix ELF/DWARF WASM memory amplification and 512 MiB OOM failures on large C++ binaries by reducing type and string table overhead, enforcing a 384 MiB soft budget with atomic partial rollback, isolating stale Worker generations, adding a layout watchdog with single-click retry, and improving memory-budget diagnostics and compiler flag guidance. (Fixes #85)

## [0.9.8] - 2026-12-27

### 扩展更新 / Extension updates

- VS Code 扩展市场有适用于当前环境的新正式版时，EmberProbe 侧栏会持续显示版本号和「查看更新」按钮。
- The EmberProbe sidebar shows a persistent **View update** button and version number when a newer compatible stable release is available on the VS Code Marketplace.

### Bootloader 与多镜像部署（实验性） / Bootloader and multi-image deployment (experimental)

- 在烧录区 **其他** 中提供通用的片内 Bootloader 防误擦保护与片外 Flash（`.stldr`）多镜像部署，支持 ELF/HEX/BIN 暂存、存储占用条、物理分区与已知擦除扇区校验、本地 `.stldr` 导入、向导配置、本机信任存储，以及卡片底部的调试启动方式切换（部署复位 / RAM 直载 / 仅附着）。配置不完整时不会静默回退到单 ELF 烧录。
- Add generic internal Bootloader write protection and external Flash (`.stldr`) multi-image deployment under Flash → **Other**, with ELF/HEX/BIN staging, storage usage bars, physical partition and known erase-sector validation, local `.stldr` import, a setup wizard, machine-scoped trust storage, and debug handoff modes (deploy then reset / RAM direct load / attach only). Incomplete profiles never fall back to single-ELF flashing.

- 新增只读 MCP 工具 `deployment_plan` 预览部署计划、镜像哈希、加载区间与 Bootloader 保护范围；OpenOCD 在擦除前核验暂存 ELF/BIN 区间，并在托管调试会话停止时比对运行中固件的只读段。
- Add the read-only `deployment_plan` MCP tool to preview deployment plans, image hashes, load ranges, and Bootloader protection. OpenOCD verifies staged ELF and BIN ranges before erasing and compares immutable sections when managed debug sessions stop.

### FFT 频谱分析与导出 / FFT spectrum analysis and export

- 波形窗口新增 FFT 频谱 CSV 导出，优化频谱读数稳定性、控件换行与测量光标读数位置。
- Add FFT spectrum CSV export in Live Watch, stabilize spectrum readouts, wrap spectrum controls, and move marker readings below the plot.

- 升级 FFT 计算与渲染管线：引入独立计算 Worker、归档解码与二进制传输、Hermite 重采样、可选的静态 Welch 分段平均（显示实际分段数）以及 `dBc` / `PSD` 幅值模式；Worker 失败时保留输入样本以便内联回退。
- Upgrade the FFT compute and rendering pipeline with a dedicated compute Worker, archive decode and binary transport, Hermite resampling, opt-in static Welch averaging (showing the actual segment count), and `dBc`/`PSD` amplitude modes; retain input samples for inline fallback on worker failures.

### 界面与品牌 / UI and branding

- 统一 Webview 字体（随附 Inter 与 Source Code Pro，见 `THIRD_PARTY_NOTICES.md`），优化侧栏、波形窗口与 RTT 终端排版，避免标签和数值过早截断。
- Unify Webview typography (bundling Inter and Source Code Pro; see `THIRD_PARTY_NOTICES.md`) and refine sidebar, Live Watch, and RTT panel layouts to prevent premature label and value truncation.

- 更新 EmberProbe 品牌、活动栏与侧栏顶部透明主题色图标（VS Code、CLion 与官网），精简中英文 README，并更新主截图与全部教程 GIF（新增 RTT 终端演示）。
- Refresh EmberProbe brand, activity-bar, and transparent theme-colored sidebar header icons across VS Code, CLion, and website; streamline the Chinese and English READMEs; and update the hero screenshot and tutorial GIFs (adding an RTT terminal walkthrough).

### 修复 / Fixed

- 修复 CubeMX 生成日志中 `WindowsPrefs` 与 `ServerAccessManage` 行被误分类的问题。（Fixes #82）
- Fix CubeMX log classification for `WindowsPrefs` and `ServerAccessManage` entries. (Fixes #82)

## [0.9.7-beta.1] - 2026-12-25

### 波形、采样与频谱分析 / Waveforms, sampling, and FFT spectrum analysis

- 波形窗口使用 OpenOCD、XR-DAP 或 Near-DAP 时，采样频率最高可设为 100 kHz，实际速率取决于探针、目标和采样内容。超过 200 Hz 的设置保存在当前工作区。probe-rs 的可设上限仍为 200 Hz。
- Live Watch accepts requested rates up to 100 kHz for OpenOCD, XR-DAP, and Near-DAP. Actual rates depend on the probe, target, and sampled data. Rates above 200 Hz are saved per workspace. The probe-rs setting remains capped at 200 Hz.

- 波形窗口新增实时 **FFT** 频谱分析，支持拖动分隔条调整高度、最大化/恢复分屏并按窗口记住布局与全部设置。顶栏可直接切换幅值单位（dB、峰值、RMS）、频率刻度（线性 Hz、对数 Hz）和峰值保持（关闭、持续保持、平滑衰减，Shift+点击或右键清除）；设置菜单提供采样范围（可见范围 / 最新采样）、FFT 点数（自动 16–16384 点，冻结/停止或查看历史最高 65536 点，亦可手动 256–65536 点）、窗函数（Hann、Hamming、Blackman、Flat top、矩形窗）、去除直流、4×/8×/16× 功率指数平均、主要峰值标注（P1–P3）、光标吸附峰值、谐波参考线（2f–5f）和时域分析区间高亮。每次最多分析 8 条标量曲线，支持图例切换焦点曲线、平移/滚轮缩放/Shift+拖动框选放大、M1/M2 测量光标及 `R`/`0`/`H`/`L` 快捷键；实时跟随仅分析连续片段（最多落后最新采样 500 ms，不足 16 个连续有效点时提示）。
- Add live **FFT** spectrum analysis to Live Watch with resizable split panes, maximize/restore, and per-window persisted layout and settings. Switch amplitude unit (dB, Peak, RMS), frequency scale (Lin/Log Hz), and peak hold (Off, Hold, Decay; Shift+click or right-click to clear) from the header; configure sample range (Visible range / Latest samples), FFT size (Auto 16–16384 live, up to 65536 when frozen/stopped or viewing history, or manual 256–65536), window functions (Hann, Hamming, Blackman, Flat top, Rectangular), DC removal, 4×/8×/16× exponential power averaging, peak labels (P1–P3), cursor peak snapping, harmonic guides (2f–5f), and linked time-domain range highlights from settings. Analyze up to 8 scalar curves with focused-curve legend switching, pan/wheel zoom/Shift+drag box-zoom, M1/M2 measurement markers, and `R`/`0`/`H`/`L` shortcuts; live following analyzes only continuous segments (at most 500 ms behind the latest sample, warning when fewer than 16 continuous valid points exist).

- 默认临时采样归档上限 `emberprobe.samplingArchiveMaxMiB` 从 `1024` MiB 提高到 `4096` MiB。波形窗口状态栏显示当前磁盘归档占用与上限；悬停实际采样率可查看最近约一秒的变量消息、刷新、时域更新与定时器延迟统计，启用实时 FFT 时一并显示 FFT 回复频率、最长往返时间与最大数据滞后。
- Raise the default sampling disk archive limit `emberprobe.samplingArchiveMaxMiB` from `1024` MiB to `4096` MiB. Live Watch displays current archive disk usage against the limit; hovering over the actual sample rate shows recent (~1 s) value-message, refresh, waveform-update, and timer-delay stats, plus FFT reply rate, max round trip, and max data lag while live FFT is active.

- 清空波形窗口历史时立即删除对应磁盘归档：无其他窗口或冻结快照需要保留时直接删文件，否则保留其余数据后删除旧归档，释放空间后可立即恢复因写满暂停的采样。
- Delete the sampling disk archive immediately when clearing chart history—removing the archive file directly when no other window or frozen snapshot needs to be preserved, or keeping only their data before deleting the old file—so sampling paused by a full archive can resume right away.

- 改善波形窗口交互与布局：悬停坐标轴时高亮并显示缩放光标；折叠左侧值窗格时隐藏中间分隔条，修复折叠态布局留白问题。
- Refine Live Watch interactions and layout: highlight hovered axes with resize cursors, and hide the splitter when the value pane is collapsed to fix extra gap in the collapsed layout.

- 独立采样检测到目标开启 D-Cache 时给出非侵入提示（实时读取绕过缓存，可能读到旧值），并将独立 OpenOCD 采样的 `poll_interval` 统一放宽至 500 ms（此前仅限 TCP 后端）。
- Show a non-halting notice when standalone sampling detects an enabled target D-Cache (live reads bypass the cache and may return stale RAM values), and relax standalone OpenOCD `poll_interval` to 500 ms across all transports (previously TCP backends only).

### RTT 终端与 defmt / RTT terminal and defmt

- RTT 终端改用 xterm.js，支持光标移动、清屏、局部刷新和宽字符对齐。raw 输入模式支持功能键，重连后会丢弃旧连接的待发输入，回放历史输出时不会向固件自动应答。
- The RTT terminal now uses xterm.js for cursor movement, screen clearing, partial redraws, and wide-character alignment. Raw input supports function keys and discards stale input after reconnection. Replaying terminal history sends no automatic replies to the firmware.

- 在 RTT 终端按 `Ctrl+F`（macOS 为 `Cmd+F`）可搜索当前通道，支持区分大小写、全字匹配和正则表达式。按住 `Ctrl`（macOS 为 `Cmd`）单击可跳转到工作区源码位置或打开网页链接。启用 `editor.mouseWheelZoom` 后，按住同一修饰键滚动滚轮即可缩放终端文字。
- Press `Ctrl+F` (`Cmd+F` on macOS) in the RTT terminal to search the current channel with case-sensitive, whole-word, and regular expression options. Hold `Ctrl` (`Cmd` on macOS) and click to open a workspace source location or web link. With `editor.mouseWheelZoom` enabled, hold the same key and scroll to zoom the terminal text.

- RTT 通道新增 `format: "defmt"` 支持，通过随附的 `emberprobe-probe-rs --defmt-decode` 子命令基于工作区 ELF 的 `.defmt` 表实时解码 Rust `defmt` 日志（兼容 OpenOCD、probe-rs 与 XR-DAP 后端）；终端、文本日志与 MCP `rtt_read`（`utf8`）显示解码后的日志级别、固件时间戳与源码位置，`rtt.bin` 与 `rtt_read`（`base64`）继续保留原始字节流。对已连接的 `defmt` 通道开始或恢复原始录制时，仅保存此后收到的字节。
- Add `format: "defmt"` support for RTT channels, decoding Rust `defmt` frames from the workspace ELF `.defmt` table via the bundled `emberprobe-probe-rs --defmt-decode` helper across OpenOCD, probe-rs, and XR-DAP backends; the RTT terminal, text logs, and MCP `rtt_read` (`utf8`) receive decoded log levels, firmware timestamps, and source locations while `rtt.bin` and `rtt_read` (`base64`) preserve raw wire bytes. Starting or resuming raw recording on an attached `defmt` channel saves only bytes received from that point forward.

### 烧录、OpenOCD、探针与目标芯片 / Flashing, OpenOCD, probes, and targets

- 侧栏烧录区 **其他** 中新增 **烧录前编译** 开关（`emberprobe.flash.buildBeforeFlash`，默认关闭）。开启后先保存修改并执行 CMake 编译（优先调用 CMake Tools 的 `cmake.build`，否则查找 `CMakeCache.txt` 并运行 `cmake --build`），编译成功后才停止采样并烧录；工作区未受信任、保存或编译失败，或编译期间变更了 ELF、目标、探针或后端时自动取消下载，不影响正在运行的采样和 RTT。
- Add a **Build before flash** toggle under **Other** in the sidebar Flash section (`emberprobe.flash.buildBeforeFlash`, default off). It saves modified files and runs a CMake build (preferring CMake Tools `cmake.build`, otherwise locating `CMakeCache.txt` and running `cmake --build`) before stopping sampling and flashing. If the workspace is untrusted, saving or building fails, or the ELF, target, probe, or backend changes during the build, the download is cancelled without disrupting active sampling or RTT.

- Windows x64 与 Linux x64 内置 OpenOCD 升级至上游 `782e24ef5`（Jim Tcl 0.84、libjaylink 0.5.0），包含 STM32H5 支持、FreeRTOS/DPv2/GDB 稳定性回溯修复与无回显 Tcl RPC 补丁，并保留 `stm32wbax.cfg` 别名以兼容旧版 STM32WBA 配置；启动时自动兼容 v0.9.6 已保存且在上游迁入厂商子目录的内置目标脚本路径（如 `gd32e23x.cfg`、`gd32vf103.cfg`、`ti_*.cfg`、`rk*.cfg`、`zynq_7000.cfg` 等）。
- Upgrade bundled Windows x64 and Linux x64 OpenOCD runtimes to upstream `782e24ef5` (Jim Tcl 0.84, libjaylink 0.5.0) with STM32H5 support, FreeRTOS/DPv2/GDB stability backports, and no-echo Tcl RPC fixes, keeping the `stm32wbax.cfg` alias for existing STM32WBA configs. Automatically resolve saved v0.9.6 bundled target paths relocated into vendor subdirectories (such as `gd32e23x.cfg`, `gd32vf103.cfg`, `ti_*.cfg`, `rk*.cfg`, and `zynq_7000.cfg`).

- 内置 OpenOCD 新增 11 款先楫 HPM EVK（HPM5100EVK、HPM5300EVK、HPM5301EVKLite、HPM5E00EVK、HPM6200EVK、HPM6300EVK、HPM6750EVK、HPM6750EVK2、HPM6750EVKMini、HPM6800EVK、HPM6E00EVK）、LPC1850/4350/4370 SPIFI、FM4（MB9BF568R、S6E2CCAJ0A）以及 SiFive HiFive1 / HiFive1 Rev B（含 `ftdi/hifive1.cfg`）烧录目标配置。HPM 工程仅在 CMake 顶层直接指定唯一板名时自动识别。
- Add bundled OpenOCD Flash target configs for 11 HPMicro EVK boards (HPM5100EVK, HPM5300EVK, HPM5301EVKLite, HPM5E00EVK, HPM6200EVK, HPM6300EVK, HPM6750EVK, HPM6750EVK2, HPM6750EVKMini, HPM6800EVK, HPM6E00EVK), LPC1850/4350/4370 SPIFI, FM4 (MB9BF568R, S6E2CCAJ0A), and SiFive HiFive1 / HiFive1 Rev B (plus `ftdi/hifive1.cfg`). HPM auto-detection requires an unambiguous top-level `set(BOARD ...)` assignment in CMake.

- 新增 `emberprobe.openocdFlashPreset` 设置（受控的双 Bank / 外部 Flash 脚本变量预设，如 `quadspi`、`octospi1`、`octospi2`、`dual_bank` 及其组合和 `max32_qspi`，适用于匹配的 STM32 F4/F7/G4/H7/L4 与 MAX32690 脚本）和 `emberprobe.dapPowerDownOnExit` 设置（退出 OpenOCD 时下电 ARM DAP 调试域以利于低功耗目标进入 Stop/Standby 睡眠，旧版外部 OpenOCD 自动忽略）。
- Add `emberprobe.openocdFlashPreset` (allow-listed dual-bank / external Flash script variable presets such as `quadspi`, `octospi1`, `octospi2`, `dual_bank` combinations, and `max32_qspi` for matching STM32 F4/F7/G4/H7/L4 and MAX32690 target scripts) and `emberprobe.dapPowerDownOnExit` (power down ARM DAP debug domains on OpenOCD exit so low-power targets can enter Stop/Standby sleep; ignored automatically on older external OpenOCD builds).

- 新增 CH347 与 CK-Link USB 探针自动识别和默认接口映射；新增 STM32H5/H7RS/N6/U0/U3/WBA 芯片信息规则并将 HLA 预检保护扩展至 STM32H5/N6；大幅扩展 OpenOCD 目标自动识别与目录，覆盖 STM32W108、BlueNRG-X、TI（MSPM0、AM13E230x、CC13x0/CC13x2/CC26x0/CC26x2、CC3220SF、MSP432、LM3S）、NXP Kinetis/S32K11x/S32K14x/LPC/NHS31/QN908x、Microchip SAM（D/R/L/C/E5/G5/V7/E7/S7/3/4）、Silabs Series 0/1/2、Holtek HT32F4、Nuvoton NuMicro M031/M45x/NUC4x2/NPCX、ADI ADuCM360/MAX326xx、Bouffalo BL602/BL616/BL702/BL702L、Infineon PSoC 4/5LP/6 与 XMC1xxx/4xxx、PAC55xx、RSL10、SiFive 及 SWM050 等系列。
- Add CH347 and CK-Link USB probe auto-discovery and default interface mapping; add STM32H5/H7RS/N6/U0/U3/WBA chip info rules and extend the HLA pre-flight guard to STM32H5/N6; and substantially expand OpenOCD target auto-detection and catalog coverage across STM32W108, BlueNRG-X, TI (MSPM0, AM13E230x, CC13x0/CC13x2/CC26x0/CC26x2, CC3220SF, MSP432, LM3S), NXP Kinetis/S32K11x/S32K14x/LPC/NHS31/QN908x, Microchip SAM (D/R/L/C/E5/G5/V7/E7/S7/3/4), Silabs Series 0/1/2, Holtek HT32F4, Nuvoton NuMicro M031/M45x/NUC4x2/NPCX, ADI ADuCM360/MAX326xx, Bouffalo BL602/BL616/BL702/BL702L, Infineon PSoC 4/5LP/6 and XMC1xxx/4xxx, PAC55xx, RSL10, SiFive, and SWM050.

### 变量解析与调试 / Variable parsing and debugging

- ELF 与 DWARF 解析改用随附的共享 Rust/WebAssembly 核心，为每个实例限制 512 MiB 线性内存、每表 4096 项及超时上限（元数据 10 秒、DWARF 解析 30 秒，超时后终止 Worker 并允许重试）。堆区动态成员写入需由全局链接符号 `_heap_start` 和 `_heap_end` 明确标出；仅凭栈顶推断的区域保持只读。
- Parse ELF and DWARF using a bundled shared Rust/WebAssembly core with strict per-instance limits (512 MiB linear memory, 4096 entries per table) and timeouts (10 s for metadata, 30 s for DWARF parsing, terminating the worker for retry on timeout). Dynamic member writes in heap regions require explicit global linker symbols `_heap_start` and `_heap_end`; regions inferred solely from the stack top remain read-only.

- 改善嵌套变量展开并修复分离式 DWARF 布局处理：在侧栏 **ELF 全部变量** 中点击嵌套分支名称、类型或空白处即可展开/收起；按住变量行期间延后行刷新以免搜索结果插入导致点击目标偏移；展开后自动滚动显示首个子项并保留父行。修复跨编译单元截断成员和数组元素的候选布局对比，并在确定 `.dwo` 哈希或缺失状态后重新下发带完整版本的快照。
- Improve nested variable expansion and fix split-DWARF layout handling: click a nested branch's name, type, or row whitespace in **ELF Variables** to toggle expansion, defer row refreshes while a pointer is pressed so search insertions do not shift the click target, and scroll to reveal the first child while keeping the parent visible. Fix candidate layout comparison for truncated members and array elements across compilation units, and resend snapshots with the full version once `.dwo` hash or missing status is resolved.

- 修复 GDB/MI 多位置断点（`<MULTIPLE>`）解析与通道故障上报：保留父断点下的全部子位置并按首个已解析位置向调试界面同步地址与源码位置（全部未解析时清除地址并标为未验证）；MI 通道意外关闭时传播原始故障原因并仅提示一次，用户主动取消保持静默。（Refs #72）
- Fix GDB/MI multiple-location (`<MULTIPLE>`) breakpoint parsing and channel failure reporting: retain all child locations under the parent breakpoint and report the first resolved location's address and source position (clearing the address and marking unverified when none resolve); propagate the original error when the MI channel closes unexpectedly while prompting only once and keeping user cancellations silent. (Refs #72)

### Agent、MCP 与 Near-DAP / Agent, MCP, and Near-DAP

- 新增 10 个 MCP 客户端集成（Grok Build、GitHub Copilot CLI、Kimi Code、MiniMax Code、CodeBuddy CLI、Hermes Agent、Pi、Oh My Pi、ZCode、Qoder CLI），并补充 WorkBuddy 国际版（`~/.workbuddy-ai/mcp.json`）与 Qoder CLI 国内版（`~/.qoder-cn/settings.json`）配置路径。侧栏 MCP 客户端下拉列表支持纵向滚动并保持滚动位置，为所有受支持客户端添加随主题着色的单色图标。
- Add 10 MCP client integrations (Grok Build, GitHub Copilot CLI, Kimi Code, MiniMax Code, CodeBuddy CLI, Hermes Agent, Pi, Oh My Pi, ZCode, Qoder CLI) along with international WorkBuddy (`~/.workbuddy-ai/mcp.json`) and Qoder CLI CN (`~/.qoder-cn/settings.json`) config paths. Make the sidebar MCP client dropdown vertically scrollable while preserving scroll position, and add theme-colored monochrome SVG icons for every supported client.

- 改进 Near-DAP Wi-Fi 扫描：Windows 优先通过 `wlanapi.dll` 扫描 2.4 GHz 网络（失败时回退到 `netsh wlan`），Linux 运行 `nmcli` 时固定 `LC_ALL=C.UTF-8`；当 Windows 因缺少位置权限阻止扫描时，弹出警告提示开启桌面应用位置访问或手动输入 Wi-Fi 名称。
- Improve Near-DAP Wi-Fi scanning: on Windows, scan 2.4 GHz networks via `wlanapi.dll` with `netsh wlan` fallback; on Linux, run `nmcli` with `LC_ALL=C.UTF-8`. When Windows blocks scanning due to Location permission, warn the user to enable desktop-app location access or enter the SSID manually.

### 文档 / Documentation

- 将中文文档设为仓库主 `README.md`，英文版本迁移至 `README_EN.md`。
- Make the Chinese README the primary `README.md` and move the English version to `README_EN.md`.

## [0.9.6] - 2026-12-20

### 安装、探针与工作区配置 / Installation, probes, and workspace settings

- Windows x64、Linux x64 和 macOS ARM64 各提供独立的 VSIX（Linux 原生组件校验 glibc 2.28 基线）。macOS ARM64 使用系统安装的 OpenOCD。
- Ship dedicated VSIX packages for Windows x64, Linux x64 (enforcing the glibc 2.28 baseline for Linux native helpers), and macOS ARM64. On macOS ARM64, EmberProbe uses the system installation of OpenOCD.

- 新增工作区硬件后端选择，支持 OpenOCD、probe-rs、XR-DAP 与 Near-DAP；检测到已连接的 Near-DAP 或 XR-DAP 时会在选择器中推荐对应后端。切换后端时会释放空闲探针会话并取消尚未占用探针的调试启动。
- Add workspace hardware backend selection for OpenOCD, probe-rs, XR-DAP, and Near-DAP, recommending detected probe-specific hardware (Near-DAP, XR-DAP) in the backend picker. Switching backends releases idle probe sessions and cancels debug startup before it claims the probe.

- 侧栏硬件后端、采样频率/时钟、OpenOCD 路径、probe-rs 型号、RTT 通道与时间戳、CubeMX 路径等界面偏好改存到 VS Code 工作区状态，不再创建或改写项目的 `.vscode/settings.json`；显式配置的 VS Code 设置仍优先。
- Persist sidebar preferences (hardware backend, sampling frequency/clock, OpenOCD path, probe-rs chip, RTT channels and timestamps, CubeMX paths) in VS Code workspace state instead of modifying `.vscode/settings.json`; explicit VS Code settings continue to take precedence.

- 可为具有唯一 USB 序列号的探针添加备注，在本机不同工作区中识别同一台设备。Windows CMSIS-DAP 接口查询设有时间上限，枚举未完成时仍保留已识别探针。
- Label probes with unique USB serial numbers to identify them across workspaces on the same computer. Bound Windows CMSIS-DAP interface lookups and retain discovered probes when enumeration is incomplete.

- 内置 OpenOCD 新增协商式 DAPP v1 流水线与非阻塞分帧 CMSIS-DAP TCP I/O，并更新 STM32F1/F4 目标配置以兼容 XR-DAP AP 识别；改进 HPMicro RISC-V 工程自动识别。
- Bundle OpenOCD with negotiated DAPP v1 pipelining and non-blocking framed CMSIS-DAP TCP I/O, update STM32F1/F4 target configs for XR-DAP AP discovery, and improve HPMicro RISC-V project auto-detection.

### 硬件后端：probe-rs、XR-DAP 与 Near-DAP / Hardware backends: probe-rs, XR-DAP, and Near-DAP

- 新增 probe-rs 后端，支持独立采样与调试复用采样（固定地址变量、可解析运行时指针与 STL 容器）、带描述符与原值复核的运行态及暂停态标量写入、小端 Cortex-M 外设寄存器访问、原生探针枚举与芯片标识、独立与并行 RTT（共用终端、日志、通道设置与 Agent 输入授权）、单核 Cortex-M 源码调试（含系统与浮点寄存器），以及内置目标（含 STM32C5、APM32、GD32、CH32F103C8U6、通用 Cortex-M 及可选自定义目标 YAML）的内部 Flash 烧录与 ELF 校验。自定义 `emberprobe.probeRsNativePath` 须在用户设置中填写绝对路径。
- Add the probe-rs backend supporting standalone and debug-shared live sampling (fixed-address variables, supported runtime pointers, and STL containers), guarded live and paused scalar writes with readback verification, little-endian Cortex-M peripheral register access, native probe enumeration and chip identification, standalone and parallel RTT (sharing the terminal, logs, channel settings, and Agent input authorization), single-core Cortex-M source debugging (including system and floating-point registers), and internal Flash programming and ELF verification for bundled targets (including STM32C5, APM32, GD32, CH32F103C8U6, generic Cortex-M, and optional custom target YAML). Custom `emberprobe.probeRsNativePath` requires an absolute path in User settings.

- 新增 XR-DAP 高速采样支持，探针可连续采样最多 32 项地址（超出部分由主机轮询），并支持运行态写入校验、RTT 与自动探针识别。
- Add XR-DAP high-rate streaming (up to 32 address reads on-probe, with host polling for overflow items), live writes with readback verification, RTT, and automatic probe detection.

- 新增 Near-DAP 工作区硬件后端（需 Protocol v3 / 固件 v0.4.0+），支持星闪无线（SLE）、USB 有线直连与局域网 Wi-Fi 三种连接方式。支持板端硬件定时自主推流采样（最多 48 项，含固定偏移 C++ 图表成员；溢出项与运行时对象通过免暂停内联批量读写或主机轮询采集，断流时由看门狗自动恢复）、运行态标量写入、SVD 外设批量读写、芯片与故障信息读取，以及经 CMSIS-DAP TCP 桥接 OpenOCD（支持 RX DMA 与 DAPP v1 流水线）的烧录、调试和 RTT；统一 USB 与局域网 Wi-Fi/路由 TCP 发现（每板单卡并支持命名、连接配置、星闪配对、USB 辅助 Wi-Fi 配网、LED 定位与重启向导），并新增 `emberprobe.nearDap.flashKeepAliveMs` 支持星闪烧录后保活指定串口。
- Add the Near-DAP workspace hardware backend (requires Protocol v3 / firmware v0.4.0+) supporting NearLink wireless (SLE), USB wired direct, and LAN Wi-Fi modes. It provides onboard hardware-timed autonomous streaming (up to 48 items, including fixed-offset C++ graph members, with zero-pause inline batch or host polling for overflow and runtime objects plus automatic stream-stall watchdog recovery), live scalar writes, SVD peripheral batch reads and writes, chip and fault reads, and bridged OpenOCD flashing, debugging, and RTT over CMSIS-DAP TCP with RX DMA and DAPP v1 pipelining. Unified USB and LAN Wi-Fi/routed TCP discovery shows one card per board with custom naming, connection setup, NearLink pairing, USB-assisted Wi-Fi provisioning, LED identify, and reboot wizards, along with `emberprobe.nearDap.flashKeepAliveMs` to keep a selected SLE serial port open after flashing.

### Agent 与 MCP / Agent and MCP

- Agent 接入统一使用 MCP，内置六个工作流提示词（`flash`、`fault_triage`、`variable_debug`、`rtos_inspect`、`rtt_logging`、`cubemx_generate`）。扩展停止分发和安装工作区 Agent Skills，发现旧版 EmberProbe Skills 时提供清单确认移除。
- Standardize Agent access on MCP with six bundled workflow prompts (`flash`, `fault_triage`, `variable_debug`, `rtos_inspect`, `rtt_logging`, `cubemx_generate`). Retire workspace Agent Skills distribution and offer to review and remove detected legacy EmberProbe copies after confirmation.

- 选用非 OpenOCD 后端时，下载、F5 调试及 Agent 烧录与校验统一走所选后端；Agent 烧录仅在用户授权后连接目标，多镜像烧录失败保留各镜像结果与已校验字节数。
- Route downloads, F5 debugging, and Agent Flash/Verify through the active workspace backend. Agent Flash attaches only after user authorization, and multi-image flash failures retain per-image outcomes and verified byte counts.

### 采样、调试与修复 / Sampling, debugging, and fixes

- 修复清空历史记录后波形可能停止更新的问题。
- Fix a case where waveform charts stopped updating after clearing history.

- 修复 GDB 连接前取消 launch 时的目标恢复，停止调试时报告目标清理失败；清理 CubeMX2 与调试启动中的停止等待定时器。
- Restore target execution when a debug launch is cancelled before GDB connects, report target cleanup failures when debugging stops, and clear stop-wait timers in CubeMX2 and debug launch.

- 放宽 TCP 桥接调试会话的 MI 与 GDB `remotetimeout` 超时预算；FreeRTOS 任务快照将冷符号加载排除出超时预算并采用两阶段栈扫描，慢速链路下可优雅降级而不隐藏任务。
- Widen MI and GDB `remotetimeout` budgets for TCP-bridged debug sessions, exclude cold symbol loading from the FreeRTOS snapshot budget, and scan task stacks in a second phase so slow links degrade without hiding tasks.

## [0.9.5] - 2026-11-29

### 烧录、探针与采样时钟 / Flashing, probes, and sampling clocks

- 新增 `emberprobe.cmsisDapQuirk` 设置（`auto` / `enable` / `disable`），支持为部分纯 HID CMSIS-DAP 探针关闭多包流水线以缓解命令失配；将 CMSIS-DAP HID 的默认烧录提速降至 4 MHz，提速阶段容忍可恢复的失配错误并在远端断开时干净中止下载，同时在调试启动收敛前延后 RTT 附着。
- Add `emberprobe.cmsisDapQuirk` (`auto` / `enable` / `disable`) to disable multi-packet pipelining on affected HID CMSIS-DAP probes, lower the default CMSIS-DAP HID flash boost to 4 MHz, tolerate recoverable boost-phase mismatches while aborting cleanly on remote disconnects, and defer RTT attachment until debug launch settles.

- 为显式 TCP 无线/网络探针关闭自动升频并放宽下载和启动超时，为识别为高 RTT 的 USB 链路关闭自动升频；烧录提速需连续 3 次 CPUID 一致且降速恢复须经 OpenOCD 明确确认；自适应采样区分 CMSIS-DAP v2（12 MHz 上限）与 HID（4 MHz 上限），支持 `arp_examine` 恢复与单调保底降档（兼容离散分频探针）。
- Skip automatic clock boosting and widen download/startup timeouts for explicit TCP probes, and skip automatic clock boosting on USB links detected as high-RTT; require three consecutive CPUID checks and explicit OpenOCD clock-restore confirmation during flash/debug downloads, separate CMSIS-DAP v2 (12 MHz cap) and HID (4 MHz cap) sampling ladders, and support `arp_examine` recovery with monotonic floor step-down (including discrete-divider probes).

- 独立 USB CMSIS-DAPv2 周期采样遇到 Tcl 读超时时，会等待原 OpenOCD 进程退出，再按已记录的探针序列号重连。同一探针的 SWD 初始化失败时可再试一次。核对目标 UID 后，波形标出断档并继续采样。
- Standalone USB CMSIS-DAPv2 sampling recovers from a periodic Tcl read timeout by waiting for OpenOCD to exit and reopening the probe by its observed serial number. SWD initialization on the same probe can be retried once. After verifying the target UID, the chart marks the gap and sampling resumes.

### 变量与调试 / Variables and debugging

- 托管 GDB 下载保留 `PT_LOAD` 外的独立校准节。Keil / Arm Compiler 6 等镜像的加载段含节外非零数据时，临时 ELF 同时包含完整加载段和独立节，供下载和 `compare-sections` 校验。调试符号来自原 ELF，Flash 边界检查覆盖两者的实际写入地址。
- Managed GDB downloads preserve independent calibration sections outside `PT_LOAD`. For images with nonzero payload between or after sections, such as Keil / Arm Compiler 6 scatter-loading images, the temporary ELF includes the complete segments and the independent sections for download and verification. GDB keeps the original symbols, and Flash bounds checks cover all relocated write addresses.

- 存在动态写卡时按采样轮次保留侧栏帧并做双源写门控协调，断档时自动取消待写入，修复滑块拖动与确认回读之间的跳回；运行态线程查询与 `restart` 复用已缓存线程，过滤 OpenOCD 信息/版本日志误报；修复 C++ STL 引用类型的暂停显示。
- Preserve sidebar sample frames for dual-source dynamic write gating with gap invalidation and stable slider drafts, serve running-state DAP thread queries and `restart` without erroring on running targets, tighten OpenOCD error-log filtering, and strip reference suffixes when inspecting C++ STL types.

### Agent 与 MCP / Agent and MCP

- `config_set` 支持全部已注册的 `emberprobe.*` 设置。Agent 更改工具路径、GDB 脚本、外部 GDB、RTT 文件日志或 RTT 通道模式覆盖时，VS Code 会列出具体值和作用域，请求确认后再保存。
- `config_set` accepts all registered `emberprobe.*` settings. VS Code shows the proposed values and scopes for confirmation before saving changes to tool paths, GDB scripts, external GDB, RTT file logging, or RTT channel mode overrides.

- MCP 支持修改实时采样设置、按面板管理波形观察列表和历史，以及选择 RTT 采集通道并录制到工作区。
- Add MCP controls for live sampling settings, per-panel waveform watches and history, and RTT channel selection and workspace recording.

- Agent 清除波形历史时切换调试会话，新会话的曲线仍能刷新。运行中修改 RTT 通道若需要从 VS Code 应用通道模式，Agent 会在修改配置前收到提示，采集与录制继续。
- Waveforms keep updating when a debug session changes during an Agent history clear. If an RTT channel change requires a mode override from VS Code, the Agent receives the error before the settings change and recording continues.

- MCP 支持工程候选预览、OpenOCD 检测、按探针读取目标身份、SVD 库与官方 SVD 下载，以及按 ELF 设置内存分析来源。
- Add MCP tools to preview workspace project candidates, check OpenOCD, identify targets by probe, manage and download SVDs, and choose the memory analysis source per ELF.

- Windows 上为 Codex 生成和升级 MCP 配置时，优先使用 `PATH` 中已验证的 Node.js ≥ 18 原生 `node.exe`，避免客户端清理环境变量后弹出 VS Code 窗口。路径须包含盘符和根目录，或使用完整 UNC 路径，以便在不同工作区复用。缺少合适的 Node.js 时使用编辑器内置运行时，其他外部客户端也使用内置运行时。
- On Windows, Codex MCP configurations prefer a verified native Node.js ≥ 18 executable on `PATH` to avoid opening a VS Code window when clients clear environment variables. Drive-qualified absolute paths and full UNC paths work across workspace drives. Codex falls back to the editor runtime when no suitable Node.js is available, and other external clients use the editor runtime.

## [0.9.4] - 2026-11-22

### 采样与波形 / Sampling and waveforms

- 独立限速采样优先维持波形频率，侧栏专属变量在探针有空档时刷新。波形与侧栏同时采样时，自适应时钟按波形读计划选频，侧栏改动影响该计划时重新评估。采样周期保留小数毫秒，速率按有效新读数计算。
- Capped standalone sampling gives waveform reads priority and refreshes sidebar-only values in available probe time. With both active, clock tuning measures waveform reads and rechecks sidebar edits that change those reads. Sampling keeps fractional periods and measures the rate from fresh readings.

- 降低 Windows 采样 Worker 的等待开销。自动纵轴动画复用曲线和包络数据，拖动时只查询视口所需的极值，数据停止推进后停止重绘。
- Reduce sampling worker idle CPU on Windows. Reuse curves and envelopes during vertical-axis animation, limit range calculations to the viewport while dragging, and stop redrawing once the view settles.

- 原值模式下切换曲线显隐时，自动纵轴按当前可见曲线重新适配。
- In raw-value mode, the automatic Y axis refits when curve visibility changes.

### 变量与调试 / Variables and debugging

- 侧栏 ELF 变量列表和波形导入弹窗按嵌套树逐层展开结构体、数组和运行时对象，支持勾选分支批量添加成员或单独添加子分支，并在查看列表中按所选分支归组展示；嵌套运行时容器保留自身配方与类型名，移除和拖拽同步联动其子项。
- Expand structs, arrays, and runtime objects as nested member trees in the sidebar ELF picker and waveform import dialog, with branch selection, grouped branch watch cards, preserved nested runtime container recipes and types, and linked child removal and reordering.

- 变量选择器按页加载搜索结果和数组成员，观察卡片在展开时按需渲染成员，减少浏览大型 ELF 和容器时的等待。
- Load variable search results and array members in pages and render watch card members on expansion to improve responsiveness with large ELF files and containers.

- 修复跨编译单元的 DWARF 描述仅缺少模板参数记录时，同一 C++ 对象被判为类型歧义、成员无法展开的问题。实际布局或已知实参冲突仍会停用绑定。
- Fix rejected C++ member expansion when one DWARF description omits template parameter records for the same object across compilation units. Conflicting layouts or known arguments still block binding.

- 侧栏、波形和 Agent 按引用目标读取 C++ 引用，支持引用成员展开、只读段中的引用槽和多维数组引用。旧观察路径和展开状态会随观察列表恢复。
- Follow C++ references to their targets in the sidebar, waveforms and Agent, including nested references, reference slots in read-only ELF data, and multidimensional array references. Saved watch paths and expansion state carry over.

### 目标芯片 / MCU targets

- 增加 GD32F130/F150、F310/F330/F350 的目标配置、容量校验和自动识别。增加驱动已覆盖的 AT32 单 Bank 型号自动识别和完整 PID 显示。
- Add target configs, Flash capacity checks, and auto-detection for GD32F130/F150 and F310/F330/F350. Add auto-detection and full PID display for supported single-bank AT32 parts.

- 增加 GD32F101/F103、GD32F303 单 Bank 型号、APM32E103/E030 和 CH32F103 的目标配置与自动识别。新接入的单 Bank 目标在普通烧录和 GDB 下载前检查整份镜像的加载地址。
- Add target configs and auto-detection for single-bank GD32F101/F103 and GD32F303, APM32E103/E030, and CH32F103. The newly supported single-bank targets check every image load address before standalone programming or GDB download.

- 增加 GD32F303 1、2、3 MiB 双 Bank 目标和工程识别。普通烧录和 GDB 下载在擦除前校验两个 Bank 的镜像加载范围。
- Add target configs and project detection for dual-bank GD32F303 with 1, 2, or 3 MiB of Flash. Standalone programming and GDB downloads validate image ranges across both banks before erasing.

- 增加 1 MiB 版 AT32F403A/F407/F407A 和 F435/F437 的双 Bank 配置、工程识别和整镜像预检。
- Add dual-bank target configurations, project detection, and complete image validation for supported 1 MiB AT32F403A/F407/F407A and F435/F437 parts.

### 分发 / Distribution

- 稳定版发布流程将同一份经过校验的 VSIX 发布到 GitHub、VS Code Marketplace 和 Open VSX。
- The stable release workflow publishes the same verified VSIX to GitHub, VS Code Marketplace, and Open VSX.

## [0.9.3] - 2026-11-20

### 采样与波形 / Sampling and waveforms

- 独立 Cortex-M SWD 采样可在启动后自动验证并选择稳定的链路时钟，运行中遇到读取错误时可降速。设有帧率上限时优先选用能满足目标的较低时钟。绘图设置以 MHz 显示当前时钟，停止采样后可切换自适应或手动设置 1–20 MHz。两项时钟设置 `emberprobe.samplingAdapterSpeedKhz` 和 `emberprobe.adapterSpeedKhz` 均为 `0` 时启用自动选频。
- Standalone Cortex-M SWD sampling can tune the adapter clock at startup and step down after read errors. With a frame-rate cap, it favors lower clocks that meet the target. Waveform settings show the clock in MHz and let you switch to Auto or set 1–20 MHz manually while stopped. Automatic tuning applies when both `emberprobe.samplingAdapterSpeedKhz` and `emberprobe.adapterSpeedKhz` are `0`.

- 自动纵轴平滑跟随，纵轴按钮显示当前模式。冻结或停止采样时保留坐标范围，仍可缩放和拖动。放大后时间刻度显示到毫秒，绘图点数反映当前视口。
- Automatic Y-axis tracking is smoother, and the axis control shows the current mode. Freezing or stopping keeps the current axis ranges available for pan and zoom. Close zoom levels show millisecond ticks, and the point count reflects the current viewport.

- 绘图设置可直接导入波形背景 PNG 或切换显示，沿用已保存的图片和显示偏好。CSV 导出时间轴使用历史数据的实际起止时间，切换变量勾选时保留所选时间范围。
- Import a background PNG and toggle its visibility in waveform settings. Existing images and visibility preferences carry over. The CSV export timeline uses the recorded time bounds and keeps the selected range when variable selections change.

- 采样归档已满时，清空某个波形窗口的历史可回收其占用的空间，保留其他窗口的历史和冻结快照。
- When the sampling archive fills up, clearing an individual chart can reclaim its space while preserving other charts and frozen snapshots.

- scatter 采样只合并最多 4 字节的 RAM 间隙，减少无效传输。Agent 有限采样超过目标间隔时立即继续下一次读取。超时诊断包含请求进度和 OpenOCD 日志，有限采样报告已完成点数，持续采样可查询最近断开原因（`sampling.status.lastDisconnect`）。
- Scatter sampling coalesces RAM gaps of up to 4 bytes to reduce unnecessary transfers. Agent finite sampling continues immediately when a read exceeds the interval. Timeout diagnostics include request progress and OpenOCD logs. Finite captures report completed samples, and continuous sampling exposes the last disconnect via `sampling.status.lastDisconnect`.

### 变量与调试 / Variables and debugging

- 改进 C++ 引用解析。侧栏查看和动态写入可沿引用定位对象成员，正确区分对象的 `value` 字段与 `std::optional` 等类型的 `.value` 入口。
- Improve C++ reference resolution. Sidebar watches and dynamic writes follow references to object members and distinguish an object's `value` field from the `.value` accessor for types such as `std::optional`.

- 侧栏和 Agent 支持写入指针所指对象、链表节点和受支持容器的可写标量成员。写入前复核目标，写入后回读。侧栏动态卡片绑定添加时的地址和类型，绑定变化或采样失效时禁用卡片并取消待提交值。
- The sidebar and Agent can write mutable scalar members reached through pointers, linked lists or supported containers. Writes recheck the target and verify it by reading back. Dynamic sidebar cards retain the address and type sampled when added. Binding changes or stale samples disable editing and cancel pending values.

- 可从 ELF 列表单独添加 `std::variant` 的活动值进行查看，后续采样按当前成员解释。侧栏写入反馈区分未写入、已写入但尚未验证，以及回读验证后会话变化。
- Add a standalone watch for the active value of a `std::variant` from the ELF list. Later samples follow the active member. Sidebar feedback distinguishes skipped writes, writes still awaiting verification, and session changes after a verified write.

- 侧栏数据断点菜单按值变化、读取和访问三种触发方式显示勾选状态及条件编辑入口。取消勾选会禁用断点并保留条件。
- The sidebar data breakpoint menu shows a checkbox and condition editor for each trigger type: value change, read and access. Unchecking a trigger disables its breakpoint and preserves the condition.

- 首次启动或附加调试时即可将自动发现的 SVD 文件传给外部外设查看器。重复发现时复用已校验文件的元数据。
- Pass an automatically discovered SVD file to external Peripheral Viewers on the first debug launch or attach. Reuse validated file metadata on subsequent discovery runs.

### Agent 与 MCP / Agent and MCP

- 新增 MCP `probe_select`、Agent Bridge `probe.select` 和 `mcu-config --select-probe`。Agent 可按用户选择切换已连接的探针，工作区侧栏同步更新，后续会话使用新选择。
- Add MCP `probe_select`, Agent Bridge `probe.select` and `mcu-config --select-probe`. Agents can switch to the connected probe the user selects. The sidebar reflects the selection, which applies to future sessions in the workspace.

- 侧栏支持安装、升级和移除 WorkBuddy 的 EmberProbe MCP 配置。MCP 连通性检测可检查本地服务器启动情况和工具列表。
- Install, upgrade and remove the EmberProbe MCP configuration for WorkBuddy from the sidebar. The MCP connectivity check verifies local server startup and tool discovery.

### CubeMX

- CubeMX2 在侧栏列出 `.ioc2` 工程声明的固件包、所需版本和已安装版本。缺包时可打开 CubeMX2，在 Pack Manager 中补装后返回侧栏重新检查。传统 CubeMX 也会提示版本不匹配，并请求安装工程指定版本。
- The sidebar shows the firmware packs declared by a CubeMX2 `.ioc2` project along with required and installed versions. Open CubeMX2 to install missing packages in Pack Manager, then recheck from the sidebar. Legacy CubeMX also reports mismatches and requests the version specified by the project.

### 烧录与探针诊断 / Flashing and probe diagnostics

- Agent 烧录和校验使用扩展统一解析的 OpenOCD。Windows/Linux x64 默认使用内置版本及配套脚本，显式配置的外部路径优先。
- Agent flashing and verification use the extension's OpenOCD resolution. Windows/Linux x64 default to the bundled executable and scripts, with explicitly configured external paths taking precedence.

- 修复 STM32C5 烧录时 Flash loader 的初始化错误，更新 Windows/Linux 内置 OpenOCD 的目标脚本。遇到 Tcl 脚本异常时，保留首个错误并报告 `OPENOCD_SCRIPT_ERROR`。
- Fix Flash loader initialization when programming STM32C5 and update the target scripts in bundled Windows/Linux OpenOCD. Report the first Tcl script error as `OPENOCD_SCRIPT_ERROR`.

- CMSIS-DAP HID 和命令通信故障会报告 `PROBE_COMMUNICATION_FAILED`。明确的通信故障会结束采样会话，scatter 读取失败也会结束当次读取。初始化期间正常的 USB 清空超时仍可继续。
- Report CMSIS-DAP HID and command failures as `PROBE_COMMUNICATION_FAILED`. Explicit communication failures end the sampling session, and a scatter read failure ends the current read. Expected USB drain timeouts during initialization can continue.

- J-Link 驱动下拉在探针忙碌时禁用，切换期间也会占用该探针。独立 RTT 确认 OpenOCD 退出后才释放探针。侧栏后台只刷新 USB 设备列表，手动刷新才读取并显示目标内核型号。
- Disable the J-Link driver selector while the probe is busy and reserve the probe during switching. Standalone RTT releases its probe after confirming OpenOCD exit. The sidebar refreshes the USB inventory in the background, and a manual refresh reads and shows target core models.

## [0.9.2] - 2026-11-11

### MCP

- 新增工具：`debug_evaluate`（在暂停的原生会话中对无副作用的变量路径求值）、`memory_read`（读取 Code 与 SRAM 区最多 4096 字节，外设区改用 `peripherals_read`）、`target_control`（无调试会话时暂停、继续或复位目标）、`variables_list`（搜索并分页列出 ELF 变量）、`watch_list` 与 `watch_remove`（查看和移除观察列表项）。Agent Bridge 新增对应方法 `debug.evaluate`、`memory.read`、`target.control`、`variables.list`、`watch.list`、`watch.remove`；skill 脚本尚未提供对应参数。
- New tools: `debug_evaluate` (evaluate a side-effect-free variable path in a paused native session), `memory_read` (read up to 4096 bytes from the Code and SRAM regions; use `peripherals_read` for peripherals), `target_control` (halt, resume or reset the target without a debug session), `variables_list` (search and page ELF variables), and `watch_list` / `watch_remove` (inspect and remove watch-list entries). The Agent Bridge adds the matching methods `debug.evaluate`, `memory.read`, `target.control`, `variables.list`, `watch.list` and `watch.remove`; skill scripts do not expose them yet.
- 变量与外设写入的确认弹窗逐项列出全部写入（此前最多显示 16 项，其余只给数量），寄存器所请求的字段也不再整体截断；`variables_export_csv` 新增 `outputPath`，把 CSV 写入工作区文件并只返回元数据，未指定时超过 32 KiB 的 CSV 不再内联；超长结果的文本改为缩短数组与字符串后的合法 JSON，不再在 JSON 中间截断；`variables_sample` 总时长限制为 25 分钟（`SAMPLE_DURATION_TOO_LONG`），避免客户端超时后仍占用探针。
- Approval messages for variable and peripheral writes now list every write (previously at most 16, the rest only counted) and no longer clip a register's requested fields as a whole; `variables_export_csv` adds `outputPath` to write the CSV into a workspace file and return only metadata, and without it a CSV larger than 32 KiB is no longer returned inline; oversized result text is now valid JSON with arrays and strings shortened instead of being cut mid-JSON; `variables_sample` is limited to 25 minutes in total (`SAMPLE_DURATION_TOO_LONG`) so a client timeout no longer leaves the probe busy.

### RTOS

- 修复固件缺少 `.ARM.attributes` 架构信息时 FreeRTOS 任务快照误报“需要 Cortex-M 目标”：GDB 此时显示的 `armv3m` 等名称不代表真实内核，现在统一按寄存器描述识别，Cortex-A/R 目标仍会被拒绝。
- Fix FreeRTOS task snapshots wrongly requiring a Cortex-M target for firmware without `.ARM.attributes` CPU information. Names such as `armv3m` that GDB shows in this case do not identify the core, so the target is now recognized from its register description; Cortex-A/R targets are still rejected.

### RTT 日志 / RTT logging

- 新增 SEGGER RTT 日志：侧栏“RTT 日志”卡片和命令可启动、停止，J-Link 与 CMSIS-DAP 用法相同，调试或采样时也能查看。输出显示在底部面板的“RTT 终端”标签页中，每个 up 通道一个标签，用法同调试控制台：在独立的输入框回车把一行发送到同号 down 通道，标签页停止后保留，可选主机时间戳，可保存为按大小轮转的日志文件。控制块从设置的地址、ELF `_SEGGER_RTT` 或 RAM 范围定位。只支持单核目标，外部 GDB Server 模式下不可用。
- RTT 通道可以选择 `text`、`raw`、`hex` 显示格式和文本编码（UTF-8、GBK、GB18030、Big5、Shift-JIS、EUC-KR、Latin-1），也可以把输入发往不同编号的 down 通道。通道 0 支持 SEGGER 虚拟终端，非 0 终端的行带 `[Tn]` 前缀。
- 新增按键直发的 raw 输入和可选行尾，新增保存原始字节的 `rtt.bin` 日志；新增 `rtt.autoStart`，调试或采样开始时自动附加 RTT，不单独占用探针。
- 新增 `mcu-rtt` skill 和 MCP 工具 `rtt_status`、`rtt_read`、`rtt_control`、`rtt_write`，Agent 可以启动、停止 RTT、按游标读取日志，并在用户确认发送内容后向固件发送一行文本或原始字节（可记住 24 小时，范围为同一通道和同一固件）。Agent 发送的文本在 RTT 终端中以 `[Agent]` 标记回显；`permission_get`/`permission_reset` 新增 `rtt`。
- Add SEGGER RTT logging: the sidebar's RTT Log card and commands start and stop it, J-Link and CMSIS-DAP work the same way, and it runs alongside debugging or sampling. Output appears in an RTT Terminal tab in the bottom panel with one tab per up channel; like the Debug Console, Enter in its separate input box sends a line to the matching down channel, and the tab stays after RTT stops, and host timestamps and size-rotated log files are optional. The control block is located from a configured address, the ELF `_SEGGER_RTT` symbol or a RAM range. Single-core targets only; unavailable with an external GDB server.
- RTT channels can choose a `text`, `raw` or `hex` display format and a text encoding (UTF-8, GBK, GB18030, Big5, Shift-JIS, EUC-KR, Latin-1), and can send input to a differently numbered down channel. Channel 0 follows SEGGER virtual terminals and prefixes lines from other terminals with `[Tn]`.
- Add raw keystroke input, selectable line endings and a byte-exact `rtt.bin` log, plus `rtt.autoStart`, which attaches RTT when debugging or sampling starts and never opens the probe for it alone.
- Add the `mcu-rtt` skill and the MCP tools `rtt_status`, `rtt_read`, `rtt_control` and `rtt_write`, so Agents can start and stop RTT, read its output through a cursor, and send a line of text or raw bytes to the firmware once the user approves the exact input (rememberable for 24 hours for one channel of one firmware build). Text an Agent sends is echoed in the RTT terminal marked `[Agent]`; `permission_get`/`permission_reset` add `rtt`.

### 数据断点 / Data breakpoints

- 侧边栏查看列表新增变量右键菜单，可添加值变化、读取、访问数据断点，启停、编辑条件及删除，并显示状态标记。运行中可先暂停再设置；移除查看项时清理其侧栏断点，运行中的目标清理后自动继续运行。侧栏断点与 VS Code 原生断点分别管理、互不覆盖，仅当前内置调试会话有效。
- Add a variable context menu to the sidebar watch list for creating value-change, read and access data breakpoints, enabling/disabling, editing conditions and deleting them, with inline status marks. Pause running targets before configuration and clean up sidebar watchpoints when their watch entries are removed, resuming a running target afterwards. Sidebar and native VS Code breakpoints are managed separately without replacing each other, within the current built-in debug session.
- 内置调试器接入 VS Code 原生数据断点：在变量或成员上右键设置值变化、读取或访问断点，在断点列表中启停、删除及设置条件；命中时显示数据断点原因及 GDB 提供的旧值、新值。
- 支持地址明确、自然对齐的 1/2/4 字节存储，仅使用硬件监视点；资源不足和不支持的对象明确报错。监视固定地址，仅当前调试会话有效，见 `docs/guide/flash-debug.md`。
- Agent 可通过 MCP 工具 `debug_breakpoints_update`（`type: "data"`）和 `mcu-debug-control` skill（`--data`、`--id`、`--access`）在暂停的内置调试会话中添加、启停和删除数据断点，与侧栏数据断点共用一组；`debug_breakpoints_list` 在 `dataBreakpoints` 中列出它们，`debug_status` 在数据断点命中时给出 `stop.description`/`stop.text`。
- Agents can add, enable, disable and remove data breakpoints in a paused built-in debug session through the MCP tool `debug_breakpoints_update` (`type: "data"`) and the `mcu-debug-control` skill (`--data`, `--id`, `--access`); they share the sidebar's data breakpoints. `debug_breakpoints_list` lists them under `dataBreakpoints`, and `debug_status` reports `stop.description`/`stop.text` when one is hit.
- Add native VS Code data breakpoints to the built-in debugger: right-click a variable or member to break on value changes, reads or accesses; manage enablement, removal and conditions in the Breakpoints view. Stops identify data breakpoints and include old/new values when GDB supplies them.
- Watch confirmed, naturally aligned 1/2/4-byte storage using hardware watchpoints only, with explicit unsupported-object and resource errors. Watchpoints track fixed addresses within the current debug session; see `docs/guide/flash-debug.md`.
- 提前拒绝同一地址上不兼容的硬件监视点；恢复执行失败时同步真实暂停状态，避免调试界面停留在运行中。
- Reject incompatible hardware watchpoints at the same address before resuming, and report the actual paused state when execution cannot resume.

### 界面与日志保存 / Interface and log saving

- RTT 保存日志改为选择具体文件，默认文件名带时间戳，记住上次目录；悬停保存按钮可查看当前文件路径。
- 更新 README 与官网首图，补充官网 RTT 终端演示，并调整首页布局与截图透视。
- Save RTT logs to a chosen file with a timestamped default name and the last-used directory; the save button tooltip shows the current file path.
- Refresh the README and website overview screenshots, add an RTT terminal demo, and refine the homepage layout and screenshot perspective.

### CubeMX

- CubeMX/CubeMX2 写回途中扩展宿主崩溃时遗留在项目里的 `.emberprobe-cubemx-write-*` 临时文件，现在会在下一次生成或深度检查开始时删除（只删除 10 分钟前的），并在生成结果的 `warnings` 中说明。
- Writeback temporaries (`.emberprobe-cubemx-write-*`) left in the project by an extension host crash during a CubeMX/CubeMX2 writeback are now removed when the next generation or deep check starts (only those older than 10 minutes) and reported in the generation result's `warnings`.

## [0.9.1] - 2026-11-05

### 查看列表 / Watch list

- 侧边栏查看列表的结构体、数组与运行时对象仅在展开时采样：折叠的树及其内部的变量不再占用读取，也不再显示上一次的数值；展开后恢复采样。全部折叠时保持探针连接并提示展开变量，波形窗口仍按自身列表采样。
- Sample structs, arrays and runtime objects in the sidebar watch list only while expanded: a closed tree and the variables inside it cost no reads and no longer show their last values, and expanding one resumes sampling. With everything closed the probe connection stays open and a hint asks to expand a variable; waveform windows keep sampling their own lists.

### 外设寄存器 / Peripheral registers

- 采样连接时，侧边栏已展开的外设寄存器持续刷新，最高 20 Hz，寄存器很多时自动降速；刷新不打断点击和输入，变化的数值保持高亮约 1 秒。
- 相邻的同宽度外设寄存器合并为一条 OpenOCD 读取命令；SVD 文件未变化时不再重复读取和计算哈希，外设访问不再占用扩展主线程；采样与寄存器访问撞车时，在访问结束后立即补采，不再整周期跳过。
- While sampling is connected, open peripheral registers in the sidebar refresh continuously at up to 20 Hz, slowing down with very many registers; refreshing does not interrupt clicks or edits, and changed values stay highlighted for about a second.
- Read adjacent peripheral registers of one width with a single OpenOCD command, and stop re-reading and re-hashing an unchanged SVD file, which kept the extension host busy during peripheral access. A sampling tick that collides with a register access now runs as soon as the access ends instead of skipping a whole interval.

### 侧边栏 / Sidebar

- Agent 配置卡片标题右侧增加“可选”标记，所有“可选”标记统一为圆角矩形；MCP 服务器改为可折叠的下拉栏。
- Add an "Optional" tag to the Agent Configuration card, draw all "Optional" tags as rounded rectangles, and move the MCP server list into a collapsible dropdown.

### MCP 工具 / MCP tools

- `variables_sample` 的间隔改为从本次采样开始算起，读取耗时不再叠加到间隔上；工具说明补充外设访问的采样前置条件和 `sampling_control` 间隔的含义。
- Measure the `variables_sample` interval from sample start to sample start so read time no longer stretches it. Tool descriptions now state the sampling prerequisite for peripheral access and what the `sampling_control` interval controls.

### 外设访问 / Peripheral access

- 未调试时，外设寄存器读写必须复用已开启并连接成功的采样会话，不再临时连接探针；停止或更换采样连接会使旧请求失效。同步侧栏提示和控件状态，保留调试运行及暂停下的访问。
- Require an active sampling connection for peripheral register reads and writes outside debugging, and remove temporary probe connections for these operations. Invalidate requests when sampling stops or reconnects, update sidebar hints and controls, and retain running/paused debug access.

### 烧录行为 / Flash programming

- 撤回固件相同时跳过烧录的优化：侧栏下载、Agent 烧录及内置调试器默认 launch 即使固件相同也正常擦写、校验并复位；保留烧录时钟提速及失败后降速重试。见 `docs/design/flash-and-debug.md`。
- Remove the identical-firmware download shortcut: sidebar downloads, Agent flashing and the built-in debugger's default launch now program and reset even when the image already matches. Keep programming-clock boosts and the slow retry on failure. See `docs/design/flash-and-debug.md`.

### 设置整理 / Settings cleanup

- 移除 `memory.regionKinds` 和 `mcp.toolsets` 设置：内存区域按名称自动分类；MCP 固定暴露全部工具和工作流提示（包括 CubeMX），旧 `EMBERPROBE_MCP_TOOLSETS` 环境变量不再生效。
- Remove `memory.regionKinds` and `mcp.toolsets`: classify memory regions automatically by name and always expose all MCP tools and workflow prompts, including CubeMX. Ignore the legacy `EMBERPROBE_MCP_TOOLSETS` environment variable.

- VS Code 设置缩减为 21 项，归入工具与路径、连接与调试、采样与波形、实验功能 4 个大类，全部提供中英双语描述。删除 `probeSerial`、
  `sampleIntervalMs`、`maxSamples`、`enablePrettyPrinting` 和 `prettyPrinterPath`；探针改由侧栏选择，
  采样与 C++ 显示统一使用频率和显示模式设置。见 docs/guide/settings.md。
- Organize 21 VS Code settings into four bilingual groups: Tools & Paths, Connection & Debugging,
  Sampling & Waveforms, and Experimental. Remove `probeSerial`,
  `sampleIntervalMs`, `maxSamples`, `enablePrettyPrinting` and `prettyPrinterPath`; select probes in the sidebar
  and use frequency/display-mode settings for sampling and C++ variables. See docs/guide/settings.md.

### 新增 / Added

- 波形变量右键菜单新增临时增益输入框和 ±0.1 按钮，支持零和负数；仅缩放当前波形图的侧栏与绘图读数，
  记录和 CSV 保留原值。各图独立，关闭波形图、重载或退出 IDE 后恢复为 1。
- Add temporary per-variable waveform gain with an input and ±0.1 buttons, including zero and negative values.
  Scale the current chart's sidebar and plotted readings while recording and exporting raw values. Charts are
  independent; closing the chart, reloading or exiting the IDE resets gains to 1.
- 增益输入框填满菜单调节行，三种曲线线型改为平铺按钮，可直接点击切换。
- Fill the gain control row with its input and present all three line styles as directly selectable buttons.

- Agent Skills 和 MCP 服务器移至与 MCU 配置并列的可折叠“Agent 配置”卡片，新增默认关闭的工作区
  “完全允许 Agent 操作”开关，对适用操作免除确认，保留身份、输入及固件一致性保护。
- Move Agent Skills and MCP installation into a peer Agent Configuration card with independent collapse state.
  Add an opt-in workspace full-access switch that skips applicable operation confirmations while retaining
  identity, input and firmware-consistency guards.

- “Agent 配置”卡片逐行列出各 MCP 客户端的状态，可在侧边栏直接安装、升级、移除或复制配置；GitHub Copilot 显示为默认安装，
  安装和升级不再弹出确认，移除仍需确认。
- List each MCP client's state in the Agent Configuration card, with install, upgrade, remove and copy actions in
  the sidebar. GitHub Copilot shows as built in. Installing and upgrading no longer ask first; removing still does.

- 开启 VS Code `editor.mouseWheelZoom` 后，EmberProbe 侧栏和波形图支持 Ctrl＋滚轮独立缩放（macOS 也支持
  Command＋滚轮），范围为 50%～200%，各页面分别保存比例；普通滚轮保留原有滚动及波形坐标轴缩放行为。
- Honor VS Code `editor.mouseWheelZoom` with independent Ctrl+wheel page zoom in the EmberProbe sidebar and waveform
  tabs (also Command+wheel on macOS). Each page retains its own 50–200% scale; ordinary wheel scrolling and waveform
  axis zoom keep their existing behavior.

- APM32F407 + J-Link/WinUSB 实板通过外设三态读取及 6 次同值写入；修复 xPack OpenOCD 仅提供公开内存命令
  时访问失败，以及后台发现 CubeMX 路径导致外设事务误失效的问题。仅验证 32 位同值写入，未测试实际改值。
- Validate three-state peripheral reads and six same-value writes on APM32F407 + J-Link/WinUSB. Discover public
  OpenOCD memory commands before access, and exclude unrelated CubeMX discovery from peripheral generations.
  Hardware acceptance covers 32-bit same-value writes only, without deliberately changing register values.

- 外设寄存器支持非调试、托管单核调试运行及调试暂停三种状态读写，访问本身不主动暂停、复位或恢复目标。
  运行中按 SVD 的 8/16/32 位宽访问；保留逐次写入确认和特殊寄存器限制，回读变化与写命令完成分开报告。
  64 位、多核共享组及外部服务器保留暂停访问；软件回归不代表实板验证。见 docs/guide/peripherals.md。
- Read/write SVD peripherals without a debug session, during managed single-core debugging or while paused,
  without halting/resetting/resuming for access. Running transfers use natural 8/16/32-bit widths, retain one-time
  write approval and special-register restrictions, and report readback separately from write completion.
  64-bit, shared-group and external-server access remains paused-only; see the board-specific acceptance record.
  See docs/guide/peripherals.md.
- 非调试状态下，外设视图只在点击寄存器、展开外设或刷新时读取，不再在打开或恢复视图时自动启动临时 OpenOCD；
  临时读取占用探针时的提示不再误报为 Agent 读取变量。调试状态变化后，侧栏仍显示写入已完成、回读不同或结果未知。
- Without debugging, the peripheral view reads only after a register click, peripheral expansion or refresh,
  instead of starting a temporary OpenOCD when it opens or restores. The busy message for that temporary read no
  longer blames an Agent variable read. The sidebar keeps showing completed, readback-different or unknown write
  outcomes after the debug state changes.
- 写入与回读完成后才发生的状态变化不再把成功写入报告为失败，改为附带 stateChangedAfterWrite；外设事务超时提示
  给出实际的 5 秒预算；运行中与非调试状态的侧栏只读写 8/16/32 位寄存器。
- A state change after every write and readback finished no longer turns a successful write into an error; the
  result adds stateChangedAfterWrite. Peripheral transaction timeouts name their actual 5 s budget, and the
  running/standalone sidebar only reads and writes 8/16/32-bit registers.
- Agent 可以「不复位调试」：`mcu-debug-control --start --attach`（MCP `debug_start` 的 `attach: true`）只暂停正在运行的
  固件，不复位、不下载，随后可用现有的调用栈、变量与 RTOS 检查卡死现场；结果附带 `firmwareConsistency`，ELF 与上次
  烧录的固件不一致时给出 `ELF_TARGET_MISMATCH` 警告。
- Agents can debug without reset: `mcu-debug-control --start --attach` (MCP `debug_start` with `attach: true`) halts
  the running firmware in place with no reset or download, so the existing stack, variable and RTOS inspection works
  on a hung target. The result carries `firmwareConsistency` and warns with `ELF_TARGET_MISMATCH` when the ELF
  differs from the last programmed firmware.
- 故障分析可诊断「没有 fault 但卡死」：结果新增 `execution`（线程/中断模式、由 IPSR 和向量表从 ELF 得出的中断处理函数，
  如 `UART7_IRQHandler` / `Default_Handler`，以及 PRIMASK/BASEPRI/FAULTMASK），目标原本运行时再间隔约 10 ms 采样 4 次
  PC，给出 `stall.verdict`（`tightLoop`、`sameFunction`、`progressing`、`unknown`）。采样期间短暂多次停核，结束后恢复运行。
- Fault analysis now diagnoses hangs without a fault: results add `execution` (thread or handler mode, the active
  handler named from IPSR and the vector table through the ELF, such as `UART7_IRQHandler` or `Default_Handler`, and
  PRIMASK/BASEPRI/FAULTMASK). When the target was running, PC is sampled four more times about 10 ms apart for a
  `stall.verdict` (`tightLoop`, `sameFunction`, `progressing`, `unknown`); the core is halted briefly for each sample
  and left running.
- `mcu-variables` 新增 `--snapshot-csv --output <文件>`：一次读取数组或结构体的当前值并写成 CSV（单个数组为每元素一行、
  每个成员一列的表格，其余为 `variable,path,type,value` 行），可直接用表格软件打开。
- `mcu-variables` adds `--snapshot-csv --output <file>`: one read of an array or structure's current values written as
  CSV (a single array becomes a table with one row per element and one column per member; anything else becomes
  `variable,path,type,value` rows), ready for a spreadsheet.
- Agent 支持 STM32CubeMX2（`.ioc2`）工程：按所选工程文件自动选择生成器（`.ioc` 用 CubeMX，`.ioc2` 用 CubeMX2）。
  新增只读 `cubemx_query`（`mcu-cubemx --query`），`cubemx_prepare` 可在暂存副本上执行白名单内的 CubeMX2 CLI 配置命令
  （外设、引脚、时钟、NVIC、DMA 等），确认后以 `candidateHash` 生成代码，沿用基线漂移检查、写回备份、清单与
  `--check`。`main.c` 等用户文件存在时保持不变；EmberProbe 自启独立的 CubeMX2 后台，不接管用户打开的窗口，
  不下载 pack。已在 Windows 上用 CubeMX2 1.2.0 与 STM32C593RET6 实测生成；Linux 与生成工程的编译未验证。
- Agents support STM32CubeMX2 (`.ioc2`) projects: the selected project file chooses the generator (`.ioc` uses
  CubeMX, `.ioc2` uses CubeMX2). The new read-only `cubemx_query` (`mcu-cubemx --query`) runs CubeMX2 queries, and
  `cubemx_prepare` applies allowlisted CubeMX2 CLI configuration commands (peripherals, pins, clock, NVIC, DMA and
  more) to a staged copy; generation after confirmation uses the returned `candidateHash` and keeps the baseline
  drift check, writeback backup, manifest and `--check`. Existing user files such as `main.c` are kept. EmberProbe
  starts its own CubeMX2 backend, never takes over a CubeMX2 window the user has open, and never downloads packs.
  Generation was verified on Windows with CubeMX2 1.2.0 and an STM32C593RET6 project; Linux and building the
  generated project are unverified.

### 优化 / Improved

- MCP 客户端配置不再写入 `EMBERPROBE_WORKSPACE`，也不再写入项目级配置：用户级条目由所有工程共用，按 Agent 的
  MCP roots 或工作目录定位窗口，多个工作区可同时使用。此前写入的绑定会让其他工程静默连到被绑定的窗口，升级时移除。
- Stop writing `EMBERPROBE_WORKSPACE` and project-level files when configuring MCP clients. The user-level entry
  serves every project and finds the window from the Agent's MCP roots or working directory, so several workspaces
  can work at once. A binding from an earlier release sent other projects to the bound window; upgrading removes it.
- CubeMX 和 CubeMX2 路径统一放到 VS Code 用户设置，在本机所有工作区共享，移除侧栏路径入口；CubeMX2 优先通过 ST 官方安装登记和 Cube CLI 只读解析检测，目录、PATH 与 Windows 快捷方式作为兜底。保留已有配置，原有 CubeMX 生成流程继续使用独立路径。
- Move CubeMX and CubeMX2 paths to machine-wide VS Code User settings and remove their sidebar entries. CubeMX2 discovery prefers ST's official bundle registration and read-only Cube CLI resolution, with directory, PATH and Windows shortcut fallbacks. Preserve saved paths and the existing CubeMX generation flow.

- MCP 安装新增原生配置自动合并：DSH 自动写入 Web/Desktop 和已初始化的 Headless/ACP profile，不再要求另存 patch；Claude、Codex、Gemini CLI、OpenCode 和 Antigravity 均可在预览路径后直接写入，不依赖客户端 CLI。保留其他设置、注释和自定义字段，支持环境路径覆盖、并发变更检测、锁、原子替换及 DSH 多文件失败回滚；Cursor 保持 API/安装链接，复制配置作为可选或失败回退。见 `docs/guide/agent/mcp.md`。
- MCP installation now merges native configuration automatically: DSH updates Web/Desktop and initialized Headless/ACP profiles without a separate patch file; Claude, Codex, Gemini CLI, OpenCode and Antigravity write directly after a path preview, without requiring a client CLI. Preserves unrelated settings, comments and custom fields, with path overrides, change detection, locks, atomic replacement and DSH multi-file rollback. Cursor keeps its API/install link; configuration export remains available as an option or failure fallback. See `docs/guide/agent/mcp.md`.

- 内存占用自动查找链接脚本时，只采用内存区域能放下当前 ELF 所有节（含装载映像）的 .ld；工作区中只有一个匹配脚本时自动选用，没有匹配时提示选择，不再用不相干的脚本计算容量和占比。手动选择的脚本不匹配时仍会使用，并给出提示。
- Memory usage now only auto-selects a linker script whose regions hold every section of the current ELF, including load images. A single matching script is used even when others exist; when none match, the view asks for the right one instead of computing capacities from an unrelated script. A manually chosen script that does not match is still used, with a warning.

### 文档 / Documentation

- 按读者重组 `docs/`：用户指南汇总为 `docs/guide/` 下的 7 篇中文文档，设计说明和历史记录单独存放。
- Reorganize `docs/` by reader: user guides are consolidated into seven Chinese pages under `docs/guide/`, while design notes and records live apart.

## [0.9.0] - 2026-10-29

### 新增 / Added

- 内置 OpenOCD 新增实验性 STM32C5（C531/C532/C542/C551/C552/C562/C591/C593/C5A3）支持：合入 ST 尚在上游评审中的 `stldr` Flash 驱动与 `stm32c5x.cfg`，并内置 ST `stm32c5xx-dfp` 2.1.0 的三个 Flash 加载器（BSD-3-Clause），按 DEV_ID 自动选用，运行时不联网下载。仅支持擦写与读取 Flash，不含选项字节/RDP 命令；尚未经实板验证。见 `docs/OPENOCD-TARGETS.md`。
- The bundled OpenOCD adds experimental STM32C5 support (C531/C532/C542/C551/C552/C562/C591/C593/C5A3): STMicroelectronics' `stldr` flash driver and `stm32c5x.cfg`, still under upstream review, plus the three flash loaders from ST's `stm32c5xx-dfp` 2.1.0 (BSD-3-Clause), chosen by DEV_ID and never downloaded at run time. Only flash erase, programming and reads are supported, without option-byte or RDP commands; not yet verified on hardware. See `docs/OPENOCD-TARGETS.md`.
- MCP 客户端安装菜单新增 Antigravity 和 DeepSeek Harness (DSH)：分别复制专用 JSON 与可通过 `--patch` 加载的 YAML 配置，显式设置当前主工作区与 30 分钟客户端调用超时，复用稳定启动器、Bridge 鉴权及现有敏感操作确认。DSH 使用官方 `@deepseek-ai/dsh-mcp-client`；客户端交互尚待实测。见 `docs/MCP.md`。
- Add Antigravity and DeepSeek Harness (DSH) to the MCP client installer: copy dedicated JSON or a loadable YAML patch with the current primary workspace and a 30-minute client call timeout, reusing the stable launcher, Bridge authentication and existing sensitive-operation confirmation. DSH uses the official `@deepseek-ai/dsh-mcp-client`; interactive client validation is still pending. See `docs/MCP.md`.

- 侧栏“选择调试器”下方新增“已连接调试器”一行，无论选择了哪个接口脚本，都列出所有已连接的调试器，并标出下一次操作将使用的设备；同类型多台且无可靠序列号、无法区分的设备列出但不可选，并说明原因。点选设备即保存为工作区所选探针，选择不同类型的设备时“选择调试器”同时改为该类型的默认脚本；“自动”忘记已保存的设备并进入自动模式：每次操作在 `init` 后核对目标芯片（CPUID、IDCODE、UID），与记录不符时不执行，同类型多台时按目标芯片选用；已保存设备拔出后显示为“未连接”，不会改用其他设备。探针只在此列表中选择：操作无法确定探针或所选设备已拔出时展开此列表，不再弹出 VS Code 选择框；自动检测到多种调试器时同样在此选择。设置了 `emberprobe.probeSerial` 或接口脚本自行选择设备时只显示结果。Windows 下 J-Link 的 WinUSB/SEGGER 驱动下拉从“选择调试器”移到每台 J-Link 的卡片上，无需先选中即可逐台切换驱动，自动模式下也可；自动模式因 SEGGER 驱动无法读取目标芯片时报告驱动不支持，不再要求点选；无法自动切换的 J-Link 显示“驱动需手动处理”及原因；列出使用 SEGGER 驱动的 J-Link 或在此选择 SEGGER 不再弹出通知，只有被驱动阻止的操作才提醒。列表在侧栏可见时轮询，连续无变化后放慢，也可手动刷新；手动刷新时同时读取每台可打开探针所连接的芯片，在序列号之后显示其内核型号，被占用的探针不显示。选择其他类型的设备时“选择调试器”原地更新，侧栏不再闪烁。Agent 的 `probe.list` 用 `selected: true` 标出同一设备。见 `docs/JLINK-COMPATIBILITY.md`。
- A **Connected probe** row below **Select debugger** lists every connected debug probe whatever interface script is selected and marks the device the next operation uses; devices that cannot be told apart (several of one type without a reliable serial) are listed but disabled, with the reason. Clicking a device saves it as the workspace's selected probe, and a device of another type also switches **Select debugger** to that type's default script; **Auto** forgets the saved device and enters automatic mode, which checks the target chip (CPUID, IDCODE, UID) right after `init` and skips an operation whose chip differs from the recorded one, and which tells several probes of one type apart by their chip; an unplugged saved device is shown as not connected and never replaced. Probes are only picked in this list: an operation that cannot choose a probe, or whose saved device is unplugged, opens it instead of a VS Code picker, as does auto-detect finding several probe types. With `emberprobe.probeSerial` set, or an interface script that selects its own device, the row only shows the result. On Windows the J-Link WinUSB/SEGGER dropdown moves from **Select debugger** onto every J-Link card, so each J-Link's driver is switched without selecting it, also in automatic mode; when automatic mode cannot read the target chip because of the SEGGER driver, it reports the driver error instead of asking for a pick; a J-Link that cannot be switched automatically shows a manual-driver badge with the reason; listing a J-Link on the SEGGER driver, or choosing SEGGER there, no longer notifies, and only an operation the driver blocks does. The list polls while the sidebar is visible, slows down when nothing changes, and can be refreshed by hand; a manual refresh also reads the chip connected to every probe it can open and shows its core after the serial, except on a probe in use. Choosing a device of another type updates **Select debugger** in place, so the sidebar no longer flickers. The Agent's `probe.list` marks the same device with `selected: true`. See `docs/JLINK-COMPATIBILITY.md`.

- 波形图数值栏的变量右键菜单（或 Shift+F10）新增“进制”：DEC、HEX、BIN 只改变该变量在当前波形窗口的显示值与悬停读数，小数按数值换算（如 `1.5` 显示为 `0x1.8`），64 位整数保留精确文本；HEX/BIN 下枚举显示为数值，DEC 保留枚举名。选择随窗口状态保存，移除变量时清除；采样、绘图坐标、曲线样式与 CSV 导出不变。菜单同时按类型、进制、样式与操作分组。见 `docs/WAVEFORM-PANELS.md`。
- The waveform value pane's variable context menu (right-click or Shift+F10) adds **Base**: DEC, HEX and BIN change only that variable's displayed value and hover reading in the current waveform panel. Fractions convert numerically (`1.5` shows as `0x1.8`), 64-bit integers keep their exact text, and enums show as numbers in HEX/BIN while DEC keeps their labels. The choice is saved with the panel state and cleared when the variable is removed; sampling, plotted coordinates, curve styles and CSV export are unchanged. The menu now groups type, base, style and actions. See `docs/WAVEFORM-PANELS.md`.

### 优化 / Improved

- 扩展宿主繁忙（如其他扩展执行 CMake 配置）时，采样 Worker 继续按时钟读取并在本地缓冲，宿主恢复后按分片补交，不再降速或要求重新开始采样；缓冲超过 16 MiB / 4096 批 / 30 秒时丢弃最早数据并在波形中断开。磁盘归档繁忙只暂停交付（4 MiB 暂停、1 MiB 恢复），不再丢弃已采样本；暂停后恢复不再回到 100 ms 预热。速率提示新增宿主阻塞、积压与丢弃统计。
- While the extension host is busy (for example another extension running a CMake configure), the sampling Worker keeps reading on its clock, buffers locally and delivers bounded chunks once the host recovers, instead of slowing down or requiring a restart; beyond 16 MiB / 4096 batches / 30 s the oldest samples are dropped and the waveform shows a gap. A busy disk archive now only holds delivery (pause at 4 MiB, resume at 1 MiB) without discarding acquired samples, and resuming after a pause no longer restarts the 100 ms warm-up. The rate tooltip adds host stall, backlog and dropped statistics.

- Windows 上 GDB 预热在激活、选择 ELF、授予工作区信任及修改工具链设置后立即开始，并按与正式启动相同的顺序查找 GDB（必要时刷新系统 PATH），避免预热另一份 GDB；托管调试在停止采样、占用探针前等候剩余预热，`performanceTrace` 新增 `startup.warmup` 阶段与不含路径的 `gdbWarmup` 状态。暂停时写变量期间请求的读取计划刷新改为在写入后执行，不再中断写入。见 `docs/FLASH-PERFORMANCE.md`。
- On Windows, GDB warm-up now starts right after activation, ELF selection, granting workspace trust and toolchain setting changes, resolving GDB in the same order as a real launch (refreshing the system PATH when needed) so it never warms a different GDB. A managed launch waits for any remaining warm-up before stopping sampling or acquiring the probe, and `performanceTrace` adds a `startup.warmup` phase and a path-free `gdbWarmup` state. A read-plan refresh requested during a paused variable write now runs after the write instead of aborting it. See `docs/FLASH-PERFORMANCE.md`.

- 调试工具链按用户配置、记住的目录、PATH、已有 ST 工具链的顺序查找，最后才提示选择目录；支持常见 ST bundles、CubeCLT 和 CubeIDE 安装布局，以及独立 GDB 工具包。见 `docs/DEBUG-TOOLCHAIN.md`。
- Debug tool lookup now checks user configuration, the remembered directory, PATH, and installed ST toolchains before prompting for a directory. Discovery supports common ST bundle, CubeCLT and CubeIDE layouts, including separate GDB bundles. See `docs/DEBUG-TOOLCHAIN.md`.

- 波形图的 ELF 诊断与运行提示统一移入导入变量弹窗；移除波形工具栏的语言切换按钮，绘图设置按钮保留普通边框、取消强调色高亮，使用清晰的 VS Code 齿轮图标并保留键盘焦点提示。
- Waveform ELF diagnostics and operation notices now appear in the variable import dialog. Removed the waveform toolbar's language toggle and kept a neutral border on chart settings without accent highlighting, using a clear VS Code gear icon and preserving keyboard focus feedback.

- 工作区探针选择改为单一记录：用户在列表中点选的探针写入按本机保存的工作区记录（`mcu.selectedProbe`），同时记录设备类型、USB 设备 ID 和来源，不写入可能被提交的 `.vscode/settings.json`；在该探针上操作成功不会把它改为普通成功记录。未点选时不记录探针，只记录自动模式校验过的目标芯片或接口脚本。解析顺序统一为 `emberprobe.probeSerial` 设置 → 接口脚本中的序列号 → 工作区所选探针 → 唯一已连接探针，预检、J-Link 驱动切换与 Agent 使用同一结果；`config.get` 新增 `selectedProbe`。旧版本记录的是最近一次连接的探针，读取时忽略其序列号，工作区从自动模式开始，不再提示“上次使用的探针未连接”；同时保留旧格式副本供旧版本和已安装的 skill 读取。J-Link 驱动状态检查改为扫描全部类型的已连接探针。
- The workspace probe selection is now one record: the probe a user picks from the list is stored in a per-machine workspace record (`mcu.selectedProbe`) with the probe type, USB device ID and source, never in `.vscode/settings.json`, which may be committed, and a successful operation on it keeps it the user's pick. Without a pick no probe is stored, only the target chip automatic mode verified or the interface script. Resolution is uniformly the `emberprobe.probeSerial` setting, then a serial in the interface script, then the workspace's selected probe, then a unique connected probe, and preflight, J-Link driver switching and the Agent share the result; `config.get` adds `selectedProbe`. Records of older releases named the probe that last connected; they are read without its serial, so those workspaces start in automatic mode and no longer report the previously used probe as missing. A legacy-format copy is kept for older releases and installed skills. The J-Link driver check now scans connected probes of every type.

- Windows/Linux x64 默认使用内置 scatter 补丁版 OpenOCD，合并固定地址采样读取以减少 DAP flush；保留外部 OpenOCD 路径与不支持 scatter 时的普通读取回退。双平台资源、补丁、依赖和对应源码统一校验，完整源码作为 Release 附件提供。
- Windows/Linux x64 now default to bundled OpenOCD with the scatter patch, combining fixed-address sampling reads to reduce DAP flushes. Explicit external paths and ordinary-read fallback remain available. Both runtimes, patches, dependencies and corresponding sources are verified together; complete sources accompany the VSIX as a Release asset.

- 内置 OpenOCD 的校验结果在可执行文件大小与修改时间不变时复用，烧录、调试与实时查看启动不再每次额外运行 `openocd --version` 并重新计算压缩包 SHA-256。launch 配置的 `performanceTrace` 新增适配器启动前的扩展侧耗时（`startup`：工具链、OpenOCD 解析、停止采样、探针预检、OpenOCD 启动）以及从调试命令开始到入口断点的 `entryStop.sinceStartMs`。见 `docs/FLASH-PERFORMANCE.md`。
- The bundled OpenOCD verification is reused while the executable keeps its size and modification time, so flash, debug and live starts no longer run an extra `openocd --version` and rehash the archive each time. The launch configuration's `performanceTrace` now also reports the extension's phases before the adapter starts (`startup`: toolchain, OpenOCD resolution, sampling stop, probe preflight, OpenOCD start-up) and `entryStop.sinceStartMs` from the debug command to the entry breakpoint. See `docs/FLASH-PERFORMANCE.md`.

- 采样时间改为每轮读取的中点，精确到亚毫秒（原为读取前的整毫秒），同一轮变量共享同一时间；历史、二进制归档、CSV 与图表保留亚毫秒信息。固定 RAM 读取可在同一可写 ELF 节内扩至对齐 32 位字并再次合并，保持变量字节与调试预算。
- Each sampling cycle is stamped at the midpoint of its reads with sub-millisecond precision (previously whole milliseconds before reading); all variables of a cycle share that time, and history, binary archives, CSV and charts keep the sub-ms part. Fixed RAM reads can widen to aligned 32-bit words within one writable ELF section and merge again, preserving variable bytes and debug budgets.
- 新增独立采样链路时钟 `samplingAdapterSpeedKhz`（0 沿用通用时钟），修改后重连且写入授权绑定实际时钟；调试及烧录仍用通用设置。TCP 采样 RPC 超时延长至 5000 ms，仅独立 TCP 采样在 OpenOCD 支持 `poll_interval` 时把目标轮询调为 500 ms（随包版本尚不支持，保持默认）。
- Added standalone `samplingAdapterSpeedKhz` (0 inherits the general clock), reconnecting on changes and binding writes to the effective clock; debug and flash retain the general setting. TCP sampling RPCs allow 5000 ms; only standalone TCP sampling sets 500 ms target polling where OpenOCD provides `poll_interval` (the bundled build does not yet, so it keeps the default).

- 采样 Tcl 连接先自测无回显响应，通过后独立与托管调试均省去逐字符回显，调试模式同时省去响应临时文件；不兼容或日志验证不足时安全回退。固定地址读取合并同一可写 ELF 节内不超过 32 字节的间隙，保持变量内容与调试预算不变。
- Sampling Tcl connections self-test no-echo replies before acquisition; compatible standalone and managed debug sessions avoid per-character echo, and debug sessions also avoid response files, with legacy fallback when compatibility or log verification is insufficient. Fixed reads merge gaps up to 32 bytes within one writable allocated ELF section while preserving variable data and debug budgets.
- 独立采样自适应调度改用平均周期耗时 / 85% 占用率，调试模式保持 P95 / 40%；波形与侧栏截止时间保持相位，侧栏可提前搭乘波形读取，减少抖动链路降速与额外读取。见 `docs/UNLIMITED-SAMPLING.md`、`docs/LAYERED-SAMPLING.md`。
- Standalone adaptive scheduling uses mean cycle duration at 85% duty; debug keeps P95 at 40%. Phase-locked graph/sidebar deadlines and early sidebar piggy-back reduce slowdown on jittery links and unnecessary read cycles. See `docs/UNLIMITED-SAMPLING.md` and `docs/LAYERED-SAMPLING.md`.
- 使用 scatter 补丁版 OpenOCD 时，运行中采样的指针目标与 STL 容器不再每读一块就往返一次：每个对象按上一轮实际读取的地址用一次请求预读，再从中取值，只有对象移动后缺少的块才单独读取；结束时对描述字的一致性复查也合并为一次请求。稳定时每个对象每轮约 2 次往返（原为读取块数加描述字数），在 HID 探针上收益最明显。预读计入原有每轮 4096 字节 / 32 次读取预算，对象移动导致预读作废且超出预算时，该轮不用预读重新读取一次；数据一致性检查不变，未使用补丁版 OpenOCD 时行为不变。
- With the scatter-patched OpenOCD, running samples of pointer targets and STL containers no longer make one round trip per block: each object prefetches, in one request, the addresses its previous cycle read and walks those, reading only blocks the plan lacks (after the object moved) one at a time, and the final descriptor consistency check is one request too. In steady state each object costs about two round trips per cycle instead of one per block and descriptor, which helps most on HID probes. Prefetches count against the existing 4096-byte / 32-read cycle budget; when a moved object makes the prefetch stale and the cycle exceeds the budget, the object is read once more without it. Consistency checks are unchanged, and nothing changes without the patched OpenOCD.
- 调试暂停时，侧栏与波形的变量快照读取更快：同一可写 RAM 节内相隔不超过 32 字节的变量合并为一次 DAP `readMemory`（原先只合并相接的变量），各读取组最多 4 个同时发出，结果顺序不变；任一读取失败后不再发出新的请求，恢复运行仍会取消快照。没有 ELF 节信息时只合并相接的变量。
- Paused variable snapshots for the sidebar and waveform read faster: variables up to 32 bytes apart within one writable RAM section share one DAP `readMemory` (previously only touching variables did), and up to four read groups are in flight at once with results kept in order; after a failed read no further request starts, and resuming still cancels the snapshot. Without ELF section information only touching variables merge.
- 内置调试器启动时若固件有变化，GDB 下载改用与侧栏烧录相同的提速时钟（ST-Link 24 MHz、J-Link 15 MHz、CMSIS-DAP 10 MHz 请求值，或 `emberprobe.adapterSpeedKhz`），条件同样是 Cortex-M + SWD 且 CPUID 读回一致；下载后用 `compare-sections` 校验一次，在第二次复位前恢复脚本时钟。提速下载失败或校验不一致时恢复脚本时钟、复位后重新下载一次。脚本时钟较低的目标（STM32F1 1 MHz、STM32H7 4 MHz）收益最大，擦除时间不变；`performanceTrace` 新增 `downloadClockKhz` 与 `speedFallback`。见 `docs/FLASH-PERFORMANCE.md`。
- When the built-in debugger launches with changed firmware, the GDB download now uses the sidebar's raised programming clock (requests of 24 MHz for ST-Link, 15 MHz for J-Link, 10 MHz for CMSIS-DAP, or `emberprobe.adapterSpeedKhz`) under the same conditions, Cortex-M over SWD with CPUID read back unchanged; the download is checked once with `compare-sections` and the script clock is restored before the second reset. A failed download or mismatch at the raised clock restores the script clock, resets and downloads once more. Targets whose scripts keep a low clock (STM32F1 1 MHz, STM32H7 4 MHz) gain most; erase time is unchanged. `performanceTrace` adds `downloadClockKhz` and `speedFallback`. See `docs/FLASH-PERFORMANCE.md`.

- 波形图新增“高频绘图优化”（默认开启，可在工具栏的“绘图设置”齿轮下拉中关闭）：变量高频抖动时，连续折返的像素列画成半透明 min/max 包络带，曲线改沿平滑走势绘制，实线、虚线、点线都不再被锯齿切碎；孤立尖峰、单调陡沿与平稳段仍按原包络精确绘制。
- Waveform charts add "High-frequency rendering" (on by default, toggled from the toolbar's **Chart settings** gear menu): runs of rapidly reversing pixel columns become a translucent min/max band and the curve follows a smoothed trend, so solid, dashed and dotted lines no longer shatter on jitter. Isolated spikes, monotonic steep edges and calm sections keep the exact envelope.

- 命令“复制 MCP 配置”改为“安装 MCP 服务器到客户端”：Claude Code / Codex 在显示命令并确认后调用各自的 `mcp add` CLI，Cursor 打开安装链接，其他客户端仍复制配置；找不到 CLI 或执行失败时把命令复制到剪贴板。EmberProbe 运行在 Cursor 中且已启用 Agent 访问时，通过 Cursor 扩展 API 自动注册 MCP 服务器。外部配置改用编辑器自带运行时的绝对路径（Windows 为 Electron 可执行文件，macOS/Linux 为包装脚本），不再要求 PATH 中有 Node.js；同时修正设置了工具集时 Claude Code 命令把服务器名当成环境变量的问题。见 `docs/MCP.md`。
- The "Copy MCP Configuration" command becomes "Install MCP Server into Client": Claude Code and Codex run their own `mcp add` CLI after the command is shown and confirmed, Cursor opens its install link, and other clients still copy the configuration; when the CLI is missing or fails, the command is copied to the clipboard. When EmberProbe runs in Cursor with Agent access enabled, the MCP server is registered automatically through Cursor's extension API. External configurations now use absolute paths to the editor's bundled runtime (the Electron executable on Windows, a wrapper script on macOS/Linux), so Node.js on PATH is no longer required; the Claude Code command no longer treats the server name as an environment variable when toolsets are set. See `docs/MCP.md`.

### 修复 / Fixed

- 修复 STM32C0 无法正常连接与识别：内置 OpenOCD 本已包含 C0 驱动，但 J-Link 在自动传输模式下对 `stm32c0x.cfg` 沿用脚本默认的 JTAG，而 C0 仅有 SWD；现在 C0（以及 U0、WBA）与其他已知 Cortex-M 一样自动使用 SWD。芯片信息与自动模式身份核对新增 C0（C011/C031/C051/C071/C091/C092）的 DEV_ID、Flash 容量与 UID 地址，C0 也加入备用目标列表。STM32C5 的 DEV_ID、内核与寄存器地址同步收录，`stm32c5` 工程自动选择 `stm32c5x.cfg`。`stm32c5x.cfg` 与 HLA 适配器（`stlink-hla.cfg`）组合会在启动前提示改用 `interface/stlink.cfg`。
- STM32C0 connections and identification now work: the bundled OpenOCD already supports C0 flash, but with transport `auto` a J-Link kept the script's JTAG default for `stm32c0x.cfg`, and C0 has SWD only. C0 (as well as U0 and WBA) now selects SWD like other known Cortex-M targets. Chip info and automatic-mode identity checks add the C0 (C011/C031/C051/C071/C091/C092) DEV_IDs, flash-size and UID addresses, and C0 joins the fallback target list. STM32C5 DEV_IDs, core and register addresses are added as well, and `stm32c5` projects select `stm32c5x.cfg`. Combining `stm32c5x.cfg` with an HLA adapter (`stlink-hla.cfg`) is reported before start-up with a hint to use `interface/stlink.cfg`.
- 修复 CubeMX 在启动进程前取消时遗留脚本文件，导致下一次调用报 `EEXIST`：已取消的调用不创建脚本，写入期间取消则等待清理后返回；增加确定性回归测试，修复 macOS CI 的偶发失败。
- Fix CubeMX cancellation before process startup leaving a script that makes the next call fail with `EEXIST`: pre-cancelled calls create no script, and cancellation during writing awaits cleanup. Add deterministic regression coverage for the intermittent macOS CI failure.

- 修复芯片暂停后仍无法查看超过 4096 字节的 C++ 结构体与类对象：此前只有普通固定布局变量会按块读取，带运行时布局的对象在暂停时仍受每周期 4096 字节 / 32 次读取的预算限制，成员较多的对象即使不到 4096 字节也会失败。现在暂停时每个运行时对象各自最多读取 64 KiB，展开的对象整体按 4096 字节分块预读后再取成员；运行中采样保持原预算，超出预算的对象在卡片上提示读取预算与暂停后可读取，不再误报“指针目标暂时无法读取”。
- Fix C++ structs and class objects over 4096 bytes staying unreadable after the target is paused: only plain fixed-layout variables were read in blocks, while objects with a runtime layout kept the per-cycle 4096-byte / 32-read budget even when paused, so objects with many members failed even below 4096 bytes. While paused, each runtime object may now read up to 64 KiB, and an opened object is prefetched whole in 4096-byte blocks before its members are read. Running sampling keeps its budget; an object over it now shows a read-budget notice saying it can be read after pausing, instead of the misleading "The pointer target cannot be read right now."
- 修复运行中展开成员较多的 C++ 对象时整卡报“超过读取预算”：对象本身远小于 4096 字节（如约 1 KiB、含十余个分组的结构体），但每个展开的分组各读一次，每个指针／容器描述字结束时再各复查一次，读取次数超过每周期 32 次。现在展开的成员覆盖对象大部分时整体只读一次，相邻（相距不超过 32 字节）的描述字合并为一次复查；预算与一致性检查不变，只展开少数分组时仍逐个读取。
- Fix running C++ objects with many expanded members failing as a whole with the read-budget notice: the object was far below 4096 bytes (such as a ~1 KiB struct with a dozen groups), but each expanded group was read separately and each pointer or container descriptor was re-checked separately at the end, which exceeded the 32 reads per cycle. An object whose expanded members cover most of it is now read once, and descriptors up to 32 bytes apart are re-checked in one read. Budgets and consistency checks are unchanged; with only a few groups expanded, each is still read on its own.
- 修复对象中只要有一个 STL 容器或成员无法读取，整个变量卡片就报 “Runtime object points outside verified ELF memory ranges” 而不显示任何成员：此前只有指针解引用失败会限定在该成员，容器存储、布局不支持等错误会终止整个对象。现在这类错误只标记出错的成员（容器从第一个元素起不可读时只在容器上提示一次），其余成员照常采样；目标状态变化仍使整次采样失败（读取预算与采样中途被改写的内容见下一条）。同时，运行时对象的指针目标范围加入链接脚本的堆栈区（`_end` 至 `_estack`）：newlib `_sbrk` 会把堆分配到 `._user_heap_stack` 节之外，STL 容器与 `new` 出的对象此前因此被判为不在 RAM 内。仅在两个符号存在、起点落在可写 RAM 节且区间内没有只读节时启用，不扩大监视与写入的地址范围。
- Fix a whole variable card failing with "Runtime object points outside verified ELF memory ranges" and showing no members when a single STL container or member could not be read: only pointer dereference failures stayed on their member, while container storage, unsupported layouts and similar errors ended the whole object. Such errors now mark only the failing member (a container unreadable from its first element is marked once), and the other members keep sampling; target state changes still fail the whole sample (read budgets and content rewritten mid-sample: see the next entry). Runtime pointer targets now also include the linker script's heap/stack region (`_end` to `_estack`): newlib `_sbrk` allocates past the `._user_heap_stack` section, so STL containers and objects created with `new` were treated as outside RAM. The region is used only when both symbols exist, it starts in a writable RAM section and contains no read-only section; watch and write address ranges are unchanged.
- 修复运行中观察 C++ 对象时卡片在“指针目标暂时无法读取”与正常成员树之间高频闪烁：固件每几毫秒改写的指针（如轮换的 `focus`）或容器头在一次采样中途变化，就会让整个对象失败；失败后下一轮又不用预读、逐块读取，读取窗口变长更容易再次失败，卡片每次切换都整体重建。现在采样结束时的一致性复查只把发生变化的指针或容器标记为“目标正在改写这部分内容”，其余成员照常显示，只有对象自身的描述字变化才使整次采样失败；失败后保留上一轮的预读计划。对象偶发整体失败（内容被改写、内存暂时不可读、本轮时间用尽）时，卡片在 1 秒内最多 3 次继续显示上一次一致的数据，被改写的成员同样显示上次的值，这些值变暗并标注“上次采样”，不计入波形与历史；其他错误或持续失败照常显示。同一批消息中同一变量只发送最新状态。侧栏的运行时对象改为只读取已展开的部分（与波形“仅采样展开部分”设置一致，关闭时整体读取），未展开的指针与分组展开后开始采样。显示节点预算由 256 提高到 1024，每个节点只计一次，并按剩余兄弟成员公平分配，全部展开的大对象（如 `g_superVariable`）不再在 `axes[i].speed`、`values`、`containers` 等成员上误报“类型达到布局展开预算”。运行中超过每周期 4096 字节 / 32 次读取预算时，不再让整个对象失败：已读到的成员照常显示，读不到的成员保留行但不显示数值，整张卡片只提示一次读取预算；对象一个成员都读不到时仍整体报错。
- Fix running C++ object cards flickering rapidly between "The pointer target cannot be read right now" and the normal member tree: a pointer or container header the firmware rewrites every few milliseconds (such as a rotating `focus`) changing mid-sample failed the whole object; the next cycle then dropped its prefetch and read block by block, so the longer read window failed again, and each switch rebuilt the whole card. The final consistency check now marks only the pointer or container that changed ("The target rewrote this part while it was read"), the other members keep their values, and only a change in the object's own descriptors fails the whole sample; a failed cycle keeps its prefetch plan. When the whole object misses transiently (content rewritten, memory briefly unreadable, cycle time used up), the card keeps showing the last consistent data for up to 3 misses within 1 second, and a rewritten member likewise keeps its last value; such values are dimmed, marked as last sampled, and kept out of charts and history. Other errors and longer failures show as before. A batch of webview messages carries only the latest state of each variable. Runtime objects in the sidebar now read only their opened parts (following the waveform's "sample expanded parts only" setting; off reads them whole), and closed pointers and groups start sampling when opened. The display node budget rises from 256 to 1024, counts each node once and shares what is left fairly among later siblings, so a large fully expanded object (such as `g_superVariable`) no longer reports the layout expansion budget on members such as `axes[i].speed`, `values` and `containers`. Running past the 4096-byte / 32-read cycle budget no longer fails the whole object: members read so far show as usual, members past the budget keep their rows without values, and the card shows one read-budget notice; an object none of whose members can be read still fails as a whole.

- 修复 Windows 下 SEGGER 驱动警告中点击“切换到 WinUSB”后直接报 “No uniquely selected supported J-Link is connected”、未弹出管理员授权：按钮原先按设置重新解析 J-Link，多台 J-Link、工作区记住的是另一台、或调试接口无法唯一识别时都会失败。现在按钮绑定被阻止操作所解析的那台设备；在列表中选择的探针会立即记为工作区探针，后续操作与侧栏驱动下拉使用同一台。接口未通过校验（型号不在列表、调试接口不唯一等）时不再提供注定失败的切换按钮，改为说明原因并把接口详情写入输出面板；无法确定 J-Link 的各种原因均有中文提示。见 `docs/JLINK-COMPATIBILITY.md`。
- Fix choosing **Switch to WinUSB** in the SEGGER driver warning on Windows failing immediately with "No uniquely selected supported J-Link is connected" and no administrator prompt: the button re-resolved the J-Link from settings, which failed with several J-Links, a different remembered J-Link, or a debug interface that could not be identified uniquely. The button now targets the device the blocked operation resolved; a probe picked from the list is remembered for the workspace at once, so later operations and the sidebar driver dropdown use the same device. When the interface is not verified (unlisted product, ambiguous debug interface and similar), the warning no longer offers a switch that cannot succeed; it states the reason and writes the interface details to the output panel. Each reason a J-Link cannot be determined has a localized message. See `docs/JLINK-COMPATIBILITY.md`.
- 修复 Windows 下更新 SEGGER J-Link 驱动后切换到 WinUSB 一直报 “The original SEGGER driver could not be backed up safely”：SEGGER 更新会发布新的 `oemNN.inf`，原先 helper 仍按旧备份记录校验。现在设备当前驱动已校验为 SEGGER jlink 且与备份不一致时，先把当前驱动导出到单独目录再原子替换备份与记录；导出后记录缺失的中断状态也能自动恢复，不再需要手动删除 `C:\ProgramData\EmberProbe\drivers`。见 `docs/JLINK-COMPATIBILITY.md`。
- Fix switching a J-Link to WinUSB on Windows failing with "The original SEGGER driver could not be backed up safely" after a SEGGER driver update: the update publishes a new `oemNN.inf` while the helper still checked the old backup record. When the current driver is a verified SEGGER jlink driver that differs from the backup, the helper now exports it to a separate folder and then replaces the backup and its record atomically; an interrupted backup whose export has no record is also recovered, so `C:\ProgramData\EmberProbe\drivers` no longer has to be deleted by hand. See `docs/JLINK-COMPATIBILITY.md`.
- 修复 FreeRTOS 任务面板把 GDB 报告为通用 `arm` / `armv7` 等名称的 Cortex-M 目标误判为不支持：通过当前会话的 M-profile 寄存器名称补充确认，保留小端、32 位及非 SMP 限制；架构诊断补充 GDB 实际返回的架构、字节序和指针大小。
- Fix the FreeRTOS task panel rejecting Cortex-M targets that GDB reports as generic `arm` / `armv7` and related names: verify M-profile register names in the current session while preserving little-endian, 32-bit and non-SMP restrictions; architecture diagnostics now include GDB's reported architecture, endianness and pointer size.
- 修复 MCP 服务器的确认与检查问题：`cubemx_execute` / `cubemx_start` 现在先通过 `cubemx.prepare` 获取计划并请求用户确认，不再直接失败；`cubemx_prepare` 不再把确认 ID 返回给 agent，避免绕过确认对话框。确认对话框列出变量与外设写入的目标、地址与新值，ELF 与 SVD 显示路径和 SHA-256，不再显示 `[object Object]`。`debug_inspect` 的 `frame` / `reference` 改为 Bridge 返回的字符串句柄，作用域与变量查看可以通过 MCP 使用；Bridge 对整数句柄返回 `DEBUG_INSPECTION_INVALID`。见 `docs/MCP.md`。
- Fix MCP server confirmation and inspection: `cubemx_execute` / `cubemx_start` now plan through `cubemx.prepare` and ask the user instead of failing, and `cubemx_prepare` no longer hands the confirmation ID to the agent, which could otherwise skip the approval dialog. Approval dialogs now list the targets, addresses and new values of variable and peripheral writes and show ELF and SVD paths with their SHA-256 instead of `[object Object]`. `debug_inspect` takes the Bridge's string `frame` / `reference` handles, so scopes and variables work over MCP; the Bridge rejects numeric handles with `DEBUG_INSPECTION_INVALID`. See `docs/MCP.md`.
- 修复两个 `variables.sample` 共用同一个实时采样或调试连接时，其中一个永远不返回的问题：两次采样间隔原先共用一个计时器，较短的等待会清掉另一个等待的计时器。
- Fix one of two concurrent `variables.sample` calls sharing a live-sampling or debug connection never returning: their sample intervals shared one timer, and the shorter wait cleared the other's.
- 修复启动内置调试器烧录 ELF 后不更新“上次烧录的固件”记录的问题。这个问题会导致误报 `ELF_TARGET_MISMATCH`、记住的写入权限失效，侧边栏写入也会弹出固件不一致提示。现在调试启动烧录 ELF，或用 `compare-sections` 确认目标已是该 ELF 时，都会更新记录。自定义 `loadFiles`，或启动期间 ELF 被重新编译，会清除记录（显示为 `unknown`），不会留下过时的 match。见 `docs/AGENT-TRUST-BOUNDARIES.md`。
- Fix a built-in debugger launch that programs the ELF not updating the last-flashed-firmware record. This caused false `ELF_TARGET_MISMATCH` warnings, made remembered write permissions stop applying, and made sidebar writes show the firmware mismatch prompt. The record now follows a launch that programs the ELF, or that confirms with `compare-sections` that the target already holds it. Custom `loadFiles`, or an ELF rebuilt during the launch, clear the record (it reports `unknown`) instead of leaving a stale match. See `docs/AGENT-TRUST-BOUNDARIES.md`.
- 修复扩展关闭期间到达的 Agent 调用可能在采样已停止后重新启动 OpenOCD 的问题：现在先停止 Agent Bridge，拒绝仍在传输中的调用（`EXTENSION_SHUTTING_DOWN`），且不再允许启动新的探针操作。
- Fix an Agent call arriving during extension shutdown possibly starting OpenOCD again after sampling had stopped: the Agent Bridge now stops first, calls still in transit are refused with `EXTENSION_SHUTTING_DOWN`, and no new probe operation can start.
- 修复 CubeMX MCP 工具（`cubemx_candidate`、`cubemx_prepare`、`cubemx_execute`、`cubemx_start`）按 MCP 服务器进程的工作目录解析相对路径的问题，现在与 Bridge 一致，按工作区解析。
- Fix the CubeMX MCP tools (`cubemx_candidate`, `cubemx_prepare`, `cubemx_execute`, `cubemx_start`) resolving relative paths against the MCP server process's working directory; they now resolve against the workspace, as the Bridge does.
- 修复在实时采样或暂停的调试会话上运行的 `variables.sample` 无法用 `sampling.stop` 停止的问题（例如 1000 次、60 秒间隔会持续约 16 小时）：现在 `sampling.stop` 和扩展关闭会立即结束这类采样，包括正在等待采样间隔的情况。
- Fix `sampling.stop` not ending a `variables.sample` running on a live-sampling connection or a paused debug session (for example 1000 samples at 60 s intervals ran for about 16 hours): `sampling.stop` and extension shutdown now end such samples at once, including during an interval wait.
- 修复调试暂停时在 VS Code 变量视图修改变量、或调试器发出 `invalidated` 事件后，EmberProbe 监视列表一直显示修改前的值直到下次停止的问题：现在成功写入后会重新读取暂停快照。
- Fix the EmberProbe watch keeping the pre-write value until the next stop after a variable was changed in the VS Code Variables view or the debugger sent an `invalidated` event: the paused snapshot is now re-read after a successful write.
- 修复 Agent 断点按路径比较时区分 Windows 盘符大小写的问题（VS Code 报告 `c:\…`）：用 `C:\…` 重复添加不再产生重复断点，删除也不再返回 `BREAKPOINT_NOT_FOUND`。路径其余部分仍区分大小写。
- Fix Agent breakpoint matching treating the Windows drive letter case as significant (VS Code reports `c:\…`): adding the same breakpoint as `C:\…` no longer creates duplicates, and removing it no longer returns `BREAKPOINT_NOT_FOUND`. The rest of the path stays case-sensitive.
- 修复波形 CSV 导出会删除目标旁任意同名 `.part` 文件的问题：现在只替换上次中断导出留下的文件，其他文件保留，导出改用唯一的临时文件名。见 `docs/LAYERED-SAMPLING.md`。
- Fix waveform CSV export deleting any file named like its `.part` next to the target: only a leftover from an interrupted export is replaced; any other file is kept and the export uses a unique temporary name. See `docs/LAYERED-SAMPLING.md`.
- 修复工作区内名称以 `..` 开头的子目录（如 `..build`）被判定为在工作区外的问题：影响 Bridge 定位、Agent 断点、变量 CSV 输出、OpenOCD 配置脚本与 ELF 目标检测等路径检查。
- Fix child folders whose names start with `..` (such as `..build`) being treated as outside the workspace by path checks, including Bridge discovery, Agent breakpoints, variable CSV output, OpenOCD config scripts and ELF target detection.
- 移除没有调用方的 `writeOnce` 未校验写入路径；运行时写入统一经过带读回校验的 `writeAndVerify`。
- Remove the unused, unverified `writeOnce` write path; all runtime writes go through `writeAndVerify`, which reads back to verify.

### 移除 / Removed

- 移除实验性 CPU 负载估计（烧录调试卡片“其他”中的 CPU 负载行）：主机采样估算的结果不够准确，且采样期间独占探针，与烧录、调试和变量采样互斥。内存占用显示不受影响；独立采样的自适应调度统一按平均周期耗时 / 85% 占用率。
- Remove the experimental CPU load estimate (the CPU load row under Other in the flash/debug card): its host-sampled estimate was not accurate enough, and it held the probe exclusively, blocking flashing, debugging and variable sampling while it ran. Memory usage is unaffected; standalone adaptive sampling now always uses mean cycle duration at 85% duty.
- 移除 Cortex-Debug 兼容：EmberProbe 不再在 `cortex-debug` 会话启动前接管探针、停止采样，也不再把它识别为调试会话，侧边栏实时读写、外设/RTOS 面板和 Agent 调试操作只跟随内置 `emberprobe` 会话；同时移除 Windows Cortex-Debug 1.12.1 专用的 15 秒启动超时与提示。GDB/objdump 不再回退读取 `cortex-debug.*` 设置或其记忆的工具链目录，请改用 `emberprobe.gdbPath` / `emberprobe.armToolchainPath` 等设置。Agent 暂停态写入结果的 `source` 由 `cortex-debug-dap` 改为 `debug-dap`。
- Remove Cortex-Debug compatibility: EmberProbe no longer takes over the probe or stops sampling before a `cortex-debug` session starts, and no longer treats it as a debug session, so sidebar live reads and writes, the peripheral/RTOS panels and Agent debug operations follow only built-in `emberprobe` sessions. The Windows Cortex-Debug 1.12.1 15-second startup timeout and its message are removed. GDB/objdump lookup no longer falls back to `cortex-debug.*` settings or the toolchain directory remembered for it; use `emberprobe.gdbPath`, `emberprobe.armToolchainPath` and related settings instead. The `source` of paused Agent write results changes from `cortex-debug-dap` to `debug-dap`.

## [0.8.9-beta.1] - 2026-10-22

- 波形历史导出 CSV 提速约 4–6 倍（50 分钟、10 条曲线、200 Hz 的 119 MiB CSV 约 1.3 秒），导出内容不变。导出时 VS Code 通知显示进度并可取消，波形窗口状态栏同步显示百分比；写入中的文件名为 `.csv.part`，完成后才改为最终文件名，取消或失败时自动删除；完成通知提供「在文件夹中显示」。修正变量名为 `__proto__` 且该行无值时导出为 `[object Object]` 的问题。见 `docs/LAYERED-SAMPLING.md`。
- Exporting waveform history to CSV is about 4–6× faster (a 119 MiB CSV of 50 minutes, ten curves at 200 Hz takes about 1.3 s) with unchanged content. A VS Code notification shows progress and can cancel the export, and the waveform status line shows the percentage; the file is written as `.csv.part` and only renamed to its final name when complete, and it is removed on cancel or failure. The completion notification offers "Show in Folder". A variable named `__proto__` with no value in a row no longer exports as `[object Object]`. See `docs/LAYERED-SAMPLING.md`.
- 不限速采样转为正式功能：采样帧率滑条始终提供「不限速」挡位，移除实验性设置 `emberprobe.experimental.unlimitedSampling.enabled`（残留在设置中的该项不再起作用），选择仍按工作区保存，调试会话中照旧不生效。采样中磁盘归档剩余不足 1 小时时，工具栏速率旁显示「归档剩 mm:ss」，剩余约 10 分钟与 1 分钟时各提示一次；`emberprobe.samplingArchiveMaxMiB` 修改立即生效，调高后已写满停止的采样可重新开始。见 `docs/UNLIMITED-SAMPLING.md`。
- Unlimited sampling is now a regular feature: the sampling-rate slider always offers the "Max rate" notch and the experimental setting `emberprobe.experimental.unlimitedSampling.enabled` is removed (a leftover entry in settings has no effect). The choice is still saved per workspace and still does not apply in debug sessions. While sampling, the toolbar shows "archive mm:ss left" next to the rate when less than an hour of disk archive remains, with one warning each at about 10 minutes and 1 minute. `emberprobe.samplingArchiveMaxMiB` now applies immediately, and raising it lets sampling that stopped on a full archive start again. See `docs/UNLIMITED-SAMPLING.md`.

- 波形图拖动、滚轮缩放与拖动时间轴时不再出现空白：拖动期间到达的历史回复照常采用，视口左右各预取一屏，缩小或拖出预取范围时先用整段历史的粗略底图补画，随后换成明细；跟随最新数据时曲线与时间轴同步推进，右端不再闪出空白条。历史回复改用类型化数组传输，10 条曲线全窗口时每次刷新的传输开销由约 40 ms 降到约 2 ms。见 `docs/LAYERED-SAMPLING.md`。
- Panning, wheel-zooming and dragging the timeline in the waveform view no longer leave blank areas: history replies that arrive during the drag are used, one extra screen is prefetched on each side, and areas outside the prefetched range are first drawn from a coarse whole-history underlay and then replaced by detail. While following live data the curve and time axis advance together, so the right edge no longer flashes an empty strip. History replies now travel as typed arrays, cutting per-refresh transport cost for ten curves over the whole window from about 40 ms to about 2 ms. See `docs/LAYERED-SAMPLING.md`.
- 波形图跟随最新数据（10 秒、30 秒、60 秒或自定义跨度）时随时间平滑滚动，不再每次收到数据才跳一格，且始终不超出已收到的数据；系统要求减少动态效果时保持原方式。拖动与跟随时复用已算好的曲线几何，只做平移，10 条曲线每帧绘制由约 9.5 ms 降到约 3.1 ms；绘制较慢时自动降低刷新率。较长窗口（如“全部”）只在新数据足以多出一个像素列时刷新明细。
- While following live data with a fixed span (10 s, 30 s, 60 s or custom), the waveform now scrolls smoothly with time instead of stepping when data arrives, never running ahead of received data; it keeps the previous behaviour when the system asks for reduced motion. Panning and following reuse computed curve geometry and only translate it, cutting per-frame drawing for ten curves from about 9.5 ms to about 3.1 ms, and the refresh rate drops automatically when drawing is slow. Long windows such as "All" refresh detail only when new data would add a pixel column.
- 波形图不再只能查看最近 30 分钟：时间轴、“全部”窗口与拖动缩放覆盖从开始采样（或上次清空）以来的整段会话，最近数据仍走内存快速路径，更早的数据由磁盘采样归档的多级摘要与按需读取提供；高频采样时内存只保留几分钟也不影响查看。采样归档改为紧凑二进制格式（1/3/10 条曲线每行约 28/42/91 字节，原为 76/143/378），同样的 `emberprobe.samplingArchiveMaxMiB` 可记录约 2.7–4 倍时长；CSV 导出内容不变，历史恢复按时间定位而不再从头扫描。见 `docs/LAYERED-SAMPLING.md`。
- The waveform view is no longer limited to the last 30 minutes: the time axis, the "All" window and pan/zoom cover the whole session since sampling started (or the last clear). Recent data still uses the in-memory fast path, while older data comes from multi-level summaries of the on-disk sampling archive plus on-demand reads, so high-rate sampling that keeps only a few minutes in memory no longer limits viewing. The sampling archive now uses a compact binary format (about 28/42/91 bytes per row for 1/3/10 curves, down from 76/143/378), so the same `emberprobe.samplingArchiveMaxMiB` records roughly 2.7–4× longer; CSV export output is unchanged, and history restore seeks by time instead of scanning from the start. See `docs/LAYERED-SAMPLING.md`.

- 调试启动时先用 GDB `compare-sections`（目标端 CRC）逐段比较目标与 ELF，全部一致则跳过 GDB 下载与第二次复位，不一致时照常下载；连续多次启动调试与“先下载再调试”都不再重复擦写。Windows 上在后台预先启动一次 GDB，避免开机后首次调试承担数秒的冷启动。`performanceTrace` 现在还会输出 launch 各阶段与运行到入口断点的耗时。见 `docs/FLASH-PERFORMANCE.md`。
- Debug launch first compares every loadable section with the target through GDB `compare-sections` (an on-target CRC) and skips the GDB download and second reset when all match; a mismatch downloads normally, so repeated debug starts and download-then-debug no longer erase and rewrite unchanged firmware. On Windows, GDB is started once in the background so the first debug session after boot does not pay a multi-second cold start. `performanceTrace` now also logs per-phase launch timings and the time to the entry breakpoint. See `docs/FLASH-PERFORMANCE.md`.

- 原生调试控制台支持直接输入 GDB CLI（`bt`、`info registers`、`p counter`、`x/16wx 0x20000000`）；Watch 与悬停保持表达式求值。命令使旧 DAP／Agent 句柄及侧栏／RTOS 快照失效，按真实执行状态刷新，并同步已有 VS Code 断点的修改／删除；控制台新增断点由 GDB 管理，启用状态以 `info breakpoints` 为准。见 `docs/GDB-CONSOLE.md`。
- Accept native GDB CLI in the Debug Console (`bt`, `info registers`, `p counter`, `x/16wx 0x20000000`) while retaining expression evaluation for Watch and hover. Commands invalidate old DAP/Agent handles and sidebar/RTOS snapshots, refresh from actual execution state, and reconcile modifications/deletions of mapped VS Code breakpoints. CLI-created breakpoints remain GDB-owned; consult `info breakpoints` for enable state. See `docs/GDB-CONSOLE.md`.

- 新增 EmberProbe MCP 服务器：支持 MCP 的客户端可通过结构化工具（`flash_program`、`variables_read`、`debug_control` 等，按 `core` / `debug` / `cubemx` 工具集暴露）调用 Agent Bridge。VS Code 自动注册服务器定义；Claude Code、Codex、Cursor 等外部客户端用命令“复制 MCP 配置”获取配置片段。敏感操作的确认在支持 elicitation 的客户端中以表单完成，确认 ID 不交给 agent，其余客户端沿用聊天确认，见 `docs/MCP.md`。
- Add the EmberProbe MCP server: MCP clients can call the Agent Bridge through structured tools (`flash_program`, `variables_read`, `debug_control` and more, grouped into `core`, `debug` and `cubemx` toolsets). VS Code registers the server automatically; for Claude Code, Codex, Cursor and other external clients the "Copy MCP Configuration" command produces a configuration snippet. Sensitive operations are confirmed through an elicitation form in clients that support it, without handing the confirmation ID to the agent; other clients keep chat confirmation. See `docs/MCP.md`.

- Agent 访问改为按工作区开关（侧边栏或命令面板中启用/停用），不再取决于是否安装了工作区 skills；已装 skills 且未设置的工作区仍视为启用。Bridge 新增实例注册表，skill 脚本可在子目录、多根工作区的其他根目录中找到 Bridge；同一文件夹被两个窗口打开时不再互相覆盖，而是报告 `BRIDGE_AMBIGUOUS` 并可用 `EMBERPROBE_BRIDGE_INSTANCE` 指定。
- Agent access is now a per-workspace switch (enable or disable it from the sidebar or the Command Palette) instead of depending on installed workspace skills; workspaces with skills and no explicit choice stay enabled. A Bridge instance registry lets skill scripts find the Bridge from subdirectories and from other roots of a multi-root workspace; two windows opening the same folder no longer overwrite each other but report `BRIDGE_AMBIGUOUS`, selectable with `EMBERPROBE_BRIDGE_INSTANCE`.

- MCP 服务器提供 `flash`、`fault_triage`、`variable_debug`、`rtos_inspect`、`cubemx_generate` 工作流 prompt，内容直接取自对应 Skill；Agent Bridge 诊断新增与通道无关的 `actions` 字段，MCP 中的建议动作指向工具名，skill 脚本的输出保持不变；各 Skill 注明有 MCP 工具时优先使用。
- The MCP server offers `flash`, `fault_triage`, `variable_debug`, `rtos_inspect` and `cubemx_generate` workflow prompts built from the matching skills; Agent Bridge diagnostics gain a channel-neutral `actions` field, MCP suggestions name tools while skill script output is unchanged, and each skill now says to prefer MCP tools when available.

- Skills 完整性检查改为针对实际发起调用的那份副本：工作区副本干净而全局副本被修改时，经全局副本发起的调用同样需要批准；从扩展未管理的位置运行的脚本总是需要批准。侧边栏会提示清理已停止维护的旧版全局 skills（`~/.agents/skills`）。每次 Bridge 调用在“EmberProbe Agent Bridge”输出面板记录通道、客户端、方法与结果码，不含参数。
- Skill integrity checks now apply to the copy that issued each call: when the workspace copy is clean but the global copy was modified, calls from the global copy also need approval, and scripts run from a location the extension does not manage always need approval. The sidebar offers to remove unmaintained legacy global skills (`~/.agents/skills`). Each Bridge call is logged to the "EmberProbe Agent Bridge" output channel with its channel, client, method and result code, without parameters.

- 查看列表、写入列表与波形图侧边栏的变量卡片支持拖动左侧把手调整顺序，也可在把手上按 Alt+↑/↓ 移动；顺序随列表保存，仅调整顺序不会重启采样。
- Variable cards in the watch list, write list and chart sidebar can be reordered by dragging the handle on their left, or with Alt+↑/↓ on the handle; the order is saved with the list, and reordering alone does not restart sampling.

- 波形图的当前数值栏新增悬浮卡片样式：标题栏右上角的按钮可在侧边栏与悬浮卡片之间切换，× 按钮关闭数值栏（工具栏按钮可重新打开）。悬浮卡片为带边框与阴影的不透明卡片，拖动标题移动、拖动边框或角缩放（也可用方向键微调），窗口变化时保持在可视区内并贴住所靠的边。侧边栏或卡片宽度足够时显示两列变量卡片：每张卡片保持所在列，拖到另一列或按 Alt+←/→ 只移动这一张，删除卡片不会打乱其余卡片。样式、位置与大小随面板保存。
- Add a floating-card style for the waveform view's current-value panel: buttons at the top right of its title bar switch between the sidebar and the floating card, and × closes the panel (the toolbar button reopens it). The floating card is opaque with a border and shadow; drag its title to move it, drag an edge or corner to resize it (or use arrow keys), and it stays inside the view and docked to its edge as the window changes. When the sidebar or card is wide enough, variable cards show in two columns: each card keeps its column, dragging it to the other column or pressing Alt+Left/Right moves only that card, and removing a card leaves the others in place. The style, position and size are saved with the panel.

- 自动检测配置在同一工程中优先选择带调试信息（DWARF）的 ELF：较新的 Release 构建不再挤掉 Debug 构建，变量列表不再因此显示 `DWARF_MISSING` 与“未知类型”。只读取节头表，无法判断时沿用原排序。
- Auto-detection now prefers an ELF with debug info (DWARF) within the same project, so a newer Release build no longer displaces the Debug build and leaves the variable list showing `DWARF_MISSING` and unknown types. Only the section header table is read; when it cannot be checked the previous ordering applies.
- 修复 WSLg（WSL 图形界面）中鼠标无法拖动悬浮数值卡片、侧边栏分隔条、卡片排序把手与导出曲线框选的问题：WSLg 把鼠标拖动中的移动报告为另一个 ID 的 pen 指针，这些移动现在会跟随拖动；触摸仍按各自的指针区分。
- Fix mouse drags under WSLg (the WSL graphical environment) for the floating value card, the sidebar splitter, card reorder handles and the export curve marquee: WSLg reports moves during a mouse drag as a pen pointer with another ID, and those moves now follow the drag; touch points are still kept apart.

## [0.8.8] - 2026-10-21

- 采样界面同时显示采集频率与读取吞吐量；刷新侧边栏探针列表时更新 J-Link 驱动选项并丢弃过期扫描结果，Windows 与 Linux 内置 OpenOCD 补齐兼容目标配置。
- Show acquisition rate and read throughput together; refresh J-Link driver choices with the sidebar probe list, discard stale scans, and bundle compatible target configurations with OpenOCD on Windows and Linux.

- `debug.stop` 等待调试会话释放探针后再返回，避免紧接着执行 Agent 操作时误报探针忙；共享调试组的并发清理合并为一次。
- Make `debug.stop` wait for probe ownership to be released before returning, preventing spurious busy errors on the next Agent operation; coalesce concurrent shared-debug-group teardown.

- 修复侧边栏芯片读取与控制在缺少配置、探针选择或连接预检失败时一直加载的问题；失败后恢复操作按钮并释放探针占用，SVD 状态同步失败不再覆盖芯片读取结果。README 顶部新增使用教程跳转链接。
- Fix sidebar chip reads and controls staying busy when configuration is missing or probe selection or connection preflight fails; restore controls and release probe ownership after errors, and keep SVD synchronization errors separate from chip results. Add a tutorial shortcut at the top of the README.

- RTOS 任务面板暂停后刷新更快：类型布局按符号目录缓存，内核链表头合并为一次读取，TCB 与其链表项一次读取；以 CMSIS-RTOS v2 默认 56 个优先级、8 个任务为例，第二次暂停起 GDB/MI 命令由约 127 条降至约 20 条，见 `docs/RTOS-AWARENESS.md`。
- Faster RTOS task panel refresh while paused: typed layouts are cached per symbol directory, kernel list heads are read as one block, and each TCB is read together with its list item; with CMSIS-RTOS v2's default 56 priorities and 8 tasks, stops after the first issue about 20 GDB/MI commands instead of about 127; see `docs/RTOS-AWARENESS.md`.

- 烧录提速：固件与目标 Flash 的 CRC 一致时跳过擦写（仍校验并复位）；Cortex-M + SWD 在 `reset init` 后按探针能力提高烧录时钟（ST-Link 请求 24 MHz、J-Link 15 MHz、CMSIS-DAP 10 MHz，或使用非零 `adapterSpeedKhz`），回读检查不通过或高速写入、最终校验失败时自动降回原时钟重烧一次，见 `docs/FLASH-PERFORMANCE.md`。
- Faster flashing: an image whose CRC already matches target Flash skips erase and write (still verified and reset); for Cortex-M over SWD the programming clock is raised to the probe's capability after `reset init` (ST-Link requests 24 MHz, J-Link 15 MHz, CMSIS-DAP 10 MHz, or a nonzero `adapterSpeedKhz`), falling back to the previous clock and rewriting once if the read-back check, fast write or final verification fails; see `docs/FLASH-PERFORMANCE.md`.

- 修复调试暂停且未开启实时采样时，Agent 写变量总是失败并误报“Target continued before the DAP write could start”的问题；暂停写入只要求本次暂停的内存快照，侧边栏写入仍需开启采样。
- Fix Agent variable writes always failing with "Target continued before the DAP write could start" while debugging is paused with live sampling off; paused writes now require only a snapshot of the current stop, and sidebar writes still require sampling.

- 修复在 Linux 上调试 Windows 编译的固件时 FreeRTOS 任务列表只显示 IDLE 的问题：工具链把编译目录拼接到 Windows 绝对路径前，导致 GDB 无法解析文件限定的静态符号。
- Fix the FreeRTOS task list showing only IDLE when debugging Windows-built firmware on Linux: the toolchain prefixed the compile directory to Windows absolute source paths, so GDB could not resolve file-scoped statics.

- 新增实机冒烟测试矩阵（`npm run test:hil:smoke`、`npm run test:hil:matrix`），在 Windows 与 WSL2 Linux 上依次覆盖烧录、调试、断点、RTOS、外设、采样、运行中写入、attach 与负向用例，见 `test/hil/README.md`。
- Add a real-board smoke matrix (`npm run test:hil:smoke`, `npm run test:hil:matrix`) covering flash, debug, breakpoints, RTOS, peripherals, sampling, running writes, attach and negative cases on Windows and WSL2 Linux; see `test/hil/README.md`.

- 修复 C++ 对象中任意位置含指针或 STL 成员时，整个对象的普通成员（如 `uint32_t`）都无法写入的问题；`std::` 对象内部、`_vptr` 等库内部成员以及指针本身仍为只读。
- Fix plain members (such as `uint32_t`) of a C++ object becoming unwritable whenever a pointer or STL member appeared anywhere in its type; members inside `std::` objects, library-internal members such as `_vptr`, and pointers themselves stay read-only.

- 侧边栏写入在当前 ELF 与 EmberProbe 上次烧录的固件不一致时先弹出确认，每个 ELF 摘要确认一次；滚轮只在数值框获得焦点时写入；清空输入、超出类型范围或非整数的输入不再被写成 0 或被静默截断；写入失败后卡片回到目标上的实际值。
- Sidebar writes now ask for confirmation once per ELF digest when the ELF differs from the firmware EmberProbe last programmed; the wheel writes only while the value box is focused; emptied, out-of-range or non-integer input is no longer written as 0 or silently clamped; a failed write restores the card to the value on the target.

- 8/16 位与未对齐写入改为先按自然宽度只写变量自身字节，仅在目标丢弃窄写入时退回 32 位读-改-写，避免暂停期间 DMA 更新的相邻字节被覆盖；暂停 DAP 写入在等待快照读取前即占用写入状态，避免与第二个写入或运行控制交错。
- 8/16-bit and unaligned writes now write only the variable's own bytes at natural width and fall back to a 32-bit read-modify-write only when the target drops narrow writes, so DMA updates to neighbouring bytes during the halt are kept; paused DAP writes reserve the write state before waiting for a snapshot read so a second write or run control cannot interleave.

- Agent 变量写入：拒绝 `null`、空字符串等非数值；指针变量与指针成员一律只读；变量名须大小写精确匹配；同一批次的目标地址不得重叠，最多 64 项；`remember` 必须为布尔值；可写段检查覆盖全部编码字节。
- Agent variable writes reject `null`, empty strings and other non-numeric values; pointer variables and pointer members are read-only; names must match case exactly; targets in one batch must not overlap and are limited to 64; `remember` must be a boolean; the writable-section check covers every encoded byte.

- 修复已开启采样时仍提示“开始采样后才能写入”的问题：按暂停快照读取、重试、失败、调试器能力及连接状态显示实际阻止原因，并在状态变化时更新写入提示。
- Fix write controls asking to start sampling when it is already enabled: show the actual paused-snapshot, retry, failure, debugger-capability or connection reason and refresh the hint when it changes.

- 修复调试运行中写入或一次性读取被采样频率、观察列表刷新、采样存储背压或停止采样误取消的问题；暂停、单步、断点命中、会话切换、停止和连接变化仍会中止事务。
- Fix running-debug writes and one-shot reads being cancelled by sampling-rate or watch-list updates, sampling storage backpressure or stopping sampling; pauses, steps, breakpoint hits, session changes, stops and connection changes still cancel transactions.

- 写入因调试目标状态变化被中止时，提示改为说明值是否已写入、是否已校验；写入后回读失败单独报告为 `WRITE_READBACK_FAILED`，不再误报为固件修改了变量；回读不一致的提示随界面语言显示。
- When a write is aborted by a debug target state change, the message now says whether the value was written and verified; a failed read-back after writing is reported separately as `WRITE_READBACK_FAILED` instead of blaming firmware, and read-back mismatch messages follow the interface language.

## [0.8.7] - 2026-10-19

- ELF/DWARF 诊断随界面语言显示为中文或英文，切换语言时已有提示立即更新，诊断代码、变量名和路径保持原样。
- Localize ELF/DWARF diagnostics to the selected Chinese or English UI language, updating existing notices immediately while preserving diagnostic codes, variable names and paths.
- 优化波形窗口响应式布局、分隔栏和采样帧率控件，移除搜索旁的添加按钮，以 Enter 或候选项添加变量；修复采样中切挡时重新预热及实际频率更新迟缓的问题，保留实测探针预算。
- Improve responsive chart layout, splitters and sampling-rate controls; add variables with Enter or inline choices instead of the adjacent Add button. Fix repeated warm-up and delayed measured-rate updates when switching rates during sampling while retaining measured probe budgets.
- 简化 CSV 导出：移除数据来源选择，默认导出所选变量从开始采样或上次清空历史以来的全部原始采样点；冻结不改变导出范围，仍可筛选时间段，并阻止清空历史后旧导出误用新数据。
- Simplify CSV export: remove source selection and default to all original samples for selected variables since sampling began or history was last cleared. Freezing does not change the export range; time filters remain, and stale exports cannot use a newly cleared history.
- Windows J-Link 驱动不匹配时显示常驻诊断与修复入口，减少重复弹窗，保留明确授权的驱动切换流程。
- Show persistent diagnostics and repair actions for Windows J-Link driver mismatches, reducing repeated popups while preserving explicit authorization for driver switching.

- 统一 Agent Skills 调试会话诊断文案：不再把“没有活动会话”“多个会话”“未暂停”“能力不支持”都表述为 Cortex-Debug，而是指“调试会话（EmberProbe 内置调试器或 Cortex-Debug）”，仅在会话确为 Cortex-Debug 时才建议升级它；RTOS 快照与暂停对象检查的建议动作明确要求原生 emberprobe 会话，并指向 `mcu-debug-control --start`。`mcu-variables` 的 `read.js --list` 文档说明其输出为 NDJSON（每行重复 `elf`/`elfSha256`/`elfMtimeMs`），并新增 `--json-array` 输出单个 `{ elf, elfSha256, elfMtimeMs, symbols }` 对象，默认输出不变。
- Make Agent Skills debug-session diagnostics neutral: "no active session", "multiple sessions", "not paused" and "unsupported capability" now refer to a debug session (the built-in EmberProbe debugger or Cortex-Debug) instead of Cortex-Debug only, and suggest upgrading Cortex-Debug only when the session actually is one; RTOS snapshots and paused-object inspection now explicitly require a native emberprobe session and point to `mcu-debug-control --start`. Document that `mcu-variables` `read.js --list` prints NDJSON (each line repeats `elf`/`elfSha256`/`elfMtimeMs`) and add `--json-array` to print one `{ elf, elfSha256, elfMtimeMs, symbols }` object; the default output is unchanged.
- 修复不同编译单元中同名的内部链接变量（各 `.c` 文件里的 `static`、C++ `_ZL`/匿名命名空间对象、同名函数内 static）在 ELF 解析时被合并、读写静默落到第一项地址的问题：每一项都保留并以编译单元限定的身份显示（`main.c::g_cfg`，basename 重名时用路径后缀如 `a/main.c::s_counter`），类型与布局按各自 CU 的 DWARF 绑定。Agent 读取、写入、`watch.add` 与界面手动添加对此类裸名一律以 `VARIABLE_AMBIGUOUS` 拒绝并列出候选的源文件与地址；支持类似 GDB 的 `文件名::变量名`、`'路径后缀'::变量名` 与 `0x地址::变量名`，只接受唯一匹配的编译单元。`read.js --list` 为同名项附带 `sourceFile`、`elfName` 与 `sameNameCount`；界面列表以可读名称和来源文件区分，输入有歧义时就地选择，不再显示同名汇总警告。
- Fix same-named internal-linkage variables in different compilation units (`static` variables in several `.c` files, C++ `_ZL`/anonymous-namespace objects, same-named function statics) being merged during ELF parsing, so reads and writes silently used the first symbol's address: every copy is now kept under a CU-qualified identity (`main.c::g_cfg`, or a path suffix such as `a/main.c::s_counter` when basenames collide), with types and layouts bound from its own CU's DWARF. Agent reads, writes, `watch.add` and manual UI additions reject such bare names with `VARIABLE_AMBIGUOUS` and list each candidate's source file and address; GDB-style `file::name`, `'path/suffix'::name` and `0xADDRESS::name` select one compilation unit and are accepted only when the match is unique. `read.js --list` adds `sourceFile`, `elfName` and `sameNameCount` to duplicates; UI lists distinguish readable names by source file and offer inline choices for ambiguous input instead of a duplicate-name warning.
- Agent 烧录新增可选的 24 小时工作区授权（`once` / `workspace` / `deny`）：绑定 ELF 路径、目标、探针身份、传输、适配器速率与 OpenOCD，不绑定镜像摘要，同一路径重新编译后无需再次确认；每次烧录结果仍报告实际 SHA-256。无可靠序列号的探针与 Flash 校验仍只支持单次确认；`program.js` 新增 `--remember`、`--permission`、`--reset-permission`。
- Add an optional 24-hour workspace permission for Agent flash programming (`once` / `workspace` / `deny`), bound to the ELF path, target, probe identity, transport, adapter speed and OpenOCD but not the image digest, so rebuilding the same path needs no new confirmation; each programming result still reports the written SHA-256. Probes without a reliable serial and Flash verification remain one-time; `program.js` gains `--remember`, `--permission` and `--reset-permission`.
- 记录工作区内最近一次经 EmberProbe 烧录的镜像 SHA-256。Agent 读取、采样与写入结果新增 `firmwareConsistency`（`match` / `mismatch` / `unknown`），磁盘 ELF 与已烧录固件不一致时附带 `ELF_TARGET_MISMATCH` 警告，且记住的变量写入授权在不一致期间不生效。
- Record the SHA-256 of the last image EmberProbe programmed in the workspace. Agent reads, samples and writes report `firmwareConsistency` (`match` / `mismatch` / `unknown`) and add an `ELF_TARGET_MISMATCH` warning when the disk ELF differs from the flashed firmware; a remembered variable-write permission does not apply while they differ.
- 修复 Agent `watch.add`（`read.js --add-to`）按显示名添加 C++ mangled 变量（如 `ep7` 对应 `_ZL3ep7`、`app::object`）时返回已添加但实际未保存的问题：标量、整个复合变量及 STL 运行时路径统一以原始 ELF 名保存；`added`/`alreadyPresent` 报告保存的原始名，新增 `resolvedNames` 给出显示名到原始名的映射。
- Fix Agent `watch.add` (`read.js --add-to`) reporting C++ mangled variables requested by display name (such as `ep7` for `_ZL3ep7`, or `app::object`) as added while saving nothing: scalars, whole composites and STL runtime paths are now saved under their raw ELF names; `added`/`alreadyPresent` report the saved raw names, and a new `resolvedNames` maps each display name to its raw name.
- 修复无序列号 ST-Link 克隆及带空格序列号 ATK-DAP 的连接选择：Windows 会把序列号中的空格转为 `_`，唯一设备自动连接时省略不可靠的序列号过滤，显式填写的真实序列号可在多台设备中匹配其 Windows 别名；不含 `_` 的别名继续用于成功记录和探针选择框。将相同预检扩展至 XDS110、Nu-Link、TI-ICDI、FTDI/FT232R、KitProg 和 VSLLINK，按接口脚本的实际后端、VID/PID 与产品过滤枚举，CMSIS-DAP/ST-Link TCP 不再查询本机 USB；其他 OpenOCD 适配器及系统未识别的设备沿用 OpenOCD 默认选择，接口参数变化后的旧记录直接忽略。无可靠序列号的探针在 Agent 写入时逐次确认，重新插拔使待确认操作失效。
- Fix connection selection for serial-less ST-Link clones and ATK-DAP probes with spaces in their USB serials: Windows turns serial spaces into `_`, so a unique device is connected without an unreliable serial filter, and an explicitly configured true serial matches its Windows alias among several devices; aliases without `_` still serve success history and the probe picker. Extend preflight to XDS110, Nu-Link, TI-ICDI, FTDI/FT232R, KitProg and VSLLINK, enumerate by the interface script's effective backend, VID/PID and product filter, and skip local USB discovery for CMSIS-DAP/ST-Link TCP; other OpenOCD adapters and devices the OS query does not recognize keep OpenOCD's default selection, and history from a changed interface profile is ignored. Agent writes through probes without a reliable serial require per-operation confirmation, and reattachment invalidates pending confirmations.
- 修复 Linux 下目标板 USB 设备（如 USB CDC）与探针同时连接时无法烧录和调试的问题（#39）：USB 枚举中单个设备无法读取或超时只跳过该设备，不再使整份清单失效；不完整的清单不再判定探针缺席，成功记录或显式填写的序列号交由 OpenOCD 校验；探针类型自动识别同样适用。
- Fix flashing and debugging on Linux while the target's own USB device (such as USB CDC) is connected alongside the probe (#39): a USB device that cannot be read or times out during enumeration is skipped instead of invalidating the whole inventory; an incomplete inventory no longer reports a probe absent, and remembered or configured serials are enforced by OpenOCD; probe type detection follows the same rule.
- 适配 macOS 26 改名后的 USB 系统信息类型及字段，修复该系统上探针枚举为空的问题；探针自动识别复用同一次系统查询。
- Support the renamed macOS 26 USB system profile data type and fields, fixing empty probe inventories there; probe detection reuses the same system query.
- 修复 CubeMX 生成的三处问题：在线更新与广告面板（`WebUtils`、`HomeAdPanel` 等）的 ERROR 日志改为告警，不再使实际成功的生成失败，`project generate` 返回 `KO` 时判为失败；隔离副本改放系统临时目录，结束后无论成败均删除，每次操作只在扩展存储中保留日志、漂移文件及仅含被改写文件的恢复备份；跳过 `.claude`、`.vscode` 等工具目录及生成范围外的软链接，生成范围内或输出会写入的链接仍被拒绝。
- Fix three CubeMX generation issues: ERROR records from the online updater and advertisement panel (`WebUtils`, `HomeAdPanel`, …) become warnings instead of failing a successful generation, and a `KO` answer to `project generate` fails it; staged copies move to the system temporary directory and are removed after success or failure, keeping only logs, drifted files and a backup of overwritten files per operation in extension storage; tool directories such as `.claude` and `.vscode` and links outside the generation scope are skipped, while links inside it or under regenerated output are still rejected.
- 修复 Agent 按显示名读取 C++ 文件作用域 static 对象、命名空间变量等 mangled 复合变量时报 `COMPOSITE_LAYOUT_MISSING` 的问题：布局预取与读取规划改用同一名称解析。批量读取中单个变量失败不再使整批失败，其余变量照常返回，失败项以 `partial` 与 `variableErrors` 逐项给出诊断；全部失败时保留原错误码。GCC 在 `-O0` 且未启用 `-fdata-sections` 时以 NOTYPE 符号输出的 `.bss` static 变量现在可见，并按 DWARF 绑定类型。
- Fix `COMPOSITE_LAYOUT_MISSING` when the Agent reads mangled composites such as C++ file-scope static objects and namespace variables by display name: layout prefetch and read planning now share one name resolution. A failing variable no longer fails the whole batch; the others are returned and each failure is reported in `variableErrors` with `partial: true`, while an all-failing request keeps its original error code. `.bss` statics that GCC emits as NOTYPE symbols at `-O0` without `-fdata-sections` are now listed and typed from DWARF.
- 修复内置调试器 Globals/Statics 中命名空间全局变量（如 `app::g_pid`、类静态成员 `AppConfig::balance`）与匿名命名空间 static 显示为 “unable to create variable object” 的问题：GDB 在未连接目标或停在 C 函数时按 C 语法解析，不接受 `::ns::x`，而不带 `::` 的 `ns::x` 在 C++ 帧中会先按当前命名空间查找，可能静默读到另一个变量。带作用域的名称现以定义文件限定并整体加引号（`'文件'::'app::g_pid'`、`'文件'::'(anonymous namespace)::events'`），在 C 帧、C++ 帧和仅加载 ELF 时都能解析，并仍绕开同名局部变量与参数；不带作用域的名称保持 `::name`，缺少源文件信息时回退为 `::ns::x`。文件限定变量的成员路径（如 `('文件'::counter).field`）不再被 STL 显示判为不安全，static 结构体成员恢复内存引用。
- Fix namespaced globals in the built-in debugger's Globals/Statics (such as `app::g_pid` or the class static `AppConfig::balance`) and anonymous-namespace statics showing "unable to create variable object": without a target or in a C frame GDB parses with C rules and rejects `::ns::x`, while an unanchored `ns::x` is looked up relative to the current C++ namespace first and can silently read another variable. Scoped names are now qualified by their defining file and quoted whole (`'file'::'app::g_pid'`, `'file'::'(anonymous namespace)::events'`), which resolves in C frames, C++ frames and ELF-only sessions and still bypasses same-named locals and parameters; unscoped names keep `::name`, and `::ns::x` remains the fallback when no source file is known. Member paths of file-qualified variables (such as `('file'::counter).field`) are no longer rejected as unsafe by the STL display, so members of static structs regain their memory references.

## [0.8.6] - 2026-10-15

- Linux x64 默认路径自动离线准备并使用内置 xPack OpenOCD，按预置包 SHA-256 分目录缓存；保留显式路径，不修改用户配置，准备失败时在连接硬件前停止。
- Automatically prepare and use bundled xPack OpenOCD offline for the Linux x64 default path, caching by archive SHA-256; preserve explicit paths and user settings, and stop before hardware startup if preparation fails.

## [0.8.5] - 2026-10-15

- 内置 Linux x64 xPack OpenOCD 0.12.0-7，支持通过现有侧栏安装流程离线解压并配置路径，保留配套脚本、依赖库及许可证。
- Bundle Linux x64 xPack OpenOCD 0.12.0-7 for offline installation through the existing sidebar flow, retaining its scripts, runtime libraries, and licenses.

- 明确识别 OpenOCD 原生崩溃，在芯片读取的结构化错误诊断中保留可执行路径和退出信号，并提示 Linux CMSIS-DAP HID 序列号匹配的上游修复；保留精确序列号选择。
- Identify native OpenOCD crashes, retain the executable path and termination signal in structured chip-read errors, and point Linux CMSIS-DAP HID serial failures to the upstream fix while preserving exact serial selection.

## [0.8.4] - 2026-10-15

- 将扩展图标等比缩小至 1024×1024，修复 VS Code Marketplace 拒绝上传的问题；发布一致性检查新增图标尺寸校验。
- Resize the extension icon to 1024×1024 to fix VS Code Marketplace upload rejection, and validate icon dimensions in release consistency checks.

- 波形图操作调整：左键拖动平移时间轴与数值轴，中键拖动仅平移时间轴，替代原来的右键拖动操作；滚轮以鼠标所在位置为缩放中心，在绘图区同时缩放两轴、在坐标轴区域仅缩放对应轴。拖动结束后不再误触曲线选择；新添加的指针曲线默认关闭，可手动开启，并保留原有曲线显示选择。
- Update waveform interactions: left-drag pans both time and value axes, and middle-drag pans only time, replacing the previous right-drag gesture. Wheel zoom anchors at the cursor, scaling both axes over the plot and only the corresponding axis over an axis region. Finishing a drag no longer accidentally selects a curve. Newly added pointer curves start hidden and can be enabled manually, while existing curve visibility choices are preserved.

- 调试暂停时读取当前值更快：同一次暂停快照中已读取的内存块供所有运行时对象复用，目标暂停期间不再重复校验指针；暂停快照的时间上限放宽，指针解析不再因“Runtime object time budget exceeded”失败。展开的指针目标读取失败时直接显示错误原因，不再一直显示“等待采样数据”。
- Reading current values while debugging is paused is faster: memory read once in a paused snapshot is reused by every runtime object, and pointers are no longer re-verified while the target is halted. Paused snapshots get a longer time limit, so pointer expansion no longer fails with "Runtime object time budget exceeded". When an expanded pointee cannot be read, it shows the reason instead of waiting for samples indefinitely.

- 波形图标签页在重启 VS Code 后自动恢复，并保留各图表开启绘图的变量；关闭后重新打开的图表也会沿用上次的曲线显示设置。侧边栏较窄、隐藏类型标签时，结构体成员的实时值保持右对齐。
- Chart tabs now reopen after a VS Code restart with the same curves switched on, and a chart closed and opened again keeps its previous curve visibility. In narrow sidebars that hide type badges, structure member values stay right-aligned.

- Agent 敏感操作统一在 Agent 对话中确认，不再弹出第二次 VS Code 操作审批；保留计划绑定、一次性确认 ID、有效期及明确选择的 24 小时许可。Flash 校验新增独立确认，校验许可不能用于烧录。
- Confirm sensitive Agent operations in the Agent conversation without a second VS Code operation approval dialog, retaining plan binding, one-time IDs, expiry and explicitly chosen 24-hour permissions. Flash verification now has its own confirmation, which cannot authorize programming.

- 对齐的单个 32 位变量写入现在保持目标运行，支持独立采样与托管调试运行态；其他宽度或非对齐写入仍使用暂停校验事务，调试运行态须先暂停。状态新增 `haltWrite`，写入结果新增 `halted`；未暂停时回读不一致会提示固件可能已并发修改该值，保留计划绑定的 Agent 授权校验。
- Aligned single 32-bit variable writes now keep the target running in standalone sampling and managed debug sessions. Other widths or unaligned writes retain halted verification and require pausing in debug mode. Status adds `haltWrite`, write results add `halted`, and a read-back mismatch without halting reports that firmware may have concurrently changed the value; writes retain plan-bound Agent authorization.
- 写入列表中需要暂停 CPU 才能写入的变量（8/16 位、未对齐、64 位）在名称前显示三角警告图标，悬停说明风险；调试会话运行中仅这些卡片禁用并提示先暂停。写入卡片的滑块范围会随采样值或回读值自动扩展，不再停留在 -1~1；同名成员（如多个 `.Ref`）自动补全最短的上级路径以便区分。
- Write-list variables that need a CPU halt (8/16-bit, unaligned, 64-bit) show a warning triangle before their name with the risk on hover; while a debug session runs only those cards are disabled with a hint to pause first. Write-card slider bounds now widen to follow sampled or read-back values instead of staying at -1..1, and members sharing a name (such as several `.Ref`) show the shortest parent path that tells them apart.

- 指针变量与 C++ 类显示优化：指针以十六进制显示、空指针显示 NULL，并根据 ELF 符号标注指向（函数名、`&数组[下标]`、虚表对应的动态类型或内存区域），不增加目标读取；C++ 类默认隐藏编译器生成成员（如 `_vptr`）与标准库内部成员，`std::atomic`、`std::array`、`std::function` 等折叠为一行，每个变量可切换「显示原始成员」，已保存的原始路径、图表与 CSV 保持不变。数据指针新增只读的按需解引用（每次一层，不跟随 `void*`、函数指针与不完整类型，`char*` 显示最多 32 字节字符串预览），沿用运行时读取的地址白名单与每周期预算；STL 容器内无法跟随的指针、指针环或预算耗尽只影响该指针本身，不再使整个变量读取失败。
- Improve pointer and C++ class display: pointers are shown in hexadecimal with NULL for zero and annotated from ELF symbols (function names, `&array[index]`, virtual-table dynamic types or memory regions) without extra target reads. C++ classes hide compiler-generated (such as `_vptr`) and standard-library internal members by default, collapse `std::atomic`, `std::array`, `std::function` and similar types to one row, and offer a per-variable "Show raw members" toggle while saved raw paths, charts and CSV stay unchanged. Data pointers gain a read-only on-demand dereference (one level per request, never into `void*`, function pointers or incomplete types, with a 32-byte preview for `char*`) under the existing runtime address whitelist and per-cycle budget. Inside STL containers, unfollowable pointers, pointer cycles and budget exhaustion now affect only that pointer instead of failing the whole variable.
- 指针值改为直接显示指向的目标（如 `&g_widgets[1]`、结构体内偏移解析为成员路径 `&g_widgets[2].y` / `&g_square.span.hi`、`tick()`、只读数据中的 `"hello"`、按 SVD 解析的 `&GPIOA->ODR`），地址移入悬停提示，点击复制地址；命名空间只在提示中保留，无符号的地址仍显示十六进制。去掉「查看指向的对象」按钮，数据指针行首改为展开箭头（成员指针与单独监视的指针变量均可展开），指向的对象直接在该行下方展开（仅展开时读取，可逐层继续展开，收起即停止读取），NULL 时隐藏箭头；不再另建监视卡片。成员行数值列宽度自适应，类型标签优先收缩；波形图侧栏的变量列表与侧边栏统一为单行成员行（类型以标签显示在名称旁，不再显示在名称下方），复合变量标题显示类型；结构体数组元素与嵌套结构体在两处都以可折叠的 `[i]` / 成员标题显示，不再平铺。同时修复：从变量列表添加的指针变量类型显示为 `u32` 且无法展开、指针数组元素类型标签显示为 `u32`、解引用卡片标题显示原变量类型、读取器已跟随的指针丢失符号标注、空指针解引用提示未本地化。
- Pointer values now show their target directly (such as `&g_widgets[1]`, offsets inside structs as member paths like `&g_widgets[2].y` or `&g_square.span.hi`, `tick()`, `"hello"` from read-only data, or `&GPIOA->ODR` from the SVD); the address moves to the tooltip and is what a click copies. Namespaces stay in the tooltip only, and addresses without a symbol remain hexadecimal. The "Show the pointed-to object" button is replaced by a disclosure arrow on data pointer rows, members and stand-alone pointer variables alike, that expands the target in place below the row (read only while expanded, expandable level by level, collapsing stops the reads) and hides while the pointer is NULL; no separate watch card is created. Member value columns now size to their content, with the type badge shrinking first; the waveform panel's variable list now matches the sidebar (single-line member rows with the type as a badge beside the name instead of below it, and composite heads showing the type), and struct array elements and nested structs show collapsible `[i]` / member heads in both views instead of being flattened. Also fixes pointer variables added from the variable list showing a `u32` badge and no expansion, pointer array elements showing a `u32` badge, dereference cards showing the source variable's type, pointers followed by the runtime reader losing their symbol annotation, and the untranslated null-pointer dereference message.

- 修复内置调试器展开 Globals/Statics 时会话失去响应的问题（`GDB command timed out: -symbol-info-variables`）：单镜像 ELF 的全局/静态变量目录改由 GDB 同目录的 `nm` 在独立进程中生成（约数十毫秒，原先 GDB 需展开全部编译单元，大工程可超过 15 秒并导致 GDB 被终止）；`nm` 不可用或失败时回退到 GDB 符号目录，并为其单独设置 60 秒超时。多镜像会话同样使用 60 秒目录超时，镜像身份校验预算在目录返回后才开始计时。
- Fix the built-in debugger hanging when Globals/Statics are expanded (`GDB command timed out: -symbol-info-variables`): for single-image ELFs the global/static variable directory now comes from the `nm` beside GDB in a separate process (tens of milliseconds, where GDB had to expand every compilation unit and large projects could exceed 15 seconds, terminating GDB). If `nm` is unavailable or fails, the GDB catalog is used with its own 60-second timeout. Multi-image sessions also use the 60-second catalog timeout, and the image-identity budget starts only after the catalog returns.

## [0.8.3] - 2026-10-12

- 新增「不复位调试」（issue #28 相关）：侧栏新增「不复位调试」按钮及资源管理器文件夹右键命令 `EmberProbe: 不复位调试（保留现场）`，复用托管 OpenOCD 但以 DAP attach 附加，只暂停内核，不复位、不下载固件，保留芯片当前运行现场；ELF 必须与芯片中固件一致。原「调试」按钮更名为「复位调试」，`launch.json` 显式指定的 request 不受影响。
- Add "Debug without reset": a sidebar button and an Explorer folder command `EmberProbe: Debug without reset (keep state)` reuse the managed OpenOCD server but issue a DAP attach, halting the core only, with no reset or download, so the running state is preserved (the ELF must match the chip firmware). The existing button is renamed "Debug with reset", and an explicit `request` in `launch.json` is never overridden.

- 支持超过 8 层嵌套的 C++ 结构体/联合体/数组布局（issue #28）：复合类型按需惰性展开，侧栏与波形窗口中被截断的节点可点击逐层加载（每符号最多 32 次 / 8 MiB），静态展开上限为 32 层复合嵌套、每根 16384 节点、2 MiB 元数据，typedef 与 cv 修饰不计层数，兄弟分支公平分摊预算；超限、预算耗尽或按值类型循环只使对应分支不可观测且只读，其余成员保留并显示本地化原因。展开句柄带签名并绑定 ELF 代次，ELF 更新后失效，展开路径下的观察项会被移除并提示。
- Support C++ struct/union/array layouts nested deeper than 8 levels (issue #28): composite types expand lazily and truncated nodes in the sidebar and waveform window can be clicked to load level by level (up to 32 expansions / 8 MiB per symbol). Static expansion allows 32 composite levels, 16,384 nodes and 2 MiB of metadata per root; typedef and cv wrappers do not count, and sibling branches share the budget fairly. Hitting a depth, budget or by-value-cycle limit only makes that branch unobservable and read-only while other members remain, with a localized reason. Expansion handles are signed and bound to the ELF generation, so they are invalidated when the ELF changes and watches under expanded paths are dropped with a notice.

- 修复 C++ 类声明未关联到其他编译单元中的完整定义的问题（issue #27）：同 CU 定义优先，跨 CU 仅关联公开作用域内唯一的完整定义或存储身份一致的多个定义；匿名命名空间、函数内类型保持局部身份；候选不一致、缺失或比较预算不足时回退为不可展开的只读声明。另修复零长度数组（含 -1 与全 1 上界）影响外层结构体其他成员的问题，并限制分离调试文件（.dwo）只能位于 ELF 目录内。
- Fix C++ class declarations not being linked to full definitions in other compilation units (issue #27): a same-CU definition wins, cross-CU linking happens only for a unique complete definition in public scope or definitions with identical storage identity, and anonymous-namespace and function-local types keep their local identity. Inconsistent, missing or over-budget candidates fall back to a non-expandable read-only declaration. Also fix zero-length arrays (including -1 and all-ones upper bounds) suppressing the containing struct's other members, and confine split-DWARF companion files to the ELF directory.

- 优化 CMSIS-DAP / DAPLink 与多探针处理：芯片暂停/继续/复位绑定到读取时解析出的探针序列号，下载 CLI 不再把自动识别的序列号升级为显式指定；上次使用的探针未连接时不再静默改用其他设备，而是弹出选择框（「上次使用的探针 … 未连接」）；一次性 OpenOCD 超时后保持探针占用直到进程退出；共享调试组的 `stopDebugging` 增加超时，失败清理不再卡死。
- Improve CMSIS-DAP / DAPLink and multi-probe handling: chip pause/continue/reset are bound to the probe serial resolved for the read, the flash CLI no longer promotes auto-detected serials to explicit overrides, a missing remembered probe is no longer silently replaced and instead prompts for a present one, probe leases are held until a timed-out one-shot OpenOCD exits, and shared-group `stopDebugging` is bounded so failure cleanup cannot hang.

- 修复芯片信息的内核识别：更正 Cortex-M 型号表（M55/M85/M52/M35P）与 STM32 DEV_ID 系列映射，并用 DEV_ID 系列交叉校验 CPUID 内核，不一致时在芯片信息中显示「内核与系列不符」。
- Fix chip-info core detection: correct the Cortex-M part-number table (M55/M85/M52/M35P) and STM32 DEV_ID families, and cross-check the CPUID core against the DEV_ID series, showing "Core/series mismatch" when they disagree.

- 优化调试会话与采样：后台调试会话仅在暂停状态变化时刷新状态；侧栏与波形窗口状态栏布局优化；CPU 负载采样在不限速模式下通过独占仲裁让出探针。
- Improve debug sessions and sampling: background debug sessions refresh status only when their paused state changes, sidebar and waveform status layout is polished, and CPU-load sampling yields the probe through the exclusive arbiter in max-rate mode.

- 修复大型复合波形变量在首批样本耗尽内存历史预算并停止实验记录的问题：历史块按需扩容，预算压力下优先保留正在显示的曲线并批量释放余量；预算或队列不足时缩短保留范围或整批跳过内存写入，保持冻结快照、采样和磁盘归档，每次采样或清空后仅提示一次。新开启的已淘汰曲线可从归档恢复，历史 Worker 故障自动有限重试并重建。
- Fix large composite waveform variables exhausting the memory history budget on the first sample and stopping experiment recording: grow history blocks on demand, favor displayed curves and free headroom under budget pressure, shorten retention or skip whole memory batches under budget or queue pressure, preserve frozen snapshots, sampling and disk archiving, and warn once per sampling run or history clear. Restore newly displayed evicted curves from the archive and automatically rebuild after history-worker failures with bounded retries.

- 实验性：新增 `emberprobe.experimental.unlimitedSampling.enabled`，开启后波形窗口工具栏提供「不限速」开关，独立 OpenOCD 采样按探针吞吐背靠背读取，不再受 200 Hz 上限约束；调试会话中不生效。Tcl 连接改为 FIFO 仲裁，变量读写与 CPU 负载采样不会被高频循环饿死；宿主处理不及时时自动限流而非报错暂停。
- Experimental: add `emberprobe.experimental.unlimitedSampling.enabled`. When on, the waveform toolbar offers a "Max rate" toggle that samples back-to-back at probe throughput for standalone OpenOCD sessions instead of capping at 200 Hz; debug sessions are unaffected. Tcl access now uses a FIFO arbiter so variable reads/writes and CPU-load sampling are not starved, and host back-pressure throttles sampling instead of pausing it with an error.

- 侧栏「ELF 全部变量」新增「仅用户」筛选：按 DWARF 编译单元源文件、类型和命名规则，隐藏 CubeMX/HAL 驱动、RTOS 内核与 CMSIS-RTOS 对象、中间件及工具链库生成的变量；悬停变量名可查看来源文件与分类。
- Add a "User only" filter to the sidebar's All ELF Variables list. It hides variables generated by CubeMX/HAL drivers, RTOS kernels and CMSIS-RTOS objects, middleware and toolchain libraries, based on DWARF compilation-unit paths, types and names; hover a variable to see its source file and category.

- 修复 Windows 上使用非常见 VID/PID 且设备名为通用名称（如「USB Composite Device」）的 CMSIS-DAP 无法识别、芯片信息读取和下载被预检拦截的问题：现读取设备上报的 USB 产品字符串（CMSIS-DAP 规范要求包含 "CMSIS-DAP"）进行识别。手动指定 CMSIS-DAP 序列号时，若清单未识别到任何 CMSIS-DAP，不再误报「所选探针不存在」，改由 OpenOCD 按序列号连接确认。
- Fix Windows detection of CMSIS-DAP probes with uncommon VID/PIDs and generic device names (such as "USB Composite Device"), which blocked chip-info reads and flashing at preflight: the device-reported USB product string, which the CMSIS-DAP specification requires to contain "CMSIS-DAP", is now used for identification. An explicitly entered CMSIS-DAP serial is no longer rejected as absent when the inventory recognizes no CMSIS-DAP at all; OpenOCD confirms it through `adapter serial` instead.

## [0.8.2] - 2026-10-08

- 支持 CMSIS-DAP / DAPLink 与 ST-Link 探针选择，统一探针类型和序列号匹配，改进连接预检及下载错误诊断。
- Support CMSIS-DAP / DAPLink and ST-Link probe selection with consistent probe-type and serial matching, improved connection preflight and flash diagnostics.

- Windows 探针识别优先读取原生 USB 元数据，保留有界 PowerShell 回退；合并多层复合接口并从物理父设备读取序列号，识别使用通用 HID/USB 名称的已知 CMSIS-DAP 设备。
- Prefer native Windows USB metadata with bounded PowerShell fallback, group nested composite interfaces by their physical parent and serial, and recognize known CMSIS-DAP devices with generic HID/USB names.

- Linux 自动识别复用 sysfs 产品和接口名称，支持 CMSIS-DAP v2 接口及旧 ST-Link 原始 UID；补齐三平台 ST-Link ID，排除 SEGGER Flasher/J-Trace，并对枚举时间、设备数量和属性大小设置预算。
- Reuse Linux sysfs product/interface metadata for discovery, support CMSIS-DAP v2 interfaces and legacy ST-Link UIDs, complete cross-platform ST-Link IDs, exclude SEGGER Flasher/J-Trace, and bound enumeration time, device counts and property sizes.

- 保留侧栏列表的选择、展开和编辑交互，修复变量写入后侧栏与波形状态同步。
- Preserve sidebar selection, expansion and editing interactions, and synchronize sidebar and waveform state after variable writes.

- 修复采样断开提示早于实际退出确认的问题：立即停止采样并丢弃迟到数据，确认进程退出后才显示断开完成；退出未确认时保留探针占用并允许重试。修复取消启动、Agent 连接准备及调试接管的竞态。
- Fix premature sampling-disconnect notices: stop sampling immediately, discard late data and report disconnection only after confirmed process exit; retain probe ownership and allow retries when exit is unconfirmed. Fix cancellation races during sampling startup, Agent preparation and debugger takeover.

- 为 Agent 下载／校验、变量／外设写入和 CubeMX 生成增加独立的 VS Code 人工批准；记住许可与重置绑定实际 UI 选择，调用前重新检查技能版本，拒绝非受信任工作区。
- Require independent VS Code approval for Agent flash/verify, variable/peripheral writes and CubeMX generation. Bind remembered grants and resets to actual UI choices, recheck skill versions before calls and reject untrusted workspaces.

- UI 下载使用带摘要的私有 ELF 快照；SVD 读写在访问目标前校验寄存器对齐，SVD 库校验移到 Worker 并复用摘要缓存。补齐 ELF 符号、DWARF 编译单元和诊断预算。
- Use a digest-bound private ELF snapshot for UI flashing, validate SVD register alignment before target access, move SVD library validation to a worker with digest caching, and bound ELF symbols, DWARF compilation units and diagnostics.

- 修复并发 OpenOCD 状态刷新误报路径无效、历史 Worker 故障后未回收，以及 CubeMX／GDB 异常终止收尾；取消端口分配失败后的固定端口回退，统一采样设置范围和错误本地化。
- Fix invalid OpenOCD path results during concurrent refresh, reclaim failed history workers and strengthen CubeMX/GDB shutdown handling. Remove fixed-port fallback after allocation failure and align sampling-setting limits and localized errors.

- CPU 负载采样改为严格独占探针，在连接前校验 FreeRTOS ELF/DWARF；修复失败后残留意图和提前释放探针的问题，退出未确认时允许重试停止。
- Make CPU load sampling exclusive across hardware operations, validate FreeRTOS ELF/DWARF before connecting, clear failed startup intent and retain probe ownership until confirmed shutdown, with Stop retries.

- 修复内置调试器在继续／单步／运行到入口时的状态竞争，安全处理调用栈末尾分页，并在退出时取消旧请求，避免预期的状态变化弹出错误；保留真实调试故障提示与读取预算。
- Fix built-in debugger execution-state races during continue, stepping and run-to-entry; handle end-of-stack pages safely and cancel pending requests on shutdown, while preserving genuine errors and bounded reads.

- 从 ELF/DWARF 直接解析 C/C++ 枚举成员，在侧栏和 Live Watch 显示名称与数值，支持别名、复合成员、数组和运行时对象；修复旧 DWARF 负值解码和枚举指针宽度，保留精确 64 位数值与未知编码的只读保护。
- Decode C/C++ enum members directly from ELF/DWARF and display names with values in the sidebar and Live Watch, including aliases, composite members, arrays and runtime objects. Fix legacy DWARF signed reads and enum pointer widths while preserving exact 64-bit values and read-only protection for inferred encodings.

## [0.8.1] - 2026-10-06

- 精简中文 README，聚焦重点功能，并要求 Agent 仅在用户明确要求时修改 README。
- Simplify the Chinese README around key capabilities and require an explicit user request for Agent edits to it.

- 移除 ELF 变量列表中的 `CPP_TYPE_UNRESOLVED` 汇总提示，并移除波形导入中的整个 ELF 解析提示区域；保留内部诊断和未知 C++ 类型不可观测的处理。
- Remove `CPP_TYPE_UNRESOLVED` notices from ELF variable lists and the entire ELF parsing-notice area from waveform imports, while retaining internal diagnostics and unavailable-type restrictions.

- 静态复合波形变量从开始采样时记录全部可观察标量成员，后开启成员曲线可恢复完整保留历史；冻结与导出包含未绘图成员，同批父变量与成员采样不重复归档，并保留位域身份。
- Record observable scalar members of fixed composite waveform variables from the first acquisition. Later curve activation restores retained history; frozen snapshots and exports include unplotted members, with duplicate parent/member records removed and bitfield identity preserved.

- 波形变量导入搜索同步侧边栏的子成员匹配与父项自动展开，支持嵌套成员、数组及已采样运行时成员；分批解析懒加载布局，清除搜索后恢复手动展开状态。
- Match child members and automatically expand their parents in waveform variable imports, following sidebar search behavior. Support nested, array and sampled runtime members, resolve lazy layouts in bounded batches, and restore manual expansion after clearing the search.

- 修复未选择任何绘图曲线时空图提示与历史加载提示闪烁；仅采样复合变量时同步实测频率，避免采样正常却持续显示 0.0 Hz。
- Fix flickering between empty-chart and history-loading messages when no curves are selected. Forward the measured frequency for composite-only sampling so active sampling does not remain at 0.0 Hz.

- 修复持续采样时波形视口响应被反复丢弃、清空历史后重载面板无法恢复历史，以及提高波形采样频率后仍等待旧周期的问题；保留手动视口变化和历史清空的旧响应隔离。
- Fix repeated viewport-response rejection during continuous sampling, restore retained history after reloading a cleared chart, and apply waveform frequency increases without waiting for the old period. Preserve stale-response isolation for manual viewport changes and history clears.

- 新增默认关闭的实验性外部 GDB server attach，通过 VS Code 原生设置和显式 F5 配置启用；保留会话与写入边界，退出后须停止外部服务器并关闭实验开关再恢复硬件操作。现有 OpenOCD 调试入口不变。
- Add opt-in experimental external GDB server attach through native VS Code settings and an explicit F5 configuration. Preserve session/write boundaries and retain the probe hold until the external server is stopped and the setting disabled; existing OpenOCD debug entry points stay unchanged.

- 波形导入变量窗口与变量搜索结果顶部增加采样提醒，说明此波形图所选变量均以选定频率采样。
- Add a sampling reminder above waveform variable imports and search results: all selected variables use the selected sampling frequency.

- 波形侧栏与树状成员统一使用留有边距的圆角长条色块；显隐按钮覆盖色块和变量名，移除树状成员绘图提示；数值列按内容分配宽度，避免留空时提前省略变量名。
- Use inset rounded color bars for waveform sidebar variables and tree members; extend visibility buttons through the variable name and remove the tree plotting hint. Size value columns to their content so spare space remains available to variable names.

- 实时采样严格校验内存响应的每个数值与元素数量，异常时清除旧标量／对象值并报告不可用；拒绝闲置／睡眠后超时回调执行前到达的过期响应，隔离旧 socket 事件，避免影响新连接。
- Validate every memory response element and its exact count; clear stale scalar/object values on malformed reads. Reject overdue responses even before delayed timeout callbacks run after idle/sleep, and isolate old socket events from replacement connections.

- 分离波形目标频率与侧栏固定 20 Hz 消费者；隐藏曲线继续归档，后台历史 Worker 保留最近 30 分钟。按需生成视口数据，冻结与保留数据 CSV 使用原始样本；内存预算或历史 Worker 故障暂停采样，并支持从当前清空代次的磁盘归档恢复。
- Separate waveform-target sampling from fixed 20 Hz sidebar consumers; archive silent curves and retain 30 minutes in a history worker. Generate viewport data on demand, export original retained/frozen samples, pause on memory or history-worker failures, and rebuild the current clear generation from disk archives.

- 修复波形“清空历史”后默认 CSV 导出仍包含旧归档数据的问题，按窗口与调试会话隔离清空，并丢弃过期采样批次和归档回复。优化长时间高频采样绘图：二分定位可见区间，在创建绘图对象前按像素保留首尾与极值，保留断点、精确整数和原始 CSV 数据。
- Fix stale archive data in default CSV exports after Clear History, isolate clears by panel and debug session, and discard pending sample batches and stale archive replies. Optimize long high-rate captures by locating the visible interval with binary search and retaining per-pixel endpoints and extrema before allocating drawing geometry, while preserving gaps, exact integers and raw CSV samples.

## [0.8.0] - 2026-10-03

- 无前缀的侧栏观测变量字号从 13px 调整为 14px，变量名与类型标签垂直居中；精简中英文 README 并清理过期开发文档。
- Increase unqualified sidebar watch names from 13px to 14px and vertically center names with type badges; simplify both READMEs and remove outdated development documents.

- 修复未选择侧栏 ELF 时空观察列表中断调试会话注册、暂停状态无法同步的问题；补齐 ARM 容器布局 CI 测试的标准库头文件依赖。
- Fix debug session registration and paused-state tracking with an empty watch list and no sidebar ELF; install standard-library headers required by ARM container-layout CI tests.

- 修正侧栏与图表选择器的运行时成员提示：已列出的成员可单独观察，固定数组无需先添加整个变量；动态容器尚无元素时才提示先采样。
- Clarify individual runtime member selection in sidebar and chart pickers: fixed array elements need no whole-variable watch; request container sampling only when no elements are listed yet.

- ELF 全部变量与图表导入列表的顶层显示上限从 100 提升至 500，展开成员后的总行数限制为 1000，并修复成员预算耗尽时的负数截取与计数问题。
- Raise the sidebar ELF and chart import lists from 100 to 500 top-level variables, cap expanded rows at 1000, and prevent negative member budgets from breaking truncation and counts.

- 保留普通数组成员的切片／全选路径；支持结构体、继承类和 C 数组中的嵌套 STL 语义展开及采样，容器旁的普通指针仅显示地址，不自动追踪。
- Preserve slice/all paths for ordinary array members; support semantic STL selection and sampling inside structs, inherited classes and C arrays while keeping unrelated raw pointers as address values.

- 侧栏与图表导入按容器语义展开 STL 成员，智能指针显示 `value`，动态容器在采样后显示当前元素；修复按需加载丢失运行时布局、内部存储路径回退为标量观察及只读成员误显示可写，成员变化时保留图表导入勾选。
- Show semantic STL members in sidebar and chart import, including smart-pointer `value` and sampled dynamic elements; preserve lazy runtime layouts and import selections, reject raw storage fallback paths, and disable writes to runtime members.

- 增加 DWARF4/5 type unit、split DWARF、DWARF64、外部地址表及 64 位引用的安全解析；缺失或不匹配 `.dwo` 时不再把 C++ 对象猜成整数，并按 companion 文件身份刷新缓存。实时采样新增受预算限制的 libstdc++ 容器、引用／指针链、虚成员地址与已验证 RTTI 动态类型读取；动态对象只读，失败清除旧值并报告诊断。
- Add bounded DWARF4/5 type-unit, split-DWARF, DWARF64, external-address-table and 64-bit-reference parsing; missing or mismatched `.dwo` companions no longer turn C++ objects into guessed integers, and companion identity invalidates caches. Live sampling now resolves bounded libstdc++ containers, references/pointer chains, virtual-member addresses and verified RTTI dynamic types; dynamic objects are read-only and failed samples clear stale values with diagnostics.

- 调试 skills 新增暂停 C/C++ 线程、调用栈、作用域与对象分页读取，使用绑定会话和暂停代次的句柄；新增 `mcu-rtos`，复用只读 FreeRTOS 任务快照与栈填充估算，补充 C++ 实时读取和 RTOS 支持边界。
- Add paused C/C++ thread, stack, scope and paged object inspection with session/stop-scoped handles; add `mcu-rtos` using read-only FreeRTOS snapshots and stack fill estimates, and document C++ live-read and RTOS support limits.

- 优化调试暂停与单步响应：暂停中断绕过只读请求排队，执行控制取消过时刷新；延后变量对象清理，复用帧上下文和标量悬停结果，跳过无变化断点更新。合并安全连续外设读取及相邻对齐内存写入；自动 RTOS/外设刷新延后，RTOS 面板展开时每次暂停自动扫描栈填充。支持通过 launch/attach 的 performanceTrace 查看请求耗时与 MI 命令数。
- Improve pause and stepping responsiveness with urgent interrupts, cancellable stale reads, deferred varobj cleanup, frame/scalar-hover reuse and no-op breakpoint updates. Batch safe contiguous peripheral reads and adjacent aligned memory writes; defer automatic panels and scan RTOS stack fill at every stop while the panel is expanded. Add optional launch/attach performanceTrace diagnostics.

- 修复 Globals 被同名局部变量遮蔽导致读取或赋值错误、切换栈帧后成员地址指向其他对象，以及写内存后调试视图未刷新而继续使用失效引用。
- Fix globals resolving to shadowing locals, member addresses using the wrong stack frame, and stale debug views after memory writes.

- 实时值与成员值支持点击复制，复制失败会明确提示而不再静默忽略；修复写入一个变量后自调度采样链断裂、查看列表永久停更；清空写入框后点击加减按钮从上一个值继续步进而不是从 0 开始。
- Click a live or member value to copy it, with clipboard failures now reported instead of silently ignored; fix the self-rescheduling sampling chain breaking after a write, which froze the watch list until sampling restarted; step from the last value instead of zero when the write field has been emptied.

- 紧凑布局在窄侧栏下保持高度稳定：成员行不再在 260px 断点处变矮，实时值不再撑出横向滚动条，实时面板复合变量头的字节数标签回到与名称同一行。
- Keep compact layouts stable at narrow sidebar widths: member rows no longer shrink at the 260px breakpoint, live values no longer force a horizontal scrollbar, and the composite byte-size badge returns to the name's row in the live panel.

- 修复共享调试组中某个核启动失败且适配器无响应时成员未被释放，导致探针租约被永久占用、后续操作一律 `PROBE_BUSY` 只能重载窗口；OpenOCD 服务启动失败时确保已派生的子进程被停止，不再遗留占用探针的孤儿进程。
- Release a shared-group member even when stopping a wedged core session throws, so a failed core no longer strands the probe lease and forces a window reload; stop an already-spawned OpenOCD when server startup fails instead of orphaning a process that holds the probe.

- FreeRTOS 任务视图支持 Cortex-M55/M85（armv8.1-m）；当 `pxCurrentTCB` 为空且 `xSchedulerRunning` 与 `uxCurrentNumberOfTasks` 均被优化掉时，直接说明无法判定调度器状态，不再遍历全零链表并报出假的损坏诊断。
- Support Cortex-M55/M85 (armv8.1-m) in the FreeRTOS task view; when `pxCurrentTCB` is null and both `xSchedulerRunning` and `uxCurrentNumberOfTasks` are optimized out, report the scheduler state as undeterminable instead of walking zero-initialized lists and emitting spurious corruption diagnostics.

- 暂停的托管调试会话执行 Agent 写入时不再多余地申请一个独立探针会话。
- Stop acquiring a redundant standalone probe session when an Agent write runs on a paused managed debug session.

- 修复首次停在 main、FreeRTOS 尚未创建任务时将未初始化链表误报为损坏；任务视图显示调度器未启动或尚无任务，可选 TCB 字段缺失不再触发部分结果。
- Recognize pre-scheduler stops with no created tasks instead of reporting zero-initialized lists as corrupt; show startup state and omit unavailable optional TCB fields without marking the snapshot partial.

- 抽出 OpenOCD 调试 controller，新增实验性共享 `serverGroup`、独立核端口和会话路由；新核通过 attach 加入，同组仅持有一个探针租约，最后一个会话退出且服务器停止确认后释放。侧栏与 Agent 可明确选会话，切换使旧读取失效；多核关闭运行期 Tcl 采样与组内重启，实板验收仍待完成。
- Extract the OpenOCD controller with experimental shared server groups, per-core ports and explicit sidebar/Agent routing. Joining cores attach to one probe lease; final-member cleanup waits for confirmed server exit. Session changes invalidate stale reads; groups disable restart and running Tcl sampling. Board acceptance remains pending.

- 原生调试新增 Globals、文件 Statics、Registers 作用域、表达式赋值及可靠变量路径／地址；新增实验性 FreeRTOS 暂停任务表，支持筛选、排序、手动刷新和旧快照标记。栈填充估算仅在边界可验证时提供，真实板卡任务表验收仍待完成。
- Add native globals, file statics, registers, expression assignment and reliable variable metadata; add an experimental paused FreeRTOS task table with filtering, sorting, manual refresh and stale-snapshot labels. Stack fill estimates require verified bounds; real-board task-table acceptance remains pending.

- 新增 RTOS 感知调试：`emberprobe.rtos` 设置与 launch.json 的 `rtos` 键让 OpenOCD 在 `init` 之前为当前 target 配置 RTOS，调用栈显示 FreeRTOS 等任务，栈帧、局部变量与表达式求值绑定到所属任务，继续与单步显式指定任务；默认留空，非 RTOS 工程行为不变。会话内“重启”复用同一 OpenOCD 服务，改动需停止后重新启动才生效，详见 docs/RTOS-AWARENESS.md。
- Add RTOS-aware debugging: the `emberprobe.rtos` setting and the launch.json `rtos` key make OpenOCD configure the current target's RTOS before `init`, so the call stack lists FreeRTOS-style tasks, stack frames, locals and expression evaluation bind to the owning task, and continue and stepping carry an explicit task ID; empty by default, leaving non-RTOS projects unchanged. Restart reuses the same OpenOCD server, so a change needs a full stop and start; see docs/RTOS-AWARENESS.md.
- 暂停调试改为内置 JavaScript STL 展示器，复用普通 GDB，无需 Python 或额外运行包；支持有界分页、只读键、容器元素赋值和原始字段回退，废弃 prettyPrinterPath。
- Default to built-in JavaScript STL display using ordinary GDB, bounded paging, read-only keys, element assignment and raw-field fallback; deprecate prettyPrinterPath.
- 新增 builtin／gdb／raw 展示模式与显式 prettyPrinterFiles；GDB Python 初始化及单对象异常都有降级路径。内置展示补 list、forward_list、deque、set／multiset、multimap、unordered 变体与 weak_ptr，并增加时间预算。
- Add builtin/gdb/raw display modes and explicit prettyPrinterFiles, with initialization and per-object Python failure fallback; extend built-in list, forward_list, deque, set/multiset, multimap, unordered variants and weak_ptr displays with a time budget.
- 新增多符号镜像、ELF／HEX／BIN 下载配置与 launch／attach／reset GDB hooks；校验镜像地址、同名符号和主 RTOS 类型身份，attach 默认流程不下载，无法消歧的对象禁止赋值。新增下载流程通过内存 RSP 原生 GDB 测试，实板验收待完成。
- Add multiple symbol images, ELF/HEX/BIN load configuration and launch/attach/reset GDB hooks; validate addresses, duplicate symbols and primary RTOS type identity. Managed attach does not download; ambiguous objects cannot be assigned. Native GDB tests use an in-memory RSP target; board acceptance remains pending.
- 改进普通 C++ 类的权限组与匿名成员展示，启用暂停动态类型解析；修复基类值转换路径缺少地址及虚基类展开失败，重名成员按实际存储修改。
- Improve C++ visibility and anonymous groups, enable paused RTTI resolution, and retain base-subobject reference paths for addresses, virtual-base expansion and isolated member assignment.
- ELF 变量列表过滤 C++ RTTI、虚表等内部对象；修复带编号后缀的 C 静态变量与 DWARF 的匹配及成员观察路径，缺少类型信息时显示具体原因。
- Filter C++ RTTI and vtable metadata from ELF variable lists; bind numbered C statics to DWARF, preserve their member watch paths, and explain unavailable types.
- 修复 const 指针错误限制可写对象的调试赋值，以及 C++ 成员加入查看列表后显示原始符号名；名称分行展示前缀与成员名，类型小标签放在数值左侧，读写卡片保持紧凑并居中显示数值。
- Fix editing mutable pointees through const pointers and readable C++ member names in watch lists; split prefixes and member names, place compact type badges beside values, and keep read/write cards compact with vertically centered values.
- 修复调用栈读取忽略分页造成的 GDB 超时，以及 RTOS 启动命令没有调用实际 target 的错误；H750 的 string/vector/unique_ptr 已通过普通 ARM GDB 和 FreeRTOS 实板验证。
- Bound stack frame reads to the requested page and invoke the resolved RTOS target correctly; validate H750 string/vector/unique_ptr display using ordinary ARM GDB with FreeRTOS.
- 修复 200 Hz 下默认波形历史不足 60 秒、Agent CSV 静默截短，以及失败采样和导出行数的 CSV 表示；高频缓冲改为分批裁剪。
- Fix the default chart's 60-second retention at 200 Hz, Agent CSV history truncation, failed-sample cells, and exported row counts; trim high-rate buffers in batches.
- 留存改按真实采样周期而非标称频率计算，修复周期取整后实际速率高于标称的 731 档频率留存不足 60 秒；修复嵌套容器内赋值后中间层变量引用失效。
- Size chart retention from the real sample period instead of the nominal rate, fixing the 731 frequencies whose rounded period ran faster and retained under 60 seconds; keep the intermediate variable reference alive after an assignment inside a nested container.
- 修复普通结构体容器元素赋值后引用失效，以及已缓存 RTOS 任务退出误使其他任务请求过期；降低采样频率时按时间戳保护最近 60 秒历史，显式点数上限继续优先。
- Preserve references after writes to ordinary struct elements, isolate RTOS task-exit invalidation to the owning task, and keep the preceding 60 seconds of timestamped history when reducing the sample rate; explicit point limits still take precedence.
- CSV 数据格补齐公式注入防护且保留负数读数；Agent 读取不再因用户正在导出而失败；归档达上限时向 Agent 回传 `historyTruncated`，并在导出对话框提示。
- Extend CSV formula guarding to data cells while leaving negative readings intact; stop Agent reads from failing while the user is exporting; report `historyTruncated` to the Agent and warn in the export dialog once the archive hits its size cap.
- `_Z` 开头的合法 C 全局符号不再被当作未解析的 C++ 对象；C++ 绑定诊断设上限并汇报省略条数，避免大型固件刷爆诊断通道。
- Stop treating legal C globals that begin with `_Z` as unresolved C++ objects; cap C++ binding diagnostics and report how many were suppressed so a large firmware cannot flood the channel.

## [0.7.14] - 2026-09-29

- 优化高频采样时侧栏与波形图变量数值的稳定显示；波形图可从主侧栏追加观察变量并跳过重复项。
- 侧栏显示带正式版或 beta 标识的版本号；清理过期文档及失效引用。
- 修复 Windows 采样计时器约 15.6 ms 粒度导致的目标与实测频率差距；仅采样期间申请高精度计时，并在改频后重置实测速率窗口。
- 实时查看改用采样频率（Hz）设置，默认 30 Hz 并保存到工作区；调整频率后根据探针读耗时快速采用安全间隔。
- 修复 Agent 烧录可执行文件覆盖路径，统一 ELF 64 MiB 有界读取与授权快照。
- 修复 SVD 跨作用域继承和写入约束校验；通过 Worker 与展开预算限制解析资源。
- 修复 ELF 并发加载误报，合并外设批量读取，拆分 Agent 路由并增加安全模块覆盖率门禁。

## [0.7.13] - 2026-09-26

- 修复 DWARF 结构体、联合体及 typedef 复合变量的识别与按需展开，恢复侧栏和实时监视中的成员浏览及已选变量。
- Fix DWARF struct, union, and typedef recognition and lazy expansion, restoring member browsing and selected variables in the sidebar and live watch.
- 修复无符号枚举和多维数组的类型及成员偏移解析；布尔变量仅允许写入 0 或 1，类型信息不可靠时拒绝写入。
- Fix unsigned enum and multidimensional array types and offsets; restrict boolean writes to 0 or 1 and reject writes without reliable type information.

## [0.7.12] - 2026-09-26

- 新增侧栏“外设寄存器”外设树，与 MCU 配置、芯片信息和实时读写并列；在其他配置中绑定 SVD 后自动可用，支持寄存器/位域读取、格式切换及侧栏内直接写入（Agent Skill 写入保留许可）。
- Add a native XPERIPHERALS sidebar tree beside the main tools, available automatically after binding an SVD under Other Configuration, with register/field reads, value formats, and direct inline UI writes (Agent Skill permission remains required).
- 大型 ELF 变量列表改为分批加载，结构体成员按需解析；重复类型共用布局缓存，单个过大类型不再影响其他变量。
- Load large ELF variable lists in batches and resolve composite members on demand; shared layout caching keeps one oversized type from hiding other variables.
- 芯片信息中新增目标暂停、继续和重置运行操作；外设寄存器可写行直接显示输入框和 ±1 按钮，并在提交前校验数值格式与位宽。
- Add pause, continue, and reset controls to Chip Info; writable peripheral rows now show inline inputs and ±1 buttons with value and bit-width validation before submission.

## [0.7.11] - 2026-09-26

- 修复 Ubuntu 等环境中 OpenOCD 0.12.0 编号式适配器列表的解析，避免连接预检误报无法识别适配器列表；保留其他列表格式的兼容性。
- Fix parsing of OpenOCD 0.12.0 numbered adapter lists on Ubuntu and other environments, preventing unrecognized adapter-list errors during connection preflight while preserving compatibility with other list formats.

## [0.7.10] - 2026-09-25

- Windows x64 下选择 J-Link 的 WinUSB 驱动时备份旧 SEGGER 驱动；SEGGER 驱动下的硬件操作会直接报错，调试器卡片可恢复原驱动。发布包对未签名的 helper 与 libwdi 执行 SHA-256 内容校验。
- On Windows x64, selecting WinUSB for J-Link backs up the SEGGER driver; hardware operations reject the SEGGER driver, and the debugger card can restore it. Release artifacts verify SHA-256 hashes of the unsigned helper and libwdi.
- 优化 J-Link 驱动切换速度；切换期间显示加载状态并阻止探针操作，按设备实际驱动校验结果更新下拉栏。
- Speed up J-Link driver switching, show progress and block probe operations during the change, and update the selector only after verifying the device driver.
- Windows J-Link 枚举改用原生只读接口，重复切换时复用已准备的 WinUSB 包；切换完成前验证 OpenOCD 能打开接口，并修复调试失败后侧栏一直显示“正在执行”。
- Use native read-only J-Link inventory on Windows, reuse the prepared WinUSB package, verify OpenOCD interface readiness before completing a switch, and end the sidebar's pending state when debug startup fails.
- 修复打包扩展中原生探针枚举程序的路径，使芯片读取、采样和烧录启动时不再因错误回退到慢速 PowerShell 枚举。
- Fix the bundled native probe inventory path so chip reads, sampling, and flashing no longer fall back to slow PowerShell enumeration during startup.

- J-Link 默认自动选择唯一探针和协议，成功后记住工作区连接；高级覆盖保留，失败不自动切换协议或降速。
- J-Link now selects a unique probe and transport automatically and remembers successful workspace connections; advanced overrides remain, with no protocol or speed retries.

- 新增 J-Link 序列号选择、显式 SWD/JTAG 与调试速度配置、连接预检和可复制诊断；写入授权绑定连接身份，配置变更后阻止旧会话写入。
- Added J-Link serial selection, explicit transport and adapter speed, connection preflight and copyable diagnostics; write authorization binds the connection and rejects writes from sessions with changed settings.
- 修复 J-Link 原生日志、VTarget 和 Worker 错误详情处理；HIL 复用正式连接参数并要求明确校验成功标记。
- Fixed native J-Link log, VTarget and worker error handling; HIL uses production connection arguments and requires an explicit verification success marker.

## [0.7.9] - 2026-09-18

- 新增 Linux CubeMX 自动发现、配置、固件包检测与安装、隔离生成和深度检查；工具链检测支持重新读取用户 shell 的 PATH。
- Added Linux CubeMX discovery, configuration, firmware package detection/installation, isolated generation and deep checks, plus refreshed shell PATH lookup for debug tools.

- 修复 GDB 下载进度消息导致调试中断；抑制持续目标轮询失败时采样状态闪烁，并避免 H7 芯片信息读取扫描其他系列寄存器。
- Fixed GDB download progress parsing, repeated polling-error flicker, and cross-family register probing during H7 chip inspection.

- 新增独立 EmberProbe 断点调试器，支持基础 GDB 调试、launch/attach 与现有采样协作，无需安装 Cortex-Debug。
- Added the independent EmberProbe debugger with GDB debugging, launch/attach, and sampling integration; Cortex-Debug is no longer required.

## [0.7.8] - 2026-09-17

- 修复 Windows ELF 路径盘符大小写导致烧录授权失效，以及正常目标电压被误报为未供电。
- 新增统一 SWD/JTAG 传输配置、J-Link USB 驱动/占用诊断、完整脚本预检与多型号探针选择。
- Fixed Windows ELF path identity during flash authorization and false low-voltage diagnostics.
- Added shared SWD/JTAG transport settings, USB driver/ownership diagnostics, script preflight, and explicit selection for multiple probe types.

- 新增 Agent Skills 采样启停与状态查询，与侧边栏和图表共享采样状态。
- Added Agent Skills sampling start, stop, and status commands synchronized with the sidebar and charts.

## [0.7.7] - 2026-09-14

- 新增工作区共享的变量固定配色与线型、曲线悬停读数、聚焦查看和独立冻结快照导出；隐藏成员保留采样与历史。
- 精简波形工具栏与悬停提示，变量卡片改为右键设置类型和样式、左侧全高色条、右侧实时值和 ×；优化结构体布局，ELF 全部变量列表仅保留名称与类型。
- OpenOCD 传输与采样时钟移入工作线程，降低扩展宿主繁忙造成的采样停顿；Hz 按采集时间计算。
- 修复窗口重新聚焦时 Skill 开关与 OpenOCD 状态闪烁；冻结后仍可悬停读取其他位置与曲线。
- Added workspace-shared series styles, hover readings, focus view, and frozen snapshot export; hidden members retain sampling and history.
- Simplified chart controls and variable cards with context-menu type/style settings, full-height color strips, right-aligned values, and clearer composite layouts; removed addresses from the ELF variable list.
- Isolated OpenOCD transport and sampling timing in a worker thread and calculate Hz from acquisition timestamps.
- Fixed sidebar status flicker on window refocus and kept hover inspection responsive while charts are frozen.

## [0.7.6] - 2026-09-12

- 修复 CubeMX 警告掩盖错误、已完成请求误去重、清单保存失败状态丢失和完整日志截断；快检仅跟踪可识别的生成文件，深检支持取消通知，并增加显式真实 CubeMX 检查入口。

- CubeMX 生成与诊断全流程升级（P0/P1）：
    - **日志判定与布局诊断**：在 `cubemxLog` 中按语义与严重级别分类日志，移除任意 `not found` 即失败的规则；`ERROR/FATAL`、异常堆栈、缺失依赖及迁移要求仍阻断执行；普通警告作为 WARN 记录；成功判定仍严格要求零退出码、生成命令完成与产物新鲜度检查；布局错误返回预期根目录、候选目录及失败原因；stdout/stderr 流式写入磁盘并在失败时保留。
    - **操作记录与写回状态**：新增 `cubemx.start` 与 `cubemx.status` 异步操作记录，支持按 ID 或当前工程查询；源工程状态固定为 `unchanged / committed / rolledBack / recoveryRequired / unknown`，写入前的工程变化按 `unchanged` 报告而非回滚；写回与读回校验完成后标记 `committed`，失败诊断（首个关键信息、警告摘要、日志路径）随记录持久化；扩展重启后未完成记录标记为中断并使用专用中断错误码；CLI 在发起请求前把请求 ID 持久化到工作区 `.emberprobe-cubemx-audit/`，未确认请求重跑自动去重，已完成请求重新执行时创建新操作；新增按操作 ID 取消。
    - **快速一致性检查与深检**：新增 `cubemx.check`，支持 `quick` 和 `deep` 模式；成功生成后保存生成清单；快检对比当前 IOC 与清单，不要求 CubeMX 可用，对包含完整唯一 `USER CODE` 的源码分别比较生成区与用户区并报告改动的块名，用户区修改不作为初始化漂移；深检作为可查询的后台操作执行（CLI 内部轮询，超时可按操作 ID 查询），在隔离副本中生成并对比当前工程，列出不再再生成的遗留文件（`staleCandidates`，仅提示），失败时保留 CubeMX 日志；不修改源工程且不覆盖历史清单。
    - **最小候选变更**：支持 `--changes-file` 与显式键删除 `--deletions`；校验已声明 IP/Pin 集合的计数、连续索引与重复项；差异摘要按 IP、引脚、时钟、元数据分类。
    - **精简输出与兼容接口**：`cubemx.inspect` 支持摘要、属性前缀过滤（`--prefix`）与全量模式（`--full`）；`cubemx.prepare` 默认返回精简变更摘要与验证层级，全量差异保存为本地 JSON；Bridge capabilities 增加新方法，CLI 遇到不支持的方法时提示升级。
    - **Skills 规则优化**：`mcu-cubemx` 采用 start → status 异步轮询与超时查询流程；共享工作流增加症状诊断顺序与“观察事实／假设／下一项验证”规范；修正 `mcu-fault-analyzer` 中 Thread 状态与功能正常的表述，明确重生成后的重新构建与烧录要求。

- 根据 STM32 target 和可选 `.ioc` 检查 CubeMX 固件包，缺包时提供原生交互安装入口；其他配置统一显示“可选”。

### Added

- CubeMX 新增候选 `.ioc` 派生命令，支持指定键值变更并保留其他文本；权限查询与生成校验解耦，返回授权记录及当前适用性。

- 新增 Windows `mcu-cubemx` Skill：检测 CubeMX、选择工作区 `.ioc`，经单次或 24 小时授权执行隔离代码生成，并检查原有代码与保留恢复副本。
- MCU 配置的“其他配置”新增全局 CubeMX 路径和工作区 `.ioc` 路径。

### Fixed

- 插件启动或切换工作区时，自动检查并更新已开启的工作区 Skills（含同版本内容差异和缺失文件）；关闭状态不自动安装。

- CubeMX 在实际输出目录预置旧工程以保留 USER CODE，验证本次生成产物；基线检查区分换行符及已知元数据路径差异，同时继续拦截真实手改冲突。日志流独立记录完成与错误状态，避免截断漏报、FATAL 漏判及零错误计数误报，并覆盖 C++ 用户代码保护。

- 修复 `.ioc` 合法转义键名被拒绝的问题，支持 Properties 转义、续行与分隔符，语法诊断包含行号；允许工程内工具链子目录布局（`UnderRoot=false`），保留版本与外部路径检查。

- CubeMX 检测读取官方 updater.ini 的安装路径与软件版本，并兼容 ST 官方 VS Code 扩展的用户级路径设置，支持非默认目录安装。

- RAM 写入的工作区信任绑定 ELF SHA-256，固件变化和旧版授权均要求重新确认。
- Agent Bridge 校验本地 Host 与端口、使用恒定时间令牌比较，超限请求返回完整 413 响应，并处理上传中断。
- DWARF 缩写属性和复合布局展开增加预算限制，避免异常 ELF 导致内存与 CPU 消耗失控。

### Changed

- Skills 安装改为当前工作区开关，移除全局安装入口与数量标签；其他配置统一图标对齐并使用不同图标，`.ioc` 改为工作区文件列表选择。

- Webview 资产写入与清理改用异步 I/O，缓存相同内容，并防止异步刷新覆盖新视图或恢复已关闭面板。

## [0.7.5] - 2026-09-09

### Fixed

- 测试运行器统一使用独立且规范化的临时目录，避免 macOS 路径别名导致断言反复失败；补充跨平台目录别名与残留清理回归测试。

### Added

- 修复 ELF 更新后波形图导入列表未刷新的问题，保留仍有效的勾选；补充结构体成员绘图提示。
- 波形 CSV 按面板独立归档并标注观察类型，避免侧栏或其他面板的类型覆盖导出值；64 位整数曲线使用精确差值计算，保留相邻大整数的变化。
- Agent Skills 诊断新增请求上下文：`error.details` 携带方法名、实际超时预算与耗时；状态变更请求在传输超时时标记 `resultUnknown`，提示用对应查询方法核对实际状态，而非在客户端自动重发。
- `mcu-flash` 预检新增每个字段（ELF、target、probe、OpenOCD）的来源标记 `sources`（explicit/config/auto/default/none），并在 Agent Bridge 配置获取失败时保留原始 `diagnostics`，不再静默吞掉异常。
- 新增八个 Agent Skills 共享的操作与证据契约文档 `_emberprobe/agent-workflow.md`，覆盖失败处理、重试上限、跨 skill 调用与结果范围表达；每份 `SKILL.md` 在命令示例前说明适用任务、依赖、前置状态、副作用与成功证据。

### Changed

- Cortex-Debug 启动前检查 GDB、objdump 和 nm，缺失时引导选择工具链根目录或 bin 目录并按工作区记忆；将解析出的路径直接传入调试配置，在工具链检查通过后才启动 OpenOCD。
- Windows 工具链查找在进程 PATH 失效时补查系统当前保存的 PATH，支持安装工具链后未重启 VS Code 的情况。

- 将 `mcu-download` 与 `mcu-flash-verify` 整合为 `mcu-flash`，将 `mcu-live-watch` 与 `mcu-var-write` 整合为 `mcu-variables`；读取、写入、编程与校验仍保持独立脚本和原有授权边界，安装器仅自动清理未修改的旧 Skill 目录。
- Agent Bridge 超时不再默认暗示“采样占用”：连接失败、请求超时与服务错误分别描述，缺少服务端结果时明确原因未知；只读请求可在前置不变时最多重试一次，状态变更请求超时不自动重发。
- 安装完整性检查改为按 `manifest.shared` 显式清单比对，共享 Markdown（如 `agent-workflow.md`）缺失或变更也会使相关 Skills 显示需修复或更新；已安装用户需通过现有安装流程更新 Skills。

## [0.7.4] - 2026-08-31

### Fixed

- 重建 ELF 后刷新变量列表时，侧栏与所有实时图表中已选变量会按名称重新绑定当前 ELF 的地址、类型和复合布局，移除已不存在的变量、清除旧值并立即刷新采样计划，不再继续读取旧地址。
- Cortex-Debug 启动增加有界恢复：即使 VS Code 的 `startDebugging` 一直未返回或调试适配器提前退出，也会结束侧栏“执行中”状态、停止残留会话、释放托管 OpenOCD 并恢复采样；Windows Cortex-Debug 1.12.1 使用针对其固定 GDB 启动超时的诊断与 15 秒恢复边界，其他环境保留 60 秒安全上限。

## [0.7.3] - 2026-08-30

### Added

- 采样归档与 CSV 导出：采样开始后自动把完整历史写入临时归档，无需单独开启录制；可随时按变量和时间范围流式导出 CSV，扩展退出时自动删除内部数据。新增 `emberprobe.samplingArchiveMaxMiB` 限制当前扩展会话的归档磁盘占用（默认 1024 MiB）。

### Fixed

- OpenOCD 测试假件的连接增加 error 处理，避免拆除连接时的 `ECONNRESET` 在 macOS/Windows 上崩溃测试进程。

## [0.7.2] - 2026-08-28

### Added

- 实时变量观测支持在 EmberProbe 托管的 Cortex-Debug 运行态下共享 OpenOCD 只读采样：调试运行中即可观察 ELF 可写 RAM 段内的变量，无需停止调试；侧边栏显示共享连接与运行态采样状态，共享 Tcl 读取不可用时自动降级为暂停后经 DAP 读取。

### Changed

- Cortex-Debug 运行态共享读取增加安全边界：仅允许完全位于 ELF 可写 RAM 段内的变量，超出每周期安全预算（4096 字节 / 32 次读取）时明确报错；`mcu-var-write` 在运行态下拒绝写入，运行时共享保持只读。

### Fixed

- Cortex 工具链测试统一比较规范化真实路径，兼容 macOS 将 `/var` 映射为 `/private/var`，修复 CI 在 macos-latest 上的失败。

## [0.7.1] - 2026-08-27

### Added

- 新增 `mcu-peripheral-debug` Agent Skill：解析 CMSIS-SVD 外设/寄存器/位域与枚举，在 Cortex-Debug 暂停态下读取解码，并使用绑定 SVD、会话、停止代次和寄存器旧值的一次性确认安全写入。
- 新增 `mcu-debug-control` Agent Skill：通过 VS Code/DAP 启动和控制 Cortex-Debug 会话，支持暂停、继续、单步、重启、停止以及源码行/函数断点管理。

### Changed

- `mcu-live-watch` 升级至 1.7.0：Cortex-Debug 暂停时通过 DAP 读取标量与复合变量，不再启动临时 OpenOCD 争抢探针；运行态仍拒绝隐式暂停。

### Fixed

- 调试控制改为并发观察 DAP 响应与状态事件，已经由 epoch/最终状态确认成功的 restart/continue/pause 不再因适配器 Promise 迟到而误报 `BRIDGE_TIMEOUT`；重叠控制请求返回 `DEBUG_CONTROL_BUSY`。
- DWARF 解析支持 ELF `SHF_COMPRESSED` 和 GNU `.zdebug_*` 压缩调试节，`volatile -> typedef -> struct/union/array` 复合变量可正常展开。

## [0.7.0] - 2026-08-25

### Added

- Cortex-Debug 接入：安装 Cortex-Debug 后可从 EmberProbe 快速启动断点调试（[#12](https://github.com/BakeSheep/EmberProbe-MCU-Flash-Debug/issues/12)）。
- 波形图支持伸缩、移动坐标轴和时间范围选择，改善波形观察交互。
- 增加 OpenOCD 版本检测与不兼容提醒，要求 OpenOCD 0.12.0 或更高版本。
- 增加 SVD 文件选择、官方 CMSIS-Pack 下载、校验、全局去重库与工作区绑定，并为后续 Skills 预留接口。

### Fixed

- 修复 STM32H7 系列读取芯片信息后采样值不再更新的问题：运行态芯片信息读取不再主动 halt/resume。
- 调试器与 MCU 配置列表改为从当前 OpenOCD scripts 动态发现，支持 WCH 等第三方 OpenOCD 分支并避免展示当前版本未包含的配置（[#13](https://github.com/BakeSheep/EmberProbe-MCU-Flash-Debug/issues/13)）。
- OpenOCD 环境检查新增最低版本门禁（`>= 0.12.0`）：0.11.x、0.12.0 RC 或无法识别版本的构建不再进入下载、调试、实时读写和 Agent Flash Skills；Windows x64 会引导一键切换到插件内置 xPack OpenOCD 0.12.0-7，其他平台显示升级与重新选择路径提示。
- Flash Skills 跨平台测试在 macOS 上统一比较规范化真实路径，兼容系统将 `/var` 映射为 `/private/var`；常规 CI 仅在分支推送和 Pull Request 上运行，发布标签由 Release 工作流独立验证，避免同一标签重复执行整套门禁。
- OpenOCD 0.12 的 `verify_image` 在 STM32H7/F4 等 target 上会使用 `backup=0` 的 RAM work-area，可覆盖与之重叠的 `.data/.bss`；独立校验现在禁用 target work-area 并回退为主机侧比对，下载与 Cortex-Debug 则对所有 target 开启 work-area 备份恢复。
- Cortex-M7 等目标的小字节变量写入改为对齐 32 位读-改-写，并在短暂 halt 期间执行写前/写后回读、严格 Tcl 错误判定和原运行状态恢复，避免 byte-lane 写入被丢弃后误报通信成功。
- 已知运行时无法通过调试器访问内存的 GD32VF103 现在会在启动非侵入实时采样前明确拒绝，不再循环报“读取内存失败”。

### Security

- 所有插件和 Agent Skill 的 OpenOCD 启动入口现在都解析可执行文件及 scripts/cfg 的规范真实路径，使用绝对 `-f`/`-s` 并从可信 scripts 目录启动，防止工作区中的同名 `target/`/`interface/`/Tcl 文件被 OpenOCD 优先加载执行。
- 一次性下载/校验和 Agent Skill 增加有界超时，避免 OpenOCD 或探针异常时任务无限挂起。

## [0.6.3] - 2026-08-24

### Added

- 实时变量全链路支持 `u64`/`i64`/`f64`：64 位整数通过 `valueText` 提供精确十进制值，图表仍使用 Number 近似值绘制；Agent 读写、复合成员、侧边栏和 CSV 导出均保留精度。
- CSV 导出对话框支持选择曲线和全部/最近 10/30/60 秒/自定义时间范围，保存成功后显示导出系列数和数据行数。
- 实时图表支持同时打开多个面板；每个面板保留独立观察列表、类型解码和历史缓冲，共享底层 OpenOCD 会话、启停状态和采样间隔。
- `mcu-live-watch` 1.6.1 新增图表历史 CSV 读取/导出：Agent 可按面板、曲线与绝对/最近时间区间选取数据，返回 CSV 内容或写入指定文件。

### Changed

- `mcu-live-watch` 升级至 1.6.1，`mcu-var-write` 升级至 1.2.0；直接 Tcl fallback 可读取 8 字节标量，写入 Skill 保留原始十进制文本避免 JavaScript Number 精度丢失。
- CSV 双端时间轴改为常显的剪辑轨道样式；非自定义模式时置灰并禁止拖动，自定义模式默认全选且以打开导出对话框的时刻为右端。

### Fixed

- `mcu-live-watch --add-to` 在无显式类型后缀时改由扩展使用 DWARF 类型，避免 4/8 字节浮点变量被误存为 `u32/u64`。
- Agent CSV 导出的时间说明优先使用 `--last` 或以 `Z` 结尾的 ISO 8601 UTC 时间；失败诊断现在同时返回裸 `HH:MM:SS` 实际解析的 UTC 区间、本机时区与偏移。

### Security

- Agent Bridge 描述文件（含访问令牌）改存扩展全局存储目录，工作区只保留不含令牌的指针文件，避免令牌随 git 提交或云盘同步泄露；Bridge 停止时一并清理描述文件与指针。已安装的旧版技能脚本仍可读取旧格式描述文件，升级本版本后请在侧边栏重新安装 Agent Skills。
- Agent Bridge 的 `config.set` 拒绝修改 `openocdPath`（返回 `CONFIG_KEY_FORBIDDEN`）：该键可把后续探针调用指向任意可执行文件；如需更改请在 VS Code 设置或 EmberProbe 侧边栏中由用户完成。
- 用户未显式配置 `emberprobe.tclPort` 时，实时采样与 Agent 临时读取自动选用随机临时端口；OpenOCD 的 Tcl 端口无认证，固定默认端口会让采样期间的任意本机进程都能下发 halt/write_memory。显式配置后仍使用配置端口。
- 变量写入的 workspace 信任增加 24 小时有效期，到期后需重新走两阶段确认；旧版本存储的永久信任在升级后视为已过期。
- Agent Bridge 收到请求时若检测到已安装的 Agent Skills 被本地篡改，会弹出警告并引导重新安装（每会话一次，不阻断）。
- Webview 内嵌的 i18n JSON 序列化时转义 `<`，防止文案中出现 `</script>` 提前闭合脚本标签。
- OpenOCD 预置包解压新增显式路径断言，拒绝解析后落在暂存目录之外的条目（Zip Slip 纵深防御）。
- 重新生成 Webview 资产时清理同 scope 下不再引用的旧哈希资产，避免 `globalStorage/webview-assets` 无限膨胀。

## [0.6.1] - 2026-08-22

### Added

- Agent Skills 升级提示：插件激活与侧边栏刷新时检查已安装 skills 与内置版本的差异（可更新/被修改/不完整），首次发现差异时通知用户并可一键进入管理界面重新安装（每会话最多提示一次）。

### Changed

- mcu-download 与 mcu-flash-verify 两个 Agent Skill 由 PowerShell 重写为 Node.js（v2.0.0）：原先在 Linux/macOS 上因缺少 `powershell`/`pwsh` 而完全不可用，现在三平台统一通过 `node scripts/download.js` / `node scripts/verify.js` 调用；共享逻辑抽取到 `skills/_emberprobe/flash-common.js`，EmberProbe 配置复用不再依赖跨脚本相对路径。
- Linux/macOS 无预置 OpenOCD 包时，侧边栏改为直接给出包管理器安装指引（apt/dnf/pacman/brew）而非仅打开官网。
- `PROBE_PERMISSION_DENIED` 诊断与 OpenOCD 错误提示补充 Linux udev 规则/用户组指引。
- `emberprobe.openocdPath` 配置描述改为跨平台表述。

### Fixed

- mcu-live-watch 结构体成员/数组元素路径（`sensor.x`、`buf[0]`）在 DWARF 布局缺失时错误地报 `VARIABLE_NOT_FOUND`：现在明确报 `COMPOSITE_LAYOUT_MISSING` 并建议用 Debug 构建重新编译；基名解析补充大小写不敏感唯一匹配回退。
- DWARF 解析遇到 GNU 扩展 form（split-dwarf 场景）时不再中止整个编译单元，避免同 CU 后续变量全部丢失复合布局。
- mcu-chip-info `--fields` 不过滤：单独传 `--fields` 时脚本错误回落到 `identity` 组，导致扩展端把整组字段并回结果；现在此时传空 sections。
- mcu-fault-analyzer 与 mcu-chip-info（runtime 段）的 PC/SP/LR/xPSR 恒为空：OpenOCD 的 `catch` 会吞掉命令输出，寄存器读取改为 `echo [reg …]` 形式后才能真正到达解析器。
- PowerShell 版预检脚本中 `Join-Path '..\..\mcu-config\...'` 的反斜杠相对路径在 Linux 上失效导致配置复用静默退化为自动检测（随 Node.js 重写一并消除）。
- ELF 自动发现改为扩展名大小写不敏感，Linux 上不再漏掉 `FIRMWARE.ELF`。
- `lsusb`（usbutils）未安装时探针自动检测静默失败，现在会在预检 JSON 的 `notes` 中给出安装提示。
- verify 的 `EP_VERIFY OK/FAIL` 结果标记改为行首锚定匹配，避免把回显参数或日志中携带的 Tcl 文本误判为校验失败。
- skill 共享运行时（`_emberprobe`）变更检测覆盖目录下全部脚本，此前仅校验 `agent-client.js`。
- 烧录/校验 skill 的测试改为跨平台执行（原先仅在 Windows 上运行且在 Linux CI 上静默跳过）；其余 skill 的 SKILL.md 中 `node` 命令不再标注为 PowerShell 代码块。

## [0.5.3] - 2026-08-22

### Added

- Agent Skills 安装支持选择范围：当前项目或用户主目录（全局，所有项目可用），并可在确认后按范围整体卸载。
- 实时变量图表面板新增"导出 CSV"：按采样时间戳对齐的 RFC 4180 宽表，带 UTF-8 BOM，经原生保存对话框写出。

### Removed

- 侧边栏移除"选择 SVD 文件"与"调试"按钮；调试仍可通过资源管理器右键菜单启动。

## [0.5.2] - 2026-08-05

### Changed

- 变量写入滑条支持连续调节，拖动期间以最高 10 Hz 节流写入，并在松开时立即提交最终值。
- 输入框提交超出当前滑条范围的值时，自动平移左右端点，同时保持区间跨度和滑块相对位置不变。

### Fixed

- 写入成功或失败的圆点提示移至变量名前，避免提示状态与变量名称错位。

## [0.5.1] - 2026-08-02

### Fixed

- 修复 Windows 上 Webview 内容寻址 CSS/JavaScript 因资源 URI 与授权根不一致而返回 401，导致侧边栏退化为无样式 HTML 的问题。
- Webview 资源现在直接从 `globalStorageUri` 派生，并使用同一个 URI 作为 `localResourceRoots`，同时新增路径一致性回归测试。

## [0.5.0] - 2026-08-02

### Fixed

- 修复 GitHub Release 发布 job 未提供仓库上下文，导致 `gh release` 无法创建草稿的问题。
- 修复 Windows CI checkout 将文件转换为 CRLF，导致 Prettier 将全部受检文件误判为格式不符的问题。
- 修复 macOS CI 中 `/var` 与 `/private/var` 指向同一临时目录却被测试判为不同路径的问题。

### Added

- 新增 `release:prepare` 发布准备脚本，同步 package、lock、README 和 Changelog 版本。
- 新增稳定版本标签触发的自动发布工作流，自动创建 GitHub Release、上传 VSIX，并支持草稿事务与安全重试。
- 新增 VS Code Extension Host 冒烟测试，以及 STM32F1/F4、nRF52、RP2040 的 self-hosted HIL 工作流。
- 新增 ESLint、Prettier、checkJs 与 c8 覆盖率门禁。

### Changed

- 探针操作改由 `ProbeCoordinator` 独占租约协调，并支持实时采样启动到运行态的原子转换。
- 从主控制器拆出配置、烧录、故障和 Agent Bridge 服务。
- 侧边栏与实时图表的内联 CSS/JavaScript 在渲染时转换为内容寻址资源，CSP 不再允许 `unsafe-inline`。

## [0.4.9] - 2026-07-30

### Added

- 侧边栏新增实时变量写入列表，可通过数值输入、步进按钮和范围滑块修改变量。
- 写入沿用 DWARF 类型、ELF 可写段校验，并在每次写入后回读确认结果。

### Changed

- 结构体、联合体和数组可在侧边栏及图表中展开并选择标量叶子成员。
- 写入请求串行执行，过期响应不会覆盖较新的界面状态。

## [0.4.8] - 2026-07-29

### Changed

- MCU 变量写入改为聊天栏两阶段授权：首次展示精确写入计划，用户可选择仅本次允许或信任当前工作区。
- 工作区写入授权在首次成功写入后持久化，后续不再提醒，并可通过 `mcu-var-write --reset-permission` 撤销。
- 一次性确认 ID 与 ELF 指纹、变量地址、类型和值绑定，过期、复用或内容变化时拒绝写入。

### Fixed

- 下载与 Flash 校验 Skill 自动复用 EmberProbe 保存的 OpenOCD、探针、目标和 ELF 配置。
- 修复 Flash 校验 Tcl 命令的 PowerShell 字符串格式化异常。

## [0.4.6] - 2026-07-27

### Added

- 芯片信息新增 CoreSight ROM Table JEP106 厂商指纹，可识别已知的 STM32 兼容芯片厂商与品牌。
- 身份信息读取会扫描已知 STM32 家族寄存器，在 target 配置选错时仍可根据 DEV_ID 修正芯片系列。

### Fixed

- ROM 指纹无法确认厂商时保持未知，不再仅根据 STM32 target 误报为 STMicroelectronics。
- 未收录的 DEV_ID 仅从目标家族寄存器回退，避免将其他候选地址的数据误识别为芯片 ID。

## [0.4.5] - 2026-07-24

### Fixed

- Agent `watch.add` 现在会正确添加结构体成员、数组元素或数组范围，而不是退化为整个复合变量。
- 拒绝负数、越界或格式错误的数组路径，避免读取变量范围之外的目标内存。

## [0.4.4] - 2026-07-24

### Changed

- Repackaged the extension for Marketplace validation after the 0.4.3 Repository Signing service returned a transient retry error; no runtime behavior changed.

## [0.4.3] - 2026-07-23

### Added

- Agent Bridge 错误响应新增结构化诊断字段：错误码、分类、失败阶段、可能原因、可重试性、建议动作和 OpenOCD 日志摘要。
- 实时变量与趋势采样可区分探针未找到、目标 MCU 未连接、目标未供电、USB 权限、Tcl 端口冲突、通信超时和 OpenOCD 配置错误。
- `mcu-live-watch`、`mcu-chip-info` 与 `mcu-config` 失败时统一向 stderr 输出机器可读的 `diagnostic` JSON。

### Changed

- `mcu-live-watch` 明确要求 Agent 依据诊断结果推理，禁止把任意读取失败表述为“active Tcl service 未启动”或要求用户手动开启采样。

## [0.4.2] - 2026-07-23

### Changed

- Agent 趋势读取现在可在用户未开启采样时自主启动临时采样，完成后自动关闭并释放探针。
- Agent 临时采样的启动、进度、完成与取消状态会同步到侧边栏和图表；用户可从任一界面提前停止。
- 趋势 Skill 直接通过最新 ELF/DWARF 推断变量类型，并只输出紧凑的趋势汇总，避免源码搜索与冗余逐点输出。
- 用户已开启采样时仍复用现有会话，不会在趋势读取结束后关闭用户的采样。

## [0.4.1] - 2026-07-23

### Changed

- Agent 单次读取全局变量现在只需提供变量名；扩展从最新 ELF/DWARF 自动推断类型，并支持唯一的大小写无关名称匹配。
- 已开启实时采样时复用现有 Tcl 连接；未开启时自动临时启动调试探针，读取一次后立即关闭，不再要求用户手动开始采样。
- `mcu-live-watch` 指令明确禁止在正常单次读取前搜索源码声明，从而减少 Agent 工具调用与 token 消耗。
- 工作区安装 `mcu-live-watch` 后会自动激活 EmberProbe Agent Bridge，无需先打开侧边栏。

## [0.4.0] - 2026-07-23

### Added

- Agent Skills 安装状态现在可区分未安装、部分安装、可更新、本地修改和完整安装，并逐项校验四个 Skill 的必需文件。
- 新增 `mcu-chip-info`，支持按字段或 identity/debug/runtime 分组读取芯片信息。
- 新增 `mcu-config`，允许 Agent 在白名单范围内修改 EmberProbe 配置并立即同步侧边栏。
- `mcu-live-watch` 新增侧边栏/图表变量添加、ELF SHA-256 指纹和上升/下降/稳定/波动趋势分析。
- 新增仅监听本机、按工作区令牌鉴权的 Agent Bridge。

### Fixed

- 修复 Windows 下 `Get-PnpDevice` 权限失败后自动检测直接返回空结果的问题；现在降级使用 `pnputil`。
- 扩充 CMSIS-DAP、DAPLink、MCU-Link、Picoprobe、ST-Link、J-Link、XDS110 和 Nu-Link 的名称匹配与回归测试。
- ELF 符号缓存改用内容指纹；ELF 重建后重新解析变量地址，采样期间文件变化会立即停止。

## [0.3.1] - 2026-07-22

### Added

- 侧边栏「ELF 全部变量」栏目新增刷新按钮：重建 elf 后手动刷新即可看到新增变量，无需重载窗口。符号缓存键加入文件大小，配合 mtime 双重判定，避免仅改内容而 mtime 未变时的脏命中。
- ELF 全部变量数徽标紧贴刷新按钮显示，与标题分离不再拥挤。

### Fixed

- 下载前自动停止实时采样并短暂等待 OpenOCD 进程退出、USB 句柄释放；调试会话（cortex-debug）启动或断开时同样自动停止读取，避免探针争抢。
- 修复图表面板「当前数值」栏宽过窄时地址与实时数值重叠的问题：移除地址可见显示，仅保留为悬停提示。

## [0.3.0] - 2026-07-21

### Added

- 界面双语支持（简体中文 / English）：侧边栏右上角新增语言切换按钮，可在中英文之间即时来回切换，无需重载；实时变量图表面板同样内置切换按钮，并与侧栏语言保持同步，语言选择持久化保存。
- 新增统一多语言词典模块（`src/i18n.js`），主进程与 Webview 共用同一份中英文案，覆盖侧栏 UI、芯片信息、OpenOCD 环境状态卡、下载进度日志、实时采样状态、命令错误与原生通知等。主进程向 Webview 发送结构化的 key + 参数，由 Webview 按当前语言即时渲染。
- 首次使用时按 VS Code 显示语言自动选择界面语言（`zh-*` → 中文，其余 → 英文）；用户手动切换后以手动选择为准并持久化保存。

### Note

- `EmberProbe OpenOCD` 伪终端的日志汇总，以及极少数底层运行时错误细节仍保留中文；常见状态与失败原因均已双语化。

## [0.2.1] - 2026-07-20

### Fixed

- 修复 Windows 上 OpenOCD 探测缓存永不命中的问题（where.exe 解析后的绝对路径与配置原始值比较不等）。
- 修复探针互斥守卫的 TOCTOU 竞态：标志位在首个 await 之后才置位，并发操作可绕过守卫导致探针争抢。
- Windows 上裸命令名通过 where.exe 解析完整路径，修复 PATH 中 OpenOCD 探测失败。

## [0.2.0] - 2026-07-20

### Added

- 新增侧栏「芯片信息」区：通过 OpenOCD 非侵入读取芯片信息，按优先级分层展示——顶部状态（未连接/正在读取/读取完成/读取失败）、芯片系列与内核摘要卡、以及适配器时钟/内核修订/目标状态/调试探针的 2×2 核心网格；次要内容收入默认折叠的「详细信息」，分为芯片信息（Device ID/Revision ID/Flash 容量/字节序/UID 可复制）、调试连接（调试器/传输协议/适配器时钟/目标电压/Target）与运行信息（目标状态/PC/SP/LR，仅在芯片已暂停时读取寄存器，绝不主动暂停运行中的程序）。

## [0.1.2] - 2026-07-20

### Added

- 新增 OpenOCD 侧边栏状态卡，集中展示检测、安装、验证和错误状态，并提供一键安装、选择路径与重新检测操作。
- Windows x64 版本内置 OpenOCD 离线预置包，安装前验证可执行文件，失败时保留原安装。
- 新增侧栏独立实时数值列表：展示当前 ELF 的全部全局/静态变量，点击后加入数字查看，不与图表变量列表互相影响。
- 新增 `mcu-live-watch` Agent Skill，可通过 OpenOCD Tcl-RPC 读取当前实时变量值。

### Changed

- 图表面板自适应 Webview 可用空间，当前数值栏支持折叠与左右拖拽调整宽度，折叠按钮会通过分栏方向和高亮状态区分展开/折叠。
- ELF 变量浏览区支持折叠及从底部分界线拖拽调整高度；变量类型与地址使用对齐列展示。
- 自动检测配置收纳到 MCU 配置区并与手动配置做视觉区分，移除冗余的“推荐”标记与“关键操作”区。
- 图表导入窗口将变量类型、地址和大小拆分为对齐列，并使用跟随 VS Code 明暗主题的遮罩。
- 扩展运行时代码改为单文件 bundle，确保 npm 依赖完整进入 VSIX；最低 VS Code 版本调整为 1.85。

### Fixed

- 修复嵌套的“ELF 全部变量”面板折叠后箭头仍保持向下的问题。
- 修复浅色主题下采样间隔输入框出现白色原生微调按钮的问题。
- 修复侧栏与图表的开始/停止采样状态不同步，以及部分 ELF 全局变量无法出现在列表中的问题。
- 结构体和数组现在会被识别为不支持直接采样的复合类型，避免按标量错误读取。
- 修复首次安装或选择 OpenOCD 后当前操作仍使用旧路径，以及工作区配置遮蔽全局配置的问题。
- OpenOCD 缺失提示和安装进度改在侧边栏展示，不再从右下角弹出通知。

## [0.1.1] - 2026-07-17

### Added

- 实时变量查看：解析 DWARF 调试信息，在“从 ELF 导入变量”列表中显示各变量的 C 类型（如 float / uint16_t），并据此设定默认观察类型（float→f32）
- 导入列表提升显示上限并显示变量总数，避免变量被静默截断

### Changed

- 无 DWARF（未用 -g 构建）时类型按大小推测，并在导入列表给出提示

## [0.1.0] - 2026-07-17

### Added

- 新增「实时变量查看」：以 OpenOCD 服务模式 + Tcl-RPC 在 Cortex-M 运行中非侵入读取 RAM，按 ELF 符号显示变量数值并绘制实时曲线
- 独立面板支持从 ELF 导入变量、按名添加、选择类型（u8/i8/u16/i16/u32/i32/f32）、可调采样间隔
- 新增纯 JS 的 ELF32 符号解析与 OpenOCD Tcl-RPC 内存读取（受 MCUViewer 启发的独立实现，未使用其代码）
- 新增配置项 emberprobe.tclPort / emberprobe.sampleIntervalMs / emberprobe.maxSamples
- 实时查看与烧录互斥，避免探针占用冲突

## [0.0.4] - 2026-07-17

### Changed

- OpenOCD 终端不再镜像原始输出，改为逐行解析关键事件
- 成功时汇总展示固件名、芯片/器件 ID、Flash 容量、探针、适配器时钟、写入与校验字节数及耗时
- 失败时解析并列出错误原因，并按错误类型给出排查建议（配置脚本缺失、端口占用、连接失败、供电异常、JTAG/SWD 链路、USB 驱动、超时、读保护、Flash 写入/擦除、校验、未停机等）

## [0.0.3] - 2026-07-17

### Fixed

- 修复 ELF 路径含空格时 OpenOCD program 命令解析失败的问题
- 修复 Nu-Link 调试探针无法自动识别（设备名含连字符）
- OpenOCD 终端日志按行解析着色，正常输出不再全部标红
- 调试会话复用 emberprobe.openocdPath 配置，启动前检测 Cortex-Debug 扩展
- 移除 MCU 列表中的 OpenOCD 自测配置项（faux、test_syntax_error 等）
- 修复 QuickPick 取消时资源泄漏、下载可并发执行、进度消息丢失等问题
- Agent Skill 脚本补充 gd32e23 识别规则，配置名校验兼容非 ASCII 名称
- 资源管理器右键菜单仅在文件夹上显示

## [0.0.2]

- Initial release
