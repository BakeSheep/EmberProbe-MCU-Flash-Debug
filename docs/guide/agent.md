# Agent

让 Agent 操作硬件：权限与确认、MCP 服务器和 CubeMX 代码生成。

## Agent 权限

Agent 读取芯片信息、变量和外设不需要逐次确认。烧录、写入和代码生成默认都要在 Agent 对话中由你确认，VS Code 不会再弹第二个确认框。

### 开启 Agent 访问

侧栏的“Agent 配置”卡片集中管理 Agent 开关：

- **工作区 Agent 访问**：首项常驻开关，控制当前工作区是否允许 Agent 连接。
- **MCP 服务器**：逐个客户端安装、升级或移除，也可检测服务器连通性，见 [MCP 服务器](#mcp-服务器)。
- **完全允许 Agent 操作**：免去操作确认，见[下文](#完全允许-agent-操作)。

Agent 访问按工作区开启，工作区必须受信任。在侧栏“Agent 配置”中打开“工作区 Agent 访问”开关，或运行命令 `EmberProbe: 为此工作区启用 Agent 访问`。未打开工作区或工作区不受信任时，开关不可用。停用后 Agent 无法连接这个工作区，优先于其他条件。

在 VS Code 中接受 EmberProbe MCP 服务器的信任提示，也可为当前窗口启用连接。

### 哪些操作要确认

| 操作                | 确认方式 | 可以记住 24 小时 |
| ------------------- | -------- | ---------------- |
| 烧录固件            | 对话确认 | 可以             |
| 修改变量            | 对话确认 | 可以             |
| CubeMX 生成         | 对话确认 | 可以             |
| 向固件发送 RTT 输入 | 对话确认 | 可以             |
| Flash 校验          | 对话确认 | 不可以           |
| 修改外设寄存器      | 对话确认 | 不可以           |

确认时，Agent 会给出具体计划，比如固件路径和哈希、探针、写入的名称和新值。回答后才执行。

**只有你在确认时明确要求，才会记住 24 小时**，让 Agent 烧录并不等于同意记住。

记住的范围：

- **烧录**：同一 ELF 路径、目标、探针、传输方式、速度和 OpenOCD。重新编译同一路径的固件不需要再确认，结果里仍会报告实际写入的哈希。
- **修改变量**：同一 ELF 内容和连接。ELF 与目标固件不一致时不生效。
- **CubeMX**：同一工程和工具。
- **RTT 输入**：同一 RTT 通道、同一 ELF 内容、探针和目标。重新编译固件后需要再次确认；读不到 ELF 时只能单次确认。

没有可靠序列号的探针每次都要确认。

要清除已记住的权限，让 Agent 调用 `workspace_config` 并传入 `resetPermissions`（例如 `["flash", "variables"]` 或 `["all"]`）。

### 完全允许 Agent 操作

默认关闭，只保存在当前工作区，只能在侧栏开启，Agent 不能自己打开。需要受信任的工作区，开启时同时启用 Agent 访问。关闭后恢复逐次确认，Agent 连接和已有的授权保留，已开始的操作不会取消。

开启后，烧录、Flash 校验、修改变量和外设寄存器、RTT 输入、CubeMX 生成与工程初始化、敏感设置更新以及工程构建均不再逐次确认或弹窗。

仍然保留的检查：

- 探针独占、目标和连接身份、文件路径、调试会话状态。
- 外设副作用限制和写入后的回读。
- 无法确认唯一连接的无序列号探针仍会被拦截，且无序列号探针不会写入 24 小时持久授权。
- ELF 与已烧录固件不一致时，修改变量仍要确认。
- MCP 客户端自己的工具审批继续生效。

### 离线预览部署

在受信任的工作区，可以让 Agent 用 `flash_plan`（传入 `profile` 或 `scope`）预览多镜像方案。省略方案 ID 时使用当前选择，也可以指定另一个 ID 单独预览。默认范围包含应用和附加镜像，选择全部时还会包含已配置的 Bootloader 镜像。预览列出文件摘要、加载范围、保护区和片外擦除范围，不切换方案、不连接探针，也不会授权烧录。实际芯片的容量和扇区仍由烧录后端检查。

### 固件一致性

Agent 读取、采样和写入时，结果会报告目标固件是否与配置的 ELF 一致：`match`、`mismatch` 或 `unknown`。其他工具烧录的固件观察不到，所以 `unknown` 和旧记录都只能作为参考。

多镜像托管调试暂停后，可用 `workspace_status`（`sections: ["debug"]`）查看本次暂停的运行固件比对结果。比对未完成或读取不完整时显示 `unknown`。运行字节不匹配或尚未确认时，Agent 写变量需要单次确认。

### 选择调试器

连接多台 USB 调试器时，让 Agent 用 `probe_list` 列出设备，再用 `probe_select` 选择你指定的设备。选择会同步到工作区侧栏，并用于后续连接。切换前需要结束占用探针的调试或采样会话。如果芯片休眠或更换板卡后遇到目标不匹配，可在确认恢复后调用 `probe_select` 并传入 `rebindTarget: true` 重新核验。已有多个调试会话时，可用 `workspace_status`（`sections: ["debug"]`）查看会话，再用 `workspace_config`（`debugSession`）选择要操作的会话。

### 清理旧版 Agent Skills

升级后，如果检测到工作区中仍有 EmberProbe 安装的 Agent Skills，侧栏会显示清理提示卡片。点击「删除」，核对列出的文件和目录后确认。Agent 功能现通过 MCP 工具提供。

### 能防什么，不能防什么

变量写入支持带类型的动态标量成员，例如 `motor->motor_controller.speed_PID.Kp`、`head->next->gain` 和受支持容器的 `values[2]`，无需先手动采样。每次请求重新定位；确认期间对象地址或容器描述发生变化时，需要重新确认。指针本身、只读成员、map 的键、set 元素和容器内部数据不能写入。侧栏也可在查看列表中右键选择已读到有效值的标量成员，加入写入列表后调节。

调参期间固件必须保持对象有效。指针检查不能保证对象未被释放后在同一地址复用；无法保证时应暂停相关执行源，或让固件接收并应用参数。写入失败后先读取当前值，不要自动重试或回滚；多个参数也不会同时原子生效。

确认机制保证 Agent 执行的就是它展示的计划，计划变化后确认失效。但它有边界：

- EmberProbe 无法证明确认确实来自人。Agent 或客户端可以被配置成自动应答。
- 同一系统账户下运行的程序不被隔离。这里不是沙箱。

## MCP 服务器

EmberProbe 随扩展提供 MCP 服务器，让支持 MCP 的 Agent 客户端直接调用烧录、变量、调试、外设和 CubeMX 工具。

所有客户端都需要保持 EmberProbe 窗口运行，并为该工作区[开启 Agent 访问](#开启-agent-访问)。

### 安装

在 VS Code 中使用 GitHub Copilot 或在 Cursor 中使用时，扩展自动提供服务器，无需安装。

其他客户端在侧栏“Agent 配置”的 **MCP 服务器** 区域安装：

| 状态     | 含义                  | 操作       |
| -------- | --------------------- | ---------- |
| 未安装   | 配置中没有 EmberProbe | 安装       |
| 已安装   | 配置是最新的          | 移除       |
| 可升级   | 启动路径或超时已过期  | 升级、移除 |
| 无法读取 | 配置文件损坏或过大    | 复制配置   |
| 手动配置 | 配置路径未知          | 复制配置   |
| 默认安装 | 由 VS Code 直接提供   | 无         |

安装后在客户端刷新或重启。安装只写用户级配置，保留其他服务器和设置，所有工程共用一份，切换工程不用重装。悬停状态可以看到目标文件。

同时用多个编辑器时，配置里的启动路径属于最后安装它的编辑器，另一个编辑器显示“可升级”是正常的，不用操作。

### 支持的客户端

| 客户端                 | 配置位置                                                                                                         |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Claude Code            | `~/.claude.json`，支持 `CLAUDE_CONFIG_DIR`                                                                       |
| Codex                  | `$CODEX_HOME/config.toml`，默认 `~/.codex/config.toml`                                                           |
| Gemini CLI             | `~/.gemini/settings.json`                                                                                        |
| Grok Build             | `~/.grok/config.toml`                                                                                            |
| OpenCode               | `opencode.jsonc` 或 `opencode.json`，遵循 `OPENCODE_CONFIG` 和 `XDG_CONFIG_HOME`                                 |
| Cursor                 | 自动注册，或使用安装链接                                                                                         |
| Antigravity            | `~/.gemini/config/mcp_config.json`                                                                               |
| GitHub Copilot CLI     | `$COPILOT_HOME/mcp-config.json`，默认 `~/.copilot/mcp-config.json`                                               |
| DeepSeek Harness (DSH) | `$DSH_HOME/profiles/<profile>/cordis.patch.yml`，默认 `~/.dsh`                                                   |
| Kimi Code              | `$KIMI_CODE_HOME/mcp.json`，默认 `~/.kimi-code/mcp.json`                                                         |
| MiniMax Code           | `~/.minimax/mcp.json`，支持 `MINIMAX_DATA_DIR` / `MAVIS_DATA_DIR`                                                |
| WorkBuddy              | `~/.workbuddy/mcp.json`（及国际版 `~/.workbuddy-ai/mcp.json`），支持 `WORKBUDDY_CONFIG_DIR` / `WORKBUDDY_AI_CONFIG_DIR` |
| CodeBuddy CLI          | `~/.codebuddy/.mcp.json`（已有 `mcp.json` 或 `~/.codebuddy.json` 时沿用），支持 `CODEBUDDY_CONFIG_DIR`          |
| Hermes Agent           | `~/.hermes/config.yaml`（Windows 为 `%LOCALAPPDATA%\hermes\config.yaml`），支持 `HERMES_HOME`                    |
| Pi                     | `~/.pi/agent/mcp.json`，支持 `PI_CODING_AGENT_DIR`                                                               |
| Oh My Pi               | `~/.omp/agent/mcp.json`，支持 `OMP_PROFILE` / `PI_PROFILE`、`PI_CONFIG_DIR` 和 `PI_CODING_AGENT_DIR`             |
| ZCode                  | `~/.zcode/cli/config.json`                                                                                       |
| Qoder CLI              | `~/.qoder/settings.json` 或国内版 `~/.qoder-cn/settings.json`，支持 `QODER_CONFIG_DIR` / `QODERCN_CONFIG_DIR`    |
| 其他客户端             | 复制通用 JSON，自行合并                                                                                          |

也可以运行命令 `EmberProbe: 安装 MCP 服务器到客户端`，在对话框中预览配置，或使用客户端 CLI、复制配置。

客户端的具体用法：

- **Antigravity**：安装后在客户端刷新 MCP 服务器，可在 **MCP Servers → Manage MCP Servers → View raw config** 查看结果。
- **DSH**：安装后重启相应 profile，例如 `dsh web`。自动写入失败时，把复制的内容保存为 `emberprobe.cordis.yml`，运行 `dsh web --patch "/absolute/path/emberprobe.cordis.yml"`。这是 YAML patch，不能粘贴到 `mcpServers` JSON 中。DSH 不支持 MCP prompts，直接使用工具即可。
- **WorkBuddy**：安装后打开 WorkBuddy 的 **专家 · 技能 · 连接器**，找到 EmberProbe 并按提示信任、启用。配置未出现时重新打开 WorkBuddy。

### 检测连通性

展开侧栏 **Agent 配置**，点击 **MCP 服务器** 右侧的刷新图标。检测会启动本地 EmberProbe MCP 服务器并读取工具列表。刷新会展开 MCP 服务器区域，区内的提示卡片会显示工具数量，或说明启动、读取工具列表与超时等故障。

检测无需开启工作区 Agent 访问或连接调试器。客户端加载配置和访问工程仍由客户端的连接器状态及当前工作区的 Agent 访问权限决定。

### 选择工程

单工程可以从工程目录直接调用。多窗口或任意目录下可先调用 `workspace_list` 获取稳定的 `workspaceId`，后续工具统一传入该 `workspaceId`。`workspaceId` 仅绑定目标窗口，配置、编译、切换探针或单步调试都不会让它失效。用 `workspace_status` 按需读取概览、配置、能力、权限、构建、采样、RTT 或调试状态；如果 `pending` 为真，`backend` 是当前后端，`requestedBackend` 是等待切换的后端，请等切换完成后再核对目标。

### 在空工作区或子目录初始化工程

1. 在已信任且启用 Agent 访问的 IDE 窗口中，可调用 `cubemx_init` 在工作区根目录或其空相对子目录内新建 STM32 工程，使用你在 IDE 设置中配置的 `emberprobe.cubemxPath` 或 `emberprobe.cubemx2Path`。
2. CubeMX2 传完整 MCU 订货号 `cpn`（例如 `STM32C593RET6`），复用本地安装与固件包创建工程并生成驱动。经典 CubeMX 可传 `mcu`（例如 `STM32F407VGTx`）或已核对的完整 `.ioc` 文本 `content`。初始化不会下载工具或替你接受许可。
3. 初始化结果会同时返回新建 `iocPath` 及当前工作区绑定状态；如果工作区尚未绑定到该工程，先通过 `workspace_config` 更新 `iocPath` 再继续查询或配置。
3. 生成后可直接调用 `project_build` 保存工作区文件并编译工程（已配置工程可省略 `preset`），构建失败会返回脱敏的编译器诊断尾部。
4. 用 `workspace_status`（`sections: ["discover"]`）查看候选 ELF、`.ioc`/`.ioc2` 与脚本，再用 `workspace_config` 更新绑定；用 `probe_list` 和 `probe_select` 选择调试器，用 `flash_plan` 预览，获批后调用 `flash_program` 烧录。需要不重启直接附加调试时，调用 `debug_control` 并传 `action: "attach"`。

### 读取详情和续页

- `peripherals_list` 默认每页最多 50 个寄存器。带上原筛选条件，用返回的 `nextStart` 作为下次的 `start`。需要解码位域时给 `peripherals_list` 或 `peripherals_read` 传 `includeFields: true`。
- `cubemx_query` 默认精简参数列表。修改配置前，可传 `full: true` 查看枚举和条件。`cubemx_inspect` 查询操作状态时默认给摘要，传 `summary: false` 查看完整记录。
- 如果返回 `resultCursor`，请在 10 分钟内用同一个工具续读，只传该游标和原来使用的 `workspaceId`。先取完这一批，再按 `nextStart` 翻页。续读不会重新采样或生成候选。快照可能因缓存已满而提前失效，调试继续运行后请重新检查停点。

### 读取已有采样

先用 `workspace_status`（`sections: ["charts"]`）确认面板与归档范围。已在采样时，优先调用 `chart_history_query`，无需改动监视列表或启停采样。只覆盖已归档的数据，单独的侧栏显示不会补录过去的值。没有归档记录时会返回 `HISTORY_NOT_RECORDED`，所选时段无采样点时返回 `rows: 0`。

- 最近 10 秒统计：`{"mode":"summary","variables":["speed"],"lastSeconds":10}`。
- 指定时间段原始点：`{"mode":"raw","variables":["speed","current"],"from":1700000000000,"to":1700000005000,"maxPoints":200}`。时间为毫秒或带时区的 ISO 字符串，多面板建议指定 `panelId`。
- 频谱峰值：`{"mode":"fft","variables":["speed"],"lastSeconds":2}`（仅对已打开的波形图有效）。
- 返回 `nextCursor` 时携带 `cursor` 继续翻页。需要完整文件时用 `chart_export_csv` 指定工作区内的 `outputPath`。
- 主动短采样可调用 `variables_read` 并传入 `count` 与 `intervalMs`；查看结构体或容器成员布局可调用 `variables_list` 并传入 `symbol`。

远程窗口（Remote-SSH、WSL）中的配置只适用于运行在同一远端的客户端。

### 工具

MCP 固定提供 41 个工具和 6 个工作流提示，按功能分为三类：

| 分类   | 工具                                                                                             |
| ------ | ------------------------------------------------------------------------------------------------ |
| 基础   | 工作区状态/配置/构建、探针与芯片、故障读取、ELF 分析、烧录与校验、变量读写与采样、历史与 CSV、外设、RTT |
| 调试   | 调试启停与执行控制、现场检查与断点、表达式求值、内存读取、FreeRTOS 任务                          |
| CubeMX | 工程初始化、检查与命令清单、只读查询、候选准备、代码生成、深度校验与取消                         |

另有六个工作流提示：`flash`、`fault_triage`、`variable_debug`、`rtos_inspect`、`rtt_logging`、`cubemx_generate`。

Agent 可以启动、配置、录制和停止 [RTT](flash-debug.md#rtt-日志)，通过 `rtt_read`（可选 `waitMs` 等待新日志到达）读取固件输出，并在你确认后通过 `rtt_write` 向固件发送文本或原始字节（写入结果同时返回游标便于衔接读取）。Agent 发送的文本会以 `[Agent]` 标记显示在 RTT 终端中。

探针空闲时，支持的 XR-DAP 可以直接完成临时变量读写。写入仍需沿用现有确认，部分失败会报告各变量的写入状态。仅通过串口连接探针时，发出确认后会保留连接直到确认完成、过期或停止采样。

MCP 还可以[调整采样设置、管理波形窗口的观察列表和历史](variables.md#实时采样与历史)，以及[选择 RTT 采集通道和录制日志](flash-debug.md#时间戳和日志文件)。

### 工程与探针发现

- 用 `workspace_status`（`sections: ["discover"]`）预览推荐 ELF、CubeMX 工程文件和 OpenOCD 脚本，用 `sections: ["backend"]` 检查后端环境。需要采用推荐值时调用 `workspace_config`。
- 先用 `probe_list` 查看探针；需要读取芯片身份时传入 `scanTargets: true`（可指定 `deviceId`）。选定探针用 `probe_select`，切换或安装驱动在侧栏操作。

### SVD 与内存分析

- `svd_list` 返回工作区当前 SVD 绑定和兼容的库条目，使用 `workspace_config` 的 `svdHash` 绑定或清除，或用 `svd` 导入工作区内的 SVD。`svd_download` 自动匹配并下载官方 SVD（存在多个候选或未接受许可时会给出明确错误提示）。
- 内存分析来源可在 `workspace_status`（`sections: ["config"]`）中查看，并用 `workspace_config` 的 `memorySource` 设置 `.map` 或 `.ld`（传空字符串恢复自动发现）。`elf_analyze` 同时报告实际段占用（主占比）与地址跨度占比，单次调用可指定临时 `mapFile` 或 `linkerScript`。

### 调试与确认

Agent 也可以在内置调试器暂停时用 `debug_breakpoints` 设置、启停和删除[数据断点](flash-debug.md#数据断点查出是谁修改了变量)。这些断点与侧边栏的数据断点是同一组，可以在侧边栏中查看和删除；命中时调试状态会给出变量和新旧值。

烧录、写入、RTT 输入、CubeMX 生成与工程初始化需要确认。客户端支持时以表单询问，默认选项是拒绝；不支持时在对话中确认。见 [Agent 权限](#agent-权限)。

### 限制

- 只支持 stdio，不支持 HTTP 传输。
- 配置中的 30 分钟超时用于人工确认、烧录和 CubeMX 等长调用，不改变 EmberProbe 自身的操作预算。
- 烧录和写入收到取消请求时不会中断，结果按未知处理，应先查询状态。
- 配置安装不会启用 Agent 访问，也不授予硬件操作权限。

### 常见问题

| 现象                                   | 处理                                                                                                |
| -------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `BRIDGE_UNAVAILABLE`，提示工作区未启用 | 在侧栏启用 Agent 访问                                                                               |
| `BRIDGE_UNAVAILABLE`，没有找到窗口     | 确认 EmberProbe 窗口在运行，从工程目录启动客户端，或在启动客户端的环境中设置 `EMBERPROBE_WORKSPACE` |
| `BRIDGE_AMBIGUOUS`                     | 用 `workspace_list` 获取对应窗口的 `workspaceId` 并传入后续调用。同时指定实例与工作区时须为主文件夹 |
| 客户端无法启动服务器                   | 打开一次 EmberProbe 窗口；编辑器换过位置时在侧栏升级                                                |
| 已有同名服务器，CLI 安装失败           | 编辑已有的 `emberprobe` 条目，不要覆盖整个配置文件                                                  |
| 长操作超时                             | 检查客户端超时：Codex 用 `tool_timeout_sec`（秒），Gemini 和 OpenCode 用 `timeout`（毫秒）          |
| Cursor 中看不到服务器                  | 确认工作区受信任且已启用 Agent 访问                                                                 |
| DSH 没有出现 `mcp__emberprobe__*`      | 检查 patch 是否由该 profile 加载，查看启动日志                                                      |
| Windows 下 Codex 弹出 VS Code 报错窗口 | 安装 Node.js ≥ 18 并加入 `PATH`，重启编辑器后在侧栏为 Codex 点击“升级”                              |

## CubeMX 代码生成

让 Agent 修改 CubeMX 配置并生成代码，用的是你本机安装的 STM32CubeMX 或 STM32CubeMX2。生成前会先检查，不会静默覆盖你的改动。

### 配置工具路径

在 VS Code **用户设置**中配置，本机所有工作区共用：

| 设置                     | 工具                                                                  |
| ------------------------ | --------------------------------------------------------------------- |
| `emberprobe.cubemxPath`  | STM32CubeMX，用于 `.ioc` 工程                                         |
| `emberprobe.cubemx2Path` | STM32CubeMX2 启动器（如 `stm32cubemx2-1.1.2.exe`），用于 `.ioc2` 工程 |

留空时自动查找，找到后保存到用户设置。Agent 可以通过 `workspace_status`（`sections: ["config"]`）读取路径，并通过 `workspace_config`（`settings`）修改。默认由 VS Code 确认后保存到用户设置，开启完全允许后免弹窗保存。

CubeMX2 自动查找支持 Windows 和 Linux，macOS 暂不支持。

### 选择工程

在侧栏“其他配置”的“.ioc / .ioc2 路径”中选择工程文件。自动配置会识别这两种工程：只有一个候选工程时自动填入；存在多个工程时，点击自动配置后选择。后台自动配置保留已有的有效选择，也不会弹出选择框。工程文件决定使用哪个工具。“CubeMX / 固件包”行显示固件包名称和已安装版本。已安装版本与工程要求不匹配时，「其他配置」内的提示卡片会列出需求版本和已安装版本。在 CubeMX 中安装所需版本后，点击该行右侧的刷新图标重新检查。

传统 CubeMX 按 `.ioc` 的固件系列与版本检查本地仓库。CubeMX2 按 `.ioc2` 中声明的各个 pack 检查，支持 C5 及后续系列，分别列出工程要求和本机已安装的版本。CubeMX2 的包目录优先使用 `CMSIS_PACK_ROOT`，其次使用 Cube 用户配置的 `cmsis_pack_root`，最后使用系统默认目录。

若工程要求的版本缺失，即使安装了更新版本也会提示版本不一致。传统 CubeMX 的安装按钮请求补装工程指定的版本；CubeMX2 的按钮打开应用，请在 Pack Manager 中补装所列版本，返回后点击刷新图标重新检查。需要升级工程时，在对应 CubeMX 应用中迁移、保存并重新检查。工具版本也需与工程记录匹配。

未选择工程时，传统系列检查已安装的整包；C5 等 CubeMX2 系列检查 DFP 和 HAL 包。H7 等同时存在两种工具体系的系列，应选择工程文件来确定使用哪一种。CubeMX2 的本地开发包、条件包或暂不支持的版本表达式会提示在 CubeMX2 中确认。

### 生成流程

1. 让 Agent 提出修改。这一步只在临时副本上进行，不写工作区。
2. Agent 展示工程和变更，等你在对话中确认。
3. EmberProbe 重新生成当前配置和新配置两份结果，比较后再写回工程。
4. 写回前备份被修改的文件。

可以在确认时选择记住 24 小时，见 [Agent 权限](#agent-权限)。

Agent 可用的操作见 [MCP 工具](#工具)。

### 用户代码

**`.ioc` 工程**：写在 `USER CODE` 块内的代码会保留。

**`.ioc2` 工程**：生成的源文件没有 `USER CODE` 块。`main.c`、`main.h`、启动文件、链接脚本等归你所有，已存在时不会被覆盖，只在结果的 `warnings` 中列出。其他生成文件归 CubeMX2 所有，改动过会被判定为冲突。

### 处理冲突

`CUBEMX_BASELINE_DRIFT` 表示工程里的生成文件被改过，与工具重新生成的结果不一致。查看错误中的 `details.changes`，并对比 `details.baselineOutput` 下工具重新生成的版本。

常见情况：在 `cmake/stm32cubemx/CMakeLists.txt` 里手动加了源文件，而这个文件是生成的。把它移到你自己的顶层 CMake 文件：

```cmake
target_sources(${CMAKE_PROJECT_NAME} PRIVATE
    Core/Src/stress_test.c
)
```

确认后删除生成列表中手动加的条目，再重新准备。EmberProbe 不会替你移动或丢弃这些修改。

### CubeMX2 的要求

- 必须安装工程记录的 CubeMX2 版本（`mx2Version`）。EmberProbe 不迁移工程。
- 所需的 pack 要在 CubeMX2 界面中安装，EmberProbe 不下载。缺少时报 `CUBEMX2_PACK_MISSING`。
- 不能通过 Agent 新建或删除工程、安装 pack、启用中间件组件。
- 目前只在 Windows 上验证过，尚未提供侧栏配置界面。

### 限制

- 生成成功不代表能编译，也不代表硬件上能跑。
- 工程目录内的符号链接如果涉及 CubeMX 的输入或输出，生成会被拒绝。
- 每次操作的日志和备份保存在扩展存储中，结果的 `diagnosticsPath` 给出位置。

### 常见问题

**写回中断，结果显示 `recoveryRequired`**：备份在 `diagnosticsPath` 的 `backup/` 下，可用它恢复。

**`CUBEMX_EXIT_UNCONFIRMED` 或 `CUBEMX2_EXIT_UNCONFIRMED`** 表示尚未确认工具已退出。独立初始化时，请保留提示中的临时目录，等工具退出并完成清理后再重试。通过 IDE 运行经典 CubeMX 时，可用 `cubemx.cancel` 重试结束进程。

**`CUBEMX2_VERSION_MISMATCH`**：安装工程记录的 CubeMX2 版本。

## 相关文档

- [Agent 信任边界（英文）](../design/agent-trust-boundaries.md)
- [MCP 服务器设计](../design/mcp-server.md)
- [CubeMX 生成设计（英文）](../design/cubemx-pipeline.md)
