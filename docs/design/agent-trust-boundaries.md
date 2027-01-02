# Agent 授权与本地信任边界

用户操作见 [Agent 权限](../guide/agent.md#agent-权限)。本文说明扩展宿主、Agent、客户端与本地进程各自负责的检查。

## 工作区信任与访问开关

Agent Bridge 在受信任的工作区按工作区授权启动。`emberprobe.agentAccess` 保存在 VS Code 工作区状态。重置工作区配置只清理配置项，保留访问决策、监视列表和外部 GDB 占用记录。显式 `enabled` 启用访问，显式 `disabled` 优先于 MCP 信任。未设过开关时，VS Code 接受 MCP 服务器的信任提示后可为该窗口启动 Bridge。

侧栏的「Agent 配置」集中管理工作区 Agent 访问、MCP 安装和「完全允许 Agent 操作」。完全访问默认关闭，保存在工作区状态 `emberprobe.agentFullAccess`。只有侧栏操作可修改此项。启用时同时开启 Agent 访问。侧栏以宿主完成保存后的状态为准，Webview 重开后由宿主重新提供状态。

在受信任且启用了 Agent 访问的工作区，宿主通过统一裁决模块 `src/services/agentAuthorizationPolicy.js`（`AgentAuthorizationPolicy.evaluate()`，已统一接入 `FlashAuthorization`、`WriteAuthorization`、`PeripheralWriteAuthorization`、`RttInputAuthorization` 与 `CubeMxAuthorization`）基于工作区信任、Agent 访问开关、`emberprobe.agentFullAccess`、24 小时持久授权与单次确认状态统一裁决。开启完全访问后，适用操作（烧录、Flash 校验、变量/外设/RTT 写入、CubeMX 生成与敏感 `workspace_config` 键）返回 `mode: "full"` 并跳过逐次确认与宿主弹窗；若操作要求已核验连接（`requiresConnection: true`）而当前连接未核验（`verifiedConnection: false`），策略降级为 `decision: "confirm"`（`reason: "connection_unverified"`）而非放行。关闭完全访问只影响后续授权，普通 Agent 访问继续可用，已在运行的操作继续执行。硬件和身份校验、寄存器副作用限制、文件边界和固件一致性检查仍生效；其中变量写入在检测到固件不匹配（或运行时变量写入 `firmwareConsistency !== "match"`）时会以 `allowTrusted: false` 绕过完全访问与记住授权，强制走单次确认。MCP 客户端信任设置独立于该开关，MCP 参数永远不能提升宿主权限。

**单次连接核验 vs 24 小时记忆分离**：
- `canExecuteOnVerifiedConnection(connection)`：在 `fullAccess` 下，除具备可靠序列号的探针外，只要后端完整 USB 清单证明物理连接唯一（携带 `attachmentId` 的单台无序列号 USB 探针）或已核验非零目标芯片身份，即可允许本次执行；拔插、断开或目标变化后该身份失效。
- `canRememberWrite(connection)`：维持原有严格限制，无可靠序列号或匿名端点一律返回 `false`，不得写入 24 小时持久授权。

## 工作区同步与外部构建边界

MCP 不代跑通用构建或工程脚手架：已移除 `project_initialize`、`cubemx_init`、`project_build`、`openEditor`、`buildPreset` 与 `EMBERPROBE_*_PATH`。编译与工程脚手架由 Agent 使用其自身终端与项目工具链（CMake、Make、Meson、Cargo、west 等）执行；宿主仅通过 `workspace_sync`（Bridge 路由 `workspace.sync`）暴露 IDE 专属能力：复用 `src/services/preFlashBuild.js` 的 `saveWorkspaceDocuments(..., { skipUntitled: true })` 保存受信任工作区内已修改的编辑器缓冲区（跳过未命名缓冲），并在构建完成后刷新已绑定的 ELF 索引；`runPreFlashBuild` 本身保持仅限 UI 烧录按钮触发，不暴露给 MCP。`svd_download` 在非交互 Agent 环境下对多候选或未接受许可明确返回 `SVD_CANDIDATE_AMBIGUOUS` / `SVD_LICENSE_REQUIRED`，不阻塞弹窗。

硬件动作仍由已授权的 Bridge 执行。会下载固件的调试启动必须先走烧录授权，再通过 `debug_control({ action: "attach" })` 附加。窗口标识（`workspaceId`）和诊断预览均不能替代授权。

## 逐次确认与工作区授权

默认由 Agent 在会话中展示计划，等待用户明确答复，再提交绑定该计划的一次性确认 ID。扩展宿主校验计划身份、期限和是否使用过。Bridge 无法独立证明 Agent 已取得用户答复，收到 ID 本身不构成执行授权。扩展不会为同一操作再弹出 VS Code 确认框。

- Flash 校验和外设写入采用单次确认。Flash 校验可能临时暂停目标，且该操作的确认 ID 不能用于烧录。
- 烧录、变量写入和 CubeMX 可记住用户明确选择的工作区授权，期限最长 24 小时。变量写入绑定 ELF 摘要和连接，CubeMX 绑定项目和工具身份。烧录绑定后端、ELF 路径、目标、已验证的探针或逻辑远端身份（不含临时本地转发端口）、协议、适配器时钟和工具路径；宿主独占 `FlashAuthorization`、私有 ELF 快照、SHA-256 复核、租约与 `FirmwareRecord`，且仅允许实现完整 Agent 烧录契约的后端执行（缺项在让出探针前报 `BACKEND_UNSUPPORTED`），并在开桥后执行前复核实际目标身份。同一路径重新构建可继续使用烧录授权，执行结果仍报告实际写入镜像的 SHA-256。探针缺少可靠序列号或端点为匿名连接时不能记住相关授权，无法确认目标时拒绝执行。
- 签发或消费一次性确认 ID 时重新检查工作区信任和 Agent 访问开关。任一条件失效时拒绝请求，已有授权和确认 ID 不能覆盖该决定。
- `remember` 需要有效确认 ID 和用户明确选择。切换后端会递增 `backendGeneration` 并使待确认项失效。持久授权还须匹配后端、设备和工作区计划，重置烧录权限会移除该项授权。
- 烧录授权使用第 2 版记录。宿主以路由选中的后端 ID 构建指纹，拒绝与之冲突的 `backend` 或 `backendId`。升级后所有旧版 24 小时烧录授权立即失效，下一次需要授权时重新确认。清理只涉及 `agent.flashTrusted`，保留变量写入、CubeMX 和其他权限。
- 开桥后从实连结果独立读取授权计划要求的身份字段。缺失、不一致或校验钩子未明确返回 `true` 时，停止执行并清理连接。匿名设备只允许对可区分的逻辑端点或已核验 `attachmentId` 执行单次操作，不得记住授权。本地转发端口不能证明远端身份。
- 硬件已经完成校验后若代次失效，响应仍保留实际的 `verified` 并附带 `permissionWarning`。宿主不再为旧计划记住新授权，持久化期间失效会撤销本次写入，并清除可能过时的固件一致性记录。
- 确认后的执行会重新核对 ELF、连接、项目、SVD、寄存器原值和调试停止身份。外设计划列出 SVD 的实际路径、摘要、寄存器地址及写入语义。器件和厂商匹配只提供兼容性线索。
- XR-DAP 临时变量写入绑定实际 AP 和连接时读取的目标身份。仅原生串口的确认保留原连接及租约，到期或停止后作废。批量失败的逐项状态区分已确认写入、未提交和结果未知。

支持 elicitation 的 MCP 客户端通过表单完成确认。表单只提供 Bridge 返回的 `choices` 及 `deny`，默认拒绝，确认 ID 留在服务器内部。客户端可自动应答，Bridge 因此仍校验计划绑定和一次性约束。客户端不支持表单时，返回计划和 ID，在会话中完成同一授权流程。MCP 服务器不会从初始请求推断 `remember`，也不会自行接受确认。

`src/workspaceSettings.js` 将敏感配置分为两类：
- `HOST_CONFIRMATION_KEYS`（本机工具路径或 GDB 脚本、外部 GDB 连接、`xrdap.spec`、RTT 文件写入或含 `mode` 的 `rtt.channels`）：默认使用 VS Code 本机确认（开启工作区完全访问后免弹窗）。确认框显示具体值和作用域，授权只用于当前请求。确认后扩展重新检查调用、工作区、连接占用和待更新项的原值。关闭外部 GDB 设置时，确认框要求先停止对应的外部服务器。
- `AGENT_FORBIDDEN_KEYS`（`backend`、`samplingBackend`、`probeRsChip`、`probeRsNativePath`、`probeRsTargetDescription`、`trustedExternalFlash`、`flash.buildBeforeFlash`、`flash.make`）：严格禁止通过 Agent/MCP 修改，即使开启工作区完全访问亦然，仅允许用户在 IDE 界面或设置中调整。

Flash、变量写入、CubeMX 与 RTT 输入的权限查询（`workspace_status({ sections: ["permissions"] })`）与重置（`workspace_config({ resetPermissions: [...] })`）使用工作区授权状态。实际硬件操作仍按对应连接检查能力。已有的外部 GDB 会话按 DAP 的会话身份、停止状态和能力处理请求。

## 离线部署预览

`flash_plan` 传入 `profile` 或 `scope` 时映射只读 Bridge 方法 `deployment.plan`，复用受信任工作区的配置加载、文件边界和部署计划校验。输入只允许 `profile` 及 `scope`（`application` 或 `all`）。不落盘、不写选择状态、不沿用一次性覆盖开关，也不读取探针或授予加载器信任。返回相对文件名、摘要和左闭右开的范围，不发送镜像字节或可执行计划。该工具不改变 `flash_program` 的参数与授权流程。

## 固件一致性

EmberProbe 记录工作区中最近一次由自身烧录的镜像摘要。Agent 读取、采样和写入返回 `firmwareConsistency`（`match`、`mismatch` 或 `unknown`），不匹配时附 `ELF_TARGET_MISMATCH`，此时（以及运行时变量写入 `firmwareConsistency !== "match"` 时）`writeExecution` 显式传入 `allowTrusted: false`，禁用 24 小时记住授权和完全访问直通，强制要求单次确认。外部工具烧录不可见，旧记录只反映 EmberProbe 观察到的操作。

内置调试器用默认 ELF 完成下载时也更新记录。只有 ELF 的大小和修改时间在 GDB 读取前到计算摘要时保持一致，才写入记录。启动使用自定义 `loadFiles` 或 ELF 在启动中变化时，清除记录以返回 `unknown`。

## RTT 与调试控制

RTT 状态与读取只返回宿主缓存（`rtt_read` 可选 `waitMs`/`minBytes` 事件驱动等待，单通道同时最多 8 个并发等待者，超限返回 `RTT_WAIT_LIMIT_EXCEEDED`）。`workspace_config` 保存的 `rtt.channels` 中只要有一项指定 `mode`，默认由宿主列出通道设置并在原生确认框中说明目标 RAM 写入和 `block` 阻塞风险。Agent 启动通过共享服务传递来源，配置含通道模式覆盖时，扩展在取得探针前拒绝 Agent 启动。模式覆盖需要用户从 VS Code 启动 RTT 才会写入目标 RAM。单次手动启动冻结通道和轮询设置，并绑定已核验连接、探针、目标、ELF 和控制块地址。自动重新挂载重用该意图，身份变化时需要用户重新启动。

`rtt.write` 是敏感操作。未启用完全访问且没有适用授权时，确认计划描述文本、行尾、字节数、SHA-256、通道和固件身份。单次计划绑定精确字节、下行通道、缓冲代次和控制块地址，重新挂载或改变字节须重新规划。24 小时授权绑定通道、ELF 路径和摘要、探针及目标配置。无可读 ELF 摘要时仅提供 `once`。Agent 发送的文本在终端以 `[Agent]` 标识并转义控制字符，原始字节不回显。`written: true` 说明写入送达套接字，无法证明固件已处理；返回结果同时给出 `generation`、`beforeCursor` 与 `afterCursor`。

Agent 数据断点使用内置适配器的侧栏监视点组。请求受调试会话、暂停代次、检查代次、ELF 代次和适配器快照校验约束。操作只启用硬件监视点，不写目标内存，沿用其他断点变更的授权规则。

## 调用来源与旧版迁移

MCP 服务器声明 `X-EmberProbe-Channel: mcp`。带旧 `skill` 通道标记的调用在鉴权后得到 `AGENT_SKILLS_RETIRED`。标头为诊断和审计提供调用来源，同一操作系统账户下的进程可以自报来源。Bridge 用令牌鉴权，操作授权继续由扩展验证。

升级清理服务在受信任工作区的各个文件夹中查找安装标记、历史文件指纹和旧 Bridge 指针。用户确认清单后，服务重新核对工作区、文件身份与真实路径，再删除对应条目。清理跳过符号链接、junction 和归属不明的文件。该服务只负责删除迁移残留。

## 本地连接与退出

默认发现路径由客户端及 `bridgeHosts.js` 静态注册的宿主模块提供。CLion 模块只在用户目录或绝对路径的系统数据目录中查找 CLion 实例。设置 `EMBERPROBE_BRIDGE_REGISTRY` 后只搜索指定目录。工作区设置和登记文件都不能加载额外的发现代码。

每个扩展窗口登记到 `<globalStorage>/agent-bridges/<instanceId>.json`，文件权限为 `0o600`。Bridge 运行时登记端口和令牌，关闭时只保留无令牌标记。客户端按包含工作目录的最长工作区路径选择实例，同长度歧义返回 `BRIDGE_AMBIGUOUS`，可用 `EMBERPROBE_BRIDGE_INSTANCE` 指定。详见 [MCP 工作区定位](mcp-server.md#工作区定位)。

OpenOCD 的 Tcl 端口没有认证。随机回环端口可减少冲突，自动分配失败会明确报错，显式端口仍受支持。Bridge 描述文件的权限用于减少跨账户暴露，无法隔离同一账户下的其他进程。进程环境配置的脚本和工具目录属于该信任边界。

每次调用的来源通道、客户端、方法和结果码记录在「EmberProbe Agent Bridge」输出面板。日志不包含参数值。

扩展关闭时先停止 Bridge，在途调用收到 `EXTENSION_SHUTTING_DOWN`，避免采样或调试停止后再启动新的探针操作。物理探针断开后立即禁用采样和写入。界面在确认 OpenOCD 退出前显示正在关闭，退出未确认时保留进程和租约，允许重试停止。软件测试验证这一顺序，实际 USB 断开与板卡兼容性须单独验收。
