# Codex 暖会话（工程 Thread）

本文描述 `feature/codex-warm-accepted-1.0.30-20261108` 的实现约束。
它只影响工程 Thread 的 Codex app-server 路径；普通 Bot 聊天、任务板 worker、
CLI/ACP 和远端执行不进入暖池。

## 1. 两层宿主

| 层 | 职责 |
| --- | --- |
| `CodexAppServerHostManager` | 按 Home 探测/启动 app-server daemon，校验 socket，返回 `daemon` 或 `direct` |
| `CodexThreadSessionPool` | 按 warm key 保存已 attach 的**单 Thread** client，管理状态、TTL、LRU 和失效 |

- `direct`：每个暖会话一个长期 app-server 子进程。预热仍消除每轮握手，但不共享宿主。
- `daemon`：一个 Home 一个 daemon（自有或外部），每个 Thread 一个 `app-server proxy --sock`。
- 任一探测步骤失败都回退 `direct`，不通过版本号或 `--help` 推断能力。

## 2. Warm key

```text
warmKey = sha256({
  environmentIdentity,      // Home/cwd/二进制/helper/授权/MCP 的现有指纹
  warmIdentity: {
    spaceId, threadId, botRefId, sessionIdentitySha256,
    configIdentity?, settingsIdentity?
  }
})
```

- 无 `warmIdentity` 时 `warmKey = null`，执行器逐字节保持旧的“每轮创建/关闭”路径。
- `HOME`、目录 dev/ino、二进制/helper 大小或 mtime、cwd、credential store、
  runtime authorization、MCP/电脑工具身份、Thread/Bot/Home 绑定变化都会改变 key
  或触发 `CODEX_SESSION_ENVIRONMENT_CHANGED`，不会复用旧连接。
- `nativeThreadId` 不在初始 key 中；attach 后写入会话，复用前与
  `previousLink`/continuation 对照。不一致时 invalidate(`native-thread-mismatch`)
  后冷启动，不复用错误 Thread。

## 3. 状态机

```text
starting -> attached/idle -> busy -> idle
     |           |             |
     v           v             v
  closing     closing       unknown
```

- 同 key 的并发 `warm`/`acquire` 合并到唯一 in-flight promise；`create` 恰好一次。
- `busy` 的第二 writer 直接 `CODEX_THREAD_BUSY`，绝不 fork。
- `closing` 不可被新发送复用；关闭有 `closeTimeoutMs` 上限。
- `unknown` 立即移除暖资格并关闭 proxy/进程，后续发送仍由既有 unknown 门禁拦截，
  不自动重放。
- 每轮可以重新绑定 `beforeExecute`、`onPermission`、`onStatus`（runId/taskId/signal
  属于当轮）；MCP、电脑工具、credential store、runtime authorization 属于创建身份，
  不每轮替换，变化必须走 warm key 失配。

## 4. 预热无业务副作用

预热只做 `thread/start` 或 `thread/resume` 及连接建立：

- 不调用 `onSession`、`onDispatch`、`turn/start`；
- 不创建 Run/transcript/operation/activity；
- 不写 `NativeSessionLink`；
- 不请求审批、不加载模型。

真实发送顺序保持不变：

```text
guard -> attach/复用 -> identity match -> onSession -> guard
      -> onDispatch -> guard -> turn/start -> terminal
```

## 5. TTL、LRU 与删除边界

| 项 | 默认 |
| --- | --- |
| 每 Home 暖连接 | 4 |
| 全局暖连接 | 8 |
| 普通 idle TTL | 10 分钟（只关闭连接） |
| 从未发送的空预热 TTL | 5 分钟（可 `thread/delete` 后关闭） |
| reaper 周期 | 15 秒，timer `unref()` |

空预热删除必须同时满足：

- `createdEmptyThread === true`（`thread/start` 创建）；
- `bound !== true` 且 `nativeSessionLinkCreated !== true`；
- `everDispatched !== true`（包含读取 `client.everDispatched`）；
- 非 `visible`、非 `busy`、非活动 lease。

`thread/resume` 打开的旧 Thread、已有 `NativeSessionLink` 的 Thread、发送过的 Thread
永远只 close/unsubscribe，不 delete。删除失败只记录 `deleteStatus='delete-failed'`
和 `invalidations['delete-failed']`，仍关闭连接且不重试。

容量回收只考虑 `idle`、非 `visible`、无 lease 的会话，按 `lastUsedAt` 最久优先。
仍超限时抛 `CODEX_WARM_CAPACITY`。

## 6. daemon / proxy 条件

- 平台仅支持 `darwin`/`linux`；其他平台 `platform-unsupported` → `direct`。
- 有 per-turn MCP、动态电脑工具、runtime bearer authorization、无法形成可靠非秘密
  身份时 `unsupported-identity` → `direct`。
- 已运行 daemon 标记 `owned=false`（外部）；只有本进程启动的 daemon 才允许 stop。
- 探测顺序：`app-server daemon version` → `app-server daemon start` →
  再次读取版本/`socketPath`。任一步失败记录安全错误码并回退 `direct`。
- `daemon` 探测超时不继续尝试启动第二个 daemon。
- 退出时只停止 `owned=true`；外部 daemon 返回 `external-preserved`。

## 7. socket 安全

连接前全部通过才允许 proxy：

- `lstat` 为 socket，不是符号链接/普通文件；
- owner 为当前用户；
- `mode & 0o022 === 0`；
- 父目录为真实目录、owner 为当前用户、不可组/他写；
- 父目录 realpath 位于该 Home 的控制目录内；
- 探测与连接之间 `dev:ino` 不变；被替换即拒绝连接。
- 停止自有 daemon 前再次核对 socket 身份与可得的 pid；socket 被替换时返回
  `CODEX_DAEMON_IDENTITY_CHANGED`，不发 stop；socket 已消失则按 `already-gone`
  清理记录。

失败时不连接、不读取凭据、不“修复权限”。外部 daemon 即使 socket 不安全也保留。

## 8. Home 生命周期

- `runThread()` 携带 `sessionPool` 和 `warmIdentity`；普通 `run()` 不进入暖池。
- `prewarmThread()` 复用 Home resolve/prepare/validate 和 stop/reset gate，但不增加
  active Turn、不写 `codex-home-sessions.json`。
- `stopHome(id)`：先同步占位拒绝新 run/prewarm → abort 活动 Turn → 等终态与
  in-flight prewarm → `invalidateHome(id,'home-stop')`。
- `resetBot(botId)`：先标记 resetting → abort → 等终态 → `invalidateBot` 一次。
- `closeAll()`：abort 活动 Turn → 等待 → `pool.closeAll('runtime-close')`。
- `codexWarmRuntime().close()`：`pool.closeAll('app-quit')` 后 `host.stopAllOwned()`。

先 abort 再失效，避免把用户主动停止的正常取消误记为 `unknown`。

## 9. 指标

`pool.snapshot()` 只返回安全字段：

```js
{
  sessions: [{ homeId, backend, state, nativeThreadId, createdEmptyThread,
               bound, visible, idleSince, lastUsedAt, invalidateReason }],
  metrics: {
    warmRequests, warmHits, warmMisses, acquires, coldAcquires, reusedAcquires,
    attaches, deletes, evictions, hostStarts, hostReuses, proxies, rssBytes,
    invalidations: { [reason]: count },
    queueMs: { count, p50, p95 },
    turnStartWriteMs: { count, p50, p95 },
    lastFailureCode
  }
}
```

- `p50/p95` 使用 nearest-rank，不插值；`[1,2,3,4,5]` → p50=3、p95=5。
- `turnStartWriteMs` 是 `turn/start` 请求写出的耗时，不是模型/网络时延。
- 这些数字是协议与资源证据，不是跨机器 SLA。
- 关闭超时：会话从活跃 map 移除，`invalidations['close-timeout']++`，
  `lastFailureCode='CODEX_CLOSE_FAILED'`；不保留可复用条目。
- `unknown` 表示结果未确认，不是已结算；外部 daemon 不归本应用清理。

## 10. 工程 Thread 预热 IPC 与 UI 语义

渲染层只通过最小 IPC 请求预热，不读取连接、socket 或协议细节：

```js
window.grokbot.unifiedWorkspaceWarmThread({
  spaceId, scopeRevision, threadId, visible
})
```

- 主进程入口为 `unified-workspace:warm-thread`；service 返回
  `{ ok, spaceId, scopeRevision, status, reason? }`，`status` 只允许
  `attached`、`existing`、`skipped`。
- `visible:true` 表示 Thread 正被用户查看，进入 visible 保护；`visible:false`
  只更新已有暖会话，不会为不可见 Thread 新建连接。
- 触发点：`loadDetail(page)` 成功，以及 `switchComposerThread(threadId)` 切到
  可执行的 Codex appserver Thread。旧 Codex 历史、只读、非 appserver、无效
  scope 和未知 Thread 不触发。
- 预热是 fire-and-forget：失败、跳过和鉴权撤销都不弹用户错误，也不显示“已准备”
  徽标；界面不能把预热成功表述为模型已经开始或任务已经执行。
- 预热不创建 Run、不写 transcript/activity、不绑定 native session，也不发
  `turn/start`。打开 Thread 只建立可复用的空连接；首次发送仍走正常 Run 记录和
  审批路径。
- 未解决的 `outcomeUnknown` Run 会阻止后续发送；用户必须在执行详情显式确认，
  该动作只结算记录，不自动重放、不 fork、不删除 native Thread。

## 10. 常用命令

所有命令使用受管的扩展盘临时目录，不修改全局 `TMPDIR`：

```bash
cd /Volumes/SanDisk/OpenBot/codex-warm-session-20261108/source
export TMPDIR=/Volumes/SanDisk/OpenBot/codex-warm-session-20261108/tmp
export npm_config_cache=/Volumes/SanDisk/OpenBot/codex-warm-session-20261108/cache/npm

node --test test/codex-appserver-host.test.js
node --test test/codex-session-pool.test.js
node --test test/codex-warm-direct.test.js
node --test test/codex-warm-lifecycle.test.js test/codex-warm-metrics.test.js
node --test test/codex-app-server.test.js test/codex-appserver-runtime-env.test.js
node --test test/codex-home-runtime.test.js
```

诊断（仅本地）：

```bash
node -e "const {codexWarmRuntime}=require('./src/codex-workspace-executor');console.log(JSON.stringify(codexWarmRuntime().pool.snapshot(),null,2))"
node -e "const {CodexAppServerHostManager}=require('./src/codex-appserver-host');console.log(JSON.stringify(new CodexAppServerHostManager().snapshot(),null,2))"
```

## 11. 失败对照

| 现象 | 含义 |
| --- | --- |
| `daemon-unavailable` | 本机 CLI 缺完整包/启动失败；已回退 direct |
| `daemon-external` | 已有 daemon 非本进程启动；只复用，不停止 |
| `unsupported-identity` | MCP/电脑工具/bearer/身份不可固定；不使用共享 daemon |
| `CODEX_WARM_UNAVAILABLE` | 未提供 pool/warmIdentity 或池已关闭 |
| `CODEX_WARM_CAPACITY` | 无保护的 idle 连接可回收后仍超限 |

## 12. 工程默认路线与禁止静默回退

- 新建工程任务会话默认走 Codex App Server。选择器只展示 `Codex · App Server`；旧调用方传入的 `agent:codex` 也建立 `choiceId=codex-appserver`、`transport=appserver` 的新绑定。
- 已存在的 `choiceId=agent:codex, transport=cli` 只作为历史兼容读取；不会自动迁移、改写或影响新 Thread 的默认选择。
- App Server 适配器、程序或 Home 不可用时，新绑定直接失败并提示；不会创建 Codex CLI 绑定，也不会改用其他 Home。
- 预热失败只返回 `skipped`，不弹“已准备”状态；Thread 绑定保持不变。`thread/start`、`thread/resume`、`onSession`、`onDispatch` 或 `turn/start` 失败都不会触发 CLI/ACP/API 的新执行，也不会自动重放或换会话。
- `daemon` 探测失败回退的是同一 App Server 协议的 `direct` 宿主，不是另一套执行器。
| `CODEX_THREAD_BUSY` | 目标 Thread 已有 writer；不 fork、不重放 |
| `CODEX_DELETE_NOT_ALLOWED` | 非空预热/已发送/resume/绑定/无订阅，禁止 delete |
| `CODEX_SESSION_ENVIRONMENT_CHANGED` | Home/cwd/二进制/授权/MCP 变化，需重新建立接续 |
| `CODEX_DAEMON_IDENTITY_CHANGED` | 停止前发现 socket/pid 已被替换，未发 stop |
| `unknown` | 已写 `turn/start` 后失去终态；关闭暖资格，沿用原 unknown 门禁 |

## 12. 回滚

关闭暖池（不传 `sessionPool` 或无 `warmIdentity`）后：

- 执行器恢复每轮创建/关闭 client；
- 已有 Thread、Run、`NativeSessionLink` 无需迁移；
- daemon/proxy 可单独关闭（host 探测一律 direct），保留 direct 暖池。
