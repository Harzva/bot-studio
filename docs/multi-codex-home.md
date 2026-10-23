# Codex 多账号

OpenBot 通过固定版本的 Harzva/codexhome-manager 管理多个 Codex Home。
每个 Home 使用独立的 Codex 配置和账号授权；每个已启动的 Home 有独立的
App Server 账号服务进程。BOT、工程会话和 SuperTerminal 明确选择 Home，
多个 Home 可以同时执行任务。

本功能与 Magpie 并列，位于 **设置 → 应用连接 → Codex 多账号**。
它复用 OpenBot 原有的执行器绑定、任务调度、停止和权限边界。

## 使用

Home 管理器随 OpenBot 提供；执行任务还需要本机可用的 Codex 程序。OpenBot 复用
检测到的 Codex / ChatGPT 安装包内程序或 PATH 中的 Codex，不需要为每个 Home
重复安装。页面分别显示管理器版本和实际执行程序的检测结果；缺少执行程序时仍可
创建或导入 Home，但不能启动原生账号服务、原生登录或绑定 BOT。

1. **创建 Home**：填写别名和显示名称，预览目录及变更，再确认创建。
   新 Home 不包含登录凭据。也可通过“发现已有”或目录选择器导入已有 Home；
   导入只登记目录，不复制或重写已有配置和凭据。
2. **原生 Codex 登录**：在对应 Home 行点击登录，选择浏览器授权或设备码。
   浏览器由 Codex 官方登录流程打开；设备码会显示在当前行。
   可取消未完成的登录。由于浏览器回调端口共用，登录授权逐个进行；
   已登录的多个 Home 可以并行工作。
3. **检查账号**：显式刷新账号信息，核对该 Home 的账号和套餐。
   `auth.json` 的存在只表示发现凭据文件，不代表登录仍有效。
4. **绑定 BOT**：选择空闲的本机个人 BOT 并确认使用该 Home。
   绑定会通过统一执行器切换到 Codex App Server，保留所选模型。
   已有 BOT 不会自动绑定第一个 Home。
5. **工程会话**：新建会话时可选择 `Codex · Home 名称`。
   会话创建后保留当时的 Home 身份，不跟随之后的选择器变化。
6. **SuperTerminal**：原生 Codex 登录的已绑定 BOT，其终端使用同一个 Home；
   其他终端和未绑定 BOT 继续使用各自原有设置。

“启动 / 停止服务”控制该 Home 的账号服务进程，不删除 Home 或退出账号。
Home 有任务或终端正在使用时，需要先结束它们再登录或停止服务。
App 退出时关闭本次拥有的服务；重新打开 App 不会自动启动服务或发起登录。

账号服务负责登录和账号读取。任务执行仍按 BOT / 会话建立独立的 App Server
连接，以保留各自工作目录、MCP 工具和取消边界；因此运行任务时进程数可能多于
Home 数量。界面显示的账号服务 PID 不是该 Home 下所有任务进程的总数。

## OpenBot 内的 ChatGPT 授权

同一 Home 列表也提供“Continue with ChatGPT”入口，使用 OpenBot 自己的
OAuth 授权记录。首次只能关联 OpenBot 创建的空 Home；不会把已有原生
Codex 登录目录自动转为这种授权。一个 Home 始终只使用一种授权来源。

登录后显示账号身份、订阅使用许可和使用提示。缺少订阅权限时，可以明确选择
“允许使用 ChatGPT 订阅”完成补充授权。模型列表由该账号显式刷新；读取列表
不代表额度充足或一次请求已经成功。只有收到任务完成回执后才标记“已验证使用”。
绑定前须选择该账号模型列表中的模型；当前保存但已不在列表中的模型会保留显示，
不会自动切换。输入区显示当前 BOT 使用的订阅账号，并提供“管理用量”。

订阅请求沿用同一个 Home、BOT 和会话绑定，使用官方固定 provider。每次任务重新
取得有效授权；令牌刷新后重启该 Home 的账号服务，连续会话使用稳定的账号身份。
退出授权先撤销本机授权并停止该 Home 的请求，其他 Home 不受影响；远端撤销
是否确认会单独显示。重新打开 App 可读取已有加密授权，但不会自动发送任务。

启动订阅进程前，先用不带令牌的进程读取合并后的 Home / 项目配置。只接受固定
provider、受控 shell 环境和宿主明确配置的 MCP；关闭配置探测进程后，正式进程
再次核对配置身份，attach 前再核对一次。隐式 MCP、插件、hooks、快照、额外环境
映射等配置会阻止执行，不会自动清除用户配置。已观察到的限制错误只保留错误类别
和 HTTP 状态，提示人工查看用量，不猜测额度或重置时间，也不自动重放任务。

此版本的 ChatGPT 授权用于 App Server 任务，尚不支持交互式 SuperTerminal；
请求这类终端时会明确拒绝，不回退到其他账号。原生 Codex Home 的终端仍可使用。

## 数据与连续会话

- 复用 CodexHome Manager 的注册表，默认 `~/.codexhome/registry.json`；
  环境变量 `CODEXHOME_REGISTRY` 可指定已有注册表。只有上游 CLI 写入它。
- 新建 Home 默认位于 OpenBot profile 的同级目录 `<profile>.codex-homes/`，
  目录权限为 `0700`。这些 Home 使用 Codex 的文件凭据存储；导入的 Home 保留
  原来的凭据存储设置。OpenBot 不读取或复制原生 Codex 登录令牌。
- OpenBot 自己取得的 ChatGPT OAuth 令牌由 Electron `safeStorage` 加密，保存于
  `<profile>.chatgpt-plan/`。加密不可用或已有存储损坏时停止授权操作，没有明文
  降级。令牌只在主进程及受控子进程内使用，不进入 renderer IPC、业务状态或日志。
  尚未保存授权时，查看 Home 列表不探测或初始化钥匙串；此时仅表示支持授权流程，
  加密状态仍为 `unchecked`。用户明确登录时才检查系统加密能力，失败则不创建授权文件。
- Home 中的 SQLite、临时套接字和原生 helper 链接属于 Codex，位于业务 profile
  归档之外。OpenBot 业务归档不包含 Home 或 ChatGPT 授权 sidecar；账号备份需要
  单独处理，`safeStorage` 加密数据也不能视为可直接跨机器迁移的明文凭据。
- BOT 绑定只存 Home ID 和物理目录身份，不存登录令牌或任意启动命令。
  路径被替换、Home 不可用或执行文件变化时会停止，要求重新核对。
- 普通连续对话的原生会话身份存于 profile 内的 `codex-home-sessions`。
  中断后若无法确认原生结果，会保留“结果未知”并阻止直接重放；使用已有重置入口
  明确开始新会话。重置不删除 Home 的登录状态或聊天消息。
- 浏览器操作使用每次授权的 MCP 连接；工程会话沿用自己的持久化续接与结果记录。
  不将浏览器临时授权或一个 BOT 的原生会话转给另一个 BOT。

## 来源和验证

上游固定在 `Harzva/codexhome-manager` 的
`17d3d2b960a82f523137d5f61d54a00d084176c1`（`0.3.0-alpha.1`，MIT）。
随包提供 macOS arm64 CLI，来源、二进制摘要、Cargo 锁文件和第三方许可位于
`vendor/codexhome-manager/`。构建前后校验来源，打包时将 CLI 放在物理
`app.asar.unpacked` 路径，发布检查核验可执行权限和实际字节。

```sh
npm run test:multi-codex-home
npm run test:multi-codex-home-ui
npm run test:multi-codex-home-real
```

普通专项使用独立目录、伪账号和协议夹具。真实服务专项仅在两个全新空 Home 中
启动本机官方 Codex App Server、初始化并读取未登录状态，验证独立 PID、环境隔离
和逐个关闭；不发起 OAuth、不调用模型、不接触现有 Codex Home。
OAuth 专项使用受控服务器、合成令牌和加密存储；进程级测试检查配置准入、令牌刷新、
取消及未知结果。它们不替代真实用户授权与订阅推理验收。
两个真实账号的授权和模型调用需要用户完成官方登录后单独验收，不能用空 Home
专项替代。实际源码、App、UI 和安装范围见本轮交付回执。
