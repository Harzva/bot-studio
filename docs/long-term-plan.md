> 历史设计记录：此页保留自之前的公开分支。0.9.3 当前能力和限制以 [README](../README.md) 与 [SOURCE](../SOURCE.md) 为准。

# 长期计划台账（自动推进读的那一份）

更新时间：2026-10-19。当前 **34 项：todo 26 · doing 0 · done 3 · blocked 5**，覆盖路线图 S1–S6 六段。

## 为什么有这份东西

之前每个小时的自动推进是这么决定做什么的：读上一轮日志末尾那句「下轮：A 或 B」，从那几个候选里挑一个。问题是这句话只活一轮 —— 挑中的如果是被外部条件卡住的（缺凭证、要付费、要产品取舍），下一轮又会重新挑它一次；而不在候选里的长期目标（比如 L3 三条验收）永远不会被想起来。

现在把「有哪些长期目标、谁依赖谁、什么算做完、证据在哪」写进 `docs/long-term-plan.json`，由 `scripts/plan.js` 算下一条。判断逻辑不在提示词里，提示词只负责照做。

三份文档的分工：

| 文件 | 管什么 |
| --- | --- |
| `docs/long-term-plan.json` | **顺序与状态**：32 项目标的阶段、优先级、依赖、验收口径、证据指针。机器读。 |
| `docs/todo.md` | **细节**：人看的待办与已完成记录，每项写完补一句验收结论。 |
| `docs/roadmap.md` / `docs/development-plan.md` | **方向**：六段（S1 站稳 → S6 正式候选）的交付次数区间与 1.0.0 门槛；plan.json 里的条目按段归位。 |

## 每轮怎么做（每小时触发，一轮最多 3 片）

```bash
cd grok-bot-desktop
node scripts/plan.js begin --minutes=50   # 取运行锁；BUSY(3) 就本轮什么都不写、直接结束
node scripts/plan.js          # 正在做的那条 + 下一条 + 两条备选
node scripts/plan.js stages   # 六段各有多少条、现在有几条能开工
```

**平台只支持小时级触发**：`FREQ=MINUTELY`（10/15 分钟）能被存下来，但算不出 `next_run_at`，等于永不触发。所以一轮不要只做一片 —— 一轮做 1–3 个可提交切片，第 30 分钟开始收尾，把一小时用扎实。

1. **先看有没有 `doing`**。有就接着它做，别另起一条。超过 `staleMinutes`（默认 20）没动的，用 `takeover` 接手 —— 上一轮被进程杀掉时，台账不会被一条永远不结束的 doing 锁死。
2. **拿一片**：一个函数、一个界面区块、一条断言、一段文档。做完就提交，用 `note` 记下做到哪：
   ```bash
   node scripts/plan.js note <id> --text="分组下拉已接，缺重启后保持的断言"
   ```
3. **一整条的验收全部满足**才 `done`，而且必须带证据：
   ```bash
   node scripts/plan.js done <id> --evidence="单元 850/850; 真 Electron 15/15; docs/xxx.md"
   ```
   证据要可核对：测试数字、e2e 套件名、文件路径。`check` 会验 `done` 有没有证据、证据里的路径在不在。
4. **做不动** → `block <id> --reason="缺什么、谁能解"`，再取下一条。原因必须具体，否则下一轮还会撞一次。
5. **收尾必须 `node scripts/plan.js end`**（成功、失败、提前退出都要）。锁不释放，后面几档全被挡掉。

## 中途微调（计划是活的，但要留痕）

跑的过程中发现计划不对，**就改计划**，不要硬着头皮按错的验收做完。三条命令：

```bash
node scripts/plan.js add --id=xxx --title="…" --stage=S1 --priority=P1 --size=S \
  --acceptance="…" --reason="为什么计划里原来没有这一条" [--dependsOn=a,b] [--ref=docs/x.md]
node scripts/plan.js amend <id> --size=L --reason="干起来比 M 大"      # 可改 title/acceptance/size/priority/stage/dependsOn/ref/track
node scripts/plan.js changes                                          # 最近 15 条改动
```

| 发现 | 动作 |
| --- | --- |
| 一条 M 干起来像 L | `amend --size=L`；需要跨多轮就拆成子条目，父条目 `dependsOn` 挂上去 |
| 验收写了拿不到的证据 | `amend --acceptance` |
| 发现计划外的缺口 | `add` 一条，挂到真正的前置后面 |
| 依赖挂错 / 顺序错了 | `amend --dependsOn`；成环会被回滚 |
| 被外部条件卡死 | `block --reason`，不要 amend 成 todo 骗自己 |

护栏：

- **必须写 `--reason`**，`check` 会拦住没有原因的记录；changelog 留最近 50 条。
- 改完脚本整体自检，**不自洽就回滚**（依赖成环、id 冲突、ref 不存在都过不去）。
- **已 done 的条目不许 amend** —— 发现验收写错就新开一条「更正」，历史不改写。
- 一轮最多改 2 次计划；改计划和改代码尽量不要混在同一个提交里。

## 运行锁（为什么需要）

小时级的定时器不感知上一轮结束没有。两轮同时改同一批文件是这里最难查的失败：各自 `verify` 都绿，合起来的提交却互相覆盖。

`.loop.lock`（已 gitignore）只做一件事：上一轮还在跑，本轮**立刻退出、零写入**。锁超过 `--minutes`（本轮传 50）视为上一轮已死，可覆盖并打印「已覆盖」。`begin` 返回 BUSY 时**不能**调 `end` —— 那把锁不是这一轮的。

脚本不替你判断「这条值不值得做」——它只保证：**阶段先于优先级、依赖没完成的不许开工、同一时间只有一条在做、没证据不算做完、两轮不会同时改文件**。

## 排序规则

`ready()` 的排序是 **阶段（S1→S6）→ 优先级（P0→P2）→ 文件顺序**。

阶段排在优先级前面，是因为路线图的阶段是**交付区间**（S1 = 第 9–14 次，S2 = 第 15–26 次）。同一阶段内才用优先级决定先后。如果优先级压过阶段，S4 的一个 P1 就会插到 S1 的 P1 前面，路线图的顺序变成装饰。

例外是依赖：`remote-exec-host` 依赖 `merge-two-lines`（要用户拍板合并与否），所以 S3 现在 0 条可开工。这是如实反映，不是脚本坏了 —— `stages` 会把每段「几条能开工」直接打出来。

## 台账的四个状态

| 状态 | 含义 | 谁能改 |
| --- | --- | --- |
| `todo` | 可以开工 | `claim` 后变 doing |
| `doing` | 正在做（同一时间只允许一条） | 做完 `done`，做不动 `block`，超时 `takeover` |
| `done` | 完成，且带证据 | 终态 |
| `blocked` | 外部条件卡住，必须写原因 | 条件具备后手工改回 todo |

`blocked` 不是垃圾桶：`vision-matrix-paid`（要付费）、`bidirectional-app-msg`（要企业应用凭证与回调）、`merge-two-lines`（要用户拍板）、`new-install-onboarding`（产品取舍）、`signing-notarize`（要 Apple 证书）—— 每一条都写清了缺什么。条件具备就把状态改回 `todo`，不用重写条目。

## 六段各自的条目

| 段 | 交付次数 | 条目 |
| --- | --- | --- |
| **S1 站稳** | 9–14 | `release-0.0.12`、`mobile-first-screen`、`primary-console`、`honest-degradation`、`status-line-budget`、`group-drag`；待拍板 `new-install-onboarding`、`merge-two-lines` |
| **S2 常驻** | 15–26 | `l3-cross-restart-promise`、`l3-permission-ledger`、`l3-identity-boundary`、`quota-ledger`、`memory-governance`、`soak-4h`；`vision-matrix-paid`（blocked：要付费） |
| **S3 执行主机** | 27–40 | `remote-exec-host`、`isolated-linux-desktop`、`control-authority`、`reconnect-recovery` |
| **S4 组织** | 41–54 | `l4-expand-accountability`、`parent-child-dispatch`、`mobile-route-decide`、`cross-device-conflict`、`soak-7d` |
| **S5 生态** | 55–72 | `qr-login`、`market-install-rollback`、`schedule-trigger`；`bidirectional-app-msg`（blocked：要凭证） |
| **S6 正式候选** | 73–100 | `migration-restore`、`soak-30d`、`support-matrix`；`signing-notarize`（blocked：要 Apple 证书） |

条目是**下限**，不是全部工作：一条 L 在执行中总会分出新的子条目，发现了就往 `items` 里加（写清 `acceptance` 与 `ref`），不要只写在日志里 —— 下一轮读不到日志。

## 依赖关系（都是真的）

- `honest-degradation` → `primary-console`：得先有「我现在统管什么」，才谈得上「缺什么」。
- `l3-permission-ledger` → `l3-cross-restart-promise`：先有跨重启的记忆与进度，再谈权限记录。
- `l4-expand-accountability` / `parent-child-dispatch` → `l3-permission-ledger`：展开与血缘里要能看到审批记录。
- `quota-ledger` → `l3-permission-ledger`：配额要在记账能跨重启之后才有意义。
- `soak-4h` → `l3-cross-restart-promise`；`soak-7d` → `soak-4h`；`soak-30d` → `soak-7d`：长跑是递进的。
- `remote-exec-host` → `merge-two-lines`；`isolated-linux-desktop` → `remote-exec-host`；`control-authority` → `isolated-linux-desktop`；`reconnect-recovery` → `control-authority`：S3 是一条链，跳不过去。
- `market-install-rollback` → `remote-exec-host`：市场装的东西要有地方跑。
- `cross-device-conflict` → `l3-identity-boundary`：先有身份与记忆边界，才谈多设备不串台。
- `support-matrix` → `vision-matrix-paid`：视觉矩阵没结论，支持矩阵不能写「通过」。

## 校验

```bash
node scripts/plan.js check
```

会拦住：重复 id、依赖不存在、依赖成环、`done` 没证据、`done` 的证据路径不存在、`blocked` 没原因、`doing` 没时间、同时两条 `doing`、未知 `stage`、`ref` 指向不存在的文件。单测在 `test/plan.test.js`（59 项），随 `npm test` 一起跑。
