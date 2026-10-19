# Rakazo 手机源码参考

用户指定参考：[elie222/rakazo 的 mobile](https://github.com/elie222/rakazo/tree/main/apps/mobile)。2026-10-19 已浅克隆到同级研究目录 `work/research/rakazo`，固定提交 `535de9600bdd90530aa7cd954bf2d29b4a083aaf`，并取回相关 chat-ui、ui-tokens、contracts 包。参考工作树保持干净，未安装依赖、运行 Expo、下载 APK 或改其源码。

源码标注 [Apache-2.0](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/LICENSE)。本轮只研究机制，没有导入代码、品牌图片或图标；后续若采用代码，应保留适用的许可、归属和修改说明。

手机端是 Expo / React Native，并使用共享 workspace 包。OpenBot 当前已运行的 Android 外壳加载自己的 Hub 页面，本轮继续复用这一运行路径。借鉴排序如下：

| 顺序 | 可借鉴点 | 源码证据 | OpenBot 落点 |
| --- | --- | --- | --- |
| 现在 | 先验证实例，再保存连接 | [server.tsx:47](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/apps/mobile/app/server.tsx#L47)、[endpoint.ts:62](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/apps/mobile/lib/endpoint.ts#L62) | 连接指引工具实际探测Hub；页面重连先回读会话、身份和历史，成功后开放发送 |
| 现在 | 账号/实例变化使旧异步响应失效 | [api.ts:397](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/apps/mobile/lib/api.ts#L397)、[session.ts:120](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/apps/mobile/lib/session.ts#L120) | 复核撤权或主Bot变更后的迟到响应；WebView继续用HttpOnly会话，不另建原生Token存储 |
| 现在 | 简洁对话与真实活动反馈 | [message-presentation.ts:26](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/apps/mobile/lib/message-presentation.ts#L26)、[WorkingIndicator.tsx:53](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/apps/mobile/components/WorkingIndicator.tsx#L53) | 保留默认纯对话、轻量进度；工具与Bot交接详情按需展开，尊重减少动态效果 |
| 下一步 | 事件游标、连接超时与退避恢复 | [thread.tsx:1456](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/apps/mobile/app/thread.tsx#L1456)、[api.ts:1155](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/apps/mobile/lib/api.ts#L1155)、[thread-feedback.ts:55](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/apps/mobile/lib/thread-feedback.ts#L55) | 先完成有限超时、只读回读和前台恢复；将来有服务端事件流时再接游标，不新增一套任务账本 |
| 下一步 | 默认观看、显式接管的屏幕入口 | [computer.tsx:130](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/apps/mobile/app/computer.tsx#L130)、[computer.tsx:240](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/apps/mobile/app/computer.tsx#L240)、[computer.ts:74](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/apps/mobile/lib/computer.ts#L74) | 复用OpenBot既有Node控制租约与屏幕，Hub只做授权适配；手机看到屏幕后再显式接管 |
| 下一步 | 对话内的临时审批 | [AskActions.tsx:50](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/apps/mobile/components/AskActions.tsx#L50)、[McpApprovalCard.tsx:58](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/apps/mobile/components/McpApprovalCard.tsx#L58) | 需要时出现审批，提交时禁重复，终态收起按钮；沿用现有服务端审计与取消 |

## 必须保留的差异

- 它先选择实例，再登录该实例；手机源码没有证明“第三方登录后自动发现所有私人服务器”。OpenBot的实例发现与账号关联仍要明确设计。
- [index.tsx:807](https://github.com/elie222/rakazo/blob/535de9600bdd90530aa7cd954bf2d29b4a083aaf/apps/mobile/app/index.tsx#L807)按所选 `bot.id` 进入会话，不能用于推断OpenBot的显式 `primaryBotId`。
- Rakazo允许局域网HTTP；OpenBot当前LAN继续要求HTTPS。它的Computer WebView宽泛origin/mixed-content设置不迁入现有同源外壳。
- 它的持久发送恢复会重发相同nonce。OpenBot当前维持“结果不明时只读核对、不自动重发POST”；浏览器底层重试仍依赖服务端持久requestId去重。
- Team/Private是电脑模式，不等于同时多屏网格。只读手机代码不能证明服务端隔离、租约排他、取消或审批执行通过。

代码审查与实际运行证据分开：本次未运行Rakazo后端或做其真机验收。OpenBot本轮结果、截图和后续接手顺序在 WORKLOG.md（历史或内部材料，未随此公开快照分发）。
