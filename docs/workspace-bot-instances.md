# 工作空间 Bot 实例

全局 Bot 是一个类定义。它加入一个工作空间后，宿主为 `(spaceId, botId)` 保存独立实例；同一个类加入两个空间，会有两个不同的 `instanceId`、配置版本及运行环境。类提供首次创建的默认值，已有实例不会继续继承类的修改。类还可以显式发布知识与技能版本，实例通过固定引用复用它们，完整约定见[Bot 类共享资料与实例私有资产](bot-shared-assets.md)。

## 三层 Profile

| 层级 | 保存的内容 | 变更影响 |
| --- | --- | --- |
| 全局公司设置与 Bot 类 | Bot 目录、主脑身份、全局连接与类配置 | 修改类只影响类本身及以后新建实例可快照字段的初值 |
| 工作空间 Profile | 目标、共同约定、角色、计算与预算声明、验证要求及本机角色绑定 | 当前空间的成员会话 |
| 工作空间 Bot 实例 | 名称、人设、形象、模型选择、职责、风格、显式技能、能力开关和执行来源 | 该 Bot 在该空间的后续轮次 |

工作空间 Profile 仍使用 `openbot.workspace-meta-profile/1`。其中 CPU/GPU、预算与数据需求是意图声明，不代表已经连接计算资源、数据库或 AutoResearch 调度器；详见[空间 Profile](workspace-meta-profiles.md)。

Meta Profile 是全局配置的便携迁移格式，不会在每次运行时把整份全局配置重新叠加到空间实例上。

类共享资料独立于这三层 Profile：只包含明确发布的知识和技能，不聚合全局或空间的私人记忆。工作空间约定、类共享资料和实例私人资产具有不同的归属，不能用“主脑可管理配置”推导读取成员私有文件或记忆的权利。

## 持久实例与创建规则

宿主在创建空间、加入成员，以及启动时核对已有组织成员时补齐缺少的实例。已有记录保持原样，不因重启、切换空间或改类而重建。记录保存在私有组织目录：

```text
<userData>/org-workspaces/
  workspace-bot-instances.json
  bot-class-assets.json
  workspace-profiles.json
  organization-memory.json
  conversations.json
  instance-files/<instanceId>/
    manifest.json
    files/
  executors/
    workspace-instances/<instanceId>/
    org-text-sessions/<conversation-scope-hash>/
```

实例 sidecar 使用 `openbot.workspace-bot-instances/1`，每条记录包含：

```text
instanceId  = 宿主生成的稳定 instance_<UUID>
spaceId     = 工作空间身份
botId       = 来源全局 Bot 类身份
revision    = 从1开始的整数配置版本
profile     = 严格的实例设置
execution   = api/native/node 来源及安全标识，不含登录和执行路径
sharedAssets = {version, disabledSkillIds}，固定的类共享版本引用
```

sidecar 共享组织宿主的单实例锁；目录和文件仅本人可访问。记录及文档都有版本，写入后核对持久结果；主文件损坏、缺失但残留备份、外部替换或提交未确认时停止访问，不自动回退旧配置。模型及网络对端不能直接获得该存储对象。

首次创建只快照允许的设置和执行来源，不复制普通聊天、摘要、学习记忆、文件、CLI 登录、实时工作空间绑定或运行历史。实例补充技能默认 `skills:[]`，不自动继承类的私人技能说明。类已有工具或容器开关可作为初值保留，但真正运行仍受宿主工具政策限制；加入空间不获得主脑或组长身份。

已有实例缺少共享引用时迁移为 `version:0`，不自动选用当前发布。新实例初始化可固定引用该类最高发布版本；若该最高版本已撤回，则初始化为0，不回退到旧版。引用只记录版本和停用技能 ID，不复制发布内容；发布下一版也不会更新旧实例。私人技能与共享技能同 ID 时，实例补充技能优先。

执行来源被冻结。类后来绑定 CLI 或改成 Node，不会把既有 API 实例悄悄转换；创建时来自 CLI/Node 的实例也不会因清空绑定而静默变成 API。当前空间运行只支持本机 API Bot，CLI/ACP 和 Node 来源明确显示不支持。

## 给实例配置能力

主脑可管理任意空间的成员实例；组长只能管理当前会话空间的成员；普通 Bot 只能管理自己的实例。成员关系和角色在每个异步边界及写入前重新读取，不能在参数中传入“我是组长”获得权限。

先通过 `settings_read` 读取实例版本，再提交 `settings_update`：

```js
settings_read({target: "instance", spaceId: "space_research", botId: "analyst"})
settings_update({
  target: "instance", spaceId: "space_research", botId: "analyst",
  expectedRevision: 1,
  patch: {
    name: "业务数据研究员",
    persona: "检查数据口径，再分析异常与驱动因素。",
    skills: [{id: "data-quality", name: "数据质量检查", desc: "检查缺失、重复、时间范围和连接粒度。"}]
  }
})
```

示例 ID 和版本需替换成真实读取结果。`skills` 是显式完整列表，使用 `{id,name,desc}`；不允许 path、shared、login 等字段，最多32项、总量64 KiB。实例可使用自己的技能说明，另一空间和类上的技能保持原样。它不安装可执行模块，也不授予数据源访问权。

空 `providerId` 跟随本机默认连接；非空值必须为已有命名连接。实例保存自己的连接 ID 与模型选择，不复制连接密钥；宿主在实际执行时绑定凭据。默认连接本身变化仍会使旧轮失效。`harness` 使用已支持的 `dsh/pi/legacy` 或空默认值。

## 共享版本与私人工作文件

在空间 Bot 私聊打开「资料与技能」可查看共享版本及实例文本文件。发布后只提示有更新，用户可以「查看变化」或「稍后」；确认「升级此实例」后才按实例 CAS 改引用。升级保留实例身份、私人设置、补充技能、记忆、文件及历史，不影响其他空间的实例。版本被撤回时保留绑定并停止使用，不自动回退；需明确选择可用版本或取消引用。

`settings_shared` 让 Agent 查询已发布知识与技能、发布/撤回类版本及修改实例引用。发布与撤回仅限主脑且需用户批准；组长只能改本空间成员的引用。任何 Agent 改用不同的非零版本都需用户批准，包括修改自己的实例；取消引用到0仍受授权及 CAS 检查。

实例文件由独立存储管理。界面支持 UTF-8 `.md/.csv/.json/.txt`，每文件最多256 KiB、每实例100个有效文件、8 MiB有效内容。文件修订与实例配置版本分开；创建使用0，修改/删除使用当前文件修订，删除后保留墓碑，同名重建沿用墓碑版本。Agent 的 `settings_files` 只允许在当前空间自己的私聊中调用，不接受其他 Bot、空间或路径参数；主脑与组长不能借管理权限读取成员文件。文件内容不自动进入模型或共享版本。格式、分页与故障回执见[共享资料文档](bot-shared-assets.md)。

## 插件与会话环境

类的 DSH Profile 位于 `<userData>/dsh`。实例的已审核装配定义位于固定的 `executors/workspace-instances/<instanceId>` 根目录，由宿主选择路径；模型只提交逻辑插件 ID 和配置，不提交目录。

执行前读取该实例的 canonical 插件声明，使用官方 `BotProfileStore` 在当前会话的 `org-text-sessions/<hash>` 中编译。hash 包含空间、会话、模式及 Bot 身份。只携带声明，不拷贝另一个 Bot 的 HOME、DSH_HOME、锁、历史或凭据。没有 canonical Profile 时不创建一个伪装“已安装”的 Profile。

插件共享经过审核的只读产物，但实例及会话的私人环境分开。成功装配会推进目标实例设置版本，停止该实例旧轮；不会停止另一空间里的同类 Bot。执行器在每次模型请求前后核对实例版本、连接状态与 canonical 插件修订；即使插件已提交但后续版本通知失败，旧会话也不能继续使用过时装配。

插件的准备、审核准入及启用步骤见[Agent 设置能力](agent-settings.md#dsh-插件发现准入启用)。插件选择使用 SHA256 Profile 版本，与实例设置整数版本独立；都要先读后写。

## 记忆与群聊

配置、聊天和记忆分别存储。实例私有记忆使用 `kind:"bot-space"`，同时绑定 `ownerBotId` 和 `orgSpaceId`。它不会从普通 Bot 私聊或另一空间自动迁入。

`settings_memory({action:"read",query:"预算",limit:10})` 只返回当前 Bot 在当前空间私聊可见、属于自己的 `bot-space` 记录。新建使用 `action:"write",text`；修改既有记录还需 `id` 和读到的 `expectedVersion`。宿主将其映射为受限的记忆新增或修订，不开放共享、改 ACL、换所有者或跨空间复制。

主脑和组长不能借配置管理权读取成员私有实例记忆；群聊也不能通过该工具读取。群聊上下文仍按当前完整受众过滤信息，加入新成员不会把旧私聊或先前受众的群消息自动公开。已有显式空间/共享记忆遵循原 ACL 与来源可见性，它们不会混入 `settings_memory` 的私有记录结果。

记忆提交完成后，宿主向当前实例轮次记录保存回执，结束仍使用旧上下文的模型轮次，新记忆从下一轮使用。调用失败后应核对回执：`committed:true/readbackRequired:true` 表示需要读取实际状态，不能直接重复新增。

## 变更与运行边界

实例设置、共享引用、类共享目录、空间 Profile 和插件装配修改均使用各自 CAS。版本不匹配返回 `STALE_REVISION`，需要刷新；记忆与文件也有独立修订。主脑变更、成员退出、领导变更、模型连接变化、取消或应用退出都会使旧授权失效。变更后的名称、人设、技能及角色在后续轮次进入模型上下文，旧模型结果不能回写成新配置下的回复。

桌面 API 的 DSH、Pi、legacy 已通过共同设置服务运行。外部 CLI/ACP 未获得这组设置工具；空间 CLI/Node 运行、完整 AutoResearch 搜索调度、GPU 连接、统一 Bot 市场安装以及跨机器私有实例迁移不在本轮能力内。本地拥有者服务也不等于已上线官方账号、付费账号后台或云端多端同步。Meta Profile v1 仍拒绝漏掉组织空间或自定义 DSH 的有损导出，完整迁移保留原空闲及身份限制，见[Meta Profile](meta-profile.md)。

实现入口为 `src/workspace-bot-instance.js`、`src/org-workspace-service.js`、`src/org-workspace-executor.js` 及 `src/agent-settings-host.js`。验证覆盖初值快照、重启保持、跨空间不串配置、显式技能、私有记忆、版本冲突、角色撤销、旧轮停止，以及真实三内核设置回环；VM main 测试只证明路由和生命周期，不代替实际内核权限链或原生点击验收。
