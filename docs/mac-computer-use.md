# Mac Computer Use 接入

2026-11-03：代码已按文件合入原生主线，真实 Codex Mac 回合已完成观察与激活，但输入被像素变化校验拒绝，桌面业务验收尚未通过。正在补原生文本输入校验，尚未新构建。正式路径中的1.0.23包不包含本次代码。已找到并核对现有正式 publisher 签名入口，正式插件范围、真实 release asset 和新签名目录仍待完成。

连接 Codex CLI 或 App Server 不等于继承 Codex 桌面应用的 Computer Use 插件。本接入复用已有 Mac Computer 插件、native helper、driver 和私有 MCP 桥，把本轮工具显式提供给 Harness；没有另建执行内核。浏览器工具和远程 Linux 桌面继续使用各自现有通道。本机 Mac 通道不提供远程观看或远程人工接管。

这一边界与 [OpenAI 的 app-server 说明](https://developers.openai.com/blog/codex-as-a-platform)一致：Harness 提供会话、执行、事件与审批，宿主提供业务工具。官方 [Computer Use 指南](https://developers.openai.com/api/docs/guides/tools-computer-use)也支持沿用自有函数或 MCP 工具；是否具备某项桌面操作，仍以实际接线和验收为准。

在已有电脑操作入口选择浏览器或 Mac，再为下一条消息选择使用；发送或切换 Bot 后清除本轮授权，Mac 下拉偏好可保留。Mac 工具提供指定窗口的观察、激活、左键点击、文字、快捷键与滚动。没有增加拖拽、移动、右键或双击。插件默认关闭，不能因模型请求自动安装或启用；屏幕录制、辅助功能和锁屏状态仍须实际检查。

宿主绑定每轮 Bot、原始消息、run、host、权限及插件 generation，模型不能指定这些身份。输入前保留动作预算并重新核对目标窗口、前台、坐标、AX状态和截图；审批期间画面变化会拒绝原快照。整幅 PNG 相等的检查比较保守，光标或动画也可能触发重新观察；没有声称获得原子屏幕锁。

文本模式候选仅适用于观察结果明确给出的已聚焦原生 AXTextArea/AXTextField。模型须显式指定 elementIndex；宿主比较完整 AX 和结构化状态，原生层绑定审批前的 AX 控件引用，在首次发键前核对内容、UTF-16 选区、焦点、窗口和几何。该模式允许像素重绘，只接受不含控制、格式或换行字符的插入，以及不带修饰键的 Left/Right；坐标点击、滚动及其他按键继续走原像素检查。缺少新 helper 能力、完整值或严格属性来源时拒绝，不从一次失败自动切换模式。新 helper 与实际 driver 已在专用 TextEdit 中完成一次标记插入和一次 Left，读回选区为 0→15→14，连接正常关闭；独立复核通过。测试没有调用 Bot 模型或发送保存命令，文档随后落盘为相同新内容；这不算 Bot 保存动作的证据。新插件安装、Bot 调用及完整业务验收仍待完成。

已经派发但无法确认结果的输入保留为 unknown，消耗预算且不自动重放。完成模型回复只把动作记录留为待核验，不证明业务操作成功。完整回复先通过 Store 保存，再发布终态；旧 renderer 快照不能覆盖同ID的已保存回复。

取消、停止、插件变更和已有接管入口都会撤销本轮权限。桥关闭不删除 Harness 的持久会话；相同 Bot 的 `mac:<botId>` 会话可在下一轮和重开后继续，但旧窗口/截图句柄不能复用。尚未接入物理鼠标或键盘的人类在场 event tap，不能声称用户任意移动鼠标就会自动暂停。

隔离测试使用单独公钥 test trust 和私有资料目录，只用于验收。正式 trust 仍只接受原已授权插件；R5 Mac 包的示例下载URL与测试签名不能作为正式发布。正式准入须沿用已有签名、目录序号、来源和完整性检查，补齐真实 release asset 与已授权 publisher 签名。

已完成108项实际主线专项检查，以及相关回归；扩大回归首轮暴露旧浏览器VM夹具缺少局部上下文，补齐夹具后原42条断言和测试体保持不变，10项独立复核通过。代码审查、UI fixture、真实 Electron、签名包和正式安装验收分别记录，不相互代替。

本轮证据根：`/Volumes/SanDisk/OpenBot/rsi-1.0.22-20261101-_a1cyd84/agents/computer-use-candidate/`。`DELIVERY-SUPPLEMENTS.json` 固定七补丁；`root-integration/` 记录实际主线应用与检查，`plugin-admission/READY.md` 列出正式publisher缺口，`ui-fixture/luna-final-r3-review.json` 记录离线像素复核范围。
