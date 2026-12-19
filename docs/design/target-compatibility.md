# 芯片兼容性架构与分阶段重构方案

**设计提案，基线为 `42f71b7`。** 下文提议的目录、接口与策略尚未实现。现行行为见[硬件后端](hardware-backends.md)、[内置 OpenOCD](openocd-build.md)和[原生采样与烧录](native-sampling.md)。

建议先统一器件数据和能力判断，保留当前默认后端及所有显式选择。第一批用 GD32 验证新增料号的成本，用 STM32C5 验证加载器与探针限制。后续按需求接入厂商工具或批量导入器。一次只迁移一个系列或一项能力，每个阶段都能独立发布。

接入新芯片先看[改动范围](#先决定一次适配需要改什么)，安排开发看[阶段与依赖](#分阶段实施)，评估投入看[维护指标](#每次适配复盘)。

## 先决定一次适配需要改什么

| 新需求 | 最小改动 | 何时需要更多工作 |
| --- | --- | --- |
| 已有器件增加封装或订货号 | 给标准料号增加有来源的别名和测试样本 | 后缀会改变内核、容量、布局或安全配置时另建变体 |
| 同系列增加容量 | 复用身份校验、布局模板与现有算法，补容量和后端映射 | Bank 边界、扇区、保护位或控制器变更时单独审查 |
| 新系列沿用现有内核与烧录算法 | 增加器件族、只读身份检查和运行时绑定 | 硬件行为有差异时，只扩展对应策略并补反例 |
| 厂商换了 OpenOCD 版本或脚本目录 | 复核工具清单、配置入口和命令契约 | 语义变更才新增命令适配代码 |
| 厂商只提供 GDB Server 或烧录 CLI | 复用外部附加，或只实现烧录分面 | 独立连接协议、设备发现或进程所有权才考虑新增后端 |
| 新 CPU 架构 | 先接入工具链和只读调试，逐项证明其余能力 | 位宽、字节序、ABI、地址语义变化需要独立设计 |

**维护目标**是让普通料号变更只涉及一处人工维护的器件数据和对应测试。打包、生成及验证可以触及多个产物。修改同系列料号时若还需要改 Webview、Agent 路由、Worker 或后端路由器，应先找出哪条硬件规则泄漏到了这些层。

## 现状与首批样本

把 [原生烧录表](../../src/hardware/native-flash-targets.json) 的标准料号逐个传给 [`targetFromText`](../../src/hardware/targetDetection.js)，再检查同名脚本是否同时存在于 Windows x64 和 Linux x64 两个随包归档。另以同样方法比较别名和标准名。[复算方法](#复算目录基线)只读取仓库文件。

| 基线 | 结果 | 对设计的约束 |
| --- | --- | --- |
| 原生表 | 62 条记录，25 种 `profile`，18 个算法名，438 个不同标准料号 | 复用现有表。该表只是 probe-rs 完整目录的一个子集 |
| 两平台均找到对应脚本 | 408 个标准料号 | 只证明脚本存在，不能推导实板、探针或具体功能可用 |
| 未自动匹配 | `gd32f10x_dual` 24 个，`gd32f30x` 和 `gd32f3x0` 各 3 个 | 优先给出已有原生候选和限制，保留有意留空的 OpenOCD 映射 |
| 525 个表内别名 | 22 个别名没有匹配、标准名有匹配。其中 21 个以 `TR` 结尾，另一个是 `GD32F303VGT7` | 按明确别名表归一，逐组审核，不批量删除尾缀 |

同为 `gd32f3x0`、128 KiB 的 `GD32F350CBT6` 和 `GD32F310CBT6`，前者能匹配 `gigadevice/gd32f3x0-128.cfg`，后者在[现有测试](../../test/auto-detect.test.js)中明确要求留空。只用 `profile + 容量` 生成 OpenOCD 配置会引入错误映射。相反，`stm32c5x.cfg` 覆盖多种器件和加载器，也不能从脚本名反推出唯一料号。

## 目标架构

### 分工与数据流

保留 [BackendRegistry 和 BackendRouter](../../src/backends/index.js) 作为唯一后端注册与路由入口。新增的兼容性判断只对候选操作给出结论和依据。服务由 [composition.js](../../src/composition.js) 组装，`MainViewProvider` 只转发事件。

```mermaid
flowchart TD
    input["显式选择、工程线索、ELF"] --> match["器件候选与冲突"]
    catalog["器件目录与架构约束"] --> match
    match --> snapshot["本次请求的兼容性快照"]
    runtime["工具清单、探针与已有会话"] --> snapshot
    snapshot --> router["BackendRouter 逐个判断允许的候选分面"]
    router --> status["侧栏与 Agent 展示能力、原因和建议"]
    router --> plan["操作计划与待检查项"]
    plan --> host["宿主预检、授权、租约与实连复核"]
    host --> execute["原有执行器与会话清理"]
```

| 建议位置 | 责任 | 明确边界 |
| --- | --- | --- |
| `src/targets/catalog.js` | 索引标准料号、封装别名、系列、变体、核与内存布局引用 | 纯数据查询，不能访问 VS Code、文件系统或探针 |
| `src/targets/architectures/` | 声明核类型、字节序、指针宽度、ELF 约束、可用寄存器与工具链要求 | 型号专属地址、Flash 算法和板级复位配置单独绑定 |
| `src/targets/compatibility.js` | 用给定快照判断一项操作，返回能力状态、稳定原因和所需检查 | 同步纯函数，无进程启动、探测、配置写入或后端切换 |
| `src/services/targetCompatibilityService.js` | 聚合项目、配置与运行时快照，缓存结果并使过期计划失效 | 通过 SPI 获取后端事实，不导入具体后端的私有模块 |
| `src/backends/openocd/` 与 `src/hardware/` | 前者声明运行时能力，后者复用启动、命令、诊断与预检实现 | CLI、Worker、DAP 共用纯逻辑。只传可序列化的标识和参数，执行端从受控表选择实现 |
| `src/backends/router.js` 与现有服务 | 选主后端和叠加层、检查分面方法、绑定代次、管理会话 | 兼容性只能收窄候选能力，不能补出缺失的分面或绕过授权 |

### 数据只维护一次

1. **器件事实**按系列、具体型号、订货别名分层。系列提供默认内核和策略引用，型号选择容量与布局，别名只指向唯一标准名。核用数组表达，允许多核或可选架构。板载外部 Flash、上电和复位策略放在可选板级配置中。
2. **后端绑定**用标准料号或经过审查的型号集合关联目标脚本、原生算法和限制。优先适用明确拒绝，再查具体型号，最后查已限定范围的系列默认项。没有匹配就留空。相同优先级冲突、未知引用、循环继承和多重别名归属在构建时失败。
3. **策略实现**只注册有明确输入和失败语义的函数，如完整 PID 比较、容量读取、双 Bank 校验。数据只引用策略 ID。不要让器件包携带可执行 JS、任意 Tcl、shell 命令或可编程的寄存器写入流程。
4. **验证记录**独立于器件事实。记录功能、料号与修订、板卡、核、探针及固件、传输、平台、工具和脚本摘要、结果和证据来源。目录收录、离线通过和实板通过分别记录。证据缺失或过期时按原范围降级展示。

以 `GD32F303CG` 为例，以下是合并后的**查询结果示意**。原生表已有的容量和算法不需要再录入。`identityPolicy` 与 `layoutId` 为拟定的受控引用。

```json
{
  "deviceId": "GD32F303CG",
  "cores": [{ "id": "0", "architecture": "cortex-m4" }],
  "flashKiB": 1024,
  "layoutId": "gd32f303-dual",
  "identityPolicy": "gd32f30x_dual",
  "bindings": {
    "openocd": { "target": "gigadevice/gd32f30x-1024.cfg", "checkImageBounds": true },
    "probe-rs": { "chip": "GD32F303CG", "algorithm": "gd32f303_dual" }
  }
}
```

在首批迁移中，`native-flash-targets.json` 继续作为已登记原生型号、容量、算法和别名的唯一输入。[JS 选项](../../src/hardware/native-flash-options.js)、[Rust 校验](../../native/probe-rs/src/flash_targets.rs)及[构建脚本](../../scripts/probe-rs-targets.js)已经共用它。新增目录通过适配器读取，补充缺失的芯片事实和 OpenOCD 绑定。保留原生通用目录、自定义 YAML 和手选脚本各自的校验路径。禁止把这 438 个料号变成全局白名单。

区分原生 helper 的两条路径。[已登记型号](../../native/probe-rs/src/flash_targets.rs)能调用专门的身份校验，并检查指定算法与布局。[通用目录及自定义描述](../../native/probe-rs/src/flash.rs)按实际 NVM 区域选择算法，连接时复核 CPUID。后者不能据此宣称已验证准确料号或 UID。自定义描述与内置型号同名时也不能借用内置验证记录。

### 从线索到执行

| 时点 | 输入与输出 | 失败处理 |
| --- | --- | --- |
| 识别 | 保留用户选择、工程文件来源、精确程度、ELF 架构与候选集合 | 同优先级冲突列出候选。手选优先保留，实连冲突仍阻止操作 |
| 展示 | `status()` 消费已缓存事实，按 `HARDWARE_FEATURES` 输出 `state / reason / action` | 尚缺用户可补齐的条件用 `blocked`，实现缺失用 `unsupported` |
| 规划 | `requireOperation(feature, context)` 选定后端与分面，结合本次目标、所选核、请求类型、镜像和采样计划复算 | 先拒绝已知不可能的操作，尽量避免中断正在工作的 RTT 或采样 |
| 执行 | 沿用宿主已有授权顺序与租约。连接后核对实际设备、工具与目标，写入前完成本操作要求的全部检查 | 缺失必需证据、代次变化、身份不符或镜像越界均停止，释放须等进程或句柄确认退出 |
| 运行与退出 | 会话保存实际后端、运行时和能力。RTT 优先复用兼容会话，暂停读写绑定所选 DAP 和停止代次 | 旧会话不能因配置改回而恢复写权限。保留已验证结果，区分未提交、结果未知和复位失败 |

`available` 只表示可进入该操作的正常预检。需要租约后才能取得的证据随计划列为待检查项，避免出现“必须先连接才能点击连接”的死锁。缺少必需的离线信息则明确阻塞。硬件检查绝不能由 UI 的可用状态替代。

保持 `emberprobe.backend` 的用户选择语义。先在当前主后端与允许的叠加层内选路。其他主后端只给出带理由的建议，用户切换后重新规划。外部 GDB 只从显式附加入口使用。初期不自动组合“甲工具烧录、乙工具调试”，也不为了采样再启动一个竞争探针的进程。

### 首批接口

| 拟议接口 | 返回内容 | 维护约束 |
| --- | --- | --- |
| `catalog.match(hints)` | `kind` 为 `exact / family / ambiguous / unknown`，并附候选、原始线索及冲突 | 显式配置、工程推断与实连观测分别保存。精确工程名只能证明用户想连接的目标 |
| `compatibility.decide(feature, candidate, snapshot)` | `state`、`reason`、`action`、本次需要的 `checks` 和依赖标识 | `candidate` 来自现有路由，检查项引用宿主已登记的校验器。UI 只收到可公开的能力字段 |
| `targetCompatibilityService.snapshot(context)` | 冻结的目标、核、运行时、配置代次及会话事实 | 在调用路由前取得，避免在 `resolveCapabilities` 中反调 `router.status()`。同一次状态刷新共享快照 |

首次实现只给实际需要变化的后端增加可选的快照输入。工具扫描由现有健康检查异步更新，缓存按平台、工具与脚本身份、目标和接口配置分开。实连结果限本次连接及代次使用，不能靠版本号或路径跨会话复用。采样热路径只读会话中已确定的能力，避免每帧查目录或计算摘要。

## 分阶段实施

| 阶段 | 建议拆分 | 依赖和收益 |
| --- | --- | --- |
| [P0 器件目录](#p0-器件目录) | 基线、只读索引、GD32 切换 | 可立即开始，优先消除多份型号规则 |
| [P1 能力判断](#p1-能力判断) | 快照与对照、入口收敛、计划绑定 | 依赖 P0 的器件身份，形成首个可独立交付版本 |
| [P2 厂商运行时](#p2-厂商运行时) | 标准实现、厂商附加、按需扩展 | 依赖 P1，先解决老版本和命令差异 |
| [P3 数据导入](#p3-数据导入) | 来源锁定、差异报告、第二系列 | P0 数据结构稳定后可与 P2 独立推进 |
| [P4 跨架构](#p4-跨架构) | 隔离 Cortex-M、RV32 附加、逐项开放 | P1 先做好架构限制。依赖厂商运行时的试点还需 P2 |
| [P5 维护与分发](#p5-维护与分发) | 证据矩阵、按需分发、淘汰过渡路径 | 从 P0 开始记录证据，有明确复用需求才建设独立分发 |

### P0 器件目录

**目标**是统一器件识别。首轮保持现有执行行为。

1. **P0.1 固定基线。** 在 `test/auto-detect.test.js`、`test/probe-rs-build.test.js`、`test/openocd-target-bundle.test.js` 增加表驱动场景。分别检查标准名、封装名、容量、错误型号、两个平台脚本缺失和有意拒绝。基线数字用于比较，不能把总数写死成未来上限。
2. **P0.2 增加只读索引。** 复用 `targetDetection.js` 的工程优先级和扫描预算。让 `deviceIdentityService.js`、`autoDetect.js` 和 probe-rs 的 `discoverProject` 共享标准名与来源。原始输入保留用于诊断。SVD 的系列相似度只能辅助展示。`targetCatalog.js` 仍是备用脚本目录，当前工具的实际脚本优先。
3. **P0.3 先对照再切换。** 在测试里并行计算旧规则和新目录的选择，按系列列出差异及批准理由。用 GD32F303、GD32F3x0 验证容量分档和例外，用 GD32F10x 双 Bank 验证仅有原生候选的情况，再用 STM32C5 验证多加载器。逐组审核 22 个别名差异。缺少 OpenOCD 映射时可解释已有原生候选和它要求的 USB、SWD 与探针选择条件。
4. **P0.4 删除已迁移的重复规则。** 每个迁移过的系列只保留一个匹配来源。保留 `CACHE_KEYS.mcuCore` 的脚本语义、`probeRsChip` 的型号语义及用户自定义配置。旧工作区只有脚本时保持系列级身份，不反向猜测精确型号，也不自动改写用户设置。

**验收**要求所有原有差异有明确归类。`GD32F303CE` 走 512 KiB 单 Bank，`GD32F303CG` 走 1024 KiB 双 Bank，`GD32F103RG` 保留原生候选且不强配 OpenOCD。`GD32F310CBT6`、`APM32F003F6U7`、`CH32V103C8T6` 仍不误入相近的 Arm 脚本。用一个现有布局的新别名测试样本证明无需修改任何运行时代码。

例如，工程写的是 `GD32F103RGT6`，原生表将其映射到 `GD32F103RG` 和 `gd32f10x_dual`。当用户选择内置 OpenOCD 且没有手选脚本时，保留已识别料号，说明缺少自动映射，并列出 probe-rs 候选。用户改选后才检查原生 helper、SWD 和显式点选的 USB 探针。若用户已配置厂商脚本，先按该运行时核实，不能用内置目录的缺项否决外部配置。

**回退**按系列恢复上一个已审查映射。发生歧义的条目停止自动选择，手动配置保持原样。对照逻辑只放在测试或迁移工具中。

### P1 能力判断

**目标**是让侧栏、F5、Agent、MCP 和独立预检对同一请求给出一致判断，同时保留各入口原有授权边界。

**P1.1 建立快照与对照测试。** 在 [OpenOCD 描述符](../../src/backends/openocd/index.js) 逐步替换全量 `available`。沿用 [SPI](../../src/backends/contract.js) 的三种状态和原因字段，避免每个前端重建决策表。先让已支持组合对照现有行为，再逐项收窄明确不适用的能力。

- 在 `BackendRouter.status`、`_operation` 和 `resolveFacet` 共享同一次决策的上下文。`normalizeCapabilityEntry` 对有实现但缺少声明的分面可能默认放行，新增受限制能力必须返回明确结论。状态查询只读快照，不能为每项功能重复枚举、启动工具或连接探针。
- 按候选后端判断能力。先排除不支持当前目标的叠加层，再按原优先级仲裁。保留 `overlayTargets`、`skipBackends`、互斥和退出确认。`samplingLimits` 只合并本次可用的提供方。RTT 已借用的会话仍按实际提供方判断。
- `samplingConfiguration.js` 保留 `chip / fault` 别名投影。`samplingSessionLauncher.js`、`rttController.js`、`chipInfoService.js` 与 `faultService.js` 执行前复查。Webview 只消费状态、原因及可用动作，新增文案遵循[界面规范](../development/ui-copy.md)。

**P1.2 按操作接入。** 优先接只读路径，再接调试和写入。复用同一个纯判断函数，执行器继续对输入和响应做独立校验。

| 操作 | 关键判断及接入点 |
| --- | --- |
| 暂停读取、运行中采样、变量写入 | 分开判断。GDB 暂停读取不授予运行中读取能力。可读不代表可写。检查地址范围、宽度、对齐、核状态、读回和原有写入限制 |
| Live Watch 与 RTT | 缺少 scatter 退回原读计划。无法保证读取期间 CPU 继续运行时禁用该运行中路径。RTT 还要核对当前会话共享条件、通道和写入授权 |
| 调试附加与启动 | `debugLaunch.js` 传入 `request`、核选择、RTOS 与规范化后的镜像意图。附加、`loadFiles: []`、默认 ELF 下载和显式多镜像分开判断。空列表跳过烧录要求，启动所需复位仍要满足 |
| 侧栏下载、Agent 烧录与校验 | `flashCommand.js` 与 `agentFlashService.js` 分开处理 `flash / flashVerify` 和 `agent`。保留完整 Agent 分面契约检查。`flashVerify` 不能隐式触发擦写 |
| 托管调试下载 | `debugImages.js`、`nativeDebug.js` 与普通下载共用器件布局约束。首次擦除前验证全部镜像、偏移及实际 Bank。调试服务器已下载时避免 GDB 再下载一次 |
| 芯片信息、目标控制、故障分析 | 对应架构、身份读取策略和控制方法必须存在。自动模式的板卡记忆与烧录前必需的器件检查分别执行。显式探针不能免除后者 |

**P1.3 绑定操作身份。** `requireOperation` 保留现有 `backend / facet / generation`，追加本次操作依赖的器件变体、核、布局与策略摘要、运行时身份和必要的能力。`assertOperationCurrent` 用相同上下文复核。配置 A → B → A、工具原地替换、脚本或算法改变时废弃待执行计划。只改其他系列的描述或测试记录不应使所有授权失效。

- 在 `flashAuthorization.js`、`writeAuthorization.js` 及既有确认流程中绑定相关身份。一次性烧录确认继续绑定镜像摘要，记住的烧录授权保留现有同路径重建规则。工具和算法变化需重新授权。匿名探针与桥接端点继续按[现有信任边界](agent-trust-boundaries.md)处理。
- 保留 `ProbeCoordinator` 和[共享调试组](debug-sessions.md)的所有权。实连后独立读取必需证据，不能把计划中的目标当作读数。原生 `flash.plan → flash.attach → flash.program / flash.verify` 的一次性执行顺序不变。多核调试继续绑定会话、所选核和停止代次。
- 擦写可能已经开始时禁止切换工具或按其他配置重试。保留既有 OpenOCD 同计划内受限降速逻辑，新增运行时默认不继承该重试。结果未知时清理旧固件记录，已完成的校验与后续复位失败分开报告。退出未确认时保留租约。

**验收**覆盖相同输入下状态与执行预检一致、缺少方法、未选探针、换板、换核、旧授权重放、实际容量不符、跨 Bank 空洞、未知退出，以及 Near-DAP 桥接与 XR-DAP 叠加不越界。模拟拒绝路径应断言没有触发后续写入，已知离线拒绝也没有提前停掉可用会话。

**回退**按功能停用新提供方，保留已经生效的拒绝条件和失效标记。不能恢复全量放行、复活旧会话或沿用旧授权。

### P2 厂商运行时

**目标**是将工具版本、脚本布局和命令差异限制在 OpenOCD 实现内。首个试点选用有实际需求、可固定来源、可取得日志和测试板的一个 SDK。先支持用户已安装的副本。

**P2.1 拆出标准运行时。** 在 [`openocdLaunch.js`](../../src/hardware/openocdLaunch.js) 现有路径解析上，建立运行时清单。记录发行版标识、平台、可执行文件、脚本根、依赖及加载器摘要、受控命令实现 ID、支持的接口与已知缺陷。工作区只能引用已登记配置或沿用受信任的显式路径。内置包沿用 [构建锁与清单](openocd-build.md)。厂商工具与配套脚本一起解析，避免环境变量或工程目录覆盖。外部工具无法证明依赖闭包稳定时，不给它新增可记住的写授权。

先封装现有实现再增加差异。只在第二个实现确有需要时抽接口。

| 差异 | 首先复用 | 扩展边界 |
| --- | --- | --- |
| 安装、版本与健康状态 | `openocdChecker.js`、`openocdStatusService.js`、`hardware/openocdPolicy.js`、`hardware/flashCommon.js` | 统一返回安装状态与分项能力，插件与独立预检消费同一策略 |
| 启动参数、端口、复位和退出 | `openocdLaunch.js`、`openocdProcess.js`、`debugServerController.js` | 支持一组经审查的脚本入口和生命周期。保留路径规范化、进程退出和超时检查 |
| 内存、采样和 RTT | `tclTransport.js`、`liveWatch.js`、`memoryWrite.js`、`backends/openocd/rttTransport.js` | 只适配命令编码、响应和错误。读计划、采样预算、时钟与写事务不复制 |
| 烧录、校验与诊断 | `openocdFlash.js`、`openocdFlashExec.js`、`openocdDiagnostics.js` | 绑定镜像格式、地址、成功标记和错误阶段。普通 USB 与 `bridgedFacets.js` 共用执行器，桥接特例仍受原门禁约束 |
| GDB 命令 | `debug/session.js`、`services/debugImages.js` | 区分 RSP 附加、monitor 命令、复位和下载。禁止从器件数据或前端直接拼命令 |

**P2.2 接入一个只支持附加的组合。** 当前托管 OpenOCD 依赖 Tcl 端口和 `ManagedOpenOcdSession`，GDB 启动也有 `monitor halt` 等假设。首选复用现有 `external-gdb` 显式外部附加，保留占用保护。确有托管需求时再增加只管理 GDB 端口、进程和清理的实现，分别验证就绪、取消、异常退出、断开后目标状态。禁止伪造 Tcl 就绪或把托管进程冒充外部服务器。

**P2.3 按能力扩展。** 默认标准发行版继续应用现有 0.12.0 最低版本策略。只有已识别并通过专门契约验证的组合才能对特定功能放宽版本要求。保留已知缺陷拒绝项。同一版本号的不同构建分别判断。放宽时一起更新设置说明、诊断、预检和用户指南。

- 被动发现只用缓存或已有清单。工具检查有超时和输出上限。仅在隔离测试中对已审查脚本用 `noinit`，它不能保证任意厂商脚本无副作用。
- 命令存在、返回格式正确、访问时 CPU 无暂停是三项不同证据。连接验证走正常租约，实时读仅使用已知可安全读取的区域。禁止用试写、擦除或复位探测能力。
- 能可靠附加后再按需求添加运行中读、RTT 或烧录。厂商多镜像流程须将清单解析为已验证的镜像快照与地址，拒绝路径越界、重叠、缺少校验及未支持的加密模式。独立 CLI 只实现所需分面。

**验收**使用同版本不同命令集、旧版仅 GDB、缺脚本、缺加载器、异常响应和进程残留等样本。比较默认运行时的参数顺序、工作目录、协议和错误分类。一次工具原地更新必须使相关缓存与计划失效。

**回退**撤销指定运行时和功能的绑定。缺失时提示重新选择，不借用另一发行版的脚本，也不在操作中自动切回内置版本。

### P3 数据导入

**目标**是让新增系列的人工工作集中在审查差异和验证硬件行为。先覆盖一个重复规则多的系列，再决定是否增加导入器。

1. **P3.1 固定输入。** 沿用 `scripts/prepare-probe-rs.js`、`scripts/probe-rs-targets.js` 和 `resources/openocd-targets-manifest.json`。按需从 [DFP 的器件描述](https://open-cmsis-pack.github.io/Open-CMSIS-Pack-Spec/main/html/pdsc_family_pg.html) 提取内核、RAM、Flash、SVD 和算法引用。记录来源、版本、摘要、许可证和转换器版本。缺少分发授权的二进制仅支持本机显式引用。普通构建和测试不用联网更新目录。
2. **P3.2 生成待审差异。** 导入只产出新增、修改、删除、冲突和受影响功能列表。解析器限制文件数、解压大小、路径、递归与内存，禁用外部实体。禁止自动执行包内代码。固定顺序输出，同一输入重复生成无差异。人工修正记录上游原值、替换值、依据和撤销条件。上游原值变化时要求复审，已修复时移除补丁。
3. **P3.3 收敛消费者。** 先迁移 `chip/rules.js` 中重复的 ID、UID、容量地址和 `openocdFlash.js` 的 `requiresFlashBounds` 文件名判断。对手选脚本保留等效的反向绑定。让 `probeConnection.js`、普通下载、调试下载和桥接复用同一组声明。下沉到 Tcl 或 Rust 的写前校验仍保留，使用共享边界样本检查一致性。
4. **P3.4 验证第二系列。** 用 STM32C5 验证同一脚本按 DEV_ID 选加载器及 HLA 拒绝，用 AT32 验证完整 PID、UID 和不同控制器。每增加一个原生 `Profile` 先判断能否复用已有身份策略与布局。新增寄存器流程才增加受审查的原生实现，不能让上游包自行提升写权限。

数据应当各有一个可编辑来源。`package-variants.json` 补充原生表以外的封装，`native-flash-targets.json` 继续供 Rust 的 `include_str!` 读取。若决定更换该输入，在同一变更中切换 JS、Rust、测试夹具、`scripts/probe-rs-targets.js`、[CI 缓存键](../../.github/workflows/ci.yml)、打包和来源清单，删除旧的人工入口。生成索引只进入构建暂存区或随 JS 打包，不能再手工同步一份。

**注意构建成本。** 修改当前原生表中的别名也会改变 helper 的构建输入。第一步先消除重复人工修改，仍按 CI 重建 helper。若复盘显示纯别名更新频繁触发高成本重建，再把仅用于搜索展示的别名与原生执行输入分离。新的展示别名只能解析到 helper 已认识的唯一标准型号，不能扩大允许的算法、容量或地址范围。

**验收**用覆盖空洞、重叠、越界、扇区跨 Bank、算法歧义、丢失加载器及上游修正失效的夹具。两个后端分别解析同一批边界样本，分类应符合各自支持范围。对现有可编程组合，迁移前后的身份、算法选择、地址限制和拒绝路径必须等价。

**回退**按来源版本恢复上一次已验证的数据、脚本与工具组合。若只有个别条目有问题，先撤下相关功能绑定，保留识别和其他独立能力。

### P4 跨架构

**目标**是用一种非 Arm 目标证明新增架构不需要复制整套后端。P1 就应禁止对明确的非 Cortex-M 目标执行专属操作，P4 再完善支持。

1. **P4.1 审计默认假设。** 将 `chip/targetIdentity.js` 的 CPUID 读取、`faultInfo.js` 的 SCB、`samplingSpeed.js` 的提速基准、`openocdFlash.js` 的 SWD 验证及 `freeRtosSnapshot.js` 的栈布局放到对应架构条件下。`agentDebugInspection.js` 的可读范围、RTT 搜索、动态指针和外设访问继续使用各自的安全范围与预算。缺少安全区间时停用相应能力。
2. **P4.2 单核 RV32 试点。** 以已有识别规则的 `GD32VF103` 作为候选，先做 ELF32 小端解析、工具链选择、GDB 附加、暂停变量、断点和退出。核对 `elfFormat.js`、`targetDetection.js`、`debugToolPreflight.js`、`cortexToolchainService.js` 及调试适配器中的工具前缀和寄存器假设。工程名与 ELF 冲突时提示重新选核或镜像。
3. **P4.3 逐项验证。** 分别确认无暂停读、写后读回、Flash、复位和 RTT。每通过一项才开放相应路径。probe-rs 当前 helper 的单核 Cortex-M 限制继续生效。Xtensa、64 位 ELF、混合架构多核和新 ABI 各自立项，避免把未验证的地址截断为 32 位。

**验收**用模拟 GDB 目标和命令记录断言 RV32 路径不访问 `0xE000ED00`、SCB 或 Cortex-M 专用 RAM 范围，不注入 ARM 专用 monitor 命令。回归既有 Cortex-M 故障、采样、写入、RTOS 和多会话测试。没有对应工具链或实板时只记录已完成的验证级别。

**回退**撤下新增架构的具体能力，保留项目识别。满足条件时仍可显式使用已验证的外部附加路径，不回落到默认 Arm 操作。

### P5 维护与分发

**目标**是根据需求决定哪些组合由项目长期维护，控制运行时数量和验证矩阵。

- **P5.1 建立证据矩阵。** 从 P0 起保存测试输入和结论，按身份策略、Flash 布局、算法、运行时命令集和链路风险选择代表板。全量料号跑离线数据验证，实板优先覆盖每种有差异的擦写流程及其边界。代表板结果只能标记实际测过的组合。变更影响到某个算法、探针固件或命令实现时，列出对应的待复验项。
- **P5.2 按需分发。** 维持一个内置 OpenOCD 基线。优先复用本机已安装的厂商 SDK。只有重复安装问题显著、发布来源和许可明确且有人维护时才增加可选包。清单校验来源、平台、签名或受信渠道固定的摘要、配套脚本和最低宿主版本。并排安装、验证后切换，活跃会话使用旧目录直到退出。
- **P5.3 控制补丁。** 新需求先评估现有映射和原生算法，再评估外部附加、厂商运行时、独立烧录分面。只有明确缺少等效路径且可长期构建、分发和验证时才维护 OpenOCD C 补丁。每个补丁带来源、适用构建、负责验证的测试及上游替代条件。
- **P5.4 删除过渡逻辑。** 用户配置或协议需要迁移时，按[兼容层登记表](../../scripts/compat-layers.js)登记移除版本及代码位置。已完成系列的旧匹配器、重复表和过期诊断同时删除。正式运行时适配器按实际支持范围维护，不混入临时迁移逻辑。

**验收与回退**覆盖错误摘要、脚本混用、安装中断、旧会话仍运行、新包不兼容、包被撤下和回到上一版本。运行时切换使相关旧计划失效。安装渠道无法满足这些条件时，停留在本机显式配置。

## 验证与维护成本

### 按变更范围选检查

| 变更 | 优先验证 | 扩大验证 |
| --- | --- | --- |
| 料号、别名、布局 | `auto-detect`、`target-identity`、`probe-rs-build`、`openocd-target-bundle` | `npm run check`，涉及原生输入时再执行原生检查 |
| 路由、契约与授权 | `hardware-backends`、`backend-isolation-guard`、`flash-safety`、`flash-workspace-permission`、`write-authorization`、`probe-coordinator` | `npm run check`、`npm run quality`、`npm run bundle`、相关 `npm run test:e2e` |
| OpenOCD 与桥接 | `openocd-compatibility`、`openocd-entrypoints`、`flash-image-bounds`、`sampling-scatter`、`near-dap-backend` | 共用契约检查，运行时变更追加 `npm run check:openocd-bundle` |
| 原生算法或 helper | 原生表一致性、算法覆盖、`flash.plan` 与实连复核 | `npm run test:probe-rs`，按 CI 构建和校验各平台 helper |
| 调试、架构或镜像 | `debug-tool-preflight`、`debug-session-routing`、`debug-session-bridge` | 共用契约检查，按 CI 环境执行相关 `test/gdb/` 入口。RV32 另补对应工具链与夹具 |

表中短名对应 `test/<名称>.test.js`。沿用 [scenario](../../test/helpers/scenario.js)、[后端契约套件](../../test/helpers/backend-contract-suite.js)、[模拟 OpenOCD](../../test/helpers/fake-openocd-server.js) 与注入时钟。新模块测试登记在 [test-groups.js](../../scripts/test-groups.js)。普通测试不要求本机 OpenOCD 或硬件。准备 PR 或发布前按仓库约定完成全套检查，包括 `npm run check:release`。

实板验证独立遵循 [HIL 流程](../../test/hil/README.md)，只在明确授权的专用板上执行。分别记录连接及退出、无暂停读取、写后校验、跨 Bank 边界、复位状态和失败清理。详细环境与结果追加到本地 `docs/records/` 同主题记录，公开兼容性结论仅保留可核查的范围。

### 每次适配复盘

| 指标 | 统计口径与建议目标 |
| --- | --- |
| 人工改动面 | 同布局增加订货号，目标为 1 处数据、0 处运行时代码。测试和自动产物单独计数 |
| 重复实现 | 新增同命令集的厂商构建，目标为 0 个新后端、0 套复制的采样或调试流程 |
| 适配耗时 | 分开记录数据准备、实现、离线验证、实板验证的人时。以首批 GD32 变更为基线，按同类需求比较 |
| 兼容性回归 | 逐项列出旧可用路径丢失、原拒绝路径被放行、别名冲突和授权身份变化。未解释的差异不进入默认路径 |
| 长期负担 | 每次上游升级记录需重做的补丁数、需要复验的组合和新增分发体积。复用已有工具能满足需求时暂停扩大发行包 |

第一批建议只排 **P0 和 P1**。完成后应能用一处数据增加同布局料号，解释某颗芯片为何只能选特定路径，并能证明既有下载、调试和授权没有因目录合并被放宽。后续以真实需求决定先做厂商运行时还是批量导入。

## 复算目录基线

在仓库根目录使用 Node.js 24 和仓库锁定依赖运行。脚本使用两个归档的清单路径，不解压到工作区，也不运行 OpenOCD。输入限于原生表和单段文本匹配，不覆盖工程扫描优先级、手选脚本、外部 SDK 或完整 probe-rs 目录。

```bash
node <<'NODE'
const { inspectArchive } = require("./scripts/openocd-bundle");
const { archives } = require("./resources/openocd-targets-manifest.json");
const { targetFromText } = require("./src/hardware/targetDetection");
const rows = require("./src/hardware/native-flash-targets.json");

(async () => {
    const targets = await Promise.all(archives.map(async ({ file, scriptsRoot }) => {
        const prefix = scriptsRoot + "/target/";
        const entries = await inspectArchive("resources/" + file);
        return new Set(entries.filter(e => e.path.startsWith(prefix)).map(e => e.path.slice(prefix.length)));
    }));
    const chips = [...new Set(rows.flatMap(r => r.chips))];
    const aliases = rows.flatMap(r => Object.entries(r.aliases || {}));
    const missing = chips.filter(chip => !targetFromText(chip));
    const absent = chips.filter(chip => {
        const cfg = targetFromText(chip);
        return cfg && !targets.every(set => set.has(cfg));
    });
    const delta = aliases.filter(([name, chip]) => targetFromText(name) !== targetFromText(chip));
    console.log({
        platforms: archives.map(a => a.platform), rows: rows.length,
        profiles: new Set(rows.map(r => r.profile)).size, algorithms: new Set(rows.map(r => r.algorithm)).size,
        chips: chips.length, matched: chips.length - missing.length - absent.length, missing, absent,
        aliases: aliases.length, aliasDifferences: delta.length, delta
    });
})();
NODE
```
