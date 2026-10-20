import { defineConfig } from 'vitepress'

export default defineConfig({
  lang: 'zh-CN',
  title: 'OpenBot',
  description: 'OpenBot 开源常驻 Bot 工作台：模型、Harness、自建节点与浏览器工作屏幕。',
  base: process.env.OPENBOT_DOCS_BASE || '/',
  cleanUrls: false,
  srcExclude: ['README.md', 'PRODUCT.md'],
  lastUpdated: false,
  sitemap: { hostname: 'https://harzva.github.io/openbot/' },
  head: [['link', { rel: 'icon', type: 'image/svg+xml', href: `${process.env.OPENBOT_DOCS_BASE || '/'}favicon.svg` }]],
  themeConfig: {
    logo: { light: '/openbot-mark.svg', dark: '/openbot-mark-white.svg', alt: 'OpenBot' },
    siteTitle: 'OpenBot',
    socialLinks: [{ icon: 'github', link: 'https://github.com/Harzva/openbot', ariaLabel: 'OpenBot GitHub 仓库' }],
    footer: { message: 'MIT 许可 · 源码预览', copyright: 'OpenBot / Harzva' },
    nav: [
      { text: '产品', link: '/', activeMatch: '^/$' },
      { text: '开发者工具', link: '/tools', activeMatch: '^/tools' },
      { text: '文档', link: '/guide/overview', activeMatch: '^/(guide|concepts|reference)/' },
      { text: '部署与连接', link: '/deployment/overview', activeMatch: '^/deployment/' },
      { text: '参与贡献', link: '/development/contributing', activeMatch: '^/development/' }
    ],
    sidebar: [
      { text: '开始使用', items: [
        { text: 'OpenBot 简介', link: '/guide/overview' },
        { text: '支持范围与验证', link: '/guide/status' },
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
      { text: '接口参考', items: [
        { text: 'Node API', link: '/reference/node-api' },
        { text: '配置参考', link: '/reference/configuration' },
        { text: '错误与恢复', link: '/reference/errors' }
      ] },
      { text: '开源开发', items: [
        { text: '公开开发者工具', link: '/tools' },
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
