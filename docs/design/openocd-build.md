# 内置 OpenOCD 构建与目标配置

用户操作见 [OpenOCD 与目标配置](../guide/getting-started.md#openocd-与目标配置)。本页描述内置运行时的来源、完整性和兼容性边界。

## 运行时与目标别名

`resources/openocd-win32-x64.tar.gz`、`resources/openocd-linux-x64.tar.gz` 和 `resources/openocd-darwin-arm64.tar.gz` 包含基于上游 OpenOCD `782e24ef5`（Jim Tcl 0.84、libjaylink 0.5.0；Windows/Linux 沿用 xPack 0.12.0-7 动态依赖库，macOS ARM64 由锁定源码编译 libusb/libftdi1/HIDAPI）构建的 EmberProbe 版本，带 scatter 读取、STM32C5/H5、GD32F30x/AT32 双 Bank、CMSIS-DAP TCP/DAPP v1 及上游稳定性回溯补丁与已审查的目标配置。重新打包保留可执行文件、脚本、库、许可证、权限及链接目标。以下别名复用原有目标实现。

| 增加的配置 | 使用的实现 | 用途 |
| --- | --- | --- |
| `numicroM0.cfg` | `numicro.cfg` | 兼容 NuMicro M0 旧名称 |
| `numicroM4.cfg` | `numicro_m4.cfg` | 兼容 NuMicro M4 旧名称 |
| `stm32mp13x.cfg` | `st/stm32mp13x.cfg` | 上游目录变化后保留目录项 |
| `stm32mp15x.cfg` | `st/stm32mp15x.cfg` | 上游目录变化后保留目录项 |
| `stm32wbax.cfg` | `stm32wba5x.cfg` | 上游改名后兼容既有 STM32WBA 工作区配置 |
| `renesas_rz_g2.cfg` | `renesas_rz.cfg` | 复用现有 Renesas RZ 目标实现 |
| `rp2040-core0.cfg` | `rp2040.cfg`，`USE_CORE=0` | 使用现有多点 SWD 实现，只配置核 0 |

别名配置由调用方选择适配器和传输协议。器件 ID、Flash bank、擦写与复位行为由原始脚本决定。NuMicro 别名沿用驱动已知的器件 ID，Renesas RZ 保留原始脚本的器件限制。可加载配置只验证声明有效，实际兼容范围取决于目标、探针和使用的功能。

从 v0.9.6 升级时，内置 OpenOCD 优先使用工作区保存的原路径。找不到原脚本时，仅按[已知迁移表](../../src/hardware/targetDetection.js)解析 44 个移入厂商目录的目标，例如 `gd32vf103.cfg` 对应 `gigadevice/gd32vf103.cfg`。新路径仍须通过目标目录边界检查。外部 OpenOCD 按原路径加载，工作区选择保持不变。

备用目录排除缺失的 `nds32v2.cfg`、`nds32v3.cfg`、`nds32v3m.cfg` 和 `vd_xtensa_jtag.cfg`。可选目标以运行时发现的脚本为准。

## 板级烧录入口

[板型和料号列表](../guide/getting-started.md#hpmlpcfm4-和-hifive1-烧录)对应 18 个独立的 `target/` 入口。它们使用与普通目标相同的路径校验、探针预检、连接身份和烧录授权。板型保存在目标名中，切换版本会改变目标身份。[匹配规则](../../src/hardware/boardFlash.js)只从固定列表中选择配置，工程文本不进入 Tcl 命令。

- HPM 入口保留对应 EVK 的单核目标、XPI 参数和复位初始化时钟。烧录算法使用片内工作区，省去板级 SDRAM 和 DDR 初始化。探针脚本由用户选择。仅有芯片名时保留原有单核与双核候选。
- LPC 入口引用随包的 SPIFI 配置。LPC4350 在 JTAG 下还会创建 M0，入口将当前目标切回有 Flash Bank 的 M4。
- FM4 入口按料号预设 `CHIPNAME`、`CHIPSERIES` 和 `WORKAREASIZE` 后加载对应目标。通用 FM4 系列名不决定容量。
- HiFive1 分离板载 FTDI 接口。两个版本的目标只设置 JTAG、默认速率、TAP、工作区和 `fespi`。不执行原板级脚本的 `init`、`halt` 和 `flash protect`，也不覆盖探针。

[运行时测试](../../test/openocd-installer.test.js)使用 `noinit` 验证每个入口的适配器、传输、当前目标、驱动和 Bank 基址，核对 HPM 与上游板级参数一致。清单中 `canonical` 指向原始板级文件时仅用作来源记录，禁止在离线检查中直接执行带初始化命令的原脚本。声明验证不覆盖真实芯片探测和擦写。

## 完整性与重新打包

别名源码在 `resources/openocd-targets/target/`。`resources/openocd-targets-manifest.json` 记录来源 URL、补丁、构建和源码身份，以及可执行文件和部署压缩包的摘要。聚合摘要覆盖审查的非目录条目及其权限、链接目标。每个平台的发行目录带有 `distro-info/emberprobe-targets.json`。

构建和源码分发流程见[内置 OpenOCD 构建](../../native/openocd/README.md)。复用锁定的原生构建时，`npm run openocd:package -- --input test-results/openocd-scatter-release` 拒绝混用构建版本、缺失依赖或同名别名冲突。打包流式复制原 tar 条目，无需先在构建主机上解包，因此 Windows 上重打包仍能保留 Linux 权限和链接。安装缓存键含压缩包摘要，包发生变化时使用新目录，其他窗口可继续使用旧运行时。

探测 `--version` 前后必须核对可执行文件身份，缓存沿用探测时的文件标识。内置运行时还要检查目标清单及接口、目标各一个代表性配置文件。发现缺失或损坏时，用同一压缩包在临时目录解压、验证，再替换自动安装目录。该检查只覆盖基本目录结构，具体配置在启动前按用户选择另行检查。自定义路径不会被自动替换。

只修改目标 Tcl 脚本时，可针对已核验的现有构建运行 `npm run openocd:package -- --scripts target/stm32c5x.cfg`。替换脚本保存在 `resources/openocd-targets/`。`scriptOverrides` 记录相对路径、原始原生构建脚本摘要和替换摘要（当前包含 `stm32c5x.cfg`、`stm32f1x.cfg`、`stm32f4x.cfg` 3 项，另附 5 项共享 `targetHelpers`）。打包先校验现有运行时，确认对应源码包包含原脚本，再以事务方式更新三平台（`win32-x64`、`linux-x64`、`darwin-arm64`）压缩包及其来源记录。

仅替换脚本时，原生二进制摘要与 `BUILD-INFO.json` 保留真实构建身份。源码包保留原始构建输入，同时增加 `runtime-script-overrides/` 与条目清单。普通 `--input` 打包也会将登记的脚本替换应用到匹配构建。变更 C 源码、依赖、原生补丁或构建配方时，须重新执行锁定的完整构建。

<a name="dapp"></a>

## CMSIS-DAP TCP 与 DAPP v1

`0007-cmsis-dap-tcp.patch` 只修改 `src/jtag/drivers/cmsis_dap_tcp.c`，保留其余补丁、适配器注册表、USB HID 和 USB bulk 驱动。所有 CMSIS-DAP TCP 连接使用改进后的分帧、短读写与超时处理。驱动仅在包长查询收到带 `DAPP` 和版本字节 1 的特定应答时，才在下一次包数查询回传标记。未提供能力的端点仍使用标准查询。桥接端按当前无线状态决定是否启用多包传输。显式指定的外部 OpenOCD 路径保持原样。

完整 xPack 构建继续使用 `native/openocd/build.sh`。当前 Windows/Linux 两平台基线升级（`782e24ef5` + 9 个补丁，含 `0010-emberprobe-tcl-noecho.patch` 保留非空 `JIM_EXIT` 无回显 Tcl RPC 响应并兼容 `0c6fe7435` 的 `exit`/`shutdown` 断开语义）使用 `native/openocd/rebuild.sh`，从锁定的上游 OpenOCD `782e24ef5`、Jim Tcl `0.84`（`d5243a25c`）与 `libjaylink` `0.5.0`（`5b9ab7b06`）重新编译完整 OpenOCD 并替换 `openocd/scripts`，沿用原包的动态库和授权文件；macOS ARM64 另由 `native/openocd/build-darwin.sh` 基于同一源码包构建。此路径只适用于脚本中固定的输入。构建身份以 `rebuildScriptSha256` 记录离线配方，完整构建则记录 XBB 镜像摘要。打包阶段统一核验补丁、源码、三平台二进制和分发清单。

复现本次离线构建时，将以下文件置于同一输入目录。脚本会在解包前逐项校验 SHA-256。

- `openocd-782e24ef5.tar.gz`（上游 `782e24ef5b13175b0017570dd11424410bc8e4f5` + `jimtcl` `d5243a25c` + `libjaylink` `5b9ab7b06` 确定性归档）。
- 上一版的 `native/openocd/emberprobe-openocd-source.tar.gz` 和 `resources/openocd-{linux,win32}-x64.tar.gz`（用于 `downloads/` 依赖源码与动态库/许可证复用）。
- 将 xPack 的 `xpack-gcc-14.2.0-2-linux-x64.tar.gz` 和 `xpack-mingw-w64-gcc-14.2.0-1-linux-x64.tar.gz` 分别保存为 `gcc.tar.gz`、`mingw.tar.gz`。
- 使用 Debian 10 amd64 的 `libc6` 和 `libc6-dev` 2.28-10+deb10u1、`linux-libc-dev` 4.19.249-2、`patchelf` 0.9+52.20180509-1。文件名用包名加 `.deb`。

在安装了 Node.js 24、GNU Autotools、pkg-config、make、Tcl 和解包工具的 Linux x64 主机运行以下命令。构建目录必须是新目录。目标配置与原生压缩包仍由现有打包命令统一校验和更新。

```sh
bash native/openocd/rebuild.sh /tmp/openocd-input /tmp/openocd-build
# 按下节在 Apple Silicon 上构建，先把 darwin-arm64.tar.gz 放到同一 output 目录。
npm run openocd:package -- --input /tmp/openocd-build/output
npm run check:openocd-bundle
python3 native/openocd/local-tcp/check-io.py /tmp/openocd-build/archive/openocd/src/jtag/drivers/cmsis_dap_tcp.c
python3 native/openocd/local-tcp/check-loopback.py /tmp/openocd-build/linux/bin/openocd
```

## macOS ARM64

在 Apple Silicon 上安装 Xcode 命令行工具、Node.js 24、Autoconf、Automake、GNU libtool 和 pkg-config。把同一构建的 `emberprobe-openocd-source.tar.gz` 放入输入目录，核对分发清单的 SHA-256，再运行：

```sh
bash native/openocd/build-darwin.sh /tmp/openocd-input
```

脚本校验源码清单，直接编译已应用九个补丁的源码及内置 Jim Tcl 和 libjaylink。libusb、libftdi1、HIDAPI 由锁定源码编译，使用相对主程序的动态库路径和本地临时签名。产物 `darwin-arm64.tar.gz` 写回输入目录。将它与同一构建的 `win32-x64.tar.gz`、`linux-x64.tar.gz` 和源码包一起传给 `openocd:package`。只重建 macOS 时可复制现有两个 x64 资源并去掉文件名的 `openocd-` 前缀。三端保留共同的源码身份，macOS 的 `BUILD-INFO.json` 另记编译器、SDK 和配方摘要，源码包同步收录该配方。

CI 解压 macOS ARM64 的 VSIX 和 CLion ZIP，在隔离环境中从各自的资源安装并启动 OpenOCD，核对主程序、依赖路径、签名及代表性目标脚本。发布流程沿用该门槛，按相同摘要复核最终安装包，源码包仍作为独立附件发布。这些检查不连接实板。

<a name="stm32c0-and-stm32c5"></a>

## STM32C0 与 STM32C5

STM32C0 使用基础构建的 `stm32c0x.cfg` 和 `stm32l4x` Flash 驱动，覆盖 C011/C031/C051/C071/C091/C092。C0 无 JTAG 引脚，J-Link 在 `auto` 下按已知 Cortex-M 目标使用 SWD。

STM32C5（Cortex-M33）使用实验性支持。基础版本 `782e24ef5` 已包含上游合入的 `stldr` 驱动（`e83d622b1`），并通过以下补丁增加 C5 配置；同时通过 `0008-upstream-stm32h5-support.patch` 回溯合入 STM32H52/H53xx 与 H56/H57xx（`stm32h5x.cfg` + `stm32l4x`），通过 `0009-upstream-stability-backports.patch` 回溯合入 FreeRTOS 线程检查、DPv2+ DORMANT 断开与 GDB `memory-map` 修复。

| 补丁 | 来源 | 职责 |
| --- | --- | --- |
| `0003-stm32c5x-target.patch` | 上游评审 9699，补丁集 6 | 提供 `target/stm32c5x.cfg` |
| `0004-emberprobe-c5-local-loaders.patch` | EmberProbe | 按 DEV_ID 使用内置加载器 |
| `0008-upstream-stm32h5-support.patch` | 上游 `f113e062d`、`a879a793c`、`297a22c63`（含 `crc32_be`） | `stm32l4x` 支持 STM32H52/H53/H56/H57xx 与 `target/stm32h5x.cfg` |
| `0009-upstream-stability-backports.patch` | 上游 `d5d7a8c98`、`26304d26f`、`46a16bf97`、`06d5ee1e0`、`d44415841` | FreeRTOS 异常任务数/缺符号防护、DPv2+ DORMANT 断开与 GDB `memory-map` 修复 |

上游评审中的在线加载器方案没有进入该构建。运行时从 `scripts/flash_loaders/stm32c5/` 取用 ST `stm32c5xx-dfp` 2.1.0 的三个加载器，哈希由清单固定。

| DEV_ID | 器件 | 加载器 |
| --- | --- | --- |
| 0x44F | C531/C532/C542 | `STM32C53x_C54x.xldr` |
| 0x44E | C551/C552/C562 | `STM32C55x_C56x.xldr` |
| 0x45A | C591/C593/C5A3 | `STM32C59x_C5Ax.xldr` |

C5 需要 HLA 无法创建的调试 AP。使用 `interface/stlink-hla.cfg` 时扩展会在启动前拒绝。`interface/stlink.cfg` 使用 `st-link`（dapdirect SWD）驱动，可加载配置，J-Link 和 CMSIS-DAP 也具备这一配置路径。加载器支持擦除、编程和读取 Flash，选项字节与 RDP 尚无 C5 OpenOCD 命令。擦写性能和超时取决于加载器。外部 OpenOCD 须自带匹配脚本和加载器，缺失时报告 `FLASH_LOADER_MISSING`。

C5 脚本替换从事件目标推导芯片名，并把加载器表声明为全局变量，使 `examine-end` 可在 OpenOCD 的 `program` 或复位过程内运行。查找或初始化失败时保留 `EXAMINED=0`，允许修正配置后重新初始化。离线事件测试覆盖三个 DEV_ID、自定义目标名及失败后的重试，寄存器和加载器操作使用替身，`noinit` 阻止初始化物理探针。

2026 年 11 月 12 日，Windows 上的 STM32C593 与 WCH-LinkW 组合完成五次实板烧录、校验和复位。详细连接与结果见本地 `docs/records/audits/2026-11-13-c593-wchlinkw.md`。该记录限于测试配置，其他 C5 型号、探针、系统及长期无线稳定性仍须分别验收。

## GD32F1x0、GD32F3x0 与 AT32 单 Bank 型号

GD32F130/F150、GD32F310/F330/F350 通过 `gigadevice/` 下的目标配置复用 `stm32f1x` 驱动。配置显式声明 Flash Bank 大小，避免驱动根据 Cortex-M4 读 STM32F3 的容量地址。两个 GD32 系列均以 32 位读 ESIG `0x1FFFF7E0`，取低半字的容量。启动后的初始化钩子先核对 DBG_ID 的修订号和器件 ID，再核对实际容量。读取失败或不匹配时结束 OpenOCD 会话，阻止普通烧录和 GDB Flash 请求。

AT32 复用锁定构建内的 `artery/at32f4x.cfg` 和 `artery` 驱动。自动识别限于该版本驱动表列出的单 Bank 型号。芯片信息和自动探针身份检查使用完整 32 位 PID。GD32 目标保留修订号参与身份比较，以区分共用 STM32 DEV_ID 的器件。已记录器件的 ID 读取失败会终止该次连接检查。

离线验证使用 `noinit` 加载目标脚本，也以寄存器替身检查不同容量的配置和拒绝路径。三平台运行时沿用原二进制。厂商寄存器依据见 [GD32F1x0 用户手册](https://www.gd32mcu.com/download/down/document_id/151/path_type/1) 与 [GD32F3x0 用户手册](https://www.gd32mcu.com/data/documents/userManual/GD32F3x0_User_Manual_Rev3.3.pdf)。

## GD32F10x/F303、APM32E103/E030 与 CH32F103

单 Bank 目标使用 `target/emberprobe/f1-compat.tcl` 统一加载 `stm32f1x`。初始化检查 CPUID 和厂商器件 ID。GD32F101/F103 和 F303 还核对 CoreSight 设计者及 32 位 ESIG 容量。APM32E103 和 CH32F103 核对晶圆版本及容量。APM32E030 的手册标明 `0x00100440` 对应 x8，使用固定 64 KiB。检查失败时在擦写前结束 OpenOCD。

APM32F003 的主 Flash 基址、FMC 接口和选项字节与 `stm32f1x` 不同，工程识别先阻止选到通用 APM32F0 配置。GD32F105/F107、F20x、F403、E1x 和 C1x3 需进一步核对器件标识以及页布局或驱动流程。

`targetHelpers` 在清单中登记共享 Tcl 文件，打包时随三个运行时更新。离线测试在真实 OpenOCD 中用 `noinit` 和寄存器替身覆盖 ID、容量和设计者不匹配以及正常路径。

## GD32F303 双 Bank

`0005-gd32f30x-dual-bank.patch` 注册 `gd32f30x` 主 Flash 驱动，复用 `stm32f1x` 的半字编程和擦除实现。Bank 0 从 `0x08000000` 开始，固定 512 KiB，擦除页为 2 KiB。Bank 1 从 `0x08080000` 开始，擦除页为 4 KiB，控制寄存器从 `0x40022040` 开始。两个 Bank 分别探测，均要求 Cortex-M4、DEV_ID `0x430`、GigaDevice 的 CoreSight 设计者及与所选配置一致的 32 位 ESIG 容量。WP[31] 保护两个 Bank 中从 124 KiB 起的区域。驱动可查询保护状态，Flash 选项字节与解除保护操作不对外提供。页布局与寄存器见 [GD32F30x 用户手册](https://www.gd32mcu.com/data/documents/userManual/GD32F30x_User_Manual_Rev3.0.pdf)。

普通烧录和 GDB 下载共用整镜像预检。OpenOCD 先探测当前目标的两个 Bank，再检查所有镜像加载区间。区间可穿过相邻 Bank。超过物理 Flash 的区间在首次擦除前被拒绝。

## AT32 双 Bank

`0006-artery-dual-bank.patch` 在 `artery` 的读、擦除和编程流程上增加 `artery_dual`。AT32F403A/F407/F407A 的已知 1024 KiB PID 通过 `artery/at32f4x-1024.cfg` 使用两个 512 KiB Bank，每个 Bank 有 256 个 2 KiB 扇区。第二 Bank 基址为 `0x08080000`，解锁、状态、控制和地址寄存器相对第一 Bank 偏移 `0x40`。探测在首次写入前验证 Cortex-M4、完整 PID 和实际容量。主 Flash 操作保留 USD 和 FAP。普通烧录和 GDB 下载在擦除前核对两个 Bank 的整镜像范围。布局依据见 [AT32F403A/F407 参考手册](https://static.chipdip.ru/lib/639/DOC046639644.pdf)。

`artery/at32f43x-1024.cfg` 面向参考手册中列出完整 PID 的 8 个 F435/F437 型号。两 Bank 均为 512 KiB 和 2 KiB 扇区，Flash 控制器基址为 `0x40023C00`。探测同时核对 UID 系列字节。保护映射的前 128 KiB 每 4 KiB 一块，之后每 128 KiB 一块，第二 Bank 从 `FLASH_EPPS1` 的位 3 开始。见 [AT32F435/F437 参考手册](https://www.arterychip.com/download/RM/RM_AT32F435_437_EN_V2.06.pdf)。

两种双 Bank 配置在自动探针模式读取完整 PID 及 `0x1FFFF7E8` 的 96 位 UID，可以区分 PID 相同但 UID 不同的板卡。

### 待接入的 Arm 系列

| 系列 | 接入所需的驱动工作 |
| --- | --- |
| GD32F20x、GD32F403 | 双 Bank 容量档在 512 KiB 处分 Bank。两份厂商设备包的 SVD 将 `DBG_ID` 复位值填为零，实际器件值仍需确认。见 [GD32F20x 用户手册](https://www.gd32mcu.com/data/documents/userManual/GD32F20x_User_Manual_Rev3.3.pdf)、[GD32F403 用户手册](https://www.gd32mcu.com/data/documents/userManual/GD32F403_User_Manual_Rev2.6.pdf)。 |
| GD32F405/F407/F425/F427/F450/F470 | 3 MiB 布局包含 256 KiB 扇区，F425/F427/F470 还支持 4 KiB 页擦除。需要按器件和容量建表，并核对 Bank 切换、扇区编号和保护位。见 [GD32F4xx 用户手册](https://www.gd32mcu.com/data/documents/userManual/GD32F4xx_User_Manual_Rev2.7.pdf)。 |
| CH32F203/F205/F207 | CH32F203C8 的 224 KiB 包含 64 KiB 零等待区，同系列还有 480 KiB 布局。需要确认每个 Arm 型号的常规编程、快速区和扩展区的地址及擦除状态。见 [WCH 型号资料](https://www.wch.cn/products/CH32F203.html)、[CH32F203 下载说明](https://www.wch.cn/uploads/file/20230404/1680573065146901.pdf)。 |
| AT32F435/F437 960、1984、4032 KiB | 三档均使用 4 KiB 扇区，第二 Bank 分别从 `0x08080000`、`0x08100000`、`0x08200000` 开始。960 和 1984 KiB 需补齐 PID。4032 KiB 需澄清手册中 EPP6 的保留位与实际覆盖范围。见 [AT32F435/F437 参考手册](https://www.arterychip.com/download/RM/RM_AT32F435_437_V2.07_EN.pdf)。 |
| APM32F003 | 主 Flash 起址为 `0x00000000`，16/32 KiB 容量从 `0x000203E0` 读取，FMC 控制器从 `0x40011000` 开始。还需验证可区分其他 Cortex-M0+ 的器件身份。见 [APM32F003 用户手册](https://global.geehy.com/uploads/tool/APM32F003x4x6%20User%20Manual%20V1.5.pdf)。 |
| APM32F035、M3514 及遗漏的 F4 | F035/M3514 的主 Flash 从 `0x08000000` 开始，容量为 64 KiB，页大小为 1 KiB。手册的 `DBGMCU_IDCODE` 复位值与器件和修订字段的描述不一致。遗漏的 F4 需按器件确认扇区和保护方式。见 [APM32F035/M3514 用户手册](https://www.geehy.com/uploads/tool/APM32F035x8_M3514x8%C2%A0%E7%94%A8%E6%88%B7%E6%89%8B%E5%86%8C%C2%A0V1.2.pdf)。 |

## 兼容性与验证边界

GD32 E23x 和 VF103 沿用上游 `gigadevice/` 下配置；STM32H5（H52/H53/H56/H57）、STM32H7RS、STM32N6、STM32U3/WBA 及 HPMicro XPI 均已随基础构建或上游回溯补丁进入内置运行时。CH32F20x、部分 APM32/AT32、STM32H503、Espressif Flash 算法和部分 TI 系列仍需额外驱动。Nuvoton 厂商脚本使用过时的 DAP API，现有 `numicro` 驱动也无法据此确认 M23 支持。

`npm run check:openocd-bundle`、`test/openocd-target-bundle.test.js` 和 `test/openocd-installer.test.js` 检查包清单、源码摘要、原始内容、目标目录、安装发现和配置加载。Windows x64 与 WSL Ubuntu 26.04 下的 Linux x64 均已完成配置加载检查，配置加载检查覆盖目标、Flash Bank 和选定传输协议。检查以 `shutdown` 退出，不执行 `init`。真机支持须按 [HIL 流程](../../test/hil/README.md)单独验证。
