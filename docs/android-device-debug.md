# Android 真机与 Mac 联调

2026-10-19，用户已连接荣耀 ELP-AN00 并授权安装与联调。当前完成设备识别和工具准备，尚未取得可用 ADB 会话；不计安装或联动通过。

## 已准备

- USB 枚举可见 `HONOR / ELP-AN00`；数据线可以传数据。当前手机只暴露 MTP 和 Mass Storage，没有 ADB 调试接口。
- 已从 Android 官方 SDK 仓库安装 Platform-Tools `37.0.1-15733141`，按官方仓库 XML 的校验值核对下载；未安装第三方手机助手或修改系统设置。
- 工具位置：`/Users/mac/.local/share/openbot/android-tools/platform-tools/adb`。来源与归档 SHA-256：同级上层的 `source.json`。ADB 服务仅监听 Mac 回环 5037。
- 实测 `adb devices -l` 为空，重启本轮新建的 ADB 服务后仍为空；`adb mdns services` 也未发现设备。用户已表示开启调试，实际接口仍未出现，不能假定已授权成功。

## 下一步手机端动作

按[荣耀官方说明](https://www.honor.com/cn/support/content/zh-cn15808494/)，在“设置 → 关于手机”连续点击版本号 7 次，随后在“系统和更新 → 开发人员选项”开启 **USB 调试**。它不同于 HDB 或文件传输授权。保持解锁，重新连接数据线，并允许这台 Mac 的 USB 调试 RSA 弹窗。

这是 Android 的设备本机授权，Mac 不能替用户绕过。用户确认后重新检查：

```bash
/Users/mac/.local/share/openbot/android-tools/platform-tools/adb devices -l
```

只有状态为 `device` 才继续。`unauthorized` 表示需手机确认；空列表表示调试接口尚未枚举。多台设备时必须显式选定本次设备，不默认对第一台操作。参见 [Android ADB 文档](https://developer.android.com/tools/adb)。

## 现有软件的实际范围

| 产物 | 当前能力 | 未具备 |
| --- | --- | --- |
| WorkBuddy `openbot-multiplatform-start/public` | 手机 PWA 外壳、安装引导、冻结 v1 的目录客户端 | 无 APK/AAB；真实 Hub adapter、主 Bot 聊天/任务尚未接入 |
| Hub 工作树 `node/hub-public` | 真实账号登录、设备配对、授权目录、任务标题/状态、设备撤销 | 无 manifest/SW；无手机交办、结果正文、审批或屏幕界面 |
| Mac 已安装 OpenBot | 原有 Bot 与桌面能力 | 未整合上述手机入口；不能让额外 Node 同写 App userData |

WorkBuddy 的 LAN 证书生成已更新：SAN 包含本机 IPv4，网络变化会重签。此前协作日志中的“仅127.0.0.1”已过时；真手机证书信任仍需验收。

## 联调顺序

1. 取得 ADB 授权，识别 Android 版本、可用浏览器和安装能力；截图和视觉验收交给 Luna，只操作本项目页面。
2. 先验证真实 Hub 登录/配对、同一授权目录与撤销。使用独立联调资料或明确权威运行时，不冒充现有 App 数据已共享。
3. 取得可安装客户端后分别记录安装类型（PWA 或 APK）、版本、签名/来源、启动、返回键及后台恢复。当前没有 APK，不能报告已安装原生 App。
4. 再补主 Bot 聊天/任务、读结果与审批；现有目录页通过不能替代此项。
5. `adb reverse` 访问 Mac 回环只能计 USB 联调。手机不依赖 USB、通过实际 LAN HTTPS 地址访问并信任证书，才计同 Wi-Fi 验收。

原 Hub WIP 和 WorkBuddy 移动端继续由所属工作线管理；本轮不复制或覆盖其源码、不重置其台账。最新总状态见 [WORKLOG.md](WORKLOG.md)。
