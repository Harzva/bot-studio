import { fileURLToPath } from 'node:url'
import { createMarkdownRenderer } from 'vitepress'

const posts = [
  {
    id: 'sidebar-history', category: '交互演进',
    title: '侧边栏简史：从静态文件树、Agent 任务流，到持久陪伴的 Bot 名册',
    subtitle: '回望 1969–2026 编程与编辑软件演进，看那条 260 像素宽的侧边栏如何重写人机契约。',
    cover: 'real-jarvis-workspace',
    caption: 'BotStudio 真实桌面工作台：最左 App Rail 导轨、顶部视角切换、右栏 5 签与极简单框输入区。',
    date: '2026-12-03',
    markdown: `# 侧边栏简史：从静态文件树、Agent 任务流，到持久陪伴的 Bot 名册

每个时代，都有属于它的人机交互界面。如果我们把过去五十多年的编程与创作软件拉成一条长镜头，你会发现一个耐人寻味的线索：主编辑区里的代码字符几乎没怎么变，真正发生剧烈地质运动的，是屏幕边缘那条 **260 像素宽的侧边栏（Sidebar）**。

### 一、没有侧边栏的年代：人脑就是唯一的导航仪（1969–1976）

1969 年 Unix 在贝尔实验室诞生，随后 \`ed\`（1971）、\`vi\`（1976）与 \`Emacs\`（1976）奠定了终端编辑的基石。在电传打字机与早期 CRT 终端上，屏幕上没有目录树，也没有状态抽屉。当前打开的是哪个文件、处于命令模式还是插入模式，全部需要工程师在自己大脑记忆里构建索引。

### 二、可视化 UI 与静态文件树：软件第一次看见了“工程”（1983–2016）

从 1983 年的 \`Turbo Pascal 1.0\`，到 2001 年引入深度语法树重构的 \`IntelliJ IDEA\` 与 \`Eclipse\`，再到 2015 年的 \`VS Code\` 与 2016 年解耦语言智能的 \`LSP\`，图形界面彻底普及了**左侧静态文件树**。但那棵文件树本质上依然是被动的容器——你不点开它，代码永远不会自己生长。

### 三、从问答框到 Agent 任务流：侧边栏第一次“活”了过来（2021–2025）

2021 年 \`GitHub Copilot\` 带来行内补全，2023 年 \`Cursor\` 将 AI Chat 嵌进右侧栏；2024–2025 年，随着 \`MCP\` 开源与 \`Claude Code\`、\`Codex\` 崛起，侧边栏的主角第一次从静态文件变成了并发奔跑的 **Agent 任务卡片**。

### 四、为什么任务流之后，必然是 Bot 名册与 Agent OS？（2026–）

当人们同时跑起十几个 Agent 任务时，新的疲惫感出现了：**“任务（Task）”是一次性的耗材**，窗口一关，架构红线与视觉默契便烟消云散。这正是 2026 年从 \`OpenClaw\`、\`Grokbot\` 到 **BotStudio** 共同迈向持久 **Bot 范式**的根本原因：Task 是瞬时的动词，而 Bot 是持久托管文件、工程、人物绘画与长期上下文的名词。`
  },
  {
    id: 'why-bot-substrate', category: '底层架构',
    title: '为什么 Bot 比 Agent Task 更底层？——论文件、工程、人物绘画与上下文的人格化托管',
    subtitle: '深入拆解 Grokbot、OpenClaw 与 BotStudio 背后的设计共识：功能性角色才是最契合人类直觉的底层抽象。',
    cover: 'real-swarm-collab',
    caption: '真实多智能体协作视图：每个专职 Bot 拥有独立职责、只读/写入权限边界与长期上下文记忆。',
    date: '2026-12-03',
    markdown: `# 为什么 Bot 比 Agent Task 更底层？——论文件、工程、人物绘画与上下文的人格化托管

在讨论 AI 软件形态时，很多人习惯把 **Bot** 看作聊天软件里的趣味头像，认为 **Agent Task** 才是更硬核的概念。但在构建 **BotStudio** 的过程中，我们得出了恰恰相反的结论：**在人机协作的架构栈里，Bot 比单次 Agent Task 更底层。**

### 一、Bot 的本质：四类核心资产的“常驻托管人”

借鉴 2026 年如 \`Grokbot\` 般给每个 Bot 配齐独立职责与电脑的范式，BotStudio 将 Bot 沉淀为四类资产的持久底座：

1. **管理文件（File Stewardship）**：长期驻守在明确授权的目录边界内，清晰区分构建产物与受保护归档。
2. **管理工程（Project Continuity）**：绑定最契合该岗位的执行引擎（Claude Code / Codex / Antigravity），持续追踪测试与版本健康度。
3. **管理人物绘画与视觉资产（Character & Art Consistency）**：专职原画 Bot 常驻持有角色三视图、配色令牌与材质规范，随叫随画不走样。
4. **管理上下文（Context & Vault Curation）**：通过物理隔离的 Vault 与消息级 FTS5 索引，将历史对话沉淀为可随时引用接力的结构化记忆。

### 二、回归人类最自然的协作心智

在现实团队里，你不会每次发消息前都把公司代码库和品牌手册重新塞给同事一遍——你只需要知道“工程找主程，画风找主美，运维找哨兵”。**Bot 就是把冰冷的目录、模型路由与记忆库，封装成一个值得长期托付的伙伴。**`
  },
  {
    id: 'botstudio-agent-os', category: '交互演进',
    title: '从 OpenBot 到 BotStudio 1.0.36：我们如何把桌面工作台织成一张 Agent OS 之网',
    subtitle: '复盘 Harzva/bot-studio 的真实演进之路：多引擎协同、四级权限网格、多浏览器工作屏与 SHA-256 交付留痕。',
    cover: 'brand-9letters-materials',
    caption: 'BotStudio 品牌九字母（双镜、镜头、工具、曲线、灯塔、收纳、折页、信标、轨道）三材质进化体系。',
    date: '2026-12-03',
    markdown: `# 从 OpenBot 到 BotStudio 1.0.36：我们如何把桌面工作台织成一张 Agent OS 之网

翻看 \`Harzva/bot-studio\` 的提交年轮，你会看到一条从早期 \`OpenBot 0.0.2\` 单点原型，一步步生长为 \`BotStudio 1.0.36\` 网状操作系统的清晰轨迹。

### 支撑这张“网”的四根工程支柱

1. **多伙伴异构编排与跨对话接力**：原生打通 \`Claude Code\`、\`Codex\`（原生续接与额度透视）、\`Antigravity botd\` 桌面桥与 \`Mika\` 手机节点，主脑在后台调度专职伙伴分工互查。
2. **多浏览器独立工作屏幕（Preview / Takeover / Handback）**：每个 Bot 拥有独立 Chromium 分区，实时预览、一键人工接管、完成后平滑交还。
3. **2×2 四级执行权限网格与零额度健康中心**：从「请求确认」到「Harvis 主脑授权」、「完全授权」精细可控，零 Token 诊断本机与外部通道波动。
4. **有记录的可信交付（SHA-256 已核验卡片）**：每轮产出自动收敛为可折叠交付核验卡，一键固定至右侧 \`dsh.fish\` 协同工作台或存为 SOP。

每个时代都有属于它的操作系统。DOS 与 Unix 调度命令行进程，Windows 与 macOS 调度图形窗口，而 **BotStudio** 正在调度的，是由真人、专职 Bot 与跨端节点织就的创造力之网。`
  },
  {
    id: 'art-consistency-bot', category: '视觉与工程实践',
    title: '为什么你的 AI 原画总“画风漂移”？——用专职原画 Bot、九字母三材质与动态皮肤管线守住角色一致性',
    subtitle: '当创作进入多角色、多材质的工业化阶段，如何用 Bot 托管角色设定集、色彩令牌与主题包一键导入。',
    cover: 'real-skin-market',
    caption: 'BotStudio「主题皮肤与桌宠工坊」真机暗色界面：支持矢量、软陶、羊毛毡三材质与五色方案自由切换。',
    date: '2026-12-03',
    markdown: `# 为什么你的 AI 原画总“画风漂移”？——用专职原画 Bot、九字母三材质与动态皮肤管线守住角色一致性

传统生图把每次出图当成孤立抽卡，稍换一个对话框，三花猫的毛色、线条粗细和神态就全变了。在 **BotStudio** 中，我们把人物绘画与视觉资产管理交给了常驻的专职原画 Bot。

### 一、OpCat 家族与 4 大工艺材质包的工业化资产库

我们在 BotStudio 中建立了标准化动态皮肤与桌宠工坊：覆盖 **15 位固定伙伴角色**（喵码、大橘、黑客猫、三花等）以及 **BOT STUDIO 九字母品牌家族**，提供矢量、软陶、羊毛毡等多材质与品牌五色自由切换，并通过 \`<logoId>--<skinId>.svg\` 与 \`master-manifest.json\` 支持一键导入本地皮肤包与召唤桌面宠物。

### 二、视觉创意与工程纪律在同一工作台闭环

当原画 Bot 输出新皮肤后，工程管家 Bot 会自动接手检查暗色模式对比度、视口比例与 Chrome 离屏动画暂停守卫，让创意资产直接达到生产级可用标准。`
  },
  {
    id: 'multiscreen-trust-governance', category: '底层架构',
    title: '当 AI 开始替你操作浏览器与电脑：多工作屏接管、四级权限网格与 SHA-256 交付留痕设计',
    subtitle: '自主性不等于失控。详解 BotStudio 如何在高自由度自动化与人类绝对掌控权之间建立优雅的工程边界。',
    cover: 'real-worktree-approval',
    caption: 'BotStudio 真实工程工作树与审批门禁界面：让每次高权限变更清晰可见、随时可回退。',
    date: '2026-12-03',
    markdown: `# 当 AI 开始替你操作浏览器与电脑：多工作屏接管、四级权限网格与 SHA-256 交付留痕设计

智能体长出“手和脚”后，用户最真实的焦虑是失控。BotStudio 坚持：**高阶自主权必须配齐可见、可接管、可核验的三重护栏。**

### 一、独立 Chromium 分区与人工接管（Takeover / Handback）

每个 Bot 在各自物理隔离的浏览器分区中运行，你可以随时预览画面；遇到扫码登录或页面精调，一键接管鼠标键盘，完成后交还控制权继续巡航。

### 二、2×2 四级权限网格与 SHA-256 交付卡

提供「1 · 请求确认」「2 · Auto 智能授权」「3 · Harvis 主脑授权」「4 · 完全授权」四档粒度；每轮产出收敛为带 \`SHA-256 已核验\` 标记的交付记录卡，彻底告别“嘴上说改好了、实际没落盘”的幻觉。`
  },
  {
    id: 'multi-engine-mesh-os', category: '视觉与工程实践',
    title: '打破单模型孤岛：让 Claude Code、Codex、Antigravity 与 Mika 手机端协同织网',
    subtitle: '没有一个引擎能在所有维度永远第一。BotStudio 如何用统一协议桥、原生会话续接与零额度健康中心连接异构智能体。',
    cover: 'real-executor-switch',
    caption: 'BotStudio 执行器切换与多路径容错诊断面板真机实拍：主通道异常时提供三套无阻塞恢复方案。',
    date: '2026-12-03',
    markdown: `# 打破单模型孤岛：让 Claude Code、Codex、Antigravity 与 Mika 手机端协同织网

2026 年的开发者与创作者早已告别“只用一家模型走天下”：重构用 \`Claude Code\`，高吞吐并行用 \`Codex\`，跨工具流用 \`Antigravity\`，手机端回归用 \`Mika\`。

### 一、原生互联而非粗暴替代

BotStudio 1.0.36 作为桌面神经中枢，原生打通 Codex 会话续接与额度透视、Antigravity \`botd\` 桌面桥与 ACP 活动流、Mika 无线私网回调与串/并行手机任务队列，以及 2026-12-03 最新上线的 **Magpie 模型供应商路由器**。

### 二、以完成任务为核心的多方案容错

当任意通道遇 401 或额度告急时，执行器诊断面板会立即给出三套可执行替代路径（重登恢复 / 改派同目录健康伙伴 / 切换本机其他已登录账号），彻底消除中断卡死。`
  },
  {
    id: 'bot-as-anything', category: '底层架构',
    title: 'Bot as Anything 协议抽象：当桌面上的每个 Bot 都能变身 Subagent、Chat API、MCP 与 Tool',
    subtitle: '剖析 BotStudio 1.0.35–1.0.36 最具突破性的协议抽象：一次配置伙伴，五种形态无缝融入任意外部工具链。',
    cover: 'real-bot-as-anything-mcp',
    caption: 'BotStudio 2026-12-01 实机「设置 → 应用连接 → Bot as Anything」：五类对外协议形态一目了然。',
    date: '2026-12-03',
    markdown: `# Bot as Anything 协议抽象：当桌面上的每个 Bot 都能变身 Subagent、Chat API、MCP 与 Tool

很多桌面 AI 应用一旦做大就会变成封闭孤岛。在 **BotStudio 1.0.35–1.0.36** 中，我们推出了 **Bot as Anything** 协议抽象——让桌面上每一个常驻 Bot 按需化身为五种标准形态，渗透进你现有的全部软件生态：

### 一、五种对外化身，覆盖 14 个高频真实场景

1. **Subagent · 子智能体委派**：通过本机 \`openbot-mcp\` 派单桥接入 \`Codex\`、\`Gemini CLI\` 与 \`Antigravity\`，外部终端按名称查找 Bot，派单后凭原请求 ID 实时追踪进度与回执。
2. **Chat API · 聊天与消息**：一键兼容 OpenAI \`/v1/chat/completions\` 与 SSE 流式响应，直连 \`Chatbox\`、\`Cherry Studio\`、飞书与微信，同时附带独立的每分钟限流与日配额账本。
3. **Agent API · 任务与分享**：支持好友调用、朋友订阅与工单自动化，将复杂的多步骤专职 Bot 封装为可复用的异步服务。
4. **MCP · 客户端接入（Streamable HTTP + MCP Apps UI）**：不仅向远程 MCP 客户端提供标准任务工具，更通过本机 stdio 桥输出自带交互界面的 \`ui://openbot/task-status\` 与 \`ui://openbot/bot-directory\` 卡片，内置 **4 套可切换展示皮肤**（\`studio\` / \`kimi\` / \`rail\` / \`terminal\`）与 \`3×10\` 实时工具轨迹呼吸点阵。
5. **Tool · 工具直调**：以最细粒度工具开放资料检索、网页阅读与受控工作区能力，并配备 macOS Seatbelt 双层沙箱围栏，确保“共享的是能力，锁死的是隐私”。`
  }
]

export default {
  async load() {
    const markdown = await createMarkdownRenderer(fileURLToPath(new URL('../../../', import.meta.url)))
    return posts.map(post => ({
      ...post,
      // The article template renders the title as its heading.
      html: markdown.render(post.markdown.slice(post.markdown.indexOf('\n') + 1).trimStart()),
    }))
  },
}
