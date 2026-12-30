# MCP 服务器设计

用户配置见 [MCP 服务器](../guide/agent.md#mcp-服务器)，确认与信任边界见 [Agent 信任边界](agent-trust-boundaries.md)。

EmberProbe 随扩展提供 MCP（Model Context Protocol）stdio 服务器 `dist/mcp-server.js`。服务器校验工具参数，处理确认交互和诊断转换，并通过本地 Agent Bridge 调用扩展。扩展负责鉴权、确认 ID 与输入校验，并管理探针互斥。

```
MCP 客户端 ──stdio──> dist/mcp-server.js ──HTTP 127.0.0.1 (Bearer token)──> Agent Bridge ──> services ──> ProbeCoordinator
```

## 注册

扩展在支持 `vscode.lm.registerMcpServerDefinitionProvider` 的版本上注册 MCP server definition provider（id `emberprobe`）。服务器以 `process.execPath` 和 `ELECTRON_RUN_AS_NODE=1` 启动，按注入的 `EMBERPROBE_BRIDGE_REGISTRY` 和 `EMBERPROBE_BRIDGE_INSTANCE` 连接本窗口。工作区受信任且打开了文件夹时，可用性取决于工作区 Agent 访问是否显式停用。

EmberProbe 在 Cursor 本地工作区启用 Agent 访问后，通过 `vscode.cursor.mcp.registerServer` 自动注册 `emberprobe` 服务器并优先使用该入口。停用访问后注销。注册是 Cursor 全局的，服务器按 MCP roots 或工作目录定位 Bridge。

## 外部客户端配置写入

默认自动合并原生配置，不要求客户端 CLI 存在。侧边栏总是合并文件；Claude/Codex/Gemini 检测到 CLI 时，命令的对话框可选
“使用客户端 CLI”，任何客户端也可在对话框中选择“复制配置”。配置写入不在扩展激活时执行，也不会自动启用 Agent 访问。
“移除”先显示目标文件，确认后只删除 `emberprobe` 条目，保留其他服务器、设置和注释；不存在的文件不会被创建，已被改动的文件会拒绝写入。

扩展只写用户级配置，不写任何项目级配置文件，也不写入 `EMBERPROBE_WORKSPACE`。用户级条目由所有工程共用，工程由 Agent 自身的
MCP roots 或工作目录决定，所以多个工作区可以同时使用 Agent，互不干扰，切换工程也不需要重新安装。旧版写入的绑定在升级时移除。

OpenCode 优先使用 `OPENCODE_CONFIG` 指定的绝对路径；未指定时查找
`$XDG_CONFIG_HOME/opencode`（默认 `~/.config/opencode`），同目录优先 `opencode.jsonc`，没有文件时创建用户配置
`opencode.json`。工程内的 `opencode.json` 由用户自行维护，其中的同名服务器可能覆盖用户配置。环境变量路径覆盖必须为绝对路径。未被当前 VS Code 进程继承的环境设置不会被探测到，请核对安装对话框中的目标路径。

WorkBuddy 使用 `$WORKBUDDY_CONFIG_DIR`（默认 `~/.workbuddy`）与国际版 `$WORKBUDDY_AI_CONFIG_DIR`（默认 `~/.workbuddy-ai`）的用户级 JSONC；未指定环境变量时按已存在的目录自动识别（均不存在时默认 `~/.workbuddy`）。同目录已有 `.mcp.json` 时优先合并，否则使用 `mcp.json`，预览和提交之间出现优先级更高的文件会中止写入。配置位于 `mcpServers.emberprobe`，拒绝覆盖或删除 `managedBy: "connector"` 的连接器托管条目，启用时清除 `disabled`。

其余与 [cc-switch](https://github.com/farion1231/cc-switch/tree/main/src-tauri/src/mcp) 同步的客户端：

- **Grok Build**：`~/.grok/config.toml`，复用 Codex 的 `[mcp_servers.emberprobe]` TOML 语法树编辑（不写 `type` 和 Codex 专用的 `tool_timeout_sec`），切换为 stdio 时清理 `url`/`headers`/`http_headers`。
- **GitHub Copilot CLI**：`$COPILOT_HOME/mcp-config.json`（默认 `~/.copilot/mcp-config.json`），JSONC `mcpServers.emberprobe` 写入 `type: "local"`，新建条目默认 `tools: ["*"]` 并在升级时保留用户自定义的 `tools`。
- **Kimi Code**：`$KIMI_CODE_HOME/mcp.json`（默认 `~/.kimi-code/mcp.json`），严格 JSON `mcpServers.emberprobe` 写入 `enabled: true`，stdio 不写 `type`/`transport` 并在切换时清理它们。
- **MiniMax Code**：`$MINIMAX_DATA_DIR/mcp.json`（回退 `MAVIS_DATA_DIR`，默认 `~/.minimax/mcp.json`），严格 JSON `mcpServers.emberprobe` 写入 `type: "stdio"` 和 `enabled: true`。
- **CodeBuddy CLI**：按 `$CODEBUDDY_CONFIG_DIR/.mcp.json`（默认 `~/.codebuddy/.mcp.json`）、`mcp.json`、`~/.codebuddy.json` 顺序沿用首个已存在文件，均不存在时创建 `.mcp.json`，并用 `absent` 守卫防止提交前出现更高优先级文件；JSONC `mcpServers.emberprobe` 写入 `type: "stdio"`，启用时从顶层 `disabledMcpServers` 中移除 `emberprobe`。
- **Hermes Agent**：`$HERMES_HOME/config.yaml`（默认 POSIX `~/.hermes/config.yaml`、Windows `%LOCALAPPDATA%\hermes\config.yaml`），YAML `mcp_servers.emberprobe` 不写 `type`，省略空 `args`/`env` 并写入 `enabled: true`，原位更新 AST 以保留注释和 `timeout`/`connect_timeout`/`tools`/`sampling`/`roots`/`auth` 等字段，拒绝别名、标签、锚点和原型键。
- **Pi**：`$PI_CODING_AGENT_DIR/mcp.json`（默认 `~/.pi/agent/mcp.json`），严格 JSON `mcpServers.emberprobe` 写入 `type: "stdio"` 和 `enabled: true`。
- **Oh My Pi**：按 `OMP_PROFILE`/`PI_PROFILE`、`PI_CONFIG_DIR`（限制在家目录内）和 `PI_CODING_AGENT_DIR` 解析 `mcp.json`（默认 `~/.omp/agent/mcp.json`），严格 JSON `mcpServers.emberprobe` 写入 `type: "stdio"` 和 `enabled: true`，并在启用和移除时清理顶层 `disabledServers`/`enabledServers`。
- **ZCode**：`~/.zcode/cli/config.json`，严格 JSON 嵌套路径 `mcp.servers.emberprobe` 写入 `type: "stdio"` 和 `enabled: true`。
- **Qoder CLI**：按 `$QODER_CONFIG_DIR/settings.json`（默认 `~/.qoder/settings.json`）与国内版 `$QODERCN_CONFIG_DIR/settings.json`（默认 `~/.qoder-cn/settings.json`）解析，未设环境变量时自动识别已存在目录；JSONC `mcpServers.emberprobe` 写入 `type: "stdio"` 并清理旧 `transport` 字段，保留 `cwd`、`timeout`、`disabled` 等原生字段。

自动合并保留其他服务器、设置、注释以及 EmberProbe 条目中的自定义选项和额外环境变量；更新启动命令、参数、
支持的超时字段。JSONC 和 TOML 使用语法树定位编辑，Hermes 通过 YAML AST 原位更新并保留注释，DSH 只替换匹配的 MCP 条目，不重新序列化
其他 YAML 插件或执行 `!!js`。损坏/歧义配置、管理条目使用 YAML 标签/锚点、非 UTF-8 或超过 2 MiB 的文件会拒绝写入，
改为复制配置并说明失败原因。不会删除同名服务器再重试。

写入前复核预览时的原文件，使用锁和同目录临时文件原子替换，保留已有文件权限，新建文件使用 `0o600`。
DSH 多 profile 先全部校验再写入，中途失败回滚已写文件；若回滚时文件已被其他程序再次修改，会保留较新的内容并报告未完全回滚。
符号链接/Windows junction 指向同一文件时只写一次，预览后被改指向的路径会拒绝写入。已有 DSH 原生 `.lock` 不会被强制删除。

实现参考 [cc-switch 的 MCP 模块](https://github.com/farion1231/cc-switch/tree/main/src-tauri/src/mcp)：
`mcpClientConfig.js` 生成各 harness 的原生格式，`mcpConfigEdits.js` 合并配置，`mcpConfigFiles.js` 负责路径、预览与文件事务；
注册和安装 UI 留在 `mcpRegistration.js`。

### 启动命令

启动命令全部是绝对路径：

- Windows：默认使用编辑器自带的 Electron（安装根目录的 `Code.exe` / `Cursor.exe`，升级后路径不变），`env` 带 `ELECTRON_RUN_AS_NODE=1`，`args` 为稳定路径的启动器 `<globalStorage>/mcp/emberprobe-mcp.js`。对于会剥离 `ELECTRON_RUN_AS_NODE` 等环境变量的 Codex，扩展异步遍历 `PATH` 中的绝对路径目录查找原生 `node.exe`（忽略 `.cmd`/`.bat` 与未解析的 `fnm_multishells` 瞬态目录，清理 `ELECTRON_*`/`NODE_OPTIONS` 后验证版本 ≥ Node 18，按路径和文件指纹缓存非瞬态结果且不缓存超时），可用时直接以 `{ command: nodePath, args: [launcher], env: {} }` 启动并在升级配置时清理残留的 `ELECTRON_RUN_AS_NODE` 与空 `env` 表；未检测到合规 `node.exe` 时回退到编辑器 Electron；
- macOS / Linux / 远程：`command` 为包装脚本 `<globalStorage>/mcp/emberprobe-mcp`，它以 `ELECTRON_RUN_AS_NODE=1` 用编辑器运行时执行启动器；运行时已不存在时（例如远程服务端升级后尚未重新打开窗口）才回退到 PATH 中的 `node`。

启动器和包装脚本在每次激活时重写为当前安装的扩展与运行时路径，因此扩展或编辑器升级后无需修改客户端配置。远程窗口（Remote-SSH、WSL）中路径属于远端，只适用于同样运行在远端的客户端。

Bridge 的端口和 token 每次启动都会变化，并且只保存在 globalStorage 中，所以只提供 stdio，不提供 HTTP 传输：stdio 服务器在每次调用时重新定位当前的 Bridge，客户端配置中没有 token。

### 连通性检测

侧栏按需用外部客户端共用的启动命令启动一次 stdio 服务器，执行 MCP 初始化与 `tools/list`，并校验服务器名称。两步共用 10 秒期限，完成后关闭子进程。同一窗口的并发检测复用一次启动。

检测的输入来自扩展生成的启动命令。第三方配置文件中的命令、参数与环境变量不参与执行。检测只覆盖启动器和 MCP 协议，无需调用 Agent Bridge 或操作硬件。实现参考 [CC Switch 的 MCP 连通性检测入口](https://github.com/farion1231/cc-switch/blob/main/src-tauri/src/commands/mcp.rs)。

### 客户端超时

Codex 的原生配置包含 `tool_timeout_sec = 1800`，目标文件为 `$CODEX_HOME/config.toml`，未设置
`CODEX_HOME` 时为 `~/.codex/config.toml`。Gemini 的 JSON 和 CLI 包含 1800000 毫秒超时，OpenCode
的本地配置包含 `timeout: 1800000`。Claude/Codex 的 CLI 添加保持客户端默认超时；较长的人工确认或
CubeMX 调用应检查客户端超时，Codex 可选原生导出。自动配置不设置 Gemini 的 `trust: true` 或绕过任何硬件确认。

### DeepSeek Harness

SDK 和自定义 profile 保持原状。条目使用 `@deepseek-ai/dsh-mcp-client`、`serverName: emberprobe`、
`transport: stdio`、稳定绝对启动路径和 `toolCallTimeoutMs: 1800000`。按服务器名称查找并更新已有条目，
保留原插件 ID、自定义配置和其他插件；没有条目时添加 `mcp-emberprobe`。已有同名但冲突的插件不覆盖。

`$DSH_HOME/cordis.patch.yml` 若覆盖 EmberProbe，会拒绝 profile 自动写入，避免显示成功但被全局覆盖；请先处理该覆盖项。

## 工作区定位

每个 EmberProbe 窗口在 `<globalStorage>/agent-bridges/<instanceId>.json` 登记一条记录，权限为 `0o600`。Bridge 运行时记录含端口和 token，未运行时只保留未启用标记。MCP 通过 `src/agent/bridgeLocator.js` 定位。

1. 设置了 `EMBERPROBE_BRIDGE_INSTANCE` 时只使用该实例。同时指定 `EMBERPROBE_WORKSPACE` 时，规范化路径必须与该实例的主根相同，嵌套工作区和次根都不能借父窗口执行。
2. 其余请求按显式工作区、全部客户端 `file:` roots、当前目录的顺序解析。一次读取注册表，对每个根取最长匹配，跨窗口冲突或匹配次根时要求重新选择，禁用的子工程不会落到父工程。收到 `roots/list_changed` 后刷新。
3. `workspace_list` 列出可用且兼容的窗口，最多 64 个，隐藏路径和凭据。用 `context_get(workspaceId)` 合并配置、能力、后端健康以及调试、采样、RTT、RTOS 状态。后续传 `contextId` 时只重读已绑定的登记文件并核验窗口、端口、PID、主根及凭据。`backend` 表示实际运行的后端，`requestedBackend` 表示设置中的后端。probe-rs 的目标身份包括芯片名与目标描述文件路径。服务端每次调用复核目标、探针、ELF 和调试代次，变化时报 `CONTEXT_STALE`。这些标识限本 stdio 实例，最多保留 256 个绑定。无标识的旧调用仍可使用单工程自动定位。
4. 同一次工具调用的预检、授权和执行复用同一窗口。绑定本身不授予操作权限。硬件服务保留启动前的目标、文件和租约复核。

两个窗口（例如 VS Code 与 Cursor）打开同一文件夹时返回 `BRIDGE_AMBIGUOUS`，`details.instances` 列出 `hostApp`、`pid`、`startedAt`；用 `EMBERPROBE_BRIDGE_INSTANCE=<instanceId>` 指定实例，EmberProbe 不会自动挑选。找不到时返回 `BRIDGE_UNAVAILABLE`，`details` 中包含 `searchedFrom`、注册表条目数，以及命中了但未启用 Agent 访问的工作区 `bridgeDisabledFor`。协议范围（`protocol` / `minClientProtocol`）与端口、token 同源写入登记，不兼容时返回 `BRIDGE_PROTOCOL_MISMATCH`。

`EMBERPROBE_BRIDGE_REGISTRY`（`path.delimiter` 分隔）设置后只搜索这些目录，测试与受控环境用它隔离。

## 工具

MCP 固定暴露 `core`、`debug` 和 `cubemx` 的全部工具和工作流提示。旧设置 `emberprobe.mcp.toolsets` 和环境变量 `EMBERPROBE_MCP_TOOLSETS` 已失效。完整清单以[工具定义](../../src/mcp/tools.js)和运行时的 `tools/list` 为准。

| 工具集 | 职责 |
| --- | --- |
| `core` | 工作区配置、探针与芯片、烧录、权限、变量与采样、RTT、外设 |
| `debug` | 调试会话与执行控制、栈和变量检查、内存读取、断点、RTOS |
| `cubemx` | 工具和工程检测、只读查询、候选计划、生成与一致性检查 |

- `readOnlyHint` 由 `agent-client.js` 的 `READ_ONLY_METHODS`（可重试的只读方法）与 `OBSERVATION_METHODS`（不改变状态但可能访问硬件的方法）派生。`flash_program`、写入、CubeMX 生成与 `debug_control` 标记为 `destructiveHint`。`svd_download` 会下载官方 CMSIS-Pack，因此其 `openWorldHint` 为 `true`，其余工具为 `false`。
- schema 手写在 `src/mcp/tools.js`，全部 `additionalProperties: false`；`probeSerial` 保持字符串原样传递。最终校验仍由 Bridge 完成。
- 漂移测试（`test/mcp-tools.test.js`）要求每个工具对应现有的 Bridge 路由，每个路由要么被映射，要么列入显式排除清单。
- `config_get` 返回贡献清单中的全部设置和既有工作区选择。`config_set.values` 从同一清单生成字段，使用省略 `emberprobe.` 的平铺键。Bridge 复验类型、取值及 RTT 搜索范围等运行时约束。绑定上下文的更新在出队时和用户确认后、首次写入前复核选择。值未变的工作区状态跳过写入。机器级工具路径写入用户设置，资源级外部 GDB 设置在多根工作区按 Bridge 主文件夹保存，其余设置写入工作区。修改工具路径、脚本、外部 GDB、RTT 日志文件设置，或保存含 `mode` 的 `rtt.channels` 时，VS Code 会显示具体变更并请求确认。
- `flash_program` / `flash_verify` 先在服务器进程内运行与 skill 相同的预检（`flash-common.preflight`）；`ready === false` 时直接返回 `diagnostics` 与 `notes`，不进入确认。已有 24 小时工作区授权时直接执行，并在结果的 `authorization.trustedExpiresAt` 中报告到期时间。
- `debug_inspect` 的 `frame` 与 `reference` 是 Bridge 在上一次列表中返回的字符串句柄（`stackFrames[].frame`、`scopes[].reference`、`variables[].reference`），不是 DAP 整数；整数在 schema 校验时即被拒绝。句柄在恢复运行、写入、控制台命令或切换会话后失效，需要重新列出。
- `debug_evaluate` 在已暂停的原生会话中以 DAP `hover` 上下文求值，只接受无副作用的变量路径（全局/局部变量、成员、下标、`*ptr`）；含赋值、`++`/`--` 或函数调用的表达式在到达调试器前以 `DEBUG_EXPRESSION_REJECTED` 拒绝。读取方式与 Variables 视图相同：经指针访问外设地址时同样会读取该地址。返回的 `reference` 是与 `debug_inspect` 共用的句柄。
- `memory_read` 在已暂停的原生会话中读取最多 4096 字节，只允许 Cortex-M 的 Code 与 SRAM 区（`0x00000000`–`0x3FFFFFFF`），其他地址返回 `MEMORY_REGION_NOT_ALLOWED`：外设、外部设备与系统区的读取可能清除状态位或弹出 FIFO，外设寄存器改用按 SVD 检查读副作用的 `peripherals_read`。
- `target_control` 不需要调试会话即可暂停、继续或复位目标，对应侧栏芯片卡片的按钮；需要先用 `chip_read` 在相同探针与目标上读取一次（否则 `CHIP_NOT_READ` / `CHIP_INFO_STALE`），调试、采样或烧录期间返回 `PROBE_BUSY`。动作已生效但随后的芯片信息刷新失败时，结果仍返回新的 `targetState` 并附 `refreshError`，不按失败处理。
- `variables_list` 在扩展已加载的 ELF 符号表（`variables_read` 解析名称所用的同一份）中按名称、显示名或源文件做不区分大小写的子串搜索，分页返回地址、大小、DWARF 标量类型与 `composite` 标记；`nextStart` 存在时还有下一页。它对应 skill 的 `read.js --list`，但后者在本地解析工作区中最新的 ELF。
- `chart_panels_list` 返回活动面板 ID、可见性、就绪状态和最近聚焦的面板。`watch_list`、`watch_add`、`watch_remove` 接受可选 `panelId`。显式 ID 只接受已就绪面板，省略时沿用聚焦面板和默认列表回退行为。`watch_remove` 识别原始名称、显示名和复合变量路径，已记录的历史保留。
- `chart_history_status` 读取该面板在当前会话的归档摘要。`chart_history_clear` 需要显式 `panelId`，与波形页面共用 `ChartHistoryFeed.clear`。宿主递增历史版本并通知页面，使晚到的视口和导出结果失效。归档按会话和面板的存储键隔离。
- `sampling_configure` 调用 `LiveWatchController` 的频率、不限速、指针采样和 SWD 时钟设置。时钟沿用采样占用检查，`sampling_status.settings` 同时暴露配置值与有效时钟。
- `rtt_configure` 与 RTT 终端共用设置和通道重启流程。重启继续使用 Agent 启动来源。`rtt_record` 在 Bridge 所属工作区中新建录制目录，复用终端的逐通道写入、格式化和轮转。写入和轮转校验目录身份与文件类型。停止操作仅结束 Agent 录制，持久日志设置通过 `config_set` 修改时需要 VS Code 确认。`rtt_status` 返回固件报告的通道、当前配置和录制状态。
- `probe_select` 接收用户指定的、由 `probe_list` 返回的准确设备 ID。Bridge 复用侧栏选择服务校验设备和占用状态，然后更新工作区探针记录。详见[探针选择设计](probe-selection.md#agent-与命令行)。
- `project_discover` 复用侧栏工程发现和 CubeMX 工程扫描，返回推荐值、候选和排除原因。需要采用推荐值时调用 `config_set`。`openocd_check` 复用侧栏状态服务检查当前配置的可执行文件。
- `probe_scan_targets` 复用连接探针卡片的芯片身份读取。它校验目标配置变化和探针占用，取得 `targetScan` 租约后执行短连接。结果按设备给出身份或失败原因，且仅更新连接探针读数缓存。
- `svd_list` 和 `svd_bind` 使用 SVD 库的 SHA-256 条目 ID。`svd_download` 复用官方 CMSIS-Pack 来源、候选选择、许可证确认和验证流程。下载结果会重新核对目标身份和绑定版本，再写入当前工作区绑定。
- `memory_source_get` 和 `memory_source_set` 与侧栏共用按 ELF 路径保存的内存分析来源。路径由分析服务校验，保存后重新分析并更新文件监听。单次 `elf_analyze` 的布局参数优先于保存的选择。

## 确认

敏感工具（`flash_program`、`flash_verify`、`variables_write`、`peripherals_write`、`rtt_write`、`cubemx_start`、`cubemx_execute`）收到 Bridge 的确认响应后：

- 侧栏“Agent 配置”中开启“完全允许 Agent 操作”后，Bridge 对适用操作返回 `mode: "full"`，MCP 直接执行烧录、Flash 校验、写入和 CubeMX 生成，不再发起操作确认。关闭后恢复原有授权流程；探针、目标、数据与工作区校验仍保留，匿名探针和 ELF 不匹配等限制仍生效。见 [Agent 权限](../guide/agent.md#agent-权限)。
- 客户端声明了 elicitation 能力时，服务器发起 `elicitation/create`：消息包含问题与按 Bridge 实际响应渲染的计划摘要——烧录的 ELF 路径与 SHA-256、target、probe 与 serial、transport、速度；变量写入的 ELF 路径与 SHA-256、连接（target、probe、serial 或调试会话）及每个写入项的名称、地址、类型与新值；外设写入的 SVD 路径与 SHA-256、寄存器地址、新旧寄存器值与所请求的全部字段；CubeMX 的 `.ioc`、候选文件、CubeMX 版本与配置变更（最多 16 项，其余给出数量与完整 diff 路径）。变量与外设写入逐项列出全部写入（schema 限制为最多 64 项），用户批准的每一项都在消息中可见；单个值超过 200 个字符时只截断该值本身。表单只提供 Bridge 给出的 `choices` 加 `deny`，默认值为 `deny`。`once` 以确认 ID 重调；`workspace` 同时带 `remember: true`；拒绝、关闭、取消或弹窗失败都返回 `CONFIRMATION_DENIED`，操作结束。确认 ID 只在服务器内部使用，不出现在返回给 agent 的内容中。
- 客户端不支持 elicitation 时，返回计划、确认 ID 与 `nextStep` 说明：agent 必须把计划展示给用户、等待明确回答，再带 `confirmationId`（以及用户明确选择的 `remember`）重调，与 skill 流程一致。
- 确认 ID 过期或已使用时透传 `*_CONFIRMATION_INVALID`，服务器不会自动重新申请。
- CubeMX 生成方法 `cubemx.start` / `cubemx.execute` 只消费确认，计划由 `cubemx.prepare` 签发。因此 `cubemx_start` / `cubemx_execute` 未带确认 ID 时，服务器先以相同候选文件及其内容哈希调用 `cubemx.prepare`，再按上述方式确认；已有 24 小时项目授权时直接执行。`cubemx_prepare` 只返回计划与 `nextStep`，不返回确认 ID，agent 无法用它绕过 `cubemx_execute` / `cubemx_start` 的确认。

在同一显式上下文内，聊天确认返回同一个确认 ID 时，服务器可复用至多 5 分钟的一次性 Flash 预检结果。参数或操作变化直接拒绝。执行仍由宿主检查 ELF 摘要、设备身份、授权和租约。`flash_plan` 预览不签发授权，也不会触发烧录。

MCP 服务器不会因为用户的初始请求就选择 `remember`，也不会自动接受确认。elicitation 由客户端渲染，比聊天文本更接近人的操作证据，但 Bridge 仍不对此做认证（客户端可以被配置为自动应答），确认 ID 的计划绑定与一次性校验保持不变，见 [Agent 信任边界](agent-trust-boundaries.md)。

## 长任务、超时与取消

- Bridge 是请求/响应模式。请求带 `progressToken` 时，服务器在等待期间每 5 秒发送一次只含已耗时的 `notifications/progress`，避免客户端判定无响应；阶段性进度要等 Bridge 支持流式输出。
- 超时预算复用 `agent-client.js` 的方法表。状态变更类调用超时后结果未知（`details.resultUnknown: true`），按诊断建议先查询状态，不自动重发。
- 收到 `notifications/cancelled` 后关闭该请求，`cubemx_execute` 和 `variables_sample` 只取消本次任务。显式 `cubemx_cancel` 必须提供 `operationId`。取消借用的短采样不会停止用户常驻会话。短采样上限仍为 25 分钟，烧录和写入结果未知时禁止自动重放。

## 归档和批量读取

`chart_history_query` 在历史 Worker 中按归档块的时间索引定位，跳过未选列。首次读取在等待写入前固定已写入和已排队数据的字节上限，等索引覆盖该上限后按上限裁剪末块。后续请求携带 `cursor`，多面板时继续指定相同的 `panelId`。游标绑定归档文件、scope 和清空代次，有效期 5 分钟，每个归档最多保留 64 个。新追加的同时间戳数据不会混入已有分页。归档已满或出错时检查 `historyTruncated`。

原始点每页默认 200 行，最多 1000 行或约 32000 个 JSON 字符。每页扫描最多约 16 MiB，按块检查。统计仅覆盖当前页，摘要模式跳过行数限制和原始点回传，仍需检查 `nextCursor`。跨页均值用各页 `count` 加权。数字字符串按原值保留，不参与浮点统计。查询不会触发采样启动、重配置、目标读取或用户面板操作。

`debug_snapshot` 复用线程清单，读取栈、作用域和局部变量。多个线程时先指定 `threadId`。`memory_read.ranges` 在 4096 字节总预算内合并相邻或重叠的 Code/SRAM 区间，按原序返回。`debug_evaluate.expressions` 只允许无副作用路径。两者上限均为 16 项。用 `peripherals_list` 的 `start/count` 按寄存器分页，`includeFields: false` 跳过字段和枚举展开。`rtos_snapshot.task` 在宿主按名称筛选任务，`includeStackUsage: false` 可省去栈余量读取。`cubemx_status.summary` 仅传状态和简短诊断。`peripherals_read.partial` 复用界面批读和逐项错误，继续禁止读清零寄存器。`rtt_read.channels` 支持最多 8 个独立游标。

用 `node test/perf/mcp-bench.js` 复测。设置 `EMBER_BENCH_ROOT` 指向装好依赖的基线目录，使用相同脚本和数据比较。定位及本地 HTTP 各预热 20 次、测量 200 次。归档比较在 3 万行、4 列中选同一列和同一 2 秒，预热 5 次、测量 50 次。输出包含 HTTP 调用数、结果 JSON 字节数、p50/p95 毫秒，断言 CSV、两页原始点及摘要一致。测试不衡量实板或模型耗时。

## 结果与诊断

成功时 `structuredContent` 是 Bridge 的原始结果（数组或标量包在 `result` 中），`content` 是紧凑的 JSON 文本。多数客户端只把 `content` 交给模型，因此文本超过 60000 字符时逐步缩短数组（保留开头若干项）与长字符串，在省略处标注 `… N more items` / `more characters`，并在顶层加 `textTruncated` 说明；文本始终是合法 JSON，`structuredContent` 仍是完整结果。

`variables_export_csv` 带 `outputPath` 时由宿主直接写入工作区内的相对 .csv 文件，临时文件完成后复核目标选择和图表版本，再原子改名，Bridge 只返回元数据。旧宿主兼容路径仍可能传输正文，客户端同样检查 `.csv` 扩展名及解析链接后的工作区边界。结果包含元数据、`output` 绝对路径与 `bytes`。省略 `outputPath` 时，32 KiB 以内的 CSV 内联在 `csv` 中。更大的导出返回 `csvOmitted: true`、`bytes` 与 `nextStep`。

失败时 `isError: true`。`diagnosticForError` 生成 `structuredContent`，其中含错误码、分类、阶段、原因、重试建议和详情。建议使用 MCP 工具名，例如 `debug_start`。`actions: [{ method: "debug.start" }]` 提供对应的机器可读 Bridge 方法。

## 工作流提示

服务器提供 `flash`、`fault_triage`、`variable_debug`、`rtos_inspect`、`rtt_logging` 与 `cubemx_generate` 六个 prompt，接受可选的 `goal`。`src/mcp/prompts.js` 定义每个工作流的 MCP 工具顺序及通用确认和失败处理规则。构建将提示词直接打包到服务器中，测试校验提示词引用的工具。

每次 Bridge 调用都会在「EmberProbe Agent Bridge」输出面板记录通道、客户端、方法与结果码。

## 验收边界

自动测试验证配置更新、文件事务和 stdio 协议。客户端是否将工具注解和工作流提示交给模型、是否提供 elicitation、如何报告 roots，均需按实际客户端和版本分别验证。只读测试通过仅覆盖记录中的客户端、工作区与目标组合，写入及确认路径须单独验收。见 [MCP 客户端验收流程](../development/mcp-harness-acceptance.md)。
