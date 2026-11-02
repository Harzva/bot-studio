# 桌面宠物状态栏

本增量基于原生主线 `134e3acee79adb81b7c720fb74753e36ac0a3233`，在独立 `codex/pet-hud-20261024` 实现。使用设置中的「桌面伙伴」或现有伙伴面板开关进入；没有增加另一个宠物入口。

## 使用

- 拖动名称区域，接近屏幕工作区边缘 28px 时自动吸附。更多菜单也可选择上、下、左、右停靠或恢复浮动。
- 上下和浮动使用横向状态栏，左右使用纵向状态栏。停靠方向、位置和原开关保存在现有隔离用户资料的 `companion-window.json`；展开状态不跨重启保存。
- 悬停或聚焦查看近况，详情按钮也可显式展开/收起。Escape 依次关闭更多、收起详情、收起桌宠。收起不会停止任务。
- 桌宠跟随当前选中的 Bot。思考、工作、排队、待审批、完成、错误和中断沿用已有真实状态；活动计数只投影宿主数据，不另建任务库。
- 审批、错误和中断优先于摸宠物的临时反应。主要动作始终可达，回到该 Bot 的聊天处理审批、查看结果或停止任务；桌宠不会代替用户批准工具。
- 自然模式显示轻量工作动作，活泼模式追加闲置动作；安静和系统减少动态效果设置停止动画。

此版不显示供应商额度、费用或虚构百分比，不把模型额度当作任务进度。它显示所选 Bot 的状态，不是所有外部客户端的会话聚合器。主界面、其他伙伴面板和原创角色库保持原有实现。

## 参考与实现边界

设计参考：<https://github.com/jazzenchen/agent-hud-open> 的贴边状态展示和角色状态表达。只借鉴交互概念；没有引入其代码、Tauri/Rust 运行时、图片或商标。实际角色、表情、状态投影和本地持久化全部复用 OpenBot。

产品文件仅 `src/companion-window.js`、`src/companion-preload.js`、`renderer/desktop-pet.html`、`renderer/desktop-pet.css`、`renderer/desktop-pet.js`。新增 IPC 沿用原伙伴窗口 sender/mainFrame 校验，只接受合法方向或布尔展开值；消息、任务参数和凭据不跨此桥。

## 验收与合流

针对性单元测试：`node --test test/desktop-companion.test.js test/presence.test.js test/companion.test.js`。

实际隐藏 Electron 验收：设置 `OPENBOT_PET_EVIDENCE` 和单次 `TMPDIR` 到已核 UUID 的酷狼独立目录，运行 `node test/pet-hud.e2e.js`。它只启动 `test/fixtures/pet-hud-host.cjs`，使用独立测试资料和合成任务状态，加载生产桌宠窗口/预加载/渲染文件。macOS activation policy 为 prohibited；不启动完整主 App、不占用共享桌面、不请求外部模型。

证据根：`/Volumes/酷狼/Benchmark/OpenBot/runs/pet-hud-20261024`。各次原始失败保留：native-01 发现审批不能打断摸宠物（已修）；native-02/03 修正测试中的悬停/菜单恢复状态假设；native-05 揭示窗口移动后的键盘折叠竞态，均已保留失败现场；native-07在最终候选通过10组实际隐藏Electron检查，其中包含真实native move事件的吸附与脱离、键盘/菜单、IPC失败恢复、语言、空态与重启记忆。单元15项通过。

仅在此候选的交互与视觉复核通过后更新 UI 描述符。共享原生主线及正式 App 由 OPENBOT-UNIFIED-CAPTURE owner 合流；本任务不替换其 WIP、App、真实资料或安装预约。源码组件验收不等于完整 App、物理拖动、冻结包或正式安装验收。合入当时最新组合后须按文件审阅、重做组合基线和正式发布检查。

最终宿主多运行计数修正后，15项单元与native-07的10组实际窗口检查再次通过；renderer与native-06视觉补验逐字相同。基线守卫268项通过，首次固定旧ID的失败只更新已审阅ID后复验，原失败摘要保留。
