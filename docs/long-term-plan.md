# 长期计划台账（每小时自动推进读的那一份）

更新时间：2026-10-19。当前 **17 项：todo 12 · doing 0 · done 0 · blocked 5**。

## 为什么有这份东西

之前每个小时的自动推进是这么决定做什么的：读上一轮日志末尾那句「下轮：A 或 B」，从那几个候选里挑一个。问题是这句话只活一轮 —— 挑中的如果是被外部条件卡住的（缺凭证、要付费、要产品取舍），下一轮又会重新挑它一次；而不在候选里的长期目标（比如 L3 三条验收）永远不会被想起来。

现在把「有哪些长期目标、谁依赖谁、什么算做完、证据在哪」写进 `docs/long-term-plan.json`，由 `scripts/plan.js` 算下一条。判断逻辑不在提示词里，提示词只负责照做。

三份文档的分工：

| 文件 | 管什么 |
| --- | --- |
| `docs/long-term-plan.json` | **顺序与状态**：17 项目标的优先级、依赖、验收口径、证据指针。机器读。 |
| `docs/todo.md` | **细节**：人看的待办与已完成记录，每项写完补一句验收结论。 |
| `docs/roadmap.md` / `docs/development-plan.md` | **方向**：六段（S1 站稳 → S6 正式候选）的交付次数区间与 1.0.0 门槛；plan.json 里的条目按段归位。 |

## 每轮怎么做

```bash
cd grok-bot-desktop
node scripts/plan.js          # 下一条 + 两条备选
```

- **有 `doing` 的条目** = 上一轮没干完（或进程断了），接着做它，不要另起一条。
- **下一条被外部条件卡住** → `node scripts/plan.js block <id> --reason="..."`，再取下一条。原因必须具体到「缺什么、谁能解」，否则下一轮还会撞一次。
- **发现新缺口** → 直接往 `long-term-plan.json` 的 `items` 加一条（写清 `acceptance` 与 `ref`）。只写在日志里的「下轮候选」下一轮读不到。
- **做完** → `node scripts/plan.js done <id> --evidence="单元 820/820; docs/xxx.md"`。
  证据必须可核对：测试数字、e2e 套件名、文件路径。`check` 会验 `done` 有没有证据、证据里的路径在不在。

脚本不替你判断「这条值不值得做」——它只保证：**P0 先于 P1、依赖没完成的不许开工、同一时间只有一条在做、没证据不算做完**。

## 台账的四个状态

| 状态 | 含义 | 谁能改 |
| --- | --- | --- |
| `todo` | 可以开工 | `claim` 后变 doing |
| `doing` | 正在做（同一时间只允许一条） | 做完 `done`，做不动 `block` |
| `done` | 完成，且带证据 | 终态 |
| `blocked` | 外部条件卡住，必须写原因 | 条件具备后手工改回 todo |

`blocked` 不是垃圾桶：`vision-matrix-paid`（要付费）、`bidirectional-app-msg`（要企业应用凭证与回调）、`merge-two-lines`（要用户拍板）、`new-install-onboarding`（产品取舍）、`signing-notarize`（要 Apple 证书）—— 每一条都写清了缺什么。条件具备就把状态改回 `todo`，不用重写条目。

## 当前这批条目从哪来

按 2026-10-19 重制的[路线图](roadmap.md)归段：

- **S1 站稳（第 9–14 次）**：`release-0.0.12`、`mobile-first-screen`、`primary-console`、`honest-degradation`、`group-drag`、`status-line-budget`，外加两条待拍板（`new-install-onboarding`、`merge-two-lines`）。
- **S2 常驻（第 15–26 次）**：`l3-cross-restart-promise`、`l3-permission-ledger`、`l3-identity-boundary`、`vision-matrix-paid`（blocked：要付费）。
- **S4 组织（第 41–54 次）**：`l4-expand-accountability`、`mobile-route-decide`。
- **S5 生态（第 55–72 次）**：`bidirectional-app-msg`（blocked：要凭证）、`qr-login`。
- **S6 正式候选（第 73–100 次）**：`signing-notarize`（blocked：要 Apple 证书）。

**S3 执行主机（第 27–40 次）目前一条可执行条目都没有** —— 这是台账已知的缺口，不是它已经做完。补的时候按路线的退出条件拆：远程主机、隔离桌面、控制权校验、断线恢复、双桌面。S2 的配额 / 记忆治理 / 4 小时运行、S4 的父子派单 / 7 天运行、S5 的三个市场同理。

依赖关系只有三处，都是真的：`honest-degradation` 要等 `primary-console`（得先有「我现在统管什么」才谈得上「缺什么」）；`l3-permission-ledger` 要等 `l3-cross-restart-promise`（先有跨重启的记忆与进度，再谈权限记录）；`l4-expand-accountability` 要等 `l3-permission-ledger`（展开里要能看到审批记录）。

## 校验

```bash
node scripts/plan.js check
```

会拦住：重复 id、依赖不存在、依赖成环、`done` 没证据、`done` 的证据路径不存在、`blocked` 没原因、`doing` 没时间、同时两条 `doing`、`ref` 指向不存在的文件。单测在 `test/plan.test.js`（29 项），随 `npm test` 一起跑。
