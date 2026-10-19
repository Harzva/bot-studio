---
layout: home
title: 你的机器人，运行在你的设备上
description: OpenBot 个人常驻 Bot 工作台。多个 Bot 分工、独立浏览器屏幕、随时人工接管；模型、Harness 和运行设备由你选择。
hero:
  name: OpenBot
  text: 你的机器人，运行在你的设备上。
  tagline: 让多个 Bot 各司其职，在自己的屏幕里完成工作。你可以随时查看、接管，再把任务交还。
  actions:
    - theme: brand
      text: 从源码开始
      link: /guide/quickstart
    - theme: alt
      text: 查看 GitHub
      link: https://github.com/Harzva/openbot
---

<div class="product-intro">

预览阶段 · MIT 许可 · 源码按邀请开放

</div>

<figure class="product-preview">
  <img src="/screens/chat.png" alt="OpenBot 桌面聊天界面，左侧为独立 Bot，中央为简洁对话" width="1440" height="940" fetchpriority="high">
  <figcaption>真实 App 的隔离验收截图，来自 0.8.1 界面基线；不是实时任务演示。</figcaption>
</figure>

## 给每个 Bot 一份工作

主脑负责拆解和汇总，执行 Bot 各自完成明确的任务。你可以保持一个对话，也可以展开查看谁在做什么。

1. **交办。** 告诉主脑目标、范围和需要核对的结果。
2. **分工。** 为执行 Bot 选择职责、模型与 Harness。
3. **收回结果。** 主脑读回实际产出；执行遇到审批、失败或中断时保留明确状态。

[了解主脑协作](/guide/jarvis)

## 每个 Bot，都有自己的屏幕

在浏览器工作环境里查资料、处理网页任务。需要登录或人工判断时，接管其中一屏；处理完再交还，Bot 基于新画面继续。

云节点开发分支把身份与执行分开管理：可以保存多个 Bot，默认只运行两个活跃浏览器，其余任务排队；空闲屏幕可释放，人工接管的屏幕保留。网站允许持久保存的登录资料随 Bot 保留。

![OpenBot 的 Bot 矩阵，每个 Bot 保持自己的角色和对话](/screens/matrix.png)

*矩阵视图来自隔离预览角色，不展示私人账号或虚构的执行成果。浏览器资源策略仍需按实际任务压测。*

[了解屏幕与接管](/guide/computer-use)

## 模型、框架、设备，由你选择

| 你选择什么 | OpenBot 如何配合 |
| --- | --- |
| 模型 | 连接兼容 API，逐 Bot 选择模型；额度和账号由你提供 |
| Harness | 内置循环与 Pi Adapter，或交给已安装、已登录的 CLI / ACP 执行器 |
| 运行设备 | 先在自己的 Mac 上运行，或把执行放到自建 Linux / Docker 节点 |
| 控制方式 | 对话和必要进度默认可见，工具细节按偏好展开；审批与停止保留入口 |

[配置模型](/guide/models) · [了解 Harness](/guide/harness) · [部署自己的节点](/deployment/self-host)

## 先在自己的电脑上试一次

取得仓库权限后，从源码启动，用独立开发数据目录完成第一次对话。需要远程执行时，再选择云节点开发分支。

```bash
git clone https://github.com/Harzva/openbot.git
cd openbot
npm ci
OPENBOT_USERDATA="$HOME/Library/Application Support/openbot-dev" npm start
```

准备 Apple 芯片 Mac、Node.js 22.19+ 和自己的模型连接。当前源码仓库仍为邀请制；公开安装包请核对对应发布记录，官网不提供尚未交付的下载。

[查看完整上手步骤](/guide/quickstart) · [查看开发分支与验收范围](/guide/overview)

## 也为开发智能体的人做工具

管理不同的智能体环境、维护工作区上下文、并行使用终端。这些公开项目分别解决一件具体的事，独立安装和维护。

| 产品 | 用来做什么 |
| --- | --- |
| [CodexHome Manager](/tools#codexhome-manager) | 管理多个独立的 Codex 配置与技能空间 |
| [AgentWorkOS](/tools#agentworkos) | 扫描、锁定、同步与检查智能体工作区上下文 |
| [DSH SuperTerminal](/tools#dsh-superterminal) | 多面板终端、智能体库与命令建议 |

[了解开发者工具](/tools)

## 开始前，你可能想知道

### 现在能用到哪些能力？

源码已可试用。`main` 是 0.0.12 桌面开发线；云节点开发分支基于 0.9.2，另含浏览器资源调度与恢复改进。两条线尚未合并，远程部署与 API 文档对应云节点开发分支。1.0.0 尚未发布。

### 一定要有云服务器吗？

不需要。可以先在 Mac 使用。需要远端持续执行时，再部署到自己的 Linux / Docker 设备；普通容器方案不要求嵌套虚拟化。官方托管仍在规划。

### 关闭 App 后，Bot 会继续工作吗？

本机任务依赖本机应用运行；关闭应用会停止本机执行。远程任务按节点和控制租约管理，断连或重启后可能中断，不保证自动继续。未完成任务会保留状态，避免静默重复操作。

### 会不会替我管理所有登录？

浏览器可保留网站允许持久保存的登录状态。验证码、过期登录和网站限制仍需你处理。统一账号、手机端、微信 / GitHub 登录属于后续建设。

## 从一项小任务开始

先完成一次真实对话，再交办一项能检查结果的工作。把你遇到的具体问题和验证结果带回来，一起把预览版做好。

[开始使用](/guide/quickstart) · [参与共创](/development/contributing) · [查看源码](https://github.com/Harzva/openbot)
