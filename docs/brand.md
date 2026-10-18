# OpenBot 产品标志

产品 Logo 使用用户选定的 **04「合字」**：圆润、连在一起的 O 与 B，品牌蓝 `#075BFF`。门门和其他伙伴仍是 Bot 角色，产品标志不使用角色形象。

`renderer/openbot-brand.js` 是唯一的矢量源。三个字腔使用透明镂空，没有字体依赖；同一轮廓用于侧栏、空状态、透明 Logo 和 macOS 图标。

- `renderer/assets/openbot-mark.svg`：蓝色透明标志。
- `renderer/assets/openbot-mark-white.svg`、`openbot-mark-ink.svg`：反白与深色单色版。
- `renderer/assets/openbot-mark.png`：透明 PNG。
- `renderer/assets/openbot-icon.svg`、`openbot-icon.png`：白色圆角底的应用图标。
- `build/icon.icns`：Finder / Dock 使用的多尺寸 macOS 图标。

执行 `bash scripts/make-icons.sh` 可重新导出。使用项目现有 Electron 渲染 SVG，再通过 macOS `sips` / `iconutil` 生成 ICNS，不依赖 Pillow 或系统字体。构建时自动重新生成，避免旧图标残留。

开发模式在应用就绪后设置 Dock 图标；安装包仍通过 ICNS 设置 Finder 图标。修改源码或导出资产不会自动更新已经安装的旧应用。
