# 团队空间 CLI：公司边界、本地 Bot 与模板市场

2026-10-23，源码增量交付目标。最新用户规则优先于旧设计与 CX F 建议；本任务不替换正式 App 或真实用户资料。

## 产品规则

- 真人账户可以加入多家公司。teamId 是公司边界，部门是内部空间。没有跨公司 Bot、模板、资料共享入口。
- 每位有效员工每团队有唯一数字分身类和一个逻辑大脑。房间上下文不是新的大脑。离队身份失效，重入的新成员不自动继承旧授权；旧资料保留但不激活。
- 员工可以建立多个垂直工作 Bot，全部为本地模式：配置、实例和执行在员工设备，不自动上传。
- 本地模式不等于管理员不可见。同团队管理员可读取员工本地 Bot；普通员工默认读自己的 Bot。管理员只读不等于可修改、运行或批准别人 Bot。
- 每公司独立模板市场。员工显式选择内容，把本地工作 Bot 发布为团队模板（类 Bot）。模板是有版本的副本，不包含聊天、记忆、文件、凭据、执行连接、本地源 Bot ID 或实际授权。
- 使用模板在本机创建新 Bot，固定版本、默认空授权。模板更新不自动升级旧实例。技能、所需权限、已批准权限和实际执行能力分别披露。

## 实现

1. 复用现有 human-team 登录验证、成员 ACL、设备执行协议。账户不再携带全局 Bot ID；旧账户级执行绑定保留为惰性历史，必须按团队重新选择模型连接。
2. 公司端 team-space-host 按 teamId 分目录，team-bot-market 的 team 模式仅保存模板，拒绝私人 Bot CRUD。沿用 /api/human-team/teamResources，不新建认证系统。
3. 员工本机 team-local-bots 按 teamId/memberId 分目录，复用既有单写锁、原子写入、CAS 和幂等模式。runBot 通过本团队显式绑定的模型连接执行纯文本任务，使用自己的 persona/skills/knowledge，不继承连接来源 Bot 的资料。
4. 模板快照仅含 name/persona/skills/knowledge/requiredPermissions。发布与创建实例各自原子提交；版本不可变，SHA 含 teamId。旧全局类资产不是后备源。早期把所有 Bot 放在团队 OrgWorkspaceService 的方案已由本地模式规则替代，不迁移现有个人/部门空间。
5. 管理员读取通过在线设备 relay；设备注册 30 秒，读取结果最多 60 秒，仅在内存转发。请求绑定团队、成员、设备和双方会话；ACL 变化清除待办与结果。离线明确不可达。服务器不持久化私人 Bot 配置。
6. 固定 TeamAI 0.22.0 复用 Git 分发。仅宿主配置受信任仓库和团队独立凭据，管理员可 init/preview/sync；网络调用不能设路径。普通 Markdown 限量、UTF-8、非符号/硬链接检查，按预览摘要显式导入本地 Bot，再选择发布。
7. 公司端 TeamAI 使用 macOS filesystem fence：写入仅待审目录，其他团队及用户数据不可读，公共运行时代码只读，保留 metadata 查询供加载器使用。不可用时失败。网络/IPC 未完全约束，不能称完整敌意代码 OS 沙箱。

## 权限

封闭词表：workspace.read、workspace.write、network.fetch、shell.execute、browser.control、credentials.use。

requiredPermissions 是所需能力；grantedPermissions 是本人明确批准的子集；runtimeCapabilities 是实际可执行工具。本增量为 []，纯文本模型通道不执行文件、浏览器、Shell、凭据工具。模板声明和批准记录不能绕过实际执行器授权。脚本及复杂 Skill 包不冒称已安装。

## 验证与交付界限

覆盖同人两公司、唯一分身与多个本地工作 Bot、显式模板发布、固定版本、空授权、本地运行上下文、管理员只读、普通成员/跨公司拒绝、离线/多设备/超限/撤权、摘要变化、并发/取消/CAS/幂等与旧资料保留。

真实 npm TeamAI + 本地 bare Git；GitHub 身份/传输替身不算真实托管租户。真实 Better Auth/HTTP 使用测试邮箱投递，不等于真实企业登录或两台物理设备验收。

源码在 work/native-team-space-cli，供 FULL-INTEGRATION 按文件吸收。继承 cf24ec9 的 openbot-local-discovery.js UI 基线不匹配单列，不刷新基线掩盖。本次 renderer 只接 teamId 与切换缓存，没有视觉设计修改。正式市场界面、真实双设备及正式 App 安装属于后续整合验收，不声称本轮完成。

## CX F

既有 /Users/mac/.local/bin/codexs 实际完成三轮纯文本讨论：cxf-plan、cxf-team-boundary、cxf-local-market。配置 deepseek-flash / deepseek_probe / low；均 exit 0，无工具操作。配置路由不等于底层权重鉴定。

采纳公司目录、既有认证、显式快照、固定版本、权限与执行分开。第一轮跨空间共享假设已废止；第三轮“管理员不能读源 Bot”被用户后续指示覆盖，已改在线只读。稳定账号重入复用身份建议未采用：旧成员归档，新有效成员唯一且不自动继承授权。完整 OS 沙箱和签名分发未冒称实现。

证据：/Volumes/酷狼/Benchmark/OpenBot/runs/20261023-team-space-cli/。用法见 team-space-cli.md，验收结果以本轮回执为准。
