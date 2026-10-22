# 游戏空间 SVG 牌面（第二轮独立候选）

沿用 `codex/dsh-game-space-20261022`，只优化原游戏候选的本地素材与显示。没有合并主线、替换正式 App 或使用真实 OpenBot 资料。第一轮 `game-space-verification.json` 是历史回执；本轮以 `game-materials-verification.json` 为准。

## 素材与接入

`renderer/assets/game/` 共 96 份完整 SVG：万/筒/条各九种、东南西北中发白、绿色麻将牌背；52 张扑克牌、大小王及绿色扑克牌背；暗标拍卖会的六件门类藏品与第三个游戏图标。每种麻将牌面供四枚实体牌复用。全部由矢量路径、几何形状及内部渐变构成，没有嵌入位图、外部字体或脚本。麻将牌身、厚度和牌背本身也在 SVG 内，可以独立使用，无需 CSS 补牌身。

麻将图案复用 [FluffyStuff 的 CC0 作品](https://github.com/FluffyStuff/riichi-mahjong-tiles)，固定到 `26e127ba2117f45cdce5ea0225748cc0cfad3169`；原有透明图案叠加原创象牙色/绿色牌身，原纯色红背替换为原创绿色纹理背。牌身模板按本项目 MIT 许可。扑克牌面复用 [Adrian Kennard 的 CC0 SVG 作品](https://www.me.uk/cards/)，保留四花色、J/Q/K 人物和正常点数排布；小王为黑白图案，大王为彩色图案。扑克牌背替换为原创 MIT 绿色/象牙色粗纹样矢量，以便在原生牌桌尺寸识别；另有两个原创 MIT 游戏图标。未分发其 GPL 生成器源码。本轮使用已有许可明确的 SVG 与原创矢量层，没有调用 Image2 或将位图包装成 SVG。

暗标拍卖会的六件门类藏品（茶器、绸缎、瓷器、玉器、墨与砚、漆器）与 `icons/sealed-bid.svg` 均为本轮手写原创矢量，`viewBox 0 0 64 64`／`32 32`，只含路径与几何形状。藏品图在 28px（座位已得藏品）与 68px（桌面中央正在拍的藏品）两档识别，深浅主题共用同一份素材：图标底色由 `.obgs-lot` 的纸色底板提供，不依赖主题变量，因此深色牌桌上墨锭一类暗色藏品仍然可辨。

`openbot-game-art.js` 用规则引擎的公开牌名映射到固定本地路径。手牌、地主底牌、出牌、弃牌、吃碰杠、结算及回放共用同一映射。斗地主以选定 BOT 视角显示本方手牌，两名对手只显示公开数量及最多六枚示意牌背；麻将仍为公开观战。结算才展示其他剩余牌面，模型始终只收到本人手牌，种子与牌墙不传给 renderer 或模型。

## 可重现与验收

`scripts/import-game-art.py --mahjong <固定版本源码目录> --poker-zip <作者生成器输出zip>` 离线清理编辑器信息、拒绝外部资源和动态内容，再组合完整牌身。模板在 `scripts/game-art-templates/`。每份原图、成品、模板及扑克牌生成选项的摘要保留在素材 `manifest.json`，完整许可在 `LICENSES.md`。

- `npm run test:game-space`：原规则/DSH/隔离回归以及所有合法牌号、96 份素材完整性及无位图/字体占位检查。
- `npm run test:game-art-gallery`：Chromium 实际加载全部 96 份 SVG，生成总览并拒绝网络请求。
- `OPENBOT_GAME_EVIDENCE=<目录> npm run test:game-space-ui`：隔离原生 Electron 完整对局、停止、回放、模型回环、错误及正常重启。每次截图前检查所有牌面加载完成且没有合法牌的文字降级。
- `npm run check:ui-baseline` 与 `npm run test:ui-baseline`：保留原生界面保护并纳入素材摘要。

视觉验收仅覆盖本轮游戏空间及素材总览。U01–U08 按实际截图和操作记录，不能当成全 App 复验；原头像跳转等未新增操作不冒称已验证。模型验证仍使用隔离回环端点，不能证明真实供应商或模型对局质量。Mac 候选仅作隔离验收，未正式安装或发布。
