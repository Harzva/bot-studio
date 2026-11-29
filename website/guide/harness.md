# 执行内核与健康检测

Harness 负责一次任务的模型与工具循环。Bot Studio 通过薄 Adapter 接入驱动，自己持有 Bot 身份、记忆边界、权限、屏幕、任务与责任记录。切换内核不会增加权限，也不会重跑失败任务。

先完成[模型配置](/guide/models)，再为需要工具的 API Bot 选择执行路径。

## 当前内核

| 选项 | 驱动 ID | 实现与用途 |
| --- | --- | --- |
| 跟随应用默认 | 空值 | 当前默认 DSH，可由明确的启动配置调整 |
| DeepSeek Harness | `dsh` | 已打包的 Bot runtime，Bot Studio Adapter `0.6.0`；API Bot 默认路径 |
| Pi Agent | `pi` | `@earendil-works/pi-agent-core` `1.3.0`，Adapter `0.1.0`；显式辅助路径 |
| Bot Studio 工具循环 | `legacy` | 原有兼容循环，版本跟随 Bot Studio |

DeepSeek模型API和DSH是两件事。默认使用DSH不要求绑定某个模型提供商；模型仍由每个Bot自己的连接决定。未知驱动报错，加载或执行失败不静默改用另一内核。

## 为一个 Bot 选择内核

1. 确认 Bot 的模型连接与模型名。
2. 在该 Bot 的设置或高级设置中选择执行内核；留空跟随应用默认。
3. 按任务需要明确开启工具，保存后开始新任务。
4. 主动检测当前组合，再用范围小、结果可检查的任务验证实际能力。

API Bot分别拥有自己的runtime profile、工作目录和运行锁。已绑定的CLI/ACP沿用自己的执行器和登录上下文，不会因为选择API内核就自动改变其订阅或权限。

## 插件和能力的边界

DSH插件按Bot profile装配，使用已审核的本地配置，不等于任意上游插件都能一键安装或获得宿主权限。Bot Studio继续校验工具参数、审批、取消和副作用边界。

本版没有通用Harness在线升级市场。更新上游框架时固定版本、锁文件和Adapter契约，分别记录提供商与适配器版本，先验证拒绝、取消、停止、接管与不重放，再发布。

## 验证当前组合

在Bot设置中主动点击模型与执行器检测。这会发送实际最小请求，可能使用服务额度。安装成功、版本号正常或发现登录文件都不能证明订阅可用。

| 状态 | 含义 |
| --- | --- |
| 未检测 | 当前组合没有有效检测记录 |
| 检测中 | 请求尚未完成，可取消 |
| 已验证可用 | 当时的模型和执行路径完成检测 |
| 不可用 | 请求失败或未符合预期 |
| 需重新检测 | 配置已变化或记录已过期 |

记录有效期30分钟。地址、Key、模型、Harness或Adapter版本变化后，旧结果不能沿用。检测回执不保存凭据、提示词或回复正文；通过检测也不授予工具权限或证明浏览器业务已完成。

## 开发者契约

| 责任 | 持有方 |
| --- | --- |
| 单次模型和工具调度 | DSH/Pi Adapter 或兼容循环 |
| 工具清单、校验、授权与拒绝去重 | Bot Studio共享工具策略 |
| 步数、超时、取消与重复调用限制 | Bot Studio策略与驱动契约 |
| 接管、交还、新观察和停止旧输入 | Bot Studio Computer Use |
| 身份、记忆、任务与审计 | Bot Studio持久层 |

只读查看当前打包的驱动描述，不调用模型：

```shell
node -e 'const d=require("./src/agent-driver"); for(const id of ["dsh","pi","legacy"]) console.log(d.describeAgentDriver(id))'
```

显式配置 `OPENBOT_AGENT_ENGINE=legacy` 可改变未单独保存内核的Bot默认值；Bot已明确选择的内核保持。源码入口为 `src/agent-driver.js`、`src/dsh-agent.js`、`src/pi-agent.js` 与 `src/tools.js`。

继续阅读[主脑委派](/guide/jarvis)、[浏览器工作屏幕](/guide/computer-use)或[参与贡献](/development/contributing)。
