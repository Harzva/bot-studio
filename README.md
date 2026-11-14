# Bot Studio Open Assets (`@openbot/dsh-skin-bot-studio`)

**Bot Studio 官方开源品牌与角色资产库 / DSH 插件包**

为了让 `Bot Studio.app` 桌面端保持轻量化（内置仅 **48 KB** 的 12 枚纯矢量 SVG），我们将完整品牌 Logo、五色方案、眨眼动稿与高清软陶/羊毛毡材质打包为独立的开源仓库与标准 `openbot.skin-pack/1` 插件包。

代码与清单采用 **MIT**，原创视觉品牌与角色资产采用 **CC-BY-4.0** —— 任何人都可以免费使用、二次创作与作为插件接入。

## 目录结构

- `brand-logos/`
  - `canonical/`：官方 BS 小蛇主标 SVG（苔绿 `#193F2A`、荧光青柠 `#DDF2A5`、纯白、深墨、`currentColor`）与 App 图标
  - `five-palettes/`：五色品牌延伸（moss / indigo / lilac / apricot / graphite SVG/PNG/羊毛毡/动作 GIF）
  - `wordmarks-and-eyes/`：`BotStudio` / `BStudio` 字标与眨眼动图
- `avatars/roles/`：三大职能角色（`studio-kb` 知识库蛇、`studio-support` 客服泡泡、`studio-acceptance` 验收折页）的矢量 SVG、8 种探索风格 PNG 与 GIF
- `avatars/letters/`：`B-O-T-S-T-U-D-I-O` 九字母家族
  - `vector/`：9 枚轻量矢量 SVG
  - `clay/`：9 枚 1254×1254 软陶 PNG + 可换色 SVG
  - `felt/`：9 枚 1254×1254 羊毛毡 PNG
- `avatars/materials/`：原有 45 伙伴 + 20 Agent 双材质资产索引（`materials-index.json`）与对照预览图
- `packs/`：可直接导入 Bot Studio「主题皮肤与桌宠工坊」的单文件插件包：
  - `packs/bot-studio-vector.skin.json`（轻量矢量包）
  - `packs/bot-studio-clay.skin.json`（软陶材质插件包）
  - `packs/bot-studio-felt.skin.json`（羊毛毡材质插件包）
- `licenses/`：完整保留第三方开源图标许可文件

## 在 Bot Studio 中以插件形式使用

1. 打开 **Bot Studio → 设置 → 插件 / 主题皮肤与桌宠工坊**（或点击左侧栏🎨按钮）；
2. 内置已默认预装轻量级 `Bot Studio 官方家族` 矢量系列；
3. 点击 **「📦 导入本地皮肤包」**，选择本仓库 `packs/bot-studio-clay.skin.json` 或 `packs/bot-studio-felt.skin.json`，即可离线即刻预览并启用高清软陶/羊毛毡材质皮肤。

## 校验与完整性

```bash
shasum -a 256 -c checksums.sha256
```
