# Android 参考与实现边界

2026-10-19，针对用户提供的 [Cursor 下载页](https://cursor.com/cn/download/bot)与手机上已安装的 Grok Bot 核查。

Cursor 页面列的是 Mac、Windows、Linux 桌面版本。Grok Bot 另有[官方 Android 页面](https://play.google.com/store/apps/details?id=ai.x.grok.bot)，发布者为 SpaceXAI。连接的荣耀手机已安装 `ai.x.grok.bot` 1.14.1，安装来源记录为 Google Play。

本次仅打开参考 App 的已有首页，观察界面层次；未发送消息、变更配置或读取其私有数据。截图留在 Git 外的私有证据目录，不收入开源仓库。

## 可借鉴的交互

- 首页以 Bot 身份和对话为主：头像、名称、简短职责、时间与一行摘要。
- 分组可以折叠；常用主 Bot 入口靠前，复杂组织不必全部展开。
- 搜索、新建等次要操作占用较少空间，未读内容有轻量提示。

这张首页截图没有展示多屏管理、Computer Use 审批或接管，不能据此宣布已还原这些能力。

## OpenBot 本轮选择

先提供一个主 Bot 对话入口，显示真实任务进度、结果与停止操作。设备配对、目录和账号管理放在高级入口。复用现有 Hub 设备授权和持久任务网关，模型密钥保留在 Mac。

Android 使用自行编写的轻量 WebView 调试外壳，同源加载自己的手机页面。没有复制参考 App 的代码、图片或商标资源。公开安装包的静态依赖标记可见 React Native / Expo 相关模块；这只说明包内存在这些依赖，不能据此确定其云端 Computer Use 技术。本轮未使用 REA 或宣称完成引擎逆向。

当前产物为调试原型，不是商店发行版。真实设备、网络路径与未完成事项见 [Android 联调记录](android-device-debug.md)。
