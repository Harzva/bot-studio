# Primary BOT 设置入口扩展

2026-10-22。状态：独立工作树中的首批源码实现，尚未合入正在验收的桌面主线、打包或安装。目标仍是让主 BOT 管理全部 APP 设置；本批不等于全量设置已完成。

续作：现已增加统一 `settings_manage` 入口及本机原生 MCP 接线，见[统一入口与最新验收](agent-settings-unified.md)。下述 29 个动作是首批增量，原始回执保留在对应首批提交中；最新源码摘要见 `agent-settings-unified-verification.json`。

## 已实现

默认称呼统一为 Primary BOT（主 BOT）；保留用户自定义标签。复用九个设置工具和现有主进程处理器，新增 29 个可发现动作。应用当前主 BOT 是全局设置的实际执行者，身份由宿主绑定；改名字或徽章不会改变权限。原有类、实例、工作空间 Profile、插件与显示偏好的设置接口继续保留。

| 范围 | 新增 actionId |
| --- | --- |
| 主题、语言 | `appearance.read`、`appearance.theme`、`appearance.language` |
| 执行器、模型 | `executors.list`、`executors.inspect`、`executors.configuration`、`executors.initialize`、`executors.switch` |
| 监督授权 | `supervision.read`、`supervision.update` |
| 飞书连接 | `feishu.status`、`feishu.save`、`feishu.probe`、`feishu.connect`、`feishu.disconnect`、`feishu.remove` |
| BOT API/MCP 服务 | `bot-service.status`、`bot-service.configure`、`bot-service.publish`、`bot-service.revoke`、`bot-service.remove`、`bot-service.start`、`bot-service.stop` |
| Magpie | `magpie.status`、`magpie.configure`、`magpie.enable`、`magpie.disable`、`magpie.sync`、`magpie.use-model` |

目录目前共 102 个能力声明，包含原有未接入项；这个数字不是设置覆盖率。是否能执行以当前宿主的发现结果为准。

用户可以说“把界面改成英文”“把这个 BOT 切换到 Pi”“关闭飞书连接”。工具使用示例：

```js
settings_describe({ query: "语言" })
settings_action({ actionId: "appearance.language", args: { language: "en" } })
```

查询支持设置名称关键词、字段名或 actionId，不做全文语义检索。主题和语言变更不额外弹权限确认；涉及权限、凭据或启动外部连接的操作沿用既有授权入口。支持中文名称不代表所有错误消息已中英本地化。

## 完成回执

新增写动作成功后调用同一宿主的读取入口，返回 `committed`、`readbackAction` 和 `readback`。工具应根据实际回读值判断结果。语言变更的 `requiresRestart=true` 表示保存成功、需要正常重启，不能回答已经切换显示语言；飞书 `connecting` 不能回答已经连接。

写入成功、回读失败时返回 `committed:true/readbackRequired:true`，要求读取核对，不能盲目重复写入。读取不是跨服务的原子快照；并发修改仍可能改变回读值。执行器切换保留既有版本检查、请求去重和忙碌保护；不能在主 BOT 正在执行本次操作时强行切换自身。

提交上下文传入外观实际落盘点，以及飞书、API/MCP、Magpie 的排队、提交和启动边界。等待期间权限撤销或操作取消后，不继续提交。已启动连接使用自身长期运行权限，设置对话结束不会把它关闭。返回模型的数据继续隐藏密钥。

## 尚未完成

- 本机普通聊天已补齐 Codex/Claude CLI 及支持 MCP 的 ACP 统一入口，含已绑定智能体工作空间。尚未适配 MCP 的执行器、远端 Node 与其他原生组织执行路径仍未补齐；实际供应商账号、打包后接线尚待验收。
- 原有 `cli.unbind`、`cloud.deploy`、`state.export`、`state.import`、`state.reset` 仍明确不可用；本批没有绕开其事务边界。
- API/MCP 新建调用凭据的安全交付、Magpie 安装入口、市场来源与模板管理、工作空间新建/成员管理、系统授权等尚需继续核对并补齐 Agent 入口。已有部分文件选择器依然需要用户选文件。本列表是已知缺口，不是全 APP 控件清点完成的声明。
- 正在运行的 Agent 会话可能不满足 Meta 导入等操作的空闲条件；后续需设计会话结束后的可靠执行与结果交付。
- 尚无本候选的全 APP 页面遍历、真实账号连接验证、安装包和正式安装验证。没有沿用旧包截图作为本次证据。

## 验证与接续

`npm run test:agent-settings` 包含本批回归：三套真实内置工具运行循环使用确定性模型响应，查找入口、调用宿主、保存临时配置并回读；检查主 BOT/普通 BOT、身份更换、取消、凭据隐藏、版本与回读失败。飞书、API/MCP 的既有服务集成测试新增设置会话结束后连接继续工作，以及取消启动不再创建连接。所有数据使用测试临时目录，不连接真实飞书租户。

仅修正共享标签模块的英文默认称呼；没有修改 renderer 布局、样式或基线文件，需保持 `npm run check:ui-baseline` 通过。按 `docs/ui-acceptance-checklist.md` 核对：本批没有新页面、控件或表单；实际 UI/最终包验收仍待主线集成后执行，不能从基线字节未变推导整体 UI 通过。

主要入口：`src/agent-settings-catalog.js`（固定目录/参数）、`src/agent-settings-owner-actions.js`（执行/回读）、`src/agent-settings-service.js`（发现/权限）、`main.js`（实际宿主注册与提交检查）。后续按文件合入，禁止整树覆盖 renderer，也不应把隔离工作树的 node_modules 链接作为交付内容。
