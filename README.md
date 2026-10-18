# OpenBot

OpenBot 是一个在本机运行的常驻 Bot 应用：**对话交办 → 授权执行 → 浏览器中查看或接管 → 找到结果与记录**。每个 Bot 有自己的身份、模型、Harness、记忆、对话和文件空间。

当前为 **0.8.0 浏览器执行 Bot 本地功能预发布（第15次实际迭代）**：主脑把网页工作交给已开启工具的 API Bot，由它在自己的虚拟浏览器操作并交回可核查结果。默认文字派单保留；模式和派单不会替执行 Bot 开启工具。使用与边界见[贾维斯模式](docs/jarvis-mode.md)。

单元838/838、Web132/132，最终App浏览器执行Bot10/10、既有文字贾维斯10/10及意图10/10与核心回归通过。真实订阅同一9项有界计划分两阶段完成：前8项结果保留，第9项在模型请求前因测试设置失败中止，随后只继续该未尝试项；完成项未重跑，无自动付费重试。前段实际请求数未知（上限24），续段实测9次（上限12），全计划上限36。全新源码安装、单元与启动，以及签名、DMG只读挂载、凭据扫描和视觉核对通过。 详情见[0.8.0验收](releases/0.8.0-verification.json)，开发和夹具尝试保留在[尝试记录](releases/0.8.0-prior-attempts.json)。实际标签与交付状态以[发布清单](releases/manifest.json)为准；仅维护本地 Git 与产物。

## 五分钟开始

0.8.0最终包已通过验收。本地交付使用`v0.8.0`与仓库外目录`outputs/0.8.0-prerelease-15/`；实际标签、安装包、源码归档及校验值以发布清单登记为准。Mac安装、模型配置和首个受控网页任务见[快速开始](docs/quickstart.md)。现阶段验证范围为 **Apple 芯片 Mac、本机 Chromium 浏览器工作屏幕**；完整操作系统桌面和远程屏幕仍待实现。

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

0.8.0 是可运行骨架上的功能预发布，1.0.0 留给后续正式版。完整市场、远程/跨机器屏幕、完整 OS 桌面、复杂组织调度和长期 L3/L4 验收不属于本轮承诺。架构与后续工作见[开发计划](docs/development-plan.md)及[待做](docs/todo.md)。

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

本地交付历史、校验值、已知失败见[发布清单](releases/manifest.json)、[CHANGELOG](CHANGELOG.md)和[版本规则](docs/versioning.md)。截至0.7.0的产物、标签和失败记录保持冻结；此前图标关系图开发候选已纳入0.6.0，不另算正式交付次数。

工程底座是[常驻 Bot 工程](docs/why-bot-engineering.md)：OpenBot 持有身份、记忆和责任边界，执行框架与模型保持可替换。贡献先围绕一条具体主线改进，复用现有模块，避免把内部能力变成更多用户按钮。自有代码使用 [MIT](LICENSE) 许可。
