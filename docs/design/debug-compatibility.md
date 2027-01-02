# EmberProbe 调试功能与芯片支持矩阵

| 分系列明细 | Cortex-M | Xtensa | RV32 | 双架构 | 小系列合计 |
| --- | ---: | ---: | ---: | ---: | ---: |
| [OpenOCD](debug-openocd.md) | 143 | 3 | 18 | 1 | 165 |
| [probe-rs](debug-probe-rs.md) | 311 | 0 | 26 | 1 | 338 |

**✓** 预计支持　**△** 需额外配置　**部分** 仅部分型号支持　**×** 不支持。仅评估内置配置，未做实板验证。probe-rs 表含底层库收录但插件不可选的系列。

## 调试功能

| 功能 | OpenOCD | probe-rs | 条件与限制 |
| --- | :---: | :---: | --- |
| 工程识别 | ✓ | ✓ | 多个候选时手选目标 |
| 探针目标扫描 | ✓ | × | 需先选目标脚本。两个后端均可枚举 USB 探针 |
| 芯片信息 | ✓ | ✓ | CPUID 不能唯一确定型号。器件 ID、UID 和容量视芯片而定 |
| 独立目标控制 | ✓ | × | 芯片面板暂停、继续和复位。调试会话内均可暂停、继续 |
| 烧录 | ✓ | ✓ | 镜像须落在 Flash Bank 或算法覆盖范围内 |
| 片内 Bootloader / 多镜像 | ✓ | ✓ | Cortex-M 通用方案；OpenOCD 运行时按真实扇区表保护 Bootloader，probe-rs 仅支持单核片内；明细见 [OpenOCD 分系列表](debug-openocd.md#bootloader-与片外-stldr-支持) |
| 片外 Flash（`.stldr`） | ✓ | × | 依赖 OpenOCD `stldr` 驱动与 Cortex-M SRAM 工作区，适用任意 `.stldr` 加载器，详见 [OpenOCD 分系列表](debug-openocd.md#bootloader-与片外-stldr-支持) |
| 独立校验 | ✓ | ✓ | OpenOCD 可能短暂停核，probe-rs 要求有匹配的烧录算法 |
| 启动调试 | ✓ | ✓ | F5 默认下载，`loadFiles: []` 跳过下载 |
| 附加调试 | ✓ | ✓ | 不下载。probe-rs 要求 ELF 与目标内容一致 |
| 多核调试 | ✓ | × | 每个核需独立目标和 GDB 端口 |
| RTOS 调试 | ✓ | × | FreeRTOS 任务面板仅支持暂停时的小端 ARM32 单核布局 |
| 数据断点 | ✓ | × | 受硬件观察点和 GDB 支持范围限制 |
| 变量查看 | ✓ | ✓ | 受调试符号、栈帧和编译优化影响 |
| 实时采样 | ✓ | ✓ | Live Watch 和波形需在运行中读取内存 |
| 运行时对象 | ✓ | ✓ | 指针、数组、结构体及部分 STL 容器，受类型和读取预算限制 |
| 变量写入 | ✓ | ✓ | 需核对地址、类型、对齐、原值及授权 |
| 外设寄存器 | ✓ | ✓ | 需匹配 SVD，遵守寄存器读写限制 |
| RTT 终端 | ✓ | ✓ | 需可访问的 RTT 控制块，defmt 解码另需匹配的 ELF |
| 故障分析 | ✓ | 部分 | 依赖 Cortex-M SCB 故障寄存器；任意已暂停的 Cortex-M 调试会话均支持 DAP 故障读取（含 probe-rs 与外部 GDB），独立（非调试）故障读取暂不支持 probe-rs |

- **OpenOCD** 多核共享组内禁用采样和 RTT，变量和外设仅在暂停时访问。
- **probe-rs** 仅支持单核 Cortex-M。须点选带序列号的 CMSIS-DAP、ST-Link 或 J-Link，烧录使用 SWD。
- **Near-DAP / XR-DAP / 外部 GDB** 的能力分面与约束见 [硬件后端架构设计](hardware-backends.md)。

## 内置 OpenOCD 烧录配置

| 厂商与系列 | 目标数 | 选择方式 | 驱动 | Flash 基址 |
| --- | ---: | --- | --- | --- |
| [先楫 HPM5、HPM6](debug-openocd.md#先楫-hpmicro) | 11 | 按 CMake `BOARD` 或手选 EVK，JTAG 单核 | `hpm_xpi` | `0x80000000`，HPM5E00 EVK 另有 `0xB0000000` |
| [NXP LPC1850、LPC4350、LPC4370](debug-openocd.md#nxp) | 3 | 手选 `_spifi.cfg`，LPC4370 按 LPC-Link2 接线 | `lpcspifi` | `0x14000000` |
| [Infineon FM4](debug-openocd.md#infineon) | 2 | 按完整料号 MB9BF568R 或 S6E2CCAJ0A 匹配 | `fm4` | `0x00000000`，S6E2CCAJ0A 另有 `0x00100000` |
| [SiFive FE310](debug-openocd.md#sifive) | 2 | 手选 HiFive1 或 HiFive1 Rev B，使用 JTAG | `fespi` | `0x20000000` |

这 18 个目标共声明 20 个 Flash Bank。已保存通用芯片目标的工作区需重新选择[对应板型或料号](../guide/getting-started.md#hpmlpcfm4-和-hifive1-烧录)。

## 主要系列差异

| 厂商 | 系列 | OpenOCD | probe-rs |
| --- | --- | --- | --- |
| ST | STM32C5 | 实验性加载器，需调试 AP，不支持 HLA | 专用布局和身份检查 |
| ST | STM32H5 | 可识别的型号中仅部分可烧录 | 均有通用算法候选 |
| ST | STM32H7 | 按 Bank 和核心选配置，部分支持多核 | 仅单核，含专用和通用算法 |
| ST | STM32N6 | 默认无 Flash Bank | 4 条可选记录中 1 条有算法 |
| ST | STM32WB0 | 无自动匹配目标，不能沿用 STM32WB 布局 | 有通用算法候选 |
| 兆易创新 | GD32F101、GD32F103 | 单 Bank 按容量选择，双 Bank 无自动匹配 | 有专用双 Bank 算法 |
| 兆易创新 | GD32F303 | 按器件身份和容量区分单、双 Bank | 21 条可选记录均有专用算法 |
| 兆易创新 | GD32F403 | 无专用目标脚本 | 有通用算法候选 |
| 兆易创新 | GD32VF103 | JTAG 烧录、校验和附加，运行中不支持采样或 RTT | RV32 不可选 |
| 极海 | APM32F030 | 共用脚本仅覆盖部分布局 | 部分容量可烧录，其余可按条件附加和采样 |
| 雅特力 | AT32F435、AT32F437 | 按完整 PID 和 Bank 布局限制写入范围 | 有通用算法候选 |
| Nordic | nRF53 | 可配置多核 | 仅应用核 |
| Raspberry Pi | RP2040 | 可选单核或多核 | 仅单核自调试 |
| Raspberry Pi | RP2350 | 仅 Cortex-M，RV32 目标创建失败 | 两种架构均为多核描述，不可选 |
| NXP | LPC1850、LPC4350、LPC4370 | 可选 SPIFI 目标 | 无对应记录 |
| NXP | LPC4357 | 两个片内 Bank | 无对应记录 |
| Infineon | FM4 | MB9BF568R、S6E2CCAJ0A 可烧录片内 Flash | 无对应记录 |
| Renesas | RA2E3 | 无专用目标脚本 | 可附加和采样，烧录算法不适用 |
| 乐鑫 | ESP32-S3 | 可附加和暂停读写，默认无 Flash Bank | 无可选目标 |
| 先楫 | HPM5100、HPM5300、HPM5E00 | 单核 JTAG，按 EVK 选择 XPI 配置 | 仅收录 HPM5300，RV32 不可选 |
| 先楫 | HPM6200、HPM6700、HPM6E00 | 支持单核和双核调试，EVK 烧录用单核 | 无可选目标 |
| 先楫 | HPM6300、HPM6800 | HPM6360、HPM6880 分别选 HPM6300EVK、HPM6800EVK | 无可选目标 |
| SiFive | FE310 | HiFive1 和 Rev B 各有 JTAG 烧录目标 | RV32 不可选 |
