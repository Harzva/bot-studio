# 外部 AG-UI 文字执行器

AG-UI 统一的是应用与 Agent 之间的运行输入和事件流。LangGraph、Google ADK 等框架通过适配器把各自的状态、消息和执行过程转换成协议事件；应用因此能复用对话、进度与人工交互界面。它不会自动把任意框架变成可控制电脑的助手，也不自动提供认证、远端取消、工具授权或本地数据隔离。

OpenBot 保留现有 Bot 和 ExecutorService，在执行器目录中新增已保存的外部 AG-UI HTTP 服务。现有原生 CLI/ACP、API 执行器继续使用原来的实现。外部 Agent 的模型与工具由远端管理；本版只接收文字，不授权远端调用 OpenBot 本机工具。

## 使用

1. 在「设置 → 应用连接 → 外部 AG-UI 智能体」添加名称、完整 endpoint 和可选 Bearer 令牌。远端必须 HTTPS；本机 HTTP 使用 `127.0.0.1` 或 `[::1]`。地址不能带账号、密码、查询参数或 fragment。保存只验证配置，不发测试模型请求。
2. 新建 Bot 或从聊天顶部切换执行器，选择该连接。远端选择模型，本地不显示模型选择。切换复用原有绑定修订、排他执行和未知结果核查流程。
3. 发送文字。仅本轮文字与当前 Bot、连接版本、绑定代次下已确认完成的对话会发送；私人记忆、系统提示、附件、本机工具和旧执行器历史不参与投影。
4. 「停止等待」终止本地流。协议没有通用远端取消接口，远端可能继续运行；核查原服务与执行记录后再解除未知结果，不自动重发。

更改连接会递增版本，使旧绑定失效。重新选择连接后开始新会话。已保存令牌不回显；编辑时明确保留、重新设置或清除。更改 endpoint 且原来有令牌时，必须重新输入或清除，不能把旧令牌无声发送到新地址。停用立即阻止后续请求和迟到结果提交。

## 协议边界

- 依赖锁定 `@ag-ui/client@1.0.3`。使用官方 HttpAgent 的 HTTP/SSE、事件约束与校验，薄子类先检查未经过兼容转换的原始事件。
- 支持 `RUN_STARTED`、`TEXT_MESSAGE_START/CONTENT/END` 与匹配 thread/run 的 `RUN_FINISHED`。缺省 outcome 按规范为成功；明确 success 可成功；null、未知值、乱序、未闭合消息、空回复、截断均不算成功。
- producer cancelled 与本地停止分别诊断。interrupt/resume、tool calls、reasoning、step、subagent 和 text chunks 本版不支持。state/messages snapshots、custom/raw 事件丢弃，不写入宿主状态或展示。
- 不跟随 HTTP 重定向，不自动重试、不回放事件。默认及最大等待120秒；总流2MiB、单帧256KiB、输出512KiB、请求1MiB、事件20000条。宿主历史另有64条/128KiB上限，单次出站历史最多64KiB，超限明确要求重新绑定。
- 成功文本及其摘要回执与会话投影在同一 bots.json 提交中完成。UI partial 不作为历史。TaskBoard 每个任务独立 thread，只发任务指令，不混入普通聊天。
- 凭据复用宿主安全加密存储，不明文降级。对 renderer 只返回 hasCredential；Bot 绑定和任务公开记录不包含 endpoint/token。保存、流事件、结束提交都重验连接版本与权限。

## 验证与交付

执行目标包含协议、宿主、原生 UI、真实框架和独立包五项证据。真实 LangGraph 测试使用 StateGraph、MemorySaver 和官方 EventEncoder；回复是确定合成文本，证明框架互通，不代表真实模型能力或任意框架均已验证。

运行本地定向测试：

```sh
node --test test/agui-connections.test.js test/agui-conversation.test.js test/agui-executor.test.js test/agui-host.test.js
```

方案及真实 CXF/Kimi 回执位于父工作区 `research/external-agui-20261025/`；`decisions-v1.md` 记录评审取舍。LangGraph 复跑见其 `interop/README.md`，独立锁文件无需改变产品依赖。实际 UI、产物和未验证入口分别记录，不把 headless bridge 夹具算作 Electron 全链路或正式安装。正式 App、真实用户资料和生产服务不由这个独立候选替换。

协议依据：[运行生命周期](https://docs.ag-ui.com/spec/1.0/events/lifecycle)、[运行输入](https://docs.ag-ui.com/spec/1.0/basic/run-input)、[HTTP/SSE](https://docs.ag-ui.com/spec/1.0/basic/transports/http-sse)。
