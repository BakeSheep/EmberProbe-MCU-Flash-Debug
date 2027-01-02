# 硬件后端接入与开发指南

本指南面向希望通过 PR 为 EmberProbe 接入新硬件/目标访问后端（例如 `probe-rs`、高速采样加速层、Wi-Fi/网络调试器、串口探针或厂商私有协议）的开发者。

如果需求是增加芯片型号、Flash 布局或厂商工具版本，先用[芯片适配范围表](../design/target-compatibility.md#先决定一次适配需要改什么)判断能否复用已有后端。该表属于重构提案，现有实现与检查要求以下文为准。

在动手之前，建议先阅读[硬件与目标访问后端架构设计](../design/hardware-backends.md)以了解整体分层与安全不变量；涉及界面文案时遵循[界面文案规范](ui-copy.md)。

## 第一步：确定后端形态与分面

先按下面决策矩阵决定你的后端元数据，而不是直接修改核心服务代码：

| 你要接入的后端类型 | `activationMode` | `transportKinds` 示例 | 典型需要实现的 `facets` |
| --- | --- | --- | --- |
| 全栈主后端（如 `probe-rs`、自研调试栈） | `"workspace-selected"` | `["usb"]` 或 `["usb", "tcp"]` | `discovery`、`sampling`、`flash`、`debug`、`rtt`、`chipInfo`、`fault`（按需子集） |
| 透明加速/专用叠加层（如 `xrdap`、高速单功能引擎） | `"auto-overlay"` | `["usb"]` | 仅实现加速的分面（如 `sampling` 或 `flash`），设置 `priority` 与 `exclusivity.incompatibleWithActive` |
| 外部调试服务（如 `external-gdb`、QEMU、Renode、远端 gdbserver） | `"explicit-external"` | `["tcp"]` 或 `["virtual"]` | `discovery`（可选）、`debug`（`mode: "external-gdb"`） |
| Wi-Fi / 无线 / 网络调试器 | `"workspace-selected"` 或 `"auto-overlay"` | `["tcp"]` | `discovery`（含 `discoverEndpoints`）、`sampling` / `flash` / `debug` / `rtt` |
| 串口探针 / Bootloader / 遥测桥 | `"workspace-selected"` 或 `"auto-overlay"` | `["serial"]` | `discovery`、`sampling` / `flash` / `rtt` |

## 第二步：新增后端的最小改动文件清单

得益于核心编排与通用 Webview 全面去后端硬编码，新增一个硬件后端（以 `<id>` 为例，使用小写 kebab-case，如 `wifi-dap`、`near-dap`）**无需修改核心业务服务（`src/services/`）、控制器（`src/controllers/`）、`src/composition.js`、`src/extension.js`、`src/mainViewProvider.js`、`src/modernView.js` 或通用 Webview（`src/webview/`）**，最小改动范围如下：

1. **后端适配器目录**：`src/backends/<id>/`
   - `index.js`：导出 `create<Name>Backend(host, modules)`，返回符合 `validateBackendDescriptor` 契约的描述符（含 `usesOpenOcdEnvironment`、`usesLegacyHealthChannel`、`hideDebuggerRow`、`configFields`、`handleConfigCommand`、`checkHealth`、`connectionIdentity`、`assertSessionCurrent` / `isConnectionCurrent` 及所需 `facets`）。
   - 可选拆分模块：如 `samplingSession.js`（Worker 内运行）、`rttTransport.js`（实现 `IRttTransport`）、`endpointDiscovery.js`（只读发现）。若需通过本地 TCP CMSIS-DAP 桥接 OpenOCD，直接调用 `createBridgedOpenOcdFacets`（`src/backends/openocd/bridgedFacets.js`）与共享桥接器 `CmsisDapTcpBridge`（`src/hardware/cmsisDapTcpBridge.js`）。
   - **优先复用共享硬件与采样基础库**：串口通信与枚举直接复用 `src/hardware/serialTransport.js` / `serialDiscovery.js`，本机 2.4 GHz Wi-Fi 扫描复用 `src/hardware/wifiScanner.js`，Cortex-M 芯片信息/故障读取/核控制复用 `src/hardware/cortexMCore.js`，CMSIS-DAP ADIv5 MEM-AP 访问复用 `src/hardware/cmsisDapSwd.js`；自主推流后端的对齐读块规划、标量写回验事务、单调滑窗吞吐估算与流活性看门狗直接复用 `src/sampling/streamReadPlan.js`、`streamWriteOps.js`、`streamThroughput.js` 与 `streamWatchdog.js`。
2. **注册后端与 Worker 工厂**：
   - `src/backends/index.js`：在 `createDefaultBackendRegistry(host, modules)` 中注册该后端。
   - `src/backends/workerRegistry.js`（仅独立采样 Worker 需要）：注册对应 `workerFactoryId` 工厂及 `sessionPolicy`（无需修改 `samplingSession.js` / `samplingWorker.js`）。
3. **配置项与贡献点（`package.json` + `src/workspaceSettings.js`，仅引入新设置项时需要）**：
   - 若为 `"workspace-selected"` 主后端，向 `emberprobe.backend` 枚举加入 `<id>` 并添加后端专属设置项。
   - **安全要求**：所有指向本机可执行文件、脚本或动态库路径的设置项**必须**声明 `"scope": "machine"`，防止不受信任的工作区配置注入任意二进制执行；严禁将高危路径或后端切换键开放给 Agent 写入（遵循 `AGENT_FORBIDDEN_KEYS`）。
   - 将后端所有影响连接的设置键写入描述符的 `settingKeys`，`extension.js` 与 `MainViewProvider._assertConnectionEditable` 会自动监听并保护活跃会话。
4. **国际化文案（`src/i18n/en.js`、`src/i18n/zh.js`）**：
   - 添加新后端专属提示/标签键，确保 `node test/i18n-keys.test.js` 通过。
5. **契约与单元测试（`test/<id>-backend.test.js` + `scripts/test-groups.js`）**：
   - 调用 `runBackendContractSuite`（`test/helpers/backend-contract-suite.js`）并覆盖核心逻辑；登记到 `scripts/test-groups.js`。
6. **原生二进制/打包（仅含原生依赖时需要）**：
   - 更新根目录 `esbuild.js`、平台资源清单、`THIRD_PARTY_NOTICES.md`；如引入临时升级兼容层，在 `scripts/compat-layers.js` 登记移除版本。

### 不可绕过的宿主约束

- **被动发现只读隔离**：`listPassiveProbes()` 不得打开串口/Socket 或启动子进程，非活动后端仅贡献展示卡片（`cards`），不得污染主后端物理库存（`devices`）。带独立配置或配对流程的后端必须注册为 `workspace-selected` 主后端；`auto-overlay` 仅限同一物理连接上的透明加速，且必须显式限定 `overlayTargets`。
- **资源租约与停机确认**：占用物理硬件必须持有 `ProbeCoordinator` 租约；`stop()` 无法确认释放底层资源时必须返回 `false` 或抛出 `PROBE_EXIT_UNCONFIRMED`，保持租约与重试句柄。
- **烧录与写入安全边界**：Agent 烧录必须完整实现 `supportsAgentFlash` + `prepareAgentRequest` + `prepareAgentIdentity` + `executeAgentFlash`；确认与执行统一由宿主持有 `FlashAuthorization`、私有 ELF 快照、代次复核与开桥后身份核对；匿名端点不得跳过单次确认。
- **ESLint AST 隔离防线**：`scripts/backend-boundaries.js` 在 `npm run lint` 中强制禁止核心编排与通用 Webview 按后端 ID 分支或导入私有适配器模块。

## 第三步：后端描述符与 SPI 参考

### 顶层描述符（`validateBackendDescriptor` 校验）

```js
function createMyBackend(host, { vscode }) {
    return {
        id: "my-backend",
        displayName: "My Backend",
        descriptionKey: "backend.specificProbesOnly", // 可选：工作区后端选择器说明 i18n 键（probeSpecific: true 默认使用该键）
        autoDetectDescriptionKey: "sb.autoDetectDesc", // 可选：侧栏自动检测行描述 i18n 键
        activationMode: "workspace-selected", // "workspace-selected" | "auto-overlay" | "explicit-external"
        // 切换为 auto-overlay 后必须填写非空主后端名单，例如 overlayTargets: ["openocd"]。
        showInBackendPicker: true, // 可选：workspace-selected 默认 true；auto-overlay 设为 true 时可作为列表入口切到其主后端
        probeSpecific: true, // 可选：仅支持特定调试器的独有后端；检测到硬件时自动标为「（推荐）」并置顶
        defaultRecommended: false, // 可选：无独有后端硬件连接时的默认推荐项（由 openocd 声明）
        priority: 100, // auto-overlay 优先级仲裁，越大越优先
        pickerPriority: 95, // 可选：后端选择器内的基础排序权重（默认复用 priority）
        transportKinds: ["usb", "tcp"],
        settingKeys: ["myBackendPath", "myBackendEndpoint"],
        normalizeSetting(key, value) { return value; }, // 可选：ConfigurationStore 委托归一化
        validateSettings(settings, workspace) {}, // 可选：ConfigurationStore 委托语义校验
        exclusivity: {
            holdsPhysicalProbe: true,
            persistentHold: false,
            incompatibleWithActive: [] // 叠加层示例: ["rtt", "debug"]
        },

        // 状态可取 available、blocked 或 unsupported。
        resolveCapabilities(context) {
            return {
                sampling: { state: "available", backend: "my-backend", providerId: "my-backend", reason: null, action: null },
                flash: { state: "unsupported", backend: "my-backend", providerId: "my-backend", reason: "myBackend.noFlash", action: null }
            };
        },

        // 可选：叠加层动态匹配函数
        match(facetName, operationContext, primaryBackend) {
            return { eligible: true, priority: 200 };
        },

        // 可选：侧栏配置字段声明
        configFields(context) {
            return [];
        },

        // 可选：环境健康检查与操作按钮（驱动侧栏 backendHealthStatus）
        checkHealth(context) {
            return {
                state: "ready", // "checking" | "preparing" | "ready" | "missing" | "error"
                titleKey: "myBackend.envTitle",
                key: "myBackend.ready",
                actions: [
                    { id: "select", labelKey: "sb.selectPath", primary: true },
                    { id: "check", labelKey: "sb.recheck", primary: false }
                ]
            };
        },
        async handleHealthAction(action, context) {},

        // 可选，提供变量写入和芯片控制所用的连接身份。
        connectionIdentity(options) {},
        isConnectionCurrent(session) {
            return true;
        },

        facets: {
            // 仅实现实际支持的分面
        }
    };
}
```

### 各能力分面契约

侧栏状态与命令入口使用同一次路由选择规则。采样、烧录、调试、RTT 和芯片操作要求选中的主后端或叠加层实现对应方法。`resolveCapabilities()` 可用 `blocked` 或 `unsupported` 进一步限制操作。显式声明 `available` 仍需实现方法。没有独立分面的能力（如暂停时的 DAP 读取）须显式声明支持。

#### 1. `facets.discovery`（设备与端点发现）

- `listPassiveProbes(context)`：**必须为只读被动发现**（例如读取本机 USB 枚举快照或静态配置，严禁打开串口/Socket 或发起射频探测）。返回对象数组（或 `{ available, devices }`），每项经 `normalizeProbeCardItem()` 校验，可声明 `icon`（`"usb" | "wireless" | "wifi" | "serial" | "info"`）及 `cardActions`（声明式按钮列表）。
- `detectConnectedHardware(context)`：可选（`probeSpecific: true` 后端推荐实现），仅在用户打开「硬件后端」选择器时被 `BackendRouter.detectConnectedBackends()` 并发调用，受有界超时保护，返回布尔值表示对应特定调试器当前是否已连接，从而自动为该后端加上「（推荐）」标记。可通过 `await context.getSystemInventory()` 复用共享的系统 USB 探针快照。
- `selectProbe(deviceId, context)`：可选，处理用户在侧栏点击该后端提供的探针卡片时的选择与配置保存。
- `autoDetectWorkspace(context)` / `discoverProject(context)`：可选，为侧栏“自动检测”与 Agent 项目发现提供后端专属实现。
- `prepareConnection(request, interactive)`：校验并解析当前连接参数。
- `discoverEndpoints(context)`：异步返回非 USB 端点数组（Wi-Fi / TCP / mDNS / 串口等），每个元素经 `normalizeEndpoint()` 校验。
- `listTargets()` / `listInterfaces()`：可选，返回可选目标芯片或接口列表。
- `readTargetIdentity(request)`：可选，只读探测芯片身份（不得暂停、复位或写入目标）。

#### 2. `facets.sampling`（实时变量采样）

- `workerFactoryId`：在 `src/backends/workerRegistry.js` 注册的工厂 ID。注册时可通过第 3 参数 `{ initialCapabilities, sessionPolicy }` 声明 `batchedFrames`、`recordConnectionSuccess`、`deferStartupDisconnect`、`preservePendingOnDisconnectCodes`、`requiresElfIdentityCheck` 等宿主策略，无需修改 `SamplingSession` 或 `SamplingSessionLauncher`。
- `limits(context)`：返回采样边界（由 `normalizeSamplingLimits` 补全默认值）：
  `{ minFrequencyHz, maxFrequencyHz, minIntervalMs, maxIntervalMs, minClockKhz, maxClockKhz, clockStepKhz, supportsAdaptiveClock, supportsUnlimited }`。
- `prepareOptions(ctx)`：异步准备会话启动参数。`ctx` 提供 `{ host, probe, target, activeItems, intervalMs, fallbackIntervalMs, interactive, adaptiveAdapterSpeed, assertActive }`；在每个耗时 `await` 之后调用 `ctx.assertActive?.()` 以响应中途取消。
- `createSession(options, handlers, FallbackCtor)`：返回会话实例（通常复用 `SamplingSession` / `ManagedOpenOcdSession` 走统一 Worker）。
- `augmentStatus(status, stats, session, fallbackIntervalMs)` / `chartTelemetry(status)` / `startupNotices(session)` / `recoveringKey`：可选，用于向 `liveStatus` 注入后端遥测（含 `telemetryMetrics`、`noWriteHaltRisk`、`watchLimitNotice`）或启动提示。
- **叠加层专用钩子**：
  - `isAvailable(context)`：用于合并计算 `samplingLimits` 时判断叠加层当前是否可用。
  - `canHandle(context, primary)` / `canKeepSession(context, primary)`：判断当前变量计划（`context.activeItems`）是否允许启动或继续保留叠加层会话。
  - `canUpgradeFrom(currentBackendId, context)`：判断主后端会话在计划简化后是否可自动升级到本叠加层。
  - `tryAdoptPrepared(preparedOptions, ctx)`：在主后端完成连接预检后按实际硬件身份尝试接管采样会话。
  - `isFallbackError(error)` / `extractFallbackContext(error, preparedOptions)` / `fallbackErrorCodes`：声明可回退的启动/预检错误及回退上下文，控制平滑切回主后端。

**Worker 会话实例接口**（注册在 `workerRegistry.js`）：

- 必需：`start()`、`stop()`（返回 `boolean`，`false` 表示退出未确认）、`setSamplingPlan(plan)` 或 `setWatch(items, ramRanges)`、`setIntervalMs(ms)`、`setSamplingEnabled(enabled)`、`stats()`。
- 可选方法包括 `readOnce(items)`、`writeAndVerify(...)`、`rttControl(req)`、`peripheralTransaction(req)`、`readChip()`、`invalidateTarget(clearBacklog)`、`setDeliveryHold(paused)` 和 `setPauseReason(reason)`。会话可用 `capabilities` 和 `limits` 发布能力和范围。
- 声明 `capabilities.drainOnStop: true` 后，正常 `stop()` 可交付最后一个有效采样计划的尾帧。异步生产者须保存计划或启停方法收到的 `delivery`，将它传回回调，供宿主丢弃旧代次的数据。断线和启动失败清理时，宿主调用 `stop({ discardPending: true })`。`stop()` 返回 `false` 或抛错时，宿主保留会话和探针租约，等待重试停止。只有确认退出后才能启动回退后端。
- 回调 `handlers`：
  - 单帧：`handlers.onSample(samples, t, consumers, delivery)`
  - 高频批量帧：`handlers.onSampleFrames([{ t, samples }, ...], consumers, delivery)`
  - 其余：`onSampleGap`、`onStatus`、`onError`、`onDisconnect`、`onConnectionConfirmed`、`onStats`。

#### 3. `facets.flash`（烧录与校验）与桥接 OpenOCD 工厂

- 侧栏下载调用 `prepareDownload`（可选）与 `download(options, onProgress)`。通过 `onProgress({ level, key, params, message })` 上报进度，在成功后调用 `options.onDownloaded(image)` 记录固件指纹。
- Agent 烧录分面必须同时声明 `supportsAgentFlash: true` 并实现 `prepareAgentRequest`、`prepareAgentIdentity` 和 `executeAgentFlash`。缺项在请求让出探针前返回 `BACKEND_UNSUPPORTED`。需要先离线规划、后附加设备时，声明 `agentLeaseMode: "on-attach"` 并实现 `withAgentAttachment(ctx, use)`，在辅助进程有效期间等待一次 `use(identity, attach)`。宿主先校验授权、获取租约，再调用 `attach` 并核对实连计划，最后才交给执行器。
- 桥接后端应让 `withEndpoint` 返回实测的设备标识或逻辑端点，使用 `finally` 释放连接。不要从待确认的计划回填观测值。实现可选的 `verifyEndpointIdentity` 时，只有明确返回 `true` 才能继续，宿主仍会逐项核对证据。用缺失身份、设备更换、校验失败和临时转发端口变化覆盖成功与拒绝路径。
- **OpenOCD-over-Bridge 复用工厂（`createBridgedOpenOcdFacets`）**：若新后端通过本机 TCP CMSIS-DAP 桥接器（`cmsis-dap-tcp.cfg`）连接 OpenOCD（如无线/串口桥接调试器），直接调用 `src/backends/openocd/bridgedFacets.js` 导出的 `createBridgedOpenOcdFacets(host, { vscode, backendId, prepareConnection, withEndpoint, openEndpoint, flashPolicy, debugPolicy, rttPolicy })`，即可一次性获得完整的 `flash`（含侧栏 + Agent 烧录/校验）、`debug`（含 `BridgedOpenOcdWrapper` 生命周期管理）与 `rtt` 分面，严禁为了适配桥接器去修改默认 USB OpenOCD 路径。

#### 4. `facets.debug`（托管或外部调试）

- `mode`：`"gdb-server"` | `"native-dap"` | `"external-gdb"`。
- `capabilities`：`{ multicore, rtos, runtimeRead, supportsMonitorCommands, preProgrammedByServer }`。
- `"gdb-server"` 后端实现：`validateConfig`、`allocatePorts`、`createServer(options, handlers, overrides)`、`decorateLaunchConfig(debugConfig, serverOptions, target)`。
- `"external-gdb"` 后端实现：`resolveEndpoint(folder)`、`capabilities`。

#### 5. `facets.rtt`（RTT 通道传输）

- `transportKind`：`"tcp"` | `"native-stream"` | `"ipc"`。
- `createTransport({ clock, net, findFreePort, host, session })`：返回 `IRttTransport` 实例：
  - `supportsStallWatchdog`（布尔值，仅当底层像 OpenOCD 那样可能因单次失败停轮询时设为 `true`）；
  - `maxChannels`；
  - `servers()`、`isChannelConnected(channel)`、`allReceiversReady()`；
  - `startBlock(session, { block, pollingIntervalMs, isInterrupted })`；
  - `listChannels(session)`；
  - `openChannels(session, { up, down, onOpened, isActive, onConnected, onData, onChannelLost })`（在通道准备完成、开始推送数据前调用 `onOpened({ servers })`）；
  - `write(downChannel, data, { displayChannel, hasDownBuffer, session })`；
  - 可选：`setMode(session, { block, channel, mode })`、`readTelemetry(session, { block, channels })`；
  - `cancelTimers()`、`close(session)`。
- `prepareOwnSessionOptions(ctx)` / `createOwnSession(options, handlers, FallbackCtor)`：当无活跃调试或采样会话时，由 RTT 独立启动轻量会话。
- 采样会话无法承载 RTT 时声明 `capabilities.rtt: false`。手动启动 RTT 会先检查主后端的采样和 RTT 能力，确认叠加层退出后再借用主后端会话。自动启动只借用已有的兼容会话。

#### 6. `facets.chipInfo` / `facets.fault` / `facets.driver`

- `chipInfo` 提供 `read(options, onEvent)` 和可选的 `control(options, action)`，`action` 可取 `"pause"`、`"continue"` 或 `"reset"`。控制要求提供 `connectionIdentity(options)` 或 `discovery.prepareConnection(request, interactive)`。读取时记录连接身份，控制时在探针租约内重新解析，再核对后端代次、设备或端点以及目标。仅支持读取时可省略 `control`。
- `fault`：`read(options, functionsProvider)`。
- `driver`：`isSupported()`、`service()`（如无本机驱动切换需求，省略此分面即可）。

### 标准错误码（`src/backends/contract.js`）

优先通过 `backendError(code, message, extra)` 构造结构化错误：

| 错误码 | 使用场景 |
| --- | --- |
| `BACKEND_UNSUPPORTED` | 当前激活后端不支持所请求的特性、分面或 Worker 方法 |
| `BACKEND_BLOCKED` | 后端支持该特性，但当前被前置条件阻塞（如缺少工具链、外部调试独占、未完成环境准备） |
| `BACKEND_NOT_FOUND` | 请求的后端 ID 未在 `BackendRegistry` 注册 |
| `BACKEND_INVALID` | 后端描述符元数据或契约声明不合法（`validateBackendDescriptor` 校验失败） |
| `ENDPOINT_INVALID` | TCP / Wi-Fi / 串口端点地址非法或包含控制字符 |
| `PROBE_CONFIGURATION_BUSY` | 活跃会话未停止时尝试修改连接设置或切换主后端 |
| `PROBE_CONFIGURATION_CHANGED` | 确认令牌创建后后端配置或 `backendGeneration` 已变化 |
| `PROBE_SESSION_MISSING` | 写/控制路径需要活跃连接会话但当前无可用会话 |
| `PROBE_SESSION_STALE` | 会话在运行期被标记为过期（如连接设置已变化），拒绝继续写入 |
| `PROBE_IDENTITY_UNVERIFIED` | 无法验证探针物理或逻辑连接身份，拒绝敏感操作 |
| `PROBE_EXIT_UNCONFIRMED` | 底层进程或硬件句柄未能确认释放 |

## 第四步：无线 / Wi-Fi / TCP / 串口调试器接入专题

EmberProbe 在核心契约中为无线与远程调试器预留了完整路径，接入此类后端时务必遵循以下规范：

### 1. 端点规范化与配置

使用 `normalizeEndpoint`（`src/backends/contract.js`）处理所有用户配置或自动发现的端点：

```js
const { normalizeEndpoint } = require("../contract");

// Wi-Fi / 局域网 TCP（支持 IPv4、域名、mDNS .local、IPv6 [::1]:3333）
const wifiEndpoint = normalizeEndpoint({
    transportKind: "tcp",
    endpoint: "cmsis-dap-01.local:3333",
    discoverySource: "mdns", // "usb" | "manual" | "mdns" | "script" | "scan" | "serial" | "external"
    serial: "WIFI-DAP-9042",
    label: "ESP32 Wi-Fi DAP",
    tls: false
});

// 串口 / 蓝牙串口
const serialEndpoint = normalizeEndpoint({
    transportKind: "serial",
    path: process.platform === "win32" ? "COM7" : "/dev/ttyACM0",
    baudRate: 921600,
    discoverySource: "serial",
    label: "Wireless Bridge UART"
});
```

### 2. 只读端点列表（`discovery.discoverEndpoints`）

`probe.list` 只读取当前主后端及适用叠加层的静态配置或缓存。外部 GDB 这类 `explicit-external` 后端须声明 `discovery.staticEndpoints: true` 才能提供已配置端点。主动查询串口、连接设备和配对应通过显式操作获取租约。非活动卡片提供方只接收主后端 ID、工作目录、只读标记和可用的系统库存副本。

- **必须是只读且有界超时**：发现阶段严禁对未确认设备发起连接、halt、reset 或写内存操作。
- **独立容错**：单个局域网探测失败或超时返回空数组，不阻断 USB 探针列表。
- **使用注入时钟**：所有发现超时与重连退避须通过注入的 `clock`（默认 `SYSTEM_CLOCK`）驱动，便于用 `FakeClock` 单测。

### 3. 高延迟链路参数（`linkProfile`）

无线链路存在往返抖动与丢包，`normalizeEndpoint` 会自动附带：

- `linkProfile.highLatency = true`
- `linkProfile.defaultRpcTimeoutMs = 5000`（TCP / 串口高延迟默认；USB 默认 2000 ms）
- `linkProfile.allowAutoClockBoost = false`

你的会话实现应遵守：

1. 将单次 RPC 超时基线与 `linkProfile.defaultRpcTimeoutMs` 对齐，避免 100~300 ms 的 Wi-Fi 抖动直接判为断线。
2. 禁止在 `allowAutoClockBoost === false` 时执行自动提速探测。
3. 采样丢包或瞬时断连恢复时，调用 `onSampleGap({ chart: true, sidebar: true })` 通知前端插入断点标记，不要伪造插值样本。
4. 断连停止时确保远端 socket / 句柄关闭完成后再解析 `stop()`，否则返回 `false` 触发 `PROBE_EXIT_UNCONFIRMED`。

### 4. 无线端点的写与烧录安全身份

`connectionIdentity(options)` 返回 `backendId`、`transportKind`、`target` 及已解析的 `endpoint`、`probeSerial`、`deviceId` 或当前连接标识。`isConnectionCurrent(session)` 用于判断当前配置是否仍与会话匹配。阶段确认、写前复核和工作区授权使用同一份规范化身份。多核 DAP 另绑定所选调试会话。

只有地址或串口路径的设备使用一次性授权。已验证的设备序列号或证书标识可分别写入 `probeSerial` 或 `deviceId`。匿名 USB 探针还须提供本次插入的 `attachmentId`，拔插后应重新确认。

## 第五步：原生子进程与 FFI 后端打包规范

若后端依赖 Rust 子进程（如 `probe-rs` helper）或 C/C++ FFI 动态库（如 `koffi` 加载的 `xrdap_ffi`）：

1. **隔离执行环境**：所有可能阻塞事件循环的 FFI 调用或同步 I/O **必须**运行在采样 Worker 线程（通过 `workerRegistry.js` 启动）或独立子进程中，严禁在 VS Code 扩展主线程执行阻塞硬件调用。
2. **预构建制品与完整性校验**：
   - 按平台存放于 `resources/<backend>/<platform>-<arch>/`，配对提供包含 SHA-256 摘要的 `manifest.json`。
   - 加载可执行文件或动态库前校验 SHA-256；缺失或不匹配时通过 `checkHealth()` 返回 `state: "missing"` 或 `"error"` 并给出清晰提示，绝不静默降级或执行未知文件。
3. **本机路径设置**：用户自定义路径设置（如 `emberprobe.<backend>Path`）在 `package.json` 中必须标记 `"scope": "machine"`。
4. **退出保障**：子进程或 FFI 句柄必须在 `stop()` / `shutdown()` 中确认退出与释放，避免扩展关闭后残留僵尸进程占用探针。

## 第六步：前端零硬编码检查清单

接入新后端时，**禁止**在 `src/webview/` 中添加 `if (backend === "my-backend")` 类判断。检查以下对接点是否已全部通过数据驱动：

- [ ] **采样频率与 SWD 时钟范围**：在 `facets.sampling.limits()` 返回准确上下限，Live Watch 滑块与频率输入框会自动更新范围。
- [ ] **采样状态、自定义遥测与槽位提醒**：在 Worker `stats()` 中返回 `telemetryMetrics: [{ id, label, value, severity, inline }]`（`inline: true` 自动显示在速率条），或在 `augmentStatus()` 中返回 `watchLimitNotice: { maxItems, overflowCount, key?, params?, message? }`，Live Watch 自动渲染提示，无需改动 `samplingSpeedControl.js`。
- [ ] **写入风险与配置项**：若后端执行内存写入时不会暂停 CPU，在会话能力或 `augmentStatus()` 中设置 `noWriteHaltRisk: true`；通过 `configFields()`（支持省略 `debugger` 字段、空数组、`hideDebuggerRow: true` 与 `handleConfigCommand`）、`autoDetectDescriptionKey` 与结构化阻塞提示 `action: { labelKey?, label?, command }` 声明侧栏配置与引导操作，无需修改 `configuration.js`、`writeList.js` 或 `mainViewProvider.js`。
- [ ] **探针卡片图标与动作**：在 `listPassiveProbes()` 返回项中声明 `icon`（如 `"wireless"` / `"serial"`）与 `cardActions`，由后端 `facets.discovery.handleCardAction` 响应，宿主负责动作白名单、忙状态与租约复核。
- [ ] **隔离守卫与 AST 门禁通过**：运行 `npm run lint`（含 `scripts/backend-boundaries.js`）与 `node test/backend-isolation-guard.test.js`，确认未向核心编排层、OpenOCD 基线或前端引入新的后端名称硬编码、私有模块导入或默认 OpenOCD 路径干扰。
- [ ] **实时值新鲜度标记**：`LiveWatchController` 与 `SamplingCoordinator` 自动将 `source` 设为后端 ID，`src/webview/runtime.js` 对任意非 `"none"` 且 `canRead === true` 的来源均标记为新鲜数据。
- [ ] **环境健康横幅与操作按钮**：通过描述符的 `checkHealth()` 与 `handleHealthAction(action)` 驱动侧栏 `backendHealthStatus` 通知，无需新建侧栏卡片。
- [ ] **不可用功能降级**：在 `resolveCapabilities()` 中将不支持的特性标记为 `unsupported`（例如 `targetControl`），侧栏与宿主会自动隐藏控制按钮或返回结构化 `BACKEND_UNSUPPORTED`。

## 第七步：契约一致性测试与验证

所有新后端 PR 必须接入共享契约测试套件 `test/helpers/backend-contract-suite.js`：

```js
const { runBackendContractSuite } = require("./helpers/backend-contract-suite");
const { createMyBackend } = require("../src/backends/myBackend");

await runBackendContractSuite("my-backend", (host, modules) => createMyBackend(host, modules), {
    sampleEndpoints: [
        { transportKind: "tcp", endpoint: "192.168.1.50:3333", discoverySource: "manual" }
    ],
    workerFactoryId: "my-backend",
    createMockWorkerSession: (options, handlers) => createFakeSession(options, handlers)
});
```

契约套件会自动验证：

1. 描述符元数据与 `validateBackendDescriptor` 合规性（`auto-overlay` 必须声明非空 `overlayTargets`，其他模式不得声明）；
2. 能力矩阵覆盖全部 `HARDWARE_FEATURES` 且字段结构完整；
3. 缺失分面的特性在 `BackendRouter.assertAvailable()` 下抛出 `BACKEND_UNSUPPORTED`，叠加层不越界劫持 `overlayTargets` 之外的主后端及采样上限；
4. 配置校验（`validateSettings`）、连接身份（`connectionIdentity`）与端点归一化对合法/非法输入的错误码；
5. 被动发现 `listPassiveProbes()` 严格保持只读、不抛错且在阻断 `net` / `child_process` 桩下零主动 I/O；
6. Worker 会话工厂注册、启动/采样（含 `onSampleFrames`）、`drainOnStop` 停机排空与退出确认。

### 提交 PR 前的本地验证命令

- 单元测试与语法检查：`npm run check`
- 代码规范、类型检查与覆盖率门禁：`npm run quality`
- 构建全部产物（扩展 + 适配器 + MCP + 全部 Worker）：`npm run bundle`
- Extension Host 冒烟测试：`npm run test:e2e`
- 发布一致性与兼容层检查：`npm run check:release`

所有普通测试必须无硬件、无 OpenOCD、不睡眠（用 `FakeClock` 驱动定时器）；真机验证结果单独在 PR 说明中列出测试平台、探针型号与芯片型号。

## 典型映射参考

| 后端 | 注册位置 | 关键设计要点 |
| --- | --- | --- |
| `openocd`（内置） | `src/backends/openocd/index.js` | `workspace-selected`，全分面支持，`OpenOcdRttTransport` 封装本地 TCP 端口与停滞恢复，支持 USB 与 TCP 远程 OpenOCD |
| `external-gdb`（内置） | `src/backends/externalGdb/index.js` | `explicit-external`，`exclusivity.persistentHold: true`，`debug.mode: "external-gdb"`，通过 `discovery.discoverEndpoints` 暴露已配置的外部 TCP 端点 |
| `probe-rs`（内置） | `src/backends/probeRs/index.js` | `workspace-selected`，Rust helper 子进程通过 stdio 二进制/JSON IPC 接入 Worker；`rtt` 使用原生 push-stream `IRttTransport`（`supportsStallWatchdog: false`）；`checkHealth` 校验 helper 清单与 SHA-256 |
| `near-dap`（内置） | `src/backends/nearDap/index.js` | `workspace-selected`，支持星闪无线（SLE）、USB 有线与局域网 Wi-Fi，通过 `NearDapSamplingSession`（`batchedFrames: true`、`drainOnStop`、`noWriteHaltRisk`）执行板端推流采样与直接 SWD 控制，并通过 `createBridgedOpenOcdFacets` 复用桥接 OpenOCD 烧录、调试与 RTT |
| `xrdap`（内置） | `src/backends/xrdap/index.js` | `auto-overlay`（`overlayTargets: ["openocd"]`），`priority: 120`，`exclusivity.incompatibleWithActive: ["debug"]`。`sampling.limits` 声明最高 100 kHz / 50 MHz，通过通用 `batchedFrameDelivery` 与 `drainOnStop` 交付数据，支持采样与 RTT 按条件接管和回退主后端。 |
| 无线 / 串口桥接 DAP（模板） | `src/backends/<id>/index.js` | `workspace-selected`，独立实现 `listPassiveProbes`（只读卡片）与高速采样 Worker（`batchedFrames: true`），并通过 `createBridgedOpenOcdFacets` 复用 OpenOCD-over-Bridge 的烧录、GDB 调试与 RTT，对默认 USB OpenOCD 零干扰。 |
