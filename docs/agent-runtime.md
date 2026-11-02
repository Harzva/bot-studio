# Agent 执行内核的选择

当前本机已安装0.10.3，保留 DSH 默认 API 内核、显式 Pi/legacy 选择、每 Bot 独立环境与既有 CLI/ACP 入口。智能体工作空间 Bot 固定其本机 CLI，模型/强度与额度通过该适配器核验，并在原聊天、派单、渠道和健康入口执行。新增组织工作空间仅接通本机 API 的无工具文字会话，绑定 Bot、模型 CLI、Computer Use 与节点仍不能在新入口执行；普通 Bot 原有能力保留。见[组织工作空间](org-workspaces-desktop.md)、[智能体工作空间](agent-workspace.md)、[DSH 接入](dsh-runtime-integration.md)和[0.10.3安装回执](org-profile-closeout-verification.json)。本轮未推送GitHub、公开发布0.10.3或更新生产服务。

以下 0.0.3 部分是历史选型与实现约定；结果见 [0.0.3 验收记录](../releases/0.0.3-verification.json)。

## 选择与责任

每 Bot 的空 `harness` 跟随应用默认 `dsh`，也可明确选 `dsh`、`pi` 或兼容的 `legacy`。`OPENBOT_AGENT_ENGINE` 是宿主级显式默认；未知内核、缺少依赖和执行失败均直接报告，不自动换内核或重放任务。已有明确选择保持，新建子 Bot 跟随应用默认，不继承父 Bot 的 Pi 选择。

DSH 固定官方 `0.2.1-rc.2`，私人桥梁 runtime 为 `0.6.0`。底座以 Cordis 插件、能力与任务配置装配不同 Bot 的执行环境；模型网关、身份、授权、文件、任务和长期记忆由 OpenBot 继续持有。DeepSeek Harness 的选择不等于必须使用 DeepSeek 模型。

[系统级 Memory 契约](system-memory.md)规定组织/共享/Bot 私有记忆由共同宿主服务授权，DSH 与 Pi 使用同一接口。四域核心与有界的 M0 空间文字路径已随0.10.2安装；普通对话、摘要、任务、渠道、模型 CLI 和节点的全路径统一、旧资料迁移与可选 Hy-Memory provider 尚待完成。本地记忆管理 CLI 只供资料拥有者显式操作，不等于模型 CLI 的空间执行适配。

| 责任 | 持有方 |
| --- | --- |
| 一轮模型与工具调度、已审核插件生命周期 | 默认 DSH；明确选择时使用 Pi 或兼容循环 |
| 持久 profile、插件选择、能力与工作台描述 | 每 Bot 独立的 DSH 环境，可信宿主负责装配 |
| 模型协议、凭据、临时提供方历史 | OpenBot 模型网关 |
| 工具参数校验、审批、预算、拒绝去重与公开事件 | OpenBot 共享工具策略 |
| 屏幕归属、接管、交还后新观察 | OpenBot Computer Use |
| 身份、记忆、派单、结果回写与审计 | OpenBot 常驻 Bot 与组织层 |

## 执行路径与隔离

普通 API 流式聊天、工具任务、健康检测、文字/浏览器委派、Node、外部执行和渠道回复通过统一可信宿主。无工具聊天明确传空工具范围；切换默认内核不会赋予操作权限。已绑定 CLI/ACP 保留各自入口，摘要等内部模型调用保留原用途。

每个 Bot 首次 DSH 执行时创建自己的 profile、HOME、DSH_HOME、工作目录和运行锁；安装依赖只读共享。已有环境损坏或目录缺失时拒绝，不用空配置覆盖。宿主固定实际 userData/home 下的根目录、runtime 模块、Node 和已审核插件目录，请求参数不能覆盖这些边界。选择 Pi 不会删除该 Bot 的 DSH 环境。

工具策略仍负责逐次审批和观察限制；不同 Bot 可并行，同一模型批次在每个屏幕只允许一个有效输入，后续输入要求新观察。插件工具也受能力与本轮工具范围过滤，至少需要确认权限，缺少审批通道即拒绝。受信任 Node 插件不构成操作系统沙箱。

## 保存的模型与健康组合

主进程解析已保存的模型：Bot 明确填写优先，留空继承所选连接的默认值。renderer 参数不能覆盖已保存绑定，缺少有效模型时拒绝。每轮固定模型、温度、地址和凭据，中途修改仅影响后续轮次；审计记录本轮实际内核和模型。

检测由当前 Bot 发起，缓存按模型、服务凭据、Harness 与版本组合区分；修改组合后旧结果失效。缓存不包含 Bot ID 或 DSH profile 修订，不能证明该 Bot 的插件或 profile 能力。用户主动检测会使用少量额度，通过当前 DSH/Pi/兼容内核执行一次无工具校验；CLI/ACP 通过实际执行器在临时目录检测，拒绝权限请求。安装、版本探测或账号文件不能代替可用证明。结果 30 分钟过期，查询缓存不发模型请求，也不授予工具权限。

## 分发与升级

DSH runtime 以固定 vendor tarball 和 lockfile 随 App/Node 源码分发。App 生产依赖物理解包供真实子进程解析；macOS arm64 固定兼容 Node 22.23.3，二进制已与官方归档核对。当前 DSH 加载器不接受 Electron 内置 V8 指纹，缺少兼容 Node 明确报错，不回退 Pi。其他 Electron 平台尚未验收。

桥梁复用固定 SDK 的 client factory 和内部 process descriptor，由官方 SDK 处理 stdio、取消与进程关闭。内部接口、依赖版本与许可证须在升级时重新验证；不热替换在途任务的框架。取消请求中止子进程与宿主回调，确认清理成功后释放 Bot 运行锁；无法确认停止则保留锁并报错，避免重入。这不表示已回滚工具副作用。

Meta Profile v1 携带 Harness 选择，导入避让全部残留 DSH 身份。自定义插件、能力、工作台或领域配置尚无完整安全迁移格式，导出遇到自定义/无法核实配置会明确拒绝。目录和会话继续按私人数据管理。

## 验收边界

源码测试、实际 SDK 子进程、最终包、UI 与默认资料安装分别记录。受控回环模型验证调度、流式事件、工具审批、双 Bot 隔离和取消；不能代替真实模型的领域质量评测。插件市场已支持已审核固定版本 npm 包的准备与装配，不意味着任意插件即装即用；工作台描述协议不等于已有全部原生面板，自适应任务配置不等于自动学习。

官方资料：[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)、[Pi Agent SDK](https://github.com/earendil-works/pi/blob/main/packages/agent/README.md)。执行机器与屏幕约定见 [execution-hosts.md](execution-hosts.md)。
