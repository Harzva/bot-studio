# 智能体工作空间 0.10.4 集成交付

2026-10-20，智能体工作空间的接入、额度查询、草稿优化及 Kimi 文本输出修复已合入当前原生组合，并同路径安装到 `/Users/mac/Applications/OpenBot.app`。开发入口为 `work/native-agent-workspace-release` / `codex/agent-workspace-release`，产品冻结 `e8d7dfb532a1bb0268f1318662b282c0987c4819`；后续文档合并不改变运行输入。机器可读结果见[最终回执](agent-workspace-integrated-verification.json)。

## 入口与行为

在侧栏底部打开「智能体工作空间」，点击「一键接入已安装智能体」，为检测到的本机智能体创建固定绑定的 Bot。每个 Bot 使用对应安装与登录上下文，沿原聊天和任务入口执行；不会静默更换执行器或账号。展开卡片管理职责、模型、思考强度与额度，使用说明见[智能体工作空间](agent-workspace.md)。

Codex 首次接入自动只读发现模型、逐模型思考强度和官方额度；每次任务前独立核验，已知耗尽阻止执行。停止会中止该任务的额度查询；刷新保留草稿、拒绝旧结果覆盖新状态，并提示部分失败。Kimi 使用明确的文本输出模式，保留 JSON、空白和换行。其他未适配的模型选择或额度如实显示默认或未知。配置迁移只带便携期望，新机器须显式重绑。

设置 → 数据与同步 →「工作空间」仍是[组织空间](org-workspaces-desktop.md)入口。它保持 M0 本机 API 无工具文字范围；CLI、智能体工作空间绑定 Bot、Node、Computer Use、自动派单/学习和完整组织迁移仍未接通。本次保留 0.10.3 的离线导入组织身份 guard，以及组织、Meta Profile、默认 DSH 和显式 Pi。

## 准确来源

| 项目 | 已核实值 |
| --- | --- |
| 版本 / builtAt | 0.10.4 / `2026-10-19T20:01:10.624Z` |
| 完整运行源码 SHA | `0cb22684ad276eed5890dd767a055f1ec5c1bd25bb9804526b644ec3427846bf` |
| 实际 ASAR 字节 SHA | `0e7b6decbd198ca4348733e23c50b3ad79dd54378ef685db5b69d21c55aa1b29` |
| 交付 DMG SHA | `38502041954c03f313177bb590c8abdd3935f127ba28c1687d6ca77425d988d5` |

UI 基线为 `openbot-native-ui-20261020-workspace-integrated`：72 资源 / 1 inline，保护 SHA `49f48a38601b78261d628b0f6374fdf40478eedb0b1bbdf255d935317efb36b0`。相对组织主线只有智能体工作空间脚本改变，其余 71 资源和内联样式保持。产品窄合智能体提交 `e308aa1` 与组织补丁 `3cbce1c`，沿用原生 UI 谱系。

## 本轮验证

| 范围 | 实际结果 |
| --- | --- |
| 专项 | 智能体/文本适配 92、Meta Profile 95、UI 基线 23 均通过 |
| 仓库原生 npm 回归 | 核心 941 + 补充 45、组织记忆 48、桌面空间 48，通过且 exit 0 |
| 冻结源码 Electron | 智能体空间 15、组织空间 21；6 次正常退出 `0/null` |
| 真实候选包 | 智能体 15、组织 21、Meta 13、DSH 13、兼容 Node 1；10 次 GUI 正常退出 `0/null` |
| 真实已登录 CLI | 7 项；Codex 读取 3 个模型/强度与实际耗尽额度，执行入口 0 次；Kimi 聊天、派单各一个短任务，结果回写同 Bot，重启保留且无重放 |
| 发布与独立安装 | 源码/ASAR、620 生产包及 66977 物理文件、严格签名、只读挂载 DMG 核验；安装终审 24/24 |
| Luna 视觉 | 源码 8 图、实际包 8 图、真实 CLI 3 图、默认资料及普通启动 3 图均 ACCEPT |

各组覆盖有交集，不累加为新的总测试数。受控测试仅使用自有回环响应（组织 6、DSH 5），无外部付费模型调用；真实 CLI 轮次实际提交 Kimi 两个最小任务。Codex 因真实额度耗尽没有推理成功记录，Kimi 模型/强度切换和额度仍未适配，其他智能体仅核安装检测。测试资料已清理，原始失败、日志与正常退出证据保留。

## 安装与原资料

先正常退出旧 0.10.3，再完整备份双 home 和旧 App ZIP。首次 preflight 在旧主进程尚未完全退出时严格拒绝，保留原失败日志；等待实际进程消失后才安装。退出延迟原因未证实，没有发送强杀信号。实际 staging 使用同盘 `cp -cRp`，复制后继续完整核验。完整私有备份为 `/Users/mac/Library/Application Support/OpenBot Backups/20261020042419-agent-workspace-integrated`，双 home 115/77 条目、76/53 文件均与原 manifest 一致。

默认资料保留原 5 Bot 的全部对象字段、8 消息、偏好和凭据字节，savedAt 安全且不倒退。三棵私有树逐字与备份核对：`dsh`、`org-workspaces` 原本不存在且仍不存在，`agent-workspace` 原 3 条目完整保留；没有虚称迁移真实 DSH 或组织会话。只读观察为 5 个已安装 CLI、0 个绑定 Bot，没有替用户一键接入、刷新额度、发模型/任务或初始化组织空间。

默认验证实例实际正常退出 `0/null` 后，核旧 ZIP 内原 ASAR，才移除本轮 rollback bundle；旧 ZIP 和资料备份保留。随后原生普通启动 AX 实见 v0.10.4 与 canonical URL，终审时 PID80849 / parent1 / exact 无参数无 debug。候选的本轮 LaunchServices 注册已注销，正式路径是唯一有效精确 ID 注册，历史禁用记录保持。

最终交付位于私有证据目录 `work/native-mainline-evidence/20261020-agent-workspace-integrated-release/final-artifacts/OpenBot-0.10.4-e8d7dfb-arm64.dmg`，为 ad-hoc 本地预览，尚未公证。本轮没有推送 GitHub、更新公开下载或部署生产 Node/Hub/微信/手机；用户截图、原始回执、资料与备份只保留在私有证据目录。

## 历史记录

[原 0.10.1 安装](agent-workspace-verification.json)、[早前优化验收](agent-workspace-optimization-verification.json)、[源码收尾](agent-workspace-closeout.md)、[源码真实闭环](agent-workspace-closed-loop.md)保留当时事实。其“尚未安装”仅对应各自阶段；本页及最终回执记录本次 0.10.4 实际交付。历史源码轮的两轮未通过验证记录（首轮未回 nonce；次轮模型已回复但 cwd 路径别名比较误报）及回归超时原件继续保留；本轮实际包 live 7 项无失败。[ORG-PROFILE 0.10.3](org-profile-closeout-verification.json)首轮 22/23、按原断言重审 23/23 的历史也继续保留。
