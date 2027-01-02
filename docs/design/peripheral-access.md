# 外设寄存器访问设计

用户操作见[外设寄存器](../guide/peripherals.md)。侧栏与 MCP 共用受 SVD 约束的外设服务。该服务支持读取及普通寄存器或字段写入。

读取已绑定的 SVD 时，如果文件在读取期间被替换，先检查绑定是否仍有效，再重读一次。连续两次变化时返回 `SVD_CHANGED`，保留手选绑定，避免在修复文件期间触发自动重新匹配。

SVD XML 解析隔离在 `src/svdWorker.js`（`src/services/svdModelService.js`：单次 10 秒超时、256 MiB V8 堆上限、最多 4 个并发 Worker；`src/services/svdLibraryService.js` 限制单文件 ≤ 32 MiB；`src/services/svdPeripheralService.js` 限制单值 256 字符与 `dim <= 4096`）。官方 SVD 下载由 `src/services/svdManager.js` 管理，下载进度通知节流（≥ 200 ms 或百分比变化）；在 Agent 非交互路径（`svd_download` 启用 `fullAccess` 或显式传入 `device`/`acceptLicense`）下，遇到多候选或未命中时返回 `SVD_CANDIDATE_AMBIGUOUS`（附结构化 `candidates[]`），未显式传入 `acceptLicense: true` 时返回 `SVD_LICENSE_REQUIRED`（`category: "user_decision"`，附 `licenses[]` 与 `source`），不弹出阻塞选择框。

## 连接与访问宽度

- 独立运行时复用已连接的采样会话（支持 OpenOCD、probe-rs、Near-DAP 与 XR-DAP）。没有可用会话时，返回 `PERIPHERAL_SAMPLING_REQUIRED`，仍可浏览 SVD 结构。
- 托管单核 OpenOCD 调试运行时复用调试会话的连接。暂停时走所选会话的 DAP。多核共享组和外部 GDB 服务器仅支持暂停访问。调试访问不依赖变量采样。
- 外设操作本身不发送暂停、复位或继续命令，也不临时打开探针连接。侧栏在连接可用时启用硬件控件，采样连接建立后刷新展开的寄存器。停止或替换连接使在途请求和缓存值失效。实时外设读取在 `src/services/peripheralAccessService.js` 中按每事务最多 64 项分块，挂起队列上限 64 项。
- 运行时按 SVD 宽度执行对齐的 8、16 或 32 位传输，禁止扩大读取范围或执行较宽写入回退；暂停 DAP 下对 8/16 位窄寄存器禁用相邻合并（`narrowPausedDap`），因为 DAP `readMemory` 不保证保留窄总线宽度。64 位访问仅支持暂停 DAP。只写、读副作用、一次性写入及除 `"modify"` 之外的特殊 `modifiedWriteValues` 写入语义均受约束；写入单个**位域**时允许同寄存器内存在 `read-only` 兄弟位域或父寄存器标为 `read-only`，同一批次内重叠位域写入报错 `DUPLICATE_PERIPHERAL_WRITE`。缺失 SVD 注解无法证明读取无副作用。
- probe-rs 仅访问标准 Cortex-M 外设地址区间 `[0x40000000, 0x60000000)` 内的小端寄存器。helper 复核范围和对齐，在同一请求中核对单项原值、按指定宽度写入并读回。
- 自定义 OpenOCD 脚本自行决定初始化行为。运行时访问受目标和低功耗状态限制。

## 授权、读回与并发

`PeripheralWriteAuthorization` 经统一策略模块 `AgentAuthorizationPolicy` 裁决确认与完全访问（默认单次确认，开启工作区完全访问且连接已核验时免确认）。计划绑定工作区、SVD、实际连接、采样连接代次、调试会话及停止代次（如有）、原值和请求的写入项。停止或替换采样连接，或探针、连接方式、目标及原值发生变化，均使原确认失效。实际写入前再次检查原值。位域读改写无法与固件、DMA 或外设硬件形成原子操作，CPU 暂停也不改变这一点。

MCP 外设列表（`peripherals_list`）支持 `start`/`count`（1..200）、`fitPage` 与 `includeFields` 开关；`peripherals_read` 支持 `partial: true` 返回统一 `{ status: "ok" | "partial" | "error", succeeded, failed, failedIndices }`。写入路径失败时错误携带精确 `stage`（`"plan"` / `"authorize"` / `"execute"` / `"verify"`）。

结果包含访问模式和代次。写入保留 `previous`、`written`、`readBack` 和 `verified`，并通过 `verification` 标记 `matched`、`different` 或 `unavailable`。在独立采样或调试运行中，写入完成但回读不同或不可用时返回 `verified: false`。这个状态仅表示未验证。暂停 DAP 保持严格读回校验。超时或目标变化报告已经完成或尝试的项，以及无法确认的结果。禁止自动重发失败或未验证的写入。

所有写入和读回都完成后，调试状态或 SVD 才发生变化时，结果仍为成功，并附 `stateChangedAfterWrite`。运行态事务预算为 5 秒。OpenOCD 在命令之间检查预算，单条命令另受 Tcl RPC 超时约束。probe-rs 将剩余预算传给 helper RPC。

## 验证边界

软件测试（`test/svd-manager.test.js`、`test/svd-peripheral.test.js`、`test/peripheral-live-access.test.js`）通过模拟的 OpenOCD、DAP 和 probe-rs 端点及真实 Worker RPC 覆盖三种访问状态、宽度、非交互 SVD 下载、授权失效、读回差异、部分失败和过期代次。

Windows 下 APM32F407 与 J-Link/WinUSB 的 32 位访问覆盖独立采样、调试运行和暂停 DAP，以及经单独授权的同值写入。STM32C593RGT6 与 WCH-Link 验证 probe-rs 独立采样中的 32 位寄存器读取。环境与历次结果保存在本地 `docs/records/`。其他宽度、探针、系统和板卡按 [HIL 流程](../../test/hil/README.md)分别验收。
