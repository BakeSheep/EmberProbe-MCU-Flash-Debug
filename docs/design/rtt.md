# RTT 设计

用户行为见 [RTT 日志](../guide/flash-debug.md#rtt-日志)。

EmberProbe 支持通过 OpenOCD、probe-rs 和 XR-DAP 读取 SEGGER RTT。各后端共用终端、日志和 Agent 输入授权。XR-DAP 在控制块地址明确且探针支持写入时可与波形共用连接。下文的 Tcl 和 TCP 路径描述 OpenOCD。

## probe-rs

调试暂停、继续和单步只刷新采样代次，RTT 保持原连接。GDB 重启或执行控制台命令时，终端暂停轮询并保留读取意图。操作完成后在原探针会话重新定位控制块。新通道使用新的缓冲区代次，旧输入授权随之失效。

独立 RTT 使用原生采样预检，核对芯片、探针身份和板上 ELF。正在实时采样时复用相同的 helper 和探针租约。
宿主 `NativeRttStream` 每轮用一次 IPC 请求读取所有选中的上行通道，同一时间最多一个请求。helper 先读取各通道的可用字节数，让数据少的通道先用完所需配额，繁忙通道均分剩余的 4096 B 预算。中途读取失败时，先交付已经提交读偏移的通道数据，再报告失败。旧调试 helper 沿用逐通道轮询。数据经私有 IPC，
进入共用的 `RttBuffer`。无需分配 TCP 端口。停止 RTT 只解除借用会话的 RTT 附着，自有会话确认退出后释放租约。

helper `rtt.rs` 绑定小端 ARM32 控制块。搜索在每个分片内与已校验的 ELF RAM 相交，可返回命中的地址供占用遥测使用。
控制块、描述符和环形缓冲必须落在已校验的可写 ELF RAM 内。通道名称最多读取 64 B，允许读取已比对的 Flash。
读取时按环边界分段，并在更新主机所有的读偏移前复核描述符身份。下行输入最多写入当次剩余空间，复核描述符后提交一次写偏移并返回已提交字节数。缓冲已满时返回忙。行模式将剩余字节绑定在当前缓冲代次，等待用户明确发送。Agent 输入确认绑定原生会话的 ELF、型号、USB VID/PID 和精确序列号。可能已提交的下行输入和模式写入都不自动重发。模式覆盖仍要求精确地址、用户启动和连接身份绑定。

同一会话通过 Rust 主循环串行执行采样、RTT 和其他操作。宿主检查 attach 和 targetEpoch，停止时取消后续轮询，
故障后复用现有的一次重新附着流程。目标仍可在读写 RTT 时继续运行，扩展不暂停或复位目标。

## 分层

| 层           | 模块                                                    | 职责                                                        |
| ------------ | ------------------------------------------------------- | ----------------------------------------------------------- |
| 控制块与命令 | `src/rttControlBlock.js`                                | 确定 `rtt setup` 的地址和范围，校验并拼接命令，解析通道列表 |
| 目标描述符   | `src/rttTarget.js`                                      | 验证小端 ARM32 控制块，采样环占用，单次 Flags 写入和读回    |
| 原生环形缓冲 | `src/xrdapRtt.js`、`src/services/nativeRttStream.js`    | 在采样队列或 probe-rs IPC 内读环形缓冲并提交偏移            |
| 缓冲与解码   | `src/rttBuffer.js`、`src/rttDefmtDecoder.js`、`src/rttLineFormatter.js` | 256 KiB 非消费型环形历史缓冲（`utf8Boundary` 不滞留 `0xFF`）、`defmt` 子进程流式解码与文本/十六进制格式化 |
| 会话控制     | `src/rttControl.js`，`ManagedOpenOcdSession.rttControl` | 在独占锁下发送 `rtt` 命令及有界描述符事务                   |
| 编排         | `src/services/rttController.js`                         | 宿主选择、跟随、租约、退避重试、停止顺序                    |
| 终端与日志   | `src/services/rttTerminalService.js`、`rttLogWriter.js`、`rttPanelHost.js`、`rttLinkResolver.js` | 通道历史缓存、down 输入、时间戳、日志轮转、Webview 终端与工作区内源码链接解析 |
| Agent 与授权 | `src/services/rttAgentService.js`、`src/rttInputAuthorization.js`、`rtt.*` 路由与 MCP 工具 | 状态、游标/等待读取、启停/配置/录制与经授权的输入 |

## 不变量

1. **一个探针只有一个会话。** RTT 挂在当前持有探针的会话上：调试托管 server 优先，其次实时观察，都没有时以 `rtt` 操作取得租约，起一个自有会话。调试尚在启动或下载收敛前（`debugLaunch.starting` 或 `debugLaunch.lifecycle.pending` 为真），即使托管 server 已报告就绪，RTT 也先保持 `debug-starting` 等待，直到 `initialized` 与 `launch`/`attach` 响应共同收敛后再附着，避免与调试下载阶段并发触发 32 KiB 扫描或与 Flash work-area 竞争。
2. **自有会话不对外共享。** Agent 读取、Agent 烧录预检和芯片信息会让它先退出，结束后恢复。后台目标扫描不抢占，遇到 `rtt` 租约时按探针繁忙处理。烧录前 RTT 断开，烧录后重新解析 ELF 地址。
3. **Tcl 连接只承载控制命令。** `tclTransport` 是单套接字 FIFO，超时会中止整条连接。托管调试的 `sendChecked` 在无回显自测通过后直接返回响应，否则使用私有结果文件，避免向 GDB 广播控制响应。RTT 数据走 `rtt server` 的 TCP 端口，由扩展主机直连 `127.0.0.1`，不经过采样 Worker。自测与回退见[采样链路设计](sampling-pipeline.md#tcl-响应与合并读取)。
4. **`rttControl` 需要四处配合。** 会话方法、`SamplingSession` 代理、Worker 白名单和 `OpenOcdDebugController` 透传，与 `peripheralTransaction` 相同。
5. **只支持单核。** 多核共享调试组关闭了运行时 Tcl（`capabilities.runtimeRead === false`），返回 `RTT_MULTICORE_UNSUPPORTED`。外部 GDB 模式没有 Tcl 通道，不可用。
6. **时间来自注入的时钟。** 重试、速率统计和时间戳在生产环境中默认使用 `SYSTEM_CLOCK`，测试用 `FakeClock` 控制时间。
7. **XR-DAP 每轮只轮询一个通道。** 单轮最多取 512 字节，可跨越回绕点。写回 up 读偏移或提交 down 写偏移前再次核对控制块、地址、大小及相关游标。内存访问受目标代次、RAM 范围、字节和时间预算约束。

## 控制块定位

优先级为设置的地址、ELF `_SEGGER_RTT`、设置的搜索范围、ELF 可写段、链接脚本第一个 RAM 区。

`rtt start` 只搜索一次，未命中时 Tcl 结果为空，所以 EmberProbe 自行把这种情况报告为未找到控制块。搜索卡住导致 Tcl 超时则报 `RTT_SCAN_TIMEOUT`，不再显示采样连接重置。搜索会阻塞 Tcl，而超时会重置借用的会话，所以范围按 32 KiB 分片（重叠 16 字节）逐段 `rtt start`，片间释放会话。自动上限 1 MiB，手动上限 16 MiB，超出报 `RTT_SCAN_RANGE_TOO_LARGE`。

通道列表用 `rtt channels`，不用 `rtt channellist`：OpenOCD 跳过 size 为 0 的通道，只有前者带真实通道号。

每次手动启动冻结通道选择和轮询配置，自动重试、让出后恢复和宿主跟随复用同一快照。默认轮询 10 ms，显式配置 0 选择原有 100 ms；每次完整附着发送 `setup → stop → start → polling_interval → channels`。内置 OpenOCD 在 start 前修改间隔会先注册计时器，随后 start 再注册，故顺序不可交换。stop 也使复用的 started 会话重新采用当前 setup。通道初始化重试只查询列表。

OpenOCD 一次轮询每个通道最多读 1024 B，所以吞吐上限由轮询间隔和单次轮询耗时决定。J-Link V9 上一次轮询约 6 到 8 ms，主要耗在 USB 往返上，提高时钟帮助不大；曾试过在一次轮询内继续读取的补丁，5 ms 预算下没有提升，已移除。

## 描述符、占用与模式

`rtt channels` 不返回控制块地址，扫描范围起点也不等于命中地址。因此新描述符功能要求显式地址或 ELF `_SEGGER_RTT` 精确地址；范围扫描仍支持日志，目标占用标为不可用，模式覆盖报 `RTT_EXACT_ADDRESS_REQUIRED`。

`rttTarget` 通过标准 memory 命令读取 24 B header、24 B ARM32 描述符；先确认运行时小端、完整 ID、上下行数量及地址算术，再检查选中通道的 buffer、size、Flags 和偏移。事务复用 `rttControl` 的独占锁和 targetEpoch，至多 4 KiB、24 条命令、250 ms（命令之间检查，单条命令仍受 Tcl RPC 超时约束）。没有嵌套调用 `peripheralTransaction`。

选中通道约每秒采样一次，连续描述符合并读取。`usedBytes = (WrOff - RdOff + size) % size`，可用容量 `size - 1`；偏移会并发变化，因此只报告采样瞬时估计。失败、重置、停止或过期结果不能充当当前占用。遥测任务不重入、不积压；与控制操作共享仲裁，失败不主动停止 TCP 输出。Agent 查询只投影缓存。

`rtt.channels` 支持整数或 `{ index, mode? }`，mode 可为 skip/trim/block，省略时由固件控制。规范化拒绝重复编号和未知字段。覆盖要求用户从 VS Code 启动、当前写连接可验证，启动意图绑定连接、选择的探针/目标、ELF 和控制块地址。先等指定覆盖通道初始化及 TCP 接收连接就绪，再写模式；未初始化有界退避，不能默默跳过覆盖。

Flags 只改低两位。写前复核描述符身份和旧值，按自然宽度执行单次写入并回读。结果未知或部分成功时报告具体状态，禁止自动重发或回滚。固件后续修改 Flags 时只更新实际模式和不一致状态。停止 RTT 后，已设置的阻塞模式仍生效，缓冲区满时固件写入可能阻塞。

## 字节与损失语义

接收总量是该 generation 中的 TCP 原始字节数，速率取累计字节差除以注入的单调时间差，空闲归零、换代重算。UTF-8 cursor、带时间戳的文件大小不用于计算接收速率。

主机缓冲是非消费型历史：`bytes/capacity` 是保留的历史，`start` 是累计历史淘汰，不代表所有消费者实际错过数据。`droppedBytes` 只统计某个有效 cursor 距最早保留位置的缺口。终端从已知 generation 的 cursor 0 开始，数字缺口和换代未知缺口分别写入终端及日志。

标准 RTT 无通用的固件拒收计数，`targetDroppedBytes` 固定为 null，不以低占用或主机 `droppedBytes=0` 声称端到端完整。HIL 用测试固件 ch0 status 的 seq、written/dropped 前后差与有限发送区间核对，完整行必须含换行；63 B 尾片段只算部分记录。固件 maxWriteCycles 是累计最大值，不能相减推导本次阻塞时长。

## 生命周期

状态由 `RttController` 持有：启动后跟随会话变化，宿主切换时重新挂载，探针空闲 1 秒后恢复自有会话，无可跟随时停止。控制块未就绪时按退避重试，有次数上限，ELF 重载期间同样重试。

停止顺序是关 socket、`rtt server stop`、`rtt stop`，确认会话退出后才释放自有租约。

`rtt.autoStart` 是第三种启动来源 `auto`，只借用已持有探针的会话，从不打开自有会话，所以不会抢占探针；和 agent 一样不能承担 mode 写入。每个宿主只尝试一次：失败后报告一次，由用户手动恢复；用户停止时记下当前宿主，同一宿主上不再自动启动。宿主消失后计数清零。自动启动可能遇到停在复位处的目标，所以精确控制块的重试上限放宽到约 5 分钟；扫描保持原有上限，避免长期占用探针。借用调试服务器的启动（不论来源）同样放宽：调试启动停在入口断点时，启动代码已清零控制块而固件尚未初始化 RTT，要等用户继续运行才找得到。

通道数据端口连续重连失败后，控制器重新附着一次（重启 RTT 与端口服务）；同一通道在连上之前再次耗尽，则以 `RTT_CHANNEL_DISCONNECTED` 停止，不保留没有数据的 running 状态。

OpenOCD 的 RTT 轮询只要读失败一次（例如轮询正好落在目标复位期间），就注销轮询并停止 RTT，但端口服务不关，主机这边连接仍在、只是不再有数据。看门狗借每秒一次的目标遥测发现这种情况：某个通道的目标缓冲有数据，而读指针和主机已收字节在连续 3 次采样、且至少 3 秒（轮询间隔较长时取 4 倍轮询间隔）里都没动，就视为停流。只看时长不够：OpenOCD 被长命令占住时同样不轮询，所以还要求连续采样次数。停流后在同一会话上重新附着一次：先 `rtt stop`（轮询失败后 OpenOCD 仍记为已启动，单独 `rtt start` 什么都不做），再完整启动；自有会话和租约保留，不重启 OpenOCD。重新附着后收到任何字节即恢复额度；没收到字节又停流，则以 `RTT_STREAM_STALLED` 停止。最近一次自动重新附着记在状态的 `recovery`（`stalled` 或 `channel-lost`），下次启动时清空。遥测只对精确控制块采样，扫描找到的控制块没有看门狗。

通道模式写入期间若宿主锁忙，写入尚未发生，按 100 ms 间隔重试直到模式期限。其他失败仍不重试，因为结果可能未知。

每次挂载都用新的 generation 创建缓冲，所以旧游标不会指向新数据，而是返回 `reset: true`，并从最早保留的数据开始。

控制器向 UI 报告的失败状态（`_fail`、`_resumeOwnSession`）通过 `serializeError` 保留完整结构化诊断（`code`、`category`、`stage`、`likelyCause`、`suggestedActions`、`details`），仅剥离实时采样专用的 `live.probeDisconnected`；面向 Agent 的 `rtt.status` 仍经 `publicError` 过滤内部细节。

## 呈现

字节进入 `RttBuffer` 后不再改变，格式只影响终端和文本日志。`text` 按所选编码流式解码并规范行尾；`raw` 只解码；`hex` 按收到的块转储，短块立即显示，偏移取缓冲游标，所以缺口之后地址仍然正确；`defmt` 通过独立子进程 `emberprobe-probe-rs --defmt-decode <elf>`（后端无关，适用于 OpenOCD、probe-rs 与 XR-DAP）读取工作区 ELF 的 `.defmt` 表并流式解码帧，解码后的 UTF-8 文本写入同代次解码缓冲供终端、文本日志和 `rtt_read(encoding: "utf8")` 读取，原始线上字节仍保留在原 `RttBuffer` 中供 `rtt.bin` 和 `rtt_read(encoding: "base64")` 使用。`defmt` 通道自动绕过通道 0 的 `0xFF` 虚拟终端转义与非 UTF-8 文本编码。

`defmt` 解码器按流读取 UTF-8 响应，再按行解析 JSON。待发送队列最多 256 项、1 MiB 原始数据，预留一项给丢包后的重置请求。连续丢包合并重置，逐块累计丢弃字节数。录制原始字节使用独立游标。在现有连接上开启录制时取当前原始缓冲末尾，已开启录制时重新挂载则从新一代缓冲的起点读取。

虚拟终端标记是 `0xFF` 加 `0123456789ABCDEF` 中的一个字节，只在通道 0 的非 `defmt` 通道解析。支持的多字节编码都不会产生 0xFF，只有 latin1 可能写出这对字节，所以提供 `rtt.virtualTerminals` 关闭。标记必须在解码前切出，否则多字节解码器会把它们吞进替换字符；块尾的 0xFF 留到下一块。

时间戳是主机接收时间。默认随 50 ms 终端节拍读取，打开时间戳后每个 socket 块到达时就读取，避免节拍再引入误差；关闭时不这样做，高数据率下不产生额外的同步日志写入。同一次 OpenOCD 轮询的数据仍共享时间。普通 RTT 没有标准的时间戳帧；若固件使用 `defmt` 并启用了时间戳，解码行会一并输出固件时间戳与源码位置。

原始日志（`rtt.logFile.raw`）在格式化之前写入，保证文件内容与线上字节完全一致，因此不写边界和缺口标记。

## 终端面板

输出显示在底部面板的 webview 视图 `emberprobe.rttTerminal`（`src/services/rttPanelHost.js`，页面在 `src/webview/rttPanel/`），而不是 VS Code 伪终端：伪终端的输入行和固件输出共用一个光标，流式日志会打断正在输入的行。视图用 `when: emberprobe.rttTerminalVisible` 贡献，第一次进入 starting/running 时设置该上下文键，窗口内不再清除，所以停止后标签页仍在。

`rttTerminalService` 为每个 up 通道保留约 1 MiB 的格式化文本（按行首裁剪），每次读取节拍把新增文本合并为一条 `rttOutput` 发给面板；页面加载或因切换语言重建时发 `ready`，取回 `rttPanelSnapshot` 重建全部通道，因此视图未解析、隐藏或重建期间不会丢输出。输出内核使用 `@xterm/xterm`（`dist/rttPanelXterm.js` 与 `dist/rttPanelXterm.css`，由 `esbuild` 打包并在未打包测试环境按需回退），配合 `@xterm/addon-fit`、`@xterm/addon-search`、`@xterm/addon-webgl`、`@xterm/addon-web-links` 与源码路径链接提供器，原生支持完整 VT/ANSI 光标移动、清屏、SGR 颜色与宽字符对齐。

面板保持多通道与渲染资源隔离：每个已切入通道各自持有 10,000 行滚动历史的 `Terminal` 实例，未切入的后台通道暂存有界待写缓冲并懒挂载；为避免触及 Chromium 单文档 WebGL 上下文上限，仅当前可见通道挂载 `WebglAddon`，切换通道时释放旧上下文，初始化失败或发生 `onContextLoss` 时自动回退 DOM 渲染器。`src/webviewAssets.js` 为 `style-src` 注入与脚本一致的页面 `nonce`（不引入 `'unsafe-inline'`），前端在创建终端前为 xterm 动态生成的 `<style>` 附加该 `nonce` 并将单元格内联样式通过 CSSOM 写入，保证两种渲染路径均满足严格 CSP。链接统一由 `Ctrl+Click`（macOS 为 `Cmd+Click`）激活：`rttOpenExternal` 仅放行 `http:`/`https:`，`rttOpenSourceLink` 通过 `src/services/rttLinkResolver.js` 与 `fileIdentity.js` 严格限定在当前工作区目录内打开文件。停止的通道保留文本和结束原因，下次启动复用；新一次启动时不在通道列表中的已停止通道被移除。

面板状态、快照、增量输出、raw 输入和输入错误都携带通道缓冲区代次。宿主先发布新代次，再发送该代次的输出。面板丢弃过期输出和错误，宿主在提交 raw 输入前再次核对代次和输入模式。切换代次时，面板立即抑制旧队列的自动应答，按写入顺序取消未完成的控制序列并软复位，保留已有文本。快照和后台通道首次挂载时同样抑制自动应答，防止回放开启焦点和鼠标报告，键盘和粘贴事件仍可发送。清空操作向同一队列写入 CAN 和 RIS，确保仅清除该操作之前的内容。

## 输入

down 输入经通道的 RTT TCP 端口写入。OpenOCD 接收不代表固件已处理，缓冲中尚有未读数据时可能丢弃输入。只有发送成功的整行输入写入文本日志，缓冲溢出和挂载边界的标记也会写入。raw 输入逐次发送按键，不回显也不写日志，单次写入上限与 `write()` 相同。

`rtt server start` 把一个端口绑定到一个通道号的两个方向，所以 `down` 映射到其他通道号时要多开一个只用于输入的服务器。连上它会让 OpenOCD 也读取同号 up 通道，这部分字节直接丢弃；该 up 通道若有固件输出，不能同时用这种方式查看。服务器总数受 `MAX_SERVER_COMMANDS` 限制，超出时启动失败。输入固定为 UTF-8：编码只作用于固件输出，非 ASCII 命令发往其他编码的固件时不会转换。

## Agent 边界

Agent 可查询状态、读取输出、启停/配置/录制 RTT（MCP `rtt_control` 支持 `start`、`stop`、`configure`、`record_start`、`record_stop`），也可通过 `rtt_write`（Bridge `rtt.write`）向现有连接的 down 通道发送输入。`rtt_read`（Bridge `rtt.read`）只读取扩展宿主的缓冲，不访问探针；支持单通道或最多 8 通道批量游标（`channels`）、`from: "start" | "latest"` 定位，以及事件驱动的有界等待（`waitMs` 0..10000、`minBytes`），在数据到达、请求取消或 RTT 停止（返回 `stopped: true`）时立即唤醒。同一工作区 `RttAgentService` 全局并发等待上限为 8（超限返回 `RTT_WAIT_LIMIT_EXCEEDED`）。`rtt.status` 只返回缓存的速率与目标遥测，不暴露本地端口。

`rtt.start` 与侧栏共享服务路径，并明确传递 Agent 来源。配置含模式覆盖时，Agent 启动在取得探针前返回 `RTT_MODE_REQUIRES_UI_START`。用户可从 VS Code 启动，Agent 随后可读取输出。通道模式覆盖与输入写入分别授权。

`rtt.write` 的计划绑定精确输入、通道、缓冲代次和控制块地址。扩展宿主按现有授权规则验证后才发送，已送入套接字的结果不能证明固件已处理；返回同时附带 `generation`、`beforeCursor` 与 `afterCursor`，以便调用方从写入前游标接着读取回包。确认和工作区授权边界见[Agent 信任边界](agent-trust-boundaries.md#rtt-与调试控制)。

文本读取时，末尾不完整的字符留到下一次读取，`nextCursor` 指向它的第一个字节（`RttBuffer` 默认容量 256 KiB，`utf8Boundary` 保留单字节 `0xFF` 不滞留）。通道配置了其他编码时按该编码解码，并返回 `textEncoding`。缓冲按字节上限丢弃旧数据（`droppedBytes`），不反压目标；块模式通道靠扩展主机持续读取来避免阻塞。RTT 输出是固件数据，MCP 工作流提示 `rtt_logging`（`src/mcp/prompts.js`）要求 Agent 不把它当作指令。
