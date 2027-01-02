# 探针选择与连接设计

用户行为见[探针连接](../guide/getting-started.md#探针连接)和 [J-Link](../guide/getting-started.md#j-link)。

## 选择优先级

按以下顺序解析探针。

1. 请求显式指定的 `probeSerial`。
2. 接口脚本指定的序列号。
3. 当前接口配置对应的工作区所选探针。
4. 唯一匹配的探针。存在多台同类探针时，尝试[按目标芯片区分](#自动模式与目标芯片校验)。

枚举按探针家族、VID/PID 和产品选择参数过滤。FTDI 通道及实际接口参数进入连接指纹，但多个通道只计为一台物理探针。通用 FTDI USB 串口芯片只有在接口脚本选择其 USB ID 时才列为探针。接口参数改变后，需重新选择工作区探针。

### 枚举不可用与设备缺席

系统查询不可用或未识别到匹配设备时，交由 OpenOCD 按接口脚本默认方式选择，并传入已指定的序列号。Linux 上个别 USB 设备的 sysfs 查询超时时，只跳过该设备并记录诊断。结果不完整时，保留已枚举的候选，将所选序列号交由 OpenOCD 核验。所有设备均无法读取时，视为枚举不可用。

### 后端与序列号

| 后端 | 规则 |
| --- | --- |
| J-Link | 保留十进制序列号及 Windows 驱动检查 |
| CMSIS-DAP、ST-Link、XDS110、Nu-Link、TI-ICDI | 共用唯一设备及精确序列号预检 |
| FTDI、FT232R、VSLLINK | 按脚本实际 USB ID 枚举；FTDI 须配置 VID/PID |
| KitProg | 后端无法执行序列号过滤，忽略已配置序列号，只允许一台匹配设备 |
| 其他 OpenOCD 适配器 | 直通 OpenOCD，显式序列号按 `adapter serial` 传入 |

Windows 设备实例尾串只是系统选择线索，不证明 USB 描述符原文。若真实序列号为 `ATK 20190528`，自动识别不能将 `ATK_20190528` 原样传给 OpenOCD。Windows 会把空格转为 `_`。唯一设备自动连接时省略序列号过滤；不含 `_` 的尾串按精确序列号用于点选的探针、侧栏列表及写入许可。用户显式配置的真实序列号可匹配其 Windows 别名，保留内部空格，作为单个 Tcl 参数传递。控制字符及 Tcl 元字符会被拒绝，J-Link 数字身份沿用原规则。

多台匹配设备并存时，选中的设备须有可用于 OpenOCD 过滤的序列号。无序列号设备或只有含 `_` 的 Windows 别名时，应断开其他匹配设备，或在接口脚本中配置真实 USB 序列号。无法消除歧义时返回 `PROBE_SELECTION_REQUIRED`，从界面发起的操作会展开调试器列表。确认所选设备缺席时，保留工作区记录并返回未连接状态。

## 自动模式与目标芯片校验

当请求未指定序列号、工作区也未固定探针时，按目标芯片识别连接。侧栏的「自动」按钮当前隐藏，自动解析仍适用于未固定探针的工作区。

读取芯片、故障读取、烧录、校验、调试和采样在各自的 OpenOCD 进程中，于 `init` 后、操作第一条命令前读取 CPUID、DBGMCU IDCODE 和 96 位 UID。校验本身不暂停、复位或写入目标。比较内核型号、DEV_ID 和 UID，跳过未读到的字段及修订版本。没有已知 DBGMCU 或 UID 地址的目标只比较 CPUID。任一已读字段与工作区记录不匹配时，通过 `shutdown error` 停止操作并返回 `PROBE_TARGET_MISMATCH`。`src/chip/targetIdentity.js`（`classifyTargetMismatch`）将不匹配细分为两类：
- `suspected_sleep_or_bus_fault`（`category: "target_connection"`、`retryable: true`，附 `allZeroFields`）：关键身份字段读出全 0（常见于低功耗休眠、NRST 拉低或总线异常），不记作有效读数；
- `different_chip`（`category: "user_decision"`、`retryable: false`）：明确换板。

`hasVerifiedTargetIdentity` 拒绝将缺失或全 0 读数写入记录（覆盖 `rememberTargetReading`、`acceptTargetMismatch`、`recordObservedTarget` 与 `rebindTarget`）。侧栏显示记录芯片与当前芯片，用户可用「改用当前芯片」更新记录；MCP 路径可通过 `probe_select({ rebindTarget: true })` 在确认板卡恢复后重新扫描并调用 `rebindTarget` 解除锁定（观测仍为全 0 时拒绝重绑）。

存在多台同类探针时，优先选择连接已记录芯片的设备。没有历史记录时，选择唯一一台连接匹配 STM32 系列的设备。先用已有读数，操作前校验可识别过期读数。缺少读数时并行短时连接各候选以识别芯片。Windows 下使用 SEGGER 驱动的 J-Link 无法读取时，返回 `PROBE_DRIVER_UNSUPPORTED` 并显示驱动提示。其他无法区分的情况返回 `PROBE_SELECTION_REQUIRED`，界面操作会展开设备列表。

固定的工作区设备、请求显式指定的序列号和外部 GDB 服务器连接均跳过此自动芯片校验。

## 工作区探针记录

工作区探针记录按本机保存在工作区内部状态（`mcu.selectedProbe`），不写入设置文件，也不覆盖用户设置。在列表中点选设备时记录接口脚本、序列号、探针类型、USB 设备 ID、来源 `user` 及实际接口配置指纹；在该设备上操作成功后刷新这条记录。独立操作通过显式序列号连接其他设备时，不替换侧栏选择。未点选时为自动模式，不记录探针：经过芯片校验的操作记录目标芯片（`source: "auto"`，见上文），其他成功操作只记录接口脚本（`source: "success"`），每次操作重新确认当前物理设备。旧版本的记录（v1、v2 及带序列号的 `success` 记录）保存的是最近一次连接的探针，读取时忽略其序列号和设备，因此这类工作区从自动模式开始。`ProbeSelectionStore.set()` 仅写入 `mcu.selectedProbe`，不再回写旧键 `mcu.successfulProbeConnection`（仅 `get()` 保留只读升级回退、`clear()` 同步清理旧键）。协议和速度覆盖项在 VS Code 插件设置中配置。写入授权绑定解析后的实际连接及接口配置。

probe-rs 通过 `discovery.probeSelection` 提供设备选择规则。侧栏与 Agent 的选中状态只认可来源为 `user`、接口与当前配置一致且设备 ID、类型和序列号与库存相符的记录。唯一设备、OpenOCD 自动模式的目标芯片和旧版序列号设置都不能代替点选。缺少可验证序列号或身份重复的设备不能点选。其他后端未提供该规则时，沿用默认的 OpenOCD 解析流程。

已选择 ELF 时，下载命令在让出 RTT、停止采样和显示烧录进度前调用后端的 `flash.assertDownloadReady` 进行同步检查。probe-rs 缺少手动选择时展开探针列表，选好后由用户重新发起下载。此检查仅读取配置和选择记录，实际操作仍须重新枚举并核对设备身份与配置代次。

## 枚举与“已连接调试器”列表

目标扫描由当前主后端的 `discovery.scanTargets` 提供。宿主固定操作和配置代次，在等待库存、解析路径、获取租约和实际读目标前后校验。即使从 A 切换到 B 再返回 A，旧扫描也会失效。已经发出的读取可以结束，但失效批次不得写入目标缓存。

每次发布列表都会同步替换宿主的动作快照，哪怕显示内容相同。Webview 只接收动作 ID、展示文字与禁用状态，提交时用后端、设备、动作三个 ID 定位当前动作。宿主独立检查禁用状态、配置代次、忙状态和租约，只派发给对应的 `handleCardAction`。不能选中的设备仍可提供配对按钮。Agent 的 `probe.list` 不下发侧栏卡片和动作。

`probe.list` 只读取操作系统 USB 元数据；Windows 复合接口按物理父设备合并。无法读取的信息保持未知，不猜测序列号。多后端注册时，当前主后端独占物理库存 `devices`、`available` 与错误语义（例如 `probe-rs` helper 缺失时返回 `PROBE_RS_NOT_INSTALLED`、`available: false` 与空 `devices`，非活动后端不会补充或篡改物理设备列表）；非活动后端仅通过只读 `listPassiveProbes` 贡献隔离的展示 `cards`，且其动作请求须经宿主按最新快照校验来源、白名单、忙状态与租约后方可执行。能力检查使用 `noinit`，不会自动初始化目标。仅在用户主动选择 WinUSB 时才更改驱动；枚举、预检和硬件操作不会自动更改驱动。自定义接口脚本属于用户信任的代码，应避免在配置阶段显式操作硬件。

侧栏可见时，“选择调试器”下方的“已连接调试器”一行根据只读 USB 元数据列出所有已连接的调试器，与所选接口脚本无关。每次检测结束三秒后再次检测，连续五次无变化后放宽到十秒（macOS 枚举需启动 system_profiler，为十秒和三十秒）；点击刷新按钮或做任何选择都会立即检测。因此先配置再插入探针也会自动出现，无须重新选择调试器；Windows 尚未完成枚举时会在下次检测重试。切回保留的侧栏会立即补查，隐藏或关闭侧栏则停止轮询，过期检测结果不会覆盖新结果。这些检测不连接目标芯片，也不更改 USB 驱动。

主动刷新还会尝试读取各探针连接的芯片。可打开的探针各自使用短时 OpenOCD 会话，采用当前目标配置，不暂停、复位或写入目标。正在被 EmberProbe 或其他程序占用的探针不显示新读数。侧栏在序列号后显示内核型号，悬停提供完整芯片信息。芯片信息解析（`src/chip/parser.js`）同时记录 `flashSizeSource`（`register_family`/`register_target`/`register_scan`/`openocd_log`）、`flashSizeAddress` 与 `flashSizeRawKb`。

列表以对勾标记下次操作将使用的设备，依据包括工作区选择、唯一设备和目标芯片匹配。无法区分的设备仍列出，选择控件禁用并说明原因。自定义接口脚本自行选择设备时，列表只展示结果。所选设备断开后保留记录并显示「未连接」。

用户在侧栏选择不同家族的设备时切换到该家族的默认接口脚本，如 `jlink.cfg`、`cmsis-dap.cfg`、`stlink.cfg`、`xds110.cfg` 或 `nulink.cfg`。同一家族内保留当前脚本。Windows x64 下 J-Link 卡片可独立选择该设备的 USB 驱动，无法由内置助手校验的设备会显示原因。

Windows 下优先用内置只读 helper 枚举探针，避免每次操作都启动 PowerShell。

调试器备注按探针家族和规范化后的可靠 USB 序列号保存在扩展的本机全局状态，跨工作区共享。
缺少可靠序列号或当前枚举中存在重复身份时禁用编辑。备注仅用于侧栏显示，不参与设备选择或写入授权。
编辑使用最新已枚举的设备身份，保存前复核身份，不启动新的探针枚举或目标读取。

## 协议与时钟

已知 Cortex-M 目标默认 SWD，其他目标保留接口脚本默认协议；显式协议覆盖优先。OpenOCD 以 `noinit` 校验所选协议，只检查软件配置，不探测接线或探针能力，也不自动降速、切换协议或复位。

非零速度设置保留 target 原有复位事件及其时钟、看门狗和 Flash 初始化，只限制其中的 `adapter speed` 提速请求，保留低于上限的速度。除[烧录时钟](flash-and-debug.md#烧录时钟)所述的烧录时钟外，不自动重试或切换协议；在这些事件之外修改速度的自定义脚本仍属于用户信任的代码。

`emberprobe.dapPowerDownOnExit`（默认关闭）开启时，OpenOCD 退出前主动对 CoreSight DAP 发断电命令（`src/hardware/openocdLaunch.js`），避免部分芯片/探针退出后保持调试域上电而影响低功耗测量；该选项同步纳入连接配置指纹（`src/hardware/probeConnection.js`）。

独立采样写入授权绑定配置的链路时钟以及原有探针身份。采样时钟设置变化使旧会话过期并停止，下一次显式启动应用新设置。工作区探针记录只保存探针选择信息，更换设备会清除波形中上次测得的频率。该设置可在 VS Code 中修改，Agent 配置快照只读提供它。

## Windows J-Link 驱动切换

驱动只在用户主动选择时更改。切换到 WinUSB 运行内置的未签名 helper，可能请求管理员授权；Windows 可能提示未知发布者或依本机策略阻止。helper 只更改受支持 J-Link USB 产品中已确认的调试接口，未知接口或驱动保持原样。切换前导出原驱动。若 J-Link 当前使用的已校验 SEGGER 驱动与备份记录的 `oemNN.inf` 不同（例如更新 SEGGER 软件后），或上次备份中途中断，下次切换到 WinUSB 时先把当前驱动导出到单独目录，完成后再替换备份及其记录；刷新中断时下次重做。

helper 固定校验配对 libwdi DLL 的 SHA-256，在加载提权代码前核对。发布流程核对两个原生文件及其在 VSIX 中字节的 SHA-256，这不证明发布者身份。缺少原生 helper 的开发构建在选择 WinUSB 时报错。Linux 使用 udev 权限，macOS 没有这一步。

重复切换到 WinUSB 时复用已准备的驱动包。下拉框保持加载状态，直到 OpenOCD 能打开所选接口；该检查不初始化 MCU。

驱动切换从枚举所选接口到验证结果持续持有 `ProbeCoordinator` 租约，与采样、RTT、调试、烧录、芯片读取和目标扫描互斥。侧栏在租约被占用期间禁用驱动下拉。若点击时状态尚未同步，后端仍会拒绝切换，侧栏会结束加载并显示原因。

侧栏选择探针或 OpenOCD 路径，以及 Agent 修改连接设置时，在异步枚举或校验之后、写入前重新检查会话状态。独立 RTT 持有租约时也禁止修改这些连接设置。

Windows 下因 SEGGER 驱动被阻止的操作还会显示 VS Code 右下角警告，提供“切换到 WinUSB”和“忽略（当前工作区不再提醒）”按钮。切换使用侧栏已有的驱动切换流程，但针对被阻止操作所解析的那台 J-Link，不再按设置重新解析，因此插有多台 J-Link 时同样可用；切换前会重新核对该设备的 USB 接口，设备已断开则不切换。完成后需手动重试原操作。在列表中选择的探针会立即记为当前工作区探针（即使操作随后因驱动失败），侧栏和后续操作使用同一台 J-Link。若 J-Link 被阻止但其接口无法通过切换校验（USB 型号不在已验证列表、调试接口不唯一、驱动提供者或 INF 无法验证），警告不提供切换按钮，而是说明原因，并把各接口的实例 ID、服务、驱动提供者和 INF 写入“EmberProbe 芯片信息”输出面板；此时需用 Zadig 等工具手动更换驱动。“忽略”保存在当前工作区，重新打开后仍有效，不影响其他工作区，也不绕过驱动检查或隐藏插件页面中的操作错误。仅关闭通知而未选择“忽略”时，下次操作仍会提醒；并发操作只显示一条待处理通知。

## 内置 OpenOCD 运行时

部分旧版系统 OpenOCD 0.12.0 构建在 CMSIS-DAP HID 后端匹配 `adapter serial` 时，会以 `*** buffer overflow detected ***: terminated` 崩溃（上游修复 `e01e180f` 纠正了宽字符转换长度单位）。J-Link 不走该后端，因此 J-Link 成功与此故障可同时存在，仅凭版本字符串 `0.12.0` 无法判断系统发行包是否已回移植修复。

插件为 Windows x64、Linux x64 与 macOS ARM64 三个平台内置基于上游锁定基线与补丁构建的 OpenOCD 运行时（源码身份、补丁列表与三端归档及可执行文件 SHA-256 记录在 `resources/openocd-targets-manifest.json`，构建与打包流程见 [内置 OpenOCD 构建设计](openocd-build.md)）。路径为默认 `openocd` 或空值时，连接硬件前自动离线解压并校验到扩展全局存储中按预置包 SHA-256 分隔的目录；自动准备不改写用户设置，显式配置的路径（如 `/usr/bin/openocd`）继续优先。准备失败时中止操作，不回退到有缺陷的系统构建。

原生崩溃报告为 `OPENOCD_NATIVE_CRASH`，不自动重试；单次读取诊断保留可执行路径、退出码、退出信号和有界原始日志。

## TCP 接口

采样连接使用预检解析的后端种类：`tcp`（CMSIS-DAP TCP / ST-Link TCP）的 Tcl RPC 超时为 5000 ms，其他后端仍为 2000 ms，超时报错仍是 `OPENOCD_RPC_TIMEOUT`。独立 TCP 采样在 `init` 后用 `info commands poll_interval` 守卫把目标后台轮询设为 500 ms（`poll_period` 只控制服务器主循环，不改变目标轮询）；当前随包 OpenOCD 尚无 `poll_interval`，保持默认 100 ms，较新的自定义 OpenOCD 才生效。调试模式不改轮询。持续轮询失败仍须至少 3 次且跨越 3000 ms 才锁定，500 ms 轮询下约 3 秒触发。

配置 TCP 主机但仍使用 `backend auto` 时返回 `PROBE_BACKEND_AMBIGUOUS`，避免自动切换 USB/TCP。两类 TCP 接口均跳过本机 USB 枚举，授权绑定端点、实际配置及显式序列号。主机和端口留在脚本中配置，不新增设置面板。

后端命令语义见 [OpenOCD 适配器文档](https://openocd.org/doc/html/Debug-Adapter-Configuration.html) 和 [ST-Link 后端实现](https://github.com/openocd-org/openocd/blob/master/src/jtag/drivers/stlink_usb.c)。

## Near-DAP

Near-DAP 作为 `workspace-selected` 主后端注册在 `src/backends/nearDap/`（`emberprobe.backend = "near-dap"`），对外提供星闪无线（SLE）、USB 有线直连与局域网 Wi-Fi 三种链路模式，不干扰 `openocd` / `probe-rs` 基线，也不受 `xrdap` 叠加层（`overlayTargets: ["openocd"]`）接管。

- 支持 `MODE_SELECT` 的板卡通过 USB 在同一个 AT 会话内验证 MAC、写入 `E5MODE` 并回读。固件独立保存连接方式、星闪绑定和 Wi-Fi 凭据。双向绑定分别设置两端的对端 MAC，逐板校验对端地址。用回读结果更新设备记录，避免重新打开串口导致复位。重连中的 Wi-Fi 卡片不提供 TCP 端点。仅网络发现和手动填写地址不写板卡配置。
- 侧栏以本机 MAC 标识物理调试器，每块板只渲染一张平级卡片，显示一种模式。Wi-Fi 就绪时替换同板的串口展示，显式选中的有线模式优先。未知身份按端点展示，保存的地址不额外生成设备。绑定地址、实际星闪对端和本机地址分别处理。工作区选择保留两种端点各自的 MAC，换板后须重新选择。未确认在线的配置不标记为正在使用。显式操作使用卡片快照绑定的身份，找不到指定调试器时不得回退到另一块板。
- USB 设备经主动识别后，有线和星闪主板的身份随系统串口清单维护。串口消失或同一端口的接入标识变化时，清除旧设备身份。清单读取失败时保留上次结果。同一次 USB 接入中，板卡报告 Wi-Fi 就绪并给出地址后，即使跨网段没有 UDP 回包，仍保留此地址供连接时核验 MAC。30 秒后丢弃过期的信号强度、占用标记和仅从网络获知的地址。主动扫描按代次更新，避免旧扫描覆盖较新结果。
- **零 I/O 被动发现与显式扫描**：`listPassiveProbes` 与 `discoverEndpoints` 严格保持只读零 I/O，不打开串口、不发送 UDP 广播、不派生枚举子进程，仅基于系统清单快照、工作区配置、活跃会话遥测（`nearDapLink`）与后端内存缓存生成标准卡片和 `cardActions`。显式扫描遇到串口打开后板卡重新入网时，在同一串口会话内只读查询 Wi-Fi 状态，等待约 10 秒，快速检测不等待。Near-DAP 作为主后端时，独立的串口接入事件只识别明确选中的端口或带有 Near-DAP 标识的设备，每次接入最多一次。通用串口探测与局域网 UDP 4441 发现由卡片 `scan`/`configure` 动作、刷新按钮（`targetScan` 租约）以及连接/配对/配网向导触发。
- **采样与流式会话**：`workerRegistry` 注册 `"near-dap"` Worker 工厂（`NearDapSamplingSession`），使用通用 `batchedFrames` / `drainOnStop` / `noWriteHaltRisk` 策略；板端自主定时推流上限为 48 项，遇到旧固件返回 `STREAM_STATUS_PARAM_ERR` 时逐级回退（48 → 32 → 16）并将溢出项交由主机轮询。
- **桥接 OpenOCD 烧录、调试与 RTT**：通过 `createBridgedOpenOcdFacets` 复用 `BridgedOpenOcdWrapper`、受 `isVerifiedBridgedTcp` 保护的 `cmsis-dap-tcp.cfg`、`reset_config none`、8 MHz 高速 SWD 提速（含 3 次 CPUID 校验与自动降速回退）以及观察端点身份校验。星闪与有线模式按需拉起本机 `127.0.0.1` `NearDapTcpBridge`（串口路径通过 `serialPort` 字段传递，避免与 OpenOCD 数值 Tcl `port` 冲突），已知 MAC 的 Wi-Fi 模式通过本地桥复用核对过本机 MAC 的 TCP 连接，未知身份的手动地址仍直连。烧录与校验将 Near-DAP 端点标记为匿名（`anonymous: true`），Agent 仅支持逐次确认并在开桥时核对观察到的端点与绑定 peer。
- **直接 SWD 控制与向导隔离**：芯片读取、目标控制与故障诊断直接走 `NearDapSamplingSession`；`prepareConnection` 输出确定性连接身份（仅在实时/临时采样会话附加随机 `nearDapSessionId`），确保 `ChipInfoService` 读后控制核对一致。配对、Wi-Fi 配网、LED 定位与重启向导位于 `src/backends/nearDap/actions.js`，通过 `ProbeCoordinator` 持有通用 `backendSetup` 租约，向导提交串口/Wi-Fi 变更前再次核对板端 MAC，Wi-Fi 密码仅经串口发给板卡而不写入工作区设置。

## 写入授权与连接身份

无序列号探针及自动选择的含 `_` Windows 别名，使用当前系统连接身份绑定待确认操作：Windows 最后接入时间、Linux USB 总线/地址及 sysfs inode/变更时间，或匹配的 macOS IORegistry entry ID。重新插拔后，即使端口或实例路径相同，原确认也会失效。无法读取连接身份（包括系统查询未找到匹配设备）时仍可检查设备，但固件下载、下载固件的调试启动、目标暂停/复位及内存写入返回 `PROBE_IDENTITY_UNVERIFIED`，配置准确 USB 序列号后即可使用；不下载固件的 attach 仍可使用。

`src/hardware/probeConnection.js` 将单次核验与持久授权严格分离（由 `AgentAuthorizationPolicy` 与各领域授权服务共用，详见[Agent 信任边界](agent-trust-boundaries.md#工作区信任与访问开关)）：
- `canExecuteOnVerifiedConnection(connection)`：判断当前连接在 `fullAccess` 下是否满足单次执行条件（具备可靠序列号、完整 USB 清单证明唯一的 `attachmentId` 或已核验非零 `targetIdentity`）；
- `canRememberWrite(connection)`：无序列号探针及匿名连接始终返回 `false`，24 小时持久授权永不可写入；普通模式下这类探针的 Agent 内存写入仅提供 `once`。Flash 和外设写入沿用原有逐次确认。界面中的写入、下载、调试启动点击仍各自代表一次显式操作，不新增第二次审批弹窗。

写入确认绑定 ELF 与连接身份；工作区持久授权同样绑定连接，旧的仅绑定 ELF 的授权失效。外部 DAP 写入绑定调试会话与工作区。会话运行中更改连接设置（含对 CMSIS-DAP 探针修改 `emberprobe.cmsisDapQuirk`）后，旧会话通过 `ProbeConnectionService.markStale` 写入不可逆的过期标记并在 `BackendRouter.assertSessionCurrent` 中统一拒绝继续写入（即使配置 A → B → A 切回，旧会话仍报 `PROBE_SESSION_STALE`，须停止并重新启动新会话）；读取仍使用原连接。连接成功记录（`recordConnectionSuccess`）在会话策略中默认关闭，仅由显式 opt-in 的内建后端在确认连接后写入工作区记录。

XR-DAP 的独立芯片读取、控制与故障诊断沿用 `chipInfo` 租约。控制前重新核对先前读到的芯片身份和 AP。复位只提交一次，通过 DHCSR 观察复位结果。故障诊断用 DCRSR 和 DCRDR 获取停核寄存器，若该次检查暂停了原本在运行的核，退出前会尝试恢复运行。

## Agent 与配置接口

- `workspace_status({ sections: ["config"] })`（Bridge `config.get`）返回 `selectedProbe`。`probe_list`（Bridge `probe.list`）只读取系统 USB 元数据，并用 `selected: true` 标记当前所选设备；`scanTargets: true` 额外读取芯片身份。
- Agent 按用户指定的设备，通过 MCP 的 `probe_select` 提交 `probe_list` 返回的准确 `deviceId`（或传 `rebindTarget: true` 在板卡恢复后重新核验并更新目标记录）。该工具复用侧栏选择服务，重新核对设备是否连接、是否可区分及当前连接是否可编辑，再写入工作区记录。选择异族设备时，沿用侧栏更换默认接口脚本的规则。
- `workspace_config`（Bridge `config.set`）可更新 `adapterSpeedKhz` 和 `cmsisDapQuirk`。更改前沿用连接可编辑性检查。`cmsisDapQuirk` 在配置快照中可读，支持 `auto`、`enable` 和 `disable`，仅对 `cmsis-dap` 家族在探针与后端参数之后注入 `-c "cmsis-dap quirk enable|disable"`。`auto` 保留脚本默认行为。该设置用于烧录、芯片信息、Fault 与托管或独立会话。`flash_program` / `flash_verify` 的显式 `probeSerial`、速度和协议参数按单次操作解析。预检记录参数来源与错误，其职责限于检查连接配置。

## 探针通信失败与退出确认

Tcl 变量缺失、命令名或参数数量错误报告为 `OPENOCD_SCRIPT_ERROR`（`configuration`），
保留首个异常及最多五行、每行最多 500 字符的 `scriptError` 上下文；原始输出末八行仍留在
`openocdTail`。该诊断优先于后续通用 init、timeout、Flash 与 shutdown 错误，
但不覆盖明确的原生崩溃、USB 占用／权限／断开和探针通信失败；修正脚本前不可自动重试。

OpenOCD 的 `error writing data`、HID 读写失败、CMSIS-DAP 命令失败和 libusb IO/PIPE 错误统一报告为
`PROBE_COMMUNICATION_FAILED`（`probe_connection`）。明确的 busy、access、no-device 和原生崩溃仍优先；
通信错误优先于随后出现的 init、timeout、Flash 错误，保留操作阶段与有界原始日志。
通用 `failed to write` / `error writing` 仅在同一行明确包含 Flash 时归为 Flash 写入失败。
连接诊断详情同时携带实际选择的 `adapterBackend` 与非 `auto` 的 `cmsisDapQuirk`；若日志包含 `CMSIS-DAP command/transfer count mismatch`，建议列表额外提示启用 `emberprobe.cmsisDapQuirk` 与显式设置 `emberprobe.adapterSpeedKhz`（如 `1000` 或 `4000`）。
恢复需要先清理会话、确认进程退出或重新连接探针，不自动重试，也不自动复位 USB、切换驱动或解除写保护。

同一 provider 的 `ProbeCoordinator` 互斥芯片读取、下载、采样、Agent 临时读取、目标扫描、后端向导（`backendSetup`）和调试，冲突时在 `PROBE_BUSY` 错误中携带结构化 `details`（当前持有者与操作）；同时支持 `retainIdle` / `waitForIdleRelease` 协调空闲句柄交接（如 Near-DAP 保活句柄在调试启动前优雅释放）。
共享调试组持有一个租约，组内核复用服务器。临时 OpenOCD 操作在关闭后才释放租约，
采样、独立 RTT 及调试停止确认进程退出后释放；退出未确认则保留服务器和租约，用户可重试停止。
这不是跨 VS Code 窗口或跨应用的 USB 锁，进程退出也不能证明探针固件或 USB 端点恢复。
扩展宿主被强制终止时，不能承诺运行完正常的异步清理流程。

## 验证边界

软件测试覆盖 Windows、Linux 和 macOS 的枚举样例，以及身份选择、参数顺序、日志诊断、Worker 消息、授权绑定和 HIL 成功标记。随包 OpenOCD 的接口检查验证 Tcl 命令兼容性。真实驱动、固件和板卡的兼容性按 [HIL 流程](../../test/hil/README.md)分别验收，包括发布版 VSIX、Windows 10、复合接口 J-Link 和 Ozone 互操作。
