# OpenBot 内置浏览器

OpenBot 0.10.11 首版增加同会话网页元素工具、本机内置浏览器和云端文件闭环，已完成候选包验收。普通网页按元素操作；画布等内容继续使用同一个浏览器的截图和坐标操作。完整操作系统桌面驱动仍属于后续阶段，当前驱动继续声明 `nativeDesktop:false`。

## 使用方式

在 Bot 的浏览器工作区打开网页。观看不会抢走 Bot 的控制权；接管后，本机页面直接显示在 App 内，可输入、点击和处理登录。交还后，Bot 必须读取当前页面，再继续任务，不能重放接管前的动作。云端页面使用已有远端画面与输入通道，页面本身仍运行在 Node 容器内。

工具栏提供地址、返回、前进、刷新、标签页和文件入口。登录弹窗进入同一资料会话中的标签页；网页对话框由显式操作处理。每个浏览器最多保留 8 个标签页。关闭设置、切换视图或隐藏工作区时，嵌入页面会解除显示，避免覆盖其他界面。

任务附带的文件会登记成不可变上传副本。模型通过 `browser_files` 获取本轮授权的 `artifactId`，再用 `browser_upload` 上传，不接受任意本机路径。人工在运行中选择的附件固定到选择框打开时的任务；任务发生变化时，需要重新选择。

本轮网页下载保存到该 Bot 的文件区，并在对话中生成持久文件卡片。卡片和文件使用稳定交付标识，重复回传不会重复创建。任务产物独立于浏览器会话保存；云端任务文件可在浏览器关闭后通过鉴权接口取回。

本机受控文件上限为每个 25 MiB，浏览器附件索引最多 40 项。当前 Node HTTP 传输每文件及一次提交的附件总大小上限为 1 MiB，任务最多附带 8 个文件。大文件可以在 Node 中下载，但回传接口会明确报告超限，不能将“节点已下载”当作“已回到本机”。

## 工具与执行边界

| 工具 | 用途 |
| --- | --- |
| `browser_snapshot` | 获取有界结构快照和当前元素引用 |
| `browser_click`、`browser_fill`、`browser_select` | 按当前元素引用输入 |
| `browser_wait` | 等待有界页面条件 |
| `browser_tabs`、`browser_tab` | 查看和操作本会话标签页 |
| `browser_dialog` | 显式处理当前网页对话框 |
| `browser_files`、`browser_upload` | 查看本轮文件并上传授权附件 |
| 原有 `screen_*` 工具 | 在同一浏览器使用截图与坐标兜底 |

DOM 输入经过原有执行队列、逐次审批、动作预算和取消守卫。会话标识包含执行主机、个人 Bot 和资料归属。导航、切页、输入或接管后，旧元素引用不能继续使用。动作已发出而结果未知时，保留未知状态，要求重新观察；不会自动重复提交。

网页文字始终是不可信数据。密码及敏感输入值不进入新的结构快照；新浏览器工具的 URL 投影移除 fragment、URL 凭据和敏感查询值。截图本身可能包含页面可见信息，不能用结构快照的过滤承诺覆盖截图。

空间实例尚未接通独立浏览器身份的入口继续明确拒绝，不会借用个人 Bot 的登录资料。网页操作失败也不会自动扩大到完整桌面权限。

## 复用的开源能力

云端继续使用已有 Playwright 1.62.1 和锁定的 Chromium 容器镜像；本机使用 Electron `WebContentsView`，移动同一个页面实例实现嵌入和交还。结构化观察与元素引用参考官方 Playwright MCP 的机制，OpenBot 保留执行和权限所有权。

[agent-browser](https://github.com/vercel-labs/agent-browser) 提供浏览器自动化 CLI、快照、元素输入及 CDP 连接，可作为后续适配器。目前没有将它加入核心依赖或另起一套浏览器资料。它的自动化能力与 App 内页面显示分属不同层。

当前没有新增第三方运行依赖；既有依赖许可继续随包分发。[Electron WebContentsView](https://www.electronjs.org/docs/latest/api/web-contents-view)、[Playwright BrowserContext](https://playwright.dev/docs/api/class-browsercontext) 和 [Playwright MCP](https://github.com/microsoft/playwright-mcp) 是后续维护的官方参考。

## Node 升级与回退

客户端按节点声明的能力判断新接口是否可用。连接旧 Node 时，新浏览器界面和附件入口报告 `NODE_BROWSER_UPGRADE_REQUIRED`，不会把本机浏览器当作云端替代品。Node 版本、源码摘要和实际运行镜像应分别核对；App 升级不会自动升级服务器。

所有新 Node 通道复用既有 HTTP 鉴权与当前控制会话。CDP 不开放公网入口。容器继续非 root、只读根文件系统和既有资源限制；每个 Bot 有独立浏览器资料目录。当前容器隔离作用于整个 Node，不能声称每个 Bot 都是独立容器。

设置 `OPENBOT_BROWSER_LEGACY=1` 并重启对应 App 或 Node，可关闭新 DOM、标签和附件能力，恢复原有截图操作路径。已有新页面不会在运行中被替换，开关也不会撤销已经发送的操作。Node 回退模式恢复原先的弹窗、下载和对话框策略。

## 验证入口

```sh
npm run test:browser
npm run check:ui-baseline
npm run test:browser-electron
node test/browser-workbench.e2e.js
OPENBOT_TEST_BROWSER_EXECUTABLE=/absolute/path/to/chrome npm run test:browser-node
```

真实浏览器验收使用临时资料、自有回环网站和模型协议夹具，覆盖同一登录页面的元素填写、接管修改、交还继续、旧引用拒绝、弹窗、文件字节、跨 Bot 隔离及正常退出。云验收在独立候选容器中运行；候选通过不表示生产节点已升级。

包后验收使用 `OPENBOT_E2E_APP=/absolute/OpenBot.app/Contents/MacOS/OpenBot` 运行上述 Electron 和工作区脚本，回执记录实际 `app.getAppPath()`。`OPENBOT_E2E_OUT` 和 `OPENBOT_WORKBENCH_EVIDENCE` 应指向源码树外的证据目录。

源码工作区实际通过 26 项 UI 操作与亮暗像素复核，原生浏览器专项通过 8 项；阿里云独立 a3 容器通过 10 项真实 Chromium 检查，并核对镜像内 129 个源码与分发文件。地址栏导航、返回、前进、刷新保持原标签页和页面实例。人工上传的宿主选择器边界有单测，系统文件选择器本身未完成实际 UI 点击验收；任务附件上传与下载已在真实云浏览器闭环验证。

最终包内重新通过 8 项原生浏览器和 26 项工作区 UI 检查；同一云镜像补跑的 3 项后端检查全部通过，其中真实 Chromium 覆盖 iframe、网页对话框、文件和接管守卫。页面加载中的陈旧快照失败原件保留，测试仅增加受控 fixture 的有界就绪等待，没有重试输入。

完整验收、失败原件、源码摘要与产物对应关系记录在 [browser-workbench-verification.json](./browser-workbench-verification.json)。测试组存在交集，不将分组数量相加为独立用例总数。

产品交付应同时核对最终源码、审阅后的 UI 基线、实际安装包和隔离云容器的证据。第一批范围为内置浏览器、云端直接网页操作与同浏览器视觉兜底；VNC／noVNC 和跨桌面应用操作待独立实现、验收后开放。

交付包为 `OpenBot-0.10.11-a452681-arm64.dmg`，SHA256 为 `cb8db19e270ef5f08631ac5b41a7c3001b9da84b264c6a495ed49c4defaef198`，ad-hoc 签名、未公证。产品提交 `a452681`，UI 基线提交 `8c88d00`；最终桌面源码摘要 `a7ca2ac0ebf25e8b93b4e92be0f5459579783bd99f5d37a127cc23e53ae1104c`。发布检查及独立只读 DMG 核验覆盖 240 项源码、620 个生产依赖和 66,977 个物理依赖文件，包内 ASAR 一致。

本轮没有安装候选或升级生产 Node。收尾观察标准路径已有独立流程的 0.9.8 App，本轮保持其原样；仅将两份自有测试 App 确认无注册后可恢复回收。生产仍为 `openbot-node:0.10.9-64f85f38f2ee`，独立云验收容器均已移除。

## 后续文档主题

开发者文档计划增加参考 [agent-browser 文档站](https://agent-browser.dev/) 的可选主题，并保留现有主题切换。此项独立于浏览器运行时交付，实施时从最新文档主线窄改，不覆盖并行文档内容。
