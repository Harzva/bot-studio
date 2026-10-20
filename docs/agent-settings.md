# Agent 设置能力

桌面 API Bot 可以通过七个固定工具读取和修改配置。DSH、Pi、legacy 三种内核共用同一宿主设置服务；身份来自实际运行的 Bot 和会话，不能通过提示词、`role`、目录或工具参数冒充主脑。设置提交复用现有存储、用户批准、取消、运行锁和提交前检查。

OpenBot 0.10.10 已接通这些能力。可以直接告诉主脑：“把这份 Bot 配置应用到 A 研究空间的数据分析师”，或把严格 JSON / 支持的 GitHub 配置地址交给它。主脑先发现目标、读取版本再提交；空间组长只能修改当前空间。无需另建固定工作流。Bot 类提供初值，各空间实例分别保存后续设置、技能、插件配置和记忆；已有实例不会随类修改自动改变。交付与实际点击范围见[验收回执](agent-settings-verification.json)。

## 从发现开始

先调用 `settings_describe({"limit":20})`，按 `nextOffset` 翻页。结果区分 `allowed`、`requires-user`、`denied` 和 `unsupported`，能力出现在目录中不等于当前身份或宿主能执行它。

| 工具 | 用途 |
| --- | --- |
| `settings_describe` | 分页发现能力、配置字段、权限字段；按 `actionId` 查询其他设置的参数结构 |
| `settings_read` | 读取 `class`、`instance`、`workspace` 或 `preferences` 的配置投影与整数版本 |
| `settings_update` | 携带 `expectedRevision` 写入允许的配置字段 |
| `settings_import` | 从严格 JSON 或公开 GitHub JSON 向一个已有类或实例应用配置 |
| `settings_plugins` | 插件目录、索引发现、装配检查、准备准入及逐 Bot 配置 |
| `settings_memory` | 当前 Bot 在当前空间私聊中的私有实例记忆 |
| `settings_action` | 调用已接入的有限 `actionId`；不能调用任意 IPC |

例如，先用 `settings_describe({"actionId":"connections.upsert"})` 读取该项的 `argsSchema`，再按结构调用：

```json
{
  "actionId": "connections.upsert",
  "args": {
    "id": "research-api",
    "name": "Research API",
    "baseUrl": "https://api.example.com/v1",
    "model": "your-model-id"
  }
}
```

这是 `settings_action` 的参数示例，实际地址和模型由用户的服务决定。密钥仅在用户明确提供并批准时写入，设置读取、模型结果和审计不回显密钥。`actionId` 参数结构只对已有 owner action 提供；七个工具本身的参数由各自工具 schema 定义。

## 谁可以改什么

| 实际调用者 | 全局 Bot 类 | 工作空间中的实例 | 空间 Profile | 全局其他设置 | 私有实例记忆 |
| --- | --- | --- | --- | --- | --- |
| 当前主脑 | 所有类 | 所有空间的成员实例 | 所有空间 | 按发现结果及用户批准 | 仅自己绑定空间中的私聊 |
| 当前空间组长 | 不可从空间会话修改类 | 仅当前空间成员 | 当前空间 | 不可 | 仅自己在本空间的私聊 |
| 普通 Bot | 全局私聊中仅自己的类 | 空间会话中仅自己的实例 | 可读本空间，不能改 | 不可 | 仅自己在本空间的私聊 |

组长修改某 Bot 的实例，只影响该空间。主脑或组长的配置管理权不会授予读取其他成员私有实例记忆的权利。群聊不开放 `settings_memory`，即使调用者是主脑。全局文件、技能及资料管理是独立 owner action，仍受其用户批准与既有边界约束。

普通字段如名称、人设、头像标识、颜色、模型、职责、风格和显式技能可以修改。`providerId` 非空时必须引用本机已有模型连接；`harness` 仅接受空值、`dsh`、`pi`、`legacy`。头像使用内置形象的安全标识，不能通过设置导入网络图片地址或文件路径。

`toolsEnabled`、`containerEnabled` 的提升要求实际管理角色及标准用户批准；普通 Bot 不能自行提权。批准返回、异步读取和实际提交前都会再次核验当前角色、成员关系、取消信号和目标版本。

## 读取版本，再修改

以下标识仅作示例，须使用目录中的真实 Bot、空间和读取到的版本：

```js
settings_read({target: "instance", spaceId: "space_research", botId: "analyst"})
// 假设返回 revision: 3
settings_update({
  target: "instance", spaceId: "space_research", botId: "analyst",
  expectedRevision: 3,
  patch: {name: "Research Analyst", persona: "比较证据，明确假设与不确定性。"}
})
```

类、实例、空间 Profile、显示偏好各自维护版本。`STALE_REVISION` 要求重新读取，不能盲目重试。显示偏好版本保存在 `settingsPreferencesRevision`；类/偏好字段的版本合并保护已确认的 Agent 设置，同时可保存新聊天和草稿。owner 整体状态的版本冲突会刷新状态并要求重新编辑，不能假定所有旧快照都可合并。

`workspace` 的 `patch` 是完整 `openbot.workspace-meta-profile/1` 对象，字段见[空间 Profile](workspace-meta-profiles.md)，不是任意局部对象。省略 `bindings` 会保留当前绑定；移除角色时应同时提交合法的新绑定。

配置修改影响后续轮次。改动自己的在途配置后，宿主可以用已保存回执结束旧轮。插件已经提交、但后续角色变化、版本通知或审计失败时，结果会保留 `committed:true` 并要求 `readbackRequired`；不要把它当成未写入后自动重放。

设置工具沿用当前会话的执行时限。批准期间若工具轮次已超时，迟到批准不能继续执行；应读取实际状态后重新发起。最终包的原生验收保留了一次超过60秒的批准等待和随后及时拒绝、正常完成的重试，权限始终关闭。

## 配置 JSON 与 GitHub

便携 Bot 设置使用下面的严格格式，只允许 `schema`、`profile` 两个顶层字段。`profile` 为非空局部配置：

```json
{
  "schema": "openbot.bot-settings/1",
  "profile": {
    "name": "Data Researcher",
    "persona": "分析表格与业务数据库，验证结论后给出建议。",
    "avatar": "pal-peek",
    "color": "#075BFF",
    "harness": "dsh",
    "skills": [
      {"id": "evidence-review", "name": "Evidence review", "desc": "核查数据来源、口径与相反证据。"}
    ]
  }
}
```

允许字段为 `name/persona/avatar/color/role/style/title/section/tags/skills/model/providerId/temperature/harness/toolsEnabled/containerEnabled`。未知字段整体拒绝；不能导入路径、模块、登录、密钥、会话、文件、记忆或主脑身份。技能只接受 `{id,name,desc}`，最多32项，总量64 KiB；单项名称最长120、说明最长8000字符。它是任务说明，不是可执行插件。

导入不能改变实际权限，来源也不能自动开启工具或容器。需要变更权限时，单独使用 `settings_update`，走角色检查和用户批准。

`settings_import` 的 `json` 工具参数是上面文件正文的 JSON 字符串；也可提供 `url`，二者只能选一个：

```js
settings_import({
  target: "instance", spaceId: "space_research", botId: "analyst",
  expectedRevision: 3,
  url: "https://github.com/your-org/bots/blob/main/openbot.bot-settings.json"
})
```

支持 `github.com` blob、`raw.githubusercontent.com` JSON、明确的 GitHub contents JSON API，以及仓库根目录的已知 manifest 发现。仅允许无凭据、查询参数、片段及重定向的 GitHub HTTPS 地址；一次读取最多512 KiB、10秒。根目录多个候选文件会要求选择明确文件，读取记录 SHA256；根目录发现还核对 Git blob 指纹。不克隆或执行仓库。

也可从严格 Meta Profile v1 选择一个 Bot；多个 Bot 必须给出 `sourceBotId`。这里只投影安全配置，返回 `ignoredFields`，不会新增全部 Bot、选择来源主脑、导入 API 连接或全局偏好。它与完整 `meta.import` 不同。

## DSH 插件：发现、准入、启用

DSH format-1 索引通过 `settings_import` 识别后返回 `applied:false/requiresSelection:true`，再调用 `settings_plugins`。没有把插件索引当作 Bot 设置应用。

1. `action:"catalog"` 查看宿主已审核目录；`action:"list"` 配合明确 `indexUrl` 查看官方解析器返回的精确 npm 包及版本。
2. `action:"inspect"` 读取目标 Bot 插件 Profile 的 SHA256 `revision`；仅不存在的 Profile 使用 `expectedRevision:null`。
3. `action:"install"` 明确指定 `indexUrl/packageName/version/id/capabilities`。宿主审核实际索引指纹、精确包版本、能力及工具声明，标准用户批准后才准备产物。
4. 准入成功返回 `admitted:true,enabled:false`。重新检查目标 Profile，再用 `action:"configure"` 传入 `plugins:[{id:"reviewed-id"}]` 及准确的 `expectedRevision`，才给该目标启用。

`configure` 替换所选插件清单；可通过 `capabilityIds` 选择其中的能力，`workbench/specialization` 仍按官方 runtime 严格校验。插件版本是 SHA256 字符串，与 Bot 设置的整数版本不同。

实现固定使用 `@openbot/bot-agent-runtime` 0.6.0 的 `DshMarketplace.list → prepare → verifyReceipt → admit` 和 `BotProfileStore`。只接纳兼容的精确 npmjs 包；忽略生命周期脚本。准备过程必须找到可信的独立 Node/npm 配对安装，不借用没有 npm 的 Electron 或兼容运行 Node；缺失时返回 `PLUGIN_NPM_UNAVAILABLE`。任意 Git 源码构建、远程 JS 导入和模型指定可执行路径不受支持。

私有 `agent-plugins/catalog.json` 保存收据与审核目录，启动及使用时核验产物指纹。损坏、外部替换或提交未确认时停止访问，不静默恢复旧准入。安装、准入、逐实例装配、实际授权与运行验证是不同状态；插件是受信任代码，目录隔离不等于操作系统沙箱。

空间内插件实际调用也经过桌面宿主的标准批准。批准前后重新核验调用者、空间与配置；等待期间撤销角色、改装配、改记忆或取消轮次时，插件不会派发。设置工具本身的有限授权与插件工具的实际执行批准分别处理。

## 实际入口与尚未开放的能力

桌面普通 API 聊天已经进入最多8步的设置工具回环，通过 `chatOnce` 返回结果；工具开关关闭也能使用受限设置工具，不因此获得浏览器或容器权限。直接浏览器聊天保留原工具并加入设置能力；委派的 `selfOnly` 浏览器执行仍只有原浏览器能力，不接入设置适配器。空间 API 会话也接入同一设置服务与三种内核。

外部 CLI/ACP 自己的聊天进程没有自动获得这七个工具。主脑可以使用已支持的 `cli.list/configure/bind` 管理本机执行器；空间 CLI/ACP 与 Node Bot 运行仍明确拒绝，不能静默回退本机 API。

以下五项会在发现时标记 `unsupported`，不能把注册表条目视为已实现：

| actionId | 当前边界 |
| --- | --- |
| `cli.unbind` | 尚无安全的工作空间解绑事务 |
| `cloud.deploy` | Agent 路线尚无完整 SSH 取消及提交前核验边界，继续使用现有用户界面 |
| `state.export` | 完整资料含私有会话和文件，Agent 配置导出使用 `meta.export` |
| `state.import` | 尚无 Agent 完整资料迁移事务 |
| `state.reset` | 尚无 Agent 可逆重置事务 |

其他 owner action 也以实际宿主注册和 `settings_describe` 的状态为准。`cloud.prepare` 需要用户界面已有的检查结果、明确复制模型及选定 Bot；没有自动部署。`meta.import/export` 保留现有停止任务、对话、检测、身份兼容及事务要求，在正在运行的 Agent 会话中可能因未空闲而拒绝。Meta v1 不能完整迁移组织空间或自定义 DSH 装配，详见[Meta Profile](meta-profile.md)。本轮没有新增完整市场 UI、任意仓库兼容或跨机器环境迁移。

实现入口：`src/agent-settings-tools.js`、`src/agent-settings-service.js`、`src/agent-settings-host.js`、`src/agent-settings-owner-actions.js`。实例模型和记忆边界见[工作空间 Bot 实例](workspace-bot-instances.md)。

可先调用 `settings_describe({"domain":"targets"})` 分页发现当前实际可管理的 Bot 类、空间和实例标识，再读取目标配置与版本。每页最多五个目标，不包含私有记忆。
