# 真实 Codex 账号闭环：鹈鹕骑自行车

2026-10-21，在独立候选 `native-supervisor-role` / `codex/supervisor-role-native` 的 `4bbc61e` 上运行；产品源码 SHA-256 `70a34d02751610b2c39e520597e37a6d9e0615e7dd2b20197a4b192c95b88a45`。本轮新增的是 opt-in 真实账号验收脚本和回执，没有修改产品后端、renderer/preload 或当前安装的 App。

## 实际链路

- 使用当前桌面内置官方 Codex CLI `0.163.0-alpha.10.2`，`login status` 实际返回 `Logged in using ChatGPT`；请求模型 `gpt-6.1-sol`、推理强度 `medium`。不复制或输出凭据，不另接付费 API。
- 原监督宿主目前使用 API 完成接口。因此新增实验性本地 envelope 薄适配：每次 HTTP completion 都实际启动官方 `codex exec`，通过 `--output-schema` 获取真实模型输出，再转换为原 OpenBot 消息/工具调用格式。它不预置 continue/complete 决策、不回放测试答案。不是已经完成原生 Codex 监督者的通用产品接入。
- 实际源 Electron → 原聊天 IPC → 原工具审批处理器 → `supervision_start` → 原 TaskBoard → 真实 Codex CLI worker → 终结事件 → 真实 Codex 监督判断 → 新 worker → 独立浏览器/视觉证据 → 完成。
- 测试器按本轮人类明确授权自动确认唯一的 supervision_start 审批，不把它描述为人手点击。后续续派由原授权和监督宿主管理。

首次系统 CLI `0.149.0` 直连请求连续超时，没有创建任务。本机 macOS 已启用 127.0.0.1:7897 系统代理，CLI 没有继承它；匿名连接探测确认直连超时、沿系统代理可达。成功运行只对本轮进程设置 HTTP(S)_PROXY 和 NO_PROXY，使用当前桌面内置 CLI；没有修改系统代理、全局账号或登录配置。失败回执仍保留。

## 任务与两轮真实决策

预先声明最终目标：原创 SVG 鹈鹕骑车动画，长嘴和喉囊可辨、脚踩脚踏/翅膀靠车把、双轮/脚踏/地面运动、暂停继续、键盘、减少动态效果、手机布局及 README，最多 4 轮。

第一阶段明确只制作静态结构，未以故意破坏产物制造失败。真实 worker 交回后，真实监督者根据截图与浏览器报告指出：车轮不转、空格继续后没有运动，静态稿不满足最终目标；返回 `continue`，提出完整下一阶段任务书。

第二轮真实 worker 生成动画、接触关系计算、交互和验证脚本。它在 CLI workspace-write 沙箱中启动 Chrome/Edge 遇到 SIGABRT，保留 blocked 报告并如实说明；Node VM 的 360 相位计算检查明确标作模拟 DOM，不当作浏览器证据。宿主随后在独立真实 Chrome 中核验：

1. SVG 与鹈鹕、两轮、脚踏、地面、暂停按钮的唯一标记存在。
2. 两轮、曲柄及地面的实际 computed transform 随时间变化。
3. 聚焦按钮后空格暂停，跨时间变换稳定；再空格后恢复运动。
4. 390px 下无横向溢出，SVG 主体可见。
5. 独立 reduced-motion 浏览器上下文默认不运行动画。

全部 5 项通过后，真实监督者读取报告并收到实际截图，返回 `complete`。最终又执行一次独立浏览器检查，5 项再次通过。Luna（原生 cxluna / gpt-6-luna / max）复核最终三个桌面相位及手机截图，限定像素范围内未发现阻断缺陷；手机插画偏小作为可选改进。离散截图不冒称帧间连续性或功能验证。

同一个 mission 关联两次 worker 和两次 reviewer TaskBoard 实例，持久记录 `continue → complete`。实际还有 4 次初始协调模型调用（包含状态读取），共 6 次真实监督侧 Codex 调用；不是把这 6 次都算成验收回合。实验适配提示已补充“启动成功后结束协调回合，后续由事件唤醒”，避免后续试验无必要轮询；成功运行的原始提示和调用参数均在私有证据中留存。

## 恢复与边界

本轮源 Electron 正常退出后再次启动：任务仍 complete，TaskBoard 记录数和监督模型调用数没有增加。两次源 Electron 均正常退出，运行前后产品源码摘要一致。本轮没有再次用真实账号重复主动停止试验；主动停止/迟到结果/重启保持 paused 沿用前轮受控原生验证，不混称本轮真实账号结果。

本轮证明一个小型实际编码交付的闭环，不能外推为任意复杂任务都能自动成功。原产品的最终硬门槛仍是文本 contains 检查；本轮更丰富的浏览器与截图证据由实验适配器在监督调用前提供。通用、可信的多类型验收接口尚未因此宣称完成。

还有一项非阻断观察：第一轮监督指令曾把监督者自身目录写进下一任务书，但原 TaskBoard 固定的 worker cwd、原文件与沙箱边界没有改变，worker 实际继续在原 worker 目录交付。后续通用接入应显式提供 worker workspace，避免模型混淆两个角色的工作目录。

没有安装/覆盖 `/Users/mac/Applications/OpenBot.app`，没有接管其他桌面聊天、改真实 OpenBot home、生产或公开 GitHub。真实 CLI 自己正常使用既有登录和生成会话记录，不宣称账号运行资料全字节不变。

## 复现与产物

脚本 `test/supervisor-live.e2e.js` 不进入默认 npm test。需要人类授权、可用 ChatGPT 登录和当前可达网络，再显式设置 `OPENBOT_LIVE_CODEX=1`、绝对 `OPENBOT_LIVE_OUT`、实际 `OPENBOT_CODEX_BIN`；可选指定 `OPENBOT_LIVE_MODEL`。本机代理属于本机连接条件，不硬编码为产品默认值。

私有原始证据在 `work/native-mainline-evidence/20261021-supervisor-live-pelican/run-2`：真实监督 CLI JSONL / schema / 最终输出、任务账本、浏览器检查、Luna 复核和最终回执。`run-1` 保留连接失败。

可移植交付在工作区 `deliverables/supervisor-pelican-20261021/`：HTML、原 Codex README、验证脚本、桌面/手机预览和独立验收摘要。HTML 与原 worker 产物逐 SHA 一致，父协调者没有手工修改生成作品。

收尾复核增强了减少动态检查：除 Web Animations 状态外，还比较真实 SVG computed transform，覆盖本作品的 requestAnimationFrame 驱动。独立重跑 `post-run-strengthened` 5/5 通过；该证据是最终模型决策后的父协调验收补充，不混入原模型收到的报告。18项监督回归与UI基线再次通过。
