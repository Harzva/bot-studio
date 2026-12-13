# Bot Studio 核心与可选插件

## 模块职责

| 模块 | 职责 |
| --- | --- |
| 桌面壳 | Electron 窗口、IPC 调用方检查、原生文件选择器、配置和资料库生命周期 |
| 工作区与会话 | Bot、任务、会话执行时间轴、工程文件、Vault 和 Profile 的原有入口与权限 |
| 执行器与共享服务 | Bot 独立队列、动作回执、上下文预算、存储事务、分享落地页及协议适配 |
| 市场与插件宿主 | 目录、按需下载、固定包校验、已安装状态。签名桌面插件沿用审核和启用流程 |
| 可选发行资产 | `plugins/game-market` 的游戏试玩包和 `plugins/skin-materials` 的头像素材数据包 |

插件市场的 IPC 接线位于 `src/optional-market-desktop.js`。网络读流和发布校验由 `src/plugin-asset-transport.js` 统一，本地选中文件走 `src/plugin-pinned-file.js`。软件包只需目录、校验值、入口和原有核心服务。统一工作区的会话执行投影位于 `renderer/openbot-session-execution-view.js`，节点状态合并位于 `renderer/openbot-node-execution-state.js`。

## 独立发行的十项

- 游戏市场可分别安装斗地主、麻将、暗标拍卖、驿路通商、灯塔守夜、铁道计划、魔塔、祖玛的规则试玩包。原生游戏空间和游客房间由原规则服务提供。已有 0.1.0 安装保留原包和试玩历史，0.1.1 所列规则与游戏素材内容相同。
- 皮肤工坊可分别安装软陶、羊毛毡。已有 Bot 的头像选择在材质缺失时回退矢量渲染。安装恢复材质，卸载保留所选值。像素及默认矢量随核心提供。

下载和「从文件安装」选择同一版本。游戏按包摘要、身份和封存摘要校验，材质仅包含规定尺寸的 WebP 图像。取消只关闭选择器。游戏重装启用新的封存包并保留试玩记录，旧损坏目录由原有资料目录保留。

## 发行资产准备

从同一源码候选执行以下命令，目标目录须为新目录。

```sh
node scripts/prepare-bot-studio-plugin-release.js /path/to/new/assets
cd /path/to/new/assets
shasum -a 256 -c SHA256SUMS.txt
```

目录输出八个 `.tgz`、两个 `.json.gz`、校验清单和随附许可。市场运行时读取同一标签和校验值。专用 GitHub 资产仓库可只存发布说明及这些资产。完成发布后的匿名下载回读应逐个比对大小和 SHA-256。用户在离线或链接暂不可用时可以直接导入这些资产。
