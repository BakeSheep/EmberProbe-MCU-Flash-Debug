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
的本地配置包含 `timeout: 1800000`，Antigravity 的配置包含 `timeoutSeconds: 1800`。Claude/Codex 的 CLI 添加保持客户端默认超时；较长的人工确认或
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
3. `workspace_list` 列出可用且兼容的窗口，最多 64 个，隐藏路径和凭据，并返回稳定的 `workspaceId`（限本 stdio 实例，最多保留 256 个绑定）。`workspaceId` 仅绑定目标窗口本身（实例 ID 与规范化主根），配置、构建、探针、ELF 或调试代次变化不会使其失效；后续调用只重读已绑定的登记文件并核验窗口、端口、PID、主根及凭据。无标识的调用仍可使用单工程自动定位。
4. `workspace_status` 默认只返回紧凑的 `overview`（< 1 KB，不触发磁盘发现或外部工具探测）与 `stateVersion`（`{ configRev, elfSha256, backendGeneration, debugStopEpoch }`）。需要详细信息时按 `sections` 按需并发读取 `config`、`capabilities`、`permissions`、`sampling`、`rtt`、`debug`、`charts`、`watch`，以及显式探测段 `discover`、`backend`、`cubemx`；多段查询中单段失败会返回 `status: "partial"`、`succeeded`、`failed`、`failedIndices` 与 `errors`，不影响其他段返回。`backend` 表示实际运行的后端，`requestedBackend` 表示设置中的后端。probe-rs 的目标身份包括芯片名与目标描述文件路径。
5. 同一次工具调用的预检、授权和执行复用同一窗口。绑定本身不授予操作权限。读操作按各自对象代次校验（RTT `generation`、图表 `historyRevision`、调试句柄 `stopEpoch`），写操作在宿主提交前由各领域服务独立复核工作区信任、文件边界、物理连接/目标身份、ELF 摘要与探针租约。

两个窗口（例如 VS Code 与 Cursor）打开同一文件夹时返回 `BRIDGE_AMBIGUOUS`，`details.instances` 列出 `hostApp`、`pid`、`startedAt`；用 `EMBERPROBE_BRIDGE_INSTANCE=<instanceId>` 指定实例，EmberProbe 不会自动挑选。找不到时返回 `BRIDGE_UNAVAILABLE`，`details` 中包含 `searchedFrom`、注册表条目数，以及命中了但未启用 Agent 访问的工作区 `bridgeDisabledFor`。本次路由变更将 Bridge 和客户端协议及双方最低兼容版本统一提升到 3。协议范围（`protocol` / `minClientProtocol`）与端口、token 同源写入登记，不兼容时返回 `BRIDGE_PROTOCOL_MISMATCH`。

`EMBERPROBE_BRIDGE_REGISTRY`（`path.delimiter` 分隔）设置后只搜索这些目录，测试与受控环境用它隔离。

## 工具

MCP 共定义 **40 个工具**与 6 个工作流提示，按领域拆分为 `src/mcp/tools/` 下的 8 个模块（`workspace`、`probe`、`flash`、`variables`、`rtt`、`peripherals`、`debug`、`cubemx`），由[工具入口](../../src/mcp/tools/index.js)统一汇总。

工具集按需暴露：
- 默认启用 `core` + `debug`（**35 个工具**、`tools/list` JSON ≤ 24 KiB）。
- `cubemx` 工具集（**5 个工具**、全量 40 个工具 `tools/list` JSON ≤ 28 KiB，单工具 schema ≤ 2.5 KiB）仅在检测到当前工作区包含 `.ioc`/`.ioc2` 文件或 Bridge 注册项声明 `hasCubeMx: true` 时自动激活；也可通过环境变量 `EMBERPROBE_MCP_TOOLSETS` 显式覆盖（`all`、`core,debug,cubemx` 或增量 `+cubemx` / `-debug`）。
- 首次列出工具时读取窗口登记，根目录和一层子目录的探测结果按工作区缓存。更改 `.ioc` 绑定会刷新窗口登记和缓存。单独读取概览不会扫描目录。
- 收到 `roots/list_changed` 或定位到带/不带 CubeMX 的工作区导致工具集变化时，服务器向客户端发送 `notifications/tools/list_changed` 与 `notifications/prompts/list_changed`；调用未启用工具集的工具返回 `TOOLSET_DISABLED`。

| 工具集 | 职责 |
| --- | --- |
| `core` | 工作区状态/配置/同步、探针与芯片、烧录、变量与采样/历史/CSV、RTT、SVD 与外设 |
| `debug` | 调试启停与执行控制、现场检查与断点列表、求值、内存读取、断点更新、RTOS |
| `cubemx` | STM32CubeMX 工程/命令/状态检查、CubeMX2 只读查询、候选准备、代码生成、深度校验与取消（按需激活） |

- `readOnlyHint` 由 `src/agent/methods.js` 的 `READ_ONLY_METHODS`（可重试的只读方法）与 `OBSERVATION_METHODS`（不改变状态但可能访问硬件的方法）派生。`flash_program`、变量/外设/RTT 写入、CubeMX 生成、`debug_control`、`target_control`、`chart_history_clear` 标记为 `destructiveHint`。仅 `svd_download` 的 `openWorldHint` 为 `true`，其余工具为 `false`。
- schema 手写在 `src/mcp/tools/*.js`，全部 `additionalProperties: false`；`probeSerial` 保持字符串原样传递。每个工具必须声明 `resolveMethod(args)`，用于失败和诊断中的精确动作归因。最终校验仍由 Bridge 完成。
- 漂移测试（`test/mcp-tools.test.js`）要求每个工具对应现有的 Bridge 路由，每个路由要么被映射，要么列入显式排除清单（目前仅保留供内部续页停点校验使用的 `debug.status`），并守卫默认（≤ 24 KiB）与全量（≤ 28 KiB）`tools/list` 总字节数、单工具 schema（≤ 2.5 KiB，其中 `workspace_config` < 1.5 KiB）与 `INSTRUCTIONS`（≤ 1.5 KiB）上限。
- `workspace_config` 统一修改高频绑定（`elf`、`mcu`、`debugger`、`svd`、`iocPath`、`adapterSpeedKhz`、`transport`）、`svdHash`、`memorySource`、`probeSerial`、`debugSession`、`resetPermissions` 以及其他 `settings` 扩展键，并返回最新 `stateVersion`。修改非 `elf` 项时容忍旧 `elf` 文件已删除或移动。机器级工具路径写入用户设置，资源级外部 GDB 设置在多根工作区按 Bridge 主文件夹保存，其余设置写入工作区。`HOST_CONFIRMATION_KEYS`（工具路径、GDB 脚本、外部 GDB、`xrdap.spec`、RTT 日志文件设置或含 `mode` 的 `rtt.channels`）默认由宿主弹窗确认，开启完全访问后免弹窗；`AGENT_FORBIDDEN_KEYS`（`backend`、`samplingBackend`、`probeRsChip`、`probeRsNativePath`、`probeRsTargetDescription`、`trustedExternalFlash`、`flash.buildBeforeFlash`、`flash.make`）始终禁止 Agent 修改，即使开启完全访问亦然。
- `workspace_sync` 暴露与构建系统无关的宿主专属同步能力：按需保存当前受信任工作区内已修改的 IDE 编辑器缓冲区（`saveDocuments`，跳过未命名缓冲），并在 Agent 用自身终端完成编译后强制重新解析已绑定的 ELF 符号索引（`refreshElf`），返回最新 `stateVersion`、ELF 元数据与警告。编译本身交由 Agent 使用其原生终端执行，支持 CMake、Make、Meson、Cargo、Zephyr west 等任意工具链。
- `flash_plan` 合并只读烧录预检与离线部署预览（传 `profile`/`scope` 时路由到 `deployment.plan`；省略时同时调用 `deployment.list` 附加可用 `deploymentProfiles`）。`flash_program` / `flash_verify` 先运行预检（`flashCommon.preflight`，在线优先经只读 Bridge 路由 `flash.plan` → `BackendRouter` → `facets.flash.planAgentFlash()` 完成，仅在不支持 `supportsFlashPlan` 的旧宿主回退 `config.get`）；`ready === false` 时直接返回诊断。烧录成功响应剥离内部 OpenOCD Tcl `commands`/`lines` 与冗余 `preflight`，保持紧凑结果。
- `probe_list` 支持 `scanTargets: true` 读取已连接芯片身份。`probe_select` 支持 `deviceId` 与 `rebindTarget: true`（用于在确认板卡恢复后重新核验并解除 `PROBE_TARGET_MISMATCH`；若观测读数为全 0 则拒绝重绑）。
- `debug_control` 合并 `start`、`attach`、`pause`、`continue`、`stepOver`、`stepIn`、`stepOut`、`restart`、`stop`。采样持有探针时，Agent 启动或附加调试返回 `PROBE_BUSY`，不代停采样。`stop` 只确认会话结束，返回 `targetState: "unknown"`。需要确认目标是否运行时，可用 `chip_read` 读取 `runtime`。`debug_inspect` 合并 `snapshot`、`threads`、`stack`、`scopes`、`variables`、`breakpoints`；`frame` 与 `reference` 是 Bridge 返回的字符串句柄，非 DAP 整数。`threadId` 取自本次 `threads` 返回的 `id`，FreeRTOS 快照的 `taskKey` 是 TCB 地址。`debug_breakpoints` 负责增删启停源码、函数与硬件数据断点。
- `debug_evaluate` 在已暂停的原生会话中以 DAP `hover` 上下文求值，只接受无副作用的变量路径。GDB 无法直接读取下标时，内置 STL 解析器可按已验证的 `vector`、`array` 布局逐层检查常量下标，最多 8 层，不调用目标程序。`memory_read` 读取最多 4096 字节的 Code/SRAM 区（`0x00000000`–`0x3FFFFFFF`）。
- `target_control` 在非调试状态下暂停、继续或复位目标（需先 `chip_read`）。`fault_read` 读取 ARM Cortex-M SCB 故障寄存器并检查目标架构（非 ARM/Cortex-M 返回 `FAULT_READ_UNSUPPORTED`）。
- `variables_list` 按 `query`/`userOnly` 分页搜索 ELF 符号，传入 `symbol` 时分页展开该变量的 DWARF 成员。`variables_read` 默认单次读取，传 `count >= 2` 时执行有界短采样（≤ 25 分钟）。指针解引用被拒时，`address` 保留变量地址，越界或未对齐的目标地址见 `diagnostic.targetAddress`。`variables_write` 的 `verified` 只表示本次写后读回是否匹配，运行中的固件仍可改写该值。`watch_update` 统一增删观测变量，`sampling_control` 统一 `start`、`stop`、`configure`。
- `chart_history_query` 统一 `mode: "raw" | "summary" | "fft"`，读取历史归档而无需接触硬件。查询后台归档时省略 `panelId`，未就绪的窗口不会自动绑定到该归档。`chart_history_clear` 必须指定 `panelId`，或在没有就绪窗口时显式指定 `background: true`。`chart_export_csv` 导出工作区相对 `.csv` 文件或 ≤ 32 KiB 内联内容。
- `rtt_control` 合并 `start`、`stop`、`configure`、`record_start`、`record_stop`。`block.exact` 表示是否已知控制块的精确地址。为 `false` 时 `address` 和 `size` 描述搜索范围。`rtt_read` 支持事件驱动有界等待（`waitMs` 0..10000、`minBytes`，单通道同时最多 8 个等待者，超限报 `RTT_WAIT_LIMIT_EXCEEDED`），数据到达、取消或会话停止时立即唤醒。`rtt_write` 返回 `generation`、`beforeCursor`、`afterCursor`。读取回包时用同一 `generation` 和 `beforeCursor`，因为写入完成之前可能已经收到回包。
- `svd_list` 返回库条目与哈希（绑定改用 `workspace_config({ svdHash })`）；`svd_download` 在非交互 Agent 环境下对多候选或未接受许可明确返回 `SVD_CANDIDATE_AMBIGUOUS` / `SVD_LICENSE_REQUIRED` 而非阻塞弹窗。
- `elf_analyze` 返回双口径内存指标：`allocatedBytes`/`allocatedPercent`（实际段占用为主指标）与 `spanBytes`/`spanPercent`（地址高水位跨度）及 `reservedBytes`/`unallocatedGapBytes`，并在 `usageBasis.reservedBasis` 标注按段名启发式识别（`"section-name-heuristic"`）。
- `cubemx_inspect` 合并 `mode: "summary" | "keys" | "commands" | "quick_check" | "status"`，其中 `commands` 暴露 CubeMX2 只读/写命令白名单。`cubemx_query` 仅支持 CubeMX2 `.ioc2` 后端只读查询（经典 `.ioc` 返回 `CUBEMX_QUERY_UNSUPPORTED`），跳过无需 `-p` 的命令（如 `peripherals description`），返回结构化 `ok`/`partial`/`error` 与逐项 `index`。`cubemx_prepare` 统一传统 `.ioc` 内联 `changes`/`deletions`/`changesFile`/`candidatePath` 与 `.ioc2` `operations`。`cubemx_generate` 以 `wait`（默认 `true`）统一同步等待与后台启动。`cubemx_operation` 合并 `deep_check` 与 `cancel`。

## 确认

敏感工具（`flash_program`、`flash_verify`、`variables_write`、`peripherals_write`、`rtt_write`、`cubemx_generate`）收到 Bridge 的确认响应后：

- 侧栏“Agent 配置”中开启“完全允许 Agent 操作”后，统一宿主策略模块 `src/services/agentAuthorizationPolicy.js` 对适用操作返回 `mode: "full"`，MCP 直接执行烧录、Flash 校验、写入、CubeMX 生成与敏感配置更新，零弹窗且零 elicitation。关闭后恢复原有授权流程；探针、目标、数据、文件边界与固件一致性检查仍保留。详见 [Agent 信任边界](agent-trust-boundaries.md)。
- 客户端声明了 elicitation 能力时，服务器发起 `elicitation/create`：消息包含问题与按 Bridge 实际响应渲染的计划摘要，表单只提供 Bridge 给出的 `choices` 加 `deny`，默认值为 `deny`。确认 ID 只在服务器内部使用，不出现在返回给 agent 的内容中。
- 客户端不支持 elicitation 时，返回计划、确认 ID 与 `nextStep` 说明：agent 必须把计划展示给用户、等待明确回答，再带 `confirmationId`（以及用户明确选择的 `remember`）重调。
- 确认 ID 过期或已使用时透传 `*_CONFIRMATION_INVALID`，服务器不会自动重新申请。
- `cubemx_generate` 消费确认，计划由 `cubemx.prepare` 签发；未带确认 ID 时服务器先以相同候选或 `candidateHash` 调用 `cubemx.prepare` 再确认。`cubemx_prepare` 不向 agent 返回确认 ID。

在同一工作区绑定内，聊天确认返回同一个确认 ID 时，服务器可复用至多 5 分钟的一次性 Flash 预检结果。参数或操作变化直接拒绝。执行仍由宿主检查 ELF 摘要、设备身份、授权和租约。`flash_plan` 预览不签发授权，也不会触发烧录。

MCP 服务器不会因为用户的初始请求就选择 `remember`，也不会自动接受确认。elicitation 由客户端渲染，但 Bridge 仍不对此做认证，确认 ID 的计划绑定与一次性校验保持不变，见 [Agent 信任边界](agent-trust-boundaries.md)。

## 长任务、超时与取消

- Bridge 是请求/响应模式。请求带 `progressToken` 时，服务器在等待期间每 5 秒发送一次只含已耗时的 `notifications/progress`，避免客户端判定无响应。
- 超时预算复用 `src/agent/client.js` 的方法表。状态变更类调用超时后返回 `status: "unknown"`（`details.resultUnknown: true`），提示先用 `workspace_status` 或回读核对，不自动重发。
- 收到 `notifications/cancelled` 后关闭该请求，`workspace_config`、`probe_list(scanTargets: true)`、`variables_read(count >= 2)`、`chart_history_query`、`rtt_read(waitMs > 0)`、`svd_download`、`cubemx_generate(wait: true)` 与 `cubemx_operation(action: "deep_check", wait: true)` 均支持取消本次任务。显式取消后台 CubeMX 任务通过 `cubemx_operation({ action: "cancel", operationId })`。短采样上限仍为 25 分钟，烧录和写入结果未知时禁止自动重放。

## 归档和批量读取

`chart_history_query` 在历史 Worker 中按归档块的时间索引定位，跳过未选列。首次读取在等待写入前固定已写入和已排队数据的字节上限，等索引覆盖该上限后按上限裁剪末块。后续请求携带 `cursor`，多面板时继续指定相同的 `panelId`。游标绑定归档文件、scope 和清空代次，有效期 5 分钟，每个归档最多保留 64 个。新追加的同时间戳数据不会混入已有分页。归档已满或出错时检查 `historyTruncated`。`summaryScope: "page"` 表示每页独立统计。用 `mode: "summary"` 和 `cursor` 续页，按列累加计数、合并极值、按 `count` 加权计算均值，取最后一个非空页的 `last`。FFT 每次最多 8 个序列，raw 和 summary 最多 16 个。

原始点每页默认 200 行，最多 1000 行或约 32000 个 JSON 字符。每页扫描最多约 16 MiB，按块检查。统计仅覆盖当前页，摘要模式（`mode: "summary"`）跳过行数限制和原始点回传，仍需检查 `nextCursor`。`mode: "fft"` 提取已打开波形图或无面板后台归档的频谱峰值。查询不会触发采样启动、重配置、目标读取或用户面板操作。

`debug_inspect(action: "snapshot")` 复用线程清单，读取栈、作用域和局部变量。`memory_read.ranges` 在 4096 字节总预算内合并相邻或重叠的 Code/SRAM 区间，按原序返回。`debug_evaluate.expressions` 只允许无副作用路径。两者上限均为 16 项。用 `peripherals_list` 的 `start/count` 按寄存器分页，`includeFields: false` 跳过字段和枚举展开。`rtos_snapshot.task` 在宿主按名称筛选任务，`includeStackUsage: false` 可省去栈余量读取。`cubemx_inspect(mode: "status", summary: true)` 仅传状态和简短诊断。`workspace_status`、`variables_read`、`peripherals_read.partial`、`rtt_read.channels` 与 `cubemx_query` 的部分失败均返回统一的 `status: "partial"`、`succeeded`、`failed` 与 `failedIndices`。`rtt_read.channels` 支持最多 8 个独立游标。

用 `node test/perf/mcp-bench.js` 复测。设置 `EMBER_BENCH_ROOT` 指向装好依赖的基线目录，使用相同脚本和数据比较。定位及本地 HTTP 各预热 20 次、测量 200 次。归档比较在 3 万行、4 列中选同一列和同一 2 秒，预热 5 次、测量 50 次。输出包含 HTTP 调用数、结果 JSON 字节数、p50/p95 毫秒，断言 CSV、两页原始点及摘要一致。测试不衡量实板或模型耗时。

## 结果与诊断

MCP 先按工具精简结果，再生成 `structuredContent` 和 `content[0].text`。两者交付同一页。分批失败时，跨页结果和超长诊断用 `failureReasons` 提前列出失败索引、错误码与简短原因，详细结果仍按原顺序排列。

- `workspace_status` 同时请求配置与能力时只发送一份相同的后端信息。能力项如省略 `backend` 和 `providerId`，两者均与外层后端一致。采样时钟与采样状态相同的限值仅保留在外层。配置更新的 `config` 只给变更键与警告，完整配置可单独查询。
- `elf_analyze` 的区域与 Flash/RAM 分类共享完全一致的段时，区域按原顺序返回 `sectionRefs`，字符串引用分类数组下标，其余项保留对象。批量求值中统一的会话和代次提到外层。源码和函数断点更新只回传匹配项，删除后可为空，查看全量用 `debug_inspect`。
- `variables_read` 的标量采样超过 64 个值且各帧名称、类型、地址不变时，`columns` 给出元数据，`rows` 每行为时间戳和按列排列的 `[value, valueText]` 对。小批、复合值和动态地址仍用 `samples`。只要统计时可用 `summaryOnly`。
- MCP 的 `peripherals_list` 默认从零开始，最多 50 条，不展开位域，不改变 IDE 的完整视图。读取寄存器时位域默认关闭，指定字段路径会开启解码，可用 `includeFields` 显式选择。SVD 库、寄存器、符号和成员由领域分页（`start`/`count`/`nextStart`）按字节预算尽量装入完整条目，不再叠加二层 `resultCursor`。
- `cubemx_inspect` 的 `keys` 不再附工程原文，状态默认摘要，`summary: false` 取详细操作记录。`cubemx_query` 默认精简 `sw-config list-available-parameters` 输出：省略 `actions` 和原始 `attributes`，保留 `type`、`bounds` 以及最多 32 个 `values`（超限时标记 `valuesTruncated: true`），`full: true` 可取详情。准备候选时大块成功结果使用 `dataOmitted` 标记，`full: true` 请求完整计划。单项 CLI 输出仍受上游预览限制。
- `rtt_read` 按通道平分每次读取的原始字节预算，UTF-8 为 6,400，Base64 为 28,672，继续使用原有的通道游标。

仅非领域分页的大批量工具（`workspace_status`、`elf_analyze`、`variables_read`、`peripherals_read`、`rtos_snapshot`、`debug_evaluate`、`cubemx_inspect`、`cubemx_query`、`cubemx_prepare`）声明 `resultCursor`：`src/mcp/resultPages.js` 对数组集合（`rowPages`）和对象映射（`objectPages`，如 `values`/`summary`）在超过 24,000 个 UTF-8 字节时按完整条目切页，`resultOffset` 与 `resultTotal` 描述当前页。ELF 与工作区结果含多个嵌套列表时，偏移与总数统计所有拆分列表的条目，按原路径依次追加各页列表即可还原。ELF 段引用使用合并后的全局索引。单项或页头本身超过单页上限时直接标记 `resultTooLarge: true` 并提示缩小查询范围，不做原始 JSON 文本切片。客户端用同一工具、原窗口标识和 `resultCursor` 续读，不附加原参数。

每个 MCP 连接在内存中保留最多 8 份快照，序列化总预算 8 MiB，最长 5 分钟。游标绑定工具、工程根目录、实例和窗口标识。过期、被逐出或绑定不符时报 `RESULT_CURSOR_STALE`。续页不重复执行操作。带调试停点标识的快照还会通过 `debug.status` 验证暂停状态、会话和检查代次。未分页或超预算的超长结果由 `src/mcp/results.js` 按 32,000 码元做文本裁剪兜底：裁剪时显式保护控制字段（`PROTECTED_KEYS`）并在不足时回落到紧凑 `fallbackSummary`，客户端应检查 `textTruncated` 后缩小查询，不能据此自动重放写入。

`chart_export_csv` 带 `outputPath` 时由宿主直接写入工作区内的相对 `.csv` 文件，临时文件完成后复核图表版本，再原子改名，Bridge 只返回元数据。旧宿主兼容路径仍可能传输正文，客户端同样检查 `.csv` 扩展名及解析链接后的工作区边界。结果包含元数据、`output` 绝对路径与 `bytes`。省略 `outputPath` 时，32 KiB 以内的 CSV 内联在 `csv` 中。更大的导出返回 `csvOmitted: true`、`bytes` 与 `nextStep`。

失败或超时时 `isError: true`，返回零重复的紧凑外层结构 `{ ok: false, tool, action, stage, status, error: { code, category, retryable, message, hint?, details? } }`。`action` 严格取本次实际执行的 Bridge 方法（来自 `resolveMethod` 与运行期跟踪）。`src/agent/diagnostics.js` 维护 32 条跨层/安全/硬件核心英文 `hint`（其余错误依赖抛出点自带的 `message`/`hint` 与错误码前缀归类 `inferCategory`）；对 `PROBE_TARGET_MISMATCH` 区分全 0 读数（`suspected_sleep_or_bus_fault`）与明确换板（`different_chip`），`FLASH_CONFIRMATION_REQUIRED` 保持后端无关。

## 工作流提示

服务器提供 `flash`、`fault_triage`、`variable_debug`、`rtos_inspect`、`rtt_logging` 与 `cubemx_generate` 六个 prompt（`cubemx_generate` 仅在 `cubemx` 工具集启用时暴露），接受可选的 `goal`。`src/mcp/prompts.js` 定义每个工作流的 MCP 工具顺序及通用确认和失败处理规则。构建将提示词直接打包到服务器中，测试校验提示词引用的工具均存在于工具清单。

每次 Bridge 调用都会在「EmberProbe Agent Bridge」输出面板记录通道、客户端、方法与结果码。

## 验收边界

自动测试验证配置更新、文件事务和 stdio 协议。客户端是否将工具注解和工作流提示交给模型、是否提供 elicitation、如何报告 roots，均需按实际客户端和版本分别验证。只读测试通过仅覆盖记录中的客户端、工作区与目标组合，写入及确认路径须单独验收。见 [MCP 客户端验收流程](../development/mcp-harness-acceptance.md)。
