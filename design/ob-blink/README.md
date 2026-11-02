# OpenBot OB 眨眼

这是 OpenBot 产品标志的一个小型动效预览。它沿用现有的 OB 连字轮廓与品牌蓝 `#075BFF`，仅在运行时给 B 的上下两个透明内腔加上两颗很小的实心黑点。

## 运行与验收

直接打开 `preview.html` 即可离线查看。页面没有网络请求、账号、第三方资产或外部字体，包含：

- 实时产品标志：默认开眼，约数秒轻眨一次，偶尔双眨；
- 浅色和深色表面切换；
- 32 / 24 / 16 px 的开眼、闭眼对照；
- `ob-blink.gif` 是一段只展示自有 OB 标志的短动效，便于分享评审；
- 系统 `prefers-reduced-motion` 时保持开眼并停止调度。

生产接入由 `renderer/openbot-brand.js` 提供可选的运行时黑点组，`renderer/openbot-icons.js` 只给 `.brand .logo` 传入启用标记；`renderer/openbot-brand-motion.js` 负责可见性、页面后台、窗口失焦和减少动效的生命周期，`renderer/openbot-brand-motion.css` 只控制黑点的短暂闭合。深色表面仅为 B 内腔提供静止白底，视觉主体仍然只有黑点。

## 边界

`svg(variant, false)` 与 `iconSvg()` 仍然生成原始静态资产，脚本不会把闭眼帧烘焙进 SVG、PNG、Dock 或 ICNS。提示空态的 `.hint-mark`、32 Bot 角色头像、主脑头像、权限与任务状态也不启用这层动效。

黑点与内腔底色是独立的原生 SVG 几何，未复制第三方登录页的方块、眼睛资产或代码。
