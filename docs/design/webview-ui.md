# Webview 界面设计

用户操作见[波形窗口](../guide/waveform.md#波形窗口)和[页面滚轮缩放](../guide/settings.md#页面滚轮缩放)。编写插件界面文本时遵循[界面文案规范](../development/ui-copy.md)。

## 消息路由与模块分层

`MainViewProvider`（`src/mainViewProvider.js`）仅管理 Webview 生命周期与事件转发，消息处理全部按表路由到 `src/controllers/` 下的四个路由表，再委托给 `src/composition.js` 装配的领域服务：

- `src/controllers/webviewRoutes.js`（`SHARED_ROUTES`）：侧栏与波形窗口共用的配置、变量布局、观察列表与缩放消息；
- `src/controllers/sidebarRoutes.js`（`SIDEBAR_ROUTES`）：配置、烧录与多镜像部署、探针与芯片、MCP 客户端管理（`getMcpClients`/`checkMcpConnection`/`mcpClientAction`）、内存源切换（`memorySelectSource`/`memoryRefresh`）、外设、RTOS、RTT 与侧栏数据断点（`sidebarDataBreakpoint`）；
- `src/controllers/livePanelRoutes.js`（`LIVE_PANEL_ROUTES`）：波形视口、历史导出、频谱分析（`chartFft` / `writeSpectrumCsv`）、采样时钟与样式；
- `src/controllers/rttPanelRoutes.js`（`RTT_PANEL_ROUTES`）：RTT 终端就绪快照、原始/整行输入、清屏与工作区内源码链接打开。

页面资产位于 `src/webview/`，共享格式化、指针状态与值树收口在 `src/webview/valueTree.js`（页面差异通过 adapter 注入），每页集中维护单一 `state` 对象：
- **侧栏模块（`src/webview/sidebar/`）**：`configuration.js`、`probeCard.js`、`openocdCard.js`、`chipView.js`、`bootloaderView.js`（多镜像部署，详见 [烧录与调试启动设计](flash-and-debug.md#bootloader-与多镜像部署架构)）、`memoryView.js`（双口径内存占用条）、`watchWrites.js`、`writeList.js`、`dataBreakpoints.js`（配合 `src/services/sidebarDataBreakpoints.js` 管理 DWT 监视点菜单与状态标记）、`peripherals.js`（20 Hz 实时轮询与 `requestGeneration`/`requestSvdPath` 过期守卫）、`rtos.js`、`rtt.js`、`agentControls.js` 与 `mcpClientIcons.js`（支持客户端的 `currentColor` 单色 SVG 图标）；公共卡片拖拽排序与分区通知重放分别在 `cardReorder.js` 与 `notice.js`。
- **波形页模块（`src/webview/liveWatch/`）**：`renderer.js`、`chart.js`、`chartViewportController.js`、`chartTransport.js`、`samplingSpeedControl.js`（后端驱动频率/时钟上限与流式遥测提示）、`frequencyControl.js` + `samplingRateMotion.js`、`exportDialog.js`、`importDialog.js`、`panelLayout.js`、`seriesGain.js`、`seriesStyles.js`、`backgroundIcon.js` 与 `fft*`（频谱流水线详见 [波形历史与归档设计](chart-history.md#频谱分析fft管线)）。
- **RTT 终端页（`src/webview/rttPanel/`）**：基于 `@xterm/xterm` 的多通道终端实现，详见 [RTT 设计](rtt.md#终端面板)。

## 波形面板的持久化

每个波形窗口有一个显示编号和独立的稳定观察列表键。恢复窗口时重新分配显示编号，只改变标签。变量、曲线可见性、运行时展开状态以及采样和历史范围继续使用同一个存储身份。

VS Code 首次显示隐藏 Webview 时才恢复该页面。分配编号时同时检查已注册面板与 `window.tabGroups` 内的 EmberProbe 标签，包括尚未反序列化的标签。识别中英文标题，跳过其他扩展的标签。

渲染器在启动和状态变化时通过 `setState()` 保存 `panelId` 与 `watchKey`。`liveWatch.panelBindings` 在工作区状态中保留隐藏标签的存储身份。面板处理消息前等待绑定写入完成，扩展关闭时等待待写记录落盘。

### 兼容性

- 保留 `mcu.watchList` 与 `mcu.watchList.N`。旧序列化状态有面板编号时按该编号恢复存储身份，缺少编号时尝试从本地化标题识别。
- 显示编号冲突只改变标签。原存储身份已被另一标签占用时，恢复的面板创建以 UUID 为后缀的独立观察列表，复制变量、曲线可见性和运行时展开状态。两者的采样与历史独立。
- 无可用身份且标题无法识别的旧标签打开独立空列表，旧工作区列表保留。
- 关闭标签释放显示编号。已销毁 Webview 的迟到消息不能修改复用该编号的新面板。

回归入口为 `test/chart-host.test.js` 的面板身份用例。Extension Host 测试使用真实的隐藏、未注册 Webview 标签验证编号分配。

## 曲线样式分配

自动样式在各面板内分配，恢复时重新计算。标量曲线首次启用时才分配样式，加载观察列表不会抢占样式。手动设置保存在工作区，在相应变量已启用的面板中保留其组合，包括之后隐藏的曲线。颜色和线型分别保存。从 0.9.9 起新建 `emberprobe.seriesStyles.v2` 缓存，不再读取旧版 `v1` 缓存，后续版本继续继承 `v2` 缓存。

## 视口与交互

`chartViewportController.js` 管理画布手势、适配操作和每面板最多 20 个视口快照。快照保存 X/Y 范围、适配与跟随模式、精确整数轴原点及时间窗口，坐标转换和时钟由环境传入。250 ms 内的同次滚轮操作合并为一步撤销。原始值和归一化模式互换，或快照生命周期变化时，清理不兼容的撤销项。

图表跟随的边缘容差为画布 8 像素所对应的时间，时间轴把手则用整个会话时间轴的 8 像素。指针移动小于 3 像素时保持视口不变，水平手势保持 Y 轴自动状态。页面缩放的组合键手势先于图表手势处理。

`viewport.visibleRange` 在视口边缘裁剪相邻连续线段，保留显式的 `null` 断点和原始采样点数。稀疏点之间仍可显示穿过视口的线段，视口外的极值不参与 Y 轴适配。裁剪前应用精确整数偏移。`chart.js` 根据已提交的可见统计和显示增益计算范围。居中模式的曲线占用率为 40%，适配模式保留 8% 数据边距。自动适配立即扩张，显著收缩延迟 1 秒，由绘图时钟驱动，等待期间无新样本也继续绘图。显式适配立即生效。归一化与原始值各自保存 Y 轴状态，归一化使用 0–1 范围。

时间轴右侧的纵轴适配按钮按鼠标左右键选择单次或自动，按短按或长按选择居中或全屏适配。注入的浏览器时钟控制 500 ms 长按门槛。长按触发后释放或随后兼容性点击不会重复操作。指针取消、捕获丢失、移动、失焦、页面隐藏或数据丢失都会取消长按。键盘和辅助技术点击执行单次居中，独立的向上箭头可用键盘打开四种操作的菜单。按压状态保存在当前面板的图表状态中。每种语言内部的四个菜单标签保持相同字符数。

软件回归使用 `test/chart-webview.test.js` 的模拟历史和注入时钟。

## 页面缩放

`src/webview/pageZoom.js` 管理共享缩放状态及视口、布局坐标换算。宿主通过共享消息路由提供并广播设置，页面获得焦点时重新请求。波形命中检测、面板大小调整、弹层定位、卡片排序和导出区间选择共用坐标换算。画布同步调整绘图分辨率，CSS 变量和容器查询按缩放后的有效宽度排版。

回归入口为 `test/webview-zoom.test.js` 和相关 Webview 布局测试。浏览器原型检查使用模拟样本。

## 背景图标

绘图设置的背景开关和图标由扩展的全局状态保存，并同步到当前窗口的所有波形面板。其他窗口在获得焦点时读取全局状态。导入使用宿主文件选择框，由发起请求的波形面板处理图像。

图标和开关保存在同一条记录中。每个写入者使用独立标识和递增版本号。收到自身旧版本的延迟通知时，继续使用最近确认的记录。不同窗口的版本号不能互相比较，保存时若发现其他窗口已经写入不同内容，则报告冲突并保留对方的修改。

只保存裁去透明边距后的透明度蒙版，最长边不超过 512 像素。移除背景时只处理与图像边缘连通的区域。
