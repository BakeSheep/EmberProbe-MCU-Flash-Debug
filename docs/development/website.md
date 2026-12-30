# 官网开发与发布

官网源码在 `website/`，使用静态 HTML/CSS/JavaScript。中文在站点根路径，英文在 `en/`，安装跳转页在 `install/` 和 `en/install/`（供 GitHub README 等外部链接跳转到 `vscode:extension/...` 并提供网页兜底）。默认项目地址是 https://bakesheep.github.io/EmberProbe-MCU-Flash-Debug/。

## 本地预览与校验

使用 Node.js 24 LTS。

```sh
npm ci
npm run site:build
npm run site:serve
npm run site:check
node test/website.test.js
```

打开终端给出的地址（默认端口 8086）。预览故意使用 GitHub 项目子路径，以便发现根路径资源引用。`site:serve` 只监听本机；可用 `npm run site:serve -- 8090` 改端口。

`site:build` 只替换 `website/dist/`，不改扩展的 `dist/`。网站产物被忽略，不提交，也不加入 VSIX。`site:check` 会重新构建并检查页面、资源、海报、锚点及图片替代文本。

## 内容

双语文案在 `website/content.js`，HTML 模板在 `website/template.js`，样式和交互在 `site.css`、`site.js`、`motion.js`。页脚显示 `package.json` 的版本号。当前版本在 `CHANGELOG.md` 中尚无带日期的版本章节时，页脚加上 `beta` 标记。文案写用户得到什么，不写操作步骤和实现细节（时序、协议、内部回退等留给 `docs/guide/`）；事实仍以 `docs/guide/` 为准。

录屏场景默认按章节 `id` 查找，也可用 `clip` 指定。录屏进度条的分段取自 `timeline.json` 中该场景的 `steps`。配置区的厂家和芯片系列共用 `content.js` 的 `chipVendors`，按内置 OpenOCD 的目标配置维护。

### 采样专题区

采样在首页是一个带 `zone` 字段的章节（`id: "sampling"`），由 `template.js` 的 `samplingZone` 渲染，顶部导航只占一个入口。区内直接展示四个小节：

- `modes`（`#sampling-modes`）：侧栏观测与波形图采样两张等宽对比卡，每张以真实界面截图（`mode-sidebar`、`mode-chart`）开头，按数据、记录、窗口三项对照。静默采样放在卡片下方独立的通栏区域，以隐藏、记录、重新显示三步说明，并注明只属于波形窗口。
- `states`（`#sampling-states`）：独立运行、调试运行中、断点暂停时三行，每行有自己的录屏（`sampling-standalone`、`sampling-debug`、`sampling-break`）、图标、编号和颜色（青绿、琥珀、红），录屏左右交替。
- `types`（`#variables`）：把各类型的 EmberProbe 侧栏截图（`type-*`）按高度平铺成两列。`type-pointer` 在同一卡片中展示数据指针解引用与 C++ 引用的直接读取。`type-stl` 展示查看列表中展开的 STL 容器成员。
- `chart`（`#waveform`）：挂 `waveform` 录屏，另有功能网格和右键菜单、CSV 导出两张截图；截图保留替代文本，不显示图下注释。

文案只写卖点。采样率不写具体档位：波形窗口的采样率可自定义，也可选不限速。

变量写入是独立章节（`#write`）。`variables` 录屏展示调整目标转速，`write-member` 截图同时显示指针所指成员及写入后的回读值。

专题区沿用全站的白底、灰色边框、中性截图背景和阴影，不另设绿色章节边界。开场只保留局部淡青绿光晕，标题略大于普通章节；其他小节沿用全站字号与间距。独立的 `--sampling-accent`（`#0b8a7e`）与 `--sampling-dark` 用于波形、采样率、功能图标和标记，不覆盖全站品牌色变量；导航和播放控件沿用橙色。区内的小动画都只在 `.motion` 下生效，减少动画模式下直接显示完整的静态页面：

- 开头的波形入场后循环扫描，光标后面的一段曲线加亮（SVG 遮罩 `#scope-sweep` 和 `.scope-cursor` 用同一套时序）。背景光晕保持静态。
- 数字卖点进入视口时扫过一次高光。静默采样的圆点在视口内循环扩散。
- 三种状态进入时，色条自上而下画出，图标弹出，编号滑入。随后分别循环演示曲线绘制、继续按钮前推和断点脉冲。
- 循环动效离开视口、进入全屏或切到后台标签页时暂停。
- 支持悬停的设备上，卡片悬停时轻微上浮，方形标记转成菱形。上浮用 `translate`，不影响入场动画的 `transform`。

新增文案出现新汉字时要重新生成字体子集，否则 `test/website.test.js` 会失败。源字体不在仓库中：

```sh
FONTS=<源字体目录> node website/capture/fonts.js
```

### Agent 客户端与 MCP 能力

Agent 配置录屏下方平铺支持的客户端 Logo，再按六种任务展示 MCP 能力卡片。每张卡片显示图标、任务说明、能力标签与工具数量，使用原生 `details` 展开完整能力说明和工具名，支持键盘操作，不依赖 JavaScript。`content.js` 的 `agentClients` 和 `mcpTools` 供两种语言共用；具体能力说明放在各语言的 `agent.capabilities`，任务分组在 `agent.groups`。分组需覆盖 `src/mcp/tools.js` 的所有工具且不重复，网站测试会检查两种语言渲染出的完整工具列表。

Logo 在 `website/assets/clients/`，来源版本、品牌说明与 MIT 许可分别记录于 `NOTICE.txt` 和 `LICENSE`，构建时合并到 `credits.txt`。新增客户端时需同步更新本地 SVG、来源记录和客户端列表。

## 静态媒体

首页使用 `website/assets/media/` 中已提交的录屏、海报和截图。录屏采用模拟数据，不能作为硬件实测依据。替换素材时同步更新中英文与窄屏版本，并核对 `timeline.json` 中的尺寸、时长和分段。

首页首图使用 `website/assets/media/hero.png`。社交分享图由 `website/capture/og.js` 生成。先构建站点，再将 `LIB` 指向已安装 `playwright-core` 的目录并运行该脚本。

## GitHub Pages

仓库 Settings → Pages → Build and deployment 选择 **GitHub Actions**。需要仓库管理权限；CLI 登录可通过 `gh auth status` 检查，需要时由维护者执行 `gh auth login -h github.com`。不要把凭据写入仓库。

独立的 Website workflow 在 PR 中构建和检查，相关文件推送到 `master` 后自动部署，也可手动触发。GitHub `github-pages` environment 仅允许 `master` 部署。站点不调用 Agent Bridge、不连接探针、不需要服务端密钥。

首次部署后检查根首页、`en/`、`install/`、`en/install/` 的直接访问与刷新，确认无资源 404，检查安装、文档、GitHub 链接，以及手机布局和减少动画设置。

回滚网站时，撤销造成问题的网站提交并推送，让 Pages 发布新产物；不要重定向已发布的扩展版本标签。官网发布与扩展 Release workflow 独立。
