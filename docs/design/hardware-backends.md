# 硬件与目标访问后端架构设计

面向贡献者与编码代理，说明 EmberProbe 前后端解耦架构、硬件后端服务提供者接口（SPI）、核心不变量与验证边界。接入新后端的实操步骤见[后端开发指南](../development/backend-development.md)。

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

这样划分后，新增硬件后端（如 `probe-rs`、XR-DAP 加速层、Wi-Fi/网络调试器或厂商自研探测协议）只需实现与硬件通信相关的分面，自动复用 ELF/DWARF、波形历史、SVD 外设、确认授权与 Agent/MCP 能力。

## 四层解耦架构

```mermaid
flowchart TD
    subgraph UI["表现层（能力驱动，无后端名硬编码）"]
        SB["Sidebar Webview\n(openocdCard / chipView)"]
        LW["Live Watch Webview\n(samplingSpeedControl / runtime)"]
        RTTUI["RTT Terminal Webview"]
        AGENT["Agent Bridge / MCP / Skills"]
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
        FUTURE["probe-rs / xrdap / Wi-Fi / 自定义 PR 后端"]
    end

    SB & LW & RTTUI & AGENT --> ORCH
    ORCH --> COORD & AUTH & EXT
    ORCH --> ROUTER
    ROUTER --> REG & CONTRACT
    REG --> OOCD & EGDB & FUTURE
    ORCH --> WREG
    WREG --> OOCD & FUTURE
```

`MainViewProvider` 只持有 `this._backendRegistry` 与 `this._backendRouter` 并在配置变更或视图恢复时转发状态，不承担后端选择与协议逻辑。

## 能力分面与正交元数据模型

后端不按僵硬的固定类型（如三选一枚举）切分，而是通过**正交元数据 + 可选能力分面（Facets）**描述，避免未来出现部分能力后端、高速叠加层、无线远程调试器或原生 DAP 后端时重写核心路由：

| 维度 | 取值与语义 | 解决的场景 |
| --- | --- | --- |
| `activationMode` | `"workspace-selected"` / `"auto-overlay"` / `"explicit-external"` | 区分工作区主后端（`openocd`、`probe-rs`）、按条件自动加速/回退的叠加层（如 `xrdap`、专用高速采样/烧录器）、显式配置触发的外部服务（`external-gdb`、QEMU/Renode） |
| `transportKinds` | `"usb"` / `"tcp"` / `"serial"` / `"dap"` / `"virtual"` / `"custom"` | 声明支持的链路类型，支持 USB、Wi-Fi/局域网 TCP、串口、DAP 代理与仿真虚拟目标 |
| `exclusivity` | `{ holdsPhysicalProbe, persistentHold, incompatibleWithActive }` | 声明是否占用本地物理探针、是否持久锁定工作区探针、与哪些活跃操作互斥（如 `["rtt", "debug"]`） |
| `facets` | `discovery` / `sampling` / `flash` / `debug` / `rtt` / `chipInfo` / `fault` / `driver` | 后端只实现自身具备的分面；缺失分面自动按能力矩阵返回 `unsupported` 或 `BACKEND_UNSUPPORTED` |
| `match(facetName, ctx, primary)` | 返回 `boolean` 或 `{ eligible, priority?, reason? }` | 叠加层按当前变量计划、探针型号或配置动态声明是否接管，支持多叠加层按优先级仲裁 |

### 典型后端形态映射

- **全栈主后端**（`openocd`、`probe-rs`）：`activationMode: "workspace-selected"`，实现全部或大部分分面；未实现的功能在 `resolveCapabilities()` 中声明 `state: "unsupported"` 与原因。
- **自动加速叠加层**（如 `xrdap`）可声明 `activationMode: "auto-overlay"` 和 `exclusivity.incompatibleWithActive: ["rtt", "debug"]`。仅在计划和硬件匹配时接管采样。计划变化或手动启动 RTT 可触发会话切换。预检或启动遇到声明的可回退错误时，控制器先确认已创建的会话退出，再尝试下一条路由，并用 `overlayFallbackFailed` 防止立即切回。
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
- **发现聚合**：`BackendRouter.discoverEndpoints(ctx)` 遍历所有具备 `discovery.discoverEndpoints` 的后端，对候选结果执行 `normalizeEndpoint` 后统一返回，单个后端发现失败或格式非法不会影响其他后端。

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
   - 自定义后端的变量写入绑定到规范化的后端、设备或端点及目标。独立采样、托管调试与临时读取使用同一身份，多核暂停写入另绑定所选 DAP 会话。芯片控制在租约内重新解析连接，与最近一次读取所用的身份、后端和代次核对后才执行。
   - `facets.flash.download` 提供侧栏下载。Agent 烧录和校验目前只允许内置 OpenOCD 执行，使用经过授权的私有 ELF 快照。其他烧录路由在请求让出探针前返回 `BACKEND_UNSUPPORTED`。
5. **进程退出确认（`PROBE_EXIT_UNCONFIRMED`）**
   采样会话或托管服务停止时若无法确认底层进程/句柄释放，必须返回 `false` 或抛出 `PROBE_EXIT_UNCONFIRMED`，保持租约与错误态，禁止提前释放探针给后续操作。

## 统一采样 Worker 与 RTT 传输抽象

### 采样 Worker 协议（`src/samplingWorker.js`、`src/samplingSession.js`、`src/backends/workerRegistry.js`）

- **工厂注册**：Worker 启动会话时调用 `createWorkerSession(options, handlers)`，按 `options.backendId`（默认 `"openocd"`）查表创建会话，不再硬编码 `new LiveWatchSession(...)`。
- **双通道样本交付**：同时支持单帧 `onSample(samples, t, consumers)` 与高频批量帧 `onSampleFrames(frames, consumers)`（每帧 `{ t, samples }`），共享背压、丢帧统计、主线程 `LiveWatchController.handleRawSampleFrames()` 解码、历史曲线与磁盘归档。
- **停机排空（`drainOnStop`）**。正常停止时，Worker 解除交付背压，调用 `session.stop()` 并等待宿主确认尾帧。控制器保留本会话的消费者和最后一个有效代次，使实时视图、历史及归档收到同一批尾帧。断线、启动失败和显式丢弃会跳过尾帧交付。退出未确认的会话继续持有租约，直到后续停止成功。
- **可选能力缺失保护**：Worker 暴露的方法（如 `readOnce`、`writeAndVerify`、`rttControl`、`peripheralTransaction`、`readChip`）若底层会话未实现，统一返回 `BACKEND_UNSUPPORTED`。

### RTT 传输抽象（`IRttTransport`、`src/services/rttController.js`）

`RttController` 不再直接操作 `net.Socket`、端口扫描或 OpenOCD `rtt server start` 命令，而是通过 `IRttTransport` 驱动：

- OpenOCD 适配器提供 `OpenOcdRttTransport`（`src/backends/openocd/rttTransport.js`），保留本地 TCP 端口绑定、失败回滚、指数退避重连与停滞看门狗（`supportsStallWatchdog: true`）。
- 未来原生流式后端（如 `probe-rs` 通过 stdio/IPC 推送字节块）只需实现 `startBlock`、`listChannels`、`openChannels`、`write`、`close`（并可设 `supportsStallWatchdog: false`），直接复用 `RttController` 的控制块解析、退避重试、环形缓冲、虚拟终端、日志录制与 Agent 审批流。
- 手动启动 RTT 时，若采样叠加层声明 `rtt: false`，控制器先检查主后端能否同时承载采样与 RTT，再等待原会话退出。切换期间取消请求会阻止后续挂接。自动启动只借用现有兼容会话。`requiresSharedSampling()` 在切换和共享期间阻止重新选中不兼容的叠加层，通道回调只向本次挂接的缓冲区交付。

## 能力驱动前端与消息协议

Webview 不再按后端名称做 `if/else` 分支，而是消费宿主推送的结构化能力与范围数据：

- `src/webview/runtime.js`：`fresh` 判定由 `source === "openocd"` 改为 `!!source && source !== "none" && canRead === true`，自动兼容任意采样后端来源。
- `backendStatus` 与 `backendHealthStatus`：侧栏通过 `openocdCard.js` 同时兼容传统 `openocdStatus` / `openocdAction` 与通用 `backendHealthStatus` / `backendHealthAction`，支持自定义标题、状态文案与操作按钮，并在 `backendStatus.pending === true` 时显示待切换提示。
- `chipView.js`：根据 `backendStatus.capabilities.targetControl` 与 `info.capabilities.targetControl` 控制暂停/继续/复位按钮显隐，不再假定所有后端均支持目标控制。
- `samplingSpeedControl.js` 与 `liveWatch/renderer.js`：根据 `limits`（`minClockKhz` / `maxClockKhz` / `clockStepKhz` / `minFrequencyHz` / `maxFrequencyHz` / `supportsAdaptiveClock`）动态更新滑块与频率输入框边界；根据 `activeBackend` 与 `telemetryMetrics` 在采样率悬停提示中展示后端名称与自定义遥测指标。

## 验证边界

- **软件测试（CI 必跑，不依赖硬件）**：覆盖契约归一化、路由仲裁、主后端忙时挂起、配置代次清空授权、叠加层降级/升级与错误回退、Worker 批量帧与 `drainOnStop`、RTT 传输与 OpenOCD/External GDB 契约一致性测试（`test/hardware-backends.test.js`、`test/helpers/backend-contract-suite.js`）。
- **真机验证（HIL / 手工验证，不由软件测试替代）**：具体 USB/Wi-Fi 物理探针吞吐、无线丢包恢复、特定芯片 Flash 算法与 J-Link 驱动切换必须在真实硬件环境单独验证并记录。
