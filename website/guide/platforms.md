# 平台与下载

Bot Studio 的桌面端在电脑上运行 Bot。移动端预览面向交办任务和查看结果。Windows 提供未签名预览，Mac 试点 DMG 需要仓库权限。安装前请查阅各端条件并核对 `SHA256SUMS`。

<PlatformCards compact id-prefix="platform-guide" />

## 五端软件包与开发归档清单 {#archive}

本站提供工程预览、调试构建及源码归档，供开发联调与实机测试。Windows 预览安装包由 Wave 提供，Mac 试点 DMG 由有权限的用户从 GitHub Releases 获取。

| 平台 | 归档产物 | 版本 / 架构 | 校验与说明 |
| --- | --- | --- | --- |
| **macOS** | [Bot Studio 1.0.33 试点发布（需仓库权限）](https://github.com/Harzva/bot-studio/releases/tag/v1.0.33) · [UI 升级补丁 v1.0.28-r11](../downloads/openbot-macos-ui-upgrade-1.0.28-r11.patch){download} | `1.0.33` / `1.0.28-r11` (`arm64`) | DMG 406.1 MB，补丁供源码开发 |
| **Windows** | [查看 Windows 预览下载](#windows) · [旧版打包工程](../downloads/openbot-win32-x64-packaging-kit-1.0.28.tar.gz){download} | `1.0.33`（`x64`） | EXE 297.1 MB，未签名，已在 Windows 11 x64 实测 |
| **Android** | [openbot-preview-1.0.0-dev.8.apk](../downloads/openbot-preview-1.0.0-dev.8.apk){download} · [语音预览 APK](../downloads/openbot-voice-preview-0.1.0-dev.1.apk){download} | `v1.0.0-dev.8` / `v0.1.0-dev.1` | 已在 Android 15（荣耀 Magic）与 Redmi Note 8 实机通过（SHA-256 `bf74710b...`） |
| **HarmonyOS** | [openbot-tablet-0.1.2-huawei-debug.hap](../downloads/openbot-tablet-0.1.2-huawei-debug.hap){download} · [Public SDK HAP](../downloads/openbot-public-sdk-debug.hap){download} | `v0.1.2` (`API 8+`) | 华为平板 `BKY-W10`（HarmonyOS 4.2）实机配对与持久执行通过（SHA-256 `1cf68d3c...`） |
| **iOS** | [openbot-ios-simulator-0.3.0-universal.zip](../downloads/openbot-ios-simulator-0.3.0-universal.zip){download} · [手机网页资源包](../downloads/openbot-mobile-web-1.0.28.tar.gz){download} | `v0.3.0` (`arm64/x86_64`) / `v1.0.28` | 独立 `openbot-ios` 通用模拟器 `.app` 包（SHA-256 `b37ef1c6...`）与内置 `/phone/` 网页包 |
| **校验汇总** | [SHA256SUMS.txt](../downloads/SHA256SUMS.txt){download} · [releases.json](../downloads/releases.json){download} | 全部五端归档 | 下载后按文件名查找并核对对应的 SHA-256 |

## macOS {#macos}

**Bot Studio 1.0.33 试点 DMG · 406.1 MB**。GitHub 发布于 2026 年 11 月 24 日，需要仓库权限。

- **Apple Silicon（arm64）**。在 [Bot Studio 1.0.33 试点发布（需仓库权限）](https://github.com/Harzva/bot-studio/releases/tag/v1.0.33)下载 `Bot.Studio-1.0.33-arm64.dmg`，并用同页 `SHA256SUMS` 核对校验值。
- **Intel（x86_64）**。暂无安装包。

安装、模型接入与首次任务见[本机快速开始](./quickstart.md)。当前只有试点预览，尚无稳定渠道。没有仓库权限时可直接打开[网页交互预览](/#product-experience)。

## Windows {#windows}

**Bot Studio 1.0.33 · Windows 11 x64 未签名预览**。已在 Windows 11 x64 验证安装、启动、重启、卸载和重装。

[下载 Windows 1.0.33 x64 预览（EXE）](https://wave.sh.cn/openbot/downloads/Bot-Studio-1.0.33-win-x64-preview-setup.exe) · 297.1 MB

安装器未签名，Windows 或浏览器可能显示安全提示。较长的临时目录仍有兼容性限制。下载后可用 PowerShell 的 `Get-FileHash -Algorithm SHA256` 核对安装器的 SHA-256。

```text
9654fcb11939a95374237a3084bcab82910e5ad7cdf13b35c7632caae9c578d0
```

## Android {#android}

移动端正在开发，优先作为电脑或云 Node 的控制端，用于扫码连接、交办任务和查看结果。已有独立 USB 和局域网预览验证，可获取 [开发预览 APK](../downloads/openbot-preview-1.0.0-dev.8.apk){download} 和 [语音预览 APK](../downloads/openbot-voice-preview-0.1.0-dev.1.apk){download}。日常 Mac 整合、局域网真实任务及公网联动仍有待验项目，当前暂无稳定版或应用商店入口。

连接本机时，手机与电脑通常需要处于同一局域网，电脑需要在线；连接自己的云 Node 时，不要求同一 Wi-Fi。网络、HTTPS 和身份配对要求见[连接与网络](../deployment/network.md)。

## HarmonyOS {#harmonyos}

鸿蒙端（`openbot-harmony/`）采用 FA ArkUI 原生连接页与 ArkWeb 会话容器架构，支持华为平板与鸿蒙设备直连 Mac 或自建 Node：

- **华为平板实机验证（v0.1.2）**：已在华为平板 `BKY-W10`（HarmonyOS 4.2.0）完成真机签名安装、竖屏状态栏避让、局域网 HTTPS 扫码配对、冷启动地址保持与主 Bot 真实任务交办闭环（调试预览包见 [openbot-tablet-0.1.2-huawei-debug.hap](../downloads/openbot-tablet-0.1.2-huawei-debug.hap){download}，通用 Public SDK 调试包见 [openbot-public-sdk-debug.hap](../downloads/openbot-public-sdk-debug.hap){download}）。
- **安装说明**：华为真机直接安装调试 HAP 需匹配设备 UDID 调试Profile，或通过 `hdc` / DevEco Studio 签名安装；面向所有设备的华为应用市场公开版本尚在准备中。

## iOS {#ios}

iOS 端正在开发中，同时提供两种接入方式：

- **独立原生客户端分包（`openbot-ios` v0.3.0）**：基于 SwiftUI 与 WebKit 原生构建，已完成 9 组同源安全与连接单测、深浅色自适应主题、微信/飞书配对链接智能提纯、局域网延时与 TLS 根证书预检探针、常用宿主置顶以及内置离线演示工作台。通用架构（`arm64` + `x86_64`）iOS 模拟器应用包归档见 [openbot-ios-simulator-0.3.0-universal.zip](../downloads/openbot-ios-simulator-0.3.0-universal.zip){download}。
- **内置 `/phone/` 手机网页通道**：iPhone 与 iPad 用户也可直接通过电脑端「手机连接」二维码在 Safari 零安装扫码接入（网页端归档包见 [openbot-mobile-web-1.0.28.tar.gz](../downloads/openbot-mobile-web-1.0.28.tar.gz){download}）。

当前可下载的是模拟器工程包和手机网页资源，真机签名、TestFlight 与 App Store 分发尚待验收。

## 服务器与桌面应用

已有[自建 Linux Node](../deployment/self-host.md)是远程执行服务，不等同于 Linux 桌面客户端。各端实际能力与前置条件见[支持范围](./status.md)和[运行方式](./requirements.md)。

macOS 和 Windows 下载信息核对于 2026 年 11 月 26 日。其余工程归档记录截至 2026 年 11 月 6 日。
