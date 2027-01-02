# EmberProbe 发布指南

推送稳定版本标签后，[Release 工作流](../../.github/workflows/release.yml)会验证版本、运行质量门禁并生成三个平台的 VS Code VSIX 与对应平台的 CLion 插件包。GitHub Release、VS Code Marketplace、Open VSX 与 JetBrains Marketplace 使用同一组已验证的包。

## 权限与安全

probe-rs 原生采样程序独立构建，不需要 Node 原生插件。安装 Rust 1.100.0（Linux 另需
`pkg-config`、`libudev-dev`）并运行 `npm ci` 后，运行 `npm run build:probe-rs`，再运行
`node scripts/verify-probe-rs.js`。源码和锁文件位于 `native/probe-rs/`，输出位于被忽略的
`resources/probe-rs/<platform>-<arch>/`，包括程序、协议版本/SHA-256 清单和依赖许可证正文。
开发环境也可在 VS Code 用户设置中将 `emberprobe.probeRsNativePath` 设为已构建程序的绝对路径。
构建和 `npm run test:probe-rs` 会校验 crates.io 的 probe-rs 0.32.0 源码包 SHA-256，按顺序应用 CMSIS-DAP 与 AHB AP 缓存属性补丁，再比较构建缓存中的实际源码。直接运行 Cargo 前，用 `node scripts/prepare-probe-rs.js` 准备该源码。

修改 `native/elf-core/`、`native/elf-wasm/` 或 `scripts/build-elf-wasm.js` 后，使用 Rust 1.100.0 和 `wasm32-unknown-unknown` 目标运行 `npm run build:elf-wasm`，再运行 `node scripts/verify-elf-wasm.js --check-sources`。将 `resources/elf-wasm/` 中更新的解析器、清单和许可声明随源码提交。原生 helper 的预构建缓存键覆盖共享核心的清单和源码。

发布工作流下载本次 CI 构建并测试的 `tested-elf-wasm`，核对发布源码指纹、模块哈希、导入和内存限制，再按平台打包。每个 VSIX 内的解析器、清单及许可声明都必须与该产物逐字节一致。不同目录下独立重建的模块可能有不同哈希，请保留同一次工作流产物用于核对。

常规构建使用仓库随附的 APM32 Flash 算法。修改 `native/probe-rs/apm32-flash.c` 后，使用 Arm GNU Toolchain 15.2.Rel1 运行 `node scripts/build-apm32-flash.js` 更新算法数据。加 `--check` 可复现并比较字节。`node scripts/build-apm32-flash.js --test` 使用主机 C 编译器执行寄存器模型测试，支持用 `CC` 指定编译器。
CI 在 Windows x64、Linux x64 和 macOS ARM64 上构建及测试。Release 汇集产物并检查平台矩阵、哈希和 Linux 的 glibc 基线。
`npm run package:platforms` 为每个目标创建独立暂存目录，恢复 Unix helper 的执行权限，并校验 VSIX 中的平台标记、包内字节和许可证。
准备好三个平台的 helper、Windows 驱动组件及 Windows/Linux 的 Koffi 二进制后，也可在本地运行此命令并查看三份 VSIX 的字节数。

本地用 `npm run package` 生成 `dist/emberprobe.vsix`。它先运行一次 bundle，再按 `package.json` 的 `files` 清单把文件复制到临时目录，保留本机已有的各平台资源。VSCE 只扫描暂存目录，仍执行敏感信息检查。新增运行时文件时要更新清单。打包结束后自动清理临时目录。

每份发布包提供对应平台的 probe-rs helper 和内置 OpenOCD。Windows 和 Linux 包还包含各自的 XR-DAP 和采样计时器，Windows 包另包含 libwdi 与驱动 helper。其他平台可自行构建开发包。
CI 在各平台用隔离的 VS Code 配置安装开发 VSIX，验证扩展启动、helper 协议版本、完整性拒绝和缺包诊断。可用 `node test/e2e/runPackaged.js dist/emberprobe.vsix` 复跑。验证分平台包时传入文件和平台，例如 `node test/e2e/runPackaged.js dist/emberprobe-win32-x64.vsix win32-x64`。Linux 无桌面环境使用 `xvfb-run -a`。实板结果单独记录。

本地运行 `npm run test:e2e` 或 `node test/e2e/runPackaged.js` 时，测试优先使用已安装的 VS Code，并隔离用户配置和扩展目录。Windows 会从 PATH 中的 `bin/code.cmd` 和常见安装目录查找，macOS 和 Linux 会检查常见安装目录。找不到时下载 CI 使用的 1.147.0。各工作区按版本和平台共用 `~/.cache/emberprobe/vscode`。本地可设置 `EMBERPROBE_VSCODE_VERSION=1.85.2` 等完整版本号来测试指定版本，取消该变量即可恢复自动选择。CI 始终使用固定版本。

Linux x64 helper 在 AlmaLinux 8 容器中构建和测试。CI 与发布门禁用 `readelf` 校验产物最高要求 glibc 2.28，VSIX 安装冒烟在 GitHub 的 Linux runner 上运行。

Windows J-Link 驱动功能在本版随未签名的 helper 与 libwdi DLL 发布。Release 工作流在一次性 Windows runner 上构建它们，生成 SHA-256 清单，并验证构建产物与 VSIX 内字节一致；helper 在提权后还会核对配套 DLL 的 SHA-256。哈希校验不能提供发布者身份认证，Windows 可能显示“未知发布者”或根据本机策略阻止运行。发布 job 拆分最小权限：GitHub Release 仅申请 `contents: write`，使用短期 `GITHUB_TOKEN`；VS Code Marketplace 与 Open VSX 发布 job 绑定受保护的 `release` GitHub Environment（仅允许 `v*.*.*` 标签与 `master` 分支部署），仅申请 `contents: read` 和 `id-token: write`，通过 OIDC Trusted Publishing 签发短期凭证，不保存长期 PAT；JetBrains Marketplace 发布 job 同样绑定受保护的 `release` Environment，仅申请 `contents: read`，通过该环境下的 `JETBRAINS_MARKETPLACE_TOKEN` Secret 上传三个已验证的 CLion ZIP。建议保护 `v*` 标签，防止未审查的提交触发发布。

## 发布稳定版本

先将功能改动合入 `master`，按[发布说明](#发布说明)的内容要求在 `CHANGELOG.md` 的 `## [Unreleased]` 下记录用户可见变化。首次发布只通过 MCP 提供 Agent 功能的版本时，同步更新中英文 README 中的 Agent 接入说明。

`Unreleased` 必须非空。以下命令演示如何准备 `0.8.1`，执行时替换版本号与日期。

```powershell
node scripts/release.js 0.8.1 --date 2026-10-04
node scripts/validate-release.js v0.8.1
npm run check
npm run quality
git add package.json package-lock.json README.md README_EN.md CHANGELOG.md
git commit -m "Release EmberProbe v0.8.1"
git tag -a v0.8.1 -m "EmberProbe v0.8.1"
git push origin master
git push origin v0.8.1
gh run watch
```

直接用 Node.js 调用发布脚本可确保 PowerShell 将 `--date`、`--dev` 和 `--dry-run` 传给脚本。正式发布准备同步五个版本文件，`--dry-run` 只预览改动。发布流程保留 `docs/`。把可复用的审计与验收证据按主题汇总到 Git 忽略的本地 `docs/records/`，记录日期、环境、结果和验证边界。同主题复测追加到现有记录，原始日志留在 `test-results/`。已完成且被设计文档覆盖的执行计划可以清理。

确认验证与质量检查通过后，提交五个版本文件；创建标签前检查暂存区。两个 push 都须成功，再用 `gh run watch` 等待对应 Release 工作流完成。

### 发布后切换到下一开发版本

某个版本发布后，开发过程中应将本地主分支版本号切换到下一计划版本（默认 `X.Y.(Z+1)`）：

```powershell
node scripts/release.js --dev 0.9.5
git add package.json package-lock.json
```

`--dev` 仅更新 `package.json` 与 `package-lock.json`，将 `README.md`、`README_EN.md` 与 `CHANGELOG.md` 保留在最近已发布的版本。非正式发布构建会通过 `src/buildInfo.js`（`officialRelease: false`）在侧栏自动显示为 `v<下一版本号> beta`。等到正式准备发布该版本时，再按常规步骤执行 `node scripts/release.js <版本号> --date YYYY-MM-DD` 同步全部五个文件并通过 `validate-release` 与 `check:release`。

标签必须使用 `vX.Y.Z`，或下文的预发布格式 `vX.Y.Z-alpha.N` / `-beta.N` / `-rc.N`（N 从 1 开始），并与五个文件的版本引用一致；其他后缀（如 `-preview.1`、`-beta`、`+build.1`）会被拒绝。发布时不要在本地运行 `npm run package`；CI 构建并上传正式 VSIX，本地打包仅用于开发验证。

工作流依次执行：

1. 复用 CI。Windows、Ubuntu、macOS 在 Node.js 24 上执行常规检查、bundle 与三平台 `native-probe-rs` 构建校验；Ubuntu 执行质量检查、ELF WASM 验证、`cpp-gdb`（GCC 14/15）、`arm-images` 及 Extension Host 冒烟测试；Windows 构建 libwdi/helper；macOS 验证内置 OpenOCD；并并行运行 CLion 插件构建验证与三平台 `installed-vsix` 冒烟测试。
2. 在 Windows 构建 libwdi 与 helper，验证 WDK 二进制的 Microsoft 签名，将 libwdi 的 SHA-256 编入 helper，并生成两个未签名原生文件的 SHA-256 清单。
3. 校验标签与发布元数据，下载并校验原生文件，并行生成并核验：
   - VS Code 分平台 VSIX：`emberprobe-win32-x64.vsix`、`emberprobe-linux-x64.vsix` 和 `emberprobe-darwin-arm64.vsix`；
   - CLion 2026.1+ 分平台插件包 `emberprobe-clion-win32-x64.zip`、`emberprobe-clion-linux-x64.zip` 和 `emberprobe-clion-darwin-arm64.zip`。Gradle 验证共享插件结构和兼容性。`node scripts/verify-clion-plugin.js --release` 检查每个 ZIP 内的描述文件、源码链接、运行时版本和原生文件，再由 `runtime-smoke.js` 逐包验证 Sidecar。
4. 将三个 VSIX、三个 CLion ZIP 和 OpenOCD 对应源码包上传到 GitHub Draft Release。附件全部上传成功后公开 Release。工作流从插件注明的公开地址匿名下载源码并核对清单中的 SHA-256，失败时阻止所有商店上传。
5. 稳定版公开后，`publish-marketplace` 和 `publish-openvsx` 从同一个构建产物下载三个 VSIX，通过受保护的 `release` Environment 使用 OIDC 认证发布。`publish-jetbrains` 下载三个已验证的 ZIP，通过同一环境的 `JETBRAINS_MARKETPLACE_TOKEN` 调用 `scripts/publish-jetbrains.js`，以 `gradlew publishPlugin -PpublishArchiveFile=...` 逐包上传，无需重新打包。首次上架新插件 ID 时需先在 JetBrains Marketplace 网页端手工提交首个版本并通过审核，后续版本即可自动发布。

### 内置 OpenOCD 资源

Windows x64、Linux x64 和 macOS ARM64 随包使用 EmberProbe scatter 补丁构建。更新补丁、构建锁或构建配方后，按
[`docs/design/openocd-build.md`](../design/openocd-build.md) 与 [`native/openocd/README.md`](../../native/openocd/README.md) 在固定 Debian 10 XBB 镜像和 Apple Silicon 上重新生成三平台资源和对应源码；
用 `npm run openocd:package -- --input test-results/openocd-scatter-release` 暂存校验后整体更新并审查提交。
普通发布不重新编译 OpenOCD。CI 在 Windows/Linux/macOS 执行 `npm run check:openocd-bundle` 的无硬件检查并在 Apple Silicon 上实测解压后的双包，
`npm run package:platforms` 检查三个发布包内的 OpenOCD 资源、构建来源和许可证。

`native/openocd/emberprobe-openocd-source.tar.gz` 必须与运行时资源和清单一起维护。
OpenOCD 允许 GPL-2.0-or-later。本项目按 [GPLv3 第 6(d) 条](https://www.gnu.org/licenses/gpl-3.0.html#section6) 通过网络分发修改后的 OpenOCD 可执行文件。每次 GitHub Release 随平台安装包免费提供完整的 `emberprobe-openocd-source.tar.gz`。CLion 的 Marketplace 插件说明和各版本更新说明提供获取指引与直链。打包时也会将同版本直链写入三个 VSIX 的商店介绍，供 VS Code Marketplace 和 Open VSX 展示，仓库 README 保持不变。保留这些地址、对应源码、许可证和清单，确保分发期间及许可要求的后续期间仍可下载。任何镜像发布者也须在二进制旁保留可用的源码获取说明。

## 发布预发布版本

预发布版本直接从 `master` 打标签，不另建长期分支。只有在预发布收尾期间 `master` 已开始下一版本功能时，才从预发布标签切出 `release/X.Y` 短期分支，修复同时合回 `master`，正式版发布后不再维护该分支。

以 `0.9.0` 为例，依次发布 `0.9.0-beta.1`、`0.9.0-beta.2`、`0.9.0-rc.1`，最后发布 `0.9.0`。每个预发布版本的步骤与稳定版本相同，只替换版本号：

```powershell
node scripts/release.js 0.9.0-beta.1 --date 2026-10-22
node scripts/validate-release.js v0.9.0-beta.1
npm run check
npm run quality
git add package.json package-lock.json README.md README_EN.md CHANGELOG.md
git commit -m "Release EmberProbe v0.9.0-beta.1"
git tag -a v0.9.0-beta.1 -m "EmberProbe v0.9.0-beta.1"
git push origin master
git push origin v0.9.0-beta.1
gh run watch
```

- 预发布标签同样触发 Release 工作流并执行全部门禁；GitHub Release 会标记为 Pre-release，不占用 “Latest”，稳定版用户默认看不到。
- 每个预发布版本都需要非空的 `## [Unreleased]`，`release:prepare` 会将其移入 `## [0.9.0-beta.1]` 等独立章节。
- 发布正式版 `0.9.0` 时，`release:prepare` 会把 `Unreleased` 与全部 `0.9.0-*` 章节按新到旧合并为一个 `## [0.9.0]` 章节，并删除这些预发布章节，让稳定版用户在一处看到完整变化。若 `rc` 之后没有新改动，`Unreleased` 可以为空。各预发布版本的说明仍保留在对应的 GitHub Release 中。
- 预发布版本也会更新 README 中的当前版本号；正式版发布时恢复为稳定版本号。
- 预发布版本只通过 GitHub Pre-release 分发，工作流会自动跳过 VS Code Marketplace、Open VSX 与 JetBrains Marketplace 发布。VS Code Marketplace 不接受 `-beta.N` 这类版本号；若未来要在商店发布预发布通道，需改用 `--pre-release` 与奇偶 minor 版本方案。

## 兼容层退出

为 v0.8+ 升级保留的兼容层登记在 [`scripts/compat-layers.js`](../../scripts/compat-layers.js)，每项写明用途、代码位置和计划移除的版本 `removeIn`；永久保留的安全检查写明理由。

- `test/compat-layers.test.js` 检查登记的位置仍然存在，删除兼容代码时必须同时删除登记项。
- `npm run check:release` 中的 `release-consistency` 在 `package.json` 版本达到 `removeIn`（含该版本的 alpha/beta/rc）时失败。发布该版本前，先删除登记列出的代码、测试和文档，再删除登记项。
- 新增兼容路径时同步登记，并写明移除版本。

## 发布说明

### 内容取舍

以读者可升级的上一公开版本为基准，记录本次发布最终交付的用户可见变化。稳定版以上一个稳定版为基准，预发布版以同一版本系列的上一公开预发布版为基准，首个预发布版以上一个稳定版为基准。

某个问题若在本轮开发中引入并修复，且基准版本的用户不会遇到，就不要单列为「修复」。如果问题出在本版新增功能中，只说明功能最终交付的行为。开发过程及其修复细节保留在提交、问题或测试记录中。基准版本已存在、且本版解决的问题，应列为「修复」，说明用户遇到的现象及修复结果。

例如，变量筛选是本次新增功能，开发期间曾出现空列表显示异常并已修复。稳定版只说明新增的筛选能力。若该异常已进入公开的 `beta.1`，则在 `beta.2` 的说明中记录修复。生成稳定版章节时即使合并了预发布条目，仍须按上一稳定版重新整理对外摘要。

### 双语格式与更新

工作流成功发布后，用 `gh release view <上一版标签>` 阅读上一版说明，将新版本的自动生成说明替换为同样简洁的双语摘要：先写中文编号章节 `新增` / `优化` / `修复`，再写英文 `Added` / `Improved` / `Fixed`，每项一行。将完整文本保存到 UTF-8 文件 `release-notes.md`，再执行：

```powershell
gh release edit v0.8.1 --notes-file "release-notes.md"
```

## 失败与重试

如果创建 Release、上传附件或公开草稿失败，在 GitHub **Actions → Release → Run workflow** 中输入原标签重跑。

也可使用 `gh workflow run release.yml --ref master -f tag=v0.8.1` 重试，再用 `gh run watch` 选择新触发的运行。执行时替换为原发布标签。

重试从 `master` 加载发布及复用 CI 工作流，但检查、构建和打包仍检出指定标签。这样可以修正 CI 环境后重试同一份源代码，无需改变标签；功能代码修复应使用新版本发布。Windows 检查先规范化临时目录，避免 runner 的 8.3 短路径与实际文件身份不一致。

工作流可安全处理常见重试场景：

- Draft Release 已存在时会复用草稿并更新 VSIX、CLion 插件包和 OpenOCD 源码包。
- GitHub Release 已经公开时会跳过 GitHub 发布，继续执行下游商店发布；已在 VS Code Marketplace 或 Open VSX 存在的同版本会由 `--skip-duplicate` 安全跳过，只补发此前失败的商店。
- JetBrains 发布脚本使用发布者令牌查询插件 `com.bakesheep.emberprobe` 在 `intellij` 产品系列下的三个目标版本（分别带 `-windows-x86_64`、`-linux-x86_64` 和 `-mac-arm64` 后缀）。默认通道已有同版本提交时跳过上传，包括查询结果中可见的待审核提交。其他通道的同版本不影响默认通道。查询失败、响应格式异常或上传失败都会使任务失败。排查原因后可按原标签重试。

如维护者明确要求同版本修复图标等打包问题，可从包含修复的 `master` 提交执行：

```powershell
gh workflow run release.yml --ref master -f tag=v0.8.4 -F rebuild=true
```

`rebuild` 默认关闭。显式开启后，检查、原生构建、打包和上传使用本次工作流的同一个提交 SHA，仍校验五个文件与目标版本一致；通过全部门禁后替换 GitHub Release 平台安装包，保留发布说明、公开状态和原源码附件。若公开源码附件缺失或摘要不匹配，流程会终止。更改源码必须使用新版本。由于 VS Code Marketplace、Open VSX 与 JetBrains Marketplace 不允许覆盖已发布的同版本号，`rebuild=true` 会自动跳过全部商店发布 job。标签保持原有指向。发布说明应记录打包修复、构建提交与对应运行，以说明附件来源；需要同步更新商店的改动应发布新版本号。

不要删除已经发布的标签后用同一版本指向其他提交；除明确授权的打包修复外，发布构件应保持不可变。
