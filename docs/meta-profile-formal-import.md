# 本机 Meta Profile 已正式导入 OpenBot

2026-10-22，正式入口 `/Users/mac/Applications/OpenBot.app` 已更新至 **0.12.5**，使用原用户资料普通启动。已通过原生文件选择器载入本机 Meta Profile、核对17个目录并执行初始化；正常退出归档、重新启动、再次导入同文件后，仍为同一个 profileId 和 application 摘要，没有重复资源。App 当前停在业务工作空间列表。

- **17个项目、17个目录绑定**。
- **6个新增业务空间 + 原个人空间 = 7个空间**。
- **保留7个原Bot，新增5个职责Bot，共12个Bot**；29个业务空间成员引用，不是29个新Bot。
- 新Bot为小程序交付、内容工厂、研究与记忆、平台运维、本机验收，均绑定已有 **DSH / deepseek-flash** 连接，工具默认关闭。原Bot的执行器和模型配置保持原样。

| 新业务空间 | 项目数 | 成员Bot数 |
|---|---:|---:|
| 商业应用 | 3 | 5 |
| 内容与业务工厂 | 2 | 5 |
| OpenBot 产品生态 | 4 | 4 |
| 智能体与研究 | 3 | 5 |
| 网站与基础设施 | 3 | 5 |
| 设备与交互 | 2 | 5 |

界面入口：**设置 → 数据与同步 → 工作空间 → 打开** 查看六个业务空间；**工程 → 扫描本机 → 导入 Meta Profile** 可再次载入文件并查看原回执；**工程 → 接入智能体历史** 可浏览支持的本机历史并建立带来源的OpenBot接续会话。

[可导入文件](/Users/mac/WorkBuddy/2026-10-18-01-38-45/research/meta-profile-20261022/formal-import/openbot-local-meta-profile.json) · [机器交付索引](/Users/mac/WorkBuddy/2026-10-18-01-38-45/research/meta-profile-20261022/formal-import/final-index.json) · [实际导入回读](/Users/mac/WorkBuddy/2026-10-18-01-38-45/research/meta-profile-20261022/formal-import/profile-import-verification.json) · [重启与重导回读](/Users/mac/WorkBuddy/2026-10-18-01-38-45/research/meta-profile-20261022/formal-import/after-restart-import-verification.json) · [正式窗口视觉回执](/Users/mac/WorkBuddy/2026-10-18-01-38-45/research/meta-profile-20261022/formal-import/formal-ui/visual-review.json)。项目与来源智能体的逐项证据仍见[原始盘点](/Users/mac/WorkBuddy/2026-10-18-01-38-45/research/meta-profile-20261022/REPORT.md)。

## 保留与边界

原7个Bot的全部业务字段、12条消息、记忆、config/node/supervision/task状态和旧数据库行已逐项比对保留。导入前的2份数据库、10表、130行与完整schema/主库字节先通过严格回读；导入后旧行仍存在，scope revision只允许随新增内容增加。RootBinding存储字段逐项相等，API附加的path/status分别核对；17个真实目录的文件系统身份最终再核验通过。UI选择及浏览器缓存可随正常使用改变。

17表示本轮审阅后的产品族/内容空间，不是全机项目穷尽数。新目录扫描触及20,000条目与单文件大小上限，覆盖不完整在界面保留。当前文件将先前审阅方案转换成严格导入schema并以真实本机目录重新验证；不冒称17项目全量由新一轮在线模型推理生成。早先真实DSH/Flash验收仅涵盖其独立小样本，包内模型交互使用受控回环夹具。

工厂项目已纳入目录与职责空间，但没有启动或迁移旧定时任务、公众号发布流程、工厂检查点。原智能体历史只读；继续聊创建OpenBot接续会话，不恢复原生智能体会话。没有批量搬运私人记忆或自动安装skills；原调研中的技能推荐仍是待选建议。

## 验证与产物

完整npm核心986/986；27组TAP共1793通过、0失败、2既有skip。发现/导入86项、UI基线62项通过。实际包4组47项（多源/发现22、真实17项目7、工程9、UI9），45张截图；37张包内图由native CXLuna复核，正式5张图另复核。真实17项目用例最终等待当前导入完成、可见渲染和退出归档；早期测试观察/清理竞态的证据保留，没有改产品来绕过。4组共8次正常退出，项目/长方案/UI组的退出归档分别核对。正式两次退出也均正常归档，无强制终止。

构建source `6c7b61d7d3fab05eb226c7354fa72776bd3a33e04d9c45c474f1f707a49d0f7d`；ASAR `548215122952d88d6e0292f6cae34cd4cd3a7b8d71165dec0d124ea600ba931d`；UI149/1inline `e26b40f853d1f898829341b7f8b060b8da2a5bd2bf310ec21de9bfcf6978a900`；完整App 76,147项与只读DMG一致，691依赖和既有签名通过。Mac arm64仍为ad-hoc签名，未公证；本次仅本地安装，未发布GitHub或云端。LaunchServices最终按去掉十六进制记录注记的精确路径核对：canonical 1、已停候选0；早期未规范化计数不当作精确注册数证据。

最终DMG：`/Volumes/酷狼/构建产物/OpenBot/releases/OpenBot-0.12.5-meta-profile-arm64.dmg`，SHA256 `c02bdbc9b96ce0ab38da59f3b0e90ceca8bc9c24c7f0a5d5314842451c1a5cbb`。酷狼UUID已核对；HFS构建小文件I/O与自有APFS镜像挂载失败后明确记录内置临时构建例外，最终DMG已按SHA归档。旧App、回滚原件与两份用户资料备份：`/Users/mac/Library/Application Support/OpenBot Backups/20261022135623857-meta-profile-import-8b45bdca`。完整安装/归档/原资料比对和失败尝试记录均在本目录。
