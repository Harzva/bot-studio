# 组织空间与分域记忆核心

组织空间与四域记忆核心从0.10.2起已在本机安装，接通独立空间文字会话和显式记忆管理，见[桌面使用与边界](org-workspaces-desktop.md)及[实际安装回执](org-workspaces-verification.json)。核心最初从原生 `d841f06` 继续，现已合入 agent-workspace、默认 DSH `72d2125`、Meta Profile 迁移守卫与系统 Memory 契约；M0冻结产品为 `1261224`，后继补丁与当前安装来源见[主线](mainline.md)。节点、模型 CLI 空间执行、Computer Use、自动派单/学习及完整组织迁移仍未接通，本轮没有推送 GitHub、公开发布0.10.2或更新生产服务。

## 已实现的边界

- 组织实体允许同一Bot加入多个空间，每空间一名成员负责人和唯一群聊标识。负责人可否向成员派单由空间级判断函数确定，不自动获得全局管理员权限；本模块不实际派发任务。
- 可信宿主发行不可伪造的会话句柄，查询/写入时重新核验成员关系。空间群聊的受众为当时全部成员，私有会话不能使用群聊标识；外部数据对象不能冒充句柄。
- 记忆支持Bot私有、Bot×空间私有、空间共享和指定Bot共享。群聊注入要求全部受众都有读取权；新增成员不自动获得已有条目。检索先判断权限与来源依赖，再做最小关键词匹配。
- 共享读写分开，变更使用记录版本；删除保留墓碑并清空正文，来源删除或修订会使旧派生记忆不可检索。数据库无静默备份回退，避免复活旧授权。
- 使用现有Node单实例锁、安全有界JSON读取和原子写入，补目录fsync与写后确认；写入未确认后当前实例封闭访问，须关闭后核查真实文件，不盲目重试。

稳定身份、人设、原CLI登录与订阅不复制。`orgSpaceId`只表示组织场景，与agent-workspace的`workspaceBinding`不同。当前私有会话默认不公开Bot私有记忆；群聊只使用获准公开给整群的记录。

初版有界：最多500个身份、100个空间、1000条记忆记录（含删除墓碑），单条正文8000字符、最多8条来源引用；超限拒绝，不截断或自动清除撤权记录。这些是核心数据上限，不代表可同时运行相同数量的Bot或屏幕。

## 本地管理CLI

使用Node 22或更新版本；这些命令只管理组织与记忆资料，不调用 Codex、Claude Code 等模型 CLI，也不表示桌面空间已支持 CLI Bot 执行。它们是本机资料拥有者的显式操作，不是服务器账号登录或网络鉴权。必须明确指定新的绝对路径`--home`，不默认使用OpenBot资料目录；最终home必须为当前用户拥有、无最终符号链接的私有目录。已有目录权限不合格时拒绝，不自动修改其他目录权限。数据和备份必须为当前用户的0600普通单链接文件。

先准备`organization.json`：

```json
{
  "primaryBotId": "brain",
  "botIds": ["brain", "worker", "reviewer"],
  "spaces": [
    {"id":"engineering","name":"工程","leaderBotId":"worker","memberBotIds":["worker","reviewer"],"groupConversationId":"engineering-chat"},
    {"id":"dining","name":"餐厅","leaderBotId":"worker","memberBotIds":["worker"],"groupConversationId":"dining-chat"}
  ]
}
```

准备`scope.json`，描述worker在工程空间的私有会话：

```json
{"botId":"worker","orgSpaceId":"engineering","conversationId":"worker-engineering-private","mode":"private"}
```

准备`remember.json`：

```json
{"type":"remember","record":{"id":"code-style","kind":"bot-space","ownerBotId":"worker","orgSpaceId":"engineering","text":"本工程提交前运行约定的测试。"}}
```

在项目根运行，将下例绝对目录替换为本机新建的专用位置：

```sh
node scripts/org-memory.js init --home /absolute/private-org-memory --organization organization.json
node scripts/org-memory.js write --home /absolute/private-org-memory --scope scope.json --input remember.json
node scripts/org-memory.js query --home /absolute/private-org-memory --scope scope.json --query 测试
```

改为dining空间及其独立私聊标识后，查不到这条工程私有记忆。指定共享条目使用`kind: "shared"`、明确`readerBotIds/writerBotIds`和`allowedOrgSpaceIds`；后者为`null`才表示显式允许跨空间场景。`set-access/revise/remove`均需`expectedVersion`，不能重用已删除ID。

群聊scope使用`mode: "group"`和该空间准确的`groupConversationId`；不会通过传入一个受众子集把全群伪装成私聊。修改组织使用`organization --input organization.json --expected-revision N`，scope必须属于全局主Bot。此版本只允许增补身份/空间及更新成员/负责人；删除身份/空间和更换全局主Bot留给完整生命周期事务处理。

所有命令结束后释放锁并退出；锁释放失败返回失败，CLI不输出成功或一直挂住。持久文件在`home/organization-memory.json`，与App现有`bots.json`分开，CLI不运行模型、浏览器、容器或真实任务。

## 宿主接入

`openOrgMemoryStore({home, organization?})`返回`issueScope/query/apply/replaceOrganization/snapshot/close`。`issueScope`和完整`snapshot`仅供可信宿主使用，不能直接暴露成接受模型任意BotID的工具。未来服务器从已验证的账号、渠道和群聊绑定派生scope；本地CLI允许操作者选择Bot上下文，不证明任何网络调用者身份。

运行时保留句柄到异步任务，回写时重新校验。禁止用前端“当前空间”或上次选择重建任务来源。任何组织变更后，持久store废止全部旧句柄，宿主须按当前已验证会话重新绑定；新群聊受众重新筛选旧条目。store还持久保存退群记录，首版拒绝直接重新加入原空间（`MEMBERSHIP_REJOIN_REQUIRED`），防止同一BotID重新激活旧授权。日常切换空间不等于退群，不受此限制。重新加入的显式历史授权、真实消息/摘要/CLI会话重建和在途任务取消需上层接入。

纯组织/记忆函数用于校验与计算，本身没有持久成员代次；不能绕过store只替换成员数组来提供生产授权。接入宿主必须使用持久store，或提供等效的成员代次/历史授权机制。

`snapshot`是拥有者/宿主的完整本地文档，不是模型检索接口。不要把其返回值放入群聊提示词。现有profile/journal、摘要与自动任务学习尚未改走本核心；0.10.2桌面空间通过新入口与新会话隔离，不把这些旧资料带入，见[桌面边界](org-workspaces-desktop.md)。普通单Bot对话仍按原流程，不能将其冒称空间会话。

`.bak`仅为核查证据，启动时不自动使用。主文件损坏、缺失但备份存在、写入未确认或锁释放失败时明确报错；不要删除锁或直接用旧备份恢复来消除错误。需结合原进程、实际主文件和删除/授权版本人工核查。逻辑删除不等于磁盘安全擦除，旧备份可能保留原正文。

## 验证与后续

```sh
npm run test:org-memory
```

专项覆盖纯范围/权限及真实临时私有目录、多个CLI进程重启读写、共享撤销、退群、来源变更、持久失败前后、锁争用与释放异常、损坏主文件和符号链接。所有夹具为合成资料，不读取用户记忆或调用模型。专项也已加入`npm test`。

独立原生入口与本机 API 文字会话已完成源码、实际包和安装验收；下一步沿[组织空间](organization-workspaces.md)、[分域记忆](scoped-memory.md)和[系统 Memory 契约](system-memory.md)继续处理旧资料、摘要、CLI、任务和节点路径。完整系统服务与 Hy-Memory provider 尚未实现。后续推广须以届时最新已安装组合为基线，不能整树覆盖正在升级的App或其他工作树。
