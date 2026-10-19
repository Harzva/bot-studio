# Android 真机与 Mac 联调

当前新增 dev.2 与显式局域网 HTTPS 入口，步骤见 [android-lan-debug.md](android-lan-debug.md)，本轮实际状态见 WORKLOG 最新章节。以下 dev.1 的 USB 实测与 APK 指纹为已提交的历史证据，不代表 LAN 证书已被手机信任。

2026-10-19 当前状态：荣耀 ELP-AN00（Android 15）已授权 ADB，OpenBot 调试 APK 已构建、安装并启动。真实手机通过 USB 连接独立 Mac Node/Hub，配对、同一授权目录、撤销和恢复已验证。已通过手机表单交办一条真实 DeepSeek 文字任务，实际回复、Mac 同账号读取、去重、刷新及服务重启恢复均通过。最终回执见 [android-device-verification.json](android-device-verification.json)，交接见 [WORKLOG.md](WORKLOG.md)。

## 已验证的原型

- 包名 `com.openbot.preview`，版本 `0.9.2-dev.1`，只含 INTERNET 权限；不启用备份，没有相机、存储、辅助功能、设备管理或后台服务权限。
- 自行编写的 Java WebView 外壳，同源加载手机页面；默认只展示主 Bot 对话、进度、发送和停止。账号与设备管理在高级入口 `/account`。
- Node `127.0.0.1:14728`，Hub `127.0.0.1:14828`，仅监听回环；`adb reverse` 转发 Hub。此项是 **USB 联调**，不是同 Wi-Fi 验收。
- 使用独立资料目录 `~/.local/share/openbot/honor-preview`。主 Bot 为 `android_brain`，执行 Bot 为 `android_worker`；没有共享已安装 Mac App 的 Bot、聊天和记忆，没有改生产 Node。
- 模型密钥不在 APK 或手机页面中。默认即使环境有密钥也禁止模型；只有显式 `--with-model` 并通过私有命名配置校验才可使用。
- Hub 实现显式引用独立开发工作树，未复制、覆盖或提交 Hub WIP；当前不是可以独立分发的完整 Hub 安装包。

## 真实设备证据

最终 APK 为21,063字节，SHA-256 `014540efab840c022b62cdf771fe490fa71d8f9fa8653eb8236f815006d8061e`。签名证书 SHA-256 为 `9339512fd1d3e1d10270f4a6187afced935345e8e8bdc0204e7eaf3c24429d8f`。签名、对齐、包身份、权限白名单、编译后网络策略和禁止备份六项检查通过。构建和本机工具来源见 [Android README](../integrations/android-preview/README.md)。

第一阶段模型完全禁用：

| 检查 | 结果 | 范围 |
| --- | --- | --- |
| 手机配对与目录 | 7/7 | 真实 WebView、一次性批准、与 Mac 相同 Bot/host、刷新保留、撤销401、重新配对 |
| 手机恢复 | 4/4 | 退到后台/返回、强停本 App、移除 USB 隧道、恢复后显式重试保留设备身份 |
| Node/Hub 重启 | 1/1 | 正常 SIGTERM 后同目录重启，实际手机回读相同 Hub/host/Bot 与设备身份 |

新对话入口完成后再次验证配对7/7、恢复4/4；真实 DeepSeek 交办与恢复7/7：手机 UI 实际发送 → 真实回复展示 → 同 requestId 原任务回读/不同正文409 → Mac 同账号读回 → 手机刷新 → Node/Hub正常重启后同身份、相同结果、任务数与更新时间不变。仅新交办一项模型任务；没有重新执行已完成任务，上游 HTTP 请求次数未单独埋点，不能据此声称账单请求数恰好为1。

取消、上传中撤权、跨账号/主Bot权限隔离、额度限制与迟到结果通过本地可控执行器验证；未额外发起付费任务测试取消，也没有实际手机审批或屏幕接管验收。

私有原始证据位于工作树旁 `external-gateway-evidence/android-20261019-02/`。原始设备序列号、测试账号凭据、调试签名、模型配置与参考 App 截图不提交 Git。构建通过不等于聊天、审批或屏幕控制通过。

## 启动与复验

需要 Node.js 22.19+、JDK/SDK 构建工具、ADB，以及真实 Hub 工作树。当前本机 Hub 来源为 `work/0.9.3-self-hosted-hub`。首次创建专用 home 后会生成随机测试账号；`owner.json` 0600 保存凭据，不打印到日志。

```bash
npm run android:build -- --out /path/to/private-output
npm run android:preview -- --home /path/to/private-preview --hub-source /path/to/hub-worktree
adb -s DEVICE_SERIAL reverse tcp:14828 tcp:14828
adb -s DEVICE_SERIAL install --user 0 -r /path/to/openbot-preview-0.9.2-dev.1.apk
```

在 App 中连接 `http://127.0.0.1:14828`，从高级设置开始设备配对，在已有授权设备批准。真实配对复验器需要明确目标和专用 home，不自动选择第一台手机：

```bash
node scripts/verify-android-pairing.mjs --serial DEVICE_SERIAL --home /path/to/private-preview --out /path/to/private-output
node scripts/verify-android-recovery.mjs --serial DEVICE_SERIAL --home /path/to/private-preview --out /path/to/private-output
OPENBOT_HUB_SOURCE=/path/to/hub-worktree npm run test:android-preview
```

真实模型复验是显式付费步骤：`node scripts/verify-android-chat.mjs --serial DEVICE_SERIAL --home /path/to/private-preview --out /path/to/new-private-output --allow-model`。每次只允许一项新任务；同输出目录若已有验收回执则拒绝再次运行。提交结果不明时保留记录核查，不能换编号自动重试。

启用模型须先在专用 `node/config.json` 写入0600配置，选择唯一命名 profile，明确填写 API key、baseUrl、model，再以 `--with-model` 启动。不能把 CLI 指向运行中 App 的 userData，也不能整份复制 App 账号与节点凭据。

```json
{
  "activeProfileId": "preview",
  "profiles": [{
    "id": "preview",
    "name": "我的联调模型",
    "apiKey": "<只保存在 Mac 私有文件>",
    "baseUrl": "https://your-provider.example/v1",
    "model": "<明确模型名>"
  }]
}
```

停止当前预览用 `receipt.json` 的 PID，先核对命令确为本专用 home；发送 SIGTERM 后等待 `status=stopped`。保留 home 可继续原身份，重启不重跑中断任务。不删除未知 socket 或夺取其他进程资料锁。

## 手机聊天接口

| 接口 | 返回/作用 |
| --- | --- |
| `GET /api/hub/chat/identity` | 获准的显式主 Bot 与配置就绪状态；不进行联网健康探测 |
| `GET /api/hub/chat/history?conversationId=main` | 同 Hub 账号、同会话、当前实际主 Bot 的最近30回合 |
| `POST /api/hub/chat/requests` | 仅接收 `{requestId, conversationId, text}`，返回持久任务回执 |
| `GET /api/hub/chat/requests/:id` | 获准实际 Bot 的真实状态与结果 |
| `POST /api/hub/chat/requests/:id/cancel` | 空对象请求，取消原任务；终结任务保持原结果 |

账号来自服务端 Hub 会话，不由客户端填写。Cookie 写操作使用同源 Origin 和 `X-OpenBot-CSRF`；Native Bearer 属于已有设备凭据路径，不匿名发放。设备撤销拒绝该设备继续读取/提交，账号原任务仍可由其他获准设备读取。手机通道强制无工具、无委派，不读取桌面私聊或文件。

新任务每账号最多3项未终结、每分钟10项；同 requestId 的重读不重新执行、不扣新次数。分钟窗口存在当前进程，重启重置；任务与去重回执持久化。页面不自动重发 POST；网络错误进入待核查，只读历史恢复。切换主 Bot 或401/403会清除旧私有内容。

## 尚待整合

1. 不带 USB 的实际 LAN HTTPS 配对、聊天、撤销及手机证书信任。
2. Mac 物理休眠/恢复、手机长期后台与移动网络切换；USB 隧道中断不能代替这些验收。
3. 已安装 Mac App 与手机共用同一权威运行时；当前是明确隔离的原型。
4. 手机 Computer Use 审批、虚拟屏幕观看/接管与主脑真实委派；当前手机通道限文字。
5. 可独立分发的 Hub 基线、正式签名、发布策略与非调试构建。

WorkBuddy 的245项历史测试和 LAN IPv4 SAN/网络变化重签属于其工作线；证书源码不再重复派修，真实手机信任仍待验收。原移动源码、PLAN/STATUS/锁和桌面右侧侧栏保持原所有者管理。

## 历史阻碍与修正

最初 USB 仅暴露 MTP/Mass Storage，ADB 列表为空。用户重新切换 USB 调试并拔插、允许电脑后，ADB 状态变为 `device`，现已完成上述安装与联调。此前“无 APK/无可调试设备”是当时的状态，已由新证据更新。官方工具：[Platform-Tools](https://developer.android.com/tools/releases/platform-tools)、[ADB](https://developer.android.com/tools/adb)、[荣耀 USB 调试说明](https://www.honor.com/cn/support/content/zh-cn15808494/)。

Grok Bot Android 的核查与借鉴边界见 [android-reference.md](android-reference.md)。
