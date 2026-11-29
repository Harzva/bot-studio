# 平台与下载

在电脑上执行工作，在手机上交办和查看结果。Bot Studio 的跨平台目标正在逐步推进，各端进度如下；下载以实际公开产物为准。

<PlatformCards compact id-prefix="platform-guide" />

## macOS {#macos}

当前公开可下载的是 **v0.9.3 开发预览版**，按芯片选择：

- **Apple Silicon（arm64）**：公开预览。请在[该版本发布页](https://github.com/Harzva/openbot/releases/tag/v0.9.3)下载 `Bot Studio-0.9.3-arm64.dmg`，并用同页 `SHA256SUMS` 核对校验值后再安装。
- **Intel（x86_64）**：暂未提供。Intel 支持须独立构建和实机验收后再发布，当前没有可下载的包。

安装、模型接入与首次任务见[本机快速开始](./quickstart.md)；系统与运行要求见[使用门槛与运行方式](./requirements.md)，已验证范围见[支持范围](./status.md)。当前只有预览渠道，尚无稳定渠道；历史版本与更新记录见 [GitHub Releases](https://github.com/Harzva/openbot/releases)。

v0.10.9 的公开发布为源码预览，没有对应二进制附件。本机较新的开发候选和官网交互示例不代表同版安装包已公开；请先核对版本，勿将官网示例当作下载包功能承诺。

## Windows {#windows}

计划复用现有桌面界面和核心能力，补齐 Windows 的路径、进程、凭据、权限及安装更新差异。当前尚无公开 Windows 安装包。完成真实 Windows 安装、本地智能体接入和一次任务闭环后，再开放相应下载入口。

## Android {#android}

移动端正在开发，优先作为电脑或云 Node 的控制端：扫码连接、交办任务、查看进度和接收结果。已有独立 USB 和局域网预览验证，日常 Mac 整合、局域网真实任务及公网联动仍需继续收尾；目前尚未提供公开 APK 或应用商店入口。

连接本机时，手机与电脑通常需要处于同一局域网，电脑需要在线；连接自己的云 Node 时，不要求同一 Wi-Fi。网络、HTTPS 和身份配对要求见[连接与网络](../deployment/network.md)。

## iOS {#ios}

iPhone 客户端处于规划阶段，先评估复用移动界面、扫码配对、文件与通知的实现方式。完成真实 iPhone 验证和分发流程后，再提供 TestFlight 或 App Store 入口；当前没有公开 iOS 下载。

## 服务器与桌面应用

已有[自建 Linux Node](../deployment/self-host.md)是远程执行服务，不等同于 Linux 桌面客户端。各端实际能力与前置条件见[支持范围](./status.md)和[运行方式](./requirements.md)。

平台卡片由同一份数据生成，官网宣传页与开发者文档保持一致。以上公开附件状态核对于 2026-10-21；新版本以[GitHub Releases](https://github.com/Harzva/openbot/releases)为准。
