# Harness Router 首期执行记录

2026-10-22，首期候选验收完成。计划见工作区 OPENBOT-HARNESS-ROUTER-PLAN.md。这是独立候选交付记录；未正式安装或公开发布。

## 来源与约束

自有树 native-harness-router 从正式干净 HEAD 4f6328173a273e3f6dac721869f9955e1b8e41a6 创建，合入统一执行器候选 5a919a615a082560efd83ca62fbec61fbd1aa601；产品合流提交 aa65feff11ac0d1754e210acff31cf3897aaeff0；UI 基线提交 d1af14e。再读 CURRENT，正式主线仍为 native-supervisor-feishu / 0.10.31，HEAD 与 clean 状态保持。

保留监督者独立授权、最小任务投影、执行前和晚到结果检查、任务 pin、closed-sync；飞书独立服务补传 executor binding 校验。没有整树覆盖 renderer。原131项中只有已独立视觉复核的交接 JS/CSS 变化；新增 switch JS/CSS 纳入保护，现133文件/1inline，基线测试58通过。继承的 unified-executors 验收文档只描述旧候选。

只读复用正式树 node_modules，未运行安装。将锁中已有 semver7.8.5 提升为直接依赖。未修改正式 App、真实 home、生产服务或并行 Android/Hub/右栏/桌宠工作树。

## 已完成的源码切片

- M1：已启动异常带 completionStatus unknown 进入 TaskBoard；未知 worker 不续派。只有宿主核定的纯 API/text review 可以有限恢复，证明绑定任务/mission/owner/授权/执行代次，并检查依赖排空。真实 TaskBoard 来源由私有 WeakMap token 证明，主聊天相同 runId 或复制 JSON 均不能取得恢复权限；不通过通用 resolveUnknown 解锁。
- M2：ACP v1 select/boolean/mode 请求按协议发送，严格验证成功回包后提交；模型仅采用唯一的 model-category select。不调用已移除的 session/set_model。显式 initialize 不发 prompt；oneshot 不建立持久会话，过期回包拒绝。配置服务经过现有 lease/权限/程序身份检查，工作空间 Bot 保持专属入口。认证仍 unknown，发现模型不等于真实账号任务已验。
- M3：JSON adapter package 加 packageVersion、host/agent/platform 兼容范围、HTTPS 来源与精确 revision、内置 logo 引用。Store v2 兼容旧摘要，保存一版 previous；同 ID 更新和回退需审阅，保存后正常重启生效，当前 runtime 不热替换。host/platform 导入前检查；run/switch 前检查观测 agent 版本。首次导入注册失败返回已保存待重启并封闭继续写。约束为单 App 实例/单 store，保存前比较不是任意多进程原子 CAS。目录 verification 仍 unverified。独立复核无剩余具体阻断。
- M4：WorkBuddy5.8.3、内置 CLI publishVersion2.161.0，静态入口含 --acp --acp-transport stdio。隔离 initialize-only 探测和纯 Node --version 对照均在运行环境启动时 abort，状态 blocked-before-cli-entry。没有 initialize 回包、session/new、prompt、登录或模型请求；不能推断产品不支持 ACP，也不能标为已接入。见 workbuddy/assessment.json。
- M5：宿主将本轮 lease 的执行器、代次和适配/程序版本写入原 tasks.json，早于执行副作用；同一记录进入完成回执。publicTask 与只读 Bot 交流投影提供版本化 task.snapshot，不新增事件数据库。历史缺记录不拿当前 Bot 配置补造；取消意图与未知执行结果分别保留。原生配置与历史执行器标签由 cxluna 实现/截图验证；源码整体验收16项、创建9项、真实交接13项通过。

## 验证证据

证据根：work/native-mainline-evidence/20261022-harness-router。

| 日志（source/） | 结果与范围 |
| --- | --- |
| merge-tests-03.log | 235通过、1既有跳过、0失败；执行器/监督/飞书/API/团队 |
| recovery-all-07.log | 100通过；unknown worker、只读 review 恢复及伪造来源拒绝 |
| agents-actual-09.log、agent-runtime-actual-09.log | 实际调用旧 run() 入口，无 FAIL；只加载文件的 node --test 不等于运行这些测试 |
| configuration-reviewed-13.log | 47通过；审查发现的 oneshot、多个模型控件、非法成功回包问题均补回归 |
| adapter-version-new-17.log | 60通过；包 metadata、兼容阻断、更新/回退、保存失败行为 |
| task-trace-18.log | 历史60通过、1失败；旧断言要求原样错误对象，与 M1 cause+unknown 包装冲突；已修正并经较新的 task-trace-22、全量24、handoff-integration-26确认 |
| full-npm-19.log | 历史失败：VM夹具缺少 Feishu 参数及监督状态方法，修复后原18项断言通过 |
| full-npm-24.log | 完整退出0：核心986/986；附加TAP1385通过、2既有skip、0失败/取消 |
| version-compatibility-25.log | 0.10.32后23通过 |
| handoff-integration-26.log | 19通过；真实任务来源/取消/交接投影 |
| ui-baseline-27.log | 58通过；保护133文件与1inline |
| creation-host-28.log | 实际源码 App 9项通过；ACP创建后只读配置，零网络请求，正常退出和清理 |
| handoff-repair-after.log | 实际源码 App 13项通过；双Bot交流、6次回环模型请求，零外部请求 |

原生 source UI 首次整体验收失败：五轮 DSH→Pi→Kimi ACP→Codex CLI→DSH、重启保留及浅深/紧凑/键盘阶段通过；后续测试在 host idle 与 renderer Stop→Send 更新之间抢点，未发出下一请求。已保留 ui-before/result.json、截图与失败资料，测试改为等待真实 Send 控件后 ui-config-host/result.json 全16项通过。中间截图不作为整套成功。

实际交接首次在执行前被 EXECUTOR_FILES_LINK 拒绝：测试临时目录经过 macOS /var 符号链接，0模型请求；规范为 realpath 后全13项通过。创建全9项通过，两次0退出、原生进程全部结束，0渲染错误/网络请求。

0.10.32构建29与release31通过；实际包执行器16/API17/团队16/飞书21通过。源/包功能使用自有回环模型与协议夹具，飞书SDK边界fake，无真实厂商账号。统一执行器故障场景含预期exit23及损坏状态state:save拒绝，其余正常退出；成功资料均清理。

Luna/max只读复核33张截图，接受，保留紧凑列表省略、临时下拉遮住表单底部、重试入口偏弱等可读性限制。已验App、永久副本、只读挂载DMG完整76131项逐字/权限/链接目标一致，正常卸载；690生产依赖、69175生产文件、DSH0.6/Node22.23.3、签名通过。候选注册1→0，canonical1→1，正式App摘要与主线clean保持。详见 harness-router-verification.json。

## 交付

永久App与DMG在证据根 delivery/。source d853ea3194d87f2dca024e9f8a0a751762531a9a04440d15f2b2f66ba46d6c69；ASAR 0e7772314dbfd9da84681231073206cbac98f33710f9dc0d2df012f757f488b6；DMG 2472a000e9caa273b5c5bd0de87a21c599b4b216c0eeed7726417a35a3a980a4。Mac arm64、ad-hoc未公证；源码/测试/文档留在自有分支，不改变正式主线。
