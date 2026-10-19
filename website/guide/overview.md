---
title: 开始使用 OpenBot
description: 在自己的设备或服务器上运行常驻 Bot，自由选择模型、Harness 与浏览器工作环境。
---

# 开始使用 OpenBot

OpenBot 是开源常驻 Bot 工作台。你可以给每个 Bot 选择模型和 Harness，让它在自己的设备或服务器上完成任务，并随时查看、接管它的浏览器屏幕。

当前文档对应 **0.9.2 云节点开发分支**。已经跑通的主线是：Mac 主脑拆解与派单，两个云端 Bot 在各自浏览器执行，主脑读回真实结果后汇总。

## 先选对开发分支

仓库目前有两条独立开发线：`main` 是 0.0.12 桌面开发线，`codex/browser-resource-lifecycle` 基于 0.9.2 并包含浏览器资源管理。本站远程部署、Node API 与恢复文档对应后者。两条线尚未合并；不要仅按版本号判断同一条线的新旧。

云节点分支已验证持久浏览器资料、两个活跃浏览器的排队与回收、浏览器崩溃中断和真实容器重启。它仍是开发分支，没有由本次官网更新生成新安装包。长时间运行、物理 Mac 合盖、手机端和统一账号仍需后续验收。

## 先选择运行方式

| 你的目标 | 从这里开始 | 当前状态 |
| --- | --- | --- |
| 先在自己的 Mac 上使用 | [本机快速开始](/guide/quickstart) | 已支持，Mac arm64 |
| 把执行放到自己的服务器 | [部署 Linux Node](/deployment/self-host) | 已支持，Docker 与独立浏览器 |
| 连接已有云端节点 | [连接与网络](/deployment/network) | 已支持 SSH 隧道与节点令牌 |
| 使用官方维护的运行环境 | [官方托管的边界](/deployment/hosted) | 规划中，尚未开放 |

本地使用不要求购买云服务器。模型服务需要由你配置；云服务器、模型订阅与 OpenBot 是分别选择的。

## 从源码启动

准备 Node.js 22.19 或更新版本，在 OpenBot 源码根目录执行：

```bash
npm ci
OPENBOT_USERDATA="$HOME/Library/Application Support/openbot-dev" npm start
```

这会使用独立的开发数据目录。首次打开应用后，填写模型服务的 Base URL、API Key 和模型名称，再发送一条消息确认真实回复。

下一步：[配置模型](/guide/models)，或阅读[完整上手步骤](/guide/quickstart)。

## 让 Bot 完成第一项工作

1. 为主 Bot 和执行 Bot 分别配置模型、职责与现有 Harness。
2. 明确开启需要的工具，交办一项范围清楚的任务。
3. 审批时核对目标与参数；执行中可预览、接管、交还或停止。
4. 从对话和任务记录读回实际结果，必要时展开 Bot 关系图。

默认对话只展示回复与必要进度。工具调用细节可以在设置中展开，审批和停止入口始终保留。

## 检查已有节点

如果你已经建立了指向服务器的 SSH 隧道，可以先执行一次不调用模型的探测：

```bash
curl --fail --silent --show-error   http://127.0.0.1:14718/api/v1/ping
```

`ping` 成功只说明服务可达。模型可用、执行权限和浏览器操作需要分别验证。接口与认证见 [Node API](/reference/node-api)。

## 阅读路径

- **使用者**：[模型接入](/guide/models) → [浏览器屏幕](/guide/computer-use) → [主脑委派](/guide/jarvis)。
- **部署者**：[运行环境](/deployment/overview) → [Linux Node](/deployment/self-host) → [连接与网络](/deployment/network)。
- **开发者**：[架构](/concepts/architecture) → [Harness](/guide/harness) → [API](/reference/node-api) → [参与贡献](/development/contributing)。

账号登录、扫码配对、手机端与自动节点发现属于下一阶段的 Hub 方案。文档中的“规划中”不代表当前安装包已有对应功能。
