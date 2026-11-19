# 游戏插件市场：独立集成候选

本候选从正式原生主线 ee80c1b61476ea7571cdc30bd9696fa9d81a9b98 建立独立副本。只在此副本新增“市场 → 游戏”，未修改其他 Agent 工程、正式 App、真实用户资料或云端服务；没有创建公开仓库或发布游戏。

## 已收集的游戏

| 游戏 | 人数 | 源工程 |
| --- | --- | --- |
| 斗地主 | 3 | native-game-space |
| 麻将 | 4 | native-game-space |
| 暗标拍卖会 | 2–6 | native-game-space |
| 驿路通商 | 3–5 | native-caravan-space |
| 灯塔守夜 | 3–6 | native-game-quire |
| 铁道计划 | 2–4 | native-game-rails |
| 魔塔·救公主 | 1 | native-game-space/plugins/magic-tower |

扫描范围为本工作区内带 game.json 的游戏工程；重复的基础游戏按 gameId 去重，使用 native-game-space 版本。来源含未提交产物，故将每个采用的源文件独立快照并记录 SHA-256，不把源目录 WIP 整树合并。完整清单：vendor/game-market/sources/inventory.json；每包 provenance.json 与 FILES.json 记录原始文件和包内文件摘要。

## 用户流程与本机存储

市场的“游戏”分类显示人数、版本、下载大小与预计安装大小。点击“下载到本机”后由主进程按目录固定的包名、版本、字节数和 SHA-256 校验，复用已有 installLocalDshBundle 准入；不运行 npm 生命周期或插件入口。已安装游戏显示实际文件字节数，可单独卸载。

本机资料结构：

```text
<OpenBot userData>/game-market/
  installed.json          # 安装身份与回执
  downloads/<sha256>.tgz  # 下载缓存
  artifacts/<uuid>/      # 已校验、只读封存的插件文件和准入回执
  history.json            # 独立的规则试玩种子、动作日志与结果
```

显示的本机占用包含游戏包缓存、安装文件及准入回执的文件字节，不是文件系统分配块数；不含应用通用依赖、历史和索引。卸载前停止该游戏的试玩；卸载清除该包缓存及安装目录，保留历史。每次新加载/执行命令前核对插件摘要；发现篡改显示文件损坏并拒绝加载。

## 插件与运行边界

七款游戏分别生成 @openbot-games/<gameId>@0.1.0 的独立 tgz，包含纯规则、薄适配器、素材、描述、MIT/第三方许可与真实 DSH game_play 入口。适配器统一 start、legalActions、apply、observe、choose，保留原游戏的合法动作与结果；魔塔支持单人，不以 3/4 人写死游戏选择。

“规则试玩”是明确的执行操作：仅运行所安装游戏的本机规则基准，不调用模型，不伪造成模型或用户排行榜成绩。公共观察仍由各规则引擎投影。自动试玩每 20 步及结束/停止时保存动作日志；异常退出最多丢失尚未落盘的一段试玩步骤，不宣称逐动作强事务。

统一市场提供目录、获取、完整性、卸载和规则试玩；各 Agent 原有的专用牌桌、模型策略控制器、真人云对战及完整 Benchmark 排行尚未全部迁入此候选。原有牌桌源码没有被覆盖。魔塔包额外保留其独立 Canvas UI，其他游戏的统一预览使用宿主规则视图。

封存文件、工具白名单与摘要校验不构成操作系统沙箱；当前为受信 Node 插件代码。下载安装不自动授予其他 BOT、账号、网络、屏幕或私人记忆权限。

## 独立开源与在线发布

主程序携带目录、图标和安装器。八款 `0.1.1` 发行包位于 `plugins/game-market/packages`，独立进入 GitHub Release。包内保留规则、图像、许可和源文件摘要，发行元数据已移除工作目录。线上按钮使用固定 Release 标签，允许 GitHub 的发行资产域名重定向，流式校验字节数和 SHA-256。线上资产尚未发布，候选可从文件安装这八款固定发行包。

「从文件安装」打开主进程的文件选择器。下载和所选文件走同一固定目录和 DSH 准入。桌面更新后，已经安装的 `0.1.0` 游戏按原回执继续试玩和写入原规则版本。卸载保留已有试玩记录。

## 验证和启动

测试依赖从现有 OpenBot 安装的开发依赖读取，只写本候选资料和独立证据目录；没有在参考工程安装依赖。

```sh
NODE_PATH=<正式源码>/node_modules GAME_MARKET_EVIDENCE=<本轮证据绝对目录> node --test test/game-market.test.js test/game-market-dsh.test.js
GAME_MARKET_EVIDENCE=<本轮UI证据绝对目录> node test/game-market-ui.e2e.cjs
GAME_MARKET_LEGACY_CATALOG=<隔离的0.1.0目录及packages绝对路径> node --test test/game-market-legacy-migration.check.cjs
```

独立市场组件预览（真实游戏市场服务，其他市场分类使用空夹具）：

```sh
OPENBOT_REFERENCE_ROOT=<现有OpenBot源码绝对路径> OPENBOT_GAME_LAB_HOME=<独立资料绝对路径> <Electron可执行文件> scripts/game-market-lab.cjs
```

独立 UI 测试覆盖取消文件选择、八款安装与规则试玩、重启保留、卸载后历史持久化及窄窗。独立组件使用受控下载夹具，完整应用模式走本机文件选择器。真实公网分发与正式包分别验收。
