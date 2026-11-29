# Bot Studio 0.8.1 界面基线

风格名称：**macOS 原生式极简 UI**。界面基线版本为 **0.8.1**；0.8.2 扩展协作状态反馈，0.9.0 加入执行位置与连接控制，0.9.2 增加云端连接，继续沿用基线。0.9.2 原生界面集成包含后续确认的统一导航、原位改名与紧凑输入区。这是用户多轮调整后确认的产品方向；后续开发应延续这套布局、层级、色彩与交互，不重新套用另一套模板。

先完成当前页面的交互闭环，再逐步接入功能。新功能优先进入已有的设置分类、更多菜单、工作区标签或 Bot 配置展开区。

## 中性深色主题

深色模式使用炭黑、深灰和柔白形成页面、侧栏与面板的层级；不使用纯黑画布或蓝黑渐变。蓝色只承担品牌动作、键盘焦点、选中和主要提交，错误与成功继续使用独立的语义颜色。Bot 头像与 OB 标志保留各自的彩色和动效，主题层只改变承载表面、文字、边界和控件，不覆盖角色视觉。浅色模式继续沿用现有基线；深色模式需要同时检查聊天空状态、长文本、设置、工作区、弹窗、浏览器面板、滚动条和焦点状态。

## 实际界面参考

当前 0.9.2 的验收界面继承下面的 0.8.1 基线，并停用旧版黑色机器人。后续开发优先对照这组最新截图：

- [主脑聊天与彩色角色](docs/ui-baseline/0.9.2/chat.png) · [角色选择器](docs/ui-baseline/0.9.2/characters.png)
- [空间页](docs/ui-baseline/0.9.2/space.png) · [深色空间页](docs/ui-baseline/0.9.2/space-dark.png)
- [Bot 矩阵](docs/ui-baseline/0.9.2/matrix.png) · [全窗口设置](docs/ui-baseline/0.9.2/settings.png) · [更多菜单](docs/ui-baseline/0.9.2/menu.png)
- [0.9.2 实际包验收记录](docs/ui-baseline/0.9.2/verification.json) · [后续分支集成说明](docs/ui-integration-0.9.2.md)

以下截图来自已经打包验收的 Bot Studio 0.8.1（原 OpenBot 0.8.1）界面基线，作为后续界面调整的对照。使用六个隔离预览角色；最新聊天和矩阵截图包含明确用于排版验收的示例消息，不代表真实模型回复或执行进度。

- [聊天与统一导航](docs/ui-baseline/0.8.1/native-chat.png)
- [全窗口设置](docs/ui-baseline/0.8.1/native-settings.png)
- [空间与按需展开表单](docs/ui-baseline/0.8.1/native-space.png)
- [同尺寸 Bot 矩阵与独立对话](docs/ui-baseline/0.8.1/native-matrix.png)
- [直接点击头像选择动态角色](docs/ui-baseline/0.8.1/characters.png)
- [打开工作区后的紧凑布局](docs/ui-baseline/0.8.1/native-workspace.png)
- [Bot 配置](docs/ui-baseline/0.8.1/native-inspector.png)
- [创建弹窗](docs/ui-baseline/0.8.1/native-dialog.png)
- [空屏幕状态](docs/ui-baseline/0.8.1/native-screens.png)
- [本轮整套界面与实际包验收](docs/ui-baseline/0.8.1/native-workbench.json)
- [Bot 名称原位编辑](docs/ui-baseline/0.8.1/bot-names.png) · [窄窗口编辑](docs/ui-baseline/0.8.1/bot-name-editor.png) · [改名验收](docs/ui-baseline/0.8.1/bot-names.json)
- [矩阵底部输入区：单行居中与多行增高](docs/ui-baseline/0.8.1/composer-detail.png) · [实际包验收](docs/ui-baseline/0.8.1/composer.json)
- [完整的横向菜单](docs/ui-baseline/0.8.1/layout-menu.png)
- [上一轮布局与功能回归验收](docs/ui-baseline/0.8.1/layout-refinement.json)
- [矩阵与动态角色接入验收](docs/ui-baseline/0.8.1/matrix-refinement.json)
- [源码、安装包与验收记录](docs/ui-baseline/0.8.1/verification.json)

## 必须保留

- 聊天是主场景。启动时收起高级配置，工具调用细节默认隐藏，执行进度有独立开关；错误、审批与停止始终可达。
- 系统字体、清晰字号层级、充分留白与接近的中性色背景。蓝色用于品牌、主操作和选中状态；角色可以有自己的鲜明颜色。
- 普通模式的全局导航属于侧栏：底部是接入与设置；新建 Bot 在机器人标题旁，悬停或键盘聚焦时出现，触屏常显。顶部固定为当前 Bot、居中的聊天/空间/矩阵分段控件、工作区和更多。切换 Bot 或视图不改变这三组的位置。
- 聊天、空间、设置共用 780px 内容宽度基准；默认侧栏 232px，窄窗口相应收窄。主区域不足 580px 时顶部改为两行，文字不缩小。空间页使用顺序分组，说明位于标题下方，添加文件、技能、事件的表单按需展开。
- 次要操作使用轻文字或图标，减少重复卡片、描边、分割线和阴影。输入边界、键盘焦点、错误及危险确认保留清晰反馈。
- 设置使用独立的全窗口页面，左侧分类与搜索，右侧有限宽度的设置行。常规、模型接入、数据与同步分开，切换不丢未保存输入。
- 画布入口的产品定位是 **Bot 矩阵视图**：多个 Bot 同屏可见，每个占一个同样大小的小窗口，展示自己的形象、真实状态、工作画面与对话，底部保留独立输入。每个窗口的消息独立滚动；平移、缩放和拖动用于浏览与排列矩阵，不串改 Bot 的消息、草稿或工作屏幕。
- 辅助按钮在悬停或键盘聚焦时出现；触屏可直接发现。发送、停止、审批及正在接管时的交还入口持续可见。
- OB 是产品标志，门门是角色。32 个动态角色在侧栏、聊天、画布和桌面伙伴中同步。动作与表情反映真实状态，支持系统减少动态效果。
- 点击聊天顶部头像或矩阵内的角色即可更换形象，不离开当前对话、不清空草稿。选择器只展示 32 个彩色角色；旧版黑色小机器人停用，旧角色 ID 仅用于兼容已有数据，显示时映射到彩色角色。
- 每个 Bot 的名字都可自定义。侧栏、聊天顶部、矩阵标题的铅笔在悬停或键盘聚焦时出现，触屏常显；单击原位编辑，Enter 或点击别处保存，Esc 取消。名称去除首尾空格并保持 1–20 个字符；中文输入期间不提交。改名仅修改显示名称，保留 Bot ID、消息、草稿、任务、角色和权限；后台状态刷新不打断名称输入。
- 矩阵小窗使用统一的安静表面：空闲时展示完整角色，有消息时让出空间给独立滚动的对话，存在真实浏览器屏幕时才出现预览。底部输入固定，窗口保持同样尺寸。
- 矩阵底部单行输入高 48px，文字与 32px 发送按钮垂直居中；提示文字统一为“说点什么…”，避免重复名称占满输入区。多行时按内容增高，输入本体最多 120px 后独立滚动，清空后恢复紧凑高度。
- 矩阵的基准窗口为 312 × 360，间隔 24；整理排列与查看全部从左上方留出 24 像素开始，避免少量 Bot 悬在巨大空白中央。1440 × 940 的窗口应能以 100% 缩放展示六个 Bot。用户自己移动过的位置和未发送内容继续保留。
- 打开工作区后，以中央可用宽度调整头部与空间设置，名称与按钮不能重叠。工作区只保留一层标题与标签；模式开关在底部，标签支持左右方向键。空屏幕不展示控制归属和无效操作，失败、待审批与实际接管状态继续可见。
- Bot 名称与模型状态放在一起；主脑模式在“更多”与工作区内可达。菜单项目始终是完整的横向图标与文字，不能套用工具栏的图标专用宽度。普通工作面板宽 400，屏幕与办公室面板宽 520，任务关系图保持展开能力。
- 右侧“Bot 设置”默认只展示名称、形象与模型，低频项统一放在明确的“高级设置”按钮后。高级区收纳连接、执行内核与位置、工具权限、说话方式、生成参数、浏览器、消息渠道及删除操作；原有细项继续按需展开。展开状态按 Bot 在当前应用会话内独立保存，重启默认收起；它不改变 Bot 的已保存配置和权限。需要配置工具的任务入口可自动展开并定位到控件，避免把用户引向隐藏开关。
- 主脑模式、任务委派、独立屏幕、接管、权限审批、失败与重启恢复保持现有行为。视觉简化不能取消这些能力或掩盖状态。
- 停用 `orbit`、`sprout`、`pebble`、`wink`、`luma`、`nook`、`peek` 的旧版黑色 SVG，不再在选择器提供入口。它们分别显示为啵啵、芽芽、糯糯、团团、眠眠、方方、门门；主脑 `orbit` 显示为蓝色啵啵。已保存的 Bot ID、名称、头像 ID 和记忆保持兼容，产品 OB 标志不变。
- 贾维斯模式不常驻左侧 Bot 列表，主脑身份由聊天头部承载，伙伴、任务、屏幕和审计通过现有右侧工作区展开。设置、云连接与本机智能体仍从“更多”可达；退出模式恢复普通侧栏和原活动 Bot，不清空草稿或改变权限。Bot 数量不能冒充正在执行的任务数量。进度使用中性色；审批和错误保留可辨认的状态提示。
- 当前 Bot 有至少两个用户问题时，聊天阅读区左缘显示细刻度导航，悬停或聚焦预览对应问答，点击定位；当前项与悬停项加长，同文问题也各有独立位置。完整目录仍可展开供键盘和触屏浏览。历史阅读暂停自动跟随，新回复、进度或相同历史的节点快照不抢位置；“回到最新”和主动发送恢复跟随。阅读位置按 Bot 保留在当前应用会话内，返回聊天恢复，不写入历史或更改消息 ID。刻度及预览限定在可见聊天区域，不进入工作区或遮挡输入。
- “应用连接”复用全窗口设置的分类与搜索，默认显示有限的应用卡片。Telegram 进入当前主 Bot 的原渠道配置，状态以运行时和访问名单为准；微信 ClawBot、飞书仅显示实际自建接入条件与折叠指南。桌面目标与自建节点目标清楚区分，未接通的服务不显示已连接，也不强迫用户完成连接才使用应用。
- 空间页在空状态下只展示必要说明。文件、技能、事件与偏好编辑按需展开；浏览器限制与截图目录放进“浏览器说明”。记忆保存后可在折叠状态读到简短摘要。
- 云端连接使用轻量选项行，保留节点确认、权限与配置复制确认。极简不能移除执行边界或把原有远程节点替换成本地演示。

## 合入时怎样验收

1. 从包含本次 UI 集成的功能分支继续开发，检查最终页面而非只检查组件。
2. 通过实际入口点击：聊天 → 设置 → 返回，画布 → 单 Bot 聊天，委派 → 审批 → 结果，屏幕 → 接管 → 交还。验证独立草稿、取消与重启。
3. 检查浅色、深色、紧凑窗口、长文本、空状态、加载和失败；减少动态效果及键盘路径可用。
4. 构建实际 App，核对源码指纹，再从同一个 App 截图。预览数据与用户数据隔离，受控测试内容明确记录。
5. 当前页面闭环完成后再加功能；避免用新增的常驻按钮来展示后台能力。

整套界面的本地点击与截图命令：`OPENBOT_WORKBENCH_EVIDENCE=<输出目录> npm run test:workbench`；验收安装包时将 App 的绝对路径追加到命令后。该流程使用隔离数据，检查动态角色、矩阵、设置、工作区标签、键盘操作和跨页面草稿保留，不调用付费模型。

细节与已有验收命令见 [quiet-ui.md](docs/quiet-ui.md) 和 [ui-integration-0.8.1.md](docs/ui-integration-0.8.1.md)。本基线不表示功能已经达到 1.0.0 正式版。


## 0.9.3：顶部 Bot 头像与聊天导航位置

普通聊天的顶部头像条复用同一Bot选择路径，主Bot优先排列并使用更大头像，当前选中明确放大；可横向滚动，选中项保持可见，方向键移动焦点、Enter/Space打开会话。贾维斯只展示主脑，保留放大的主头像，不把执行Bot列表重新塞回日常入口。窄窗或工作区叠加时头像条折入第二行，原工作区和视图入口保持可达。

聊天记录刻度的位置在设置常规聊天区用一个左右下拉框选择并落盘。问答预览向聊天内部展开，完整问题目录按可见宽度夹紧，工作区变化不把控制盖住。运行快照保留本机阅读偏好与头像键盘焦点；新UI不改变权限/身份/记忆或发出任务。32个角色资源、原生配色和内联样式继续保留。

## 0.9.4：聊天记录刻度与预览动效

保持现有原生界面，只收敛聊天阅读导航。刻度组居中、去掉连接竖线，当前项清楚，指针附近三条按距离展开；左右镜像，长记录局部滚动，完整目录保留。主 Bot 头像与右工作区不改。

首次悬停停留70ms再展示，入场140ms、切换问题120ms连续跟随、退出80ms（110ms兜底）；无需常驻动画循环或新依赖。Esc/跳转/上下文切换立即取消，实际状态快照保持预览和焦点；不移动的鼠标不会因重建刻度打开新预览。系统减少动态效果时直接呈现内容，停止位移和刻度变形。预览按可见聊天边界避开工作区、输入框；键盘和完整目录不依赖动效。

## 0.9.6：Codex参考与贾维斯伙伴入口

本轮由用户指定1:1参考，按提供的434×612截图对齐可观察几何：2px竖线，6×2普通刻度、26×2当前刻度，10px行距、16px刻度偏移、约320px预览。预览按聊天边界内缩，保留左右镜像和键盘目录。原生Codex窗口读取被工具安全策略拒绝，因此不能将截图中蓝线来源、完整卡片宽度或动画时序称为运行态已证；本轮只声称可见几何重建。70ms意图、140/120/80ms过渡与取消/快照连续性沿现有实现，系统减少动态效果时直接显示。

普通聊天不重复显示伙伴头像条；仅贾维斯聊天顶部显示主脑与伙伴，主脑44px、伙伴26px（窄窗按既有层级收缩）。点伙伴打开工作区并保焦点，主脑对话保持；真正进入伙伴聊天沿既有工作区显式展开流程。

应用连接页是24项目录，24个独立离线Logo；三个已有入口保留，21个未实现连接器明确待接入。Logo来源/许可/哈希见app-logo-sources，品牌使用不表示账号已连。独立Logo和catalog脚本纳入固定UI保护集，禁止以同名文件静默换回泛用图标。


## 0.9.7：媒体导航颜色

在现有细刻度上编码类型：文字灰、视频红、图片蓝、音频紫。混合资料按视频/图片/音频固定顺序硬分色，不加大导航或增加常驻图例；类型在预览纯文字说明与可访问名称中表达，不只依赖颜色。当前/hover/focus保留类别颜色，以已有长度/焦点框区分位置。只读已持久化fileView与任务/明确@引用文件元数据，未知/文档仍为灰，不通过正文提词或普通链接判断媒体。媒体更新不进入历史锚点身份签名，因此不会因为新增产物而回到底部。


## 0.9.8：正在协作的 Bot

沿用原生工作台的 Operate 设计。侧栏头像右下角14px小头像表示真实任务伙伴，不代表聊天传输；多伙伴只显示优先伙伴及额外数量，完整名称和状态通过整行可访问名称与悬停提示表达。小头像被动、无独立焦点、不改变原行点击区。普通主头像32px；贾维斯顶部主44px/伙伴26px，窄窗保留层级。

聊天复用任务条，以来源头像→执行头像表达方向；排队、执行、等待授权、暂停有文字差异，不只依靠颜色。只有真实执行阶段有轻微传递动效；暂停、授权、quiet与reduced-motion静止。任务进入终态即移除，不保留幽灵协作。后台状态只更新头像叠层和既有任务状态，保留原位改名、IME与聊天输入焦点。没有新增面板、设置或持久消息。

用户追加方向与简洁偏好：右下角为向外派发目标，右上角为上游派发来源，箭头各自指向真实任务流向。同一伙伴双向任务分别保留状态，各方向独立计数，不用一个合并优先状态代替。显示偏好“显示头像旁的派发关系”在既有常规聊天设置中，默认开启；关闭同时收起两角头像及箭头，但任务执行、进度、审批与停止不受影响，偏好持久且远端状态推送不覆盖本机选择。


## 0.10.9：应用连接卡片收尾

延续原生两列应用目录，卡片最低高度136px、内边距12px、间隙10px，Logo30px底框/22px图像；标题、状态和描述紧凑，连接按钮或指南留在原操作区。680px以下单列并按内容增高，展开指南不裁切正文或压住操作，鼠标与键盘焦点保持。27个独立Logo与真实连接状态不变，不添加自动授权或账号入口。

审阅基线 `openbot-native-ui-20261020-apps-compact` 对应产品 `58b4b2ce1d347b2b19d46816fc6e1b5e319a4e92`，只改变原保护集的settings样式，其他83项与inline字节保持。源Electron实际点击、亮暗/980/640px截图经Luna复核；这是源码验收，未构建或安装App。installedSourceSha256仍为历史0.10.8安装来源，不代表本轮运行摘要。

## 0.10.12：English UI

English is a product language, not a second visual system. Keep the neutral charcoal surfaces, blue action color, compact two-column navigation, and the same Bot avatars in both locales. Translate authored interface labels, controls, empty states, status labels, accessible names, and native menu copy; preserve Bot names, personas, memories, chat messages, file names, and backend diagnostics exactly as stored or received.

Use short sentence-case labels so the existing rows and cards keep their rhythm. Settings remain grouped as label/value rows with a restrained description below each label. App connections retain the compact two-column cards and explicit availability labels (`Not connected`, `Planned`, `Requires app configuration`) instead of implying that an unconfigured connector is active. Modals keep one clear title, one short explanation, and a single primary action; long forms scroll inside the modal rather than expanding the page.

The English acceptance pass covers the chat empty state, New Bot dialog, General and App connections settings, light theme, Bot Board, Spaces dashboard and organization chart, Meetings, and the 980px window. Reference captures are kept in `work/native-mainline-evidence/20261020-english-ui/`; they use synthetic isolated Bots and contain no real account data. A CJK scan is expected to find no authored product labels in English surfaces; the one intentional Chinese message in the fixture demonstrates that user content is not rewritten.

## 0.10.13：深色角色身份配色

深色模式保留炭黑页面和现有动作蓝，把角色识别交给一组偏夜间的暖色语义变量。门门（Peek）与啵啵（Capsule）使用更明确的琥珀与金盏花色作为主脑和常用伙伴；橙色、珊瑚红、莓色承担果实与活泼角色；薄荷、鼠尾草和薰衣草保留 32 个身份之间的距离；云朵、眠眠和墨墨使用克制的冷色轮廓。眼白使用暖纸色，瞳孔和面部细线保持深色小点；墨墨改用较亮的石墨蓝灰轮廓，避免在深色面板上消失。

`renderer/openbot-avatar-theme.css` 只在 `prefers-color-scheme: dark` 下提供 `--ob-avatar-body-fill`、`--ob-avatar-detail-fill`、`--ob-avatar-shadow-fill`、`--ob-avatar-face-fill`、`--ob-avatar-face-ink`、`--ob-avatar-face-line`、`--ob-avatar-mouth-accent` 和 `--ob-avatar-cheek-fill`。两个 SVG 生成器保留原始颜色作为变量 fallback，并给主要形体、细节和面部绘制提供语义钩子；因此浅色像素、角色顺序、几何形状、动效、状态表达和旧头像 ID 映射继续不变。外层 `--ob-accent` 仍承载 Bot 保存的颜色，主题层不重写用户数据。

应用侧栏中的动态 OB 标志只在运行时深色品牌容器内使用琥珀填充并让黑色计数点落在暖色 counter 上；静态 SVG、应用图标和 Dock 导出继续使用原始蓝色。没有新增设置、滤镜、全局操作色或装饰性光晕。
