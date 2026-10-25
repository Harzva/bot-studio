# OpenBot 共享主机云桌面

OpenBot 1.0.2 已正式安装到 `/Users/mac/Applications/OpenBot.app`，云端桌面采用一台 Linux 主机上的多路 Xvfb。系统、软件、CPU、内存、磁盘和指定工作目录共享；每个 Bot 独立显示、控制会话和浏览器资料。无需为 Bot 创建 VM 或容器。

## 组成与生命周期

- 一个 `shared-host.js` 管理进程承载多个 `DesktopRuntime`，每个 Bot 保留独立 Unix socket。沿用 Node 执行通道、逐 Bot 桌面授权、接管、取消、会话代次和动作回执。
- Xvfb 使用 `-displayfd` 自动选择空闲显示编号；不再固定 `:99`。每路独立 Xauthority、D-Bus、XDG_RUNTIME_DIR 和临时目录。
- 开启桌面只启动 Xvfb、D-Bus 和关闭合成效果的 xfwm4。文件管理器 Thunar、编辑器 Mousepad、Chromium 均按需启动，不常驻面板或桌面背景进程。
- Chrome 的 `user-data-dir` 固定在该 Bot 的持久 home 中。同一会话重复打开复用现有浏览器；关闭桌面退出该会话进程，保留浏览器资料和工作文件。站点自身的 Cookie 过期、退出登录仍按站点规则处理。
- 清理只针对本次会话标记和重新核对的进程身份，禁止按 Unix 用户批量杀进程。systemd 的整个管理服务停止也会清理其进程组范围；服务意外退出后不得重放业务动作。

本次Chrome异常退出修复保留X11和D-Bus，先向精确匹配的浏览器窗口发送正常关闭请求，并将等待资料写入的宽限期延长到10秒；上层关闭超时同步延长。只读取真实profile关闭状态，不修改Preferences来掩盖旧崩溃，也不默认恢复全部历史标签页。

不同 Bot 是同一主机上的互信应用。显示和 profile 分离防止正常操作串线，不提供 VM、容器或内核级安全隔离。共享目录内的文件会互相可见，独立 profile 也不代表相同 Unix 用户无法读取彼此资料。

向导可选择 1–50 个 Bot，这是配置数量上限，不是同时打开 50 个浏览器的容量承诺。总内存、已有业务及网页负载共同决定实际并发；2 GiB 主机应先按单个活跃浏览器的轻页面验证，再按实测增加负载。

## 默认主机与多节点

用户确认的配置模型是“默认云主机 + Bot 单独覆盖”：大多数 Bot 继承默认节点，个别 Bot 可指定其他节点；每台节点内部仍共享系统并分配独立桌面。跨主机通过网络派发任务和传递文件，内存不会合并成一个池，浏览器资料迁移也需要单独处理。

App 保存多个 Node 连接，并维持各自的控制会话、心跳、任务游标和授权队列。未单独指定主机的云 Bot 使用默认节点；`nodeHostId` 非空的 Bot 固定在指定节点。既有单节点配置在读取时兼容，下次明确保存时迁移；令牌仅对所选节点同源复用，安全视图只返回掩码。

在节点设置中选择已保存主机，可独立连接、断开或设为默认；通过“连接云端”添加其他主机。Bot 的执行位置可选择默认主机或指定主机。切换涉及的 Bot 有运行中任务、待核查结果或已打开的浏览器/桌面时会拒绝修改。目标主机必须已连接并存在同 ID 的可执行 Bot；不会自动复制模型凭据、账号登录态、工作文件或创建新主机。原有明确绑定保留，不会随默认主机改变。

远端任务描述固定主机身份及连接凭据摘要；断线和配置改变不会把原任务自动改投其他主机。不同主机同名的任务与授权 ID 通过主机范围区分，断开一台不会清空另一台的任务视图。多个 SSH 隧道可并存，应用重启只恢复传输，执行控制仍需明确连接。

## 使用

管理员按 [共享主机部署说明](../deploy/desktop/README.md)配置原生 Node 和桌面管理服务。App 的连接和桌面入口保持原位。

1. 连接目标 Node。为需要用电脑的 Bot 显式开启 `desktopEnabled`；模型操作还需 `toolsEnabled`。健康检查不会自动授权。
2. 点击“启动桌面”。按需打开编辑器、文件管理器或浏览器，画面仍为 1280×820。
3. 查看和放大不抢占控制。人工点击“接管桌面”后重新截图，再执行点击、按键和中文文本输入。
4. “交还 Bot”会使接管期间的旧输入失效；Bot 必须重新观察。操作回执未知时只重新观察，不自动重发。
5. “关闭桌面”等待当前 Bot 的图形进程退出，其他 Bot 继续运行。关闭放大视图或隐藏页面只停止观看，不终止桌面。

现有截图通道按需刷新，不新增 VNC、noVNC、Xpra、视频或音频远控。所有截图和输入绑定 Bot、runtime、session、控制代次与画面版本，模型不能指定任意 DISPLAY、socket、程序或 profile 路径。

## 共享文件与浏览器资料

默认共享工作目录为 `/var/lib/openbot-workspace`；Bot 的应用资料位于 `/var/lib/openbot-desktops/<botId>`。所有 Bot 的文件管理器从同一工作目录打开。

现有导入/导出约束保留：每文件最多 1 MiB、第一层最多 1000 个普通文件、不跟随符号链接/多硬链接、不覆盖同名文件，导出校验字节数和 SHA-256。导入仍由原生文件选择器明确选择，受当前桌面控制权约束。

云桌面 Chromium 与 Node 内置浏览器仍各自保存 profile，不复制登录态，也不让两个运行实例同时写同一 Chrome 资料目录。

## 部署与验收边界

同一份管理员 `desktop.json` 的 Bot→socket 映射供 Node 与管理进程读取，保留 v1 协议及 `linux-desktop-v1` 启用门槛。每 Bot 一个控制地址只是轻量路由，不是一个容器或一个 Node。重启后运行时和会话身份重新核对，不恢复旧业务输入。

旧容器发行的历史证据保留在 [初版回执](cloud-desktop-verification.json)、[交互修复](cloud-desktop-polish-verification.json)及[第二轮修复](cloud-desktop-refinement-verification.json)。它们不构成本次共享主机发行的验收；此前共享主机候选结果保留在 [候选回执](cloud-shared-desktops-verification.json)，正式部署与实际安装另见 [1.0.2正式回执](cloud-shared-formal-verification.json)。历史回执中的“未安装”和未解决的旧验收失败按当时范围保留，不覆盖本节记录的新事实。

`test/desktop-node.e2e.js` / `test:cloud-desktop-live` 仍是历史容器路径的验收夹具，不应直接用于共享主机的正式目录。原生向导会在写入前检查 SSH 与 PID 1 的网络命名空间是否一致。`aliyun-ts` 的 SSH 位于既有 `headscale-node` 网络中，当前向导仍会拒绝这个特殊拓扑。早期在该机使用专属目录与瞬态服务进行验收；后续正式部署使用经过核验的专用部署工具，不能据此称向导已支持该拓扑。

## 2026-10-25 正式部署与安装

两台主机分别运行一个原生 Node 服务和一个共享桌面管理服务，均采用专用非 root 账号。本次正式部署没有新建 VM 或容器；Wave 已有生产 Node、其他服务与容器保持原身份和启动状态。

| 用途 | 个人默认主机 | VerifyBot指定主机 |
| --- | --- | --- |
| SSH入口 | `aliyun-ts` | `wave-aliyun` |
| 远端回环端口 | `127.0.0.1:4718` | `127.0.0.1:17418` |
| Node服务 | `openbot-node.service` | `openbot-shared-node.service` |
| 桌面管理服务 | `openbot-desktops.service` | `openbot-shared-desktops.service` |
| 共享工作目录 | `/var/lib/openbot-workspace` | `/var/lib/openbot-shared-workspace` |
| 每Bot资料根目录 | `/var/lib/openbot-desktops` | `/var/lib/openbot-shared-desktops` |

个人主机的两个服务显式加入已有 `/run/netns/headscale-node`，并依赖已有网络服务；没有修改该网络或 SSH 服务。Wave 的新增原生实例使用独立账号、目录、服务名和17418端口，与既有4718生产节点并存。模型连接经私有通道写入新节点的受保护配置，令牌和凭据不进入公开回执。

正式 App 中 ScoutBot 继承个人默认主机，VerifyBot 固定到 Wave；其他10个 Bot 及原有聊天保持。首次普通启动及正常退出、归档、重开后，12个 Bot、35条原消息及原字段均已通过核对，仅允许上述两项明确的主机绑定和配置版本变化。旧14718连接保留；App 重启恢复 SSH 传输时，本机转发端口可以变化，但目标机器、Node身份、远端端口和令牌必须保持一致。传输恢复及认证描述成功不代表已获得执行控制，仍需在 App 中明确连接。

两个正式 Node 的独立桌面、真实1280×820截图、错误主机拒绝和关闭Wave桌面不影响个人桌面已验证。Wave 的真实 Chrome 使用沙箱与独立 profile，通过本机合成 Cookie 的完整关闭/重开持久化验证，两次磁盘 `exit_type` 均为 `Normal`，关闭后没有本轮GUI进程残留。API没有提供Chrome主进程退出码，本轮也没有真实模型任务、外部网站或真实账号登录验收。

个人主机打开空桌面后，实测可用内存为597,688 KiB（约584 MiB），低于本轮600 MiB预留门槛，因此没有为该Bot启动正式桌面Chrome。安装时的基础沙箱探测和空桌面可用不能代替个人主机的Chrome交互或登录资料持久化验收，也不能作为两台主机同时运行浏览器的容量保证。

本次签名App直接安装，版本1.0.2，source SHA-256为 `792fc56b23c342418b8bf21ebf39896fe7b3d322d0026285c4ef2676f8b1ddf0`，ASAR SHA-256为 `d5945f86468ac22ed4b0be29f47b31ce9b80853c818601dfecf04041058e2f02`；没有新DMG。原App、两个用户home和CLI旁目录状态按实际存在情况完整备份，静态安装核对字节、权限和链接保持。正式App已正常退出并完成194文件的完整归档，随后普通重开；两条SSH传输重新认证成功，第二轮资料核验通过。交付时普通运行PID为13486，parent为1，无调试器。最终回执为工作区 `research/cloud-shared-desktops-20261025/formal-install/completion.json`；PID只表示该次验收时的运行实例。

Wave验收中早期的Chrome进程观察器/会话标记不匹配失败、个人内存门槛未通过以及历史候选失败均保留原回执。后续修正观察方式后通过的Cookie循环，只覆盖对应Wave验收范围，不改写早期失败，也不扩展为全App或个人Chrome验收。

开源组件继续复用 X.Org Xvfb、Xfce xfwm4/Thunar/Mousepad、xdotool、xclip、scrot 和 Chromium；许可及再分发义务见 [THIRD_PARTY.md](../deploy/desktop/THIRD_PARTY.md)。
