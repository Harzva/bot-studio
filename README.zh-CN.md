<img src="renderer/assets/openbot-mark.svg" width="88" alt="OpenBot 标志">

# Bot Studio

**让个人 Bot 使用你选择的模型，在你选择的机器上工作。**

[项目 README](README.md) · [用户指南](website/guide/using-bot-studio.md) · [技术架构报告](website/development/architecture-report.md) · [开发者接入与发布](website/development/integrate-and-publish.md)

[开发者文档](https://wave.sh.cn/openbot/guide/quickstart.html) · [快速开始](docs/quickstart.md) · [参与贡献](CONTRIBUTING.md) · [版本记录](CHANGELOG.md)

OpenBot 为每个 Bot 保留稳定的身份、模型、记忆和工作记录。你可以先在 Mac 上使用一个 Bot，接入受支持的本机编程智能体，也可以由主 Bot 协调团队；需要在另一台机器执行时，再连接自己的 Node。

日常界面保持对话和必要进度，工具细节与高级设置按需展开。审批、停止和浏览器接管始终可访问。

> **Mac 试点预览 v0.14.0** 位于私有仓库的 Releases，下载需要仓库权限。Bot Studio 1.0.33 已在本机安装验收，同版本安装包尚未上传。无需注册即可体验官网的合成交互演示。 [Releases（需授权）](https://github.com/Harzva/bot-studio/releases) · [在线体验](https://wave.sh.cn/openbot/#product-experience)

## 为什么使用 OpenBot

- **Bot 身份持续，执行器可选。** 模型 API 默认使用 DeepSeek Harness，也可显式选择 Pi Agent，或绑定受支持的本机智能体；身份与任务记录由 OpenBot 管理。
- **从本机开始，按需自托管。** 先在 Mac 上使用，需要常开浏览器执行资源时再接入自己的 Linux Node，本地使用不以云账号为前提。
- **执行过程可以查看和接管。** 跟踪任务、查看已记录的委派关系、停止工作，并随时接管独立浏览器屏幕。
- **逐步组织自己的团队。** 为 Bot 配置职责和风格，按工作空间组织成员，明确共享、Bot 与空间记忆的范围。

## 界面一览

[![OpenBot 0.10.9 主 Bot 对话](website/public/screens/chat.png)](website/public/screens/chat.png)

*OpenBot 0.10.9 实际界面 · 示例对话。*

<details>
<summary>展开查看 Bot 对话矩阵</summary>

[![OpenBot 0.10.9 Bot 对话矩阵](website/public/screens/matrix.png)](website/public/screens/matrix.png)

</details>

## 快速开始

桌面预览面向 **Apple 芯片 Mac**。源码开发需要 **Node.js 22.19+** 和 npm。

```sh
git clone https://github.com/Harzva/bot-studio.git
cd openbot
npm ci
OPENBOT_USERDATA="$HOME/Library/Application Support/openbot-dev" npm start
```

命令使用仓库外的独立开发数据目录。应用不附带模型凭据或订阅额度。

打开后选择一种起步方式：

1. **使用模型 API：** 保存连接，为 Bot 选择模型，交办一个小任务，核对真实回复。
2. **使用已安装的本机智能体：** 打开「智能体工作空间」，查看扫描结果，将受支持、已安装且已登录的执行器显式绑定为 Bot。

单个本机 Bot 无需服务器、域名、Tailscale 或 OpenBot 账号。自动拆解与派单目前要求 API 主 Bot 已开启工具，并取得相应审批。完整步骤见[上手说明](docs/quickstart.md)和[本地版](docs/local-mode.md)。

本轮合入统一执行器、BOT／工程／文件工作区、工程协作、监督者、飞书与 BOT API/MCP、DSH/Magpie。平台发行边界见[统一版本说明](docs/consolidation.md)。

## 当前能力

| 能力 | 当前范围 |
| --- | --- |
| 个人 Bot | 持久身份、对话、文件、角色、风格和分域记忆 |
| 模型与 Harness | 每 Bot 配置模型，默认 DSH，显式 Pi 选项，以及受支持的本机智能体适配器 |
| 浏览器屏幕 | 本机与自建 Node 浏览器执行、预览、接管和停止 |
| Bot 协作 | 主 Bot 委派、任务进度与结果、空间成员关系和组织架构图 |
| 外部入口 | 自建 Node 通过 MCP 或受支持的文字渠道接收交办 |
| 应用授权 | 桌面应用连接面板及 Node CLI/API 支持凭据隔离与按 Bot 分配动作；账号能力逐项验证 |
| 配置迁移 | Meta Profile 导入导出 Bot 定义、模型/Harness 绑定及权限 |

新建 Bot 不需要同时启动容器或浏览器，执行资源与工具遵循已配置权限。应用目录里的卡片或扫描到的执行器，不代表连接器、账号登录或额度已经可用。

## 支持范围与限制

- **Computer Use 当前覆盖浏览器屏幕，**尚不是完整的 macOS 原生桌面控制器。
- **工作空间群聊/私聊当前是本机 API 无工具文字会话。** CLI、Node 与浏览器任务仍沿用各自执行路径。
- **手机连接仍是预览能力。** 本机局域网与云端链路条件、验收范围不同，见[手机联动矩阵](docs/phone-link-status.md)。
- **应用授权首个提供商为 GitHub，入口在 Node。** 桌面授权面板及 refresh token 自动续期尚未实现。
- **身份常驻不等于本机执行永不中断。** Mac 休眠后本机任务无法持续执行；未完成工作按中断记录，不静默重放。物理合盖及 72 小时常驻尚未验收。

模型与本机智能体可能按其配置向服务商发送任务内容。自托管决定 OpenBot 在哪里运行，不代表远程模型推理离线。连接其他机器前，请阅读[执行位置与边界](docs/execution-hosts.md)。

## 文档导航

在线[开发者文档](https://wave.sh.cn/openbot/guide/quickstart.html)。相应指南也保存在本仓库中。

| 我想… | 查看 |
| --- | --- |
| 在 Mac 上开始使用 | [快速开始](docs/quickstart.md) |
| 接入现有本机智能体 | [智能体工作空间](docs/agent-workspace.md) |
| 部署自己的执行 Node | [Node 部署](deploy/node/README.md) · [连接 Node](docs/cloud-onboarding.md) |
| 选择模型和 Harness | [执行内核](docs/agent-runtime.md) · [DSH 接入](docs/dsh-runtime-integration.md) |
| 让其他智能体调用 OpenBot | [MCP 与外部入口](docs/external-integrations.md) |
| 管理应用授权 | [应用授权](docs/app-authorizations.md) |
| 迁移 Bot 配置 | [Meta Profile](docs/meta-profile.md) |
| 备份和升级 | [升级指南](docs/upgrading.md) |

## 参与共创

欢迎修复具体问题、改善文档、补充翻译，以及遵循现有权限和持久化约定的适配器。

从 [Issue](https://github.com/Harzva/bot-studio/issues) 或[贡献指南](CONTRIBUTING.md)开始，说明可复现的问题，保持改动范围明确，并记录实际运行的检查。安全问题按 [SECURITY.md](SECURITY.md) 协调。

本地开发的基础检查：

```sh
npm run check:ui-baseline
npm test
```

界面、浏览器执行、文档和安装包各有相应检查，见[贡献指南](CONTRIBUTING.md)。真实账号或付费模型测试需要明确配置；普通开发使用独立资料和本地夹具。

## 许可

OpenBot 自有代码使用 [MIT](LICENSE) 许可。随附运行时、依赖和图形资源保留各自许可，见[第三方声明](THIRD_PARTY_LICENSES.txt)。OpenBot 是独立项目，不是 xAI 官方客户端。
