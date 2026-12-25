"use strict";

const en = Object.freeze({
    "deployment.implicitDebug":
        "A deployment profile blocks automatic ELF download during debug launch. Use sidebar Download for deployment. Explicit loadFiles uses independent debug settings. An empty list skips download.",
    "deployment.folderDownload":
        "A deployment profile was found. Select its application ELF and use sidebar Download to review the plan.",
    "deployment.ramElf": "Select the matching ARM application ELF linked into AXI SRAM with optional DTCM data.",
    "deployment.loaderOnly":
        "External downloads require a supported board layout and an application BIN. Bootloader replacement is unavailable.",
    "deployment.layout":
        "Use an explicit STM32H750VB-W25Q128-QSPI2 layout, matching loader geometry, internal boot partition and one external BIN at 0x90000000.",
    "deployment.externalBackend":
        "Select bundled OpenOCD, stm32h7x.cfg and a standard USB probe. Clear the Flash preset. The stldr driver is required.",
    "deployment.loaderTrust":
        "Check the board, chip UID, loader SHA-256 and partition length in the trustedExternalFlash User setting. Workspace permissions cannot authorize loader code.",
    "deployment.loaderWarning":
        "Run this loader on the MCU, erase and write the external application, verify and reset? Only proceed if you independently trust its code and board wiring. Interruption may prevent startup.",
    "deployment.symbols": "Symbols only · {item}",
    "deployment.unverifiedBuild":
        "BIN and ELF build correspondence is unverified. Check both hashes against the same build record. Startup handoff is not checked.",
    "deployment.loaderFormat":
        "Cannot validate the ARM loader functions, StorageInfo or uniform sector layout in {item}.",
    "deployment.inspectLoader": "Inspect external Flash loader",
    "deployment.geometry": "Sector {sector} bytes · page {page} bytes",
    "deployment.candidate":
        "Candidate only. Verify its source and board wiring independently. No code was run or settings saved.",
    "deployment.loaderHash": "Check the workspace .stldr file and its SHA-256 digest.",
    "deployment.loaderYes": "OpenOCD exposes stldr. Preview does not verify board compatibility.",
    "deployment.loaderNo":
        "Cannot confirm stldr support. Use bundled OpenOCD or an absolute OpenOCD path in user settings. Preview only.",
    "deployment.tooLong": "Too many ranges for a complete confirmation. Simplify this profile.",
    "deployment.choose": "Choose deployment scope",
    "deployment.full": "Replace bootloader and application",
    "deployment.update": "Update application only",
    "deployment.appWarning":
        "Erase and program application sectors, verify and reset? Bootloader sectors are excluded.",
    "deployment.fullWarning": "Replace the bootloader as well? Interruption may prevent startup and require recovery.",
    "deployment.main": "Select the profile’s single application ELF in MCU Configuration.",
    "deployment.target":
        "Use a matching built-in STM32F407VG or dual-bank GD32F10x/F30x target with the bundled helper. Target identity is required.",
    "deployment.reserve": "Reserve a bootloader partition at the start of internal Flash.",
    "deployment.sector": "Partition {item} is outside internal Flash or crosses an erase-sector boundary at its edge.",
    "deployment.transfer":
        "Use an unrelocated ARM ELF or a BIN with a base address. Check the segment count and physical addresses in {item}.",
    "deployment.backend": "Choose probe-rs or bundled OpenOCD to download this profile.",
    "deployment.openocd":
        "Use bundled OpenOCD with STM32F407VG, stm32f4x.cfg and a standard ST-Link, J-Link or CMSIS-DAP interface. Clear the Flash preset.",
    "deployment.usb": "Select a connected USB probe with a unique serial number, then retry.",
    "deployment.erase": "OpenOCD erases these entire sectors, including data outside the listed images.",
    "deployment.unverified":
        "OpenOCD did not confirm the target, verification and reset. Check the device before retrying.",
    "deployment.trust": "Trust the workspace before downloading.",
    "deployment.preview": "Preview deployment plan",
    "deployment.offline": "Offline only. No device access or configuration changes.",
    "deployment.select": "Choose firmware images",
    "deployment.manual": "Check address ranges only. Choose one format per image.",
    "deployment.unchecked": "Address ranges checked for overlap. Partitions and board layout are unknown.",
    "deployment.bootHint": "Name suggests a bootloader. Check its role before selecting.",
    "deployment.embedded": "Load addresses are stored in the file",
    "deployment.limit": "Showing the first 128 files. Use a profile to specify other paths.",
    "deployment.application": "Application only · exclude bootloader",
    "deployment.includes": "Include bootloader in preview",
    "deployment.invalid": "Check schemaVersion, unique IDs and required fields. Use 1–32 entries per list.",
    "deployment.address": "Check the 32-bit address or offset. Only BIN accepts a base address.",
    "deployment.bin": "Enter the BIN base address for {item}",
    "deployment.missing": "File missing or inaccessible. Check {item}.",
    "deployment.path": "Use a relative path inside the current workspace folder.",
    "deployment.changed": "The file or selection changed. Check the deployment plan and retry. {item}",
    "deployment.size":
        "Check the file type and size. Use up to 128 KiB for configuration and 64 MiB total for images. {item}",
    "deployment.partition": "Check partition role, address and size for {item}.",
    "deployment.format": "Use ELF, HEX or BIN with a matching extension. {item}",
    "deployment.outside": "Image extends outside its partition. Check {item}.",
    "deployment.overlap": "Address ranges overlap. Check {item}.",
    "deployment.parse": "Cannot read load ranges. Check {item}."
});

const zh = Object.freeze({
    "deployment.implicitDebug":
        "检测到部署配置，已阻止调试启动自动下载 ELF。请用侧栏下载部署。显式 loadFiles 使用独立调试配置，空数组跳过下载。",
    "deployment.folderDownload": "检测到部署配置。请选择方案中的应用 ELF，再通过侧栏下载核对部署计划。",
    "deployment.ramElf": "请选择对应的 ARM 应用 ELF，加载段应位于 AXI SRAM，可包含 DTCM 数据。",
    "deployment.loaderOnly": "外部下载需要受支持的板级布局和应用 BIN，暂不支持同时替换引导程序。",
    "deployment.layout":
        "请指定 STM32H750VB-W25Q128-QSPI2 布局，核对加载器参数、片内引导分区和唯一位于 0x90000000 的应用 BIN。",
    "deployment.externalBackend":
        "请选择内置 OpenOCD、stm32h7x.cfg 和标准 USB 探针，清空 Flash 预设。需要 stldr 驱动。",
    "deployment.loaderTrust":
        "请在用户设置 trustedExternalFlash 中核对板型、芯片 UID、加载器 SHA-256 和分区长度。工作区无权授权加载器代码。",
    "deployment.loaderWarning":
        "确认在芯片上运行加载器，擦写并校验外部应用后复位？请独立核实加载器来源和板级接线。中断可能导致设备无法启动。",
    "deployment.symbols": "仅用于符号 · {item}",
    "deployment.unverifiedBuild":
        "尚未验证 BIN 与 ELF 是否来自同一次构建。请用同一份构建记录核对两项摘要。未检查引导程序能否启动应用。",
    "deployment.loaderFormat": "无法核实 {item} 的 ARM 加载器函数、StorageInfo 或等长扇区布局。",
    "deployment.inspectLoader": "检查外部 Flash 加载器",
    "deployment.geometry": "扇区 {sector} 字节 · 页 {page} 字节",
    "deployment.candidate": "仅供参考，请独立核实来源和板级接线。未运行代码或保存设置。",
    "deployment.loaderHash": "请核对工作区中的 .stldr 文件及其 SHA-256 摘要。",
    "deployment.loaderYes": "OpenOCD 提供 stldr 命令。预览无法确认板级兼容性。",
    "deployment.loaderNo": "无法确认 stldr 支持。请选择内置 OpenOCD 或在用户设置中指定绝对路径。仅支持预览。",
    "deployment.tooLong": "无法完整显示所有确认范围，请精简部署方案。",
    "deployment.choose": "选择部署范围",
    "deployment.full": "覆盖引导程序和应用程序",
    "deployment.update": "仅更新应用程序",
    "deployment.appWarning": "确认擦写应用程序扇区、校验并复位？引导程序扇区已排除。",
    "deployment.fullWarning": "确认同时覆盖引导程序？中断可能导致无法启动，需重新恢复设备。",
    "deployment.main": "请在 MCU 配置中选择方案中唯一的应用程序 ELF。",
    "deployment.target":
        "请使用内置工具和匹配的 STM32F407VG 或双存储区 GD32F10x/F30x，并在方案中指定 target。必须核实芯片身份。",
    "deployment.reserve": "请从内部 Flash 起始地址预留引导程序分区。",
    "deployment.sector": "分区 {item} 超出内部 Flash 或未按擦除扇区对齐。",
    "deployment.transfer": "仅支持未重定位的 ARM ELF 或带基地址的 BIN。请检查 {item} 的段数量及物理地址。",
    "deployment.backend": "请选择 probe-rs 或内置 OpenOCD 下载部署方案。",
    "deployment.openocd":
        "请使用内置 OpenOCD，方案指定 STM32F407VG，选择 stm32f4x.cfg 和标准 ST-Link、J-Link 或 CMSIS-DAP 接口，并清空 Flash 预设。",
    "deployment.usb": "请选择已连接且序列号唯一的 USB 探针，然后重试。",
    "deployment.erase": "OpenOCD 会擦除以下完整扇区，包括镜像范围外的数据。",
    "deployment.unverified": "OpenOCD 未能确认芯片、校验或复位结果。请检查设备后再试。",
    "deployment.trust": "请先信任当前工作区再下载。",
    "deployment.preview": "预览部署计划",
    "deployment.offline": "仅离线检查，不连接设备或修改配置",
    "deployment.select": "选择固件镜像",
    "deployment.manual": "仅检查地址范围。每个镜像请选择一种格式。",
    "deployment.unchecked": "已检查地址重叠。未提供分区，未核对开发板布局。",
    "deployment.bootHint": "文件名可能表示引导程序，请确认用途后再选择",
    "deployment.embedded": "文件中包含加载地址",
    "deployment.limit": "仅显示前 128 个文件。可在部署配置中指定其他路径。",
    "deployment.application": "仅应用程序，排除引导程序",
    "deployment.includes": "预览中包含引导程序",
    "deployment.invalid": "请检查 schemaVersion、必填字段及重复标识。每个列表应包含 1 至 32 项。",
    "deployment.address": "请检查 32 位地址或偏移量。仅 BIN 可指定基地址。",
    "deployment.bin": "请输入 BIN 基地址（{item}）",
    "deployment.missing": "文件不存在或无法访问，请检查 {item}。",
    "deployment.path": "请使用当前工作区文件夹内的相对路径。",
    "deployment.changed": "文件或选择已更改，请核对部署方案后重试。{item}",
    "deployment.size": "请检查文件类型和大小。配置文件上限为 128 KiB，镜像总计不超过 64 MiB。{item}",
    "deployment.partition": "请检查 {item} 的分区角色、地址和大小。",
    "deployment.format": "请使用与扩展名一致的 ELF、HEX 或 BIN 格式。{item}",
    "deployment.outside": "镜像超出指定分区，请检查 {item}。",
    "deployment.overlap": "地址范围重叠，请检查 {item}。",
    "deployment.parse": "无法读取加载范围，请检查 {item}。"
});
module.exports = { en, zh };
