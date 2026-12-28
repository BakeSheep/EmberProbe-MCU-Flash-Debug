# 官网开发与发布

官网源码在 `website/`，使用静态 HTML/CSS/JavaScript。项目地址为 https://bakesheep.github.io/EmberProbe-MCU-Flash-Debug/。中文首页在根路径，英文在 `en/`。首页和 README 共用 `install/` 与 `en/install/`。桌面请求打开 VS Code，无法从网页确认安装结果。触屏移动设备优先显示网页商店。两种路径均保留手动安装入口。引导教程在 `demo/` 与 `en/demo/`，旧的 `demo/?lang=en` 链接仍可用。

## 本地预览与校验

使用 Node.js 24 LTS。

```sh
npm ci
npm run site:build
npm run site:serve
npm run site:check
node test/website.test.js
node test/mockup.test.js
```

打开终端给出的地址（默认端口 8086）。预览故意使用 GitHub 项目子路径，以便发现根路径资源引用。`site:serve` 只监听本机；可用 `npm run site:serve -- 8090` 改端口。

`site:build` 先执行 mockup 构建，再复制到 `website/dist/demo/editor/`，并仅给网站中的模拟器页面加上 noindex。它只替换 `website/dist/`，不改扩展的 `dist/`。网站产物被忽略，不提交，也不加入 VSIX。`site:check` 重新构建并检查所有 HTML、语言互链、站点图、CSS 资源、海报、锚点、仓库内链接、共享图片清单和录屏大小。项目子路径中的 robots.txt 不能替代域名根路径的 robots.txt。站点图只列双语首页。

## 内容

双语文案在 `website/content.js`，HTML 模板在 `website/template.js`，样式和交互在 `site.css`、`site.js`、`motion.js`。页脚显示 `package.json` 的版本号。当前版本在 `CHANGELOG.md` 中尚无带日期的版本章节时，页脚加上 `beta` 标记。文案写用户得到什么，不写操作步骤和实现细节（时序、协议、内部回退等留给 `docs/guide/`）；事实仍以 `docs/guide/` 为准。

录屏场景默认按章节 `id` 查找，也可用 `clip` 指定。录屏进度条的分段取自 `timeline.json` 中该场景的 `steps`。配置区的厂家和芯片系列共用 `content.js` 的 `chipVendors`，按内置 OpenOCD 的目标配置维护。

### 采样专题区

采样在首页是一个带 `zone` 字段的章节（`id: "sampling"`），由 `template.js` 的 `samplingZone` 渲染，顶部导航只占一个入口。区内直接展示四个小节：

- `modes`（`#sampling-modes`）：侧栏观测与波形图采样两张等宽对比卡，每张以真实界面截图（`mode-sidebar`、`mode-chart`）开头，按数据、记录、窗口三项对照。静默采样放在卡片下方独立的通栏区域，以隐藏、记录、重新显示三步说明，并注明只属于波形窗口。
- `states`（`#sampling-states`）：独立运行、调试运行中、断点暂停时三行，每行有自己的录屏（`sampling-standalone`、`sampling-debug`、`sampling-break`）、图标、编号和颜色（青绿、琥珀、红），录屏左右交替。
- `types`（`#variables`）：把各类型的 EmberProbe 侧栏截图（`type-*`）按高度平铺成两列。`type-pointer` 在同一卡片中展示数据指针解引用与 C++ 引用的直接读取。`type-stl` 展示查看列表中展开的 STL 容器成员。
- `chart`（`#waveform`）：挂 `waveform` 录屏，另有功能网格和右键菜单、CSV 导出两张截图；截图保留替代文本，不显示图下注释。

首页区分侧栏目标刷新率与波形窗口请求频率。不限速仅适用于独立采样。各后端的精确请求范围放在教程和指南中。提醒读者在退出前导出本次会话的数据。

变量写入是独立章节（`#write`）。`variables` 录屏展示调整目标转速，`write-member` 截图同时显示指针所指成员及写入后的回读值。

专题区沿用全站的白底、灰色边框、中性截图背景和阴影，不另设绿色章节边界。开场只保留局部淡青绿光晕，标题略大于普通章节；其他小节沿用全站字号与间距。独立的 `--sampling-accent`（`#087267`）与 `--sampling-dark` 用于波形、采样率、功能图标和标记，不覆盖全站品牌色变量；导航和播放控件沿用橙色。区内的小动画都只在 `.motion` 下生效，减少动画模式下直接显示完整的静态页面：

- 开头的波形入场后循环扫描，光标后面的一段曲线加亮（SVG 遮罩 `#scope-sweep` 和 `.scope-cursor` 用同一套时序）。背景光晕保持静态。
- 数字卖点进入视口时扫过一次高光。静默采样的圆点在视口内循环扩散。
- 三种状态进入时，色条自上而下画出，图标弹出，编号滑入。随后分别循环演示曲线绘制、继续按钮前推和断点脉冲。
- 循环动效离开视口、进入全屏或切到后台标签页时暂停。
- 支持悬停的设备上，卡片悬停时轻微上浮，方形标记转成菱形。上浮用 `translate`，不影响入场动画的 `transform`。

新增汉字后重建字体子集。`test/website.test.js` 将文案、模板和教程与字符清单对照，`check-assets.py` 还会读取 WOFF2 的字符映射。使用 Python、fonttools 4.61.1 和 brotli 1.2.1。源字体不随仓库分发。仅更新中文时，将 [Noto Sans SC 2.004](https://raw.githubusercontent.com/google/fonts/main/ofl/notosanssc/NotoSansSC%5Bwght%5D.ttf) 存为 `NotoSansSC-VF.ttf` 并核对 SHA-256 `a3041811a78c361b1de50f953c805e0244951c21c5bd412f7232ef0d899af0da`。上游 main 可能变化，更新字体版本时重新记录哈希。保留现有 Inter 4.001 和 JetBrains Mono 2.211 子集。

```sh
FONTS=<源字体目录> node website/capture/fonts.js --cjk-only
```

### Agent 客户端与 MCP 能力

Agent 配置录屏下方平铺支持的客户端 Logo，再按六种任务展示 MCP 能力卡片。每张卡片显示图标、任务说明、能力标签与工具数量，使用原生 `details` 展开完整能力说明和工具名，支持键盘操作，不依赖 JavaScript。`content.js` 的 `agentClients` 和 `mcpTools` 供两种语言共用；具体能力说明放在各语言的 `agent.capabilities`，任务分组在 `agent.groups`。分组需覆盖 `src/mcp/tools.js` 的所有工具且不重复，网站测试会检查两种语言渲染出的完整工具列表。

Logo 在 `website/assets/clients/`，来源版本、品牌说明与 MIT 许可分别记录于 `NOTICE.txt` 和 `LICENSE`，构建时合并到 `credits.txt`。新增客户端时需同步更新本地 SVG、来源记录和客户端列表。

## 录屏

首页录屏全部来自 mockup 的真实前端，是提交到 `website/assets/media/` 的产物，CI 不录制。画面数据是模拟数据，不能作为硬件实测依据。前端或 mock 行为改变后需要重录对应场景。

录屏封面接近视口时才加载。播放器在同一时间选择一段录屏，停止滚动后才加载并自动播放，手动点击播放则立即开始。封面保留到视频首帧出现，再淡出。切换到后台标签页时暂停播放，启用减少动画时可手动播放。

录屏卡片只在视口附近时参与弹簧动画：入场和离场时跟随滚动倾斜，指针靠近或悬停时磁吸倾斜、上浮并联动独立浮影，靠近边框时点亮基于合成层位移的橙色光边；悬停控制栏或指针停稳 1.8 秒后画面自动摆正，收敛、离屏或后台时停止动画循环。桌面工具卡片只在滚动接近工具区时计算位置，且只有中间的当前卡片响应指针倾斜与光边。

首页使用 `hero-<lang>.webp` 与同一画面半分辨率的 `hero-<lang>-narrow.webp`，按实际显示尺寸和像素密度选择，点击可查看原图。画面来自模拟器，展示完整编辑器、波形和 FFT。更新图标、首图或分享文案后先核对 `media/icon.png` 和紧凑版 `website/assets/icon.png`，再构建、执行 `website/capture/og.js` 并目检两张 1200×630 分享图。脚本检查标题与截图的间距，并同步 `artwork.json`。

录制依赖 ffmpeg，制品检查还需要 ffprobe。Playwright 和 axe-core 安装到独立目录，不加入扩展依赖。以下命令用于 POSIX 终端。

```sh
export LIB="$PWD/test-results/website-tools"
npm install --prefix "$LIB" --ignore-scripts playwright-core@1.62.1 axe-core@4.14.1
node "$LIB/node_modules/playwright-core/cli.js" install chromium firefox
node website/capture/record.js --preview waveform rtt
node website/capture/record.js hero waveform agent rtt
npm run site:build
node website/capture/og.js
python website/capture/check-assets.py
npm run site:check
```

需要指定已安装的 Chromium 时，可设置 `CHROMIUM=<可执行文件路径>`；未设置时使用 Playwright 默认浏览器。ffmpeg 不在 PATH 时，可设置 `FFMPEG=<可执行文件路径>`。

`--preview` 每 0.5 秒存一帧到 `test-results/website-capture/`，用来核对操作时序。不写语言时录中英文，不写场景时录全部，约需 30 分钟。

- 时钟由 Playwright 控制并逐帧推进，等待时间可以在场景中用 `skip` 缩短。场景只用选择器定位，中英文共用同一份脚本。
- 场景的 `window` 是页面上的显示尺寸。录制使用 2 倍像素，编码时不缩放，所以静止时视频按 1:1 显示。
- “其他功能”的 `rtt` 场景先在侧栏启动 RTT 并开启保存日志，再收起侧栏，完整展示终端日志及 `status` 命令回应。桌面和窄屏各录一遍，中英文共四段；录制结束会检查保存状态和命令回应，防止把操作失败的画面导出。
- 单段不超过 2 MB，全部不超过 60 MB。超出时先缩短时长，再提高场景的 `crf`。
- `still: true` 的场景（首图）只在 `poster` 秒截一张无光标的图，输出 `hero-<lang>.webp` 和窄屏图，不编码视频。首图展示完整编辑器，首页保留整张截图的轻微 3D 透视和鼠标响应，不另加局部浮层，不持续缩放，也不设置常驻 `will-change: transform`。窄屏和减少动画模式关闭鼠标响应。
- 带 `cropTo: {on, to, pad}` 的静态场景按海报帧上选择器匹配元素的外接框裁剪（`on` 是 `sb` 侧栏、`lw` 波形窗口或 `page`）。`timeline.json` 中这类条目按语言记录 `zh`/`en` 尺寸，输出 `<场景>-<lang>.webp`。`mode-*`、侧栏的 `type-*`、`write-member` 和 `chart-*` 使用这一流程。
- 社交分享图由 `website/capture/og.js` 生成，需要先构建站点。

## 引导教程

`website/tour-data.js` 定义章节和步骤，`website/demo.js` 负责运行。每章重新创建模拟器 iframe，切换语言保留当前章节并从该章第一步开始。高亮框需要可操作的真实控件。跳过前置操作会同时跳过依赖步骤，加载失败可重试。宽度不超过 900 像素时默认展示录屏链接，可手动加载模拟器。短视口和开启减少动画时，首页工具卡以网格展示。播放器按需下载视频，无脚本或播放失败时展示文字说明。

修改 mock、前端选择器或教程步骤后，用真实鼠标键盘走完全部章节：

```sh
npm run site:build
node website/capture/check-browser.js
TOUR_SHOTS=test-results/tour node website/capture/check-tour.js
TOUR_SHOTS=test-results/firefox node website/capture/check-tour.js --firefox
TOUR_WIDTH=1024 TOUR_HEIGHT=768 node website/capture/check-tour.js waveform
TOUR_WIDTH=1024 TOUR_HEIGHT=400 node website/capture/check-tour.js waveform
TOUR_WIDTH=1024 TOUR_HEIGHT=720 node website/capture/check-tour.js --firefox waveform
```

`check-tour.js` 从双语首页进入，使用真实鼠标和键盘验证每种语言 11 章、40 步，连续点击下一章，失败时不自动跳过。验证模拟烧录的最终校验结果、无效输入后的变量回读，以及取消、失败、重试后的 CSV 下载事件、表头和样本。模拟器只确认已发起下载，无法确认用户最终保存到磁盘。Firefox 也检查时间轴手柄的鼠标拖动和方向键是否改变选中范围。变更布局后还应按 901、1280、1366、1920 等宽度复查波形步骤。`check-browser.js` 覆盖移动设备、无脚本、视频重试、末章先做、切换语言、连续切章、跳步依赖、滚动后重新定位、教程脚本与模拟器加载失败后重试、键盘和减少动画。触屏测试在截图延迟加载前后核对双向切换语言时的 RTT 标题和正文落点。安装检查拦截 `vscode:` 请求，未调用外部应用。浏览器需支持 H.264 才能验证成功播放。脚本会对教程页、模拟外壳、配置侧栏和波形窗口分别运行 axe，另用 Ctrl+Shift+P 检查双语命令面板。浏览器模拟器的可访问性调整只作用于 mockup，扩展内的 Webview 仍需单独验证。

mockup 支持可选参数 `lang=zh|en` 和 `theme=light|dark`。非法语言回退中文，非法主题沿用原存储值或深色默认值。显式主题不修改已保存偏好。模拟外壳按语言渲染菜单、主要操作与提示。练习数据和示例文件保留原内容。

## GitHub Pages

仓库 Settings → Pages → Build and deployment 选择 **GitHub Actions**。需要仓库管理权限；CLI 登录可通过 `gh auth status` 检查，需要时由维护者执行 `gh auth login -h github.com`。不要把凭据写入仓库。

独立的 Website workflow 在 PR 中构建和检查，相关文件推送到 `master` 后自动部署，也可手动触发。GitHub `github-pages` environment 仅允许 `master` 部署。站点不调用 Agent Bridge、不连接探针、不需要服务端密钥。

首次部署后检查根首页、`en/`、`install/`、`en/install/`、`demo/`、`en/demo/`、`demo/?lang=en` 的直接访问与刷新，确认无资源 404，检查安装、文档、GitHub 链接，以及手机布局和减少动画设置。

回滚网站时，撤销造成问题的网站提交并推送，让 Pages 发布新产物；不要重定向已发布的扩展版本标签。官网发布与扩展 Release workflow 独立。
