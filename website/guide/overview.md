---
title: 开始使用 Bot Studio
description: 从本机运行开始，为长期存在的个人 Bot 选择模型、执行内核与运行主机。
---

# 开始使用 Bot Studio

Bot Studio（原 OpenBot）是一个 **Personal Bot Harness**：你管理的是长期存在的 Bot，每个 Bot 可以有自己的职责、模型、执行内核、记忆和工作空间。任务与执行实例按需创建，身份与责任记录持续保留。

从自己的 Mac 开始，需要常开执行或多端访问时再增加 Node。云主机、模型服务和 Bot Studio 分别选择，不要求先购买官方托管服务。

网页交互预览无需安装。Mac 试点 DMG 需要仓库权限，1.0.33 为开发方本机验收版本。首次使用前请查看[平台与下载](/guide/platforms)和[支持范围与验证状态](/guide/status)。

## 选择你的平台

<PlatformCards compact id-prefix="platform-overview" />

各端安装入口和开发进度见[平台与下载](/guide/platforms)。公开包、当前源码和官网示例的版本分别说明。

## 选择一条最短路径

| 你的目标 | 起点 | 需要准备 |
| --- | --- | --- |
| 在 Mac 使用内置 Bot | [本机快速开始](/guide/quickstart) | Mac arm64、模型 API 连接 |
| 复用已登录的本机智能体 | [快速开始：本机智能体](/guide/quickstart#复用本机智能体) | 支持的 CLI 已安装并登录 |
| 手机访问自己的 Mac | [使用门槛与运行方式](/guide/requirements#第二档-mac-就是你的-bot-服务器) | 持续运行的 Mac、可互通局域网、独立预览 Hub 与设备授权 |
| 让任务在服务器持续执行 | [部署 Linux Node](/deployment/self-host) | Linux、Docker、SSH、节点自己的模型配置 |
| 统一应用授权，供主 Bot 使用 | [自托管应用授权](/guide/app-authorizations) | 自建 Node、专用 OAuth App、明确的 Bot 动作授权 |

手机联动仍是独立开发原型；USB 真实任务、LAN 配对和公网云端 App 是不同的验证范围。当前没有官方托管购买入口或跨设备自动发现。

## 从源码启动

需要主仓访问权限、Node.js 22.19+ 与 npm。在仓库根目录执行：

```bash
npm ci
OPENBOT_USERDATA="$HOME/Library/Application Support/openbot-dev" npm start
```

开发数据放在仓库外，与日常安装的数据分开。启动后先[接入模型](/guide/models)并确认真实文字回复，再按任务需要开启工具。

## 理解 OpenBot 的边界

| 部分 | OpenBot 负责什么 |
| --- | --- |
| Bot | 身份、职责、记忆边界、任务与结果记录 |
| Harness | 适配默认 DSH、显式 Pi 或兼容工具循环；不随切换增加权限 |
| 工作屏幕 | 独立 Chromium 浏览器、观察、逐次审批、人工接管与停止 |
| Node | 在选定机器上执行，使用自己的配置、凭据和持久状态 |
| 应用授权 | 服务器保存凭据，按 Bot 和动作授予能力；模型只接收业务结果 |

默认界面保留对话和必要进度，低频选项放在设置与高级入口。收起细节不会取消审批、停止和责任记录。

## 按角色继续阅读

- **使用者**：[Bot Studio 使用指南](/guide/using-bot-studio) → [本机快速开始](/guide/quickstart) → [浏览器工作屏幕](/guide/computer-use)。
- **部署者**：[运行环境](/deployment/overview) → [Linux Node](/deployment/self-host) → [网络连接](/deployment/network) → [应用授权](/guide/app-authorizations)。
- **开发者**：[技术架构报告](/development/architecture-report) → [接入 Bot 与发布连接器](/development/integrate-and-publish) → [Node API](/reference/node-api) → [参与贡献](/development/contributing)。

源码与问题反馈：[GitHub 仓库](https://github.com/Harzva/bot-studio)。文档来自同一份 `website/` 源码，发布到 [wave](https://wave.sh.cn/openbot/guide/overview.html) 与 [GitHub Pages](https://harzva.github.io/bot-studio/guide/overview.html)；当前新版内容需分别验收。双站构建与部署方式见[文档维护说明](/development/contributing#文档站开发)。
