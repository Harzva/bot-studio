> 历史设计记录：此页保留自之前的公开分支。0.9.3 当前能力和限制以 [README](../README.md) 与 [SOURCE](../SOURCE.md) 为准。

# 主 bot 的三条语义（A1）

主 bot 不是头衔，它在三个具体时刻替用户做决定。三条语义都落在后端（`src/primary.js`
是唯一判定处），界面只是显示结果。

## 1. 启动默认选中

打开应用落在哪：

| 存的 `activeId` | 结果 |
| --- | --- |
| 还有效 | 留在上次那个会话（用户在哪就在哪） |
| 指向已删除的机器人 / 为空 | 落到**主 bot**，不是列表第一个 |
| 一个机器人都没有 | `null`，界面走建 bot 引导，不编一个「默认机器人」 |

实现：`primary.session(state)`；`state:load` 用它改写返回的 `activeId`。
不写盘 —— 启动不该因为「读了一次」就改用户的记录，等下一次正常保存自然落盘。

## 2. 派单默认调度者

| 派单时 | 结果 |
| --- | --- |
| 指定了存在的机器人 | 派给它，`origin = human` |
| 没指定 | 派给**主 bot**，`origin = primary-fallback`，返回 `fallback: true` 并附一句人话 |
| 指定了不存在的机器人 | **报错，不改派**（`NOT_FOUND`） |
| 一个机器人都没有 | 报错 `NO_BOT`，提示先建一个 |

「指定错人不改派」是硬口径：悄悄换人比报错更糟 —— 用户以为活派给了 A，实际跑在 B 的工作目录里，
产物也落在 B 的空间。`tasks_dispatch` 工具的 `botId` 因此从必填改成可选（留空 = 主 bot）。

`newTask` 不再编 `botId = 'default'`；`board.enqueue` 拒绝没有 `botId` 的任务，避免「无主任务」
占用谁的工作目录全靠猜。

## 3. 渠道消息兜底接收者

两条路径，都已经实现并有测试：

**A. 删除机器人时接管**（`hub.adopt`）

绑着 Telegram 的机器人被删除，那个 Token 不会自己消失。只停轮询的结果是：对面还在发消息，
永远没人回，界面上什么也不说。所以删的时候把绑定交给主 bot：

- 搬：Token（`secrets.json`）、允许名单（**并集**）、会话、`offset`（取大）、渠道身份
- 记：`adoptedFrom = { botId, at }`，`status()` 与 `chats()` 都能看到来源
- 拒：接管方已经绑了自己的 Token 时**不接管**（一个 Token 两个轮询会互相吃 update）
- 退：接管失败就按**释放**处理 —— 停轮询、清 `channels.json` 记录、清凭据，不留「没人用但还在」的 Token

**B. 消息到了但主人已经不在了**（`hub._handleUpdate`）

渠道还在轮询、`botId` 却已从状态里消失（删除的瞬间、或从别的设备同步过来时缺失）：
消息转给主 bot 处理，并按主 bot 记账（`chat.adoptedFrom` 留痕）。**允许名单不被兜底绕过** ——
主 bot 没被授权接收这个会话时，明确回一句「请在桌面端把这个会话加进允许名单」，不静默丢掉。

## 边界（写在这里，免得以后当成 bug）

- 群机器人（企业微信 / 钉钉 / 飞书 / 通用 webhook）只能发，没有入站，因此不参与「兜底接收」，
  删除时只会走释放。
- 接管是**渠道级**的：`adoptedFrom` 记在渠道记录上；`chat.adoptedFrom` 只在 B 路径上单独打。
- 一个 Token 只归一个机器人：接管方已有 Token 时不抢，宁可释放源凭据。
- 删除后主进程会推一次 `state:changed`：界面手里的旧快照必须对齐，否则它下一次整体回存会把
  刚删掉的机器人连同渠道状态写回来（这条是端到端测试逼出来的真 bug）。

## 验收

| 层 | 内容 | 结果 |
| --- | --- | --- |
| 单测 | `test/primary.test.js` 18 项（三条语义 + 删除清算计划） | 通过 |
| 单测 | `test/channel-adopt.test.js` 11 项（接管/拒绝/退化/释放/消息兜底，真回环 HTTP + 假模型） | 通过 |
| 单测 | `test/tasks.test.js` 追加 2 项（无主任务拒绝入队、`origin` 可辨） | 通过 |
| 真 Electron | `npm run test:primary` — `test/primary-bot.e2e.js` 25 项 | 通过 |

端到端覆盖的关键几步（不是逐字段，而是行为）：绑 Telegram → 设主 bot → 删除绑着渠道的机器人
→ Token 搬到主 bot 名下且老机器人名下清空 → `channels.json` 留 `adoptedFrom`、允许名单跟过来
→ 主 bot 的渠道真的开始轮询 → 有人在那个会话里说话，主 bot 用假模型真回了一条
→ 不填 `botId` 派单落在主 bot 名下且 `origin = primary-fallback` → 指定不存在的机器人报错
→ `activeId` 指向已删机器人时打开的是主 bot → 冷启动接管关系还在、且不重放旧消息。

## 还没做

- 界面上的可见提示：接管发生时只回了一个 `channels` 数组给调用方，`Bot 配置`里还没有
  「这个渠道是从 X 接管的」那一行（渲染层正被并发改造，等它稳定）。
- 三格控制台之外的"管理入口"能力：看得到数字，但点不进去（见 [主 bot 控制台](primary-console.md)）。
- 零机器人时的建 bot 引导：首屏清单已经在（`src/onboarding.js`），但新装仍直接种一个
  「我的 OpenBot」，两种默认的取舍没定（台账 `new-install-onboarding`，blocked）。
- 手机端 A2（主 bot 首屏可见）已做：`src/mobile-first-screen.js` + `renderer/openbot-mobile.css`，
  随 0.0.13 发布。
