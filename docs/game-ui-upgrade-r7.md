# 游戏 UI r7 独立候选

本候选来源为 native-game-space 的 `2f126201aab815a7c265b2f710bb0691e3a68f25`，在独立 Git 仓库的 `codex/game-ui-upgrade-native` 分支完成。功能增量提交 `754699965460045bb83ecf9a47d391d19f140f23`。没有替换正式 OpenBot.app、真实用户 home 或其他 owner 的源码。

## 改动范围

四个产品文件：`renderer/openbot-game-space.{js,css}`、`renderer/openbot-game-benchmark.{js,css}`；回归入口：`test/game-space.e2e.js`。

沿用 DESIGN.md 与 U01–U08：空间/牌桌/身份搜索、游戏与状态筛选、空结果恢复、Bot 选择器数量反馈、中文组合输入与焦点保留；斗地主结算优先与左/右/中下座位；麻将真实牌面及 BOT 观战提示；拍卖五座窄窗布局；排行榜头像与信息层级、明暗/英文/减少动态。游戏规则、注册表、IPC 和统计口径未修改。

## 验收与来源

会话根目录（`native/` 的上一级）的 `research/native-ui/final/source-r5/verification.json`：真实源码 Electron，26 项检查、28 张截图，错误为空；私有临时 home，真实 IPC/DSH 插件。三次模型请求使用本地受控协议端点，并非真实服务商模型或胜率 Benchmark。游戏引擎 34 项、排行榜专项 3 项已通过；最终 UI 守卫及其 77 项测试通过，回执在 `research/native-baseline-after.log` 与 `research/native-baseline-tests.log`。

最终产品指纹在 UI 守卫更新前为 `b668f058d3b2749b9d777269391adaf5594a2b1f6f2c54c28e5146912c530d8b`，更新后为 `3801ed804116ed77d0122b3e697fd12df8afb54d5cb759216d3b558f093c3a5e`。守卫更新只调整基线 ID、四个已审阅文件摘要及 uiSourceCommit，仍保护 253 个文件与 1 个 inline style。`research/native-ui/final/tested-source-fingerprint.json` 保留测试时每个文件的摘要；与 frozen-source-fingerprint.json 对比，产品指纹内唯一变化是 renderer/ui-baseline.json，四个渲染文件未变。

独立 CXLuna 复核真实 Electron r4 的四张关键图，未见 P1/P2 阻断；r4 最后一项因测试选择器匹配两个 tab 失败，r5 修正选择器并全部通过，产品 renderer 未变。其他失败轮次也保留，不计入通过数。中文输入通过组合事件/刷新/焦点断言，不宣称测试过所有系统输入法。

## 给统一集成的说明

- 只按功能增量接入上述四个 renderer 文件；保留七游戏基线新增的渲染分派、注册表及房间录制 hook，不整树复制旧源码。
- 本候选是三个现有游戏（斗地主、麻将、密封拍卖）的界面升级；后续新增四个游戏必须在组合树单独复核。云端三模式拍卖界面由独立 cloud 仓库提供，已发布 r7。
- 测试从 `OpenBotGameSpace.open()` 公开入口进入，避开壳层“更多”菜单的可见性竞态。正式主窗菜单入口和组合包仍需统一集成验收，不能把本回执当作完整主窗入口或打包交付证明。
- 此轮没有 App/DMG 构建及安装回执。描述文件的 installedSourceSha256 与 kernelSourceCommit 是继承的历史来源，未冒充本轮正式安装。最终组合必须重新核对 protected files、UI 基线、源码摘要、实际包及运行实例。
- 完成组合后再检验三个游戏的创建/暂停/结算/回放、私密视角、排行榜、窄窗、输入及正常退出重启；不得删减守卫保护集合来消除合流差异。
