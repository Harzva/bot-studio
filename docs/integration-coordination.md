# OpenBot 当前协作入口

更新：2026-10-19 13:28（Asia/Shanghai）。本轮授权来自当前 OpenBot 对话：按四步完成主脑统一、真实 Codex 交办、Computer Use 审批、微信 ClawBot 实测，并将 WorkBuddy 的任务写入 MD；右侧侧栏已有独立优化工作，必须避免冲突。

## 写入边界

| 工作线 | 负责人 | 可写范围 | 交接方式 |
| --- | --- | --- | --- |
| 主脑身份、Node 路由、MCP、任务执行与外部审批 | 本轮 Codex | 独立工作树 `work/external-gateway` 的 `src/`、`node/`、`integrations/`、相关测试/文档 | 以本地 Git 提交与脱敏验收回执交付 |
| Windows / 手机 Web / PWA / 客户端 adapter | WorkBuddy | `openbot-multiplatform-start/**` | 领取下方 WB 请求，在自己的 PLAN/STATUS 留证据 |
| 右侧侧栏、布局、样式、现有界面优化 | 用户正在进行的界面工作线 | 由该工作线继续管理 | 本轮 Codex 不改 `renderer/**`，不替换正在使用的 App；需要显示能力时登记接口需求 |
| 现有 Hub 开发 | 原 Hub 工作线 | `work/0.9.3-self-hosted-hub` 中现有未提交改动 | 本轮只读，不复制/提交其 WIP，不覆盖共享文件 |

共享风险文件：`main.js`、`preload.js`、`renderer/index.html`、`renderer/openbot-cloud.js`。本轮后端改动暂不编辑这些文件，不用整文件覆盖来接线；界面或 Hub 合并由所属工作线评审后执行。

主工程本轮工作树：`/Users/mac/Documents/Codex/2026-10-18/grok-bot/work/external-gateway`，分支 `codex/openbot-external-gateway`。它与旧主目录/Hub 工作树是同一 Git 仓库的不同工作树，不能将其中一份未提交改动视为另一份已交付版本。

## 四步与当前状态

| 顺序 | 本轮 Codex 负责 | 完成证据 | 状态 |
| --- | --- | --- | --- |
| 1 | 修复 Node 自己执行带 `executionLocation=node` 的 Bot 时误走远程；确定同一个组织主 Bot 的 ID 与所属 Node | Node/桌面双向路由回归、主 Bot 身份回读、部署前后备份 | 进行中 |
| 2 | 真实 Codex/MCP → 主 Bot → 两个 Bot → 真实结果；验证取消、响应丢失与重启不重做 | 真实客户端与模型请求回执；夹具证据单列 | 待第1步 |
| 3 | 外部浏览器任务复用现有 Node 控制租约、逐次审批、接管与取消 | 无审批不输入、拒绝不重试、接管失效旧输入、真实执行回执 | 设计/后端接线中；界面只登记交接 |
| 4 | 微信 ClawBot 官方扫码与本人私聊闭环；配置复杂项保留高级入口 | 用户本人扫码、入站/结果关联、停机与重连状态回读 | 待前序；扫码完成才计真账号验收 |

## WorkBuddy 具体请求（尚待 WorkBuddy 读取并认领）

### WB-01：真实 Hub 接口对接清单

- 在自己目录记录现有 `docs/client-protocol.md` 与 Hub `/api/hub/*` 的字段、鉴权和错误码差异，给出最小兼容 adapter 需求；使用 `issuer/accountId/deviceId/sessionId` 的稳定绑定，不改成按昵称关联。
- 冻结已有 v1 三条路径与字段，任何鉴权扩展先记录 proposal；`POST /api/client/v1/sessions` 不能因兼容而变成匿名发账号凭据的入口。
- 组织主 Bot 元数据必须由后端提供，不从列表第一项或 `lastBotId` 推断。当前 v1 未定义该元数据，先列为协议缺口，不画假“主 Bot”标记。
- 产物建议：`docs/real-hub-integration.md`，附协议测试需求。后端兼容层由 Codex/Hub 工作线按这份契约实现。

### WB-02：可切换到真实 Hub 的端到端验收器

- 保留原 fake-Hub 单测；新增显式 real 模式，地址和设备授权材料从测试环境注入，禁止失败时静默回退 fake Hub。
- 最小验收：手机窄屏 Web → 已授权 Hub 会话 → 同一主 Bot 与执行 Bot 目录 → 断网保留可见目录 → 恢复后重新查询 → 撤销本设备后拒绝继续访问。
- 每项标明真实/夹具、设备类型、Hub版本、结果与日志位置；桌面 Chromium 窄屏不能写成 iPhone/Android 真机通过。
- 后端尚未提供兼容会话/主 Bot 元数据时，明确待联调；不要用自己再建一个假后台填绿。

### WB-03：后续消息/任务接口交接

- 先提交任务、进度与取消的数据契约建议，复用既有 ClientSession、脱敏与错误映射；不另造会话状态机。
- 当前 v1 不承诺消息/审批/屏幕传输；本轮不为手机新增可点击但后端未通的控制按钮。右侧侧栏布局/样式不在 WorkBuddy 本轮任务内。

WorkBuddy 自己维护 `PLAN.json`、`STATUS.md` 和工作锁，本轮 Codex 不直接改其任务状态或生成文件。只有 WorkBuddy 回写领取和验证证据后，才能称为协同完成。

## 依赖和交接记录

- 2026-10-19 13:28 Codex：建立本协调入口；WorkBuddy 交接请求也追加到它现有 `COORDINATION.md`，便于下轮发现。尚未收到认领。
- Hub 主 Bot 元数据、真实客户端鉴权 bootstrap 与 `api/client/v1` 兼容由后端工作线交付；不通过放宽身份校验来掩盖接口差异。
- 生产 wave Node 与 Mac 配置的任何迁移先生成私有备份和具体计划；不把密钥、原始会话或截图放进本协调文件。


---

# Mac 优先与手机同 Wi-Fi：协作补充

日期：2026-10-19。用户追加要求：降低门槛，在开发者文档说明本机使用、手机同 Wi-Fi 连接 Mac、持续在线主机三档要求。

默认上手顺序调整为「Mac 本机 → 手机同 Wi-Fi 访问 Mac → 持续在线主机」。云服务器、官方账号和 Tailscale 均不是本机入门条件。手机配对与任务入口尚未整合，不得写成已交付。公开说明位于 `website/guide/requirements.md`，首页、快速开始与网络页均链接。

## WB-04：手机连接自己的 Mac（待 WorkBuddy 读取认领）

WorkBuddy 继续独占 `openbot-multiplatform-start/**`。本轮 Codex 不修改其源码、PLAN、STATUS 或工作锁。

1. 复用现有客户端与 Hub adapter 工作，不另建账号系统。提供真实 Hub 的配对/目录 adapter；Mac 与手机必须回读同一个权威 Node 的 primaryBotId 和 Bot ID，不由昵称或列表顺序推断。
2. 手机首屏只需连接状态、主 Bot 对话、必要进度；复杂模型、Harness 和部署项留高级入口。右侧侧栏与布局由原界面工作线管理。
3. 单一运行时、Hub LAN 入口与同源静态托管由 Codex/Hub 工作线实现；WB 不修改主 App 或 Hub WIP。独立 Node home 可用于开发验证，迁移现有 Bot 必须明确，不冒充自动共享。
4. 优先同源提供手机 Web，认证设备会话与 Node 屏幕控制租约分开。保留 HTTPS 身份校验，不为演示匿名签发凭据或打开控制会话。
5. 修正 LAN 真机证书脚本：dev-cert 当前默认 SAN 只有 127.0.0.1，serve-public 未传 LAN 地址就打印 LAN URL；需匹配实际访问地址，并记录手机信任流程。Web 不能用二维码 pin 绕过浏览器 TLS；原生 App pin 能力另行实现，不计入 Web 验收。
6. 最小验收：真实手机同 Wi-Fi 配对 → 看到同一主 Bot → 交办并读回结果 → 撤销该手机后立即拒绝 → Mac 休眠/恢复如实显示离线与恢复，不重复交办。访客网络和设备隔离给出可理解的失败提示。

## Codex 与 Hub 工作线的边界

- 当前 Electron 与 NodeRuntime 各自创建 Store/Config/Secrets。不能让两个实例同时写同一个 App userData。一键手机连接必须接入同一运行时，或采用明确、可回退的权威 Node 迁移。
- 现有 Hub WIP 可在 Mac 运行，支持限时单次配对、设备批准和撤销；尚未整合进已安装 App。继续保留 `work/0.9.3-self-hosted-hub` 的未提交改动，不能复制覆盖。
- WB v1 的 `/api/client/v1/*` 与 Hub `/api/hub/*` 需真实 adapter/兼容契约，不能把 fake Hub 通过计作真实联调。
- 手机网页与原生 App 的证书信任分开验收。局域网直连不要求云服务器或 Tailscale，但仍需设备授权和真实网络互通。

## 本轮真实验收与保留事项

- 实际 Codex CLI 的唯一 OpenBot MCP 已完成：隔离云主脑 → 两个真实订阅模型，分别使用 Pi 与 legacy → 读回结果。
- 外部浏览器派单与输入分别审批；两个 Linux Chromium 实际完成；接管后旧帧输入被拒。审批由验收控制器操作，不能计作已安装 Mac App 的新外部审批 UI 已验收。
- 微信已本人扫码，WX-1019 入站、两路文字任务完成且平台发送确认；手机实际收到与否另等用户回读。
- 生产 Node 仍为 0.9.1、primary=wave_scout；Mac 主 Bot 为 wave_brain。本轮未替换 App、未改右侧侧栏、未复制 Hub WIP，不宣称生产主脑身份已统一。
- 运行版本整合、单一主脑权威来源与手机首次配对是后续整合工作，不能用隔离云验收替代。


2026-10-19: WX-1019 owner confirmed receipt in Weixin. Actual Codex CLI exit=0; unit=903/903, integrations=50/50; native remote fixture=7/7. Developer docs local/public=17 pages, 121 anchors, 11 browser checks. Production Node and installed App remain unchanged.
