# 可直接交给 WorkBuddy 的 Android 交接提示词

你接手 OpenBot 的 Android 优化与后续移动端工作。目标是把已经运行的原型打磨到用户容易连接、能可靠交办的程度：默认只显示主 Bot 对话和真实进度，复杂能力按需出现。先完成真实闭环，再增加功能。

## 先读现状，明确所有权

主工程工作树：
`/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/external-gateway`

分支：`codex/openbot-external-gateway`。以本交接文件所在 Git 提交及 `docs/WORKLOG.md` 最新章节为基线；旧 LAN 基线为 `564a4d9`。开始前检查 git status，不覆盖他人未提交修改。

先读：
- `docs/WORKLOG.md`
- `docs/android-lan-debug.md`
- `docs/android-reconnect-verification.json`
- `docs/rakazo-mobile-reference.md`
- `docs/integration-coordination.md`

本轮 Codex 的手机切片在提交后已冻结，可以接手：`integrations/android-preview/**`、Android连接/验收脚本、对应测试与文档。涉及后端接口时先在协调MD登记文件范围和原因，避免与后端工作线同时修改。

你原有工程 `/Users/mac/WorkBuddy/2026-10-18-01-38-45/openbot-multiplatform-start` 继续由你管理。其中 `com.openbot.app` 与已安装的 `com.openbot.preview` 是两套工程。先复用已经实测的 preview 链路，不建立第三套客户端或后台；完成一套后再提出可回退的整合方案，不混用装机证据。

保持现有桌面右侧栏工作线、`renderer/**`、`main.js`、`preload.js`、已安装Mac App和生产服务器的边界。Hub工作树 `work/0.9.3-self-hosted-hub` 仍有他人未提交改动，只读引用，不复制覆盖。账号、任务、权限和模型继续由现有Hub/Node内核负责。

## 已经完成的基线

- 荣耀 Android 15 安装了 `com.openbot.preview`，版本0.9.2-dev.2，只有INTERNET权限，禁止备份。复用已有构建脚本与本机SDK/JDK，不重新安装一套工具链。
- 上一轮USB真实配对、撤销、恢复、DeepSeek文字结果与重启保留已通过。它们不是Wi-Fi成果。
- 新LAN开发入口支持指定IPv4 HTTPS、私有开发CA与短名DER导出，Node管理端只回环。Mac客户端HTTPS通过；手机最后实际状态是SSL_UNTRUSTED，后来ADB列表为空。因此手机CA信任、LAN配对和聊天尚未验收成功。
- 手机页面已修复Hub恢复后永久离线的问题：只读重连、12秒完整响应超时、手动重试、前台恢复、隐藏页停止轮询；会话/主Bot失效后的迟到响应不会恢复旧消息。
- 当前Node/Hub相关检查36项、Chrome本地API夹具回归13项通过。Chrome夹具不是Android真机、真实Hub账号或真实模型证据。
- 请求结果未知时只按原clientRequestId读回，不换ID自动提交。Chromium可能在响应头之前断线时自动重试相同HTTP请求；实测2次传输、1个请求编号、1个夹具任务。持久去重是服务端责任，不能声称网络绝对只发一次。

## P0：把手机同Wi-Fi真实闭环完成

1. 检查ADB与实际网络，显式选择荣耀设备，不默认操作第一台。已有安装与联调授权，不反复索取通用确认；系统锁屏密码与CA信任确认由用户本人完成。ADB不可用时继续独立工作并如实记录，不能把手机未连接写成通过。
2. 先复用 `~/.local/share/openbot/honor-lan-preview`，Node14729、Hub14829；原USB home为 `honor-preview`。两者是独立开发账号/实体，不是已安装Mac App已同步。以receipt和实际HTTPS探测为准，不按PID或旧IP猜健康。
3. 用 `npm run android:connect -- --home <专用home> --ca <公开CA.pem或.cer>` 输出连接指引。它只读探测，不读账号密码、不改信任、不调用模型。
4. 手机上应选“下载/Download”中的 `OpenBot-CA.cer`；需要自填名称时填 `OpenBot CA`，证书主题为 `OpenBot Preview Local CA`。走系统“安全→更多安全设置→加密和凭据→从存储安装→CA证书”，不要把WLAN证书入口当HTTPS信任已完成。实际CA指纹/日期从原专用目录和receipt核对，两个私钥始终留在Mac。
5. 使用Mac完整HTTPS地址连接，完成设备配对，由已有授权设备批准。核对同一Hub/host、权威primaryBotId和Bot ID，不按名称或列表顺序猜。不要批准未知LAN请求。
6. 通过后做一次有界真实模型交办，并读回结果；随后验证刷新、恢复、撤销、取消与重启状态。每项标明真实/夹具、平台、网络路径、失败和未执行。已有任务不重复交办，记录新任务数；上游请求数没埋点就明确未知。
7. 明确证明走LAN：移除本项目adb reverse，使用实际LAN地址并核对服务端对端。USB可用于ADB操控，但不能据此声称已经物理拔线、Mac合盖或长期后台验收。

模型凭据复用Mac已有私有命名profile，只复制明确的连接项到专用home，不复制整份App凭据。手机不持有模型密钥。LAN当前模型禁用；未完成配对前不要为了演示打开权限或伪造结果。

## P1：参考Rakazo，优化实际手机体验

参考源码已经下载：
`/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/research/rakazo`

固定提交 `535de9600bdd90530aa7cd954bf2d29b4a083aaf`，Apache-2.0。先读源码地图，重点看实例连接、消息投影、session generation、WorkingIndicator、Computer和审批组件。采用代码时保留适用许可与来源；继续使用OpenBot自己的品牌和图标。

保持单列主脑对话：默认隐藏工具调用与内部派单，保留真实进度。优先改好键盘/安全区、长消息、加载与空态、连接错误、前后台恢复和无障碍。用实际手机截图验收，不凭源码声称布局通过；Rakazo README hero是桌面宣传图，不能当手机设计图。

当前是轻量WebView+Hub页面，先做薄适配；整体迁移Expo/React Native应先评估收益、依赖和可回退方案。不要同时重做一套账号/任务系统，也不要为了复制框架改变现有HTTPS或只读核查边界。

## P2：后续屏幕与审批

在现有Node屏幕、租约、审批、审计与取消上接手机入口：先观看，再由用户显式接管；撤权和旧帧必须真正被拒。审批在需要时进入对应对话，提交中禁重复，终态收起。

手机通道现在强制纯文字、无工具/无委派。不能为显示按钮直接绕过这条后端边界。接口未接通时给出明确契约和待办，界面不放可点击的假控制。多屏、主脑委派与不同执行Bot各自屏幕，必须分别有真实证据后再宣称完成。

## 验证与留档

复用现有入口：
```bash
OPENBOT_HUB_SOURCE=/path/to/hub-worktree npm run test:android-preview
npm run test:android-mobile-ui
npm run android:build -- --out /path/to/private-output
```

真实设备脚本为 `verify-android-pairing.mjs`、`verify-android-chat.mjs`、`verify-android-recovery.mjs`。前两者支持HTTPS `--ca`，聊天实测需要显式 `--allow-model`，已有回执目录拒绝重跑；recovery脚本目前只针对USB，不能直接当LAN恢复证据。验收脚本有总超时，会保存已知回执后退出，不把超时当作允许重发。

每一轮结束：
1. 更新 `docs/WORKLOG.md`、必要的CHANGELOG、脱敏验收JSON和本地Git记录。
2. 在共享 `OPENBOT-COORDINATION.md` 与自己的 `COORDINATION.md` 追加认领/完成/阻碍及下一棒，不覆盖旧记录或别人的台账。
3. 写清基线与提交、修改文件、命令/结果、真实还是夹具、运行home/入口、模型测试边界、失败/未覆盖和下一步。
4. 密钥、密码、签名、APK和私人截图留在Git外；不上传GitHub、不发正式标签，先交付可运行、可核查的结果。

不要只回复计划或“代码已改”。先把当前优先项做实、验证、留档，再简短汇报结果和仍需用户完成的系统动作。
