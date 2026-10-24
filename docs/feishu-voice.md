# 飞书链接进入网页语音通话

用户已确认需要接通后与 OpenBot 说话，并接受从飞书链接打开网页；主要接听设备为手机或其他电脑。目前已有群 Webhook，无飞书企业应用凭据。本实现使用 Webhook 发送链接，不依赖飞书会议机器人或电话加急接口。

## 当前可用范围

公网入口 `https://wave.sh.cn/voice/` 已上线，必须由本机管理页生成带单次凭据的完整链接后接通。Mac 的独立服务使用现有 `BotServiceManager → ExternalGateway → ExternalExecutor`，选择本机已配置的 API Bot，沿用其身份与模型；每次通话拥有独立多轮上下文，不复制个人聊天、记忆、文件、技能，不执行桌面工具。CLI/ACP 和远端 Bot 仍按原服务政策禁用。

浏览器负责中文 `SpeechRecognition` 与 `speechSynthesis`。用户点击接通后授权麦克风，说完自动发送，Bot 回复后自动朗读，然后继续听。回答期间暂停识别避免回声；“打断并说话”取消回答并恢复识别，“挂断”撤销本次后端会话。这是连续轮流语音，**尚非全双工语音打断**。完整答复生成后才开始朗读，不声称低延迟音频流。

Safari / Chrome 是否实际支持，取决于设备、权限和浏览器语音服务网络；飞书内置浏览器可能不支持。页面检查 API 缺失、权限拒绝和识别失败，并提示使用系统浏览器。尚未完成真人手机麦克风、真实识别或朗读验收。浏览器识别服务可能在线处理原始音频；本服务只接收文字并发往 Bot 已配置的模型，音频不经过 Wave 服务器。

## 使用

1. 打开服务启动时给出的**本机管理页**。页面只在 `127.0.0.1:4838/admin/` 提供，地址片段里含临时管理凭据，不转发。
2. 在“飞书与跨设备设置”填写群 Webhook；如果机器人开启签名校验，同时填写签名密钥。密钥只保存在本机私有目录，不回显。当前公网 HTTPS 地址已设为 `https://wave.sh.cn`。
3. 选择 Bot（默认 HarvisBrain），生成通话链接。链接10分钟有效，只能接通一次；持有完整链接的人能够接通，请勿公开分享。
4. 点击“发送到飞书群”，在接听设备打开链接。若飞书内置页不可用，用系统浏览器打开原完整链接。仅点击普通 `/voice/` 网址没有接通权限。
5. 通话最长15分钟、最多60轮，同时一通。停止或挂断始终可见；长对话滚动时操作条固定在顶端。本机“结束通话并撤销链接”可撤销全部未使用链接和当前通话。

Webhook 的安全关键词如已启用，须允许消息中的 `OpenBot`。消息“已接受”只表示飞书接口成功，不表示群成员读到或接通。发送结果未知时不自动重发；先查看群，再决定是否生成新链接。

## 运行与恢复

这是独立网页接入服务，**没有替换或重新打包正式 OpenBot.app**。基于原生主线 `76e2a05` 的独立 `work/native-feishu-voice` 候选，原 `renderer/` 保持不变。

```sh
node integrations/voice-call/start.cjs --check
node integrations/voice-call/start.cjs
```

需要 Node >=22.19，以及当前主线的依赖。可选环境变量：

| 变量 | 默认值 |
| --- | --- |
| `OPENBOT_VOICE_SOURCE_HOME` | `~/Library/Application Support/openbot`，只读来源 |
| `OPENBOT_VOICE_HOME` | `~/Library/Application Support/OpenBot Voice`，独立私有配置和会话 |
| `OPENBOT_VOICE_PORT` | `4838`，只监听 IPv4 回环 |

本轮独立服务和 SSH 隧道已启动，进程身份在私有目录 `process.json`、`tunnel-process.json`。启动日志含临时管理链接，仅本机用户可读。停止时先核对进程的完整命令/工作目录，再向这两个自有进程发送 SIGTERM；不要使用模糊的 `pkill node/ssh`。重启会使旧通话链接、通话和管理令牌失效。`service.lock` 保证同一状态目录单写；异常退出遗留锁时，核对其中进程已退出且没有本服务实例后再人工处理，不能删除未知锁。

跨设备反向隧道命令（复用已固定主机密钥的 SSH 别名，不读取或复制私钥）：

```sh
ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
  -R 127.0.0.1:14838:127.0.0.1:4838 wave-aliyun
```

Mac 必须保持在线；当前未安装登录自启或断线自动恢复。休眠、网络中断或重启后需要重新启动本服务/隧道，检查公网，再生成新链接。

## 已部署的窄范围

- Nginx `/etc/nginx/snippets/openbot-voice.locations.conf`，HTTPS server 中新增一条 include。只代理 `/voice/`，不代理 `/admin/`，上游仅服务器回环 `127.0.0.1:14838`。
- 配置备份 `/var/backups/openbot-voice/20261023-feishu-voice/`；服务器回执 `/var/lib/openbot-voice-deploy/20261023-feishu-voice/deployment.json`。
- 配置通过 `nginx -t` 后平滑 reload。其他四个站点正文摘要、Nginx 主进程和七个容器身份前后保持；没有重启 Node 或其他应用服务。
- 回滚时只移除本次 include 和本片段，先核对配置未被后续修改再 `nginx -t` / reload；不要整文件恢复旧备份覆盖后来变更。

API Key 留在原本机配置，通过原 Config 类读取，不发送给网页或复制到云服务器。邀请凭据只放 URL 片段，接通后清除；通话令牌仅浏览器内存持有，不放 Cookie、localStorage 或 sessionStorage。页面关闭会尽力挂断；异常网络由最长会话期限兜底。Webhook 配置及其备份、隔离文字会话保存在私有 home 中。

## 验收边界

新增 API/会话测试11项；原 Bot service/飞书回归32项。浏览器9项流程检查使用明确的语音和 Bot 替身，HTTP 服务真实运行；原生 cxluna 复核8张截图无视觉阻断。真实配置的 HarvisBrain 两轮问答成功，第二轮保留本次上下文，源 bots/config 字节未变；另一次实际公网 HTTPS → SSH → 本机 → 真实模型 → 公网结果成功。三次真实模型请求的记录与耗时见机器回执。

**未验：真实 Webhook 投递、真人手机识别和朗读、全双工语音、睡眠/重启恢复。** 源码与公网链路验证不等于这些项目完成。用户尚需在本机设置页提供 Webhook 并进行实际接听。

旧 `native-feishu-phone / 836a5a3` 只实现电话加急提醒，不是实时语音，不应作为本功能完成证明或自动合入依赖。

证据：`/Volumes/酷狼/Benchmark/OpenBot/runs/20261023-feishu-voice/`，详见 [机器回执](feishu-voice-verification.json)。参考：[飞书自定义机器人](https://open.feishu.cn/document/client-docs/bot-v3/add-custom-bot)、[浏览器语音识别限制](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition)。
