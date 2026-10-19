> 历史设计记录：此页保留自之前的公开分支。0.9.3 当前能力和限制以 [README](../README.md) 与 [SOURCE](../SOURCE.md) 为准。

# 渠道连接器（connectors）

一个连接器 = 一个「能收发消息的地方」。目标是让 channel-hub 只认接口、不认平台：换渠道不改调度逻辑，加渠道不加分支。

目录：`src/connectors/`（`index.js` 注册表 + `webhook.js` 群机器人 + `telegram.js` 双向）。

## 当前真实进度

| 连接器 | 方向 | 产品里可用 | 走本接口 | 说明 |
| --- | --- | --- | --- | --- |
| 企业微信群机器人 | 只能发 | 是 | 是 | 复制群机器人地址即可推送，无需企业应用与管理员审批 |
| 钉钉群机器人 | 只能发 | 是 | 是 | 同上；加签模式暂不支持 |
| 飞书群机器人 | 只能发 | 是 | 是 | 同上 |
| 通用 webhook | 只能发 | 是 | 是 | 任意接收 JSON 的地址，`{"text": "..."}` |
| Telegram | 收发 | 是 | 是 | 长轮询在连接器里；hub 只认 `start({ onMessage })`，不再认识 Telegram |
| 企业微信应用消息 / 钉钉企业内部应用 / 飞书自建应用 | 收发 | 否 | 否 | 需要应用凭证、可信 IP 或公网回调地址 |

**已接进产品**：Bot 配置 → 渠道绑定 → 群机器人，可以选平台、粘地址、发测试消息、解绑。收不到群消息这一点在界面上明说了，详见本文末尾《已接进渠道运行时与界面》。

## 接口契约

```js
{
  id, label,
  capabilities: { inbound, outbound, media },
  fields: [{ key, label, required, secret?, hint? }],
  validate()              // -> { ok, errors }
  probe()                 // -> { ok, code?, message, name?, id? }   只查身份，不发消息
  send({ text, to? })     // -> { ok, code?, message, parts?, sentParts? }
  typing(to?)             // 可选：状态类请求（「正在输入」），失败不抛
  start({ onMessage, getOffset?, onError?, onRecover?, onTick? })
                          // -> { ok, code?, message }   只有 inbound 才有意义
  stop()                  // -> Promise<void>
  status()                // -> { state, inbound, outbound, target, lastError? }
}
```

关于 `to` 与 `start()` 的五个钩子（这两条是迁移 Telegram 时才定下来的，不是事后补的说法）：

- **`to`**：能收的渠道（Telegram）必须给会话 id，它没有「默认会话」；只能发的渠道忽略它。缺 `to` 返回 `E_CONNECTOR_TARGET`，不猜一个收件人。
- **`getOffset` / `onMessage`**：offset 由调用方（`channel-hub`）持有并在 `onMessage` 里落盘，所以「先记账再执行」的顺序不会被传输层拆开；连接器不自己写业务状态。
- **`onError({ code, message, fatal, retryInMs })`**：`fatal` 由连接器判定（401/404、上游给出坏 update_id），hub 只负责停。非致命错误由连接器自己退避重试（1.5s → ×1.8 → 30s，429 尊重 `retry_after`）。
- **`onRecover`**：出错后第一次成功轮询，把界面上的旧错误清掉。
- **`onTick`**：每次轮询前调用，hub 用它重试待发队列 —— 网络恢复后积压的回复不用等用户再说一句。

三条硬约定：

1. **失败必须带 code**，`message` 一律中文、可直接展示，且不含凭据。
2. **`inbound=false` 的连接器，`start()` 必须明确失败**（返回 `E_CONNECTOR_INBOUND`），不能假装连上。群机器人就是这种情况。
3. **不读环境变量、不碰 fs、不碰 Electron**；`fetch` 与 `sleep` 由调用方注入，桌面走 `src/network.js`（跟随系统代理），测试注入假实现。

## 错误码

Telegram 侧的 code 由 `codeOf()` 统一翻译，界面上按码给动作：

| code | 含义 | 界面该做什么 |
| --- | --- | --- |
| `E_TG_AUTH` | 401，Token 无效或被撤销 | 让用户重填 Token |
| `E_TG_API_BASE` | 404，地址或 Token 对应的 bot 不存在 | 检查接口地址 |
| `E_TG_CONFLICT` | 409，同一 Token 在另一个实例里收消息 | 关掉另一个实例 |
| `E_TG_RATE_LIMIT` | 429，限流 | 按 `retry_after` 退避（连接器已自动做） |
| `E_TG_SERVER` | 5xx | 稍后自动重试 |
| `E_TG_NETWORK` / `E_TG_TIMEOUT` | 连不上 / 超时 | 检查网络或代理 |
| `E_TG_UPDATE_ID` | 上游给了非法 update_id | 停下，不写坏 offset |
| `E_CONNECTOR_TARGET` | 该渠道必须指定收件人 | 补 `to` |
| `E_CONNECTOR_EMPTY` | 内容为空 | 不发请求 |
| `E_CONNECTOR_HOOK` | `start()` 缺 `onMessage` | 编程错误，不启动 |

| code | 含义 | 界面该做什么 |
| --- | --- | --- |
| `E_WEBHOOK_URL` | 地址非法（非 https、带账号密码、无法解析） | 让用户重新粘地址 |
| `E_WEBHOOK_NETWORK` | 连不上 / DNS 失败 | 检查网络或代理 |
| `E_WEBHOOK_TIMEOUT` | 超时 | 稍后重试 |
| `E_WEBHOOK_HTTP` | 429 或 5xx（已按退避重试） | 稍后重试；429 会带 `retryAfterMs` |
| `E_WEBHOOK_BUSINESS` | 平台返回业务错误（`errcode`/`code` 非 0） | 把平台原文给用户：地址失效、被移出群、关键词不匹配 |
| `E_WEBHOOK_BODY` | 2xx 但不是 JSON，无法确认送达 | 不要声称已发送 |
| `E_WEBHOOK_EMPTY` | 内容为空 | 不发请求 |
| `E_CONNECTOR_INBOUND` | 该渠道收不到消息 | 引导换双向渠道 |
| `E_CONNECTOR_NOT_IMPLEMENTED` | 目录里有、实现还没写 | 只允许存配置，不假装能用 |

## 两个容易做错的地方

**webhook 地址本身就是凭据。** 企微/钉钉的地址把 token 放在 query 里，飞书放在路径里。所以：地址只出现在 `create()` 的参数里；`status()` 只回 `origin + pathname`；任何错误信息只报主机，不报 query。单测里有专门的断言盯这条。

**分段不能按字符数切。** 企微上限是 2048 **字节**，中文一个字 3 字节。切分按 UTF-8 字节累加、按码点断开，保证不切坏中文和 emoji，且各段拼回等于原文。长消息发到一半失败时回报 `sentParts`，不能说成「整条没发出去」。

## 验证

```bash
node -e "require('./test/connectors.test').run().then(r=>console.log(r.join('\n')))"
```

15 项，含假 fetch 的协议/重试/脱敏断言，以及一个真 HTTP 回环服务确认请求体真的是平台要的形状。不联网、不花配额。

Telegram 连接器另有 `test/telegram-connector.test.js` 9 项（打本地假 Bot API）：契约方法齐全、`to` 必填、长文本分段、
offset 尊重调用方、stop 后不再投递、401 停一次不无限重试、非法 update_id 致命、网络故障只退避不判死、typing 走到 `sendChatAction`。

迁移后在真 App 里另有一组端到端 `test/telegram-channel.e2e.js` 13 项（`npm run test:telegram`，本机假 Bot API + 假模型）：
界面粘 Token → 连接 → 允许列表落盘 → 推一条消息 → 四层上下文 → 模型 → 回复经连接器发回同一 chat →
Token 只在 `secrets.json`(600) → `channels.json` 无明文 → offset 落盘 → **冷启动自动恢复且不重放旧消息** → 断开后 Token 删除、渠道停止。

---

## 已接进渠道运行时与界面（`channel:bind-webhook`）

上一条只解决了「能发」，用户却无处可加。现在群机器人是产品里的一等渠道，只是能力上单向：

- **运行时**：`ChannelHub.bindWebhook(botId, {platform, url, name?})` / `sendOut(botId, text)` / `unbindWebhook(botId)`。
  地址进 `secrets.json`（0600），`channels.json` 只记平台名、显示名和发送结果 —— 因为 `channels.json` 会被界面读，`bots.json` 还会被渲染层整体回存。
- **状态**：`hub.status(botId).webhook` 含 `target`（只到 `origin+pathname`）、`missing`（凭据文件被清时如实为 true）、`lastSentAt`、`lastError`、`inbound:false`。
- **主进程**：`channel:bind-webhook` / `channel:unbind-webhook` / `channel:send-webhook` 三个 IPC，先校验 botId 属于当前 state 再交给 hub。
- **界面**：Bot 配置 → 渠道绑定 → 群机器人。未绑定时是「平台 + 地址 + 绑定」；绑定后显示脱敏地址、上次发送时间、失败原因，以及「发测试消息 / 解绑」。浏览器模式只给降级说明，不出输入框。
- **与 Telegram 的关系**：同一个契约下的两种能力。Telegram 有会话、有允许列表、`running` 跟随长轮询；群机器人没有会话、`start()` 明确失败，`running` 永远是 false，不会把 bot 标成「正在接收」。

### 边界（说清楚，别当成双向渠道）

群机器人**收不到消息**。它适合「把结论、告警、日报推到群里」，不适合「在群里跟 bot 对话」。要双向得走企业微信应用 / 钉钉企业内部应用 / 飞书自建应用——那需要管理员建应用、可信 IP 或公网回调地址，还没做。

### 验证

- `test/webhook-channel.test.js` 11 项：绑定落盘与 600、状态脱敏、非法地址拒绝、未实现平台、真实回环发送、业务错误留痕且不刷掉上次成功时间、空消息不发、解绑清凭据、重启后仍可发、地址丢失如实报、与 Telegram 并存。
- `test/webhook-channel.e2e.js` 14 项（真 Electron + 本机「群」）：界面绑定 → IPC 发送 → 服务端收到平台格式 → 三个文件都不含明文地址且 `secrets.json` 是 600 → 业务错误不谎报成功 → 「发测试消息」按钮真发并清错误 → 解绑删凭据 → 冷启动不复活。
- `test/smoke-web.js` 8 项：浏览器降级、桌面 mock 下的绑定/脱敏/侧栏计数/发送/解绑。
