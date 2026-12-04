import { defineConfig } from 'vitepress'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { outlineLifecycleGuard } from './outline-lifecycle.mjs'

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
  srcExclude: ['README.md', 'PRODUCT.md', '**/*.surface.md'],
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
