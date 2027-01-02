# 文档导航

本目录面向贡献者与编码代理，提供 EmberProbe 全部文档的索引。用户手册在 [`docs/guide/`](../guide/getting-started.md)，架构与设计文档在 [`docs/design/`](../design/hardware-backends.md)，本地历史验收证据保存在 Git 忽略的 `docs/records/`。

## 贡献与开发流程（`docs/development/`）

| 文档 | 主题 |
| --- | --- |
| [后端开发指南](backend-development.md) | 接入新硬件后端（SPI 契约、无线/串口链路、原生 FFI/子进程、契约测试与 AST 隔离门禁） |
| [CLion 开发与验证](clion.md) | CLion 2026.1+ 插件构建、平台变体打包、验证与信任/CMake 构建边界（另见 [`clion/README.md`](../../clion/README.md)） |
| [MCP harness 实机验收](mcp-harness-acceptance.md) | 真实 MCP 客户端与实板分阶段验收流程与回报模板 |
| [采样与波形验证流程](sampling-validation.md) | Tcl 无回显、波形历史/FFT/MCP 基准与实板对照脚本 |
| [界面文案规范](ui-copy.md) | 扩展界面与提示文案编写准则 |
| [官网开发与发布](website.md) | 产品官网构建、字体子集、静态媒体与 GitHub Pages 部署 |
| [发布指南](releasing.md) | 版本同步、原生制品验证、标签触发 CI 与商店发布流程 |

## 架构与设计文档（`docs/design/`）

### 硬件、探针与烧录调试
- [硬件与目标访问后端架构设计](../design/hardware-backends.md) — 四层解耦架构、能力分面 SPI、Near-DAP/XR-DAP/probe-rs/OpenOCD/外部 GDB 契约与隔离门禁
- [探针选择与连接设计](../design/probe-selection.md) — 探针优先级、目标芯片校验与 `rebindTarget`、J-Link 驱动切换、TCP/Near-DAP 与连接身份
- [内置 OpenOCD 构建设计](../design/openocd-build.md) — 三平台随包 OpenOCD 补丁、离线构建、DAPP v1 与目标脚本覆盖（另见 [`native/openocd/README.md`](../../native/openocd/README.md)）
- [烧录与调试启动设计](../design/flash-and-debug.md) — OpenOCD/probe-rs 烧录、烧录时钟、烧录前 CMake/Make 构建、GDB 预热与 Bootloader/多镜像 `.stldr` 部署
- [调试会话设计](../design/debug-sessions.md) — 多后端调试路由、GDB 控制台、暂停态故障诊断、数据断点、RTOS 感知、FreeRTOS 快照、共享多核组与外部 GDB
- [调试功能与芯片支持矩阵](../design/debug-compatibility.md) — OpenOCD 与 probe-rs 总表及分系列明细（[OpenOCD](../design/debug-openocd.md)、[probe-rs](../design/debug-probe-rs.md)）
- [芯片兼容性架构与分阶段重构方案](../design/target-compatibility.md) — 芯片兼容基线与演进方案

### 采样、变量、外设与 RTT
- [采样链路设计](../design/sampling-pipeline.md) — scatter 读取、XR-DAP/Near-DAP 硬件采样、OpenOCD 限速/不限速、自适应时钟与宿主流控
- [probe-rs 原生采样](../design/native-sampling.md) — Rust helper IPC 协议、随附目标/算法与只读实板测量
- [波形历史与归档设计](../design/chart-history.md) — 消费者分层、`EPSA` 二进制归档、完整会话 LOD 视口、FFT 频谱管线与 Agent 索引历史查询
- [变量身份与来源分类设计](../design/variable-identity.md) — 同名变量身份、跨 CU 类型比较、来源分类、共享 Rust/WASM ELF/DWARF 后端与双口径内存占用分析
- [变量显示设计](../design/variable-display.md) — 默认成员视图、指针符号注解与展开、C++ 引用、`std::array` 运行时语义路径与枚举
- [动态成员写入](../design/dynamic-variable-writes.md) — 指针/STL 动态标量定位、权限范围、描述快照复核与写入执行
- [外设寄存器访问设计](../design/peripheral-access.md) — SVD 生命周期与非交互下载、访问宽度、位域写约束与并发读回
- [RTT 设计](../design/rtt.md) — OpenOCD/probe-rs/XR-DAP RTT 传输、控制块定位、描述符占用/模式覆盖、`defmt` 解码、xterm 终端面板与 Agent 边界
- [Webview 界面设计](../design/webview-ui.md) — 四个控制器路由表、侧栏/波形模块结构、面板持久化、视口交互、缩放与背景图标

### Agent、MCP 与 CubeMX
- [MCP 服务器设计](../design/mcp-server.md) — MCP 注册与客户端配置、工作区定位、40 工具面、确认与长任务取消、归档批读与分页诊断
- [Agent 授权与本地信任边界](../design/agent-trust-boundaries.md) — `AgentAuthorizationPolicy`、单次核验 vs 24 小时记忆、配置键权限分层、固件一致性与本地发现边界
- [CubeMX 代码生成设计](../design/cubemx-pipeline.md) — `.ioc` / `.ioc2` 发现、固件包校验、暂存/基线漂移/备份与 CubeMX2 CLI 隔离

## 用户指南（`docs/guide/`，固定 ≤ 7 页中文平铺）

- [快速上手与探针配置](../guide/getting-started.md)
- [烧录、调试与 RTT 日志](../guide/flash-debug.md)
- [变量与采样](../guide/variables.md)
- [波形窗口与频谱分析](../guide/waveform.md)
- [外设寄存器](../guide/peripherals.md)
- [Agent、MCP 与 CubeMX](../guide/agent.md)
- [设置与界面](../guide/settings.md)
