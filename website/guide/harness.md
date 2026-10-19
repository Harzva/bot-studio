# 执行内核与健康检测

Harness 决定一项 API 工具任务如何进行模型与工具循环。OpenBot 通过 `src/agent-driver.js` 接入驱动，自己继续持有 Bot 身份、权限、屏幕、长期记忆、派单和持久记录。选择内核不会新增权限。

如果还没有模型连接，先完成[模型配置](/guide/models)。需要了解任务与屏幕归属，可先读[架构概念](/concepts/architecture)。

## 当前可选择的内核

| 界面选项 | 驱动 ID | 当前实现 | 适用范围 |
| --- | --- | --- | --- |
| 跟随应用默认 | 空值 | 默认 Pi，可由应用启动环境明确调整 | 希望使用交付版本默认设置 |
| Pi Agent | `pi` | `@earendil-works/pi-agent-core` 固定为 `1.3.0`，OpenBot Adapter `0.1.0` | API 工具任务的默认路径 |
| OpenBot 工具循环 | `legacy` | 仓库已有工具循环，版本跟随 OpenBot | 明确选择的兼容路径 |

两条路径都已经存在。未知驱动会报错；Pi 加载或运行失败不会自动切换到 legacy，也不会重跑任务。

DeepSeek 模型 API 与 DeepSeek Harness 是两件事。你可以配置兼容的 DeepSeek 模型服务，但当前没有接入、安装或验收 DeepSeek Harness 驱动。没有 Harness 市场、在线升级或多版本安装管理器。

## 给一个 Bot 选择内核

1. 打开目标 Bot 的设置，确认它使用的 API 连接与模型。
2. 在“工具执行 → 执行内核”选择 Pi Agent 或 OpenBot 工具循环。
3. 需要工具任务时，显式开启该 Bot 的“启用工具执行”。
4. 保存后开始新任务；已有轮次继续使用开始时固定的配置。
5. 主动检测当前组合，再用一项范围明确的小任务验证所需能力。

设置只作用于这个 Bot 的 API 工具任务。普通 API 聊天保留普通模型路径；已绑定的 CLI/ACP 在未开启 API 工具时使用自己的执行器、模型与会话机制，不经过这里选择的工具循环。

工具开启后，普通 Bot 只可使用自己的独立浏览器屏幕。管理 Bot、文件和派单等能力还取决于主 Bot 身份及共享策略，不能通过换内核获取。

## 验证当前组合

在 Bot 设置中主动点击模型与执行器检测。它发起一次最小任务，验证当前模型或订阅和所选执行路径是否都能完成请求；会使用少量服务额度。只查看已保存状态不会发送请求。

API 检测使用所选 Pi 或 legacy 路径完成一次无工具校验。已绑定 CLI/ACP 且未开启 API 工具时，检测通过实际执行器在临时目录完成最小任务；ACP 权限请求拒绝。安装成功、版本命令正常或存在登录文件，都不能替代订阅可用的证据。

| 状态 | 含义 | 操作 |
| --- | --- | --- |
| 未检测 | 当前组合没有有效检测记录 | 主动发起检测 |
| 检测中 | 正在进行实际最小任务 | 等待结果，或取消检测 |
| 已验证可用 | 当时的模型与执行路径均完成检测 | 再验证任务所需的具体能力 |
| 不可用 | 检测失败或结果不符合预期 | 根据错误检查服务、模型与执行器 |
| 需重新检测 | 检测过期或配置已变化 | 核对配置后再次检测 |

记录有效期为 30 分钟。服务地址、Key、模型、连接、Harness、框架版本或 Adapter 版本变化后，旧组合的成功结果不能沿用。检测回执位于私有数据目录的 `agent-health.json`，不保存凭据、提示词或回复正文。

健康状态不授予工具权限，也不证明模型能正确识别页面、点击目标或完成业务流程。浏览器能力仍要按[Computer Use 指南](/guide/computer-use)核查实际画面与结果。

## 开发时明确选择兼容默认值

以下命令在源码根目录运行，使用独立开发数据目录，并让未单独指定内核的 Bot 跟随 legacy：

```shell
OPENBOT_USERDATA="$HOME/Library/Application Support/openbot-dev" \
  OPENBOT_AGENT_ENGINE=legacy npm start
```

Bot 已明确保存 `harness: "pi"` 时，仍使用 Pi。恢复默认 Pi 可去掉 `OPENBOT_AGENT_ENGINE` 后重新启动；这两种启动方式都不会恢复或重跑中断任务。

只读查看本地交付的驱动描述，无需模型 Key：

```shell
node -e 'const d=require("./src/agent-driver"); console.log(d.describeAgentDriver("pi")); console.log(d.describeAgentDriver("legacy"))'
```

## 开发者应保持的契约

| 责任 | 持有方 |
| --- | --- |
| 单次模型与工具调度 | Pi Adapter 或 legacy 工具循环 |
| 工具清单、参数校验、授权与拒绝去重 | OpenBot 共享工具策略 |
| 步数、超时、取消、连续错误与重复调用限制 | OpenBot 策略与驱动契约 |
| 接管、交还、观察代次与停止旧输入 | OpenBot Computer Use |
| 身份、记忆、任务账本、动作额度与审计 | OpenBot 持久层 |

Pi 以薄 Adapter 接入，沿用 OpenBot 模型网关。工具串行执行；一个模型回复对同一屏幕最多执行一次有效且获准的输入动作，后续输入要求先取得新观察。不同 Bot 可并行，但这不等于外部动作恰好执行一次。

升级上游框架时，固定依赖与锁文件，分别记录上游版本和 Adapter 版本，验证授权拒绝、取消、超时、非法参数、接管后新观察和重启不重放，再验证最终 App。不要把上游最新包直接替换进在途任务。

源码边界见 `src/agent-driver.js`、`src/pi-agent.js`、`src/tools.js` 与 `src/agent-health.js`。准备贡献实现时继续[开发与贡献](/development/contributing)；需要主脑分工时继续[贾维斯模式](/guide/jarvis)。
