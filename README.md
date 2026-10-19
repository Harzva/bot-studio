# OpenBot · 开源常驻 Bot 工作台

OpenBot 是一个在本机运行的常驻 Bot 应用：**对话交办 → 授权执行 → 浏览器中查看或接管 → 找到结果与记录**。每个 Bot 有自己的身份、模型、Harness、记忆、对话和文件空间。

借鉴 Grok Bot 的多屏工作、常驻身份和个人助手形态，OpenBot 将部署位置、模型和执行框架的选择交给用户。产品方向是让同一套 Bot 在自己的 Mac、常开设备或自选服务器上工作，并由不同客户端交办、查看和接管；身份、记忆、授权与责任记录由 OpenBot 保持连续。

当前交付的是 Mac 本机浏览器工作屏幕；自建 Node 节点仅有渠道聊天、资料与配置接口原型，阿里云等服务器上的远程屏幕执行、接管和完整多端协同仍待实现与验收。开源的价值与现阶段边界见[产品定位](docs/brand.md#产品定位与开源价值)及[执行机器](docs/execution-hosts.md)。

当前版本 **0.8.2 协作动效预发布（第17次迭代）**：主脑的一行反馈随真实梳理、分配、执行与结果汇总变化，关联执行 Bot 的原有头像分别显示状态。只有本轮结果实际读回后才进入汇总。继续沿用0.8.1极简界面、矩阵和角色；验收及已知测试限制见[本轮记录](releases/0.8.2-verification.json)，实际交付见[发布清单](releases/manifest.json)。

## 五分钟开始

0.8.2 最终包已通过本轮原生协作与生命周期验收。本地交付使用 `v0.8.2` 与 `outputs/0.8.2-prerelease-17/`，包含已确认的极简界面、矩阵和角色。此前标签与产物保持冻结，校验值及实际状态见[发布清单](releases/manifest.json)。安装与配置见[快速开始](docs/quickstart.md)。当前支持 Apple 芯片 Mac 和本机 Chromium 浏览器工作屏幕。

源码运行需要 Node.js 22.19+ 与 npm：

```bash
npm ci
OPENBOT_USERDATA="$(mktemp -d "${TMPDIR:-/tmp}/openbot-dev.XXXXXX")" npm start
```

这里使用独立临时数据；持续开发时将 `OPENBOT_USERDATA` 改为固定的仓库外目录。应用不附带 API Key、模型额度或 CLI 账号。先配置模型再发送一条消息，健康检测与连接测试不能代替真实回复验证。

已有用户先阅读[备份与升级](docs/upgrading.md)。参与改进见[贡献说明](CONTRIBUTING.md)。

## 现在能做什么

- **贾维斯模式**：显式切换为单主脑入口，执行 Bot 留在后台，随时展开任务、审批和关系图。主脑需显式开启工具，每次派单仍须批准；0.8.0可选择已开启工具的 API 执行 Bot 在本屏浏览，原文字派单不增加工具权限。
- **按 Bot 配置**：保存命名 API 连接，逐 Bot 选择模型与现有 Harness；Pi Agent 通过薄 Adapter 接入，原有工具循环及本机 CLI/ACP 入口保留。共享连接的 URL/Key 修改影响引用它的 Bot，模型覆盖仅作用于当前 Bot。
- **安静的对话**：默认隐藏工具调用细节，可分别开关进度与详细记录。低频配置放在高级设置，审批、停止和接管始终可访问。
- **多浏览器工作屏幕**：每 Bot 独立 Chromium 分区与操作队列，支持预览、人工接管、交还和停止；交还后重新观察，旧输入不重放。
- **有记录的执行**：逐次授权状态修改，缺少授权通道时拒绝。OpenBot 记录工具、授权和模型报告的用量；未知费用不估造，CLI 内部工具不宣称全部可见。
- **任务与结果**：派单、并发约束、取消、任务抽屉，以及结果写回会话、文件和记忆。结果保存失败显示待回写，重启补齐同一任务结果，不重新启动执行器。
- **Bot 图标关系图**：在“展开工作 → 任务 → 关系图”，以 Bot 原有头像为节点，用有向箭头直接表示已记录委派；点头像或箭头再看任务与结果。空闲 Bot 不加虚构连线，来源缺失明确标注。见[关系图说明](docs/delegation-graph.md)。
- **持久身份和空间**：对话、记忆、文件、模型绑定、任务与审计保留到下一次启动。未完成任务标为中断，不静默重放可能产生副作用的动作。
- **主 Bot 维护**：只读检查 Fleet 命名 v4，按现有 Bot ID 提出修改并逐次授权；规则版本与应用版本分开。周一例行仅是声明，未启用自动调度。

渠道、自建节点、共享文件与配置包属于按需能力，不是首次启动前提。详细约定见[自建节点](docs/self-host.md)、[执行机器](docs/execution-hosts.md)、[执行内核](docs/agent-runtime.md)和[Fleet v4](docs/fleet-config-v4.md)。

## 支持范围

0.8.2 是可运行骨架上的界面维护预发布，1.0.0 留给后续正式版。完整市场、远程/跨机器屏幕、完整 OS 桌面、复杂组织调度和长期 L3/L4 验收不属于本轮承诺。架构与后续工作见[开发计划](docs/development-plan.md)及[待做](docs/todo.md)。

Mac 包使用 ad-hoc 签名，尚未 Apple 公证；按系统提供的打开流程处理，不要求关闭 Gatekeeper。API 凭据沿用本地0600配置文件，不是系统钥匙串；升级前备份应保护整个数据目录。

OpenBot 为独立实现，不是 xAI 官方客户端。上游项目仅作行为与架构参考；实际依赖及许可见 [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt)。

## 开发与验收

```bash
npm test
npm run test:web
npm run test:computer-use
npm run test:connections
npm run test:prototype
npm run test:task-results
npm run test:fleet-hygiene
npm run test:action-budget
npm run test:observation
npm run test:lifecycle
npm run test:intent
npm run test:jarvis
npm run test:brain-motion
npm run test:brain-state
npm run test:orchestration-motion
```

原生套件默认使用源码 Electron、本地模型与执行器夹具、独立临时数据。制作 Mac 包后，将 `OPENBOT_E2E_APP` 指向该包的 `Contents/MacOS/OpenBot`，再运行所需套件；源码和最终包证据分别记录。

```bash
npm run build:mac
npm run test:app
npm run test:release
```

发布检查核对源码/ASAR指纹、锁定生产依赖、签名与DMG。`bash scripts/verify.sh` 汇总本地回归，`--with-app` 要求已有安装包；它不替代发布完整性检查。

真实服务测试单独显式运行，会使用额度。凭据只放仓库外，由 `OPENBOT_LIVE_PROVIDERS_FILE` 指定；不自动付费重跑来替换失败记录。真实模型、本地夹具和界面测试各自说明覆盖范围，最终验收随包登记。

## 版本与共创

本地交付历史、校验值、已知失败见[发布清单](releases/manifest.json)、[CHANGELOG](CHANGELOG.md)和[版本规则](docs/versioning.md)。截至0.8.1的产物、标签和失败记录保持冻结；此前图标关系图开发候选已纳入0.6.0，不另算正式交付次数。

工程底座是[常驻 Bot 工程](docs/why-bot-engineering.md)：OpenBot 持有身份、记忆和责任边界，执行框架与模型保持可替换。贡献先围绕一条具体主线改进，复用现有模块，避免把内部能力变成更多用户按钮。自有代码使用 [MIT](LICENSE) 许可。
