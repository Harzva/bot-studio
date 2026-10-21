# 统一工作空间能力矩阵

> 已验证的独立候选：OpenBot 0.11.0 / Mac arm64。实际包功能、性能、迁移与真实执行验收已完成；未替换当前正式 App。
> 冻结产品提交 `c75f8838864b63da789946fe9aeb219add5fb7a5`；source `b2600c36924e5efb1055c4f8bbfb26c54a6542af0902b0801b8c1749e8a462e2`。
> ASAR `1fe0bfb85049f3231c3dc8deccdfd90fba5d1fe7415ae9dfb29ec8cc2ac7a1f6`；DMG `09234da7cc3e1fb7058fce802ced8dc2efbce17b627de3cf16113a752eac31aa`。实际结果与边界见同目录 `unified-workspace-verification.json`。

范围：Mac 本机原生候选。最终包实测清单由 `unified-workspace-verification.json` 和实际执行回执确定；下表区分产品机制与厂商环境验证。

| 通道 | 独立 Thread 执行 | 原生会话 ID | 原生恢复 | 模型回报 | 上下文可见边界 |
| --- | --- | --- | --- | --- | --- |
| OpenBot 本机 API / 既有 Harness | 按原配置和权限执行 | 通道未提供时为 null | 使用 OpenBot 保存的会话上下文，不冒称原生恢复 | 仅通道实际提供时填 reported | OpenBot 拼装与提交清单 |
| Codex CLI | 本机已配置账户与可用模型 | 从真实 `thread.started` 留存；取消前已观察到的 ID 也保留 | 本统一入口的 CLI 为 oneshot，不因取得 ID 开启 resume | 本 CLI 协议未回报则未知；请求模型与解析配置分列 | OpenBot 提交清单；CLI 内部补充内容不可见 |
| Kimi CLI | 本机已配置环境 | 文本模式不伪造 ID，不把正文中的 JSON 当协议 | oneshot；保留 OpenBot 对话 | 未回报则未知，Kimi 是执行器名 | OpenBot 提交清单；内部内容不可见 |
| 既有 ACP 适配器 | 取决于安装、账户、握手与权限 | 使用实际会话响应 | 只有握手能力、会话身份和绑定匹配时允许；不支持时禁用 | 实际 session model/config 状态及变化事件 | 提交清单；没有协议证据的内部信息保持未知 |
| 远端 Node / 远端文件目录 | 统一入口暂不支持 | 不代入本机会话 | 不开启本机替代执行 | 未验证 | 明确远端不可用，不把本地同名路径视为远端 |

历史参考，不计入候选11验收：候选10（source `a6305650…0ec3cff`、ASAR `b9d7349a…b12ba05d`）已完成既有登录环境下的三次真实提交：Codex 编写 README.md 与精确的 verify.py、Kimi 只读复核、Codex 负责人汇总。三个 Run 全部完成；验证脚本独立运行通过，两个结果引用回到原负责人；项目、任务、文件搜索与返回原会话的三项 UI 流程通过。Codex 两次原生会话 ID 有真实回执，Kimi 文本通道没有伪造 ID；三次执行的实际模型身份均未获得协议回报，仍标为未知，原生 resume 不可用。实际进程正常退出0/null，归档完成并清理隔离 profile。原件为 `package/real-executors-final-10/report.json`，与来源明确的模拟通道测试分列。

候选11同一实际包已完成恰好三次真实提交：Codex编写 → Kimi检查 → Codex负责人汇总，三个Run均done；两份生成文件摘要和独立verify.py执行0通过，真实委派及两条结果引用回到原负责人，文件参与与Human人工确认分开。模型没有回报，requested/resolved/reported保持未知；Codex两次留有native thread ID，Kimi无可验证ID，CLI原生resume均不可用。App真实退出0/null、完整归档、自有profile清理。回执：package/real-executors-final-11/report.json 与 source/X-driver-11.json。未重试、未换账号、未覆盖模型配置。

其他适配器的协议夹具证明路由和隔离机制，不等于已对所有厂商、账户或操作系统完成实测。

| 能力 | 当前机制 | 不作出的推断 |
| --- | --- | --- |
| BOT / 项目 / 文件 | 同一对象与空间范围的三个导航视角 | 切换视角不会创建任务或重发消息 |
| 任务委派 | 显式父任务、负责人与接收者、结果来源引用 | 不从聊天文字或旧 action ledger 猜父子任务 |
| 目录绑定 | 原生选择器授权、本机物理身份与 locator revision | 名称或 cwd 不自动创建项目 |
| 文件轻量协作 | Human本窗口查看、已引用文件的活动BOT、真实操作历史及执行器logo | 不推断其他用户在线、不把历史当当前编辑、不提供多人实时同改 |
| 文件搜索 | 本机 worker、持久文件身份、可重建正文索引 | 无模型调用；不声称未覆盖文件也已搜索 |
| 交付文件 | 校验所选 FileRef/revision 后保存人工确认 | 不是该 BOT 写入文件的工具证据 |
| 历史上下文 | 不可变片段加每项实时授权检查 | 快照不授予已撤销的权限 |
| Codex 旧历史 | 个人空间主动接入；来源、项目、归档、标题搜索与正文分页；可关闭 | 只读引用，不自动创建BOT/绑定目录/执行任务，不承诺全部版本与账号目录 |
| Codex 历史续聊 | 此只读入口声明不支持；不提供发送控件 | 读到原生会话ID不等于原生恢复已实现 |
| 崩溃恢复 | 原操作 ID、事务与 outbox 核查，未知结果待核实 | 不自动重复外部请求 |
| 回传修复 | 复核已确认输出后补引用 | 不补造缺失输出、不再次执行 |
| 备份恢复 | profile、持久浏览器数据、SQLite 一致快照及新目录恢复 | 不隐式备份所有外部项目、不自动安装旧 App |

创建 BOT 的执行器目录保留已窄合的既有适配能力。WorkBuddy 不因 CodeBuddy 存在就被标为已接通；模型名称、厂商品牌或安装检测也不等于实际运行通过。

长期人机共管已写入方案：同一任务中允许Human与BOT分别派发，使用独立头像、控制者和交接记录，文件视角沿用同一身份。本次先交付既有BOT执行路径；无BOT直接执行、Human接管和新增原生恢复适配是后续阶段，不能据设计文档推断已经可以操作。
