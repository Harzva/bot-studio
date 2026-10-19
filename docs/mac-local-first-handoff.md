# Mac 优先与手机同 Wi-Fi：协作补充

日期：2026-10-19。用户追加要求：降低门槛，在开发者文档说明本机使用、手机同 Wi-Fi 连接 Mac、持续在线主机三档要求。

默认上手顺序调整为「Mac 本机 → 手机同 Wi-Fi 访问 Mac → 持续在线主机」。云服务器、官方账号和 Tailscale 均不是本机入门条件。手机入口尚未整合进已安装 Mac App。独立 Android 调试原型已完成真实 USB 配对、撤销和恢复，当前进展见 [Android 联调记录](android-device-debug.md)；它不等于同 Wi-Fi 已验收。公开说明位于 `website/guide/requirements.md`，首页、快速开始与网络页均链接。

后续开发与验证持续记录在 [WORKLOG.md](WORKLOG.md)。定位为 Personal Bot Harness，新增功能先服务长期个人 Bot 的交办、权限和恢复。

本轮 Node 已为 `health / bots / execution/describe / integrations/identity` 提供统一角色字段，见[字段契约](external-integrations.md)。Hub 尚未转发这些字段；WorkBuddy v1 尚需明确扩展，不能直接忽略 schema 限制后称为联通。Hub 需按设备允许目录过滤主 Bot；`isPrimary` 不授予任何控制权限。

CLI 新增独占写入与真实关闭屏障，详见[部署说明](self-host.md)。它不能代替 App 与 Node 的单运行时整合，不可把 CLI 指向正在使用的 App userData。

## WB-04：手机连接自己的 Mac（待 WorkBuddy 读取认领）

WorkBuddy 继续独占 `openbot-multiplatform-start/**`。本轮 Codex 不修改其源码、PLAN、STATUS 或工作锁。

1. 复用现有客户端与 Hub adapter 工作，不另建账号系统。提供真实 Hub 的配对/目录 adapter；Mac 与手机必须回读同一个权威 Node 的 primaryBotId 和 Bot ID，不由昵称或列表顺序推断。
2. 手机首屏只需连接状态、主 Bot 对话、必要进度；复杂模型、Harness 和部署项留高级入口。右侧侧栏与布局由原界面工作线管理。
3. 单一运行时、Hub LAN 入口与同源静态托管由 Codex/Hub 工作线实现；WB 不修改主 App 或 Hub WIP。独立 Node home 可用于开发验证，迁移现有 Bot 必须明确，不冒充自动共享。
4. 优先同源提供手机 Web，认证设备会话与 Node 屏幕控制租约分开。保留 HTTPS 身份校验，不为演示匿名签发凭据或打开控制会话。
5. LAN 证书源码已由 WorkBuddy 修正，当前支持本机 IPv4 SAN 与网络变化重签，不再重复派修。仍需记录真手机信任与实际 LAN 地址验收。Web 不能用二维码 pin 绕过浏览器 TLS；原生 App pin 能力另行实现，不计入 Web 验收。
6. 最小验收：真实手机同 Wi-Fi 配对 → 看到同一主 Bot → 交办并读回结果 → 撤销该手机后立即拒绝 → Mac 休眠/恢复如实显示离线与恢复，不重复交办。访客网络和设备隔离给出可理解的失败提示。

## Codex 与 Hub 工作线的边界

- 当前 Electron 与 NodeRuntime 各自创建 Store/Config/Secrets。不能让两个实例同时写同一个 App userData。一键手机连接必须接入同一运行时，或采用明确、可回退的权威 Node 迁移。
- 现有 Hub WIP 可在 Mac 运行，支持限时单次配对、设备批准和撤销；尚未整合进已安装 App。继续保留 `work/0.9.3-self-hosted-hub` 的未提交改动，不能复制覆盖。
- WB v1 的 `/api/client/v1/*` 与 Hub `/api/hub/*` 需真实 adapter/兼容契约，不能把 fake Hub 通过计作真实联调。
- 手机网页与原生 App 的证书信任分开验收。局域网直连不要求云服务器或 Tailscale，但仍需设备授权和真实网络互通。

## 本轮真实验收与保留事项

- 实际 Codex CLI 的唯一 OpenBot MCP 已完成：隔离云主脑 → 两个真实订阅模型，分别使用 Pi 与 legacy → 读回结果。
- 外部浏览器派单与输入分别审批；两个 Linux Chromium 实际完成；接管后旧帧输入被拒。审批由验收控制器操作，不能计作已安装 Mac App 的新外部审批 UI 已验收。
- 微信已本人扫码，WX-1019 入站、两路文字任务完成且平台发送确认；用户已明确确认手机收到主脑汇总。
- 生产 Node 仍为 0.9.1、primary=wave_scout；Mac 主 Bot 为 wave_brain。本轮未替换 App、未改右侧侧栏、未复制 Hub WIP，不宣称生产主脑身份已统一。
- 运行版本整合、单一主脑权威来源与手机首次配对是后续整合工作，不能用隔离云验收替代。
