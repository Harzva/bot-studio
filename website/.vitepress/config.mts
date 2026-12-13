import { defineConfig } from 'vitepress'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { outlineLifecycleGuard } from './outline-lifecycle.mjs'
import {
  COMPARE_HUB_META,
  SHOWCASE_GALLERY,
  getCompareArticle,
  getHubArticles,
} from './theme/compare-data'

function searchText(value: unknown): string {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .trim()
}

function buildCompareSearchMarkdown(relativePath: string): string | null {
  if (relativePath === 'compare.md') {
    const { spotlight, duels } = getHubArticles()
    const allItems = [spotlight, ...duels]
    const lines = [
      `# 产品对比中心：${searchText(COMPARE_HUB_META.title)} {#cmp-hub-title}`,
      `${searchText(COMPARE_HUB_META.eyebrow)} ${searchText(COMPARE_HUB_META.standfirst)}`,
      '',
      '## 产品对比目录 {#cmp-hub-panel}',
      '全部对比、综合横评、终端与编码、云端智能体、开源与自托管。',
      ...allItems.map(
        item =>
          `- ${searchText(item.cardTitle)}（${searchText(item.categoryLabel)}）：${searchText(item.cardSummary)} ${searchText(item.description)}`,
      ),
      '',
      `## ${searchText(COMPARE_HUB_META.showcaseHeading)} {#cmp-showcase-title}`,
      searchText(COMPARE_HUB_META.showcaseLead),
      ...SHOWCASE_GALLERY.map(shot => `- ${searchText(shot.title)}：${searchText(shot.caption)}`),
      '',
      `## ${searchText(COMPARE_HUB_META.closingHeading)} {#cmp-hub-cta-title}`,
      searchText(COMPARE_HUB_META.closingBody),
    ]
    return lines.join('\n')
  }

  if (relativePath.startsWith('compare/') && relativePath.endsWith('.md')) {
    const slug = relativePath.slice('compare/'.length, -'.md'.length)
    const article = getCompareArticle(slug)
    if (!article) return null

    const lines = [
      `# ${searchText(article.title)} {#cmp-article-title}`,
      `${searchText(article.eyebrow)} · ${searchText(article.categoryLabel)}。${searchText(article.standfirst)} ${searchText(article.description)}`,
      `${searchText(article.sides.a.name)}（${searchText(article.sides.a.tagline)}）${article.sides.b ? ` vs ${searchText(article.sides.b.name)}（${searchText(article.sides.b.tagline)}）` : ''}`,
      '',
      '## 一句话结论 {#cmp-short-answer}',
      searchText(article.shortAnswer),
      article.disclosure ? searchText(article.disclosure) : '',
      `${searchText(article.chooseA.heading)}：${article.chooseA.bullets.map(searchText).join(' ')}`,
      article.chooseB
        ? `${searchText(article.chooseB.heading)}：${article.chooseB.bullets.map(searchText).join(' ')}`
        : '',
    ]

    if (article.plansNote) {
      lines.push(
        '',
        `## ${searchText(article.plansNote.heading)} {#cmp-plans-title}`,
        searchText(article.plansNote.lead),
        searchText(article.plansNote.rivalPolicy),
      )
    }

    lines.push(
      '',
      '## 核心差异一览 {#cmp-matrix-title}',
      searchText(article.matrixIntro),
      ...article.matrixRows.map(
        row => `${searchText(row.dimension)}：${searchText(row.sideA)} | ${searchText(row.sideB)}`,
      ),
    )

    if (article.roundupBreakdowns?.length) {
      lines.push(
        '',
        '## 三类订阅与架构路线拆解 {#cmp-breakdowns-title}',
        ...article.roundupBreakdowns.map(
          card => `${searchText(card.title)}（${searchText(card.tools)}）：${searchText(card.summary)}`,
        ),
      )
    }

    if (article.roundupEntries?.length) {
      lines.push('', '## 9 款产品逐一实测评价 {#cmp-entries-title}', '按日常适用场景逐款对比。')
      for (const entry of article.roundupEntries) {
        lines.push(
          '',
          `### ${searchText(entry.name)} {#cmp-entry-${searchText(entry.mark)}}`,
          `最适合：${searchText(entry.bestFor)}；运行位置：${searchText(entry.runsOn)}；模型与订阅：${searchText(entry.models)}；费用方式：${searchText(entry.pricing)}。`,
          searchText(entry.summary),
        )
      }
    }

    lines.push('', '## 五大维度深度对比 {#cmp-topics-title}', '按使用边界、模型订阅与权限控制逐项拆解。')
    for (const topic of article.topics) {
      lines.push(
        '',
        `### ${searchText(topic.title)} {#cmp-topic-${topic.index}}`,
        `${searchText(topic.leftName)}：${searchText(topic.leftBody)}`,
        `${searchText(topic.rightName)}：${searchText(topic.rightBody)}`,
      )
    }

    if (article.synergyNote) {
      lines.push('', '### 两者都能在 Bot Studio 中一起用 {#cmp-synergy}', searchText(article.synergyNote))
    }

    lines.push(
      '',
      '## 常见问题 {#cmp-faq-title}',
      ...article.faqs.map(faq => `${searchText(faq.question)} ${searchText(faq.answer)}`),
    )

    return lines.filter(Boolean).join('\n')
  }

  return null
}

const githubMark = readFileSync(new URL('../../renderer/assets/app-logos/github.svg', import.meta.url), 'utf8').replace('fill="#181717"', 'fill="currentColor"')
const require = createRequire(import.meta.url)
const companionMark = readFileSync(new URL('./theme/companion-mark.svg', import.meta.url), 'utf8').trim()
// Build-time rendering of the app's own produce-companion cast (fruit,
// vegetable and spirit characters, garlic included). No runtime fetch; the
// shared character stylesheet ships once per page, each avatar inline without
// its own copy.
const produceCharacters = require('../../renderer/openbot-produce-characters.js')
const produceAvatars = Object.fromEntries(
  produceCharacters.characters.map(character => [
    character.id,
    produceCharacters.svg(character.id, { state: 'idle', size: 128, withStyle: false, label: character.name }),
  ]),
)

export default defineConfig({
  lang: 'zh-CN',
  title: 'BotStudio',
  description: '把事情交给你的 Bot 团队。一个主脑，和一群各有所长的伙伴；模型与运行设备，由你选择。',
  base: process.env.OPENBOT_DOCS_BASE || '/',
  cleanUrls: false,
  ignoreDeadLinks: [/^\/downloads\//, /^\/compare\//, /^\/bot-engine-runtime\//],
  srcExclude: ['README.md', 'PRODUCT.md', '**/*.surface.md', 'public/**'],
  lastUpdated: false,
  // Build-time repository artwork only; no runtime fetch or user-provided HTML.
  vite: { plugins: [outlineLifecycleGuard()], define: { __OPENBOT_COMPANION_MARK__: JSON.stringify(companionMark), __OPENBOT_PRODUCE_AVATARS__: JSON.stringify(produceAvatars), __OPENBOT_PRODUCE_CSS__: JSON.stringify(produceCharacters.css) } },
  sitemap: { hostname: process.env.OPENBOT_DOCS_HOSTNAME || 'https://harzva.github.io/bot-studio/' },
  head: [['link', { rel: 'icon', type: 'image/svg+xml', href: `${process.env.OPENBOT_DOCS_BASE || '/'}favicon.svg` }]],
  themeConfig: {
    logo: { light: '/openbot-mark.svg', dark: '/openbot-mark-white.svg', alt: 'BotStudio' },
    siteTitle: 'BotStudio',
    socialLinks: [{ icon: { svg: githubMark }, link: 'https://github.com/Harzva/bot-studio', ariaLabel: 'BotStudio GitHub 仓库' }],
    footer: { message: 'MIT 许可 · 源码预览', copyright: 'BotStudio / Harzva' },
    nav: [
      { text: '产品', link: '/', activeMatch: '^/$' },
      { text: 'Agent OS', link: '/agent-os/', activeMatch: '^/agent-os/' },
      { text: '演进史', link: '/evolution/', activeMatch: '^/evolution/' },
      { text: '博客', link: '/blog/', activeMatch: '^/blog/' },
      { text: '更新日志', link: '/changelog/', activeMatch: '^/changelog/' },
      { text: '下载', link: '/download/', activeMatch: '^/download/' },
      { text: '产品对比', link: '/compare', activeMatch: '^/compare' },
      { text: '开发者工具', link: '/tools', activeMatch: '^/tools' },
      { text: '文档', link: '/guide/overview', activeMatch: '^/(guide|concepts|reference)/' },
      { text: '部署与连接', link: '/deployment/overview', activeMatch: '^/deployment/' },
      { text: '参与贡献', link: '/development/contributing', activeMatch: '^/development/' }
    ],
    sidebar: [
      { text: '开始使用', items: [
        { text: 'BotStudio 简介', link: '/guide/overview' },
        { text: 'BotStudio 使用指南', link: '/guide/using-bot-studio' },
        { text: '平台与下载', link: '/guide/platforms' },
        { text: '支持范围与验证', link: '/guide/status' },
        { text: '运行与数据', link: '/guide/runtime-and-data' },
        { text: '使用门槛与运行方式', link: '/guide/requirements' },
        { text: '本机快速开始', link: '/guide/quickstart' },
        { text: '接入你的模型', link: '/guide/models' }
      ] },
      { text: 'Bot 与执行', items: [
        { text: '身份、执行与连接', link: '/concepts/architecture' },
        { text: 'Bot 协作与通信边界', link: '/concepts/bot-communication' },
        { text: 'Harness 适配', link: '/guide/harness' },
        { text: '浏览器工作屏幕', link: '/guide/computer-use' },
        { text: '主脑与任务委派', link: '/guide/jarvis' }
      ] },
      { text: '部署与连接', items: [
        { text: '选择运行环境', link: '/deployment/overview' },
        { text: '部署 Linux Node', link: '/deployment/self-host' },
        { text: '连接与网络', link: '/deployment/network' },
        { text: '自托管应用授权', link: '/guide/app-authorizations' },
        { text: '官方托管（规划）', link: '/deployment/hosted' }
      ] },
      { text: '账号与数据（规划）', items: [
        { text: '官方账号与数据服务', link: '/concepts/official-accounts' },
        { text: '账号服务开源选型', link: '/development/account-stack' }
      ] },
      { text: '接口参考', items: [
        { text: 'Node API', link: '/reference/node-api' },
        { text: '配置参考', link: '/reference/configuration' },
        { text: '错误与恢复', link: '/reference/errors' }
      ] },
      { text: '开源开发', items: [
        { text: '技术架构报告', link: '/development/architecture-report' },
        { text: '接入 Bot 与发布连接器', link: '/development/integrate-and-publish' },
        { text: '公开开发者工具', link: '/tools' },
        { text: '官网与交互预览', link: '/development/website' },
        { text: '参与贡献', link: '/development/contributing' },
        { text: '版本记录', link: '/development/changelog' }
      ] }
    ],
    outline: { level: [2, 3], label: '本页目录' },
    docFooter: { prev: '上一篇', next: '下一篇' },
    returnToTopLabel: '返回顶部',
    sidebarMenuLabel: '文档导航',
    darkModeSwitchLabel: '主题',
    lightModeSwitchTitle: '切换为浅色',
    darkModeSwitchTitle: '切换为深色',
    notFound: { title: '页面未找到', quote: '请从文档导航选择页面，或搜索你要查找的内容。', linkLabel: '返回产品首页', linkText: '返回产品首页' },
    search: {
      provider: 'local',
      options: {
        async _render(src, env, md) {
          const html = md.render(src, env)
          if (env.frontmatter?.search === false) return ''
          const compareMd = buildCompareSearchMarkdown(env.relativePath)
          if (!compareMd) return html
          return md.render(compareMd, { ...env })
        },
        translations: {
          button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
          modal: { noResultsText: '未找到相关文档', resetButtonTitle: '清空搜索', displayDetails: '显示详细结果', footer: { selectText: '选择', navigateText: '切换', closeText: '关闭' } }
        },
        miniSearch: {
          options: {
            tokenize: (text: string) => {
              if (typeof Intl.Segmenter === 'function') {
                return Array.from(new Intl.Segmenter('zh-CN', { granularity: 'word' }).segment(text))
                  .filter(segment => segment.isWordLike).map(segment => segment.segment)
              }
              return text.match(/[\p{L}\p{N}]+/gu) || []
            }
          }
        }
      }
    }
  }
})
