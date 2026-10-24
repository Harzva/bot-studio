# 公司空间 CLI 用法

现有 `team init/status/preview/sync --workspace …` 保持本地拥有者用途。公司成员使用 `team space`，不从工作目录推断公司。

## 会话与本地目录

沿用现有身份服务签发的已验证会话，在本机环境变量 `OPENBOT_TEAM_SESSION_TOKEN` 传入，不放在命令参数。`--url` 为团队服务 HTTPS origin；测试允许明确的 127.0.0.1 / [::1] HTTP。`--team-id` 必填。本地操作还需要绝对 `--local-dir`，不要指向正在运行的桌面宿主锁定目录。

```sh
node node/index.js team space createBot --url https://team.example \
  --team-id team_EXAMPLE --local-dir /private/employee-bots \
  --input-file /private/create-bot.json
```

```json
{"name":"文案助手","persona":"根据提供的素材写文案","skills":[],"knowledge":[],"requiredPermissions":[],"operationId":"create-copywriter-1"}
```

返回 JSON。写操作需要稳定 operationId，不可用于另一份内容；修改需要 expectedRevision，续发模板版本需要 expectedTemplateVersion。超时后用原 ID 核对，不换 ID 直接重放；COMMIT_UNCERTAIN 应重开并读回。

## Bot 与模板

本地操作：catalog、listBots、getBot、createBot、updateBot、grantPermissions、publishTemplate、instantiateTemplate、applyResource。团队读取：listTemplates、getTemplate、previewResources。公司端直接请求私人 Bot CRUD 返回 HT_LOCAL_ONLY。

发布输入包含 botId、expectedRevision、operationId，以及完整的 `fields`：name、persona、skills、knowledge、requiredPermissions。先检查发布文件，只放要分享的内容；白名单不会自动识别正文中手写的敏感信息。宿主剥离本地源 Bot ID，不自动导出聊天、记忆、文件、凭据或执行绑定。

技能格式 `{id,name,description}`；知识格式 `{id,title,content}`。getTemplate 返回完整内容、固定 version、SHA 和权限。实例化输入 `{templateId,version,operationId,name?}`，新 Bot 的 origin 固定版本和 SHA，grantedPermissions 默认为空。更新模板不会自动升级实例。

桌面入口 `humanTeam('teamLocalBot',{teamId,action:'runBot',input:{botId,text}})` 通过本团队显式选择的本机模型连接执行纯文本任务。CLI 不私自复用应用模型凭据。runtimeCapabilities 为 `[]`；声明并批准 shell.execute 也不会让该通道执行 Shell。

## 管理员只读

桌面登录后为有效团队提供在线读取服务。独立 CLI 保持在线：

```sh
node node/index.js team space serve --url https://team.example \
  --team-id team_EXAMPLE --local-dir /private/employee-bots
```

管理员 `listBotDevices` 选择员工设备；`requestBotRead` 输入 `{targetMemberId,deviceId?,botId?}` 获得 readId；`getBotRead` 输入 `{readId}` 返回 queued/claimed/done/failed。多设备必须指定设备。离线不读取云端副本。结果只在服务器内存短暂保留，最多 60 秒；成员/角色变化撤销旧请求。

读取仅涵盖 Bot 配置、技能、知识、权限，不开放任意文件或凭据。单次本机回传上限 60 KiB，过大返回 HT_PROFILE_TOO_LARGE，可指定单个 botId。读取权限不允许修改、运行或批准别人 Bot。

## TeamAI 仓库

独立团队服务 `node node/human-team.js --identity-url … --data /private/team-server --repositories /private/repositories.json`。配置须为当前用户所有的普通 0600 文件：

```json
{"team_EXAMPLE":{"repo":"https://github.com/company/resources.git","tokenEnv":"COMPANY_A_GITHUB_TOKEN"}}
```

由宿主负责人配置受信任仓库和每团队凭据。HTTP 不能提交 repo/path/env。公司端文件边界依赖 macOS；其他平台拒绝仓库同步，模板和本地 Bot 功能仍可使用。

管理员调用 initRepository、repositoryStatus、previewRepository、syncRepository。preview 是 TeamAI pull dry-run，不等于远程 diff。同步仅更新公司待审资源。previewResources 返回 ID、正文、sha256 和总 digest；applyResource 需 botId、expectedRevision、resourceId、sha256、digest、operationId，显式导入本地 Bot。Markdown 技能限 2000 字符、知识单条 16000 字符；脚本/复杂包不称已安装插件。

本轮是源码/API/CLI 增量，不能替代正式市场 UI、真实租户、跨物理设备或正式 App 安装验收。详见 team-space-plan.md 和验证回执。
