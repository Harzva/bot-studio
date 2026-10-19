<p align="center">
  <img src="renderer/assets/openbot-mark.svg" width="80" height="80" alt="OpenBot 标志">
</p>

# OpenBot

**你的机器人，运行在你的设备上。**

面向个人的常驻 Bot 工作台：让多个 Bot 分工，在独立浏览器屏幕里工作，随时接管；模型、执行框架和运行机器由你选择。

*A personal bot workspace with persistent identities, browser work screens, and your choice of models and execution environments.*

[产品官网](https://harzva.github.io/openbot/) · [快速开始](https://harzva.github.io/openbot/guide/quickstart.html) · [开发者文档](https://harzva.github.io/openbot/guide/overview.html) · [开发者工具](https://harzva.github.io/openbot/tools.html) · [版本记录](CHANGELOG.md)

> **预览阶段，尚未达到 1.0.0。** 项目使用 MIT 许可，源码仓库目前按邀请开放。官网公开可读；源码访问、Issues 和 Pull Requests 需要仓库权限。

![OpenBot 聊天界面，展示独立 Bot 与简洁对话](website/public/screens/chat.png)

*来自 0.8.1 界面基线的隔离验收截图；不是实时演示，也不代表所有分支包含相同功能。*

## 为什么做 OpenBot

你需要的是一个长期在场的工作伙伴：有自己的身份和记忆，知道任务做到哪一步，也能在需要时把控制权交还给你。

- **多个 Bot，各有分工。** 为每个 Bot 设置职责、模型和 Harness；主脑可以拆解任务、委派工作，再读回结果。
- **多个屏幕，随时接管。** Bot 使用自己的浏览器工作环境；你可以查看画面、处理登录，再交还控制。
- **运行位置由你选择。** 先在 Mac 上使用，也可以把执行放到自己的 Linux / Docker 节点。
- **状态和责任留下记录。** 对话、任务、审批与执行证据持久保存；中断任务明确标记，不静默重跑。
- **界面保持简单。** 默认只显示对话和必要进度，工具细节与复杂配置按需展开。

工程原则是[默认持久、默认记账、默认可撤](docs/why-bot-engineering.md)。完整 OS 桌面、官方托管、手机端和统一账号仍需继续建设。

## 先选对分支

目前有两条独立开发线，尚未合并；版本号不能直接代表同一条线的新旧。

| 分支 | 适合做什么 | 当前范围 |
| --- | --- | --- |
| [`main`](https://github.com/Harzva/openbot/tree/main) | 桌面交互和产品开发 | `0.0.12` 基线，含侧栏分组、主 Bot、预算与进度等后续改进 |
| [`codex/browser-resource-lifecycle`](https://github.com/Harzva/openbot/tree/codex/browser-resource-lifecycle) | 体验云节点、多屏调度与恢复 | `0.9.2` 基线加资源管理，默认两个活跃浏览器、独立持久资料、空闲回收与中断保护 |

官网中的远程部署与 Node API 文档对应**云节点开发分支**。本次官网更新没有合并两条应用开发线，也没有发布新安装包。

## 从源码开始

需要 Apple 芯片 Mac、Node.js **22.19+** 和 npm。取得仓库权限后：

```bash
git clone https://github.com/Harzva/openbot.git
cd openbot
npm ci
OPENBOT_USERDATA="$HOME/Library/Application Support/openbot-dev" npm start
```

这会使用独立开发数据目录。进入设置，填写自己的 API Base URL、Key 和模型名，先核对一次真实回复；使用本机 CLI 则需自行安装并登录对应执行器。

需要云节点与资源调度时，在新的目录检出对应分支：

```bash
git clone --branch codex/browser-resource-lifecycle \
  https://github.com/Harzva/openbot.git openbot-cloud
cd openbot-cloud
npm ci
OPENBOT_USERDATA="$HOME/Library/Application Support/openbot-cloud-dev" npm start
```

之后按[自建 Linux Node](https://harzva.github.io/openbot/deployment/self-host.html)连接自己的服务器。模型订阅和服务器由你提供，OpenBot 不附带额度。

Mac 预览安装包采用 ad-hoc 签名，尚未 Apple 公证；实际产物和校验值以各分支的 `releases/manifest.json` 为准。[GitHub Releases](https://github.com/Harzva/openbot/releases) 中的旧附件不等于当前开发分支。

## 开发者工具

这些公开项目围绕智能体开发中的具体问题，独立安装和维护：

| 工具 | 用途 | 入口 |
| --- | --- | --- |
| **CodexHome Manager** | 管理多个独立 `CODEX_HOME`，区分配置、技能空间与专用智能体环境 | [项目](https://github.com/Harzva/codexhome-manager) |
| **AgentWorkOS** | 为智能体工作区扫描、锁定、同步和检查上下文配置 | [项目](https://github.com/Harzva/AgentWorkOS) |
| **DSH SuperTerminal** | 面向 DeepSeek Harness 的多面板终端、智能体库与命令建议 | [官网](https://harzva.github.io/dsh-superterminal/) · [项目](https://github.com/Harzva/dsh-superterminal) |

[了解这些工具](https://harzva.github.io/openbot/tools.html)，或从[开发者工具导航](https://harzva.github.io/harzva-pages-hub/)继续探索。

## 参与共创

先选一个范围清楚的问题：模型 / Harness Adapter、浏览器与任务恢复、部署体验、界面简化，或文档。请在功能分支上修改，并说明行为变化与验证结果。

```bash
npm test
npm run test:web
```

涉及原生屏幕时再运行 `npm run test:computer-use`。测试默认使用隔离数据和本地夹具；真实模型测试单独显式运行，会消耗额度。源码检查、安装包验收与真实服务结果分别记录，不能互相替代。

只改官网时，使用独立文档工程：

```bash
npm ci --prefix website
npm run dev --prefix website
npm run build --prefix website
```

[贡献指南](CONTRIBUTING.md) · [架构与接口](https://harzva.github.io/openbot/concepts/architecture.html) · [官网维护](website/README.md)

## 数据与许可

Bot 身份、对话、任务和浏览器资料保存在所选执行设备的数据目录。配置包不包含 API Key 或浏览器登录资料，不能代替完整备份。凭据、私人对话、登录状态与真实测试配置不得提交到 Git。

自有代码采用 [MIT](LICENSE)。第三方依赖遵守各自许可，见 [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)。OpenBot 是独立实现的项目；Grok Bot 等产品用于行为研究与架构参考，未引入其专有代码。
