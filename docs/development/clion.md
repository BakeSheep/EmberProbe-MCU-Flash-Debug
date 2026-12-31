# CLion 开发与验证

插件支持 CLion 2026.1（261）及以上版本。Kotlin 宿主管理独立的 Node.js 进程。JCEF 展示侧栏、RTT 终端和 Live Watch，XDebugger 使用内置 DAP 适配器。插件 ID 为 `com.bakesheep.emberprobe`，插件和运行时沿用根目录 package.json 中的基础版本号。

## 本地构建

使用 Node.js 24、JDK 25、CMake 和 Ninja。在仓库根目录运行以下命令。Gradle 默认使用 CLion 2026.1 SDK、Java 21 工具链和 Kotlin 2.3 API 编译。缺少 JDK 21 时，Gradle 可自动下载。Windows 使用 `clion\plugin\gradlew.bat`。

```bash
npm ci
npm run bundle
node clion/host/test/run.js
clion/plugin/gradlew -p clion/plugin test buildPlugin verifyPluginStructure verifyPlugin
```

`verifyPlugin` 用同一个插件包检查编译所用的 CLion 和 `additionalClionVersions` 列出的版本，默认覆盖 2026.1、2026.2、2026.3.0.3。完整检查需为三个 IDE 及其下载缓存预留空间。使用本地安装时，将 `CLION_HOME` 或 `-PlocalIdePath` 指向包含 `product-info.json` 的 2026.1 安装目录，并用 `-PadditionalClionVersions=/path/to/2026.2,/path/to/2026.3.0.3` 指定其余版本。仅验证当前 SDK 可传入 `-PadditionalClionVersions=`。

在 CLion 的 Settings → Plugins → Install Plugin from Disk 中选择 `clion/plugin/build/distributions/emberprobe-clion-<版本>.zip`。插件使用 PATH 中的 Node.js 18 或更新版本，也可在 Settings → Tools → EmberProbe 指定 Node.js 和开发用运行时的绝对路径。修改后通过 Tools → EmberProbe → Restart EmberProbe Sidecar 重启。

发布构建使用 `buildPluginVariants`。IntelliJ Platform Gradle Plugin 的 `nativeVariants` 为各 ZIP 的 `plugin.xml` 写入系统和架构依赖以及对应版本后缀，Marketplace 据此匹配安装包。运行时版本不含平台后缀。

| GitHub 文件名后缀 | Marketplace 版本后缀 | 原生组件 |
| --- | --- | --- |
| win32-x64 | windows-x86_64 | probe-rs、OpenOCD、XR-DAP、Koffi、驱动辅助程序和 libwdi |
| linux-x64 | linux-x86_64 | probe-rs、OpenOCD、XR-DAP、Koffi |
| darwin-arm64 | mac-arm64 | probe-rs，OpenOCD 使用外部安装 |

CI 在三个平台的原生采样程序校验通过后，并行运行 CLion 插件构建和 VSIX 安装测试。CLion 任务下载本次工作流的三个原生产物，检查哈希及 Linux ABI。

Gradle 依赖缓存保留 `modules-2` 中的 CLion 安装包，省去上传和下载 `transforms` 中解压后的 IDE。新 runner 会在本地解压。编译等任务的输出单独缓存，Gradle 通过 `--build-cache` 按输入复用，仍执行插件结构和兼容性验证。

CI 运行 `node scripts/verify-clion-plugin.js`，再分别解压三个 ZIP 并用 `node clion/host/test/fixtures/runtime-smoke.js <解压目录>/emberprobe-clion/emberprobe-runtime` 校验启动、视图注册、隔离存储和退出。仅在构建目录具有对应原生组件时才包含 probe-rs 与 Windows 驱动辅助程序。使用 [发布指南](releasing.md) 的原生构建和校验步骤准备这些组件。开发 ZIP 不用于直接发布。常规 CI 不签名或上传商店。稳定版由 Release 工作流将验证过的 ZIP 提交到 JetBrains Marketplace。

## 信任和构建边界

- 宿主仅在 CLion 信任项目后启动。安全模式下不启动 Node，信任后重新打开工具窗口或重启 Sidecar。优先使用用户指定的运行时，否则使用随包运行时，找不到完整 bundle 时停止启动。
- 工作区状态保存在 IDE 系统目录下的 `emberprobe/projects/<项目规范路径摘要>`。不读取项目内的旧授权文件。全局存储仍由本机 IDE 管理。MCP 沿用主线的工作区和实例选择规则。
- 同一 Sidecar 的全局写入按调用顺序排队。跨项目修改外部烧录器信任列表时，在文件锁内重读、增删条目并原子替换文件。损坏的文件会使写入失败。锁重试使用可注入的时钟，退出时等待已入队的写入完成。
- Live Watch 按标签汇总分屏可见性。只要有一个分屏可见就保持可见状态。关闭或重启后，迟到的打开请求只清理旧标签。
- Sidecar 等待调试适配器输入流写入完成后才确认发送。单步或继续请求被适配器明确拒绝且暂停代次仍有效时，重新读取暂停上下文。传输超时或收到新的运行、停止、退出事件后，不恢复旧上下文。
- 启用烧录前构建时，先保存文档，再向上查找所选 ELF 所属的 CMake 缓存，搜索不越过项目根目录。当前支持项目内的单配置 Ninja 构建树，需要先在 CLion 中构建一次并选中 ELF。使用 PATH 中的 cmake 按相对输出路径执行精确目标构建。其他生成器、目标不明、保存失败、超时、取消和失去会话均中止烧录。构建成功后重新核对目标和烧录选择。
- 交互验收需分别验证安全模式、首次从菜单和 RTT 启动、切换项目、JCEF 主题、断点与暂停、关闭和重启。实板烧录、调试和驱动操作单独授权与记录。
