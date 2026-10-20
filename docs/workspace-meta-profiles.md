# Workspace Meta Profile

每个工作空间现在有独立的 Profile。入口为「设置 → 数据与同步 → 打开工作空间 → 选择空间 → 空间 Profile」，也适用于主聊天列中的空间模式。

Bot 配置继续定义长期身份、人设、模型和执行环境。Workspace Profile 定义当前空间的目标、共同工作说明、角色、数据要求、计算需求和验收标准。已有全局 Meta Profile v1 继续用于 Bot 配置迁移；它不包含完整工作空间，已有空间时仍拒绝生成不完整的全局迁移文件。

## 使用

1. 新建空间，选择负责人和成员。
2. 打开「空间 Profile」，填写目标和工作说明；可以先加载「数据分析模板」。
3. 编辑角色并选择当前空间成员。同一个 Bot 可以在不同空间承担不同角色，也可以暂不分配角色。
4. 保存后，空间内每次群聊或私聊都会包含空间目标、共同约定及当前 Bot 被分配的角色。其他 Bot 的人设与角色说明不会作为该 Bot 的个人角色注入。
5. 「导出已保存」导出 JSON 配置定义；「导入 JSON」先预览为草稿，重新选择本空间成员并保存才生效。返回对话保留当前窗口的草稿，重启只保留已保存版本。

数据分析模板包含研究负责人、数据分析师、证据审查三个角色，适用于通用表格与业务数据库分析的工作约定。模板本身不连接数据库，也不执行 SQL 或 Python。

## 数据与版本

便携文件采用独立格式 `openbot.workspace-meta-profile/1`，字段为 `schema/name/goal/instructions/roles/dataRequirements/compute/budget/validation`。不接受全局 Meta Profile 或早期 `awesome.bot.workspace-meta-profile.draft/1` 设计草案作为本格式。

实际空间 ID、Profile ID、版本及角色到 Bot 的绑定仅存于 `userData/org-workspaces/workspace-profiles.json`，格式为 `openbot.workspace-profiles/1`。读取未配置的空间只返回默认值，不写文件；首次保存创建独立 ID 和 v1。后续保存使用版本检查，防止旧编辑器覆盖新版本。写入经过原子替换、目录 fsync 和回读确认；无法确认时停止执行，不自动恢复旧备份。

导出只含 Profile 定义，不读取模型连接密钥、Bot 绑定、聊天、记忆、文件或执行记录。自由文本按用户编辑内容导出，不能把连接密钥写入说明后期待自动识别删除。导入不会创建 Bot、改变成员、授权数据访问或自动启动运行。

Profile 在实际模型请求开始时被冻结。保存新版本会停止该空间的在途回复，完成前再次核对版本，旧版本的迟到回复不能写入。其他空间继续使用各自的 Profile；Bot 全局身份与原始配置保持独立。

## 当前执行范围

计算与预算是可移植的需求声明。当前空间会话仍为一轮一个 API Bot 的文字回复，继续禁用工具和自动派单，不因 Profile 选择 GPU、并行数或轮数而获得权限。完整 AutoResearch 的数据连接、SQL/Python 沙箱、实验调度、预算执行及 GPU runner 是后续单独的运行能力。

## 验证

`npm run test:workspace-profiles` 覆盖格式校验、私有存储、CAS、跨空间角色与模型上下文、重启保持及修改后旧回复拦截。已有 `npm run test:org-workspaces` 和 `npm run test:meta-profile` 保持原权限与全局迁移守卫。原生点击验收和构建记录见同目录 `workspace-meta-profiles-verification.json`。
