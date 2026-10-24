# OpenBot 共享主机云桌面

本候选将云端桌面改为一台 Linux 主机上的多路 Xvfb。系统、软件、CPU、内存、磁盘和指定工作目录共享；每个 Bot 独立显示、控制会话和浏览器资料。无需为 Bot 创建 VM 或容器。

## 组成与生命周期

- 一个 `shared-host.js` 管理进程承载多个 `DesktopRuntime`，每个 Bot 保留独立 Unix socket。沿用 Node 执行通道、逐 Bot 桌面授权、接管、取消、会话代次和动作回执。
- Xvfb 使用 `-displayfd` 自动选择空闲显示编号；不再固定 `:99`。每路独立 Xauthority、D-Bus、XDG_RUNTIME_DIR 和临时目录。
- 开启桌面只启动 Xvfb、D-Bus 和关闭合成效果的 xfwm4。文件管理器 Thunar、编辑器 Mousepad、Chromium 均按需启动，不常驻面板或桌面背景进程。
- Chrome 的 `user-data-dir` 固定在该 Bot 的持久 home 中。同一会话重复打开复用现有浏览器；关闭桌面退出该会话进程，保留浏览器资料和工作文件。站点自身的 Cookie 过期、退出登录仍按站点规则处理。
- 清理只针对本次会话标记和重新核对的进程身份，禁止按 Unix 用户批量杀进程。systemd 的整个管理服务停止也会清理其进程组范围；服务意外退出后不得重放业务动作。

不同 Bot 是同一主机上的互信应用。显示和 profile 分离防止正常操作串线，不提供 VM、容器或内核级安全隔离。共享目录内的文件会互相可见，独立 profile 也不代表相同 Unix 用户无法读取彼此资料。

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

旧容器发行的历史证据保留在 [初版回执](cloud-desktop-verification.json)、[交互修复](cloud-desktop-polish-verification.json)及[第二轮修复](cloud-desktop-refinement-verification.json)。它们不构成本次共享主机发行的验收；本次结果另记 `cloud-shared-desktops-verification.json`。现有正式 App 与其他并行候选不会因本源码改造自动替换。

开源组件继续复用 X.Org Xvfb、Xfce xfwm4/Thunar/Mousepad、xdotool、xclip、scrot 和 Chromium；许可及再分发义务见 [THIRD_PARTY.md](../deploy/desktop/THIRD_PARTY.md)。
