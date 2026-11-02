# 分类器辅助判断

2026-10-22，正式接入候选已升级为 **0.12.2**，包含最新主线425cf146与JEV8a6c659。完整源码测试、实际安装包26项闭环、12图native cxluna复核、签名及只读DMG完整比对通过。正式安装仍须遵循 `OPENBOT-CURRENT.md` 的CONSOLIDATION独占窗口；尚未替换canonical。最新安装回执见 `classifier-installation-verification.json`，下方源码首轮验收作为历史记录保留。

设置 → 应用连接 → 分类器辅助判断。一个入口管理多个分类器；全局默认指定一个，每个可见本机 BOT 可继承、关闭，或单独指定分类器和能力。新建的本机 BOT 可自然继承默认值。尚未覆盖远端 Node、隐藏 BOT、外部 API/飞书独立会话、Android 和云端；不能称所有运行渠道已接入。

## 接入与用途

| 配置 | 实际能力 | 验证边界 |
|---|---|---|
| JEV / TypeSafe | 记忆保留建议、任务类型、成果评审意见 | 沿用官方SDK与固定jev-1.13.0。此前独立0.12.1实际包有真实API19项闭环；本增量只跑隔离夹具回归，不沿用旧包作为新包验收 |
| TierFlow / TierSense | `/score`任务难度0–10；`/memory/decide`压缩/召回两项布尔建议 | 本增量按官方协议实现并验证适配器与UI宿主通道；未取得本轮真实服务成功证据。历史账号返回404 request_scheme_not_found，不等于TierFlow聊天API不可用 |
| 自定义 HTTP | 按固定宿主能力标签判断，可自定名称、模型、补充规则和复核阈值 | 自有HTTP端点实际收发闭环。不是无代码训练器，不部署模型，不支持任意厂商URL自动识别 |

TensorFlow、scikit-learn、ONNX不是本次供应商需求，已经撤掉错误方向，没有加入产品列表。

TierSense的难度不是成功率，memory的confidence是投票一致度，应直接读取predicted。它不提供本模块的成果评审，相关开关禁用；不会用JEV的“保留记忆”语义解释压缩/召回。本轮只把当前入口的任务文字提交给TierSense，不采集完整模型/工具轮上下文，因此仅是当前输入级建议，尚非逐模型请求路由或上下文压缩闭环。`/compress`的历史步骤选择尚未接入；宿主也不会自动摘要、检索、改记忆、选模、派单或通过验收。

配置保存在原jev-advisor私有目录中，默认关闭；旧JEV配置无需迁移或重填密钥。分类器密钥只进宿主私有配置，状态接口仅返回hasKey。修改供应商或端点时旧密钥清空；显式删除/替换会清理模块旧备份。启用自定义端点意味着将当前文字和当前BOT有限个人记忆发送到该地址；不读取其他BOT记忆。只允许HTTPS或本机HTTP，拒绝URL内凭据/查询密钥和重定向。取消、改配置、关闭后不接纳迟到结果，失败不阻塞主BOT工作。

## 自定义 HTTP 协议

完整请求地址由用户配置。POST JSON，`Authorization: Bearer`仅在配置了Key时发送，8秒超时、不自动重试。响应限制256KiB。最多50配置，2个并发评估、每小时60次自动或试评逻辑调用（TierSense一个逻辑调用可能有2个HTTP请求），100条回执；不是供应商计费限额。检查连接单独受并发限制。

请求示意（questions的完整criteria由宿主生成）：

```json
{"contract":"openbot-classifier/1","model":"my-model-v1","state":{"text":"实现导出","existingMemories":[]},"questions":{"routing":{"type":"choice","instructions":"…","criteria":{"coding":"…","research":"…","writing":"…","general":"…","clarify":"…"}}},"instructions":"用户自己的补充规则"}
```

响应示意：

```json
{"contract":"openbot-classifier/1","model":"my-model-v1","answers":{"routing":{"choice":"coding","confidence":0.9,"probabilities":{"coding":0.9,"research":0.025,"writing":0.025,"general":0.025,"clarify":0.025}}}}
```

每个被请求能力都须返回完整标签概率；范围0–1、和约等于1、choice取最大、confidence等于对应值。memory标签keep/discard/review，routing标签coding/research/writing/general/clarify，quality标签pass/fail/unknown。低于自定义阈值标为review；缺独立成果证据时quality始终unknown。服务自报概率不等于经过校准的正确率。未知用量/费用保持null，不套用JEV价格。

## 官方依据和 Logo

- [TypeSafe API](https://docs.typesafe.ai/api/system-one)
- [TierSense作者主库](https://github.com/wangmingxuan666/Tiersense)
- [Score](https://github.com/wangmingxuan666/Tiersense/blob/main/docs/score/usage.en.md)
- [Memory-Decide](https://github.com/wangmingxuan666/Tiersense/blob/main/docs/memory-decide/usage.en.md)
- 资产在`renderer/assets/classifier-logos/manifest.json`，记录官方来源、SHA、日期。TierFlow使用官方SVG；TypeSafe使用官方文档192px favicon原件。自定义分类器使用中性图标，不伪造品牌、不暗示厂商认证。
- 后续相近供应商：Not Diamond有独立模型选择接口；Requesty偏路由执行网关；Martian当前公开可开通状态尚未确证。研究报告在工作区`research/classifier-assistance-20261022/vendor-research.md`。本轮没有把仅调研的供应商显示为已接通。

## 本轮验收

最终验收见 `classifier-verification-20261022.json`：针对性29项（含原JEV/DSH回归）；登记基线后的守卫、语言、功能96项；真实源Electron 26项，两个实例正常退出、私有测试资料删除、零renderer错误、前后源码摘要相同。完整npm退出0；其完成早于最后Logo对比度/基线登记，最后变更由针对性检查和Electron重跑覆盖，各组不累加成独立总数。native cxluna检查了中英、浅深、980宽长名称、完整应用连接页、上下段创建表单，TypeSafe深色低对比度已修。未做全App新功能普查，原有无关页面不据此宣称全部复验。

本轮失败记录保留：首轮缺少动态说明DOM节点使表单禁用；第二轮漏了未知用量说明；第三轮测试脚本使用了不可用的require。分别修正产品或测试环境后通过；没有降低断言。基线登记时新增149项身份/文件序断言同步，符号链接拒绝机制保持。

## 正式接入顺序

1. **已完成**：合入最新已提交主线和JEV，冻结0.12.2；完整npm核心986/986、附加TAP1705通过、2既有skip、0失败。分类器测试已纳入完整npm；UI与语言74通过。
2. **已完成**：实际包26项通过（JEV SDK夹具、TierSense transport夹具、自定义实际本地HTTP），2次正常退出，私有测试home移除；native cxluna实际包12图接受。只读DMG完整76159项内容、权限、链接等同候选，692生产依赖与签名已验。
3. **已交接主发布，待统一安装**：用户明确授权跨对话协调，已将完整候选与验收门禁交给CONSOLIDATION，由其统一承担最终合流和正式安装。本分类器树保持冻结，不争抢独立安装窗口。主发布须保留后装增量，组合源码变化后重新构建验收，完整备份旧App和两home，拒绝活动或未确认任务；不能用当前候选覆盖期间新安装的其他功能。
4. **安装后验收**：普通启动canonical，检查原BOT、消息、记忆、配置保留，真实运行实例身份、分类器入口与默认关闭。安装功能不自动填Key或启用收费调用。
5. **后续服务验收**：在设置中配置具有TierSense权限的账号，再验真实score和memory调用；远端Node、隐藏BOT、外部会话及完整上下文、自动执行另行扩展。当前包只提供可见本机BOT辅助建议。
