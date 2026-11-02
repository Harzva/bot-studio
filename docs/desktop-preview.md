# Linux 桌面低帧率只读观看

状态：2026-11-02 候选实现。本文描述源码边界，不代表正式 App 已安装，也不代表公网、多观众或高帧率媒体验收完成。

## 借鉴结论

本轮依据隔离验证 `/Volumes/T7/Builds/openbot-piik/verify-20261102-211121-f0ba71/REPORT.md`。值得产品化的是已实测的复用边界，而不是搬入整套 Piik：

- 沿用 `DesktopScreenDriver`、`DesktopRuntimeClient`、`LocalExecutionHost` 和 Linux runtime 的桌面、输入、控制代次与权限。
- 后台观看走绑定 runtime 的 `/capture`，不得循环调用正式 `DesktopScreenDriver.capture()` 改写 Bot 的 `observationId`。
- 观看与输入授权分离；takeover、release、输入、文件与取消仍由原路径执行。
- 首阶段采用约 2 fps 的单请求在途 PNG 观看，保持固定 1280×820 和现有严格图像校验。

Piik 当前 Linux 原生链路依赖 Portal/PipeWire 与硬件 H264，不能直接对准现有 Xvfb。本轮不引入其原生采集、房间/邀请、多观众路由、SFU、公网 ICE/TURN、原生编码或第二套输入权限，也不复制其代码。

## 产品行为

- 启动桌面、手动刷新、接管后、输入/文件操作后及连接恢复仍调用正式 `capture`，作为用户操作和 Bot 动作的观察依据。
- 运行中的后台轮询改用独立 `preview`，请求完成后约 500ms 再取下一帧；失败有界退避，页面隐藏或卡片销毁后暂停。
- `preview` 不生成/替换 `observationId`，不更新 `observedGeneration`、`observedRevision`、截图文件、截图计数或 owner。只有 preview 不会使 Agent 获得输入资格。
- 每 Bot 最多一个 preview 物理请求在途。响应带独立 `previewSequence`；身份、代次、输入 revision、socket 或 runtime 改变时，晚到帧被拒绝。
- 后台 preview 不周期性设置正式操作的 loading 锁；单击/双击等待、正式 capture 和其它 mutation 继续优先。

## 路由与信任边界

```text
renderer desktop:request(preview)
  → 既有 desktop workbench 白名单
  → RemoteExecution（不进入 status/capture TTL 缓存）
  → NodeExecution screenTarget 完整目标核验
  → DesktopPreviewAdapter（每 Bot 单请求在途）
  → DesktopScreenDriver.preview（绑定与 socket 前后核验）
  → 已绑定 DesktopRuntimeClient /capture
```

renderer 不能选择 socket、actor、runtime endpoint 或文件路径。preview 不调用 `assertDesktop` 来扩大权限，也不触发 takeover/release；现有输入仍需明确人工接管与精确帧目标。

## 验收范围

必须分别保留：

1. driver/adapter 单元测试：观察字段与文件不变、并发上限、晚到帧、身份/socket/图像反例。
2. Node/RemoteExecution 通道测试：真实 preview 路由、无 TTL 旧帧、观看不接管、输入仍受控。
3. renderer 状态测试：500ms 调度、正式 capture 边界、旧帧/旧序号、mutation、隐藏/恢复、单击双击与草稿。
4. 既有 cloud-desktop 回归、UI 基线和真实候选包视觉/交互验收。

测试夹具不证明真实大模型自主操作、公网 WebRTC、受限 NAT、SFU、多观众、15/30fps、系统音频、GPU 编码或完整公网端到端延迟。正式安装只能由当时安装 owner 串行执行。

## 旧 Node 兼容

Node 的桌面 status 仅在预览适配器就绪时返回 `previewSupported: true`。桌面客户端只在该布尔值明确为 true 时使用 500ms 只读预览；缺失或 false 时继续原有 2 秒 capture 路径。换主机或回读缺少能力的 status 会清除此能力，不以版本号或请求失败猜测支持情况。
