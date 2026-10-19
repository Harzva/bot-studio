# DSH BOT 底座的 OpenBot 接入

这份后端适配基于公开 OpenBot `e1690852703762ae68927c66466b64c5b05bdce7`，保持原生 renderer、主进程入口和默认 Pi 执行器。独立私人底座仓库是 [Harzva/openbot-dsh](https://github.com/Harzva/openbot-dsh)，固定 DSH `0.2.1-rc.2`。当前为源码集成，不表示已安装 App 或生产 Node 已切换。

## 显式启用

开发者安装独立底座后，指定模块与独立资料目录，再显式选择 `dsh`：

```js
const { runAgentTools } = require('./src/agent-driver');
const result = await runAgentTools({
  botId: 'my_bot',
  dshRuntimeRoot: '/absolute/private/development-data/bot-runtime',
  dshRuntimeModule: '/absolute/openbot-dsh/src/index.js',
  messages: [{ role: 'user', content: '完成这份任务' }],
  allowedTools: [],
  callModel: existingOpenBotModelGateway,
}, 'dsh');
```

也可分别设置 `OPENBOT_DSH_RUNTIME_HOME` 和 `OPENBOT_DSH_RUNTIME_MODULE`。底座作为已安装包时默认加载 `@openbot/bot-agent-runtime`。适配不会把开发机器的私人目录写入 OpenBot package 依赖；模块缺失、接口不匹配、未知内核或未配置独立 root 均明确失败，不回退 Pi 或重放任务。

Bot 身份来自 `botId`、`context.botId` 或 `bot.id`，同时出现时必须一致，不从提示词推断。浏览器及外部执行上下文已有该字段；文字派单在 `runApiDispatch` 处补齐。尚无 Bot 身份的旧健康检测入口不能直接作为 DSH 的健康证明。

## 调度与授权

DSH 子进程负责模型与工具轮次，OpenBot 的 `createToolPolicy` 保留实际模型网关、提供方临时历史、工具参数校验、预算、审批、拒绝去重、屏幕观察和脱敏记录。

模型仍收到 OpenBot 原来的工具 schema。DSH 的调度会话只看到一个不带原始参数的内部代理工具，适配器以唯一内部调用 ID 映射回原始工具请求。因此供应商重复 ID、未知工具及非法 JSON 仍交由现有策略核查，不由 SDK 的参数强制转换代替。工具审批与执行串行进行。

每 Bot 使用独立的持久 profile、HOME、DSH_HOME 和工作目录。首次缺少 profile 时创建空插件 profile；损坏、篡改或已有额外插件的 profile 明确拒绝，不静默覆盖。当前 OpenBot 接入口仅启用宿主工具桥；独立底座已提供的额外目录插件及能力过滤，不会因此自动获得 OpenBot 工具权限。市场插件接入现有 App 仍需后续授权契约与工作台接线。

DSH 调度会话不接收网关密钥或临时 `reasoning_content`，原提供方协议历史只保留在 OpenBot 当前轮内。公开事件仍由现有工具策略发出，不转发原始 DSH session 事件。DSH 持久会话本身按私人资料管理。

## 验证

安装独立底座依赖后运行：

```sh
OPENBOT_DSH_TEST_RUNTIME_MODULE=/absolute/openbot-dsh/src/index.js \
  node --test test/dsh-runtime-integration.test.js
```

测试只使用本地模型夹具与临时目录，实际启动官方 DSH 子进程，覆盖批准和拒绝的文件工具、重复提供方调用 ID、未知工具与非法参数、步骤预算、双 Bot 隔离、模型等待取消、运行时超时后的晚审批拒绝及已有描述损坏不覆盖。每个宿主回调期间都会把 DSH 请求的取消信号转发至 OpenBot 策略，回调结束即移除监听；运行时自己的超时或断线也会中止正在等待的审批。进行中的取消通过停止底座子进程与中止宿主回调完成；这不等于已经适配 ACP 的会话恢复、关闭或跨设备控制协议。

本轮 9 项集成测试通过。复核曾发现运行时自己的超时未取消宿主审批等待，修复为逐请求转发取消信号后，新增“超时结束后再批准，写入仍为零”的真实回归通过。描述损坏、工作目录缺失和已有环境缺少描述均不会被自动空配置覆盖。

本轮没有修改原生界面，也未更换当前 App；桌面设置中的 DSH 选项、真实模型、最终打包和已安装 App 验收另行完成。
