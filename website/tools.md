---
title: 开发者工具
description: Bot Studio 的开放协议、连接器和开发工具，包括多市场接入、跨 Bot 互通与 Bot 模板。
---

# Bot Studio 开放协议与开发者工具

从你的接入目标出发。各工具独立维护，在对应仓库查阅适配范围与发行状态。 [技术架构报告](/development/architecture-report)

## AgentApp Connector

为自有应用的 MCP 入口生成客户端配置，准备七组智能体平台的预检和申报材料。源码和项目网站已公开，各市场审核由提交者完成。 [仓库](https://github.com/Harzva/agentapp-connector) · [接入 Bot 与发布连接器](/development/integrate-and-publish)

## AnyBot Connector

跨 Bot 互通的公开合约与参考 alpha，包含身份和授权、任务提交、查询、取消和回执。开发者可实现自己的后端适配器。 [仓库与规范](https://github.com/Harzva/anybot-connector)

## Awesome Bot

可下载的 Bot 角色模板与 Fleet 集合。开发者可读取机器可读的角色卡和发现索引。 [发现与导入](https://github.com/Harzva/awesome-bot/blob/main/docs/agent-integration.md)

## CodexHome Manager {#codexhome-manager}

把不同的 Codex 配置、技能空间与专用智能体环境分开管理。需要在多个 `CODEX_HOME` 之间切换时，用明确的目录边界组织它们。

**适合你：** 同时维护多个项目，希望为不同工作保留不同的智能体环境。

[访问公开仓库](https://github.com/Harzva/codexhome-manager)

## AgentWorkOS {#agentworkos}

为智能体工作区提供上下文配置的扫描、锁定、同步、检查与安装流程。把工作区约定作为可以管理的工程资料。

**适合你：** 在多个工作区或机器之间维护 Agent 上下文，希望配置变化可检查、可重复。

[访问公开仓库](https://github.com/Harzva/AgentWorkOS)

## DSH SuperTerminal {#dsh-superterminal}

面向 DeepSeek Harness 的原生多面板终端，包含本地智能体库与 DSH 驱动的命令建议。

**适合你：** 同时运行多个终端与智能体，希望把切换和并行工作集中起来。

[访问产品官网](https://harzva.github.io/dsh-superterminal/) · [访问公开仓库](https://github.com/Harzva/dsh-superterminal)

## 回到 Bot Studio

使用前先确认所选工具的安装与配置要求。

[Bot Studio 官网](/) · [参与贡献](/development/contributing) · [更多公开项目](https://github.com/Harzva)
