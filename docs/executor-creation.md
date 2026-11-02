# 创建 Bot 时选择执行器

0.10.22 源码候选。在「新建机器人」里先命名，再从统一列表选执行器；默认 DSH。每次创建独立 Bot，执行器选择随 Bot 保存。本轮不做已有 Bot 的跨框架切换，也不迁移主 Bot 身份。

执行器入口显示当前品牌 logo 和名称。展开后可搜索名称，列表同时显示 logo、名称、默认或可用状态；未检测到的程序保留展示但不能选择。支持方向键、回车与 Escape，不会在搜索时自动切换执行器。19 个内置选项有 18 份品牌图标，Pi Agent/Pi CLI 共用 Pi 标志；自定义智能体使用中性图标。图标全部本地提供，打开列表不访问图标 CDN。

## 当前目录

列表没有内部、外部分组，共 19 个内置选项：3 个模型 API 执行选项和 16 个本机智能体启动预设。Pi Agent 与 Pi CLI 是两个接入方式，不能按 19 种不同框架理解。此前批准导入的自定义适配器也会进入同一列表。

| 选项 | 新建 Bot 的执行入口 | 模型、登录与验证边界 |
| --- | --- | --- |
| DSH（默认） | DeepSeek Harness | 使用 OpenBot 的 API 配置；工具任务使用所选循环 |
| Pi Agent | Pi Agent Core | 使用 OpenBot 的 API 配置；与 Pi CLI 独立 |
| OpenBot tool loop | 原有工具循环 | 使用 OpenBot 的 API 配置 |
| Codex、Claude Code、Gemini CLI | 原有 CLI 适配 | 使用各程序已有登录和模型配置；创建不登录、不运行任务 |
| Kimi Code | `kimi acp` | 本轮新增 ACP 预设；旧 Bot 与其他入口的 CLI 默认不变 |
| Qwen Code | `qwen --acp` | 保留已有 ACP 适配与旧 CLI 绑定 |
| OpenCode | `opencode acp` | 保留 CLI/ACP；新建沿用原预设默认 CLI |
| CodeBuddy Code | `codebuddy --acp` | ACP；与 WorkBuddy 是不同产品 |
| Cline | `cline --acp` | 本轮新增 ACP 预设 |
| Copilot CLI | `copilot --acp --stdio` | 本轮新增 ACP 预设，官方仍为公开预览；旧 CLI 默认不变 |
| Grok Build、Antigravity CLI（agy）、Pi CLI、Cursor Agent、Goose、Amp、Aider | 原有 CLI 预设 | 本轮保留其启动方式；未宣称真实账号或各版本全部验收 |

只有检测到可执行程序的本机选项才能创建。检测会读取程序版本，但不会启动 ACP、认证或提交模型任务。创建前宿主再次检测，防止列表加载后程序被移除。已安装、已登录、协议兼容和工具可用分别判断；本轮不会把安装发现显示成认证成功。

选 API 执行器时显示模型字段，使用「设置 → 模型接入」中的配置。选本机智能体时隐藏 API 模型字段，沿用该程序的原生配置。创建后默认不启用 OpenBot 工具权限；创建本身不代表授予浏览器、电脑控制、远程执行或任意原生 CLI 权限。不同框架的工具桥、会话恢复与模型配置仍受各自能力及授权约束。

WorkBuddy 尚未形成已验收的执行适配，不在可用目录中；不能用 CodeBuddy 代替。扩展入口仍是[经过宿主审核的本机 JSON 适配器](harness-adapters.md)，不是任意 SDK、安装脚本或代码插件执行器。

品牌图标优先使用产品标志，DSH 使用 DeepSeek 的发布者标志，OpenBot 原循环使用本项目原有标志。Pi 来自官方 Earendil Pi 网站仓库，不是 Inflection Pi；Aider 使用其官方仓库的方形图标。其他产品图标来自固定版本 Lobe Icons，来源、原始文件摘要和许可记录在 `renderer/assets/agent-logos/manifest.json` 及同目录 notice 中，应用运行时不下载替换图标。

## 保存与失败处理

renderer 先保存当前草稿状态，再调用可信主进程创建服务。宿主只接受名称、执行器、模型、人设、外观和请求 ID，不接受可执行路径、任意参数、环境变量或主 Bot 指定。发现期间有其他宿主更新时重新读取最新目录；原有主 Bot、记录、私人配置和记忆保持。

每次创建有独立 Bot ID、空间与运行会话标识；可创建两个 Kimi Bot。相同请求重复提交或丢失回执后重试只返回已经保存的 Bot，重启后仍可去重。用户在失败后明确修改表单，则作为新请求处理。错误保留草稿，创建进行时阻止重复点击；目录加载失败时关闭创建按钮并提供重试。创建接口不提供切换旧 Bot 的操作。

## 参考与验收范围

借鉴 AionUi 的数据式 ACP 适配目录、原版 OpenBot 的宿主与驱动分离；独立实现，没有复制上游代码。固定参考：AionUi `c140550d04e44f3d6f8a9830b40ae56e4689a977` 的 ACP 扩展示例，以及 nightly-labs/openbot `9aaa1873d3cd222200d7b26ae9b3619a1f5a0fab` 的 provider 驱动与预设。上游预设中标为未验证的参数，不作为兼容认证。

新增入口依据：[Kimi ACP 官方参考](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-acp)、[Cline CLI 2.0 官方说明](https://cline.bot/blog/introducing-cline-cli-2-0)、[Copilot ACP 官方参考](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server)。协议参数会随版本变化，真实安装仍须实际握手核实。

专项测试使用隔离资料目录、自有 ACP 可执行夹具和真实 Electron/IPC/存储/AgentRuntime，覆盖初始化、错误保留、独立身份、重复提交、会话复用、停止与重启。它证明宿主接线和生命周期，不等于真实厂商账号、模型质量、Windows 实机或全量工具兼容验收。创建服务初版结果见[创建验收回执](executor-creation-verification.json)，0.10.22 界面与品牌素材结果见[图标选择器验收](executor-logos-verification.json)。本候选未替换已安装 App。
