# MCP 重构技术设计与工具映射

本文档配套 [EmberProbe MCP 全面重构方案](plan.md)，提供基于实测会话与源码核对的根因证据、**MCP vs Agent/Harness 边界裁切清单**、**旧 76 → 新 41 工具完整映射表**及各子系统接口契约。

---

## 一、实测会话与源码审计证据

基于 OpenCode 会话 `ses_d3abf3a2dffeYHxYincq3GNJWf`（STM32C593 + BMI088 端到端任务，共 194 次 `execute`、110 次 `shell`）与当前源码逐项核对，暴露出两类高优先级问题：

### 1. 工具面、上下文与协议层根因

| 问题 | 实测/源码证据 | 根因定位 |
| --- | --- | --- |
| **目录与 Schema 严重膨胀** | 76 个工具使 `tools/list` 达 **81,599 字符（~20.4K tokens）**；仅 `config_set` 占 **20,330 字符（25%）**。会话第 2 轮模型即因 `config_set` 过大被迫分批搜索工具签名。 | `src/workspaceSettings.js` 将 `package.json` 全部设置完整内联到 `config_set` Schema，且大量零参数状态读取各占一个工具。 |
| **`context_get` 高频重复（179/194 次）与构建后 5 次自爆 `CONTEXT_STALE`** | 会话 EXEC #16/#21/#153 在 `config_set`/`probe_select` 后立即 `CONTEXT_STALE`；EXEC #79/#124/#130/#175/#188 在 `project_build` 后连调 `context_get` 自身报 `"Target changed during lookup"`。 | `src/services/agentRoutes.js` 的 `selection(host)` 将 15 项不相关状态打包进单一哈希；修改类工具不回传新上下文；构建后文件监听异步更新 `_elfService.generation` 撞上 `readContext` 首尾校验。 |
| **多动作/无 Bridge 工具归错操作名** | `rtt_control(start)` 失败报 `operation: "rtt.stop"`（EXEC #74/#133/#147）；`project_initialize` 失败报 `operation: ""`（EXEC #8/#9/#12/#14）。 | `src/mcp/server.js` 异常处理固定取 `tool.methods.at(-1)`。 |
| **大面积高频错误码缺诊断 & 文案失真** | `CONTEXT_STALE`、`PROBE_TARGET_MISMATCH`、`PROJECT_NOT_EMPTY`、`PROJECT_TOOL_REQUIRED`、`flash.buildFailed`、`FILE_NOT_FOUND`、`CUBEMX2_COMMAND_FAILED` 全部落入 `"当前错误未能自动归类"`；EXEC #140 在 OpenOCD 后端调 `debug_start()` 报 `"在 probe-rs 后端下..."`。 | `src/agent/client.js` 的 `DIAGNOSTICS` 缺少上述条目，且 `FLASH_CONFIRMATION_REQUIRED` 硬编码了后端名称。 |
| **成功响应噪音 + 裁剪风险** | `flash_program` 成功时倾倒整段内部 OpenOCD Tcl 脚本 `commands` 与完整 `preflight`（EXEC #73）；`results.js` 的 `shorten()` 无差别缩短数组与字符串，可能截掉 `nextCursor` 或失败项。 | 未区分成功紧凑数据与调试诊断数据；截断逻辑未保护控制字段。 |

### 2. 权限、硬件与工作流层根因

| 问题 | 实测/源码证据 | 根因定位 |
| --- | --- | --- |
| **`fullAccess` 存在多处弹窗漏网** | 开启完全允许后，`project_build` 仍弹确认框、`config_set` 改 `cubemx2Path` 仍弹确认框（EXEC #13）、无序列号探针在写入/烧录/RTT 输入仍被拒或要求确认。 | `agentOperations.js:119`（`buildProject`）、`configurationStore.js:143`（`confirmSettings`）、`svdManager.js:537`（`downloadForAgent`）未接入统一权限判断；`flashAuthorization.js`、`writeAuthorization.js`、`rttInputAuthorization.js` 将 `fullAccess` 与 `canRememberWrite`/`!anonymous` 绑定。 |
| **`PROBE_TARGET_MISMATCH` 引发 3.5 分钟死锁** | EXEC #133–#153 中芯片休眠/异常导致 `idcode=00000000`、`uid=...00000000`，所有硬件操作被锁死，模型盲试 8 个 SWD 速率后才靠 `probe_select` 误打误撞解除。 | `src/chip/targetIdentity.js` 未区分全 0 读数与真换板；返回的 `details.checkId` 仅 IDE 侧栏可消费，MCP 无合法核验/恢复路径。 |
| **RTT 缺乏有界等待且写后需额外查游标** | 客户端脚本无 `setTimeout` 时约 2.8 秒空轮询 200 次 `rtt_read`；每次 `rtt_write` 前需先调 `rtt_status` 拿游标起点。 | `rtt.read` 仅支持立即返回，无事件等待；`rtt.write` 不返回当前上行缓冲游标。 |
| **CubeMX2 `-p` 错传与命令不可发现** | `peripherals description` 4 次全报 `unknown option '-p'`（EXEC #28）；模型因不知白名单命令与参数名被迫在 Shell 跑十余次 `cube mx ... --help`。 | `cubemx2Generator.js` 的 `query()` 对所有命令固定传 `{ project: staged.file }`；`cubemx2Commands.js` 白名单未对外暴露。 |
| **构建失败缺诊断 & 旧 ELF 阻塞配置修复** | `project_build` 失败只报 `exit code 1` 无编译器输出（EXEC #67）；移动工程后旧 `elf` 失效，导致只改 `iocPath` 的 `config_set` 报 `ENOENT`（EXEC #69）。 | `preFlashBuild.js` 仅将输出写终端未采集错误尾部；`config.set` 前置检查/通知依赖旧 `elf` 存在。 |
| **`elf_analyze` 百分比误导** | 样本 ELF 段合计 122,752 / 262,144 B（46.83%），`regions[].percent` 却报 100%。 | `memoryAnalysis.js` 将高水位跨度 `used = max(end) - origin` 作为主指标，堆栈置顶时恒为 100%。 |

---

## 二、职责边界与裁切清单（什么不做进 MCP）

| 能力 | 决策 | 原因 |
| --- | --- | --- |
| **独立进程 `project_initialize`（含 `openEditor`、`buildPreset`、`EMBERPROBE_*_PATH` 环境变量）** | **移除** | 外部客户端默认由扩展一键安装，不会配置 4 个环境变量（本次会话 4 次全挂）。无 IDE 时建目录、跑脚手架、启动编辑器归用户或 Agent Harness。已打开受信任工作区内的建工程需求由轻量 `cubemx_init` 承接。 |
| **重型多工程/多预设 CMake 编排** | **不做重，保留薄 `project_build`** | 通用 Coding Agent 具备 Shell 可直接排错 CMake。MCP 的 `project_build` 只负责“保存授权工作区内脏文件 + 触发 IDE/CMake 构建 + 透出阶段与编译错误尾部 + 等待 ELF 刷新”，不重造 CMake Tools。 |
| **RTT 应用层命令-回包匹配器 / 跨包正则引擎** | **不做** | 区分异步遥测与命令回包属于业务协议和 Agent 推理逻辑。MCP 只提供通用字节级事件等待（`waitMs`、`minBytes`）与 `rtt_write` 游标回传。 |
| **CubeMX2 内部参数树逆向映射与展示名转译** | **不做** | 硬编码特定版本 CubeMX2 内部 schema 极易在 ST 升级后失效。MCP 只修 `-p` Bug、暴露原生命令/选项白名单，并在失败时透出完整结构化报错。 |
| **无副作用只读微工具（15 个独立 status/list 工具）** | **收拢合并** | 合并为按 `sections` 按需查询的 `workspace_status`，减少 token 占用与多轮往返，不丢任何信息。 |

---

## 三、工具映射表（旧 76 → 新 41）

权限档位约定：
- `ro`：`readOnlyHint: true, destructiveHint: false`（不修改工作区或目标状态；是否访问硬件单独标注 `hw`）。
- `mutates`：`readOnlyHint: false, destructiveHint: false`（轻量状态/文件/配置变更，不直接擦写 Flash 或执行破坏性控制）。
- `confirm`：受宿主确认流与 `fullAccess` 管控。
- `destructive`：`destructiveHint: true`（擦写、改内存、发固件输入、生成代码、控制执行、清历史、触发构建脚本）。
- `openWorld`：`openWorldHint: true`（仅联网下载官方 SVD）。

目标体积预算：**41 个工具，`tools/list` 总长 ≤ 26 KB（约 6.5K tokens），单工具 Schema ≤ 2.5 KB。**

### 1. 工作区、上下文与配置（新 4 ← 旧 22）

| 新工具 | 权限/属性 | 承接的旧工具 | 核心契约变化 |
| --- | --- | --- | --- |
| `workspace_list` | `ro` | `workspace_list` | 保留；返回稳定 `workspaceId`（隐藏本机敏感路径与凭据）。 |
| `workspace_status` | `ro` | `context_get`、`config_get`、`project_discover`、`openocd_check`、`build_status`、`permission_get`、`memory_source_get`、`sampling_status`、`rtt_status`、`debug_status`、`rtos_status`、`chart_panels_list`、`chart_history_status`、`watch_list`、`cubemx_detect` | 按 `sections` 过滤，默认 `["overview"]`（< 1 KB，含绑定摘要、运行态简报与细粒度版本号）。可选快速域：`config`（含 `memorySource`）、`capabilities`、`permissions`（一次返回全部 4 类）、`build`、`sampling`、`rtt`、`debug`（含 RTOS 状态）、`charts`（含面板与归档摘要，支持 `panelId`）、`watch`（支持 `panelId`）；可选探测域（永不默认执行）：`discover`、`backend`、`cubemx`。多域查询支持 `status: "partial"`。 |
| `workspace_config` | `mutates` | `config_set`、`memory_source_set`、`permission_reset`、`svd_bind`、`debug_select` | 高频字段紧凑强类型（`elf`/`mcu`/`debugger`/`svd`/`svdHash`/`iocPath`/`memorySource`/`adapterSpeedKhz`/`transport`/`probeSerial`/`debugSession`/`resetPermissions`），其余 `emberprobe.*` 设置经 `settings` 对象由 Bridge 运行时校验（消除 20.3 KB Schema）。敏感键遵循 `fullAccess`；预检仅校验变更字段，旧 ELF 失效不阻塞修复；返回更新摘要与新版本号。 |
| `project_build` | `destructive` | `project_build` | 薄 IDE 构建桥接；遵循 `fullAccess`；仅保存授权工作区内脏文件；返回 `stage`/`exitCode`/`buildDir`/`preset`/`diagnosticTail`/`elfCandidates`/`stateVersion`；构建结束后同步刷新 ELF 索引。 |

### 2. 探针、芯片与目标控制（新 5 ← 旧 6）

| 新工具 | 权限/属性 | 承接的旧工具 | 核心契约变化 |
| --- | --- | --- | --- |
| `probe_list` | `ro`（`scanTargets` 时 `hw`） | `probe_list`、`probe_scan_targets` | 默认仅读 USB/端点清单（无硬件访问）；传 `scanTargets: true`（可选 `deviceId`）执行目标身份扫描，底层仍走 `probe.scan.targets` 并保留取消与租约检查。 |
| `probe_select` | `mutates` | `probe_select` | 选择精确 `deviceId`；新增受控重核验选项，用于在明确核对连接后解除/刷新 `PROBE_TARGET_MISMATCH` 的自动模式目标记录；返回更新后的探针与目标状态。 |
| `chip_read` | `ro`, `hw` | `chip_read` | 保留；若观测到全 0 IDCODE/UID，在诊断中提示低功耗/复位/接线排查，避免与物理换板混淆。 |
| `fault_read` | `ro`, `hw` | `fault_read` | 保留；读取 Cortex-M 故障寄存器与卡死态 PC 采样符号化结果。 |
| `target_control` | `destructive`, `hw` | `target_control` | 保留（`pause` / `continue` / `reset`）。 |

### 3. 镜像分析、部署与烧录（新 4 ← 旧 6）

| 新工具 | 权限/属性 | 承接的旧工具 | 核心契约变化 |
| --- | --- | --- | --- |
| `elf_analyze` | `ro` | `elf_analyze` | 共用 `src/memoryAnalysis.js`，各内存区并列返回 `allocatedBytes`/`allocatedPercent`（段区间并集）与 `spanBytes`/`spanPercent`（高水位跨度），区分堆栈预留与未分配空间，布局不完整时不伪造百分比。 |
| `flash_plan` | `ro` | `flash_plan`、`deployment_plan`、`deployment_list` | 统一只读预检与离线部署预览：默认返回烧录预检及可用部署 profile 列表；传 `profile`/`scope` 时返回对应多镜像部署计划（哈希、区间、Bootloader 保护），不触碰硬件也不签发授权。 |
| `flash_program` | `destructive`, `confirm`, `hw` | `flash_program` | 遵循统一 `fullAccess`（含无序列号唯一可核验单连接）；成功时去掉内部 OpenOCD Tcl `commands` 与冗长 `preflight` 副本，仅返回精简镜像/校验/复位/权限/版本结果。 |
| `flash_verify` | `confirm`, `hw` | `flash_verify` | 独立保留（不擦写 Flash，确认不可复用于烧录）；遵循统一 `fullAccess`。 |

### 4. 变量、监视、采样与历史图表（新 8 ← 旧 13）

| 新工具 | 权限/属性 | 承接的旧工具 | 核心契约变化 |
| --- | --- | --- | --- |
| `variables_list` | `ro` | `variables_list`、`variables_describe` | 默认按 `query`/`userOnly` 分页搜索 ELF 符号；传入 `symbol` 时分页展开该符号的直接 DWARF 成员布局（原 `variables_describe`）。 |
| `variables_read` | `ro`, `hw` | `variables_read`、`variables_sample` | 默认单次快照读取（`variables.read`）；传入 `count >= 2`（可选 `intervalMs`、`summaryOnly`，上限 `count × intervalMs ≤ 25 min`）时执行有界采样（`variables.sample`），保留批量逐项错误表达与取消清理。 |
| `variables_write` | `destructive`, `confirm`, `hw` | `variables_write` | 遵循统一 `fullAccess`（含无序列号单连接核验）；批量失败逐项区分已写入、未提交、结果未知。 |
| `watch_update` | `mutates` | `watch_add`、`watch_remove` | 通过 `action: "add" | "remove"` 统一管理侧栏/图表监视列表（查看已并入 `workspace_status(sections: ["watch"])`）。 |
| `sampling_control` | `mutates`（`start`/`stop` 涉 `hw`） | `sampling_control`、`sampling_configure` | 通过 `action: "start" | "stop" | "configure"` 统一管理持续采样启停与参数配置，返回最新采样状态。 |
| `chart_history_query` | `ro` | `chart_history_query`、`chart_fft` | 支持 `mode: "raw" | "summary" | "fft"`（默认 `"raw"`），复用同一面板、变量、时间范围与游标代次校验；保留 `nextCursor` 不可截断保护。 |
| `chart_export_csv` | `mutates` | `variables_export_csv` | 重命名归位图表域；支持工作区内相对 `outputPath` 原子落盘或 32 KiB 内联返回。 |
| `chart_history_clear` | `destructive` | `chart_history_clear` | 独立保留，需显式 `panelId`。 |

### 5. RTT 日志与交互（新 3 ← 旧 5）

| 新工具 | 权限/属性 | 承接的旧工具 | 核心契约变化 |
| --- | --- | --- | --- |
| `rtt_read` | `ro` | `rtt_read` | 保留单/多通道字节游标与 `generation`/`droppedBytes`；新增事件驱动有界等待 `waitMs`（0..10000，默认 0）与可选 `minBytes`，先查已有缓冲再等新数据，超时/取消/断连必解绑监听器。 |
| `rtt_control` | `mutates`（`start`/`stop`/`configure` 涉 `hw`） | `rtt_control`、`rtt_configure`、`rtt_record` | `action: "start" | "stop" | "configure" | "record_start" | "record_stop"`；修复失败操作名误报；返回当前 RTT 状态与缓冲信息。 |
| `rtt_write` | `destructive`, `confirm`, `hw` | `rtt_write` | 遵循统一 `fullAccess`（含无序列号单连接核验）；返回 `{ written, channel, bytes, generation, beforeCursor, afterCursor }` 便于立刻用 `rtt_read` 读取新回复；超时返回 `status: "unknown"` 禁止自动重发。 |

### 6. 外设与 SVD（新 5 ← 旧 5）

| 新工具 | 权限/属性 | 承接的旧工具 | 核心契约变化 |
| --- | --- | --- | --- |
| `svd_list` | `ro` | `svd_list` | 保留分页查询本地兼容 SVD 库与当前绑定（绑定动作已并入 `workspace_config.svdHash`）。 |
| `svd_download` | `mutates`, `openWorld` | `svd_download` | 独立保留（唯一 `openWorldHint: true` 联网工具）；明确在 `fullAccess` 或无交互 Agent 下候选唯一性及官方许可证处理策略（需显式同意或返回可处理的许可确认诊断，不静默挂死）。 |
| `peripherals_list` | `ro` | `peripherals_list` | 保留分页搜索与 `includeFields` 开关。 |
| `peripherals_read` | `ro`, `hw` | `peripherals_read` | 保留读清零保护；部分失败按统一 `status: "partial"` 与原索引逐项报告。 |
| `peripherals_write` | `destructive`, `confirm`, `hw` | `peripherals_write` | 遵循统一 `fullAccess`，返回写后读回与逐项状态。 |

### 7. 调试、内存与 RTOS（新 6 ← 旧 9）

| 新工具 | 权限/属性 | 承接的旧工具 | 核心契约变化 |
| --- | --- | --- | --- |
| `debug_inspect` | `ro` | `debug_snapshot`、`debug_inspect`、`debug_breakpoints_list` | `action: "snapshot" | "threads" | "stack" | "scopes" | "variables" | "breakpoints"`（默认 `"snapshot"`）；继续使用暂停代次绑定的不透明字符串句柄。 |
| `debug_evaluate` | `ro` | `debug_evaluate` | 保留批量 1..16 无副作用变量路径求值。 |
| `memory_read` | `ro` | `memory_read` | 保留批量 1..16 Code/SRAM 区间读取（总预算 4096 B）。 |
| `rtos_snapshot` | `ro` | `rtos_snapshot` | 保留 FreeRTOS 任务快照与栈余量读取。 |
| `debug_control` | `destructive`, `hw` | `debug_start`、`debug_control` | `action: "start" | "attach" | "pause" | "continue" | "stepOver" | "stepIn" | "stepOut" | "restart" | "stop"`；将 `attach` 显式提升为独立动作，避免调用方漏传 `attach: true` 误触下载保护。 |
| `debug_breakpoints` | `mutates` | `debug_breakpoints_update` | 重命名；统一管理源码、函数与硬件数据断点增删启停。 |

### 8. STM32CubeMX / CubeMX2（新 6 ← 旧 10）

| 新工具 | 权限/属性 | 承接的旧工具 | 核心契约变化 |
| --- | --- | --- | --- |
| `cubemx_inspect` | `ro` | `cubemx_inspect`、`cubemx_status`、`cubemx_check`（`quick`） | `mode: "summary" | "keys" | "commands" | "quick_check" | "status"`；新增 `commands` 直接输出 `cubemx2Commands.js` 的受支持命令/选项/是否带 `-p` 清单，取代 Shell 探测 `--help`。 |
| `cubemx_query` | `ro` | `cubemx_query` | 修复对无 `-p` 命令（如 `peripherals description`）误加 `-p` 的缺陷；批量执行返回 `status: "ok" | "partial" | "error"`、成功/失败计数与原索引。 |
| `cubemx_prepare` | `mutates` | `cubemx_prepare`、`cubemx_candidate` | 统一经典 `.ioc`（传 `changes`/`deletions`/`candidatePath`，自动在托管暂存区生成候选）与 `.ioc2`（传 `operations`），返回 `candidateHash`、分类变更摘要与完整 diff 路径。 |
| `cubemx_generate` | `destructive`, `confirm` | `cubemx_execute`、`cubemx_start` | 通过 `wait?: boolean`（默认 `true`）统一同步等待与后台启动；遵循 `fullAccess`；复用 `requestId` 去重。 |
| `cubemx_operation` | `mutates` | `cubemx_check`（`deep`）、`cubemx_cancel` | `action: "deep_check" | "cancel"`；管理后台沙盒校验启动与运行中任务取消。 |
| `cubemx_init` | `destructive`, `confirm` | `project_initialize`（仅保留工作区内部分；移除独立进程版） | 仅在已绑定受信任 IDE 工作区内运行，复用 IDE 已配置的 `cubemxPath`/`cubemx2Path`；支持在含参考资料的工作区内指定相对新子目录（拒绝越界、符号链接逃逸和非空目标目录）；不含 `openEditor`/`buildPreset`；遵循 `fullAccess`。 |

> **核对汇总**：各域承接去重后的旧工具数 22 + 6 + 6 + 13 + 5 + 5 + 9 + 10 = **76 个旧工具**（其中 `cubemx_check` 在域 8 内按 `quick`/`deep` 拆分，独立进程版 `project_initialize` 移除并仅在域 8 保留工作区内 `cubemx_init`）→ **41 个新工具**，零重复、零遗漏。

---

## 四、模块边界与核心技术契约

### 1. 目录与代码拆分
- **`src/mcp/tools/`**：按 8 个域拆分为独立声明模块（`workspace.js`、`probe.js`、`flash.js`、`variables.js`、`rtt.js`、`peripherals.js`、`debug.js`、`cubemx.js`）+ `index.js` 汇总注册与元数据导出。每个动作声明：输入 Schema、实际映射的 Bridge 方法计算函数 `resolveMethod(args)`、权限属性、超时与可取消标记。
- **`src/mcp/server.js`**：仅负责 MCP 协议、Schema 校验、`workspaceId` 路由、进度心跳、elicitation 桥接，并在捕获错误时传入**本次实际执行的动作/方法名**（彻底删除 `tool.methods.at(-1)`）。
- **`src/mcp/results.js`**：实现紧凑成功结果与结构化异常/部分失败/超时信封；超长裁剪时保留顶层控制键（`ok`/`tool`/`action`/`stage`/`status`/`error.code`/`error.retryable`/`resultUnknown`/`nextCursor`/`nextStart`/`failedIndices`/`nextActions`），只对正文数组/长文本渐进缩短。
- **`src/agent/client.js`**：集中维护全量错误码诊断表 `DIAGNOSTICS` 与 `READ_ONLY_METHODS`/`OBSERVATION_METHODS`；新增单元测试扫描服务层定义的错误码，防止再出现未分类的 `unknown` 诊断。
- **`src/services/` & `clion/host/`**：业务逻辑与最终安全裁决留在扩展宿主服务层；CLion 侧同步更新 `clion/host/vscode-shim.js`（工作区限定文档保存）、`clion/host/cmake-build.js`（阶段与错误尾部透出）和相关测试。

### 2. 上下文绑定与状态版本模型
- **稳定窗口绑定 `workspaceId`**：由 `workspace_list` 签发，仅指向窗口注册条目与主工作区路径；单工作区无歧义时允许省略 `workspaceId` 自动定位。不再把 `elf`/`iocPath`/`mcu`/`debugger`/`stopEpoch` 打包为会导致全盘失效的 `contextId`。
- **细粒度版本回传**：`workspace_status(overview)`、`workspace_config`、`probe_select`、`project_build`、`flash_program` 返回紧凑 `stateVersion`（如 `{ configRev, elfSha256, backendGeneration, debugStopEpoch }`）。
- **按需强校验**：
  - 读操作按各自对象代次校验（RTT `generation`、图表 `historyRevision`、调试句柄 `stopEpoch`），不被无关 ELF 重载打断。
  - 写操作在宿主提交前由各领域服务独立复核工作区信任、文件边界、物理连接/目标身份、ELF 摘要与探针租约。
  - `project_build` 完成后等待 ELF 索引刷新落定再返回，杜绝构建后紧接读取/烧录的竞态报错。

### 3. 统一授权与无序列号单连接核验
- 新增宿主统一裁决模块（如 `src/services/agentAuthorizationPolicy.js`），基于工作区信任、Agent 访问开关、`emberprobe.agentFullAccess`、24 小时持久授权与单次确认状态，统一输出 `{ decision: "allow" | "confirm" | "deny", mode, reason }`。
- **单次连接核验 vs 24 小时记忆分离**：
  - `canExecuteOnVerifiedConnection(plan)`：只要后端完整清单证明物理连接唯一且目标身份可核验（含单台无序列号 USB 探针的 `attachmentId` 或已观测芯片身份），在 `fullAccess` 下允许本次执行。
  - `canRememberGrant(plan)`：维持原有严格限制，无可靠序列号或匿名端点一律返回 `false`，不得写入持久授权。
  - 拔插、连接断开或目标变化后，当前连接身份失效，禁止把待写内容转发给重连后的设备。
- 覆盖范围：`flash_program`、`flash_verify`、`variables_write`、`peripherals_write`、`rtt_write`、`cubemx_generate`、`cubemx_init`、`workspace_config`（敏感键）、`project_build`，以及 `svd_download`（明确许可处理策略）。

### 4. `PROBE_TARGET_MISMATCH` 诊断与恢复协议
- 在 `src/chip/targetIdentity.js` 与 `src/agent/client.js` 中对 `observed` 进行分类：
  - **疑似休眠/通信异常**：`observed` 的 `idcode` 或 `uid` 为全 0 或读值缺失，诊断明确提示“目标可能处于低功耗/WFI、未启用 DBGMCU 时钟或 SWD 连接异常，建议先复位/检查供电，而非简单判定换板”。
  - **明确芯片差异**：观测到非零且与记录不一致的有效 UID/IDCODE，明确提示“检测到不同目标芯片，已中止操作以防误刷/误写”。
- 在 `probe_select` 中提供显式重核验路径（如传入 `deviceId` 与 `rebindTarget: true`），要求先执行一次目标读取/探针校验，确认当前连接的实际探针与芯片后更新绑定记录，不再让 MCP 客户端卡死在只能由侧栏点击消费的 `checkId` 上。

### 5. 结果、部分失败、超时与 RTT 等待
- **统一响应约定**：
  - 普通成功：直接返回紧凑业务字段（不含重复元信息、不含内部 Tcl 脚本）。
  - 部分成功（如批量 `cubemx_query`、`peripherals_read`、`variables_read`、`workspace_status` 多域查询）：顶层标 `status: "partial"`、`succeeded`、`failed`、`failedIndices`，每项保留原索引与脱敏参数。
  - 异常/超时：`isError: true`，结构化返回 `{ ok: false, tool, action, stage, status: "error" | "unknown", error: { code, category, message, likelyCause, retryable, details }, nextActions }`。写操作送出后超时必须标 `status: "unknown"` + `details.resultUnknown: true`，并给出对应读回/状态检查建议，严禁自动重放。
- **RTT 事件等待（`rtt_read`）**：
  - 参数：`waitMs`（整数 `0..10000`，默认 `0`）、`minBytes`（整数 `1..maxBytes`，默认 `1`）。
  - 执行流：先同步读取当前缓冲；若已满足 `minBytes` 或 `waitMs === 0` 或发生 `reset`/`droppedBytes`，立即返回；否则向 `RttController` 注册单次数据/状态/断连监听并挂注入时钟定时器（`clock.schedule`），满足字节数、RTT 停止/重连、请求取消或到达 `waitMs` 时立即解除监听并返回当前已读字节与新游标。
  - 并发上限：限制同窗口同时挂起的 `rtt_read` 等待请求数（如最多 8 个），防止客户端滥用耗尽监听槽。
- **`rtt_write` 游标回传**：写入提交前先采样目标上行通道的 `generation` 与 `beforeCursor`，发送完成后读取 `afterCursor` 一并返回，模型可直接以此为起点调用 `rtt_read(..., waitMs)` 读取固件回包。

### 6. CubeMX2、薄构建与 ELF 内存双指标
- **CubeMX2 命令元数据**：在 `src/services/cubemx2Commands.js` 为每条命令补充 `usesProject`（默认 `true`，`peripherals description` 等无 `-p` 命令为 `false`）及选项类型说明；`cubemx2Generator.js` 按此决定是否传 `project: staged.file`；`cubemx_inspect(mode: "commands")` 直接序列化该定义表返回给 Agent。
- **工作区限定保存与薄 `project_build`**：
  - VS Code：遍历 `vscode.workspace.textDocuments`，仅对位于当前已授权工作区根内的脏文档调用 `doc.save()`（遇未命名脏文档或保存失败立即中止，不静默保存其他工程文件）。
  - CLion：在 `clion/host/vscode-shim.js` / `ui.saveWorkspaceDocuments` 按工程根过滤保存，保持与 VS Code 语义一致。
  - 进程执行：记录当前阶段（`save` → `configure` → `build`），用有界环形缓冲保留 stdout/stderr 尾部（如最后 8 KiB，脱敏本机路径与凭据），失败时结构化返回 `stage`、`exitCode`、`diagnosticTail`；成功后同步等待 ELF 刷新并返回更新后的 ELF 候选。
- **`elf_analyze` 双指标**：在 `src/memoryAnalysis.js` 中，每个 region 返回 `allocatedBytes`、`allocatedPercent`（基于 `unionBytes(ranges)`）与 `spanBytes`、`spanPercent`（基于高水位跨度），并明确区分链接脚本保留的堆栈区与剩余未分配空间；区域不完整或缺少布局时返回 `null` 与明确诊断，不输出误导性 100%。
