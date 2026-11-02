# RSI-Bot 接入 OpenBot

本接入基于原生主线 `853ccbc9133c3629ccdc4bb92bce7b1bfd71bd60`，使用独立包 `@rsi-bot/core@0.2.0`，通过 vendor tarball 和 lockfile 固定。源码候选与已安装 App 分别验收。

后续按“BOT 模板表达方法，宿主提供能力”扩展。RSI BOT 自身也是模板；经过验证、可分享的模板及运行案例可作为按需检索的 few-shot。当前尚未实现模板案例检索，方向见 [RSI-Bot 模板设计](https://github.com/Harzva/RSI-Bot/blob/main/docs/bot-templates.md)。

## 任务内适应

工作空间的 API BOT 可使用 `rsi_inspect`、`rsi_adapt`、`rsi_rollback`、`rsi_publish`、`rsi_adopt`，沿用已有对话、停止和授权入口。DSH、Pi、legacy 共用目录；普通全局对话或没有任务绑定的宿主不开放这些工具。CLI、远端空间执行仍遵守原有支持边界。

宿主绑定任务、空间、实例与每轮3次改动额度，模型不能换目标或扩大额度。当前支持 persona 和文本技能；数值超参数、可执行插件仍使用原有设置/插件安装能力，不在 RSI 同轮续行范围。保存成功不等于质量提高。

自身适应同步完成 CAS、持久化与回读后，仅接纳这一次准确版本变化。下一次模型调用替换宿主上下文前缀，保留任务及完整模型/工具消息。模型连接、执行器、权限、插件、成员、空间 Profile、普通文件或外部配置修改仍使旧轮失效。通用设置工具保持“保存后结束旧轮”语义。

## 类与实例

共享资产 schema v2 持久化 `defaultVersion` 与 release `optional`。普通类发布保持既有默认语义，RSI 只调用 `publishOptionalClassAssets`，不改变默认。已有实例固定引用版本；新增空间/成员只取默认版本，撤回默认后使用0，不回退另一个历史版本。v1读取不改写资料。

发布要求来源动作、每项技能的溯源与适用范围、宿主通过证据。采用重新检查来源、内容、版本与后续失败，保留本地同 ID 覆盖和停用项。共享和采用复用授权窗口展示准确材料；等待批准后重新检查内容与版本。

## 证据与状态

宿主目录 `org-workspaces/rsi/` 下，`actions.json` 保存意图、回执、额度与溯源；`executions.json` 保存实际模型 dispatch 的 revision/configDigest 和验证结果。BOT 不能提供 passed 或伪造验证。任务终态直接读取 OpenBot 会话存储，停止、关闭和重启使用同一份权威状态。

`service.recordRsiValidation({runId,dispatchIndex,actionId,status,validator,cost})` 是宿主验证流水线端口，不向模型或 renderer IPC 开放，只接受实际执行过的准确配置。正常回复完成不会产生正面证据。桌面没有通用自动质量验证器，因此不会从任意聊天自动生成正面证据或自动类晋升。2026-11-02 源码候选提供另一条明确的[人工经验审阅入口](core-convergence.md)：准确完成运行 → 私有候选 → 桌面拥有者人工验收 → 原生分享确认 → 可选类版本 → 其他实例明确采用。人工记录不伪装为自动验证器结果，也不绕过 RSI 工具原有的宿主证据要求；源码、隔离交互验收与正式安装分别记录。

任务内适应没有强制的外层候选优化循环；验证是分享与采用的条件。首版任务族固定为 `workspace-text`，不代表已经测量跨任务泛化。

## 故障与范围

核心先落 pending 意图，再改宿主，最后落完成回执。两份存储没有原子事务；pending/uncertain 会冻结该账本的新修改，不自动重复动作。锁不自动抢占，账本默认8MiB，无自动清理或对账界面。正常动作与根额度跨重开保留；配置回退不撤销外部副作用。

主动发现/唤醒、RSI 专用 BOT 预置、可执行 skills 安装、自动验证任务、元改进效果实验属于后续增量。本接入不自动创建 BOT 或定时任务，未测真实供应商模型质量提升和递归收益。

## 验收入口

```sh
npm run test:rsi
npm run check:ui-baseline
node test/org-workspaces.e2e.js
OPENBOT_E2E_APP=/absolute/owned/OpenBot.app node test/org-workspaces.e2e.js
```

最后一项只允许本轮隔离候选，不能指向正式 App。确定性模型 fixture 验证调用链与状态，不代替真实模型能力实验。原生 App 使用临时资料和本地模型端点；源码、包与正式安装分别记录。

2026-10-22 隔离候选已通过33项最终 RSI 专项、源码及真实包各23项原生检查、七图独立视觉复核、692生产依赖与签名检查；只读 DMG 内76,183个物理条目与已测试 App 完全一致。完整 npm 回归在最后一项宿主输入限制修正前为 core986 + TAP1706 通过、2项既有skip，末次修正纳入33项专项。详细证据与范围见 [验收回执](rsi-verification.json)。本候选未正式安装；后续主线已前进到0.12.3，合流须保留其版本/UI并重验组合包。
