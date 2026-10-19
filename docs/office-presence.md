> 历史设计记录：此页保留自之前的公开分支。0.9.3 当前能力和限制以 [README](../README.md) 与 [SOURCE](../SOURCE.md) 为准。

# Bot 形象与办公室首版

入口：展开工作 → 办公室。一个 Bot 一个固定顺序的工位，沿用 Bot 已保存的 avatar 和 color；点击工位打开该 Bot 的聊天。没有预置虚构员工，也不会发起额外模型调用。

`renderer/openbot-presence.js` 把现有 pending turn、任务缓存和审批投影为待命、排队、思考、执行、待批准、完成、失败或中断。并行工作优先于旧完成记录；旧轮次的审批不能阻塞新轮次。完成状态短暂展示，失败与中断如实保留到后续活动。状态本身不写入 Bot 身份；重启时以任务持久化记录重新恢复。聊天进度和工具细节偏好不变，办公室不显示工具参数和输出。

任务列表按 Bot 合并；查询结果若早于已经收到的实时事件，丢弃该旧结果。布局更新保留键盘焦点；同状态不重建办公室；页面隐藏暂停动画，尊重系统“减少动态效果”。

## 参考与边界

- Pixel Agents：参考“一实体一角色”和办公室状态投影。此次没有引入其 React/TypeScript 工程、独立服务或任务执行器；现有 Electron 页面用一个轻量 DOM 视图完成首版，避免新增构建链。https://github.com/pixel-agents-hq/pixel-agents
- Star Office UI：参考状态可视化；其美术禁止商用，本次不打包其美术、字体或角色。https://github.com/ringhyacinth/Star-Office-UI
- HermesPet：参考独立伙伴交互。当前公开仓库未提供可嵌入的 Swift 实现或许可；本次没有复制代码或素材。https://github.com/basionwang-bot/HermesPet

工位几何图形为本项目新增 CSS，角色是 OpenBot 已有原创 SVG。首版不包括自由走动、装修编辑器、桌面悬浮窗或原生刘海窗口；未修改发布版本、重建安装包或替换已安装应用。

## 验证

- `npm test`：已有回归。
- `npm run test:presence`：Bot 隔离、并发、审批、终结态、输出转义。
- 浏览器烟测与本地 bridge fixture：聊天和任务驱动的状态、键盘切换、审批状态、明暗主题、窄窗口、减少动态效果；不调用模型或外部服务。
