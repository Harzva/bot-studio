# Documentation theme decision

The site adopts the VitePress default documentation theme. Its existing sidebar, page outline, responsive navigation, code groups, copy button, local search and appearance controls remain the source of behavior.

The user's reference is DeepSeek's API documentation: reading comes first, with a left navigation column, an article column and an in-page outline. OpenBot uses the original OB ligature from `renderer/assets`, brand blue `#075BFF`, a white document background, neutral separators and the project's Chinese system-font stack. No landing-page hero, invented dashboard, marketing cards or decorative animation was added.

Only brand color and font variables extend the default CSS. This is an adoption of a maintained documentation layout, not a pixel-for-pixel recreation. The reference screenshots are retained outside the repository as research evidence and are not distributed with the site.

CX Luna was requested three times for a visual refinement/audit; each turn was rejected by model capacity before inspecting or editing. The parent completed content, semantic configuration and behavior checks. Exported screenshots are available for review; no pixel-level visual acceptance is claimed.


## 2026-10-20 public-site composition

The existing product home, tools page, isolated screenshot assets and product-only CSS are adopted from the already-public main commit e1690852703762ae68927c66466b64c5b05bdce7. Their layout and asset pixels are retained; this change updates capability copy and places the refreshed documentation overview at /guide/overview. Product, tools and documentation share the same VitePress source, navigation and project base. No new visual design or fresh pixel acceptance is claimed by this text-and-routing integration.


Bounded CX Luna review accepted the desktop product, documentation, API and dark views. The first mobile communication screenshot captured an in-progress sidebar transition; it was rejected as final evidence. The behavior fixture now waits for finite CSS animations to finish and verifies the sidebar is visually closed. Luna then accepted the final 390px communication page, network page and fully open navigation drawer; no product CSS or new layout was introduced to resolve that evidence issue. This acceptance covers the captured 1440px/390px states, not every viewport or the desktop App.

## 2026-10-21 interactive product preview

The established product home remains the visual authority. ProductExperience replaces only the first screenshot figure, preserving its original poster and adding a solid brand-blue activation control. Once opened, a restrained toolbar frames the actual current App renderer: there is no second hand-built imitation or copied reference-product UI. The App keeps its own typography, spacing, avatars and media-query theme. Site appearance propagates through iframe color-scheme; a minimum 760px App surface scrolls inside narrow mobile frames, with an explicit hint rather than presenting a scaled-down mobile App. Loading, timeout/retry, reset and collapse are part of the same frame. Reduced motion disables the loader animation. The disclosure remains visible in both poster and live states. Synthetic examples and absence of model/host access are product facts, not decorative status labels. Screenshots and independent final review are recorded in docs/web-product-preview-verification.json.

Independent CX Luna accepted the full desktop/mobile page, poster, live App, advanced settings, Board, dark/980 views and failure/recovery captures. The one observed toolbar/error mismatch was corrected and the frozen captures reaccepted. Section screenshots intentionally scroll beneath the sticky page header; full-page captures establish the unclipped hero layout. Actual interaction and horizontal scrolling were verified separately in browser tests, not inferred from screenshots. The capture review does not claim physical phone touch input or real model tasks.

## 2026-10-21 idle preview playback

The product home keeps the isolated App renderer as the source of truth for the interactive preview. Visitors can enter, reset, collapse and manually choose HarvisBrain, ScoutBot, DesignBot or Board; the role rail sends only fixed read-only scene controls and never fakes a cursor, input or model message.

Auto playback has an explicit “开启自动演示 / 关闭自动演示” control. It opens only after 20 seconds of real inactivity while the section is visible, then advances one fixed scene every 7 seconds. Trusted pointer, keyboard, wheel and touch input cancels the current automatic step; iframe focus, selection, menus, dialogs and edited state block playback. Collapsing the preview opts out of automatic reopening; returning to the visible page starts a fresh 20-second wait. Reduced-motion users default to playback off unless they explicitly save it on.

Loading, playing, paused, failed and preserved-edit states use visible text plus `aria-pressed`, focus rings and `data-demo-*` hooks. Messages are accepted only for the current iframe session, epoch and matching request id; an explicit reset creates a new session and never overwrites unfinished visitor work.

## 2026-10-21 closing companion field

The closing invitation retains its existing headline, supporting sentence and working quickstart link. Forty-eight canonical OB marks form loose, irregular arcs and edge runs around an open center on the existing brand-blue surface; tablet and phone layouts show thirty-four and twenty marks respectively. Their color comes from the App companion palette. The silhouette and black dot eyes come from the trusted build-time OpenBot mark; the artwork remains decorative, inert and hidden from assistive technology. The larger dots retain the canonical counter placement. One mark blinks at a time, and pupils follow a mouse or pen only inside this section; independent body drift gives the field a more lively rhythm without moving it as one wall or covering the copy. When a fine pointer enters the blue background, a 46px image of the real App brain avatar replaces the native cursor and connects to up to three nearest visible marks within a responsive 108–190px radius. Selection hysteresis prevents link churn; link paths avoid the headline, supporting copy and controls. Text, controls, touch and coarse pointers keep the native cursor. Pointer movement and deliberate taps can leave a brief pair of ripples, bounded to six concurrent ripples; the 54px outer ring expands from 0.8× to 1.14× and its inset ring to 1.4×, keeping both maximum radii within 31px so they show beyond the avatar without crossing text or controls.

The 0.1.9 density and motion pass uses 38 SVG viewBox units for the pupils' radius, up from 28. Gaze is capped at ±38 horizontal and ±16 vertical SVG units, preserving clearance inside the tighter upper B counter. A blink lasts 380ms, with about 60ms near-closed; the first begins after 0.9–1.4 seconds and subsequent blinks after 2.2–3.3 seconds. Each mark gently bobs by at most 4 CSS pixels and tilts by at most 3 degrees on an individually staggered 3.2–4.4 second cycle.

The local pause control uses the homepage ambient-motion preference shared with the delegation illustration. Only the `running` section state schedules blinks or gaze updates and enables the body drift. Pause, system reduced motion, hidden page, offscreen section and focus on the guide action stop all movement and clear gaze, cursor, links, ripples and their timers; the visible motion toggle stays live while focused so keyboard and pointer users can resume it directly. The visual field remains as a complete static composition, while copy and guide action remain readable and keyboard-accessible. The section cleans up its timers, animation frames, resize observer and scoped pointer handlers on unmount.

## 2026-10-21：网站产品首页

网站首页使用独立的消费级产品叙事，不改变上文定义的原生桌面应用基线。完整页面方向、页面次序、可支持的产品承诺与首屏任务见 [产品首页 surface brief](product-home.surface.md)。首页保留 OB 标志与品牌蓝，在 VitePress 浅色/深色主题中使用一致的中性承载表面；独立导航和页脚服务于产品介绍，开发者文档仍由其原有页面承载。

首屏展示主张、短说明、开始指南和真实应用界面。界面预览可以交互，但示例资料为合成内容，不会调用模型或连接访问者的本机。协作关系图使用现有主脑和两位伙伴头像；工作屏幕按查看、接管、交还说明；模型与设备章节只陈述当前指南能够支持的选项。保留 MIT 开源与预览阶段的简短说明，不用版本墙、虚构下载入口、厂商 Logo 或无依据能力承诺。

## 2026-10-21：产品首页动态协作示意

协作区使用构建时从 App 角色目录导出的十个真实头像。两组各五个角色以 40 秒、相反方向的原生 CSS 轨道移动；轨道只重复内容以连接循环，重复组设为 `aria-hidden` 与 `inert`。卡片名称和职责是页面示例，不代表预装 Bot 或该动画正在执行任务。下方的可见阶段依次为 `dispatch`、`working`、`summary`，用同一组现有主脑与伙伴说明分派、并行处理和汇总。

首页动态控制使用独立的 `openbot-landing-ambient-motion` 本地偏好（`on` / `off`），不与真实 App 预览的自动播放设置混用。可见时才运行；文档隐藏、离开视口、角色轨道 hover 或键盘聚焦时暂停，离开后按偏好恢复。系统减少动态设置优先使用完整可读的静态折行布局，并停止工作阶段计时器；用户切换该系统设置后再按媒体状态恢复。状态由 `IntersectionObserver`、页面可见性和一个约 14.4 秒的 Vue 阶段计时器维护，不使用逐帧 JavaScript 或外部动效依赖。
