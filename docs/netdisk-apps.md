# 网盘应用入口

状态：0.10.9 开发源码，源码与视觉验收完成，尚未构建新包或重装 App；结果见[验收记录](netdisk-apps-verification.json)。应用连接页新增阿里云盘、百度网盘、夸克网盘，沿用原有目录与本地 Logo；Google Drive、OneDrive、Dropbox 一并归入“网盘”。本页入口不代表已完成账号绑定。

## 怎样找到

打开“设置 → 应用连接”，或在设置中搜索“网盘”。搜索“阿里云”“百度云”“夸克”也可定位对应卡片。三个国产网盘均可点击“打开网页版”，交由系统浏览器打开官方站点；由用户在该站点登录，不在 OpenBot 填写网站密码或 Cookie。

“了解接入”保持折叠，说明实际可用的接入路径。当前文件连接器标为“待接入”；打开网页不会变为“已连接”，也不会让 Bot 自动搜索、下载或上传文件。

## 官方接入路径

| 网盘 | 网页入口 | OpenBot 当前入口 | 后续文件授权路径 |
| --- | --- | --- | --- |
| 阿里云盘 | [官方网页版](https://www.alipan.com/) | 网页与开放平台指引 | 申请官方应用，按获批权限完成用户授权 |
| 百度网盘 | [官方网页版](https://pan.baidu.com/) | 网页与开放平台指引 | 申请官方网盘应用，按实际开放权限完成 OAuth 授权 |
| 夸克网盘 | [官方网页版](https://pan.quark.cn/) | 网页与官方 Skill 指引 | 在兼容智能体中按官方流程安装与授权；本页不代装或绑定 |
| Google Drive / OneDrive / Dropbox | 原应用目录 | 保留原接入说明 | 对应 OpenBot 连接器仍待实现 |

阿里云盘个人网盘与阿里云 OSS 是不同产品；本入口不收集 OSS AccessKey。阿里云盘开放平台与授权方式以[官方门户](https://www.alipan.com/developer)、[官方 SDK 授权说明](https://alibaba.github.io/aliyunpan-ios-sdk/)为准。

百度的应用申请与合作范围以[官方网盘开放平台](https://pan.baidu.com/union)、[平台协议](https://yun.baidu.com/union/main/protocol/duty)和[OAuth 文档](https://openauth.baidu.com/doc/doc.html)为准。当前未取得 OpenBot 的平台应用资格，不预先承诺全部接口、额度或审批时间。

夸克已发布[官方网盘 Skill](https://www.quark.cn/documents/help/quark-drive-skill)，官方列有 Codex、WorkBuddy 等兼容工具。用户从官方流程取得包含授权码的指令，再交给兼容助手安装并授权；具体能力依助手与会员权益变化。官方指南没有据此确认 OpenBot 已完成适配，本轮未下载、安装或执行其 Skill。授权指令应在实际接入时由用户从官方流程取得，不作为静态示例保存。

## 后续适配边界

复用[账号连接方案](account-connections-plan.md)中的薄 Adapter、凭据与 Bot 授权边界。各 Bot 仅使用用户明确授予的网盘与操作；先验证只读文件访问，再接需要审批的上传、移动或删除。连接权限独立于“打开网页版”，OAuth/API 与浏览器登录态分别管理，分享配置不携带 Token、Cookie 或浏览器会话。

本轮不实现凭据存储、OAuth 回调、刷新、Skill 安装或网盘文件工具，不改变模型、Harness、屏幕权限、云端服务或已卸载的 Mac App。运行入口、Logo 来源与实际验收分别记录，源码不等于安装交付。
