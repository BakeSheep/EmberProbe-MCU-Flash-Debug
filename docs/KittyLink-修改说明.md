# EmberProbe KittyLink 修改说明

## 1. 文档基线

| 项目 | 内容 |
| --- | --- |
| 原始工程 | EmberProbe `v0.9.8`，Git 提交 `9c85481` |
| 修改后版本 | EmberProbe `v0.9.22` |
| 修改目录 | `E:\EmberProbe-MCU-Flash-Debug` |
| 安装包 | `C:\Users\Administrator\Desktop\KittyLink-EmberProbe-0.9.22-win32-x64.vsix` |
| 配套固件/网关仓库 | `C:\Users\Administrator\Desktop\DAPLink\KittyLink`，GitHub `youyucat/KittyLink` |

本次修改的核心目标：在不改动原版 EmberProbe 日常 USB 调试能力的前提下，新增
KittyLink 局域网多接收端调试、CMSIS-DAP TCP 虚拟探针、目标 UART 远程读取和
真实 Windows 虚拟 COM 能力，并修复原版 OpenOCD 路径在 TCP 探针下的参数丢失问题。

## 2. 修改总览

| 模块 | 原版行为 | 修改后行为 |
| --- | --- | --- |
| 探针发现 | 只发现物理 USB 探针和原版支持的后端端点 | 连接 KittyLink 后追加虚拟 CMSIS-DAP 探针卡片，并自动作为当前选中探针 |
| 探针连接 | `prepareConnection` 只准备物理探针或原后端连接 | 新增虚拟探针 Provider，可生成 `adapterBackend=tcp`、`bridgedTcp=true` 的虚拟连接 |
| OpenOCD TCP | 部分读取/故障/目标扫描路径手工复制参数，丢失 TCP 桥信息 | 所有相关路径完整继承连接对象，并显式输出 `cmsis-dap backend tcp` 及 host/port |
| KittyLink 网关 | 无 | 新增 KLY1 二进制协议客户端、认证令牌、槽位租约、槽位管理和本地 CMSIS-DAP TCP 桥 |
| 目标 UART | 无 KittyLink 远程目标 UART 通道 | 新增 KLY1 UART 帧、`0x88` 参数配置/双向交换、等待仲裁和实时日志缓冲 |
| 虚拟 COM | 无 | 可一键下载安装签名 com0com，创建真实 Windows COM 对；无驱动时保留 Raw UART TCP 和 MCP 工具 |
| 侧栏界面 | 只有原有探针/配置/调试/采样界面 | 新增 KittyLink 独立操作卡片，并把“调试器配置”从 MCU 配置中拆出 |
| Agent MCP | 无 KittyLink 专用工具 | 新增 `uart_status/configure/read/write/close` 和 KittyLink 相关路由 |
| 打包资源 | 仅原有 OpenOCD/probe-rs/XR-DAP 资源 | 新增 `resources/kittylink/win32-x64/kittylink-gateway.exe` 和虚拟 COM 配对脚本 |

## 3. 插件修改明细

### 3.1 KittyLink 网关客户端与虚拟探针

新增 `src/services/kittyLinkService.js`，实现：

- KLY1 帧编解码：`HELLO`、`LEASE`、`RELEASE`、`SLOTS`、`DAP`、`PING`、`MANAGE`、`UART`。
- 网关地址解析：拒绝 `0.0.0.0` 作为远端连接地址，避免用户把监听地址误填成连接目标。
- 配对码和持久令牌管理：首次输入配对码，后续保存网关返回的 token。
- 固定配对码设置、已授权电脑撤销、网关状态查询。
- 接收端槽位管理：添加接收端、重命名、清除配对、快速连接指定槽位。
- 连接网关后启动本地 `CmsisDapTcpBridge`，让 OpenOCD 使用本地回环
  `CMSIS-DAP TCP` 端口访问远程槽位。
- DAP 请求优先级高于 UART 轮询，避免串口流量抢占烧录/调试交互。
- DAP 活动计数与时间戳，供 UART 仲裁判断探针是否空闲。

新增 `src/services/kittyLinkUartService.js`，实现：

- `0x88` 目标 UART 请求编码：能力查询、线参数配置、双向交换、关闭。
- 接收端 `0x88` 应答解析：已接受 TX 字节数、RX 字节数和状态校验。
- `BufferQueue` 有界收发缓冲，防止日志或输入无限占用内存。
- 自适应轮询：根据波特率和当前活动调整轮询间隔。
- 本地 Raw UART TCP 服务：不依赖虚拟 COM 驱动时，仍可让 Agent 通过本机 TCP 读取。
- 本地虚拟 COM 桥：如果配置了 com0com 端口对，自动打开内部桥接端并转发字节。
- 串口等待状态：同一槽位 DAP 正在烧录、调试、RTT 或采样时返回 `WAIT`，不打断当前操作。
- 错误分级：区分网关断开、固件不支持 `0x88`、串口参数错误和接收端资源不足。

修改 `src/services/probeConnectionService.js`：

- 新增 `virtualProbeProvider` 和 `setVirtualProbeProvider()`。
- 新增 `buildVirtualConnection()`，把虚拟探针描述转换为 OpenOCD 可识别的连接对象：
  `adapterBackend: "tcp"`、`backendKind: "tcp"`、`bridgedTcp: true` 和
  `cmsisDapTcp: { host, port, minTimeoutMs }`。
- `resolveProbe()` 优先返回虚拟探针的脚本，避免物理 USB 探针不存在时误报。
- `readTargetIdentity()` 使用 `{ ...connection, ... }` 继承完整连接字段。

修改 `src/services/connectedProbes.js`：

- 将 KittyLink 虚拟探针追加到 `inventory.cards`。
- 虚拟探针连接后优先排在设备列表前面，并自动切换为当前选中项，不依赖物理 USB 序列号。
- 扩展贡献卡片的 `defaultConfig`、`matchesDebugger` 字段，使虚拟探针可以带出
  `cmsis-dap.cfg`。

### 3.2 OpenOCD CMSIS-DAP TCP 兼容修复

原版有几个读取/控制路径在手工构造参数时只复制了部分字段，导致 KittyLink 这类
TCP 虚拟探针在“读取芯片”“读取故障信息”“目标扫描”时退回 USB CMSIS-DAP 搜索，
典型错误是：

```text
Error: unable to find a matching CMSIS-DAP device
```

已修复以下路径：

- `src/chipInfo.js`：`readChipInfo()`、`controlTarget()` 改为继承完整 `options`。
- `src/faultInfo.js`：故障信息读取改为继承完整 `options`。
- `src/services/probeConnectionService.js`：`readTargetIdentity()` 继承完整连接。
- `src/backends/openocd/index.js`：
  - 目标扫描包含虚拟探针卡片；
  - 兼容配置提供器为函数或对象两种形式；
  - 导出 `createOpenOcdDiscoveryFacet` 供测试。
- `src/hardware/openocdLaunch.js`：
  - `isVerifiedBridgedTcp()` 识别 `bridgedTcp` 和 `adapterBackend=tcp`；
  - `buildOpenOcdConfigArgs()` 在 TCP 桥模式下显式输出
    `cmsis-dap backend tcp`、`cmsis-dap tcp host`、`cmsis-dap tcp port`
    和 `min_timeout`。
- `src/hardware/openocdDiagnostics.js`：
  - 诊断信息保留 TCP 桥字段；
  - 本地桥连接失败时返回 `KITTYLINK_BRIDGE_UNAVAILABLE`，不再误报为
    USB `PROBE_NOT_FOUND`。
- `src/hardware/cmsisDapTcpBridge.js` 与 `src/services/kittyLinkService.js`：
  - KittyLink Hub 单帧上限 1024 字节，其中 5 字节为 `0x87` Hub 头，因此虚拟探针向
    OpenOCD 报告的 DAP 包长从 1024 字节钳制为 1019 字节。
  - 桥接入口也拒绝超过 1019 字节的 DAP 包，避免 STM32F4 等大块 Flash 写入时
    触发 `DAP_TransferBlock` 超限、TCP 桥断开，随后出现
    `CMD_DAP_SWJ_CLOCK failed` / `CMD_DISCONNECT failed` / `CMD_LED failed`。
  - DAPP v1 协商保存钳制前是否为 1024 字节的判定，因此钳制到 1019 后 OpenOCD 仍能
    协商 4 深度 PacketCount。
  - `KittyLinkConnection` 同一 KLY1 连接最多 4 条请求在途，响应按发送顺序匹配。
- `src/backends/openocd/deployment.js`：
  - 为 KittyLink 生成 TCP profile/endpoint 身份，不再强制要求 USB 序列号。
- `src/services/flashService.js`：
  - `assertDeploymentIdentity()` 支持 TCP profile/endpoint 校验。
  - 导出该函数用于回归测试。
- `src/services/deploymentController.js`：
  - `_knownChipUid()` 等身份判断支持 KittyLink TCP 连接。

### 3.3 目标 UART、虚拟 COM 与 Agent 工具

新增侧栏“目标串口 / VOFA / Agent COM”区域，提供：

- 当前串口状态、波特率、数据位、校验位、停止位。
- 虚拟 COM 与内部桥接端口显示。
- Raw UART TCP 地址显示。
- “创建 VOFA/Agent 虚拟 COM”、“复制 COM 口”和“配置串口”操作。

虚拟 COM 实现：

- 使用官方签名的 com0com `3.0.0.0` 安装包，下载后校验 SHA-256，再用 Windows
  管理员权限运行安装。
- 通过扩展内的 `ensure-com0com-pair.ps1` 调用 `setupc.exe` 创建 COM 端口对。
- 安装/配对只执行一次，工作区状态中保存客户端 COM 和内部桥接 COM。
- 虚拟 COM 的字节流由插件内部 `KittyLinkUartSession` 轮询接收端 UART1 完成。

VOFA / 外部串口工具用法：

- 在 KittyLink 面板点击“创建 VOFA/Agent 虚拟 COM”，首次使用时由插件完成
  com0com 安装和端口配对。
- 面板显示两个 COM 时，VOFA、串口调试助手或 Agent 打开 `clientPort`
  （状态字段 `externalComPort`）；`bridgePort` 是 EmberProbe 内部桥接口，
  不要用其他软件打开。
- 面板支持一键复制外部 COM 口。外部工具不需要连接 UART TCP，也不需要为
  KittyLink 单独改走 TCP。
- 目标 UART 的波特率、数据位、校验位和停止位在 KittyLink 面板中配置。
  VOFA 选择相同参数即可；在 VOFA 中修改波特率不会修改接收端目标 UART 配置。
- 扩展窗口需要保持运行。com0com 的同一端同一时间只允许一个外部程序打开；
  需要换工具时先关闭当前占用 `clientPort` 的程序。

Agent MCP 新增工具：

- `uart_status`：查看虚拟 COM、TCP 端点、参数、缓冲和等待状态。
- `uart_configure`：设置目标串口参数。
- `uart_read`：读取目标 UART 数据，支持 `utf8`、`hex`、`base64` 和等待超时。
- `uart_write`：向目标 UART 写入数据。
- `uart_close`：停止当前 UART 桥接轮询。

相关文件：

- `src/mcp/tools.js`
- `src/mcp/server.js`
- `src/services/agentRoutes.js`
- `src/agent/client.js`

### 3.4 侧栏、命令与设置

新增 KittyLink 卡片：

- `src/webview/sidebar/kittyLinkView.js`
- `src/webview/sidebar/app.css`
- `src/i18n/kittyLink.js`
- `src/i18n/zh.js`
- `src/i18n/en.js`

新增命令：

- `emberprobe.kittyLink.startGateway`
- `emberprobe.kittyLink.stopGateway`
- `emberprobe.kittyLink.setPairingCode`
- `emberprobe.kittyLink.revokeTrustedClients`
- `emberprobe.kittyLink.connect`
- `emberprobe.kittyLink.addReceiver`
- `emberprobe.kittyLink.renameReceiver`
- `emberprobe.kittyLink.clearReceiver`
- `emberprobe.kittyLink.disconnect`
- `emberprobe.kittyLink.virtualCom`
- `emberprobe.kittyLink.configureUart`
- `emberprobe.kittyLink.status`

新增设置：

- `emberprobe.kittyLink.gatewayPath`
- `emberprobe.kittyLink.listen`

界面结构调整：

- 将“调试器配置”从原 MCU 配置卡片中拆成独立卡片。
- 新增 `probe.configTitle`、`probe.source.kittylink` 双语文本。
- `webviewTemplate.js` 加载新的 `kittyLinkView.js`。

### 3.5 资源与打包

新增目录 `resources/kittylink/win32-x64/`：

- `kittylink-gateway.exe`
- `ensure-com0com-pair.ps1`

`package.json`：

- 版本从 `0.9.8` 升至 `0.9.22`。
- 增加 KittyLink 命令和设置声明。
- `files` 增加 `resources/kittylink/**/*`。

### 3.6 后续性能、队列与命名整理（0.9.14 - 0.9.16）

- DAP_Info 包长链路统一钳制：固件发送端、主机网关和插件桥接三层都把
  CMSIS-DAP `DAP_Info(0xFF)` 包长限制到 1019 字节，避免 STM32F4 Flash
  `DAP_TransferBlock` 触发 0x87 Hub 帧上限。
- HubHost 缓存当前槽位和射频启动代次，连续同一槽位转发跳过重复
  `BindSlot()` / `port_.Start()`，降低多包烧录的射频重置开销。
- 网关 KLY1 `write_frame()` 合并为单次缓冲区写入，减少 TCP 小包和系统调用。
- 电脑 A 启动本机网关时，槽位连接优先走 `127.0.0.1` 回环直连，不误用已保存的
  局域网 `lastAddress`，本机连接不弹远程地址输入框。
- 同网关槽位切换复用现有 TCP 连接：释放旧槽位、租用新槽位并更新 UART 会话，
  不再重复认证和重建客户端。
- 单电脑多槽接入：在已连接一个槽位后可点击“连接全部在线”，插件为其他空闲在线槽位
  分别建立客户端连接和独立 CMSIS-DAP TCP 虚拟探针。Agent 的 `probe_list` 会列出多个
  `kittylink-slot-N`，可通过 `probe_select` 切换读取不同接收端。
- Agent MCP 增加 `kittylink_slots` 与 `kittylink_connect_all`，可在枚举前主动建立所有空闲在线槽位。
- CMSIS-DAP TCP 桥会等待上一个 OpenOCD 客户端完成断开流程后再接收新连接，并安全处理客户端
  reset，避免重复读取时出现 `peer closed connection` / `CMD_INFO failed`。
- `hello` 响应中的槽位列表直接复用，减少启动网关和连接槽位时的重复无线扫描。
- 侧栏槽位列表移到 KittyLink 卡片顶部；自身已连接槽位显示“已连接 · 点击让出”；
  其他电脑占用的槽位显示“其他电脑占用 · 点击排队”，点击后进入同槽位 FIFO 队列；
  排队状态显示队列位置，也可再次点击取消排队；连接中显示“连接中…”，失败错误直接显示在卡片内。
- 同一接收端同一时间仍只有一个活动租约。当前使用者断开或点击让出后，网关先清理旧远端
  会话，再把租约交给队首，排队插件自动创建虚拟探针，不需要重新输入网关地址或配对码。
- 远程连接（电脑 B/C）折叠为独立区域；网关局域网地址过滤 `198.18.0.0/15`
  和明显虚拟网卡，优先真实 Wi-Fi/以太网，并支持一键复制。
- 启动本机网关时，物理 XR-DAP/CMSIS-DAP 卡片标记为“已由 KittyLink 网关托管”
  且不可选，停止网关后自动恢复物理 USB 探针。
- KittyLink 虚拟探针标题改为“KittyLink · 槽位 X（别名）”，本机显示“本机发送端直连”，
  远程显示“远程 <网关地址>”，CMSIS-DAP TCP 地址放入悬停提示。
- 修改固定配对码后，如果网关正在运行，直接提供“立即重启”选项使新配对码生效。
- 虚拟 COM 界面新增外部 COM 口复制按钮，并明确 `clientPort` 供 VOFA、外部
  串口工具和 Agent 使用，`bridgePort` 只供 EmberProbe 内部桥接使用。
- KittyLink 端到端 DAP 流水线：DAPP v1 在 1019 字节钳制后仍能正确协商；同一 KLY1
  连接最多 4 条请求在途；网关按连接顺序回包并批量提交同槽 USB 请求；发送端 Hub 支持
  4 深度异步无线窗口，旧发送端自动回退单包。

## 4. 配套 KittyLink 固件/网关修改

插件不是单独工作的，配套的 KittyLink 仓库（`youyucat/KittyLink`，v0.1.0 固件/网关发布提交 `30b50ae`）
做了以下修改：

### 4.1 固件

- Horco DAP_HS 引脚按 `DAP_HS_ESP_20231027_analysis` 和原理图适配：
  SWCLK 37、SWDIO 输出 47、SWDIO 回读 35、方向 36、nRESET 40、
  UART1 TX 42 / RX 41、状态灯 48、K-B 21。
- 发送端/接收端共用同一 Radio 镜像，支持 8 槽配对和独立槽位会话。
- 新增 `0x87` 多槽 Hub 转发。
- 新增 `0x88` 目标 UART 厂商命令：
  - `0x00` 能力查询；
  - `0x01` 设置波特率/数据位/校验/停止位；
  - `0x02` 双向交换；
  - `0x03` 关闭。
- 接收端在 `0x88` 活跃时把 UART1 路由到内部 SPSC 环，供 DAP 执行上下文直接读写。
- 配对完成后接收端 LED 显示绿色，在线状态通过 `0x25` 无损扫描刷新。
- RadioLink 与 Wi-Fi STA 是互斥的独立镜像；KittyLink 多槽功能使用
  `xrdap-horco-s3-radio.bin`。

### 4.2 网关

- `kittylink-gateway.exe` 独占发送端 USB，提供 KLY1 TCP 网关。
- 配对码认证、持久令牌、每槽独占活动租约，以及同一槽位的 FIFO 等待队列和自动交接。
- 新增 KLY1 `Uart` 帧（`0x08` / 响应 `0x88`）。
- DAP 与 UART 按槽位活动门控：
  - 同一槽位 DAP 最近活跃时 UART 返回 `WAIT`；
  - 不同槽位互不阻塞；
  - UART 作为 Bulk 流量进入公平队列，避免被交互 DAP 饿死。
- PING 响应增加 `uart` 能力位，新插件连接旧网关时不会发送不支持的 UART 帧。

## 5. 兼容性与边界

### 已适配

- OpenOCD 标准单镜像 ELF / HEX / BIN 烧录和校验。
- OpenOCD F5 调试、Attach、断点、单步、内存读写。
- OpenOCD RTT、实时变量采样、变量写入、外设寄存器、RTOS 任务。
- 芯片读取、目标控制、故障信息读取、目标自动扫描。
- Bootloader / 多镜像部署的 KittyLink TCP 身份绑定。
- KittyLink 目标 UART 日志读取、写入和 MCP 工具。

### 有明确边界

- `probe-rs` 和 `Near-DAP` 是独立硬件后端，不复用 KittyLink 虚拟 CMSIS-DAP 探针。
- XR-DAP 原生 overlay 不会自动把 KittyLink 识别成原生 XR-DAP 端点；当前使用
  OpenOCD CMSIS-DAP TCP 路径。
- 虚拟 COM 是字节流级 COM，不包含物理 UART 的全部 Modem 控制线、硬件流控
  （RTS/CTS）、Break、帧/校验/溢出错误状态和严格实时时序。
- 虚拟 COM 驱动首次安装需要 Windows UAC；未安装驱动时 Raw UART TCP、MCP 工具
  和固件 UART 本身仍可使用。
- 真实硬件上的无线兼容性、目标 Flash/GDB/RTT/UART 长稳、不同板卡供电和接线仍需
  实板验收。

## 6. 验证记录

- EmberProbe `npm run check:syntax`：430 个源文件通过。
- EmberProbe TypeScript 检查：通过。
- EmberProbe 定向测试：
  - `kitty-link.test.js`
  - `mcp-tools.test.js`
  - `agent-routes.test.js`
  - `sidebar-layout.test.js`
  - `webview.test.js`
  - `configuration-store.test.js`
  - `i18n-keys.test.js`
- EmberProbe `npm run test:fast`：170 个文件全部通过。
- KittyLink 固件宿主测试：基础、Horco 板级和 Hub 流水线 3 组全部通过。
- KittyLink Hub 模拟基准：相同 CSMA 链路、32 条 DAP 命令，同步停等 `11530 us`，
  4 深度流水线 `10090 us`，约提升 14% 吞吐。
- KittyLink 网关 Rust 测试：9 个单元测试和 4 个连接级集成测试全部通过
  （含 UART `WAIT`、同槽批量 USB、跨槽位独立性和队列交接）。
- ESP-IDF 5.5.6：Horco Radio 与 Wi-Fi 两个镜像均完整编译、链接和生成合并镜像。
- 产物校验：`firmware/bin/*.bin` 和 `host/bin/kittylink-gateway.exe` 的 SHA-256 已写入
  KittyLink 仓库 `SHA256SUMS`。

## 7. 主要文件清单

### 新增

- `src/services/kittyLinkService.js`
- `src/services/kittyLinkUartService.js`
- `src/webview/sidebar/kittyLinkView.js`
- `src/i18n/kittyLink.js`
- `test/kitty-link.test.js`
- `resources/kittylink/win32-x64/kittylink-gateway.exe`
- `resources/kittylink/win32-x64/ensure-com0com-pair.ps1`

### 修改

- `package.json`、`package-lock.json`
- `src/composition.js`、`src/extension.js`、`src/mainViewProvider.js`
- `src/services/probeConnectionService.js`
- `src/services/connectedProbes.js`
- `src/services/flashService.js`
- `src/services/deploymentController.js`
- `src/backends/openocd/index.js`
- `src/backends/openocd/deployment.js`
- `src/chipInfo.js`、`src/faultInfo.js`
- `src/hardware/openocdLaunch.js`、`src/hardware/openocdDiagnostics.js`
- `src/services/agentRoutes.js`、`src/agent/client.js`
- `src/mcp/tools.js`、`src/mcp/server.js`
- `src/controllers/sidebarRoutes.js`
- `src/webview/sidebar/renderer.js`、`src/webview/sidebar/app.css`
- `src/webviewTemplate.js`、`src/modernView.js`
- `src/i18n/zh.js`、`src/i18n/en.js`
- 相关测试与 `scripts/test-groups.js`
- `docs/design/multi-target-wireless-gateway.md`
- `docs/records/2026-12-28-horco-s3-hardware-adaptation.md`
