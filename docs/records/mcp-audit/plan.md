# EmberProbe MCP 全面重构方案

让不同 Agent 与客户端（直连 `tools/list` 的对话型客户端、支持 codemode/search 的客户端、有无 elicitation 表单、有无定时器的环境）都能在受信任工程中**低开销、高准确、零死锁**地完成从工程配置到实板烧录与调试的闭环。

具体证据、根因审计、边界裁切清单、**76 → 41 工具精确映射表**及模块契约见 [MCP 重构技术设计与工具映射](technical-design.md)。本方案待批准后实施。

---

## 核心目标与硬指标

- **工具面与 Schema 瘦身（泛用性 + 效率优先）。** 允许破坏性重构，不为旧接口保留兼容层。将工具数从 **76 个压缩至 41 个**，`tools/list` 总体积从 **81.6 KB（~20.4K tokens）压降至 ≤ 26 KB（~6.5K tokens）**，其中 `config_set` 单个 20.3 KB 的巨型 Schema 瘦身至 ~1.2 KB。严格维持 MCP 权限隔离（只读 / 非破坏性变更 / 需确认或破坏性操作 / 联网下载互不混用），确保任意客户端均可按工具粒度配置自动放行与 `annotations`。
- **职责边界清晰：不把 Agent / Harness 的工作硬塞进 MCP。** EmberProbe MCP 只承担两类不可替代的能力：
  1. **独占探针仲裁（`ProbeCoordinator`）与硬件操作**（烧录、RTT、变量采样/读写、外设 SVD、芯片/HardFault、DAP 调试与 RTOS）。
  2. **IDE 托管的会话状态与受控资产**（工作区绑定、Live Watch 历史归档、ELF/DWARF 解析与内存分析、CubeMX/CubeMX2 沙盒生命周期、IDE 感知的轻量构建桥接）。
  - **明确裁掉/不做重的功能**：
    - 移除依赖环境变量（`EMBERPROBE_CUBEMX2_PATH`/`EMBERPROBE_CMAKE_PATH`/`EMBERPROBE_EDITOR_PATH`/`EMBERPROBE_PROJECTS_ROOT`）的独立进程版 `project_initialize` 及 `openEditor`、`buildPreset` 编排——无 IDE 时建目录、跑脚手架、拉起编辑器归用户或 Harness。仅保留已绑定受信任工作区内的轻量 `cubemx_init`。
    - `project_build` 保持为**薄的 IDE 感知构建桥接**（保存本工程脏文件 + 触发 CMake/CLion 构建 + 返回阶段、退出码、脱敏错误尾部与 ELF 刷新），不在 MCP 内重做多工程/多预设 CMake 编排器。
    - `rtt_read` 只提供事件驱动的通用有界等待（`waitMs`、`minBytes`），不做应用层协议解析或命令-应答匹配器；业务文本解析归 Agent。
    - CubeMX2 修复 `-p` 错传并暴露原生命令/选项白名单，**不逆向或硬编码 CubeMX2 内部参数树**，避免工具升级即碎。
- **统一「完全允许 Agent 操作（`fullAccess`）」语义。** 在开启完全允许的受信任工作区中，所有通过安全与身份校验的入口直接执行（覆盖 `project_build`、`workspace_config` 敏感键、CubeMX 生成/初始化、烧录、校验、变量写入、外设写入、RTT 写入等），**不得**以宿主模态弹窗、MCP 表单、聊天确认或待批准计划阻塞。关闭时沿用原有逐次/24 小时确认流程。
- **无可靠序列号的探针可单次核验放行。** 将“本次物理连接唯一可核验”与“跨连接 24 小时记住授权”彻底解耦。开启 `fullAccess` 时，若当前物理连接和目标可唯一核验（含单设备无序列号探针），直接放行烧录、变量写入与 RTT 输入；仅对本次连接有效，拔插、替换或会话切换后重新核验，无法唯一确定目标时直接返回可诊断错误，不弹窗、不猜测、不将待写内容转交新设备。
- **根治上下文失效瀑布、诊断黑洞与硬件误判死锁。**
  - 将稳定窗口绑定（`workspaceId`）与细粒度并发版本解耦，修改类工具返回刷新后的状态版本，消除 `CONTEXT_STALE` 连锁失效和构建后 `context_get` 竞态。
  - 补全实测高频错误码的诊断分类并建立测试门禁，修正后端误导文案。
  - 为 `PROBE_TARGET_MISMATCH` 增加全 0 读数（低功耗/复位/总线异常）识别与 MCP 侧可控恢复路径，消除无解死锁。

---

## 五大重构支柱

### 1. 工具面重构与 Schema 预算控制
- 按 8 个领域拆分 `src/mcp/tools/`（摆脱当前 `src/mcp/tools.js` 1554 行超上限状态），每条工具定义单一来源，同时驱动 Schema、注解、Bridge 路由校验、提示词与测试。
- 收拢 15 个零参数/低参数只读状态工具到按 `sections` 过滤的 `workspace_status`（默认 `overview` 仅返回 < 1 KB 核心状态与版本，按需请求 `config`/`capabilities`/`discover`/`backend`/`permissions`/`build`/`sampling`/`rtt`/`debug`/`charts`/`watch`/`cubemx`）。
- 合并同权限同域碎片入口（如 `cubemx_start`+`cubemx_execute` → `cubemx_generate(wait)`、`cubemx_candidate`+`cubemx_prepare` → `cubemx_prepare`、`flash_plan`+`deployment_plan`+`deployment_list` → `flash_plan`、`variables_read`+`variables_sample` → `variables_read`、`chart_history_query`+`chart_fft` → `chart_history_query`、`debug_snapshot`+`debug_inspect`+`debug_breakpoints_list` → `debug_inspect` 等）。
- `workspace_config` 仅对高频绑定字段（`elf`/`mcu`/`debugger`/`svd`/`svdHash`/`iocPath`/`memorySource`/`debugSession`/`adapterSpeedKhz`/`transport`/`probeSerial`）提供紧凑 Schema，其余设置通过 `settings` 键值表在 Bridge 运行时校验并返回清晰错误。

### 2. 上下文解耦与零噪音结果契约
- **稳定绑定 `workspaceId` 替代脆性全局 `contextId`。** `workspaceId` 仅绑定窗口、主工作区与 Bridge 注册信息，不因配置更新、构建、探针选择或调试单步失效。硬件写入和调试检查改由各自真实依赖的前置条件（ELF SHA-256、探针/目标身份、调试 `stopEpoch`、RTT 缓冲代次、CubeMX `candidateHash`）在宿主侧校验。
- **紧凑成功响应 + 统一异常信封。** 成功调用保持扁平紧凑（移除 `flash_program` 成功时倾倒的内部 OpenOCD Tcl 脚本和重复 `preflight`；`rtt_write` 返回写入前后上行游标，省去写前再查状态）。失败、部分成功（`partial`）、超时结果未知（`unknown`）和待确认（`confirmationRequired`）使用统一结构 `{ tool, action, stage, status, error, nextActions, ... }`，精确记录**实际执行动作名**（修复 `tool.methods.at(-1)` 归错操作）。
- **`results.js` 保护关键控制字段不被截断。** 长文本超限时保留信封头、错误码、失败项索引、分页游标（`nextCursor`/`nextStart`）与恢复建议，只裁剪大数据数组与长文本正文。

### 3. 统一宿主权限裁决与设备身份核验
- 在宿主侧建立单一权限判定入口，返回 `allow` / `confirm` / `deny`，覆盖所有 MCP 工具与 Bridge 路由（含 `project_build`、`workspace_config`、`svd_download`、`cubemx_init`、`cubemx_generate`、`flash_*`、`variables_write`、`peripherals_write`、`rtt_write`）。工作区侧栏「完全允许 Agent 操作」与工作区信任是唯一依据，MCP 参数不能提权。
- 无序列号探针在 `fullAccess` 下允许基于当前完整 USB 清单/物理附着（及可选目标芯片身份）放行本次连接，但 `canRemember` 仍保持 `false`，禁止写入 24 小时持久授权。
- **补齐 `PROBE_TARGET_MISMATCH` 恢复闭环。** 区分“观测值全 0/通信异常（疑似芯片休眠、未 connect-under-reset 或供电异常）”与“明确读到另一颗芯片 UID/IDCODE”，提供清晰的诊断建议，并允许通过 `probe_select` 显式重新核验/更新绑定，而不是只返回无法通过 MCP 消费的 UI `checkId`。

### 4. 运行时与硬件高频路径提效
- **RTT**：`rtt_read` 增加事件驱动的有界等待参数（`waitMs` 上限 10000 ms，默认 0 立即返回；可选 `minBytes`），先读已有缓冲再挂事件监听，超时/取消/断连必清理监听器；`rtt_write` 返回写入前后的上行缓冲 `generation` 与游标，超时不重发且标记 `status: "unknown"`。
- **错误诊断门禁**：在 `src/agent/client.js` 补全 `CONTEXT_STALE`、`PROBE_TARGET_MISMATCH`、`PROJECT_NOT_EMPTY`、`PROJECT_TOOL_REQUIRED`、`flash.buildFailed`、`FILE_NOT_FOUND`、`CUBEMX2_COMMAND_FAILED` 等全部高频错误码，修正 `FLASH_CONFIRMATION_REQUIRED` 写死 probe-rs 的文案，并加入自动化测试确保服务层错误码不会漏入 `unknown`。
- **ELF 内存分析**：`elf_analyze` 与侧栏共用 `src/memoryAnalysis.js`，对每个内存区并列报告 `allocatedBytes`/`allocatedPercent`（段区间并集）与 `spanBytes`/`spanPercent`（高水位跨度），明确堆栈预留与未分配空间区别。

### 5. 工程工作流与 CubeMX2 务实修复
- **CubeMX2**：在命令元数据中显式标注哪些命令接受 `-p <project>`（修复 `peripherals description` 误传 `-p`）；通过 `cubemx_inspect(mode: "commands")` 暴露当前支持的只读/修改命令与选项表；`cubemx_query` 批量请求统一返回 `status: "ok" | "partial" | "error"`、成功/失败计数与原索引；`cubemx_prepare` 统一承接经典 `.ioc` 修改与 `.ioc2` 操作；`cubemx_generate` 统一同步等待与后台启动。
- **薄 `project_build`**：在 VS Code 和 CLion 中仅保存当前已授权工作区内的脏文档（保存失败或工程身份变化立即中止）；捕获并脱敏输出失败阶段（`save`/`configure`/`build`）、退出码与关键错误尾部；构建成功后同步等待 ELF 索引刷新并返回最新 ELF 候选与状态版本，消除构建后立即烧录时的 `CONTEXT_STALE`。
- **配置容错**：`workspace_config` 预检只校验本次变更及强相关字段，旧 ELF 路径已不存在时仍允许修正 `elf`、`iocPath` 或其他配置项。

---

## 实施顺序

### 0. 基线收口（实施前确认）
- 当前工作区已有 35 个文件未提交改动（`+711 / -148`）。开始大重构前先与用户确认：将这些未提交改动先提交作为干净基线，还是直接并入本次重构，避免回归时难以二分定位。
- 保留用户改动，不修改 `README.md`，遵循仓库模块边界与 ESLint 限制，并同步更新 `clion/host/` 对应 shim（`vscode-shim.js`、`cmake-build.js`、`http-bridge.js`）。

### 1. 落地新工具目录、契约与权限核心
- 拆分 `src/mcp/tools/` 并注册 41 个新工具（同步移除独立版 `src/mcp/projectBootstrap.js`），压低 `tools/list` 体积至预算内。
- 重构 `src/mcp/server.js` 与 `src/mcp/results.js`：实现 `workspaceId` 稳定绑定、精确 `action`/`stage` 记录、紧凑成功/统一异常信封、不可截断控制头保护。
- 统一宿主权限判定与无序列号单连接核验，补齐 `agentOperations.js`、`configurationStore.js`、`svdManager.js`、`*Authorization.js` 及 `probeConnection.js` 的 `fullAccess` 贯通。

### 2. 修复核心缺陷与高频体验瓶颈
- 补全 `src/agent/client.js` 缺失诊断码、修正 `FLASH_CONFIRMATION_REQUIRED` 后端无关文案，建立错误码覆盖测试门禁。
- 实现 `PROBE_TARGET_MISMATCH` 全 0 读数识别与 `probe_select` 受控恢复。
- 实现 `rtt_read` 事件驱动有界等待与 `rtt_write` 游标回传。
- 修复 `cubemx2Generator.js` `-p` 参数错传、暴露 `commands` 元数据、贯通 `cubemx_prepare`/`cubemx_generate`/`cubemx_init`。
- 更新 `src/memoryAnalysis.js` 双指标与 `project_build` 工程内保存、错误尾部透出及 ELF 刷新同步（含 VS Code 与 CLion 两侧）。

### 3. 全量切换调用方、文档、CLion 适配与验收
- 同步更新 `src/mcp/prompts.js`、`server.js` `INSTRUCTIONS`、`docs/design/mcp-server.md`、`docs/design/agent-trust-boundaries.md`、`docs/guide/agent.md` 及 `scripts/compat-layers.js` 核对。
- 更新既有测试、新增全套场景测试与性能对比基准（`test/mcp-tools.test.js`、`test/mcp-baseline.test.js`、`test/perf/mcp-bench.js`、`clion/host/test/run.js`）。
- 降低/移除 `eslint.config.js` 中因 `src/mcp/tools.js` 拆分而不再需要的行数上限条目。

---

## 测试矩阵与验收标准

- **目录与体积门禁**：自动测试验证新工具数 ≤ 42、`tools/list` JSON ≤ 28 KB、单工具 Schema ≤ 2.5 KB；所有 Bridge 路由要么映射到新工具、要么在显式排除清单中；只读工具 `readOnlyHint: true` 绝不混入写操作，破坏性/需确认工具各自独立。
- **权限零弹窗**：受信任工作区开启 `fullAccess` 时，所有合法路径（含无序列号单探针、敏感配置、`project_build`、CubeMX、烧录、变量/外设/RTT 写入）用主动抛错的测试替身验证 **0 次宿主弹窗、0 次 elicitation、0 次待确认返回**；非法/越界/歧义分支 **0 次硬件写入**；关闭 `fullAccess` 时确认/拒绝/过期/撤销仍完整生效。
- **上下文与恢复**：修改配置、重选探针、构建更新 ELF 后不触发无故 `CONTEXT_STALE`；构建完成后立即 `workspace_status` / `flash_program` 无竞态；`PROBE_TARGET_MISMATCH` 覆盖全 0 读数与真实换板两类场景，确认不会误写到新设备且可通过显式核验恢复。
- **诊断与裁剪**：服务层抛出的所有业务错误码均有非 `unknown` 诊断条目；多动作工具报错准确返回实际 `action`；长结果截断后仍保留合法 JSON、`status`、失败项索引、游标与恢复建议。
- **RTT 与等待**：用注入时钟（`FakeClock`）验证 `rtt_read(waitMs, minBytes)` 在已有数据立即返回、延迟到达单次唤醒返回、超时干净退出、取消与断连零残留监听器；验证 `rtt_write` 返回游标且超时返回 `status: "unknown"`、写入提交最多一次。
- **数据与跨宿主**：`elf_analyze` 用堆栈分离、连续分配、多内存区和缺失布局 ELF 验证（样本 RAM0 分配占比 46.83%、跨度 100%）；构建保存范围与错误诊断同时覆盖 VS Code 与 CLion；抽测 OpenOCD、probe-rs、XR-DAP、Near-DAP 与外部 DAP 能力与不支持诊断。

### 验证命令与交付边界
- Node.js 24：`npm run check`、`npm run quality`、`npm run bundle`、相关 `npm run test:e2e`、`node clion/host/test/run.js`、`node test/perf/mcp-bench.js`。
- 涉及 CLion 插件改动时在 `npm run bundle` 后运行 Gradle `test buildPlugin -PlocalIdePath=<CLion> --no-daemon`（JDK 25）；涉及 GDB/MI 时运行对应 `test/gdb/` 入口。
- 批准本计划仅启动代码开发与软件验证；实板烧录、驱动切换、破坏性 HIL 与版本发布另行授权。
