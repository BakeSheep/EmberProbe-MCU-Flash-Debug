# 变量身份与来源分类设计

用户行为见[同名变量](../guide/variables.md#同名变量)和[变量来源筛选](../guide/variables.md#变量来源筛选)。

## 同名变量的身份

不同源文件中的 C `static` 或 C++ 匿名命名空间变量可以合法同名。EmberProbe 保留每个变量，并按编译单元给出唯一身份；正常加载 ELF 时不会因此显示警告。

ELF 缺少可读调试名称时保留链接符号名，不猜测变量身份。内部观察项、采样和写入保存完整的符号身份。Agent 读写对有歧义的裸名返回 `VARIABLE_AMBIGUOUS` 及结构化候选，必须明确指定目标；界面不会自动改选另一份变量。Escape、编辑输入或重新加载 ELF 会取消旧请求，迟到的响应不会添加变量。

真实的 ELF/DWARF 解析错误、预算超限和无法唯一确认的身份仍保留诊断。显式同名诊断和歧义说明优先使用已解析的可读名称，结构化候选保留链接符号身份供程序调用。

ELF/DWARF 诊断说明随界面所选语言显示为中文或英文，切换语言时已有提示会立即更新。诊断代码、文件名、路径和数值保留原值。原始解析消息继续保存在日志与接口结果中；现有诊断位置和显示时机不变。

## 跨编译单元的类型比较

同一变量的多份 DWARF 描述，以及用于补全前置声明的多份定义，复用同一比较器。对于不同编译单元中完整、非局部且限定名相同的模板特化，允许一侧省略整组模板参数记录。两侧均提供记录时，实参类型、值及参数包仍参与比较。成员、基类、偏移、位域、数组维度和枚举项始终参与布局校验。

候选组发生省略匹配时，两两验证以保留对真实冲突的拒绝，并优先选择模板记录更完整的候选。达到比较预算时保持歧义或声明回退。运行时容器仍缺少必要实参时，标记该分支不可用，外层已验证成员仍可读取。

通过类型图等价校验后，仍需比较候选布局。截断成员和数组元素的展开引用指向各自编译单元内的类型记录。比较时只对齐双方都存在的引用，保留引用是否存在、截断原因及其他布局字段的比较。实际展开沿用所选布局的原始引用。

分离式 DWARF 初次加载时，符号流只携带主 ELF 的哈希。确定 `.dwo` 文件的哈希或缺失状态后，宿主向侧栏和波形窗口重新发送带完整版本的快照。布局请求仍须匹配当前版本和加载世代。

复用分离式 DWARF 缓存时，按原始候选路径重新检查文件身份，以便识别构建目录的符号链接是否指向了新位置。读取期间被替换的 `.dwo` 需要在下一次加载时重新解析，避免一直沿用缺少布局的结果。

## 来源分类依据

分类在扩展侧完成（`src/variableOrigin.js`），每个符号得到 `origin`：`user`、`vendor`、`rtos`、`middleware` 或 `runtime`。依据按优先级排列：

1. **源文件路径**：DWARF 编译单元的 `DW_AT_name`（相对路径与 `DW_AT_comp_dir` 拼接）。路径按目录段匹配，项目所在目录名不会误判。
   - `runtime`：`newlib`、`libgcc`、`libstdc++`、`picolibc`、`arm-none-eabi` 以及 `riscv32-unknown-elf/lib`、`xtensa-esp32s3-elf/include` 等工具链目录。RISC-V 和 Xtensa 需要匹配工具链目标名和其下的库、头文件或 sysroot 目录，项目名中的架构前缀不能单独决定变量来源。
   - `rtos`：`FreeRTOS`、`CMSIS_RTOS(_V2)`、`ThreadX`/`AZURE_RTOS`、`RT-Thread`、`uC/OS`、`Zephyr`、`RTX` 目录及 `cmsis_os*.c`。
   - `middleware`：`Middlewares`、`Third_Party`、`USB_DEVICE`/`USB_HOST`、`FATFS`、`LWIP`、`SEGGER`、`TouchGFX`、`LVGL`、`TinyUSB` 等。
   - `vendor`：`CMSIS`、`*_HAL_Driver`、`*_StdPeriph_Driver`、`nrfx`、`mcux-sdk` 与 `esp-idf/components` 官方组件目录，以及只含生成对象或厂商启动/外设驱动的文件：`stm32*_hal*.c`、`stm32*_it.c`、`*_hal_msp.c`、`*_hal_timebase*.c`、`ch32v*` 外设驱动、`core_riscv.c`、`system_<厂商>*.c`、`syscalls.c`、`sysmem.c`、`fsl_*.c` 等。
2. **名称**：FreeRTOS/CMSIS-RTOS 内核对象（`pxCurrentTCB`、`ucHeap`、`Idle_Stack` 等）、HAL 全局量（`SystemCoreClock`、`uwTick` 等）、CubeMX 初始化状态（`FSMC_Initialized`、`HAL_RCC_*_CLK_ENABLED`）、C++ 编译器对象（vtable、typeinfo、guard）和 `std::`/`__gnu_cxx::` 对象。以下划线开头的全局名只在没有 DWARF 源文件时视为工具链对象。
3. **类型**：`*_HandleTypeDef`（CubeMX 外设句柄，即使定义在 `main.c` 中）和 CMSIS-RTOS 类型（`osThreadId_t`、`osThreadAttr_t` 等，CubeMX 在 `freertos.c` 中生成）。DWARF 类型尚未就绪时，按 CubeMX 句柄命名（`huart1`、`hdma_usart1_rx` 等）判断。
4. **缺少调试信息**：ELF 含 DWARF 时，没有任何 DWARF 变量记录的 C 符号来自预编译库（如 newlib）。带编号后缀的静态变量和 C++ 符号不适用此规则，因为它们的 DWARF 绑定可能缺失。

无法判断时一律视为 `user`，宁可多显示也不隐藏用户变量。

## ELF / DWARF / Intel HEX / 符号反修饰共享解析后端

ELF32 头/节表/符号表解析、DWARF v2–v5 调试信息解析与类型/复合布局/运行时布局求解、Intel HEX 烧录边界解析以及 Itanium C++ / Rust 符号反修饰均统一收口在共享纯 Rust 核心库 `native/elf-core/`（基于 `object`、`gimli`、`ihex`、`cpp_demangle`、`rustc-demangle`、`flate2` 与 `ruzstd`）。ELF32 与加载映像解析支持 32 位小端 ARM（`EM_ARM`）、RISC-V（`EM_RISCV`）和 Xtensa（`EM_XTENSA`）目标架构：

- **扩展侧（Node.js 18+）**：`native/elf-wasm/` 将 `emberprobe-elf-core` 编译为零外部导入（0 host imports）的 WebAssembly 模块，由 `scripts/build-elf-wasm.js` 与 `scripts/verify-elf-wasm.js` 产出并校验 `resources/elf-wasm/emberprobe_elf_wasm.wasm`、`manifest.json` 与 `THIRD_PARTY_NOTICES.txt`。`src/elfWasm.js` 同步按需实例化 WASM；`src/elfWorker.js` 与 `src/dwarf.js` 在 WASM 线性内存中持有有状态 DWARF 会话，按需返回变量类型摘要与单个变量的复合/运行时布局，避免向 JS 序列化整张 DIE 映射表。符号解析仅对 ARM 清除函数符号的 Thumb 最低位（保留 RISC-V 压缩指令与 Xtensa 奇数指令地址），识别 `_end.._estack`/`_eusrstack`/`__StackTop` 与 `_heap_start.._heap_end` 推导运行时堆/栈区间；DWARF 解析校验 `address_size == 4` 并支持 `DW_AT_MIPS_linkage_name` 回退。
- **原生采样/烧录侧（`native/probe-rs/`）**：通过 Cargo 路径依赖复用 `emberprobe-elf-core`（仅启用 `elf` 与 `ihex` feature），共享 Cortex-M ARM ELF32（`EM_ARM`）节/段校验、常规 RAM 内的堆区和栈顶边界校验以及 Intel HEX 严格校验规则。
- **安全预算与宿主边界**：全局 DIE（200 万）、CU（2 万）、缩写/属性、zlib/zstd 解压字节（含 RFC 8878 帧窗/内容上限预检）与单 CU 原子回滚（`DWARF_PARTIAL`）均在 Rust 内强制执行；Split DWARF `.dwo` 文件路径校验与磁盘读取保留在 JS 宿主侧（`src/dwarf/files.js`），WASM 模块本身不具备文件系统或系统调用权限。

### 解析预算和恢复

- 每个 WASM 实例的线性内存最多 512 MiB，独立于 Worker 的 V8 老生代上限。校验脚本直接检查模块的内存声明。超时或陷阱后丢弃实例，旧会话句柄不能访问新实例中编号相同的会话。只有明确的分配错误或高水位下的 `unreachable` 才按内存不足处理。越界访问保留原始陷阱。
- DWARF 默认使用 384 MiB 软预算，结合数据结构容量估算和 WASM 线性内存增长进行检查（复用已超限的常驻实例时仅允许复用已释放页，禁止继续扩张）。首轮估算包括编译单元持有的路径、成员位置表达式和为回补局部引用保留的偏移表。超限时连同字符串池一起回滚当前编译单元。回补局部引用、解析延迟字符串、构建子节点索引、归一化前向声明和生成变量记录也要计入预算。若这些阶段超限，或回补 16 轮后仍有未解析的局部引用，跨单元依赖可能使已解析的类型失效。此时保留 ELF 符号，丢弃整个类型图并以 `DWARF_PARTIAL` 报告已加载 0 个编译单元，同时保留此前已收集的非致命诊断。
- 查找 Split DWARF 伴随文件时，若未发现请求且预扫描解析的缩写表均成功并仍驻留缓存，主文件的 `.debug_info` 解析会接管这些表和已用的缩写、属性计数。表无效、超限或发生淘汰时，按编译单元顺序重新检查，确保诊断和回滚位置一致。
- 普通布局和展开请求共用 128 个在途名额。首个请求启动 15 秒计时器，只有收到在途请求的回复才能为下一项重新计时。Worker 失效即停止该批观察项的预加载和重新绑定，允许后续显式重试。临时分配失败不进入布局错误缓存。
- 同一会话批量查询布局时，根类型 DIE 和静态布局索引相同的变量可共享只读运行时类型图。各变量仍持有独立的可变静态成员。主线程最后一个会话关闭或打开失败且没有活动会话时，释放超过 32 MiB 的缓存实例。
- 宿主从创建 Worker 到收到元数据最多等待 10 秒。符号和函数分块传输完成后，再给 DWARF 解析及其摘要传输 30 秒。超时会终止 Worker，下一次加载可重试。`src/elfWasm.js` 通过紧凑二进制帧（`packSymbolsBinary` / `decodeSessionSummaryBinary` 等操作码）跨越 WASM 边界，并在同步主线程对符号解析与 Intel HEX 范围解析（`HEX_RANGES`）统一通过 V8 施加 10 秒超时。相同名称的符号按组、地址和大小去重，保留地址相同但大小不同的歧义标记。
- GDB 加载计划保留原文件中的表跨度校验。每张表最多 4096 项，分别只读取每项的 32 字节程序头与 40 字节节头，合计不超过 288 KiB。读取后再调整传入 WASM 的表步长，大文件中的填充字节不参与分配。
- 显式堆区和仅凭栈顶推断的区域按[动态写入规则](dynamic-variable-writes.md)分别判定权限。

## 内存占用分析

`src/memoryAnalysis.js` 与 `src/services/memoryAnalysisService.js` 结合 ELF 段/节信息以及工作区 `.map` / `.ld` 链接脚本（支持 `INCLUDE` 递归展开，受最大深度 16 与最大文件数 64 约束，仅读取工作区内文件）计算 Flash 与 RAM 区域占用，供侧栏 `memoryView.js` 与 MCP `elf_analyze` 共用。

为避免堆栈置顶链接脚本导致传统高水位跨度恒显示 `100%`，分析器采用**双口径内存指标**：
- **主占用口径（`allocatedBytes` / `allocatedPercent`）**：统计区域内实际分配段/节的字节占用，作为侧栏进度条与 MCP 主占比；
- **跨度口径（`spanBytes` / `spanPercent`）**：报告区域起始到最高使用地址的跨度，并拆出 `reservedBytes`（按段名启发式识别堆栈/保留区，`usageBasis.reservedBasis = "section-name-heuristic"`）与 `unallocatedGapBytes`（中间空洞）。
