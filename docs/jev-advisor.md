# JEV 辅助判断（首轮建议模式）

JEV 为已有 BOT 提供记忆筛选、任务类型分流和成果评审意见。入口是 **设置 → 应用连接 → JEV 辅助判断**。它默认关闭，不创建新的 BOT，不替换聊天模型，不修改记忆、不派单，也不改变任务完成或验收状态。

## 配置与使用

- “全局默认”保存一个 API Key 和三个能力开关。每个本机 BOT 可以继承、关闭或单独启用并覆盖能力。
- 启用意味着允许把本轮文字和该 BOT 的少量个人记忆发送给 Typesafe。没有读取其他 BOT 的记忆、文件或全部聊天历史。
- 保存后密码框清空；留空保留已有密钥；“移除已保存的密钥”删除活动凭据及本模块的旧配置备份。浏览器状态接口只返回是否已配置。
- 新的本机桌面对话和排队任务产生记忆/分流建议；已交回且已保存的本机任务成果产生评审意见。启动和打开设置不会重放历史请求。
- 最近建议保留最多 100 条，界面显示最近 20 条。记录包含 BOT、输入摘要、配置版本、模型版本、判断/置信度、用量、耗时与费用估算，不保存原消息或密钥。
- 单 BOT 的“试评一条消息”走相同宿主通道；不会把试评文字存入聊天或长期记忆。
- 首轮路由输出为 **代码任务、资料研究、文字工作、普通对话、需要澄清**，供人或后续策略参考；尚不自动挑选或切换具体执行 BOT。
- 成果评审是旁路观察。缺少独立证据时保留“证据不足”，原有真实测试和任务状态继续由宿主负责。

## 复用与边界

官方 `@typesafe-ai/sdk@0.7.0`（MIT）负责协议；`src/jev-client.js` 定义中文问题、校验响应和费用估算。复用 `src/network.js`，桌面端沿用 Chromium/系统网络设置，未改系统代理。`src/jev-advisor.js` 使用既有原子 JSON 持久化和工作台 IPC 边界。没有新增任务数据库、调度器或执行器。

`jev-1.13.0` 是本轮固定并实测的模型；拒绝返回的模型版本不符、非法分布和缺失用量。不会使用 `jev-latest` 或 `jev-preview` 静默升级。升级需更新固定版本并重跑同一用例。`confidence` 为概率分布统计，不是实测准确率；低于 0.7 的建议标为复核，该阈值是保守展示策略，不用于授权。

配置位于 `<userData>/jev-advisor/settings.json`（目录 0700、文件 0600），遵循项目当前私有本地配置方式；**不是系统钥匙串加密存储**。建议记录位于同目录的 `receipts.json`。配置损坏或路径被替换时拒绝运行。配置按 revision 比较保存；修改配置、清除记录和退出会取消请求，迟到结果不再落盘。超时和提供方异常不泄露响应正文，原任务继续执行。单次 8 秒、最多两个并行请求、每个应用运行期每小时最多 60 次自动/试评调用；无排队和自动付费重试。连接检查是显式小请求。

本轮仅接入桌面宿主。Windows 代码路径可复用，但未做 Windows 真机验收；Android/云端没有新增后台接线。没有启用真人团队账号或跨设备凭据同步。

## DSH 插件入口

`src/jev-dsh-plugin.mjs` 是小型可选 DSH 插件，工具名 `jev_advice_read`。它只读宿主已生成、属于当前 BOT 和当前配置 revision 的建议。没有联网调用，不传递 API Key，也不赋予验收/派单权限。首轮没有自动修改用户的 DSH Profile；桌面上的建议模式适用于现有本机执行器，不要求安装此插件。

宿主可在已有受信目录中声明以下条目，再通过现有 `BotProfileStore.configure` 明确选用：

```js
const plugin = {
  id: 'jev', version: '0.1.0', modulePath: absoluteJevPluginPath,
  capabilities: [{ id: 'jev.advice', title: 'JEV 辅助判断记录', tools: ['jev_advice_read'] }]
};
// Profile plugin selection: { id: 'jev', config: { adviceDirectory } }
// adviceDirectory is the host-owned <userData>/jev-advisor directory.
// The runtime pins botId from the active BOT profile, not a tool argument.
```

工具仍需经过现有 allowedTools 和宿主审批。`test/jev-dsh.test.js` 在真实 DSH runtime 0.6.0 / schedule 0.2.1-rc.2 中验证注册、审批和派发。未把示例配置自动安装到正式用户环境。

## 中文场景评估

固定用例：`test/jev-zh-cases.js`，42 条人工编写的中文实际工作场景，14 条 development、28 条 holdout。不是生产用户流量，也不是大型标准 Benchmark。标签在真实请求前固定；没有因为评测结果修改标签或提示词。参考对照为透明关键词规则，不代表原 OpenBot 生成模型的能力。

2026-10-22，实际 `jev-1.13.0` 结果：

| 类别 | 正确 / 总数 | 关键词对照 | JEV 中位延迟 |
| --- | --- | --- | --- |
| 记忆筛选 | 15 / 15 | 13 / 15 | 293 ms |
| 任务分流 | 15 / 15 | 10 / 15 | 303 ms |
| 成果评审 | 11 / 12 | 2 / 12 | 303 ms |

整体 41/42（97.62%），28 条 holdout 单独统计见 JSON。全部 42 请求成功，整体 P50 299 ms、P95 396 ms。共返回 23,757 个输入 token，按官方每百万输入 token 0.042 美元、输出免费估算 **0.000997794 美元**。这是该批请求的估算，不是账户账单；额外 UI 连接检查/试评单独发生，未混入该批数字。

唯一不符用例 q10：要求实际 API 验证但只有 mock 证据，预期 unknown，模型返回 fail。没有把不通过或缺证据误判为通过。失败原样保留；成果评审仍仅记录意见，不接管完成状态。

最初普通 Node 网络路径未能完成请求，保留 `live-zh-01.json` 的失败记录；切换为应用既有桌面网络后重测 `live-zh-02.json`。没有更改系统网络设置。失败请求用量/费用未知，不按免费请求计算。

## 验证与复现

```sh
npm run test:jev
npm run test:jev-ui
TYPESAFE_API_KEY=... npm run evaluate:jev -- --out /private/new-report.json
# 或用开发版 Electron 运行 scripts/evaluate-jev-desktop.js，沿用桌面网络。
```

评测脚本支持 `--key-stdin`，不要把真实密钥提交到仓库。报告路径必须是新文件，不覆盖失败证据。`test/jev-ui.e2e.js --live-key-stdin` 在全新 userData 中通过真实 UI 保存凭据、检查接口并试评，然后用 SDK 边界替身验证错误/恢复行为；进程退出后删除全部隔离资料。正式 App 与真实用户 home 不参与。

验收分别记录单元/边界测试、真实 DSH 插件测试、实际 Electron 界面和真实 Typesafe 请求。侧聊禁止子代理，因此没有 Luna 独立复核；界面由当前执行者查看真实截图，不能冒称独立视觉验收。全 APP/最终安装包验收属于发布主线窗口。

## 本轮交付状态

0.12.1 候选已同步主线 `425cf14`（运行源码与 `3d8877b` 相同），保留职责标签、头像状态和任务入口。源码摘要 `77c626a2a95639ed60dd0f36641b135aa2ee2276a4214db7e54ebaaac81bac1f`；UI 146 文件 / 1 内联样式。完整 `npm test` 在该运行源码上通过：核心 986、TAP 1694 通过 / 2 个既有跳过；UI 基线及标签 61 通过。

同一实际 Mac arm64 安装包完成 JEV 界面 19/19，包括真实 Typesafe 连接检查和试评、SDK 边界错误/恢复、配置继承/覆盖、重启不重放、移除密钥、实际聊天旁路建议；两次观察到正常退出（无进程信号），隔离资料已删除。首轮包测试的调试器退出失败保留，复用已有正常关闭方法后重测通过；没有为此更改产品代码。界面截图由当前执行者直接检查，无独立 Luna 复核。

692 个生产依赖及运行源、签名与 DMG 校验通过；只读挂载 DMG 后，整个 App 的 76,159 项内容/权限/符号链接与候选一致，正常卸载。ASAR `5f763a019c5c904389b395f731e5c7e9465156ff43cbcf8ce5b283f4f7631b6f`；DMG `42232ad664f1842fbcff85f38ad86c104d6decb9bc237cf64ad5a20f0a7f8e28`。ad-hoc 签名，尚未公证。上述是本轮 JEV 增量与精确包的验收，不能替代整个产品的发布验收。

**用户已明确要求正式安装；当前等待主线共享安装窗口释放，尚未替换正式 App，也未合入主线。** 安装将重新核对实际版本和最新主线，先保存完整旧 App / 两份资料目录，保持原 BOT、消息和任务。机器回执见 `docs/jev-verification-20261022.json`；安装证据在工作区 `research/jev-advisor-20261022/installation/`。

官方依据：[API](https://docs.typesafe.ai/api/system-one)、[SDK](https://docs.typesafe.ai/sdk/javascript)、[模型和价格](https://docs.typesafe.ai/models)、[置信度](https://docs.typesafe.ai/confidence)。
