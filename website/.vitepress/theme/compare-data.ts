export type CmpCategory = 'all' | 'roundup' | 'terminal' | 'cloud' | 'open-source'
export type CmpArticleKind = 'roundup' | 'comparison' | 'matchup'
export type CmpMarkId =
  | 'bot-studio'
  | 'openclaw'
  | 'claude-code'
  | 'codex'
  | 'cursor'
  | 'devin'
  | 'manus'
  | 'antigravity'
  | 'hermes'

export interface CmpMatrixRow {
  id: string
  dimension: string
  sideA: string
  sideB: string
  advantage?: 'a' | 'b' | 'tie'
}

export interface CmpTopicBlock {
  index: number
  title: string
  leftName: string
  leftBody: string
  rightName: string
  rightBody: string
  advantage?: 'a' | 'b' | 'tie'
}

export interface CmpFaqItem {
  question: string
  answer: string
}

export interface CmpRoundupEntry {
  rank: number
  mark: CmpMarkId
  name: string
  bestFor: string
  runsOn: string
  models: string
  pricing: string
  summary: string
  compareSlug?: string
}

export interface CmpBreakdownCard {
  title: string
  tools: string
  summary: string
}

export interface CmpArticle {
  slug: string
  kind: CmpArticleKind
  category: Exclude<CmpCategory, 'all'>
  categoryLabel: string
  eyebrow: string
  title: string
  description: string
  cardTitle: string
  cardSummary: string
  standfirst: string
  checkedDate: string
  gradientTone: 'brand' | 'indigo' | 'teal' | 'amber' | 'slate'
  sides: {
    a: { name: string; mark: CmpMarkId; tagline: string }
    b?: { name: string; mark: CmpMarkId; tagline: string }
  }
  shortAnswer: string
  disclosure?: string
  chooseA: { heading: string; bullets: string[] }
  chooseB?: { heading: string; bullets: string[] }
  plansNote?: {
    heading: string
    lead: string
    rivalPolicy: string
  }
  matrixIntro: string
  matrixRows: CmpMatrixRow[]
  roundupBreakdowns?: CmpBreakdownCard[]
  roundupEntries?: CmpRoundupEntry[]
  topics: CmpTopicBlock[]
  synergyNote?: string
  faqs: CmpFaqItem[]
  relatedSlugs: string[]
}

export interface CmpShowcaseItem {
  filename: string
  title: string
  caption: string
  alt: string
}

export interface CmpHubTab {
  id: CmpCategory
  label: string
}

export interface CmpMarkSpec {
  id: CmpMarkId
  name: string
  accent: string
  softBg: string
}

export const CMP_MARKS: Record<CmpMarkId, CmpMarkSpec> = {
  'bot-studio': {
    id: 'bot-studio',
    name: 'Bot Studio',
    accent: '#075bff',
    softBg: 'rgba(7, 91, 255, 0.10)',
  },
  openclaw: {
    id: 'openclaw',
    name: 'OpenClaw',
    accent: '#d94848',
    softBg: 'rgba(217, 72, 72, 0.10)',
  },
  'claude-code': {
    id: 'claude-code',
    name: 'Claude Code',
    accent: '#c96a42',
    softBg: 'rgba(201, 106, 66, 0.11)',
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    accent: '#0f9d76',
    softBg: 'rgba(15, 157, 118, 0.10)',
  },
  cursor: {
    id: 'cursor',
    name: 'Cursor',
    accent: '#2563eb',
    softBg: 'rgba(37, 99, 235, 0.10)',
  },
  devin: {
    id: 'devin',
    name: 'Devin',
    accent: '#0284c7',
    softBg: 'rgba(2, 132, 199, 0.10)',
  },
  manus: {
    id: 'manus',
    name: 'Manus',
    accent: '#4f46e5',
    softBg: 'rgba(79, 70, 229, 0.10)',
  },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity',
    accent: '#4338ca',
    softBg: 'rgba(67, 56, 202, 0.10)',
  },
  hermes: {
    id: 'hermes',
    name: 'Hermes Agent',
    accent: '#0d9488',
    softBg: 'rgba(13, 148, 136, 0.10)',
  },
}

export const COMPARE_HUB_TABS: CmpHubTab[] = [
  { id: 'all', label: '全部对比' },
  { id: 'roundup', label: '综合横评' },
  { id: 'terminal', label: '终端与编码' },
  { id: 'cloud', label: '云端智能体' },
  { id: 'open-source', label: '开源与自托管' },
]

export const COMPARE_HUB_META = {
  eyebrow: 'COMPARE · 产品对比',
  title: 'Bot Studio 与主流 AI 智能体应用全景对比',
  standfirst:
    '桌面多伙伴工作台、终端编程工具、AI 编辑器与云端沙箱各有擅长。这里按你的真实工作方式，逐项拆解它们与 Bot Studio 的边界与配合之道。',
  showcaseHeading: '来自真实桌面端的画面',
  showcaseLead:
    '先看一看日常打开 Bot Studio 时实际看到的样子：多伙伴协同、一键创建角色、权限分级、可视化工作台、无消耗诊断与交付记录核验。',
  closingHeading: '开始组建你的第一位 Bot 伙伴',
  closingBody:
    '无需配置 Docker，也不必改变你现有的模型订阅。在 Mac 上打开 Bot Studio，五分钟完成第一次真实协作。',
  closingActionLabel: '开始使用 Bot Studio',
}

export const SHOWCASE_GALLERY: CmpShowcaseItem[] = [
  {
    filename: '01-smart-relay-context-share.png',
    title: '跨对话分享与连续接力',
    caption: '悬停任意回复即可复制、加入上下文或分享给指定伙伴，思路不因切换对话而中断。',
    alt: 'Bot Studio 对话界面，展示悬停消息操作栏与上下文接力',
  },
  {
    filename: '02-awesome-bot-market-1click.png',
    title: 'Awesome Bot 市场一键创建',
    caption: '浏览精选角色与任务模板，核对来源与引导说明后一键创建新伙伴并直接开始对话。',
    alt: 'Bot Studio Awesome Bot 市场界面，展示精选伙伴模板与一键创建操作',
  },
  {
    filename: '03-permissions-4tier-harvis.png',
    title: '2×2 四级执行权限与异常自动续答',
    caption: '在常规设置中通过均衡的 2×2 权限网格选择请求确认、Auto 智能授权、Harvis 主脑把关或完全授权，并可开启通道异常自动续答。',
    alt: 'Bot Studio 深色常规设置界面，展示 2×2 四级执行权限网格与通道异常自动续答开关',
  },
  {
    filename: '04-dsh-visual-ui-workbench.png',
    title: 'Workbench 第 5 类插件与可视化工作台',
    caption: '从 dsh.fish 第 5 类 Workbench 安装即用扩展，在右栏随时展开可视化工作台，填写目标并一键发回主对话。',
    alt: 'Bot Studio 深色工作区，展示右侧工作台与展开的可视化协同工作台弹窗',
  },
  {
    filename: '05-health-center-diagnose.png',
    title: 'Bot 健康中心：本机正常归因、一键修复与 Magpie 同步',
    caption: '零消耗分别核验 BOT、Harness 与供应商模型，明确区分 Studio 本机正常与外部额度或鉴权波动，支持一键修复与 Magpie 同步。',
    alt: 'Bot Studio 健康中心界面，展示 Studio 本机正常归因、温和琥珀色外部提醒、一键修复与多标签巡检',
  },
  {
    filename: '06-verified-delivery-card.png',
    title: '发布级交付记录核验卡与一键存为标准流程',
    caption: '每轮工作区改动、SHA-256 核验与单行交付路径集中收纳成卡，支持打开文件、固定到右栏、存交付草稿或存为标准流程。',
    alt: 'Bot Studio 交付记录卡片，展示 SHA-256 已核验、工作区改动与存为标准流程等快捷操作',
  },
]

export const COMPARE_ARTICLES: CmpArticle[] = [
  {
    slug: 'best-ai-agent-apps',
    kind: 'roundup',
    category: 'roundup',
    categoryLabel: '综合横评',
    eyebrow: '2026 选型指南',
    title: '2026 主流 AI 智能体应用横评：9 款桌面、终端与云端工具怎么选',
    description:
      '横向对比 Bot Studio、Claude Code、Codex、Cursor、Antigravity、Devin、Manus、OpenClaw 与 Hermes Agent，帮你按模型订阅、运行位置与协作方式选对工具。',
    cardTitle: '2026 主流 AI 智能体应用横评：9 款桌面、终端与云端工具怎么选',
    cardSummary:
      '一文理清本机桌面工作台、命令行编程智能体、AI 编辑器与云端沙箱这四类产品的真实边界，看看哪一款或哪一组配合最适合你的日常工作。',
    standfirst:
      '市面上的 AI 智能体越来越多，但它们解决的并不是同一层问题。有的专攻编辑器写代码，有的跑在远程沙箱里，而 Bot Studio 把多个本机或远端伙伴收进同一个桌面工作台。',
    checkedDate: '2026-11-18',
    gradientTone: 'brand',
    sides: {
      a: {
        name: 'Bot Studio',
        mark: 'bot-studio',
        tagline: '原生 macOS 多伙伴桌面工作台',
      },
    },
    shortAnswer:
      '如果你每天只在单个代码仓库里写代码、改补丁，Claude Code、Codex 或 Cursor 会非常顺手；如果你已经同时用着两三套模型订阅，又想让研究、写作、写代码和浏览器操作在本地有条理地协作并回到同一条对话里，Bot Studio 是更省心的总控桌面。',
    disclosure:
      '说明：Bot Studio 由我们团队开发，因此在本页列表中排在首位；其余 8 款工具均基于实际定位与公开机制客观对比，并附有单独深度对比页链接。',
    chooseA: {
      heading: '优先考虑本机桌面工作台（Bot Studio / OpenClaw）',
      bullets: [
        '你已经购买了 Claude、ChatGPT、Gemini 或兼容 API，不想再为同一套能力按云端积分重复买单。',
        '你的任务常常横跨文档、网页登录、本地文件夹整理与代码修改，不能被关在单个终端窗口里。',
        '你希望主对话保持清爽，后台子任务、可视化工作台和交付文件各自归位。',
      ],
    },
    chooseB: {
      heading: '优先考虑单一编码工具或云端沙箱',
      bullets: [
        '如果你全天泡在代码编辑器里追求毫秒级 Tab 补全和行内 Diff，Cursor 与 Antigravity 更贴手。',
        '如果你习惯在终端一条命令行搞定整个 Git 仓库重构，Claude Code 与 Codex 直接高效。',
        '如果你没有主力电脑在身边、需要手机或团队 Slack 远程发起云端任务，Manus 与 Devin 门槛最低。',
      ],
    },
    matrixIntro:
      '先从一张总览表看清 9 款工具各自最拿手的场景、代码和文件跑在哪里，以及模型账号怎么接。',
    matrixRows: [
      {
        id: 'bot-studio',
        dimension: 'Bot Studio',
        sideA: '多伙伴桌面协同、浏览器工作屏、插件工作台与跨渠道收发',
        sideB: '本机 Mac（免 Docker）或自建节点 · 复用已有订阅与 API · 免费开源（MIT）',
      },
      {
        id: 'claude-code',
        dimension: 'Claude Code',
        sideA: '命令行深度代码理解、大型仓库重构与规范化工程执行',
        sideB: '本机终端 · Anthropic 订阅或 API · 按订阅或用量计费',
      },
      {
        id: 'codex',
        dimension: 'Codex',
        sideA: '本地沙箱改代码与云端异步提交 PR 的双栖编程工作流',
        sideB: '本机终端与 OpenAI 云端沙箱 · ChatGPT 订阅或 API · 随订阅或按量计费',
      },
      {
        id: 'cursor',
        dimension: 'Cursor',
        sideA: '高频编码、行内 Tab 自动补全与编辑器内多文件修改',
        sideB: '本机桌面编辑器（可连云端代理） · 内置统一订阅与多模型切换 · 商业订阅制',
      },
      {
        id: 'antigravity',
        dimension: 'Antigravity',
        sideA: '围绕 AI 智能体规划、编辑器与内置浏览器联调的开发体验',
        sideB: '本机 AI IDE · Google / 生态集成模型 · 账号计划与额度制',
      },
      {
        id: 'devin',
        dimension: 'Devin',
        sideA: '团队 Slack 派单、异步修 Bug 与标准化仓库自动提 PR',
        sideB: '全托管云端虚拟机 · 平台内置模型 · 团队月费加按量积分',
      },
      {
        id: 'manus',
        dimension: 'Manus',
        sideA: '浏览器网页端或手机端直接派发调研、整理与报告生成任务',
        sideB: '托管云端沙箱 · 平台内置多模型编排 · 会员与任务积分制',
      },
      {
        id: 'openclaw',
        dimension: 'OpenClaw',
        sideA: '轻量自托管多消息平台网关，把终端智能体连进聊天软件',
        sideB: '本机或自有服务器 · 自带模型与 CLI · 开源免费',
      },
      {
        id: 'hermes',
        dimension: 'Hermes Agent',
        sideA: '研究型自我演进智能体框架、持久化记忆与命令行自动化',
        sideB: '本机或自托管环境 · 兼容主流模型 API · 开源免费',
      },
    ],
    roundupBreakdowns: [
      {
        title: '路线一：复用你已有订阅的本机工具',
        tools: 'Bot Studio · Claude Code · Codex · OpenClaw · Hermes Agent',
        summary:
          '这批工具不靠倒卖模型差价盈利。你可以直接用已经付费的 ChatGPT、Claude、Gemini 或自定义接口，数据也主要留在自己手里。其中 Bot Studio 进一步把多家本机 CLI 与交互工作台整合到一套图形界面里。',
      },
      {
        title: '路线二：深度捆绑编辑器的 AI IDE',
        tools: 'Cursor · Antigravity',
        summary:
          '把智能体直接焊进代码编辑器的行号、符号树和终端面板里，换来极致的写代码手感与直观 Diff；但离开写代码场景后，多角色办公、日常浏览器接管和消息渠道就不是它的强项。',
      },
      {
        title: '路线三：开箱即用的云端托管沙箱',
        tools: 'Devin · Manus',
        summary:
          '完全不用配置本机环境，打开网页或 Slack 就能让远程虚拟机干活，特别适合轻量移动办公或团队异地派单；代价是文件默认落在云端容器，持续任务会消耗平台积分，且很难直接调用你本机私密环境。',
      },
    ],
    roundupEntries: [
      {
        rank: 1,
        mark: 'bot-studio',
        name: 'Bot Studio',
        bestFor: '想让多个不同专长的 Bot 协作，并复用自己已有模型和本机 CLI 的个人与小团队',
        runsOn: '本机 macOS 桌面（免 Docker）或自建节点',
        models: '兼容主流 API 及本机已登录 CLI 执行器',
        pricing: '开源免费（MIT），模型费直接走你自己的账号',
        summary:
          'Bot Studio 把“伙伴身份、模型账号、底层执行器”三者解耦。你可以在同一个窗口里同时养一个擅长写代码的 Codex 伙伴、一个擅长长文审校的 Claude 伙伴和一个只做资料检索的轻量伙伴；支持 4 档免打扰权限、独立浏览器工作屏人工接管、dsh.fish 5 类扩展与可视化工作台，以及不花 Token 的健康检查。',
      },
      {
        rank: 2,
        mark: 'claude-code',
        name: 'Claude Code',
        bestFor: '在终端里深度打磨大型代码仓库的工程师',
        runsOn: '本机终端或编辑器内嵌终端',
        models: 'Claude 系列模型（Anthropic 订阅或 API）',
        pricing: '包含在 Claude 付费订阅或按 API 用量计费',
        summary:
          '在理解整仓架构、阅读复杂依赖和遵循项目 CLAUDE.md 规范方面表现极其稳健。缺点是围绕单一终端会话展开，缺乏独立的多角色桌面工作台、浏览器画面接管与可视化插件面板；好在它可以直接接入 Bot Studio 作为专用执行器。',
        compareSlug: 'claude-code',
      },
      {
        rank: 3,
        mark: 'codex',
        name: 'Codex',
        bestFor: '兼顾本地安全沙箱编码与云端异步提 PR 的开发者',
        runsOn: '本机终端 App Server 与 OpenAI 云端沙箱',
        models: 'OpenAI Codex / GPT 系列模型',
        pricing: '包含在 ChatGPT Plus / Pro 订阅或按 API 计费',
        summary:
          '本地 CLI 的目录沙箱隔离非常扎实，云端分支并行跑测试提 PR 也很顺手。不过它本质上仍聚焦于 OpenAI 生态与代码交付，当你还想混用其他厂商模型或处理非代码办公流时，搭配 Bot Studio 一起用会更顺畅。',
        compareSlug: 'codex',
      },
      {
        rank: 4,
        mark: 'cursor',
        name: 'Cursor',
        bestFor: '每天大部分时间都在编辑器里亲手写代码的人',
        runsOn: '本机桌面编辑器（可配合后台云端任务）',
        models: '内置统一入口，支持多家主流模型切换',
        pricing: '月度商业订阅制（含额度包与超额计费）',
        summary:
          'Cursor 的 Tab 预测补全与局部 Diff 体验依然是编辑器领域的标杆，写代码时几乎没有心理阻力。但它以“当前打开的代码项目”为中心，而不是以“长期陪伴你的多职能伙伴团队”为中心，处理跨软件、跨账号办公任务时略显单一。',
        compareSlug: 'cursor',
      },
      {
        rank: 5,
        mark: 'antigravity',
        name: 'Antigravity',
        bestFor: '偏爱计划驱动、编辑器与浏览器联动校验的全栈开发者',
        runsOn: '本机 AI 原生 IDE',
        models: 'Google Gemini 等生态集成模型',
        pricing: '账号订阅计划与配额制',
        summary:
          '把任务计划、代码编辑和内置浏览器测试串成了一条紧凑流水线，交付产物管理也很有条理。不过它的重心锁在单套 IDE 生态内，不像 Bot Studio 这样可以自由混搭本机十余种外部 CLI 执行器，也缺少飞书、微信等消息渠道与可视化工作台生态。',
        compareSlug: 'antigravity',
      },
      {
        rank: 6,
        mark: 'devin',
        name: 'Devin',
        bestFor: '需要把标准化修 Bug 或环境搭建任务异步交给团队云端同事的研发团队',
        runsOn: '全托管云端虚拟机',
        models: '平台内置编排模型',
        pricing: '团队基础月费 + 按计算单元 / 积分计费',
        summary:
          '只要配好仓库权限，在 Slack 里 @ 一下就能在云端开机器跑测试、开 PR，不需要占用任何本地电脑资源。代价是费用门槛较高，且所有代码与中间环境都在远程托管容器里，无法直接操作你 Mac 本机的工具链与登录态。',
        compareSlug: 'devin',
      },
      {
        rank: 7,
        mark: 'manus',
        name: 'Manus',
        bestFor: '出门在外时用手机或网页快速产出一份调研报告或表格的个人用户',
        runsOn: '云端托管沙箱浏览器与虚拟机',
        models: '平台统一编排模型',
        pricing: '会员订阅 + 积分消耗制',
        summary:
          '上手几乎零门槛，打开网页描述需求，就能在云端浏览器里翻资料、写脚本并打包下载成果。但正因它跑在云端容器里，既不能直接改你本机磁盘里的项目文件，也难以复用你已经在用的本机编程订阅或内网环境。',
        compareSlug: 'manus',
      },
      {
        rank: 8,
        mark: 'openclaw',
        name: 'OpenClaw',
        bestFor: '喜欢极简命令行与自托管消息网关的开发者',
        runsOn: '本机终端或自有 Linux 服务器',
        models: '自带 API Key 或兼容通道',
        pricing: '开源免费',
        summary:
          'OpenClaw 以轻巧著称，用很低的资源占用就把 AI 智能体接进了多个即时通讯平台。不过它偏重网关与文本消息流，缺乏原生桌面多角色工作台、dsh.fish 可视化扩展界面、健康诊断面板以及针对本机多账号 CLI 的细粒度接管体验。',
        compareSlug: 'openclaw',
      },
      {
        rank: 9,
        mark: 'hermes',
        name: 'Hermes Agent',
        bestFor: '关注长期技能沉淀、自我复盘与终端自动化的技术极客',
        runsOn: '本机或自有服务器环境',
        models: '兼容 OpenAI / Anthropic 等主流模型接口',
        pricing: '开源免费',
        summary:
          'Hermes Agent 在多步记忆梳理、经验总结与自动生成可复用技能方面有很鲜明的探索。不过它目前主要面向偏爱 CLI 与配置脚本的高级玩家，缺少开箱即用的桌面交互工作台、浏览器实时人工接管窗以及一键创建角色的市场体验。',
      },
    ],
    topics: [
      {
        index: 1,
        title: '1. 模型与你已有的订阅：不要为同一份能力付两次钱',
        leftName: '本机订阅复用派（以 Bot Studio 为代表）',
        leftBody:
          '如果你已经按月付了 ChatGPT、Claude 或 Gemini 的会员，或者手里有稳定的 API Key，Bot Studio 可以直接把本机已登录的执行器和兼容接口接进来，没有任何平台加价，也不会因为某家临时限流而全盘停工。',
        rightName: '内置积分打包派（Devin / Manus / 部分商业 IDE）',
        rightBody:
          '云端与打包型产品把算力和模型做成一体化积分，优势是不用自己折腾 Key；但一旦遇到长对话或反复改稿，积分消耗速度会很快，而且无法把你在别处已经买好的会员额度带进来用。',
        advantage: 'a',
      },
      {
        index: 2,
        title: '2. 任务在哪里执行与接管：本地控制感 vs 云端零配置',
        leftName: '本机优先（Bot Studio / Claude Code / Cursor）',
        leftBody:
          '直接面对你电脑上的真实文件夹、Git 状态、测试环境和已登录网页。Bot Studio 还把浏览器工作屏做进了独立沙盒窗口，遇到验证码或登录弹窗时点一下“人工接管”，输完再交还给伙伴继续。',
        rightName: '云端沙箱（Devin / Manus / Codex Cloud）',
        rightBody:
          '不挑本地电脑配置，关掉笔记本也能在后台继续跑完；但在处理本地私密文档、企业内网系统、本地构建工具链时，需要把大量环境搬到云端或反复配置授权。',
        advantage: 'tie',
      },
      {
        index: 3,
        title: '3. 多伙伴分工并回到原对话：从“一个助手”到“一组搭档”',
        leftName: 'Bot Studio 的主脑委派与原会话收口',
        leftBody:
          '主 Bot 可以把调研、写测试、梳理文案分别派给各自专长的伙伴后台执行，结束后把核验过的摘要与文件放回你原来的对话里；任何一条消息都能悬停加入上下文或分享给下一位伙伴。',
        rightName: '单会话工具（终端 CLI / 对话框应用）',
        rightBody:
          '多数工具一次只服务当前窗口里的单个智能体；换模型或换角色常常意味着新开终端标签页、重新复制背景资料，长任务多了之后窗口很容易散乱。',
        advantage: 'a',
      },
      {
        index: 4,
        title: '4. 扩展市场、工作台与远程通道',
        leftName: 'Awesome Bot + dsh.fish 5 类插件 + 飞书/微信直连',
        leftBody:
          'Bot Studio 除了技能脚本和角色预设，还能在右侧栏直接渲染 Workbench 交互式工作台（比如简历台、思维导图、合同审核、画板），出门时也能通过飞书或微信直接给桌面端的伙伴发消息。',
        rightName: '纯脚本插件或单一消息桥接',
        rightBody:
          '传统 CLI 和开源网关大多只提供纯文本回复或命令行 Hook，能跑任务但很难在聊天旁边给你一个可点击、可勾选、能直接回填对话的交互界面。',
        advantage: 'a',
      },
      {
        index: 5,
        title: '5. 数据安全、权限分级与交付核验',
        leftName: '4 档免打扰权限 + 零消耗诊断 + 交付记录卡',
        leftBody:
          'Bot Studio 提供从“请求确认”“Auto 智能授权”“Harvis 主脑授权”到“完全授权”的 4 档策略，凭证仅存本机；每轮交付自动生成可展开核验的文件与变更摘要卡片，健康中心不花 Token 就能先排查通道和额度。',
        rightName: '二元确认或远程审计',
        rightBody:
          '很多工具要么每次读写都要按一次回车，要么一键全放开；交付结果也往往埋在一大段对话文本里，需要你自己去 git status 里翻刚才到底改了哪几个文件。',
        advantage: 'a',
      },
    ],
    faqs: [
      {
        question: '我已经习惯每天用 Cursor 或 Claude Code 写代码了，还需要装 Bot Studio 吗？',
        answer:
          '两者完全不冲突。写代码时你可以继续留在编辑器或终端里；当你遇到需要多角色分工、想让 Claude Code 和 Codex 配合工作、需要接飞书远程收发，或者想用可视化工作台整理文档与网页数据时，在 Bot Studio 里直接把本机已有的 Claude Code 和 Codex 接进来用就行。',
      },
      {
        question: '使用 Bot Studio 必须会配 Docker 或购买云服务器吗？',
        answer:
          '完全不需要。Bot Studio 桌面版在 Mac 上打开即用，没有任何 Docker 或远程服务器门槛。只有当你希望电脑合盖后也有节点 24 小时替你值守时，才需要按需连接自建 Linux 节点。',
      },
      {
        question: '如果某家模型限流或者账号过期，正在做的任务会白费吗？',
        answer:
          '不会。Bot Studio 会将角色、记忆和底层通道分开管理，当一个通道触发限流或登录失效时，你可以一键切换到其他已登录账号或备用模型继续完成当前任务，也可以在健康中心零消耗提前查清状态。',
      },
      {
        question: 'Bot Studio 收费吗？会不会在我的 API 费用上抽成？',
        answer:
          'Bot Studio 遵循 MIT 协议免费开源，不出售模型额度，也不会对你的 API 调用或本机订阅做任何二次加价。',
      },
      {
        question: '我的项目源码、本地文档和 API 密钥安全吗？',
        answer:
          'Bot Studio 以本地优先设计，你的对话记录、工作区文件和凭据都保存在你自己的设备上，不会经过额外的中间代理服务器转发。',
      },
    ],
    relatedSlugs: ['openclaw', 'claude-code', 'codex'],
  },
  {
    slug: 'openclaw',
    kind: 'comparison',
    category: 'open-source',
    categoryLabel: '开源与自托管',
    eyebrow: '开源本机方案对比',
    title: 'Bot Studio vs OpenClaw：带可视化工作台与多伙伴分工的本机方案',
    description:
      '对比 Bot Studio 与 OpenClaw：同为免费开源、数据自控的本机智能体方案，在桌面工作台、多角色分工、浏览器接管与插件生态上有哪些关键区别？',
    cardTitle: 'Bot Studio vs OpenClaw',
    cardSummary:
      '同样坚持开源和本地可控，OpenClaw 胜在极轻量的命令行消息网关；Bot Studio 则提供完整桌面端、多伙伴协同、可视化工作台与零消耗健康中心。',
    standfirst:
      '如果你在找一款不用把数据交给云厂商的开源本机智能体，OpenClaw 与 Bot Studio 都会进入视野。前者像一条轻巧的个人消息总线，后者更像一整套带工作屏和插件台的桌面工作站。',
    checkedDate: '2026-11-18',
    gradientTone: 'amber',
    sides: {
      a: { name: 'Bot Studio', mark: 'bot-studio', tagline: '多伙伴桌面工作台 · 原生 Mac 体验' },
      b: { name: 'OpenClaw', mark: 'openclaw', tagline: '轻量开源消息网关 · 极简自托管' },
    },
    shortAnswer:
      '如果你只想用最小资源占用的命令行进程，把单一助手快速桥接到 Telegram 或聊天软件里收发文本指令，OpenClaw 非常轻快；如果你需要开箱即用的桌面界面、同时协调多个不同专长的伙伴、随时接管浏览器窗口并使用可视化工作台，选 Bot Studio 会省力很多。',
    chooseA: {
      heading: '什么时候选 Bot Studio',
      bullets: [
        '你想要原生桌面界面，能同时管理多位角色、固定常用文件，并在同一个会话里看清每轮交付记录。',
        '你想直接复用本机已装好的 Codex、Claude Code、Gemini CLI 等十余种执行器，而不用手动写桥接脚本。',
        '你需要独立浏览器工作屏的人工接管（如登录、扫码、验证码）以及 dsh.fish 交互式 Workbench 工作台。',
        '你希望在出错前通过健康中心不花 Token 先排查通道与额度，并用 4 档权限减少弹窗打扰。',
      ],
    },
    chooseB: {
      heading: '什么时候选 OpenClaw',
      bullets: [
        '你偏爱纯终端与极简守护进程，希望在一台低配置小机器上长期只跑一个轻量消息网关。',
        '你的主要交互全部发生在手机聊天软件里，基本不需要桌面可视化工作台或浏览器实时接管窗口。',
        '你喜欢自己维护精简配置，更看重单项目仓库的轻体量与自由魔改空间。',
      ],
    },
    plansNote: {
      heading: '两款开源方案都让你自己掌控模型开销',
      lead: 'Bot Studio 与 OpenClaw 都不捆绑模型也不抽成。Bot Studio 额外支持直接接入本机已登录的 CLI 工具与订阅账号，并能在单一通道限流时平滑切换到其他可用通道。',
      rivalPolicy: 'OpenClaw 同样开源免费，由你自己填写模型接口或本地推理地址，按你的实际调用向对应模型商付费。',
    },
    matrixIntro: '同为开源自托管思路，从交互形态、执行能力到日常维护成本的 12 项直观对比：',
    matrixRows: [
      { id: 'scene', dimension: '适用场景', sideA: '桌面多伙伴分工、开发与办公协同、可视化交互', sideB: '轻量单节点消息网关、纯文本/命令远程指令', advantage: 'a' },
      { id: 'models', dimension: '模型与已有订阅', sideA: '兼容主流 API，并直接复用本机已登录的 Codex/Claude/Gemini 等 CLI', sideB: '支持配置 API 接口与主流兼容模型', advantage: 'a' },
      { id: 'runtime', dimension: '运行位置与离线行为', sideA: '原生 Mac 桌面免 Docker 启动，支持离线查看历史与交付记录', sideB: 'Node/CLI 常驻进程，适合部署在个人电脑或小服务器', advantage: 'tie' },
      { id: 'multi', dimension: '多伙伴分工与交回', sideA: '主脑拆解派发给多个专长伙伴后台执行，结果自动回传原对话', sideB: '以单网关对话路由为主，多角色协同需自行编排', advantage: 'a' },
      { id: 'workbench', dimension: '工作台与可视化扩展', sideA: 'Awesome Bot 一键创建 + dsh.fish 5 类插件（含交互式 Workbench）', sideB: '技能脚本与通道插件生态，无桌面可视化工作台', advantage: 'a' },
      { id: 'takeover', dimension: '接管与人工确认', sideA: '独立浏览器工作屏支持实时预览、人工接管登录与交还继续', sideB: '无内置可视浏览器接管界面', advantage: 'a' },
      { id: 'perm', dimension: '权限分级策略', sideA: '4 档权限（请求确认 / Auto 智能授权 / Harvis 主脑授权 / 完全授权）', sideB: '基于配置文件与白名单的命令/工具允许策略', advantage: 'a' },
      { id: 'verify', dimension: '交付文件核验', sideA: '自带折叠式交付记录卡、改动摘要、SHA-256 核验与一键打开', sideB: '以文本消息或附件返回为主', advantage: 'a' },
      { id: 'channels', dimension: '飞书等渠道接入', sideA: '支持飞书、微信 ClawBot、Telegram 与桌面端同步协同', sideB: '覆盖 Telegram、Discord、Slack、WhatsApp 等多路 IM', advantage: 'tie' },
      { id: 'security', dimension: '数据与密钥归属', sideA: '凭据与对话全留本机，健康中心零消耗诊断通道状态', sideB: '完全自托管，配置与记录留在本机或自有主机', advantage: 'tie' },
      { id: 'pricing', dimension: '费用方式', sideA: '开源免费（MIT），仅承担自选模型费用', sideB: '开源免费，仅承担自选模型费用', advantage: 'tie' },
      { id: 'oss', dimension: '开源程度', sideA: '开源免费（MIT 协议）', sideB: '开源免费（MIT 协议）', advantage: 'tie' },
    ],
    topics: [
      {
        index: 1,
        title: '1. 模型与你已有的订阅',
        leftName: 'Bot Studio',
        leftBody: '除了配置 API Key，还能直接调度你 Mac 上已经登录好的 Claude Code、Codex、Gemini CLI 等十余种工具，把原本分散的会员额度统一收进桌面端。',
        rightName: 'OpenClaw',
        rightBody: '支持接入主流模型 API 与本地推理端点，配置直观轻量；但如果你希望图形化管理多个本机 CLI 订阅账号并在限流时无缝续接，需要自己写额外脚本。',
        advantage: 'a',
      },
      {
        index: 2,
        title: '2. 任务在哪里执行与接管',
        leftName: 'Bot Studio',
        leftBody: '打开 Mac 应用即可使用，不用敲命令启动服务；遇到网页后台需要扫码登录或二次验证时，直接在工作屏里点“人工接管”，完成操作后再交还给伙伴接着跑。',
        rightName: 'OpenClaw',
        rightBody: '运行非常轻量，适合在后台静默挂着跑；不过交互主要停留在文字来回上，碰到需要点选界面或人工确认的网页步骤时不够直观。',
        advantage: 'a',
      },
      {
        index: 3,
        title: '3. 多伙伴如何分工并回到原对话',
        leftName: 'Bot Studio',
        leftBody: '你可以按岗位组建团队，主脑负责拆解目标并派给各自擅长的伙伴同步处理，最后把真实产出收口回到你发指令的那一条主对话，悬停消息还能随时带上下文转发。',
        rightName: 'OpenClaw',
        rightBody: '更适合把消息路由给一个趁手的主代理，轻量高效；当你想同时让两三个风格迥异的助手分头产出再汇总时，缺乏原生的图形编排与结果归档视图。',
        advantage: 'a',
      },
      {
        index: 4,
        title: '4. 扩展市场、工作台与远程通道',
        leftName: 'Bot Studio',
        leftBody: '内置 Awesome Bot 市场一键建角色，接入 dsh.fish 市场全部 5 类插件（含交互式 Workbench 工作台），同时也能接飞书、微信 ClawBot 和 Telegram，桌面与移动端顺畅联动。',
        rightName: 'OpenClaw',
        rightBody: '在各种海外聊天软件的轻量桥接与文本技能扩展方面做得非常简洁扎实，对偏好纯文字远程指令的用户十分友好。',
        advantage: 'a',
      },
      {
        index: 5,
        title: '5. 数据安全、权限分级与交付核验',
        leftName: 'Bot Studio',
        leftBody: '提供清晰的 4 档执行权限，既能防误删又不会步步弹确认；健康中心零消耗提前标出“额度不足”与“配置异常”；每轮产物都带核验卡与变更文件列表。',
        rightName: 'OpenClaw',
        rightBody: '数据同样掌握在你自己手里，权限依赖预先写好的工具策略或手动审批，上手简单，但缺少图形化的健康面板与结构化交付核验卡。',
        advantage: 'a',
      },
    ],
    faqs: [
      {
        question: '我之前已经在用 OpenClaw 了，迁移到 Bot Studio 的学习成本高吗？',
        answer:
          '不高。Bot Studio 是原生桌面应用，安装后不用记配置文件格式，直接从 Awesome Bot 市场一键创建伙伴或接入你现有的模型 API / 本机 CLI 就能开始。',
      },
      {
        question: 'Bot Studio 也像 OpenClaw 一样能连手机聊天软件吗？',
        answer:
          '可以。Bot Studio 支持接入飞书、微信 ClawBot 与 Telegram，你在外面发一条消息，桌面端的伙伴同样可以执行并把结果回传给你。',
      },
      {
        question: 'Bot Studio 会比纯命令行的 OpenClaw 占更多内存吗？',
        answer:
          '桌面图形界面本身会比纯终端进程多占用一定内存，但免去了 Docker 容器开销；换来的是多伙伴视图、浏览器接管窗、右侧交互工作台和可核验交付卡。',
      },
      {
        question: '两者都是真正开源、没有隐藏收费的吗？',
        answer:
          '是的，两者都以开源协议提供核心程序，不会在模型 API 费用之外向个人用户二次抽成。',
      },
    ],
    relatedSlugs: ['best-ai-agent-apps', 'claude-code', 'codex'],
  },
  {
    slug: 'claude-code',
    kind: 'comparison',
    category: 'terminal',
    categoryLabel: '终端与编码',
    eyebrow: '终端与编码对比',
    title: 'Bot Studio vs Claude Code：从单终端编码到多伙伴桌面协同',
    description:
      '对比 Bot Studio 与 Anthropic Claude Code：看清单一终端编程智能体与多伙伴桌面工作台各自的边界，以及如何直接把 Claude Code 接入 Bot Studio。',
    cardTitle: 'Bot Studio vs Claude Code',
    cardSummary:
      'Claude Code 在单终端深度代码理解与重构上堪称顶尖；Bot Studio 则让你把 Claude Code 连同其他模型伙伴一起放进可视化桌面工作台协同工作。',
    standfirst:
      'Claude Code 证明了终端里的编程智能体可以有多强大。而当你开始同时处理调研、文档、网页操作、以及不止一个模型团队时，Bot Studio 能接住终端之外的那一半工作。',
    checkedDate: '2026-11-18',
    gradientTone: 'indigo',
    sides: {
      a: { name: 'Bot Studio', mark: 'bot-studio', tagline: '多执行器桌面工作台 · 可调度 Claude Code' },
      b: { name: 'Claude Code', mark: 'claude-code', tagline: 'Anthropic 官方终端编程智能体' },
    },
    shortAnswer:
      '如果你绝大多数时间都在一个代码仓库的终端里看 Diff、跑单测、改架构，直接用 Claude Code 就已经非常高效；如果你想在同一个桌面端里同时协调 Claude Code、Codex 和其他模型伙伴，还要用浏览器工作屏、交互工作台和飞书收发，Bot Studio 是更好的上层工作台——而且能直接复用你本机已登录的 Claude Code。',
    chooseA: {
      heading: '什么时候选 Bot Studio',
      bullets: [
        '你想把代码之外的资料整理、网页人工接管、多角色审校和代码修改留在同一个工作区里。',
        '你希望主对话只看结果与交付卡，把长耗时子任务交由后台多个伙伴并行推进。',
        '你想按场景混用 Claude Code、Codex、Gemini 或 DeepSeek，在限流时平滑接续不断线。',
        '你需要把阶段性产出用右键/悬停分享给另一位伙伴继续加工，或发到飞书同步同事。',
      ],
    },
    chooseB: {
      heading: '什么时候选 Claude Code',
      bullets: [
        '你已经高度习惯纯终端快捷键操作，所有注意力都在当前这一个 Git 仓库里。',
        '你深度依赖 CLAUDE.md、斜杠命令与原生终端回放流，追求零中间层的直接反馈。',
        '你只用 Anthropic 订阅或 API，不需要跨模型、跨平台通道或图形工作台。',
      ],
    },
    plansNote: {
      heading: '直接带着你的 Claude 订阅进来用',
      lead: 'Bot Studio 原生支持发现并调度你本机已经登录的 Claude Code CLI，不用重新购买额度，也不会改变你的计费方式。',
      rivalPolicy: 'Claude Code 通过你的 Anthropic Pro / Max 订阅或 Anthropic Console API 计费。',
    },
    matrixIntro: '当终端利器遇上多伙伴桌面工作台，12 项核心维度的实际差异：',
    matrixRows: [
      { id: 'scene', dimension: '适用场景', sideA: '跨代码、文档、网页与多伙伴协作的综合桌面工作流', sideB: '单仓库命令行深度编码、重构与调试', advantage: 'tie' },
      { id: 'models', dimension: '模型与已有订阅', sideA: '可同时接 Claude Code、Codex、Gemini 及各类兼容 API', sideB: '专注 Anthropic Claude 系列模型', advantage: 'a' },
      { id: 'runtime', dimension: '运行位置与离线行为', sideA: '原生 Mac 桌面应用，随时回看本地历史与交付文件', sideB: '本机终端 CLI，也可集成到 IDE 终端面板', advantage: 'tie' },
      { id: 'multi', dimension: '多伙伴分工与交回', sideA: '主脑拆解并委派给不同专长 Bot，完成后自动回传原会话', sideB: '支持子代理调用，但以当前终端任务线为中心', advantage: 'a' },
      { id: 'workbench', dimension: '工作台与可视化扩展', sideA: 'Awesome Bot 市场 + dsh.fish 5 类插件（含交互式 Workbench）', sideB: 'MCP 工具与文本 Hook，无图形交互工作台', advantage: 'a' },
      { id: 'takeover', dimension: '接管与人工确认', sideA: '独立浏览器工作屏支持实时人工接管再交还', sideB: '命令行确认或中止，无独立可视化浏览器接管窗', advantage: 'a' },
      { id: 'perm', dimension: '权限分级策略', sideA: '4 档权限按 Bot 独立设置（含 Auto 与 Harvis 主脑审批）', sideB: '终端内工具允许列表与会话级授权模式', advantage: 'a' },
      { id: 'verify', dimension: '交付文件核验', sideA: '折叠式交付记录卡展示变更摘要、SHA-256 核验与一键打开', sideB: '终端输出配合 Git diff 查看改动', advantage: 'a' },
      { id: 'channels', dimension: '飞书等渠道接入', sideA: '支持飞书、微信 ClawBot 与 Telegram 远程联动', sideB: '桌面/移动端配套生态为主，无内置飞书等国内渠道', advantage: 'a' },
      { id: 'security', dimension: '数据与密钥归属', sideA: '全量对话与凭据本地存储，0 Token 健康排查', sideB: '本地读取项目代码，请求直连 Anthropic 服务', advantage: 'tie' },
      { id: 'pricing', dimension: '费用方式', sideA: '开源免费，复用你已有的 Claude Code 或 API 额度', sideB: '随 Claude 订阅或按 API 用量计费', advantage: 'tie' },
      { id: 'oss', dimension: '开源程度', sideA: '客户端与核心流程完全开源（MIT）', sideB: 'CLI 为闭源商业软件（生态插件开源）', advantage: 'a' },
    ],
    topics: [
      {
        index: 1,
        title: '1. 模型与你已有的订阅',
        leftName: 'Bot Studio',
        leftBody: '既可以直接调用 Claude Code，也能把同一份需求拆给 Codex 或其他轻量模型，在 Claude 额度紧张或遇限流时一键改用别的可用通道继续。',
        rightName: 'Claude Code',
        rightBody: '与 Anthropic 最新模型打磨得非常紧密，在复杂上下文压缩和推理连贯性上有原厂优势，但仅限 Claude 体系内使用。',
        advantage: 'a',
      },
      {
        index: 2,
        title: '2. 任务在哪里执行与接管',
        leftName: 'Bot Studio',
        leftBody: '在图形桌面里同时盯着终端执行输出和独立浏览器画面。需要人工登录网页、填验证码时点接管就能操作，不用在终端之外另起炉灶。',
        rightName: 'Claude Code',
        rightBody: '一切围绕命令行终端展开，启动快、键盘流极其顺滑，适合已经在终端窗口里泡了一整天的工程师。',
        advantage: 'tie',
      },
      {
        index: 3,
        title: '3. 多伙伴如何分工并回到原对话',
        leftName: 'Bot Studio',
        leftBody: '让一位基于 Claude Code 的伙伴专心改后端逻辑，另一位研究伙伴同步整理接口说明，两者结果都能直接汇总回同一个对话线程。',
        rightName: 'Claude Code',
        rightBody: '主会话可以派生子代理去读文件或跑测试，但所有角色仍被约束在同一个代码项目目录与 Claude 模型里。',
        advantage: 'a',
      },
      {
        index: 4,
        title: '4. 扩展市场、工作台与远程通道',
        leftName: 'Bot Studio',
        leftBody: '自带 Awesome Bot 一键建角色和 dsh.fish 5 类插件市场，右栏工作台能交互式展示思维导图、合同审核或讲解台，还支持飞书手机直连。',
        rightName: 'Claude Code',
        rightBody: '擅长通过 MCP 与自定义斜杠命令扩展研发工具链，偏向纯文字与命令行工作流。',
        advantage: 'a',
      },
      {
        index: 5,
        title: '5. 数据安全、权限分级与交付核验',
        leftName: 'Bot Studio',
        leftBody: '4 档权限可按角色细调，交付产物收口为简洁的核验卡片并保留变更摘要，健康中心能在不消耗 Token 的情况下诊断连接状态。',
        rightName: 'Claude Code',
        rightBody: '命令行权限拦截细致可靠，支持沙箱与目录授权，但没有图形化的交付核验卡与多通道健康看板。',
        advantage: 'a',
      },
    ],
    faqs: [
      {
        question: '我已经装好了本机 Claude Code，接入 Bot Studio 需要重新登录吗？',
        answer:
          '不需要。Bot Studio 会自动识别你电脑上已登录的 Claude Code，新建伙伴时直接选定它作为执行器就能开跑。',
      },
      {
        question: '在 Bot Studio 里调用 Claude Code，和直接在终端跑有什么区别？',
        answer:
          '底层能力一致，但你在 Bot Studio 里同时获得了图形化会话管理、多伙伴协同汇总、消息悬停分享、右栏工作台以及飞书远程通知能力。',
      },
      {
        question: 'Claude 订阅到达 5 小时或周限额怎么办？',
        answer:
          '在 Bot Studio 中，遇到单一执行通道额度受限时，健康中心会以柔和的黄色提醒标明状态，你可以直接切到其他已配置好的模型或账户继续完成工作。',
      },
      {
        question: 'Bot Studio 会修改我项目里的 CLAUDE.md 吗？',
        answer:
          '不会擅自改动。Claude Code 作为执行器运行在你的项目目录中时，会正常读取你写好的 CLAUDE.md 项目规范。',
      },
    ],
    relatedSlugs: ['codex-vs-claude-code', 'codex', 'best-ai-agent-apps'],
  },
  {
    slug: 'codex',
    kind: 'comparison',
    category: 'terminal',
    categoryLabel: '终端与编码',
    eyebrow: '终端与云端沙箱对比',
    title: 'Bot Studio vs Codex：本机原会话收结果 vs 云端异步沙箱',
    description:
      '对比 Bot Studio 与 OpenAI Codex：了解本机多伙伴工作台与 Codex 本地 CLI / 云端任务沙箱的差异，以及如何在 Bot Studio 中直接调度多账号 Codex。',
    cardTitle: 'Bot Studio vs Codex',
    cardSummary:
      'Codex 在本地沙箱编码与云端异步 PR 任务上很出色；Bot Studio 则能把多个 Codex 账号与跨模型伙伴装进同一个本机桌面，并在原会话集中收口。',
    standfirst:
      'OpenAI Codex 把本地沙箱执行和云端异步任务结合得很好。当你希望手里的 Codex 账号能和 Claude、Gemini 或其他工具协同配合，并且成果直接落回桌面原对话时，Bot Studio 能把这些能力串起来。',
    checkedDate: '2026-11-18',
    gradientTone: 'teal',
    sides: {
      a: { name: 'Bot Studio', mark: 'bot-studio', tagline: '本机原会话收口 · 支持多 Codex 账号并行' },
      b: { name: 'Codex', mark: 'codex', tagline: 'OpenAI 本地 CLI 与云端异步编程智能体' },
    },
    shortAnswer:
      '如果你只使用 ChatGPT 订阅里的 Codex，希望在出门前甩几个仓库任务到 OpenAI 云端沙箱慢慢跑测试，Codex 本身就很称职；如果你同时拥有多个 Codex 账号或还想混搭 Claude/Gemini 等伙伴，并在 Mac 上用同一条原对话串联浏览器、工作台与文件交付，Bot Studio 会更顺手。',
    chooseA: {
      heading: '什么时候选 Bot Studio',
      bullets: [
        '你有多个团队或个人 Codex 账号需要按伙伴隔离，且希望 401/限流时能一键复用或切换健康账号。',
        '除了写代码，你还常需要浏览器工作屏人工接管、dsh.fish 可视化工作台和跨软件文件交付。',
        '你希望主脑把任务分派给不同模型与执行器，最后把核验过的结果带回原本那条对话。',
      ],
    },
    chooseB: {
      heading: '什么时候选 Codex',
      bullets: [
        '你深度绑定 ChatGPT Plus / Pro 生态，且非常依赖它在云端容器里离线并行跑长耗时 GitHub PR。',
        '你只需要在命令行里开一个简洁干净的 `workspace-write` 沙箱快速改完当前分支。',
        '你不想配置任何多伙伴协同或可视化工作台，偏好官方单一客户端。',
      ],
    },
    plansNote: {
      heading: '复用你原有的 ChatGPT / Codex 订阅',
      lead: 'Bot Studio 可以直接连接你本机已登录的 Codex CLI 与 App Server，支持安全地在不同伙伴间隔离或按需复用登录态，不增加任何额外模型费用。',
      rivalPolicy: 'Codex 包含在 ChatGPT Plus / Pro / Team 订阅中，或按 OpenAI API 计费。',
    },
    matrixIntro: '本机原会话协同与官方单生态编码工具的 12 项核心对比：',
    matrixRows: [
      { id: 'scene', dimension: '适用场景', sideA: '多伙伴桌面协同、跨模型分工与本地/网页综合交付', sideB: '本地沙箱写代码与云端异步生成 PR', advantage: 'tie' },
      { id: 'models', dimension: '模型与已有订阅', sideA: '接入 Codex 同时混搭 Claude、Gemini、DeepSeek 等模型', sideB: '专注 OpenAI Codex / GPT 系列模型', advantage: 'a' },
      { id: 'runtime', dimension: '运行位置与离线行为', sideA: '本机 Mac 桌面运行，并可按需接入自建 Linux 节点', sideB: '本机 CLI 沙箱 + OpenAI 托管云端容器', advantage: 'tie' },
      { id: 'multi', dimension: '多伙伴分工与交回', sideA: '多伙伴在后台协同跑完后，统一将摘要与文件交回原会话', sideB: '任务列表彼此独立，需人工逐条查看与合并 PR', advantage: 'a' },
      { id: 'workbench', dimension: '工作台与可视化扩展', sideA: 'Awesome Bot 市场 + dsh.fish 5 类插件（含交互式 Workbench）', sideB: '纯文本与 Diff 预览为主，无扩展工作台界面', advantage: 'a' },
      { id: 'takeover', dimension: '接管与人工确认', sideA: '浏览器工作屏可随时人工接管登录/验证并交还继续', sideB: '支持命令行审批或云端任务取消，无实时浏览器接管', advantage: 'a' },
      { id: 'perm', dimension: '权限分级策略', sideA: '4 档细粒度权限（含 Auto 智能授权与 Harvis 主脑审批）', sideB: '沙箱读写策略与命令审批级别控制', advantage: 'a' },
      { id: 'verify', dimension: '交付文件核验', sideA: '原生折叠交付记录卡 + SHA-256 核验 + 一键固定到右栏', sideB: '终端变更摘要与云端 Git Diff 视图', advantage: 'a' },
      { id: 'channels', dimension: '飞书等渠道接入', sideA: '可直连飞书、微信 ClawBot 与 Telegram', sideB: '网页/客户端通知为主，不支持国内即时通讯渠道', advantage: 'a' },
      { id: 'security', dimension: '数据与密钥归属', sideA: '本地 0600 凭据隔离、多账号一键健康检查', sideB: '本地沙箱或上传至 OpenAI 云端执行环境', advantage: 'a' },
      { id: 'pricing', dimension: '费用方式', sideA: '开源免费，直接使用你自己的 Codex / API 额度', sideB: '随 ChatGPT 订阅或 API 按量计费', advantage: 'tie' },
      { id: 'oss', dimension: '开源程度', sideA: '开源免费（MIT）', sideB: 'CLI 开源，云端沙箱与服务端为闭源商业产品', advantage: 'a' },
    ],
    topics: [
      {
        index: 1,
        title: '1. 模型与你已有的订阅',
        leftName: 'Bot Studio',
        leftBody: '支持发现本机全部 Codex 账号目录与健康状态，额度将尽或登录失效时能快速切到就绪账号或其他兼容模型，不耽误手中任务。',
        rightName: 'Codex',
        rightBody: '对 ChatGPT 订阅用户开箱即用，云端任务和本地工具链共享同一套账号体系，但遇到单一模型短板或额度封顶时缺乏跨厂商弹性。',
        advantage: 'a',
      },
      {
        index: 2,
        title: '2. 任务在哪里执行与接管',
        leftName: 'Bot Studio',
        leftBody: '代码、文档、本地工具与浏览器工作屏全部运行在你可控的设备上，需要人工介入时当场点开工作屏处理，不用等云端容器排队。',
        rightName: 'Codex',
        rightBody: '云端沙箱非常适合不占用本地 CPU 的后台 PR 任务，拉起即跑；但在需要访问本地私有服务或交互网页时比较受限。',
        advantage: 'tie',
      },
      {
        index: 3,
        title: '3. 多伙伴如何分工并回到原对话',
        leftName: 'Bot Studio',
        leftBody: '主脑根据任务性质派给 Codex 伙伴写代码、同时派给其他伙伴补测试或审文档，所有产出都整齐落回原本这一条会话。',
        rightName: 'Codex',
        rightBody: '云端可以并行开启多个独立任务卡片，每个卡片产出一份 Diff，但彼此之间默认不协同，也不会自动汇总成最终交付。',
        advantage: 'a',
      },
      {
        index: 4,
        title: '4. 扩展市场、工作台与远程通道',
        leftName: 'Bot Studio',
        leftBody: '拥有 Awesome Bot 角色市场、dsh.fish 5 类插件与右侧交互工作台，并能通过飞书把执行结果实时带到手机上。',
        rightName: 'Codex',
        rightBody: '聚焦 Git 仓库代码修改与测试运行，扩展围绕 MCP 工具展开，定位纯粹但场景较窄。',
        advantage: 'a',
      },
      {
        index: 5,
        title: '5. 数据安全、权限分级与交付核验',
        leftName: 'Bot Studio',
        leftBody: '支持按 Bot 区分多账号凭据隔离、4 档非打扰权限、零消耗健康检查与直观的交付核验卡片。',
        rightName: 'Codex',
        rightBody: '本地 `workspace-write` 沙箱与网络禁行控制做得非常严谨，安全性高；但在多账号管理与交付展示上仍偏工程向。',
        advantage: 'a',
      },
    ],
    faqs: [
      {
        question: '我可以把本机已登录的 Codex 直接接进 Bot Studio 吗？',
        answer:
          '可以。Bot Studio 内置 Codex CLI 与 App Server 接入支持，而且能把不同伙伴隔离到各自的授权目录，或按你确认一键复用已有登录态。',
      },
      {
        question: '如果我的 Codex 账号遇到了 401 失效或限流提示，Bot Studio 会怎么处理？',
        answer:
          'Bot Studio 会以清晰的引导卡提示你重新登录、切换健康的备用账号，或者一键转由其他可用的模型通道继续完成当前回复，避免报错卡死。',
      },
      {
        question: 'Codex 云端沙箱和 Bot Studio 的本地运行能互补吗？',
        answer:
          '完全可以。出门在外用手机派云端 PR 时用 Codex 网页端很方便；回到 Mac 前处理多任务协作、本地项目联调和跨模型工作流时用 Bot Studio 体验更好。',
      },
      {
        question: 'Bot Studio 会改动我原本终端里的 `~/.codex` 配置吗？',
        answer:
          '默认尊重你的本机配置，并在需要隔离多伙伴账号时提供独立目录管理，不会偷偷覆盖你原有的认证文件。',
      },
    ],
    relatedSlugs: ['codex-vs-claude-code', 'claude-code', 'best-ai-agent-apps'],
  },
  {
    slug: 'cursor',
    kind: 'comparison',
    category: 'terminal',
    categoryLabel: '终端与编码',
    eyebrow: '桌面工作台 vs AI 编辑器',
    title: 'Bot Studio vs Cursor：以多伙伴工作台为中心 vs 以编辑器为中心',
    description:
      '对比 Bot Studio 与 Cursor：看清“围绕代码编辑器写代码”和“围绕多伙伴工作台协调所有任务”的定位区别。',
    cardTitle: 'Bot Studio vs Cursor',
    cardSummary:
      'Cursor 的行内补全与编辑器 Diff 手感一流；Bot Studio 则跳出单一代码项目窗口，把多模型伙伴、浏览器接管与交互工作台合为一体。',
    standfirst:
      'Cursor 重新定义了“在编辑器里和 AI 一起写代码”的感觉。但日常工作远不止敲代码：查资料、登后台、写方案、审合同，以及让多位 AI 伙伴各负其责，正是 Bot Studio 补上的那块拼图。',
    checkedDate: '2026-11-18',
    gradientTone: 'brand',
    sides: {
      a: { name: 'Bot Studio', mark: 'bot-studio', tagline: '以多伙伴与交付为中心 · 跨出编辑器边界' },
      b: { name: 'Cursor', mark: 'cursor', tagline: '以代码编辑器为中心的 AI IDE' },
    },
    shortAnswer:
      '如果你每天大部分工作就是盯着某一个代码仓库做函数级开发、依赖实时 Tab 补全和光标跳转，Cursor 是极佳的主力编辑器；如果你的工作跨越多个文件夹、日常需要不同角色协作、要在网页后台接管操作或复用已有模型订阅不再另付 IDE 月费，Bot Studio 更贴合。',
    chooseA: {
      heading: '什么时候选 Bot Studio',
      bullets: [
        '你不希望为固定 IDE 月费或快速耗尽的快速请求额度发愁，想直接用自己的模型订阅和 API。',
        '你的任务横跨写方案、搜集网页信息、跑本地脚本和跨目录改代码，不想被锁在单项目窗口里。',
        '你需要多位专长明确的伙伴同时推进，以及可点击的右侧 Workbench 工作台和交付核验卡。',
        '你想在出门时通过飞书或微信直接让家里的 Mac 跑完任务并回报结果。',
      ],
    },
    chooseB: {
      heading: '什么时候选 Cursor',
      bullets: [
        '你是一名全职软件工程师，需要毫秒级 Tab 自动补全、智能光标预测与细粒度行内代码审查。',
        '你绝大多数任务都在同一个打开的工程目录里，很少需要脱离编辑器的通用办公流。',
        '你喜欢在单一商业订阅里省去所有模型 Key 配置，随时点选主流模型写代码。',
      ],
    },
    plansNote: {
      heading: '不必为两套地方重复交月费',
      lead: 'Bot Studio 免费开源，直接调用你已有的模型 API 或本机 CLI 订阅；你可以继续保留喜欢的任何编辑器（包括 Cursor 或 VS Code），让 Bot Studio 负责外围调度与多伙伴协作。',
      rivalPolicy: 'Cursor 采用月度订阅制（Pro / Ultra 等档位），按快速请求与额度池计费。',
    },
    matrixIntro: '以多伙伴为中心 vs 以代码编辑器为中心，12 项关键对比：',
    matrixRows: [
      { id: 'scene', dimension: '适用场景', sideA: '跨项目协同、研发与日常综合任务、浏览器与文档交付', sideB: '高密度代码编写、Tab 补全与编辑器内局部重构', advantage: 'tie' },
      { id: 'models', dimension: '模型与已有订阅', sideA: '支持自定义 API 及本机十余种 CLI 订阅，零二次加价', sideB: '使用 Cursor 订阅额度池（部分支持自填 Key 但功能受限）', advantage: 'a' },
      { id: 'runtime', dimension: '运行位置与离线行为', sideA: '独立桌面应用，支持本机及自建节点', sideB: '桌面 IDE 为主，配合作业在云端触发的后台 Agent', advantage: 'tie' },
      { id: 'multi', dimension: '多伙伴分工与交回', sideA: '主脑分派专长伙伴各自执行并汇总回原对话', sideB: '同项目内可多开 Agent 标签，但缺乏角色身份与跨项目编排', advantage: 'a' },
      { id: 'workbench', dimension: '工作台与可视化扩展', sideA: 'Awesome Bot 市场 + dsh.fish 5 类插件（含交互 Workbench）', sideB: '继承 VS Code 插件生态，面向编码扩展', advantage: 'tie' },
      { id: 'takeover', dimension: '接管与人工确认', sideA: '独立浏览器工作屏，支持扫码登录等人工实时接管', sideB: '围绕文件 Diff 的接受/拒绝与内置调试预览', advantage: 'a' },
      { id: 'perm', dimension: '权限分级策略', sideA: '4 档权限按伙伴配置，平衡安全与免打扰', sideB: '支持自动运行或终端命令白名单', advantage: 'a' },
      { id: 'verify', dimension: '交付文件核验', sideA: '独立折叠交付记录卡、SHA-256 校验与右栏固定', sideB: '编辑器内文件 Diff 检查与保留', advantage: 'tie' },
      { id: 'channels', dimension: '飞书等渠道接入', sideA: '原生支持飞书、微信 ClawBot 与 Telegram', sideB: '仅部分团队集成（如 Slack），无国内个人常用渠道', advantage: 'a' },
      { id: 'security', dimension: '数据与密钥归属', sideA: '会话、文件与凭据完全留在你自己的设备', sideB: '代码索引与请求经过 Cursor 服务端路由', advantage: 'a' },
      { id: 'pricing', dimension: '费用方式', sideA: '开源免费（MIT），仅支付所选模型商费用', sideB: '商业订阅制（按月付费，超额另计）', advantage: 'a' },
      { id: 'oss', dimension: '开源程度', sideA: '完全开源（MIT）', sideB: '闭源商业应用', advantage: 'a' },
    ],
    topics: [
      {
        index: 1,
        title: '1. 模型与你已有的订阅',
        leftName: 'Bot Studio',
        leftBody: '完全开放你的模型选择权：手头有什么 API 或本机 CLI 会员就直接接什么，不设二次额度墙，也不限制同时启用多少种厂商。',
        rightName: 'Cursor',
        rightBody: '买一份订阅即可在编辑器里切换多款顶级模型，胜在省心；但高级功能（如 Tab 与重度 Agent）深度绑定 Cursor 自家计费池。',
        advantage: 'a',
      },
      {
        index: 2,
        title: '2. 任务在哪里执行与接管',
        leftName: 'Bot Studio',
        leftBody: '不局限在代码编辑框里。无论是打开网页工作屏查数据、整理表格，还是同时操作两个仓库，都能直观接管或交还执行。',
        rightName: 'Cursor',
        rightBody: '在打开某个代码仓库时能发挥全部威力：代码跳转、错误波浪线直达 AI 修复，编辑体验无缝一体。',
        advantage: 'tie',
      },
      {
        index: 3,
        title: '3. 多伙伴如何分工并回到原对话',
        leftName: 'Bot Studio',
        leftBody: '每个 Bot 拥有持久身份、记忆与专长；你把复杂目标丢给主脑，它分头找最合适的伙伴处理并把结果收拢回原会话。',
        rightName: 'Cursor',
        rightBody: '可以在侧栏同时跑多个 Agent 会话，但它们本质上都是同一个编码助手的多个并行窗口，缺少专门的分工角色与跨会话分享流。',
        advantage: 'a',
      },
      {
        index: 4,
        title: '4. 扩展市场、工作台与远程通道',
        leftName: 'Bot Studio',
        leftBody: '支持 Awesome Bot 一键建伙伴与 dsh.fish 交互式 Workbench，甚至能在右栏打开求职、思维导图或合同审核台，再加飞书随时遥控。',
        rightName: 'Cursor',
        rightBody: '拥有庞大的 VS Code 主题、语言插件生态，但在非编程类的可视化交互面板和国内移动渠道上并非目标方向。',
        advantage: 'a',
      },
      {
        index: 5,
        title: '5. 数据安全、权限分级与交付核验',
        leftName: 'Bot Studio',
        leftBody: '请求直接从本机发往你选择的模型通道，不经过第三方 IDE 中转服务；4 档权限和交付核验卡让结果清晰可查。',
        rightName: 'Cursor',
        rightBody: '提供隐私模式等企业安全选项，但在个人日常使用中默认代码上下文会经过 Cursor 后端进行索引与模型转发。',
        advantage: 'a',
      },
    ],
    faqs: [
      {
        question: '用了 Bot Studio 就必须放弃 Cursor 吗？',
        answer:
          '完全不用。很多开发者会用 Cursor 做日常写代码和行内补全，同时把调研、跨项目整理、网页自动化以及多模型协作交给 Bot Studio，甚至让 Bot Studio 里的伙伴和本机 CLI 配合修改同一份本地代码。',
      },
      {
        question: 'Cursor 里也能用 Agent 改很多文件，Bot Studio 的多伙伴有什么不同？',
        answer:
          'Cursor 的 Agent 主要服务于当前这一个打开的工程；而 Bot Studio 里每个伙伴可以绑定最适合它的模型与执行器（比如写作伙伴用 Claude、工程伙伴用 Codex），工作范围覆盖代码、浏览器工作屏、文档工作台与飞书消息。',
      },
      {
        question: 'Bot Studio 支持行内代码 Tab 补全吗？',
        answer:
          '不支持。Bot Studio 是多伙伴任务与交付桌面，并非代码文本编辑器；如果你需要打字时的实时行内补全，配合 Cursor 或 VS Code 一起用是最佳组合。',
      },
      {
        question: '如果我只用自己的 API Key，Cursor 和 Bot Studio 哪个更划算？',
        answer:
          'Bot Studio 本身免费开源，不收平台订阅费；而 Cursor 即使自带 API Key，其核心 Agent 与 Tab 能力仍主要围绕官方订阅体系提供。',
      },
    ],
    relatedSlugs: ['antigravity', 'claude-code', 'best-ai-agent-apps'],
  },
  {
    slug: 'devin',
    kind: 'comparison',
    category: 'cloud',
    categoryLabel: '云端智能体',
    eyebrow: '本地桌面 vs 云端异步同事',
    title: 'Bot Studio vs Devin：复用你已有的模型订阅 vs 云端按量计费',
    description:
      '对比 Bot Studio 与 Cognition Devin：看清本地 Mac 免配置成本与云端虚拟主机按积分计费在控制感、隐私和预算上的差别。',
    cardTitle: 'Bot Studio vs Devin',
    cardSummary:
      'Devin 擅长在云端虚拟机里异步帮团队接 Slack 派单提 PR；Bot Studio 则直接跑在你自己的电脑上，复用现有订阅且无需云端月费。',
    standfirst:
      'Devin 率先把“像雇佣远程同事一样在 Slack 里发任务”变成现实。但对个人开发者和追求数据主权的小团队来说，把本地工作搬上云端虚拟机往往既贵又隔了一层。',
    checkedDate: '2026-11-18',
    gradientTone: 'teal',
    sides: {
      a: { name: 'Bot Studio', mark: 'bot-studio', tagline: '本机直接跑 · 复用已有模型订阅' },
      b: { name: 'Devin', mark: 'devin', tagline: '全托管云端软件工程智能体' },
    },
    shortAnswer:
      '如果你带领一支工程团队，需要标准化的云端容器环境、团队 Slack 随时派发小 Bug 或依赖升级 PR 且预算充足，Devin 的云端托管体验很成熟；如果你想零月费、复用手里已有的大模型订阅、把源码和账号留在自己设备上并实时接管桌面任务，Bot Studio 明显更务实。',
    chooseA: {
      heading: '什么时候选 Bot Studio',
      bullets: [
        '你不想承担团队月费加按计算单元消耗的云端账单，希望直接复用已买好的模型会员或 API。',
        '你的项目依赖本机专用环境、企业内网或私有资料，不方便把全套源码和密钥上传到第三方云主机。',
        '你希望一边看着伙伴在独立浏览器里操作，一边随时人工接管登录或微调方向。',
        '你不仅需要写代码提 PR，还要借助工作台整理方案、审核文档或连接飞书和微信。',
      ],
    },
    chooseB: {
      heading: '什么时候选 Devin',
      bullets: [
        '你们团队需要一个全天待命的云端自动化节点，直接在 Slack 或 Linear 里接工单开 PR。',
        '仓库环境已完全容器化，且你不希望占用同事自己的笔记本算力跑耗时测试。',
        '团队看重统一托管权限审计与共享云端知识库，能接受对应的商业订阅成本。',
      ],
    },
    plansNote: {
      heading: '固定成本和弹性预算的区别',
      lead: 'Bot Studio 软件本身免费开源，你只需要为你真实调用的模型付费，甚至可以直接跑在本机已购买的固定月费 CLI 订阅里，不会出现云端计算单元突然烧光的焦虑。',
      rivalPolicy: 'Devin 采用商业订阅加 ACU（计算单元）用量计费模式，包含云端虚拟机与托管模型成本。',
    },
    matrixIntro: '本地桌面多伙伴与云端虚拟主机智能体的 12 项核心差异：',
    matrixRows: [
      { id: 'scene', dimension: '适用场景', sideA: '个人与小团队日常研发、办公、浏览器协同与本地交付', sideB: '团队异步工单处理、标准化仓库自动提 PR', advantage: 'tie' },
      { id: 'models', dimension: '模型与已有订阅', sideA: '自由混搭已有订阅（Claude/Codex/Gemini）及自定义 API', sideB: '封闭使用平台内置编排模型，无法自带会员账号', advantage: 'a' },
      { id: 'runtime', dimension: '运行位置与离线行为', sideA: '本机 Mac 直接运行（免 Docker），可选连自建节点', sideB: '完全运行在 Devin 云端托管虚拟机', advantage: 'a' },
      { id: 'multi', dimension: '多伙伴分工与交回', sideA: '主脑调度多角色分工并回传原会话，支持消息悬停接力', sideB: '以单个 Devin 会话接单个工单为主，可多开实例但各自独立', advantage: 'a' },
      { id: 'workbench', dimension: '工作台与可视化扩展', sideA: 'Awesome Bot 市场 + dsh.fish 5 类插件与右侧交互 Workbench', sideB: '提供云端 IDE/浏览器/终端监控标签页，偏研发审计', advantage: 'tie' },
      { id: 'takeover', dimension: '接管与人工确认', sideA: '独立浏览器工作屏即时人工接管与交还，零云端延迟', sideB: '支持通过网页控制台接管远程桌面浏览器', advantage: 'a' },
      { id: 'perm', dimension: '权限分级策略', sideA: '4 档权限策略，精准决定哪些动作自动放行或需确认', sideB: '云端沙箱隔离与人工确认节点', advantage: 'a' },
      { id: 'verify', dimension: '交付文件核验', sideA: '交付记录卡汇总变更、SHA-256 核验并支持本地一键打开', sideB: '以 GitHub Pull Request 与测试报告作为交付终点', advantage: 'tie' },
      { id: 'channels', dimension: '飞书等渠道接入', sideA: '支持飞书、微信 ClawBot 与 Telegram', sideB: '以 Slack、GitHub、Linear 等海外团队工具为主', advantage: 'a' },
      { id: 'security', dimension: '数据与密钥归属', sideA: '源码、文件与凭据全留本地，不出私密容器', sideB: '代码、环境变量与知识库托管于 Devin 云平台', advantage: 'a' },
      { id: 'pricing', dimension: '费用方式', sideA: '开源免费，无平台抽成与计算单元计时费', sideB: '商业订阅 + 按 ACU 计算单元计费', advantage: 'a' },
      { id: 'oss', dimension: '开源程度', sideA: '完全开源（MIT）', sideB: '闭源商业 SaaS 服务', advantage: 'a' },
    ],
    topics: [
      {
        index: 1,
        title: '1. 模型与你已有的订阅',
        leftName: 'Bot Studio',
        leftBody: '完全尊重你的现有投入。把手里已有的模型会员或 API 接进来即可长期跑，日常修小问题不心疼算力计时。',
        rightName: 'Devin',
        rightBody: '你买到的是一整套“虚拟机 + 编排模型”服务，免去底层选型麻烦，但每次长循环排错都会持续消耗平台额度。',
        advantage: 'a',
      },
      {
        index: 2,
        title: '2. 任务在哪里执行与接管',
        leftName: 'Bot Studio',
        leftBody: '直接运行在你面前的 Mac 上，能直接读取本地未提交草稿、私有字体、本地数据库，人工接管响应即时流畅。',
        rightName: 'Devin',
        rightBody: '需要先把仓库和依赖脚本配进云端镜像；配置妥当后最大的好处是不占用你本地电脑任何性能，关机也能继续跑。',
        advantage: 'tie',
      },
      {
        index: 3,
        title: '3. 多伙伴如何分工并回到原对话',
        leftName: 'Bot Studio',
        leftBody: '你可以同时养一组各司其职的伙伴，让擅长分析的查原因、擅长工程的改代码、擅长表达的写汇报，最后回到同一条对话收口。',
        rightName: 'Devin',
        rightBody: '更像同时给多个云端克隆体分配不同的 Jira / Linear 任务卡，彼此之间缺少面向个人工作流的统一主脑汇总。',
        advantage: 'a',
      },
      {
        index: 4,
        title: '4. 扩展市场、工作台与远程通道',
        leftName: 'Bot Studio',
        leftBody: '除研发外还兼顾求职、思维导图、合同审核等 Workbench 交互界面，且深度支持飞书与微信 ClawBot。',
        rightName: 'Devin',
        rightBody: '生态紧贴 GitHub、Slack、Linear 等研发协作链，适合纯软件工程团队自动化。',
        advantage: 'a',
      },
      {
        index: 5,
        title: '5. 数据安全、权限分级与交付核验',
        leftName: 'Bot Studio',
        leftBody: '敏感凭据留在本机，4 档权限随时可调，交付记录自带变更清单与核验状态，让你一眼看清改了什么。',
        rightName: 'Devin',
        rightBody: '在云端通过沙箱容器与企业 SOC2 体系保护租户隔离，但仍需信任第三方云平台保管项目快照。',
        advantage: 'a',
      },
    ],
    faqs: [
      {
        question: 'Bot Studio 能像 Devin 那样在我合上电脑后继续干活吗？',
        answer:
          '桌面版默认在你的 Mac 上运行；如果你确实需要 24 小时远程执行，只需连接一台自己的 Linux 服务器或 Docker 节点，即可获得同样常驻在线的体验，同时依然免去高昂云端 SaaS 费用。',
      },
      {
        question: '个人开发者有必要用 Devin 还是 Bot Studio？',
        answer:
          '对绝大多数个人开发者来说，本地 Mac + 自己已有的模型订阅 + Bot Studio 在速度、私密性和长期费用上都更有优势。',
      },
      {
        question: 'Bot Studio 怎么确保伙伴改完代码不会乱删我的本地文件？',
        answer:
          '通过 4 档权限策略与可展开的交付记录卡：你可以把高危操作设为“请求确认”或“Auto 智能授权”，每轮任务完成后还能直接在卡片里核对新增和修改了哪些文件。',
      },
      {
        question: 'Bot Studio 支持团队一起用吗？',
        answer:
          '支持通过飞书群或各自本机部署协作；如果你需要多人共享的集中后台，也可以结合自建节点来统一运行。',
      },
    ],
    relatedSlugs: ['manus', 'codex', 'best-ai-agent-apps'],
  },
  {
    slug: 'manus',
    kind: 'comparison',
    category: 'cloud',
    categoryLabel: '云端智能体',
    eyebrow: '本机掌控 vs 云端通用沙箱',
    title: 'Bot Studio vs Manus：本机文件与工作屏随时接管 vs 云端沙箱',
    description:
      '对比 Bot Studio 与 Manus：一个是扎根 Mac 本机、可接已有订阅与本地文件的多伙伴桌面；一个是随时在网页与手机端启动的云端沙箱。',
    cardTitle: 'Bot Studio vs Manus',
    cardSummary:
      'Manus 在手机与网页端零配置跑通用任务非常方便；Bot Studio 则直接连着你的本地文件、已有模型订阅与可随时接管的浏览器工作屏。',
    standfirst:
      'Manus 让很多非技术用户第一次直观感受到“把一件事整包交给 AI 在云端浏览器和虚拟机里做完”是什么体验。而 Bot Studio 把同样的自主执行能力带回了你自己的电脑上——不用上传私人文件，也不用按任务积分反复充值。',
    checkedDate: '2026-11-18',
    gradientTone: 'indigo',
    sides: {
      a: { name: 'Bot Studio', mark: 'bot-studio', tagline: '本机文件直达 · 浏览器工作屏即时接管' },
      b: { name: 'Manus', mark: 'manus', tagline: '网页与移动端托管云端通用智能体' },
    },
    shortAnswer:
      '如果你手边只有手机或别人的电脑，想让云端沙箱帮你上网查公开资料、做一份通用展示报告并打包下载，Manus 上手极快；如果你的资料本来就在自己 Mac 上、需要操作你已经登录好的工作后台、或者想用自己的模型订阅长期跑日常与研发任务，Bot Studio 更贴近真实工作台。',
    chooseA: {
      heading: '什么时候选 Bot Studio',
      bullets: [
        '你要处理的文件、代码库或素材就在自己电脑里，不想一趟趟往云端传附件再打包下载。',
        '网页操作经常遇到公司内网、扫码登录或短信验证，需要直接在本地浏览器工作屏点一下接管。',
        '你已经买了模型会员或 API，想告别云端任务积分见底的束缚，长期低成本使用。',
        '你希望固定一群各司其职的伙伴，并在右侧工作台与飞书里持续协作。',
      ],
    },
    chooseB: {
      heading: '什么时候选 Manus',
      bullets: [
        '你经常需要在手机端或纯浏览器里临时发起一份公开信息调研或旅行/市场汇报。',
        '你完全不想管理任何本机应用、API Key 或本地文件夹权限，追求打开网页就能跑。',
        '任务涉及的资料都是公开网络内容或可放心上传的独立附件。',
      ],
    },
    plansNote: {
      heading: '自有订阅自由组合 vs 积分消耗',
      lead: '在 Bot Studio 里，你可以按角色选性价比最高的模型（例如简单整理用轻量模型、深度分析用强模型），完全走自己的订阅或 API，用多久都心里有数。',
      rivalPolicy: 'Manus 采用会员订阅与任务积分消耗模式，复杂长任务会消耗较多积分。',
    },
    matrixIntro: '扎根本机桌面与托管云端沙箱的 12 项体验差异：',
    matrixRows: [
      { id: 'scene', dimension: '适用场景', sideA: '本地文件整理、研发编程、多伙伴协同与需登录后台的日常任务', sideB: '云端公开信息调研、临时报告与表格生成', advantage: 'tie' },
      { id: 'models', dimension: '模型与已有订阅', sideA: '自由对接已有模型订阅、本机 CLI 与自定义接口', sideB: '统一使用平台调度模型，无法自带会员账号', advantage: 'a' },
      { id: 'runtime', dimension: '运行位置与离线行为', sideA: '本机 Mac 直接读写指定工作区，历史与产物离线可读', sideB: '运行在云端临时容器，依赖网络连接', advantage: 'a' },
      { id: 'multi', dimension: '多伙伴分工与交回', sideA: '主脑分派不同专长伙伴协同完成，统一回到原会话', sideB: '单任务沙箱内置多步规划，但缺少长期稳定的自定义伙伴团队', advantage: 'a' },
      { id: 'workbench', dimension: '工作台与可视化扩展', sideA: 'Awesome Bot 市场 + dsh.fish 5 类插件与右侧交互 Workbench', sideB: '云端任务回放面板与成品网页/文件导出', advantage: 'a' },
      { id: 'takeover', dimension: '接管与人工确认', sideA: '独立浏览器工作屏可随时人工接管并无缝交还', sideB: '支持在云端浏览器接管操作，受网络延迟与远程会话限制', advantage: 'a' },
      { id: 'perm', dimension: '权限分级策略', sideA: '4 档权限策略，精准守护本机目录与工具调用', sideB: '云端容器默认隔离，几乎无需本机权限管理', advantage: 'tie' },
      { id: 'verify', dimension: '交付文件核验', sideA: '折叠式交付记录卡直接对齐本地文件与改动核验', sideB: '以云端生成物打包下载或在线预览为主', advantage: 'a' },
      { id: 'channels', dimension: '飞书等渠道接入', sideA: '支持飞书、微信 ClawBot 与 Telegram 直接对话调度', sideB: '网页端、App 端与部分邮件/共享链接触发', advantage: 'a' },
      { id: 'security', dimension: '数据与密钥归属', sideA: '本地工作区与账号凭据不出你的设备', sideB: '上传素材与执行过程留存在云端沙箱环境中', advantage: 'a' },
      { id: 'pricing', dimension: '费用方式', sideA: '开源免费（MIT），仅承担自选模型商实际费用', sideB: '会员月费 + 积分按任务复杂度消耗', advantage: 'a' },
      { id: 'oss', dimension: '开源程度', sideA: '完全开源（MIT）', sideB: '闭源商业 SaaS 产品', advantage: 'a' },
    ],
    topics: [
      {
        index: 1,
        title: '1. 模型与你已有的订阅',
        leftName: 'Bot Studio',
        leftBody: '支持多路模型并存，你已经付费的账号都能直接接进来；任务切分给更省的模型时，再长的工作流也不怕积分突然告罄。',
        rightName: 'Manus',
        rightBody: '你无需了解任何模型名字或接口参数，交积分就能用；缺点也在于没有自选权和透明的单步成本可控感。',
        advantage: 'a',
      },
      {
        index: 2,
        title: '2. 任务在哪里执行与接管',
        leftName: 'Bot Studio',
        leftBody: '文件本来就在本机工作区里，改完即得，不用反复上传下载；本地独立浏览器工作屏遇到登录验证时点一下就能接手输密码。',
        rightName: 'Manus',
        rightBody: '不挑设备、手机打开浏览器就能发起任务，特别适合人在外面应急出份通用稿件，但无法直接触达你电脑里的本地工程。',
        advantage: 'tie',
      },
      {
        index: 3,
        title: '3. 多伙伴如何分工并回到原对话',
        leftName: 'Bot Studio',
        leftBody: '你可以长期沉淀自己的伙伴团队：谁负责初稿、谁负责核对数据、谁负责写脚本，各走各最擅长的通道，结果在主会话汇合。',
        rightName: 'Manus',
        rightBody: '每次任务开一个独立沙箱完成交付，用完即走，不太适合在同一组长期记住你习惯的伙伴间持续接力。',
        advantage: 'a',
      },
      {
        index: 4,
        title: '4. 扩展市场、工作台与远程通道',
        leftName: 'Bot Studio',
        leftBody: 'Awesome Bot 市场一键建角 + dsh.fish 5 类交互工作台插件 + 飞书/微信直连，让日常复用率极高。',
        rightName: 'Manus',
        rightBody: '内置网页浏览、代码运行与文档导出工具集，开箱一体，但不支持第三方本地交互工作台插件扩展。',
        advantage: 'a',
      },
      {
        index: 5,
        title: '5. 数据安全、权限分级与交付核验',
        leftName: 'Bot Studio',
        leftBody: '本地凭据与文件留在本机，4 档权限随时切换，交付记录卡能清楚核对本轮新建与改动的每一个本地文件。',
        rightName: 'Manus',
        rightBody: '用云端隔离换取免本地风险，但在处理敏感合同、财务表或公司内部代码时，很多团队更希望数据全程不出本机。',
        advantage: 'a',
      },
    ],
    faqs: [
      {
        question: 'Bot Studio 也能像 Manus 那样自动上网查资料并整理成文档吗？',
        answer:
          '可以。Bot Studio 为每个伙伴配备了独立的浏览器工作屏与文件读写能力，可以上网查资料、抓取整理内容并直接写入你指定的本地文件夹生成报告。',
      },
      {
        question: '如果我想在手机上给 Bot Studio 下任务怎么办？',
        answer:
          '把你的 Bot 接入飞书、微信 ClawBot 或 Telegram 即可，在手机上发一句话，家里的 Mac 或自建节点就会跑完任务并把成果回传到聊天窗口。',
      },
      {
        question: '不会写代码的话，Bot Studio 上手会比 Manus 难吗？',
        answer:
          '安装好 Bot Studio 后，打开 Awesome Bot 市场就能一键创建现成的写作、调研或办公伙伴，填入你常用的模型接口或连接已有本机工具即可开始，日常对话就像聊工作一样自然。',
      },
      {
        question: '为什么不建议把公司敏感文件放到纯云端沙箱里？',
        answer:
          '合同、客户名单或未公开源码上传到第三方容器会增加泄露面；在 Bot Studio 里全程本地运行并直连你自己的安全模型通道，边界更清晰可控。',
      },
    ],
    relatedSlugs: ['devin', 'openclaw', 'best-ai-agent-apps'],
  },
  {
    slug: 'antigravity',
    kind: 'comparison',
    category: 'terminal',
    categoryLabel: '终端与编码',
    eyebrow: '开放混搭生态 vs 单一 IDE 生态',
    title: 'Bot Studio vs Antigravity：多模型多执行器自由混搭 vs 单一 IDE 生态',
    description:
      '对比 Bot Studio 与 Antigravity：了解开放混搭十余种本机 CLI 执行器与工作台的桌面方案，和深度一体化 AI IDE 各自的取舍。',
    cardTitle: 'Bot Studio vs Antigravity',
    cardSummary:
      'Antigravity 将计划编排、代码编辑与内置浏览器验证紧密焊在单款 IDE 中；Bot Studio 则能自由混搭多家模型与本机 CLI，覆盖代码之外的多伙伴日常。',
    standfirst:
      'Antigravity 把 AI 代理、代码编辑器与浏览器预览整合进了一个现代化的研发界面里。而 Bot Studio 选择了另一条开放路线：不把你锁在单一厂商的模型或编辑器里，而是让你把手里所有的好工具、好订阅编排成一支桌面团队。',
    checkedDate: '2026-11-18',
    gradientTone: 'slate',
    sides: {
      a: { name: 'Bot Studio', mark: 'bot-studio', tagline: '多模型多执行器自由混搭 · 开放桌面生态' },
      b: { name: 'Antigravity', mark: 'antigravity', tagline: '计划驱动的一体化 AI 原生 IDE' },
    },
    shortAnswer:
      '如果你主力使用 Gemini 等生态模型、喜欢在同一个 IDE 里看计划产物并一边写代码一边让内置浏览器跑验收，Antigravity 的一体化工作流十分流畅；如果你同时用着 Codex、Claude Code、Gemini CLI 与 DeepSeek，需要让多个不同定位的伙伴协同处理研发与非研发任务，并接入工作台插件与飞书渠道，Bot Studio 更开放灵活。',
    chooseA: {
      heading: '什么时候选 Bot Studio',
      bullets: [
        '你不想被绑定在某一家厂商或单款 IDE 里，想把本机已有的 Claude Code、Codex、Gemini CLI 等十余种工具一起调度起来。',
        '你需要把调研、产品规划、文案审校和代码修改分成多位伙伴协作，再用悬停分享和交互工作台串联成果。',
        '你希望拥有飞书/微信移动收发、健康中心零消耗自检，以及完全开源可掌控的本地数据。',
      ],
    },
    chooseB: {
      heading: '什么时候选 Antigravity',
      bullets: [
        '你绝大多数工作就是软件开发，喜欢在单一全功能 IDE 里完成编码、终端与浏览器端到端自测。',
        '你深度认可其自带的计划/实现文档产物流与统一账号体验，不想自己拼接多套工具链。',
        '你主要依托其集成的模型配额开展日常开发。',
      ],
    },
    plansNote: {
      heading: '开放生态不绑定任何单一账号',
      lead: 'Bot Studio 可以把你原有的 Antigravity CLI、Gemini CLI、Codex、Claude Code 与各类兼容 API 统统收为己用，哪条通道状态好、额度宽裕就用哪条。',
      rivalPolicy: 'Antigravity 围绕自身账号体系与集成模型配额提供一体化 IDE 体验。',
    },
    matrixIntro: '开放多执行器桌面与一体化 AI IDE 的 12 项直观对比：',
    matrixRows: [
      { id: 'scene', dimension: '适用场景', sideA: '多伙伴协同研发、办公工作台与跨渠道任务交付', sideB: '聚焦全栈开发的计划驱动型 AI IDE', advantage: 'tie' },
      { id: 'models', dimension: '模型与已有订阅', sideA: '兼容各类 API，并可接入 Codex/Claude/Gemini/Antigravity CLI 等', sideB: '主要使用 IDE 内置集成的模型与配额计划', advantage: 'a' },
      { id: 'runtime', dimension: '运行位置与离线行为', sideA: '原生 Mac 桌面应用，支持连接自建 Linux 节点', sideB: '本机桌面 AI IDE', advantage: 'tie' },
      { id: 'multi', dimension: '多伙伴分工与交回', sideA: '主脑分派专长伙伴后台协作，成果统一落回原会话', sideB: '支持多任务面板并行，但角色与能力仍固定在 IDE 代理内', advantage: 'a' },
      { id: 'workbench', dimension: '工作台与可视化扩展', sideA: 'Awesome Bot 市场 + dsh.fish 5 类插件（含交互式 Workbench）', sideB: 'IDE 扩展插件与内置产物预览视图', advantage: 'a' },
      { id: 'takeover', dimension: '接管与人工确认', sideA: '独立浏览器工作屏可人工接管，4 档权限随时调节', sideB: '内置浏览器与代码变更审批流', advantage: 'tie' },
      { id: 'perm', dimension: '权限分级策略', sideA: '4 档细粒度权限 + Harvis 主脑智能审查', sideB: '终端命令与文件写入审批策略', advantage: 'a' },
      { id: 'verify', dimension: '交付文件核验', sideA: '折叠式交付记录卡展示变更摘要、SHA-256 核验与快速打开', sideB: '产物文档（Artifact）与编辑器 Diff 审查', advantage: 'tie' },
      { id: 'channels', dimension: '飞书等渠道接入', sideA: '支持飞书、微信 ClawBot 与 Telegram', sideB: '专注桌面 IDE 内交互，无国内 IM 消息通道', advantage: 'a' },
      { id: 'security', dimension: '数据与密钥归属', sideA: '本地 0600 存储与多账号隔离，健康中心零消耗排查', sideB: '依赖 IDE 账号体系与内置后端连接', advantage: 'a' },
      { id: 'pricing', dimension: '费用方式', sideA: '开源免费（MIT），仅按自选模型消费', sideB: '依托产品账号配额或订阅档位', advantage: 'a' },
      { id: 'oss', dimension: '开源程度', sideA: '完全开源（MIT）', sideB: '闭源商业 IDE 产品', advantage: 'a' },
    ],
    topics: [
      {
        index: 1,
        title: '1. 模型与你已有的订阅',
        leftName: 'Bot Studio',
        leftBody: '不站队任何单一模型厂商，也不替模型设限；甚至还能把 Antigravity CLI 与 Claude Code、Codex 一起装进同一个团队里互补长短。',
        rightName: 'Antigravity',
        rightBody: '依托统一账号体验开箱即用，减少模型切换心智负担；但当你偏爱的其他模型更有优势或配额见底时，灵活性相对受限。',
        advantage: 'a',
      },
      {
        index: 2,
        title: '2. 任务在哪里执行与接管',
        leftName: 'Bot Studio',
        leftBody: '独立应用跑在 Mac 本机，浏览器工作屏和终端都能实时查看、接管、交还；需要远程时也可挂接自有服务器。',
        rightName: 'Antigravity',
        rightBody: '编辑器、终端与浏览器三合一嵌在 IDE 内部，调试前端页面和联调接口时同屏操作非常顺手。',
        advantage: 'tie',
      },
      {
        index: 3,
        title: '3. 多伙伴如何分工并回到原对话',
        leftName: 'Bot Studio',
        leftBody: '一个主脑统筹，按需唤起写代码的、审文档的、跑浏览器的伙伴同时干活，结果回收到主对话里一目了然。',
        rightName: 'Antigravity',
        rightBody: '能同时打开多个代理工作流，但主要还是围绕代码仓库的开发任务，缺少独立的非研发角色协同体验。',
        advantage: 'a',
      },
      {
        index: 4,
        title: '4. 扩展市场、工作台与远程通道',
        leftName: 'Bot Studio',
        leftBody: 'dsh.fish 的 Workbench 工作台能把复杂任务变成可视化界面来操作，再加上飞书和微信通道，覆盖开发之外更多场景。',
        rightName: 'Antigravity',
        rightBody: '兼容丰富的编辑器插件体系，专注优化开发者在写代码阶段的效率。',
        advantage: 'a',
      },
      {
        index: 5,
        title: '5. 数据安全、权限分级与交付核验',
        leftName: 'Bot Studio',
        leftBody: '本地开源可控、4 档权限、零消耗健康排查以及交付记录卡，让团队对每一次本地修改都心里有底。',
        rightName: 'Antigravity',
        rightBody: '自带计划产物与检查清单机制，开发审核感强，但闭源形态与账号绑定程度更高。',
        advantage: 'a',
      },
    ],
    faqs: [
      {
        question: '我可以把本机的 Antigravity CLI 接入 Bot Studio 一起用吗？',
        answer:
          '可以。Bot Studio 已适配多种主流本机 CLI 执行器，你可以让它和 Codex、Claude Code 并排出现在你的伙伴列表里。',
      },
      {
        question: '在浏览器自动验证网页这件事上，两者有什么差别？',
        answer:
          'Antigravity 侧重开发调试期间的内置浏览器验证；Bot Studio 为每个伙伴提供独立的浏览器工作屏，同样适合日常网页办公、表单操作和需要人工扫码接管的真实业务场景。',
      },
      {
        question: '如果我既要写代码，又要处理大量文档、表格和团队沟通，选哪个更合适？',
        answer:
          '建议把写代码的部分交给趁手的编辑器（或经由 Bot Studio 调度对应编码工具），而把日常跨文件、多角色汇总与飞书同步交给 Bot Studio。',
      },
      {
        question: 'Bot Studio 后续会像商业 IDE 那样对基础功能收费吗？',
        answer:
          '不会。Bot Studio 核心桌面应用遵循 MIT 协议开源，模型与执行器均由你自主选择连接。',
      },
    ],
    relatedSlugs: ['cursor', 'claude-code', 'best-ai-agent-apps'],
  },
  {
    slug: 'codex-vs-claude-code',
    kind: 'matchup',
    category: 'terminal',
    categoryLabel: '终端与编码',
    eyebrow: '两大编码智能体横向对比',
    title: 'Codex vs Claude Code：两大编码智能体深度对比',
    description:
      '客观对比 OpenAI Codex 与 Anthropic Claude Code 的优势、订阅策略、执行沙箱与适合场景，并说明如何让它们在 Bot Studio 里一起协同工作。',
    cardTitle: 'Codex vs Claude Code',
    cardSummary:
      '两大命令行编程智能体各有绝活：Claude Code 长于深度仓库推理与规范遵循，Codex 长于本机沙箱安全与云端并行 PR——在 Bot Studio 里你不必二选一。',
    standfirst:
      '许多开发者都在纠结：日常写代码到底选 OpenAI Codex 还是 Anthropic Claude Code？这篇对比不偏向任何一方，拆解两者最真实的强项与局限——以及如何把它们装进同一个桌面工作台配合干活。',
    checkedDate: '2026-11-18',
    gradientTone: 'indigo',
    sides: {
      a: { name: 'Codex', mark: 'codex', tagline: 'OpenAI 本地沙箱 + 云端异步 PR' },
      b: { name: 'Claude Code', mark: 'claude-code', tagline: 'Anthropic 深度终端重构专家' },
    },
    shortAnswer:
      '如果你平时用 ChatGPT 订阅较多、喜欢安全的本地目录沙箱并且常需要在云端甩几个独立 PR 任务并行跑测试，Codex 更对胃口；如果你追求超大型仓库的一口气深度理解、严丝合缝的 `CLAUDE.md` 项目规范遵循以及极其自然的多文件架构重构，Claude Code 往往更有手感。',
    chooseA: {
      heading: '什么时候选 Codex',
      bullets: [
        '你本来就订阅了 ChatGPT Plus / Pro，希望不额外加开一张账单直接写代码。',
        '你非常看重本机执行的目录沙箱隔离（如默认限制网络与工作区外写入），以及把任务异步丢到云端沙箱开 PR。',
        '你常写逻辑清晰、边界明确的功能模块、脚本工具或单元测试补全。',
      ],
    },
    chooseB: {
      heading: '什么时候选 Claude Code',
      bullets: [
        '你要在陌生而庞大的遗留仓库里梳理上下游调用链，一次性修改十几个联动文件。',
        '你们团队已经在仓库里维护了详尽的 `CLAUDE.md` 规范，看重模型对复杂指令细节的高遵循度。',
        '你手头已经有 Claude Pro / Max 订阅，且主要在本地终端窗口直接完成交付。',
      ],
    },
    plansNote: {
      heading: '两者都能复用订阅，且能共存在同一个桌面端里',
      lead: 'Codex 随 ChatGPT 订阅或 OpenAI API 使用，Claude Code 随 Claude 订阅或 Anthropic API 使用。各自都有 5 小时或周窗口配额限制，因此同时保留两者的开发者越来越多。',
      rivalPolicy: '把两位一起接入 Bot Studio 后，主脑可以自动按任务特性派单，一家触发限流时也能无缝让另一位接手。',
    },
    matrixIntro: '从编码习惯、沙箱机制到日常额度体验，Codex 与 Claude Code 的 12 项中立对照：',
    matrixRows: [
      { id: 'scene', dimension: '适用场景', sideA: '清晰明确的功能实现、单测编写与云端并行 PR 任务', sideB: '大型仓库深度梳理、复杂架构重构与长程排查', advantage: 'tie' },
      { id: 'models', dimension: '模型与已有订阅', sideA: 'OpenAI Codex / GPT 系列 · 随 ChatGPT 订阅或 API', sideB: 'Anthropic Claude 系列 · 随 Claude 订阅或 API', advantage: 'tie' },
      { id: 'runtime', dimension: '运行位置与离线行为', sideA: '本机终端 App Server 沙箱 + OpenAI 云端容器', sideB: '本机终端与编辑器终端面板', advantage: 'tie' },
      { id: 'multi', dimension: '多伙伴分工与交回', sideA: '云端支持多任务并跑，但彼此无直接对话汇总', sideB: '单会话可派生子代理查代码，但限于同一模型生态', advantage: 'tie' },
      { id: 'workbench', dimension: '工作台与可视化扩展', sideA: '支持 MCP 与桌面 companion 工具，无通用交互工作台', sideB: '支持 MCP、斜杠命令与 Hook，纯终端交互', advantage: 'tie' },
      { id: 'takeover', dimension: '接管与人工确认', sideA: '支持命令审批模式与云端任务中止/查看', sideB: '终端内实时暂停、纠正思路与分步确认', advantage: 'tie' },
      { id: 'perm', dimension: '权限分级策略', sideA: '细粒度 `read-only` / `workspace-write` / `full-access` 沙箱', sideB: '基于允许列表的工具权限与会话级授权开关', advantage: 'tie' },
      { id: 'verify', dimension: '交付文件核验', sideA: '本地直接落盘可查，云端以测试日志和 PR Diff 呈现', sideB: '终端输出变更总结，配合 Git 状态核对', advantage: 'tie' },
      { id: 'channels', dimension: '飞书等渠道接入', sideA: '官方网页与桌面通知为主，不含国内 IM 渠道', sideB: '以本机与官方端体验为主，不含国内 IM 渠道', advantage: 'tie' },
      { id: 'security', dimension: '数据与密钥归属', sideA: '本地沙箱保护严格；云端任务需将仓库授权至 OpenAI 云', sideB: '代码始终在本机读写，请求发往 Anthropic 接口', advantage: 'tie' },
      { id: 'pricing', dimension: '费用方式', sideA: '包含于 ChatGPT Plus / Pro 或按 API 计费', sideB: '包含于 Claude Pro / Max 或按 API 计费', advantage: 'tie' },
      { id: 'oss', dimension: '开源程度', sideA: 'CLI 部分开源，云端与服务端闭源', sideB: 'CLI 主体闭源商业产品（规范与部分集成开源）', advantage: 'tie' },
    ],
    topics: [
      {
        index: 1,
        title: '1. 模型与你已有的订阅',
        leftName: 'Codex',
        leftBody: '对 ChatGPT 现有付费用户几乎零新增成本，日常改写函数和跑测试的性价比很高；支持通过多种认证目录区分不同团队账号。',
        rightName: 'Claude Code',
        rightBody: 'Max 与 Pro 用户可以直接抵扣高频研发消耗；在连续数小时的复杂重构任务上，模型的长上下文连贯性非常突出。',
        advantage: 'tie',
      },
      {
        index: 2,
        title: '2. 任务在哪里执行与接管',
        leftName: 'Codex',
        leftBody: '强项在于兼顾“本地硬沙箱”和“云端容器”。在本地怕它误删系统目录？沙箱默认就锁死了写入边界。',
        rightName: 'Claude Code',
        rightBody: '直接扎根你的本机项目终端，能顺手调用你本地的数据库、Docker、编译器与私有脚本，交互节奏极快。',
        advantage: 'tie',
      },
      {
        index: 3,
        title: '3. 多伙伴如何分工并回到原对话',
        leftName: 'Codex',
        leftBody: '擅长同时丢出三五个互不干扰的小任务各自跑通，但如果你想让它和另一位不同风格的评审助手配合，单靠命令行并不直观。',
        rightName: 'Claude Code',
        rightBody: '可以在主线程里悄悄派几个只读子代理去翻不同模块的源码，最后回到主会话统一动手改，内部连贯性很强。',
        advantage: 'tie',
      },
      {
        index: 4,
        title: '4. 扩展市场、工作台与远程通道',
        leftName: 'Codex',
        leftBody: '都能通过 MCP 接入外部文档或数据库查询工具；不过界面依然保持轻量代码窗口风格，缺少面向非编码场景的工作台。',
        rightName: 'Claude Code',
        rightBody: '依靠自定义斜杠命令和 Hook 把工程流水线自动化做得很深，但在图形化面板和飞书等移动消息通道上需要外部工具补齐。',
        advantage: 'tie',
      },
      {
        index: 5,
        title: '5. 数据安全、权限分级与交付核验',
        leftName: 'Codex',
        leftBody: '默认沙箱机制降低了意外改动项目外文件的风险，结构化的 JSON 事件流也很适合被上层工作台接管封装。',
        rightName: 'Claude Code',
        rightBody: '对项目级 `.claude` 权限配置支持完善，能够精准放行只读命令、拦截危险写操作。',
        advantage: 'tie',
      },
    ],
    synergyNote:
      '其实你不必二选一：在 Bot Studio 中，你可以同时接入本机已登录的 Codex 和 Claude Code——让擅长架构梳理与代码审校的 Claude Code 伙伴打头阵，再让擅长快速补丁与测试验证的 Codex 伙伴紧跟交付，两份结果自动回到同一个桌面工作台会话里，一方触及配额上限时另一方也能即时接手。',
    faqs: [
      {
        question: '预算只够开一份会员的话，先开 Codex 还是 Claude Code？',
        answer:
          '看你平时非编程用途多不多：如果还要常用通用 ChatGPT 对话和图像等功能，ChatGPT 订阅顺带用 Codex 更划算；如果全天主力做复杂源码重构与工程设计，Claude Pro / Max 配合 Claude Code 的编码体验往往更稳。',
      },
      {
        question: '在 Bot Studio 里怎么让 Codex 和 Claude Code 配合干活？',
        answer:
          '新建两个不同专长的 Bot 伙伴，分别绑定本机已登录的 Codex 与 Claude Code 执行器即可。你可以直接把主脑或某位伙伴的输出悬停“+上下文 / 分享”给另一位，也可以让主脑自动派工后在原会话汇总。',
      },
      {
        question: '在 Bot Studio 里调用它们会额外多收模型费用吗？',
        answer:
          '不会。Bot Studio 直接驱动你本机已有的 CLI 登录态，消耗的仍然是你原本账户里的订阅额度。',
      },
      {
        question: '如果我还有 Gemini CLI 或 DeepSeek API，也能一起加进来吗？',
        answer:
          '完全可以。Bot Studio 支持同时挂载十余种本机 CLI 与任意兼容 API，你可以为调研、写作、写代码分别挑最顺手的那一个。',
      },
    ],
    relatedSlugs: ['claude-code', 'codex', 'best-ai-agent-apps'],
  },
]

export function getCompareArticle(slug: string): CmpArticle | undefined {
  return COMPARE_ARTICLES.find(item => item.slug === slug)
}

export function getHubArticles(): { spotlight: CmpArticle; duels: CmpArticle[] } {
  const spotlight = COMPARE_ARTICLES.find(item => item.slug === 'best-ai-agent-apps') || COMPARE_ARTICLES[0]
  const duels = COMPARE_ARTICLES.filter(item => item.slug !== spotlight.slug)
  return { spotlight, duels }
}
