# 硬件与目标访问后端架构设计

面向贡献者与编码代理，说明 EmberProbe 前后端解耦架构、硬件后端服务提供者接口（SPI）、核心不变量与验证边界。接入新后端的实操步骤见[后端开发指南](../development/backend-development.md)。

为已有后端适配新料号、CPU 架构或厂商 OpenOCD 时，参见[芯片兼容性架构与分阶段重构方案](target-compatibility.md)。其中的迁移方案和验收目标与本页记录的现行契约分开维护。

相关设计文档：[探针选择与连接](probe-selection.md)、[调试会话](debug-sessions.md)、[采样流水线](sampling-pipeline.md)、[RTT](rtt.md)、[动态变量写入](dynamic-variable-writes.md)、[Agent 信任边界](agent-trust-boundaries.md)。

## 解耦范围与边界

EmberProbe 的运行链路中存在多类非 OpenOCD/GDB 后端能力，必须区分**硬件/目标访问后端**与**正交子系统**：

- **纳入统一硬件后端 SPI（`src/backends/`）**：探针与端点发现（USB / TCP / Wi-Fi / 串口）、实时变量采样、Flash 烧录与校验、托管/外部调试服务、RTT 数据通道传输、芯片信息读取与目标运行控制、Cortex-M 故障读取、Windows 探针驱动助手。
- **保持正交边界（不强行塞入硬件后端）**：
  - **CubeMX 1 / CubeMX 2 工程与代码生成**（`src/services/cubemx*.js`，见 [CubeMX 流水线](cubemx-pipeline.md)）；
  - **ELF/DWARF 解析与布局加载**（`src/elfWorker.js`、`src/dwarf/`）；
  - **SVD 解析与外设寄存器视图**（`src/svdWorker.js`、`src/services/svd*.js`）；
  - **采样磁盘归档与波形历史引擎**（`src/services/samplingArchive.js`、`src/chartHistoryWorker.js`）；
  - **内置 GDB/MI 与 DAP 调试适配器客户端**（`src/debug/`）：调试后端提供目标连接（如 GDB 端口或未来原生 DAP 适配器），GDB 客户端与变量/STL/RTOS 视图共享同一前端协议。

这样划分后，新增硬件后端（如 XR-DAP 加速层、Wi-Fi/网络调试器或厂商自研探测协议）只需实现与硬件通信相关的分面，自动复用 ELF/DWARF、波形历史、SVD 外设、确认授权与 Agent/MCP 能力。

## 四层解耦架构

```mermaid
flowchart TD
    subgraph UI["表现层（能力驱动，无后端名硬编码）"]
        SB["Sidebar Webview\n(openocdCard / chipView)"]
        LW["Live Watch Webview\n(samplingSpeedControl / runtime)"]
        RTTUI["RTT Terminal Webview"]
        AGENT["Agent Bridge / MCP"]
    end

    subgraph HOST["宿主编排与安全层（backend-agnostic）"]
        COORD["ProbeCoordinator\n单物理租约"]
        AUTH["Write / Flash / Peripheral / RTT\n确认与信任存储"]
        ORCH["LiveWatchController / DebugLaunch /\nRttController / FlashCommand / ChipInfo / AgentOps"]
        EXT["ExternalDebugService\n外部调试独占锁"]
    end

    subgraph SPI["后端契约与路由层 (src/backends/)"]
        REG["BackendRegistry"]
        ROUTER["BackendRouter\n主后端 / 自动叠加 / 外部 / 代次"]
        CONTRACT["contract.js\n端点归一化 / 能力矩阵 / 限制 / 遥测"]
        WREG["workerRegistry.js\nWorker 会话工厂"]
    end

    subgraph BACKENDS["硬件后端实现 (src/backends/<id>/)"]
        OOCD["openocd\n主后端 · USB/TCP"]
        EGDB["external-gdb\n显式外部 · TCP"]
        PROBERS["probe-rs · USB"]
        NEARDAP["near-dap\n主后端 · 串口/星闪/Wi-Fi"]
        XRDAP["xrdap\n自动叠加 · 串口高速采样/RTT"]
        FUTURE["自定义 PR 后端"]
    end

    SB & LW & RTTUI & AGENT --> ORCH
    ORCH --> COORD & AUTH & EXT
    ORCH --> ROUTER
    ROUTER --> REG & CONTRACT
    REG --> OOCD & EGDB & PROBERS & NEARDAP & XRDAP & FUTURE
    ORCH --> WREG
    WREG --> OOCD & PROBERS & NEARDAP & XRDAP & FUTURE
```

`MainViewProvider` 只持有 `this._backendRegistry` 与 `this._backendRouter` 并在配置变更或视图恢复时转发状态，不承担后端选择与协议逻辑。

## 能力分面与正交元数据模型

后端不按僵硬的固定类型（如三选一枚举）切分，而是通过**正交元数据 + 可选能力分面（Facets）**描述，避免未来出现部分能力后端、高速叠加层、无线远程调试器或原生 DAP 后端时重写核心路由：

| 维度 | 取值与语义 | 解决的场景 |
| --- | --- | --- |
| `activationMode` | `"workspace-selected"` / `"auto-overlay"` / `"explicit-external"` | 区分工作区主后端（`openocd`、`probe-rs`、`near-dap`）、按条件自动加速/回退的叠加层（如 `xrdap`，可通过 `overlayTargets` 显式限定适用主后端集合）、显式配置触发的外部服务（`external-gdb`、QEMU/Renode） |
| `overlayTargets` | `string[]`（仅 `auto-overlay` 必填） | 明确列出允许叠加的主后端 ID。空数组、自身 ID、无效 ID 和其他模式的声明都会被拒绝。常规路由、预检接管、采样上限与被动发现共用该名单。XR-DAP 只允许 `["openocd"]`。 |
| `transportKinds` | `"usb"` / `"tcp"` / `"serial"` / `"dap"` / `"virtual"` / `"custom"` | 声明支持的链路类型，支持 USB、Wi-Fi/局域网 TCP、串口、DAP 代理与仿真虚拟目标 |
| `normalizeSetting` / `validateSettings` | 可选配置钩子 | 由 `ConfigurationStore` 与 `BackendRouter` 委托执行后端专属配置归一化与语义校验，新后端无需修改核心配置存储 |
| `exclusivity` | `{ holdsPhysicalProbe, persistentHold, incompatibleWithActive }` | 声明是否占用本地物理探针、是否持久锁定工作区探针、与哪些活跃操作互斥（如 `xrdap` 为 `["debug"]`，一般叠加层可按能力声明 `["rtt", "debug"]`） |
| `facets` | `discovery` / `sampling` / `flash` / `debug` / `rtt` / `chipInfo` / `fault` / `driver` | 后端只实现自身具备的分面；缺失分面自动按能力矩阵返回 `unsupported` 或 `BACKEND_UNSUPPORTED` |
| `match(facetName, ctx, primary)` | 返回 `boolean` 或 `{ eligible, priority?, reason? }` | 叠加层按当前变量计划、探针型号或配置动态声明是否接管，支持多叠加层按优先级仲裁 |

### 典型后端形态映射

- **全栈主后端**（`openocd`、`probe-rs`、`near-dap`）：`activationMode: "workspace-selected"`，实现全部或大部分分面；未实现的功能在 `resolveCapabilities()` 中声明 `state: "unsupported"` 与原因。其中 `near-dap` 通过 `createBridgedOpenOcdFacets` 复用 OpenOCD-over-TCP-bridge 的烧录、调试与 RTT 分面，并通过 `commands` 元数据由宿主动态注册后端命令。
- **自动加速叠加层**（如 `xrdap`）：声明 `activationMode: "auto-overlay"`、`overlayTargets: ["openocd"]` 与 `exclusivity.incompatibleWithActive: ["debug"]`（同时声明 `showInBackendPicker: true` 与 `detectConnectedHardware` 以支持侧栏后端选择器硬件提示），实现 `sampling`、`rtt`（`XrDapRttTransport`，要求精确控制块地址与可写探针）、`chipInfo`、`fault` 与 `discovery` 分面。仅在计划和硬件匹配时接管采样；计划变化或 RTT 不满足原生叠加条件时触发会话切换回主后端。预检或启动遇到声明的可回退错误时，控制器先确认已创建的会话退出，再尝试下一条路由，并用 `overlayFallbackFailed` 防止立即切回。
- **仅烧录 / 仅 RTT / 仅遥测后端**：`activationMode: "auto-overlay"` 或 `"workspace-selected"`，只挂接对应分面，其余能力由主后端或能力矩阵自然降级。
- **Wi-Fi / 无线 / 串口远程调试器**：`transportKinds` 包含 `"tcp"` 或 `"serial"`，实现 `discovery.discoverEndpoints(ctx)` 与 `normalizeEndpoint`，并在采样/调试选项中携带 `linkProfile`。
- **原生非 GDB 调试后端（预留）**：`debug.mode` 支持 `"gdb-server"`、`"native-dap"` 与 `"external-gdb"`。内置适配器当前消费 `"gdb-server"` / `"external-gdb"`，未来需要直接走原生 DAP 的后端无需改动 `BackendRouter` 契约。

## 端点与无线/网络链路契约

`src/backends/contract.js` 统一定义端点归一化函数 `normalizeEndpoint(raw)` 与链路配置 `defaultLinkProfile(transportKind)`，消除“所有探针都是本机 USB 序列号”的隐含假设：

- **统一端点结构**：
  `{ transportKind, endpoint, host?, port?, path?, baudRate?, discoverySource, serial?, deviceId?, label?, family?, tls?, anonymous, linkProfile }`
  - `tcp`（含 Wi-Fi / 以太网 / mDNS）：使用 `parseTcpTarget` 严格校验 `host:port`（兼容 IPv4、域名、`.local` mDNS 主机名与 `[IPv6]:port`，拒绝控制字符、空白与非法端口，异常抛 `ENDPOINT_INVALID`）。
  - `serial`（蓝牙串口 / USB-UART / 网络串口）：校验 `path` 非空且无控制字符，允许可选正整数 `baudRate`。
  - `usb` / `dap` / `virtual` / `custom`：归一化唯一标识，保留 `serial` / `deviceId` / `endpoint`。
- **链路画像（`linkProfile`）**：
  - `highLatency`：TCP/Wi-Fi/串口默认 `true`，USB/虚拟默认 `false`。
  - `defaultRpcTimeoutMs`：高延迟链路默认更宽松超时（TCP / 串口 5000 ms，USB / 低延迟 2000 ms），避免无线抖动触发误判断开。
  - `allowAutoClockBoost`：高延迟链路默认 `false`，避免在无线往返抖动下误调 SWD 采样时钟（与 OpenOCD TCP 后端既有策略一致）。
- **发现聚合与被动发现隔离**：
  - `BackendRouter.discoverEndpoints(ctx)` 只查询当前主后端、允许叠加的后端和明确声明 `discovery.staticEndpoints: true` 的外部配置。各查询并发执行，逐项归一化。单个端点查询或非活动卡片提供方超时后，本轮丢弃其结果，原任务结束前跳过同一提供方的同一查询。路由器无法强制中止任意适配器内部的 I/O。
  - 工作区自动检测优先调用 `discovery.autoDetectWorkspace`。OpenOCD 通过 `listWorkspaceScripts` 接入脚本检测。两者均未实现时只尝试识别 ELF，不枚举 OpenOCD 接口或写入其目标配置。
  - `BackendRouter.listPassiveProbes(ctx)` 将**主后端物理库存（`devices`、`available`、`error`）**与**非活动后端展示卡片（`cards`）**严格隔离：主后端独占 `devices` 与错误语义（例如 `probe-rs` helper 缺失时保留 `PROBE_RS_NOT_INSTALLED`、`available: false` 与空 `devices`，绝不由非活动系统 USB 快照补回）；非活动提供方只接收冻结的只读快照，且对其同步抛错、异步拒绝与超时独立隔离。Agent `probe.list` 统一经由被动库存路由并剥离侧栏专属卡片与动作数据。
  - `BackendRouter.refreshContributorDiscovery(ctx)` 在显式刷新场景统一编排非活动贡献方刷新并遵守忙状态、待切换拦截与并发/超时边界；任何主动硬件探测（含 `refreshDiscovery`、热插拔串口握手与硬件在位检测）必须先经由 `ProbeCoordinator.tryAcquire("targetScan")` 获取物理租约，避免在未持租约状态下打开串口或释放他人空闲句柄；被动 Wi-Fi 广播监听按需惰性启动。
  - `BackendRouter.runWithPreparedTargetOverlay(facetName, primary, preparedOptions, handlers)` 与 `resolveTemporaryWriteOverlay(...)` 统一编排 `chipInfo`、`fault` 与临时写连接上的 `auto-overlay` 动态接管（受 `overlayTargets` 与 `exclusivity` 约束），主后端与组合根不直接导入具体叠加层实现；`facets.driver` 统一承接 Windows 驱动支持判定、库存对账与驱动切换；`resolveExternalBackend` / `findExternalBackendForConfiguration` / `findExternalBackendForSession` 统一承接外部 GDB 调试配置归一化、会话识别与能力判定。
  - MCP `flash_plan` / `flash_program` / `flash_verify` 在线统一经由只读 Bridge 路由 `flash.plan` → `BackendRouter` → `facets.flash.planAgentFlash()` 完成预检，避免绕过 SPI 误触本地 OpenOCD 或 USB 探测；健康检查状态与动作统一经由 `BackendRouter.healthStatus()` 与 `handleHealthAction()` 派发。
  - `ConnectedProbes` 先基于物理 `devices` 完成选择、别名、驱动和目标校验，再附加展示 `cards`；卡片动作经 `probeCardAction` 提交后端、设备和动作标识，由宿主按最新快照校验来源、白名单、忙状态与租约，拒绝伪造或陈旧请求。
- **可复用 OpenOCD 执行器与桥接分面工厂（`src/hardware/openocdFlashExec.js`、`src/backends/openocd/bridgedFacets.js`）**：
  - `openocdRunner.js`、`openocd/index.js` 与 `bridgedFacets.js` 共用 `src/hardware/openocdFlashExec.js` 的命令生成、verify Tcl、时钟跟踪与结果判定，以及 `src/hardware/openocdDiagnostics.js` 的逐运行实例 `createTcpPeekDrainFilter`。
  - 无线、串口或网络 CMSIS-DAP-TCP 桥接后端直接调用 `createBridgedOpenOcdFacets(host, config)`，复用统一 `flash`（含侧栏下载与完整 Agent 烧录/校验）、`debug`（由 `BridgedOpenOcdWrapper` 统一管理开桥、内部会话、并发停止共享、晚到取消与 `PROBE_EXIT_UNCONFIRMED` 传播）及 `rtt` 分面。
  - 所有桥接专属选项（`cmsisDapTcp`、`resetConfig`、`allowFlashSpeedBoost`、`allowHighRtt`、`skipWorkAreaBackup` 以及 Windows `peek_socket` 10035 配对过滤）均受 `isVerifiedBridgedTcp` 门禁保护，**仅在已验证的 TCP 桥接上下文生效**，普通 USB OpenOCD 即使误传上述参数也保持原行为与 `-work-area-backup 1`。
- **可复用硬件通信与流式采样共享层（`src/hardware/`、`src/sampling/`）**：
  - `src/hardware/` 提供跨后端共享的基础传输与协议组件：`serialTransport.js`（Win32 CH341S64 安全 OVERLAPPED + Linux `termios2` 非标准高波特率串口）、`serialDiscovery.js`（Win32 CfgMgr32 / Linux sysfs 串口候选枚举）、`wifiScanner.js`（本机 2.4 GHz Wi-Fi 扫描）、`cortexMCore.js`（Cortex-M CPUID/芯片信息/故障寄存器/核控制）、`cmsisDapSwd.js`（ADIv5 MEM-AP 批量读写与 `STICKYERR` 恢复）、`cmsisDapTcpBridge.js`（含 `"DAP\0"` 帧编解码与 DAPP v1 流水线协商的本地 TCP 桥）。
  - `src/sampling/` 提供板端自主推流后端共享组件：`streamReadPlan.js`（对齐读块拆分、地址范围与采样计划收集）、`streamWriteOps.js`（标量写校验与前置条件写回验事务）、`streamThroughput.js`（单调锚点滑窗吞吐估算与微秒单调时钟）、`streamWatchdog.js`（传输无关的保活与静默有界自动恢复）。
- **Near-DAP 协议 v3 与串口 / 无线链路稳健性不变量（`src/nearDapTransport.js`、`src/nearDapWifiTransport.js`、`src/nearDapStreamOps.js`、`src/nearDapSession.js`、`src/nearDapFlash.js`）**：
  - `Win32SerialPort`（`src/hardware/serialTransport.js`）保留规避 CH341S64 驱动 DPC 蓝屏的非阻塞 `COMMTIMEOUTS`，将 `ReadFile` 与 `WaitCommEvent` 分离到独立 `OVERLAPPED`/事件句柄；在等待空转或超时后通过 `ClearCommError(cbInQue)` 兜底抢救已入队字节、`flushInput()` 显式取消挂起等待、限制同步空转次数。
  - **协议 v3 强契约（Breaking）**：`parseBinStatus` 严格要求 54 字节 v3 状态载荷（`protoVer >= 3`），旧版 v1/v2 固件直接抛出 `NEARDAP_FIRMWARE_UPGRADE_REQUIRED`；Wi-Fi TCP（端口 4441）通过单次 `STATUS_REQ (type=6)` / `STATUS_RSP (type=7)` 获取同等 54 字节状态（含 `localMac`、`features`、`fwVersion`、`wifiRssi`、`recommendedPipeline`）。
  - **会话级策略与临时 HOST 租约下沉至固件**：`NearDapTransport` 仅需单次 10 字节 `NEW_SESSION`（`nonce(8B) + flags + profile`）携带 `BIN_SESSION_FLAG_TEMP_HOST`、`BIN_SESSION_FLAG_SLE_RX_DMA`、`BIN_SESSION_FLAG_WIRED` 与场景画像（`DEFAULT` / `FLASH` / `DEBUG_RTT` / `STREAM`）；固件在 `NEW_SESSION` 时自动完成临时 HOST 晋升、SLE 间隔选择、弱信号（`RSSI < -75 dBm`）退避及烧录速率冻结，并在 `EXIT_BIN` 或断连时原子恢复角色、解冻速率并重置画像，宿主不再执行 AT/二进制 `SET_ROLE` 回滚或手动 `setSleFlashFreeze` / `setConnInterval` 策略循环。
  - **板端自主限速与故障隔离**：Unlimited 模式通过 `STREAM_FLAG_AUTO_MAX_RATE` 将实际安全采样率计算交由固件完成；`STREAM_FLAG_ISOLATE_FAULT` 使固件在 SWD 故障时本地隔离故障槽位并置位批次 `FAULT_ISOLATED` 标志与 `STG2` 64 位 `faultedVarMask`，宿主在不中断健康变量流的前提下通过异步 `STREAM_STATS` 同步隔离掩码并报错。
  - `NearDapTransport` 仅对严格幂等命令（`STATS`、纯读 `MEM_OP`/`MEM_BATCH` 与非传输类 DAP 查询）在超时后允许换发新 `seq` 与独立重同步预算，绝不对 `START` 或任何写事务盲目换序重发；`streamStart` 超时后自动探测并清理孤儿流。
  - `NearDapSamplingSession` 通过共享 `StreamLivenessWatchdog`（`src/sampling/streamWatchdog.js`）独立监测保活状态与实际 `STREAM_DATA` 到达时间（静默阈值 `>= 2500 ms`），在 `30 s` 滑动窗口内执行最多 3 次有限自动恢复（含最长 `4 s` SLE 链路等待与 `neardap_stream_recovered` gap 上报），耗尽后通过 `NEARDAP_STREAM_STALLED` / `NEARDAP_SLE_LINK` 明确断线，防止永久卡死在 `0 Hz`。
  - 混合模式宿主轮询（含静态溢出项与指针/C++ `RuntimeObjectReader` 对象）在固件声明 `FW_FEAT_STREAM_MEM_BATCH` 时优先走不停流内联批量读（`executeInlineHybridPoll`），仅在固件拒绝或忙时回退 `_withSwdBus`。
  - 内置 OpenOCD 的 CMSIS-DAP TCP 驱动支持可选的 [DAPP v1 协商](openocd-build.md#dapp)。星闪烧录时，`withNearDapFlashEndpoint` 直接向 `CmsisDapTcpBridge` 透传固件 54 字节状态中计算好的 `recommendedPipeline`（受 `negotiatedLimit` 上限约束），由固件基于 `hostReady`、4M PHY、2 Mbaud、1024 B、RX DMA、`0x0C` 间隔与 RSSI 统一裁决流水线深度。
  - `src/backends/nearDap/flashKeepAlive.js` 按操作区分三类串口句柄保活（内置默认 30000 ms，无需额外设置），用于避免 CH34x 重复打开串口重置 WS63：
    - `createFlashKeepAlive`：仅限指定串口的星闪烧录（`requireWireless: true`）；先停止 TCP 桥、确认 `EXIT_BIN`（固件同步解冻速率并恢复临时 HOST 角色）并排空串口 I/O，再独占保留 AT 模式串口句柄；自动选择端口、有线和 Wi-Fi 烧录不保留。
    - `createDirectKeepAlive`：用于 `chipInfo` 与 `agentRead`（`requireWireless: false`），有线和星闪模式均可在指定串口上保活 AT 句柄。
    - `createSamplingKeepAlive`：用于 `liveWatch` 与 `liveStart`（`requireWireless: false`），有线和星闪模式下退出二进制流后保留持有静默 AT 句柄的空闲采样 Worker。
  - 空闲期不访问 SWD，也不发送心跳；外部串口工具需等释放后才能连接。后续操作仍需获取对应租约（并在非强制发现或异步停机前等待 `ProbeCoordinator.waitForIdleRelease()`），重新握手、创建二进制会话并验证设备身份。切换配置或操作、保活到期、扩展关闭时立即释放空闲句柄。复用句柄时遇到串口 I/O 错误或设备无法进入二进制模式，只在调用任务前重开一次串口；身份不匹配和写入失败不重试。

## 核心不变量与安全边界

1. **单物理租约不变量（`ProbeCoordinator`）**
   无论由哪个后端执行烧录、采样、调试、RTT、芯片读取、故障读取或驱动切换，只要占用本地物理探针，必须通过 `ProbeCoordinator` 持有对应租约，绝不允许后端绕过租约直接开启第二个探针进程。
2. **外部调试独占不变量（`ExternalDebugService`）**
   启用外部 GDB 调试并持有 `externalDebug` 租约期间，物理探针操作（包括任何主后端与叠加层）全部被 `assertPhysicalAvailable()` 拦截。
3. **配置代次与切换挂起（`backendGeneration`）**
   - `BackendRouter.observeConfiguration()` 在 `emberprobe.backend` 变化时递增 `generation` 并立即触发 `onGenerationChanged`，清空 `WriteAuthorization`、`PeripheralWriteAuthorization`、`RttInputAuthorization` 与 `FlashAuthorization` 中所有未消费的待确认令牌。
   - 若切换发生时探针或调试会话正忙（`isBusy() === true`），`activeBackendId` 保持旧后端不变，`status().pending` 变为 `true`，全部能力返回 `state: "blocked"`（`reason: "backend.switchPending"`），并在侧栏展示阻塞提示；待活跃会话完全释放后自动生效，杜绝半切换状态。
4. **连接身份与写/烧录安全边界**
   - `normalizeConnectionIdentity()` 统一抽象 USB 序列号、TCP 端点、串口路径与 DAP 会话身份。
   - 匿名连接（`anonymous: true`，例如未提供设备唯一序列号或证书的纯 `host:port` / 串口端点）不得静默跳过写入或烧录确认，具体写保护仍服从 [Agent 信任边界](agent-trust-boundaries.md) 与 [动态变量写入](dynamic-variable-writes.md)。
   - 自定义后端的变量写入绑定到规范化的后端、设备或端点及目标；`ProbeConnectionService.markStale()` 结合 `BackendRouter.assertSessionCurrent()` 为已失效会话打上不可逆标记（即使配置 A → B → A 切回，旧会话仍拒绝写入并报 `PROBE_SESSION_STALE`）。芯片控制在租约内重新解析连接，与最近一次读取所用的身份、后端和代次核对后才执行。
   - `facets.flash.download` 提供侧栏下载。Agent 烧录与校验在路由层强制校验完整契约（`supportsAgentFlash: true` + `prepareAgentRequest` + `prepareAgentIdentity` + `executeAgentFlash`），缺项在 RTT 让出与任何副作用之前返回 `BACKEND_UNSUPPORTED`。宿主独占 `FlashAuthorization`、私有 ELF 快照、SHA-256 核对、租约与 `FirmwareRecord`，并在开桥后执行前复核实际目标身份，禁止确认后无约束二次准备或将匿名端点记入持久化信任。
5. **进程退出确认（`PROBE_EXIT_UNCONFIRMED`）**
   采样会话或托管服务停止时若无法确认底层进程/句柄释放，必须返回 `false` 或抛出 `PROBE_EXIT_UNCONFIRMED`，保持租约与错误态，禁止提前释放探针给后续操作。

## 统一采样 Worker 与 RTT 传输抽象

临时采样和独立采样均由当前操作选中的分面创建。需要跨写入确认保留连接的适配器实现 `sampling.retainForWriteConfirmation(session)`。通过 `sampling.writeRuntimeContext(session)` 补充连接 ID 和目标身份。宿主仍负责租约、超时、停止代次和调试会话校验。桥接 Debug 与 RTT 使用业务后端的 `backendId`、内部运行时的 `workerFactoryId`，两者不互相替代。

### 采样 Worker 协议（`src/samplingWorker.js`、`src/samplingSession.js`、`src/backends/workerRegistry.js`）

- **业务身份与 Worker 工厂解耦**：对外 `backendId` 表示业务后端身份，底层 Worker 通过经过注册表校验的 `workerFactoryId`（默认回退到 `backendId` / `"openocd"`）调度；桥接后端可将独立采样发往自身 Worker，同时将桥接 Debug / 独立 RTT 的隔离会话交给 `"openocd"` Worker。
- **唯一策略源与宿主安全锁**：`contract.js`（`DEFAULT_SESSION_POLICY` / `normalizeSessionPolicy`）与 `workerRegistry.js` 共同维护生命周期策略；`recordConnectionSuccess` 默认关闭（仅 `openocd` 与 `xrdap` 显式 opt-in）。`SamplingSession` 锁定宿主安全策略（`_hostCapabilities`），Worker 增量能力上报采用合并更新且不能覆写或放宽宿主安全策略。
- **双通道样本交付与通用批量帧流水线**：同时支持单帧 `onSample(samples, t, consumers)` 与高频批量帧 `onSampleFrames(frames, consumers)`（每帧 `{ t, samples }`），由通用模块 `src/services/batchedFrameDelivery.js` 共享多速率解码、背压、丢帧统计、历史曲线与磁盘归档，不再与 XR-DAP 耦合。
- **停机排空（`drainOnStop`）**。正常停止时，Worker 解除交付背压，调用 `session.stop()` 并等待宿主确认尾帧。控制器保留本会话的消费者和最后一个有效代次，使实时视图、历史及归档收到同一批尾帧。断线、启动失败和显式丢弃会跳过尾帧交付。退出未确认的会话继续持有租约，直到后续停止成功。
- **可选能力缺失保护**：Worker 暴露的方法（如 `readOnce`、`writeAndVerify`、`rttControl`、`peripheralTransaction`、`readChip`）若底层会话未实现，统一返回 `BACKEND_UNSUPPORTED`。

### RTT 传输抽象（`IRttTransport`、`src/services/rttController.js`）

`RttController` 不再直接操作 `net.Socket`、端口扫描或 OpenOCD `rtt server start` 命令，而是通过 `IRttTransport` 驱动：

- OpenOCD 适配器提供 `OpenOcdRttTransport`（`src/backends/openocd/rttTransport.js`），保留本地 TCP 端口绑定、失败回滚、指数退避重连与停滞看门狗（`supportsStallWatchdog: true`）。
- probe-rs 适配器在共享会话内调度有界 RTT 轮询和输入写入，并复用 `RttController` 的控制块解析、退避重试、环形缓冲、虚拟终端、日志录制与 Agent 审批流。
- XR-DAP 适配器提供 `XrDapRttTransport`（`src/backends/xrdap/rttTransport.js`，`transportKind: "native-stream"`、`requiresWritableAndExactBlock: true`），在采样队列内共享连接读写环形缓冲。
- Near-DAP 适配器通过 `createBridgedOpenOcdFacets`（`src/backends/openocd/bridgedFacets.js`）复用桥接 OpenOCD RTT 传输。
- 手动启动 RTT 时，若采样叠加层声明 `rtt: false`（或不满足原生叠加条件，如缺少精确控制块地址），控制器先检查主后端能否同时承载采样与 RTT，再等待原会话退出。切换期间取消请求会阻止后续挂接。自动启动只借用现有兼容会话。`requiresSharedSampling()` 在切换和共享期间阻止重新选中不兼容的叠加层，通道回调只向本次挂接的缓冲区交付。

## 能力驱动前端与消息协议

Webview 不再按后端名称做 `if/else` 分支，而是消费宿主推送的结构化能力与范围数据：

- `src/webview/runtime.js`：`fresh` 判定由 `source === "openocd"` 改为 `!!source && source !== "none" && canRead === true`，自动兼容任意采样后端来源。
- `backendStatus` 与 `backendHealthStatus`：宿主通过 `usesOpenOcdEnvironment` 与 `usesLegacyHealthChannel` 驱动健康检查通道，侧栏 `openocdCard.js` 在保留 `openocdStatus:` 兼容层的前提下按 `usesLegacyHealthChannel` 决定接收通道，并支持自定义 `backendHealthStatus` / `backendHealthAction` 与 `pending` 待切换提示。
- `chipView.js`：根据 `backendStatus.capabilities.targetControl` 与 `info` 元数据（`omitTargetState`、`targetLabelKey`、`titleFallbackField`、`capabilities.targetControl`）渲染目标状态与控制按钮，不再按后端名分支。
- `configuration.js` 与 `modernView.js`：区分未声明（`null`）与显式声明的 `configFields`（含空数组或省略 `debugger` 字段），支持 `hideDebuggerRow`、通过 `BackendRouter.handleConfigCommand` 派发的自定义配置按钮，以及结构化阻塞提示按钮（`action: { labelKey?, label?, command }`）；后端选择器通过 `BackendRouter.detectConnectedPickerBackends` 汇总声明 `showInBackendPicker: true` 的硬件探测状态，新后端无需修改侧栏表单或 `MainViewProvider` 命令表。
- `probeCard.js`：原生支持 `usb`/`wireless`/`wifi`/`serial`/`info` 图标与声明式 `cardActions`，动作提交经由宿主 `ConnectedProbes.runCardAction` 校验。
- `writeList.js` 与 `rtos.js`：依据 `liveStatus.noWriteHaltRisk` / `requiresAlignedWordWrite` 控制写入暂停风险图标与 32 位对齐写入提示，依据 `capabilities.rtos` 控制 RTOS 面板可用性。
- `bootloaderView.js` 与 `DeploymentController`：多镜像与片外 `.stldr` 能力在 `contract.js` / `router.js` 中分别声明为 `flashDeployment`（需 `facets.flash.download` + `prepareDeploymentIdentity`，通过 `hasFlashDeploymentFacet` 门禁）与 `externalFlash`（额外需 `supportsExternalDeployment: true` + `checkExternalLoader`，通过 `hasExternalFlashFacet` 门禁）。`openocd` 同时支持两项，`probe-rs` 仅支持片内 `flashDeployment`、`externalFlash` 返回 `unsupported`（原因 `deployment.externalBackend`，恢复动作 `switchToOpenOcd`），`near-dap`、`xrdap`、`external-gdb` 两项均返回 `unsupported`。侧栏 `bootloaderView.js` 仅消费 `backendStatus.capabilities`，不按后端名分支。
- `samplingSpeedControl.js` 与 `liveWatch/renderer.js`：根据 `limits` 动态更新滑块与频率边界，根据 `activeBackend`（`showBadge`）、`telemetryMetrics`（含 `inline: true` 指标）与 `watchLimitNotice` 展示速率条与槽位限制提示。

## 验证边界

- **静态架构边界门禁（`scripts/backend-boundaries.js`）**：接入 `eslint.config.js`，覆盖核心服务、控制器、`router.js`、`composition.js`、`extension.js`、`mainViewProvider.js`、`modernView.js`、`src/debug/`、`src/mcp/`、`src/deployment/`、`src/hardware/flashCommon.js` 与通用 Webview，禁止后端 ID 分支（含未知后端名）、私有适配器与具体后端服务模块直连、具体会话类直接构造以及绕过标志（`usesOpenOcdFlow` / `usesPassiveInventoryForAgent` / `usesNativeDebugFlow`）；所有非兼容层遗留例外已清零，任何过期例外直接导致 lint 失败。
- **软件测试（CI 必跑，不依赖硬件）**：覆盖契约归一化、路由仲裁、主后端忙时挂起、配置代次清空授权、叠加层作用域与回退、真实 `worker_threads` 工厂分发与 `drainOnStop`、RTT 传输与 OpenOCD 12 组 USB 基线（`test/openocd-entrypoints.test.js`）、全套契约一致性与被动发现零 I/O 守卫（`test/hardware-backends.test.js`、`test/helpers/backend-contract-suite.js`），以及真实组合根 + 模拟无线后端全链路零干扰与反向生命周期验收（`test/backend-isolation-guard.test.js`）。
- **真机验证（HIL / 手工验证，不由软件测试替代）**：具体 USB / Wi-Fi / SLE 物理探针吞吐、无线丢包恢复、特定芯片 Flash 算法、J-Link 驱动切换、非 Windows 平台与最低支持版 VS Code 必须在真实硬件/平台环境单独验证并记录。
