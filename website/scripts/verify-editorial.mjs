import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright-core'

const base = new URL(process.env.OPENBOT_DOCS_URL || 'http://127.0.0.1:4177/')
assert(/^https?:$/.test(base.protocol) && !base.search && !base.hash, 'OPENBOT_DOCS_URL must be an HTTP(S) site without a query or fragment')
base.pathname = base.pathname.replace(/\/+$/, '') + '/'
const evidence = process.env.OPENBOT_EDITORIAL_EVIDENCE
assert(evidence, 'Set OPENBOT_EDITORIAL_EVIDENCE to the directory for the report and screenshots')
const output = resolve(evidence)
mkdirSync(output, { recursive: true })

const executablePath = process.env.OPENBOT_DOCS_BROWSER || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find(existsSync)
assert(executablePath, 'Set OPENBOT_DOCS_BROWSER to an installed Chromium/Chrome executable')
const navigationTimeout = Number(process.env.OPENBOT_DOCS_NAVIGATION_TIMEOUT || 12000)
assert(Number.isInteger(navigationTimeout) && navigationTimeout >= 12000 && navigationTimeout <= 60000,
  'OPENBOT_DOCS_NAVIGATION_TIMEOUT must be between 12000 and 60000 ms')

const viewports = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1440, height: 1000 },
]
const screenshots = {
  'brand-9letters-materials': [1780, 1020],
  'real-jarvis-workspace': [1280, 860],
  'real-skin-market': [1280, 860],
  'real-bot-as-anything-mcp': [1150, 850],
  'real-subagent-focus': [780, 565],
  'real-swarm-collab': [2560, 1333],
  'real-worktree-approval': [1160, 860],
  'real-executor-switch': [1280, 860],
}
const blogPosts = [
  ['sidebar-history', '交互演进', 'real-jarvis-workspace', '侧边栏简史：从静态文件树、Agent 任务流，到持久陪伴的 Bot 名册'],
  ['why-bot-substrate', '底层架构', 'real-swarm-collab', '为什么 Bot 比 Agent Task 更底层？——论文件、工程、人物绘画与上下文的人格化托管'],
  ['botstudio-agent-os', '交互演进', 'brand-9letters-materials', '从 OpenBot 到 BotStudio 1.0.36：我们如何把桌面工作台织成一张 Agent OS 之网'],
  ['art-consistency-bot', '视觉与工程实践', 'real-skin-market', '为什么你的 AI 原画总“画风漂移”？——用专职原画 Bot、九字母三材质与动态皮肤管线守住角色一致性'],
  ['multiscreen-trust-governance', '底层架构', 'real-worktree-approval', '当 AI 开始替你操作浏览器与电脑：多工作屏接管、四级权限网格与 SHA-256 交付留痕设计'],
  ['multi-engine-mesh-os', '视觉与工程实践', 'real-executor-switch', '打破单模型孤岛：让 Claude Code、Codex、Antigravity 与 Mika 手机端协同织网'],
  ['bot-as-anything', '底层架构', 'real-bot-as-anything-mcp', 'Bot as Anything 协议抽象：当桌面上的每个 Bot 都能变身 Subagent、Chat API、MCP 与 Tool'],
]
const macDownload = 'https://github.com/Harzva/bot-studio/releases/download/v1.0.36/Bot.Studio-1.0.36-arm64.dmg'
const windowsDownload = 'https://wave.sh.cn/openbot/downloads/Bot-Studio-1.0.34-win-x64-preview-setup.exe'
const report = {
  base: base.href,
  browser: executablePath,
  startedAt: new Date().toISOString(),
  cases: [],
  imageCoverage: [],
  scope: 'Headless Chromium. Download link targets checked without downloading binaries. Rendered screenshots require visual review.',
}

function siteUrl(path) {
  return new URL(path, base)
}

function pass(result, name) {
  result.checks.push(name)
  console.log('PASS | ' + result.width + ' | ' + result.name + ' | ' + name)
}

async function assertNoOverflow(page, result, state) {
  const bounds = await page.evaluate(() => ({
    document: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
    viewport: document.documentElement.clientWidth,
  }))
  result.geometry.push({ state, ...bounds })
  assert(bounds.document <= bounds.viewport && bounds.body <= bounds.viewport,
    state + ' exceeds viewport: ' + JSON.stringify(bounds))
}

async function requireVisible(locator, message) {
  await locator.waitFor({ state: 'visible' })
  assert(await locator.isVisible(), message)
}

async function checkText(locator, expected) {
  const actual = (await locator.innerText()).trim()
  if (expected instanceof RegExp) assert.match(actual, expected)
  else assert.equal(actual, expected)
}

async function openPage(page, path) {
  const url = siteUrl(path)
  const response = await page.goto(url.href, { waitUntil: 'networkidle' })
  assert.equal(response?.status(), 200, url.href)
  assert.equal(new URL(page.url()).pathname, url.pathname, 'Unexpected canonical route')
  await page.waitForFunction(() => Boolean(document.querySelector('#app')?.__vue_app__))
  await requireVisible(page.locator('main h1').first(), 'The main heading must render')
  return response.status()
}

async function capture(page, result, label, target = page) {
  const file = result.width + '-' + result.key + '-' + label + '.png'
  await target.screenshot({ path: join(output, file), animations: 'disabled' })
  result.screenshots.push(file)
}

async function captureKey(page, result, label, target) {
  if (result.width !== 768) await capture(page, result, label, target)
}

async function checkImage(locator, name, result) {
  await requireVisible(locator, name + ' should be visible')
  await locator.scrollIntoViewIfNeeded()
  const actual = await locator.evaluate(async image => {
    await image.decode()
    return {
      path: new URL(image.currentSrc).pathname,
      width: image.naturalWidth,
      height: image.naturalHeight,
      alt: image.alt,
    }
  })
  assert.equal(actual.path, siteUrl('editorial/' + name + '.webp').pathname)
  assert.deepEqual([actual.width, actual.height], screenshots[name], 'Screenshot loses original dimensions: ' + name)
  assert(actual.alt.trim().length > 0, 'Screenshot needs alternative text: ' + name)
  result.images.push({ name, ...actual })
}

function assetImage(scope, name) {
  return scope.locator('img[src$="/editorial/' + name + '.webp"]').first()
}

async function readClipboard(page, context, control, accepts) {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base.origin })
  await page.evaluate(() => navigator.clipboard.writeText(''))
  await control.click()
  await page.waitForFunction(async () => (await navigator.clipboard.readText()).length > 0)
  const text = await page.evaluate(() => navigator.clipboard.readText())
  accepts(text)
  return text
}

async function checkHome(page, result) {
  const nav = page.getByRole('navigation', { name: '产品导航' })
  const menu = page.locator('.landing-menu-toggle')
  const topics = [
    ['evolution/', /演进史/], ['agent-os/', /Agent OS/i], ['blog/', /博客/], ['changelog/', /更新日志/],
  ]
  for (const [path, name] of topics) {
    if (await menu.isVisible() && (await menu.getAttribute('aria-expanded')) === 'false') await menu.click()
    const link = nav.getByRole('link', { name }).first()
    await requireVisible(link, String(name) + ' must appear in the product navigation')
    assert.equal(await link.evaluate(element => element.href), siteUrl(path).href)
    await assertNoOverflow(page, result, 'Product navigation open')
  }
  await nav.getByRole('link', { name: /演进史/ }).first().click()
  await page.waitForURL(siteUrl('evolution/').href)
  const heading = page.locator('main.evolution-page h1')
  await requireVisible(heading, 'Homepage link must open the new route')
  await checkText(heading, /演进史|侧边栏/)
  await assertNoOverflow(page, result, 'Home to evolution transition')
  pass(result, 'Four primary-navigation links and a live route transition')
}

async function checkDownload(page, result) {
  const download = page.locator('main.download-page')
  const mac = download.locator('#macos')
  const windows = download.locator('#windows')
  for (const [platform, target, text] of [[mac, macDownload, /Apple Silicon.*arm64/s], [windows, windowsDownload, /Windows 11 x64/]]) {
    const link = platform.locator('a[href=' + JSON.stringify(target) + ']')
    await requireVisible(link, target + ' should be a direct visible link')
    assert.equal(await link.evaluate(element => element.href), target)
    await checkText(platform, text)
    await platform.locator('summary').click()
    await checkText(platform.locator('details'), /SHA-256\s+[a-f\d]{64}/i)
  }
  await checkText(download, /工作流网页发起任务|Workflow/)
  for (const name of ['android', 'ios', 'harmonyos']) await requireVisible(download.locator('#' + name), 'Download option is missing: ' + name)
  const archive = download.locator('#archive')
  await archive.locator('summary').click()
  await requireVisible(archive.getByRole('link', { name: /SHA-256/ }), 'Checksum archive must remain available')
  await assertNoOverflow(page, result, 'Installer and checksum details open')
  pass(result, 'Verified macOS/Windows link targets, platform notes, checksums and mobile archives')

  const hamburger = page.locator('.VPNavBarHamburger')
  const mobileMenu = await hamburger.isVisible()
  if (mobileMenu) await hamburger.click()
  const nav = page.locator(mobileMenu ? '#VPNavScreen' : '.VPNavBarMenu')
  for (const path of ['evolution/', 'agent-os/', 'blog/', 'changelog/']) {
    await requireVisible(nav.locator('a[href=' + JSON.stringify(siteUrl(path).pathname) + ']'), 'Toplevel navigation should expose ' + path)
  }
  await assertNoOverflow(page, result, 'Shared navigation open')
  await nav.locator('a[href=' + JSON.stringify(siteUrl('agent-os/').pathname) + ']').click()
  await page.waitForURL(siteUrl('agent-os/').href)
  await requireVisible(page.locator('main.agent-os-page h1'), 'Shared navigation must open Agent OS')
  if (mobileMenu) await nav.waitFor({ state: 'hidden' })
  pass(result, 'Shared navigation exposes all four topics and closes after selection')
}

async function checkEvolution(page, result) {
  const eras = page.locator('.era-card')
  assert.equal(await eras.count(), 7, 'There must be seven history eras')
  const era = number => page.locator('#era-' + number).locator('.era-demo')
  const button = (number, name) => era(number).getByRole('button', { name, exact: typeof name === 'string' })

  await button(1, 'emacs').click()
  await checkText(era(1).locator('pre'), /defun greet/)
  await button(1, 'ed').click()
  await checkText(era(1).locator('pre'), /\$ ed edit\.c/)

  await button(2, 'IntelliJ IDEA 2001').click()
  await checkText(era(2).locator('pre'), /class Main/)
  await button(2, 'Turbo Pascal 1983').click()
  await checkText(era(2).locator('pre'), /program Hello/)

  await button(3, 'preload.js').click()
  await checkText(era(3).locator('pre'), /contextBridge/)
  await button(3, '扩展').click()
  await checkText(era(3).locator('pre'), /LSP.*语义信息/s)

  const paste = button(4, '粘贴到编辑器')
  await paste.click()
  await checkText(era(4), /已粘贴 1 次/)

  await button(5, '迁移账户设置').click()
  await checkText(era(5), /等待审批/)
  await button(5, '模拟关闭窗口').click()
  await checkText(era(5), /临时会话已关闭/)
  await button(5, '重新打开窗口').click()
  await requireVisible(button(5, '修复配置路径'), 'Example task queue did not reopen')

  await button(6, /Cat-Calico/).click()
  assert.equal(await button(6, /Cat-Calico/).getAttribute('aria-pressed'), 'true')
  await checkText(era(6).locator('.mini-detail'), /原画|人物绘画/)
  await button(6, /Spark/).click()
  await checkText(era(6).locator('.mini-detail'), /34,376/)

  await checkImage(assetImage(era(7), 'real-jarvis-workspace'), 'real-jarvis-workspace', result)
  const desk = era(7).getByRole('tablist')
  await desk.getByRole('tab', { name: '真机工作台' }).press('ArrowRight')
  const meshTab = desk.getByRole('tab', { name: '网状拓扑' })
  assert.equal(await meshTab.getAttribute('aria-selected'), 'true')
  assert(await meshTab.evaluate(element => element === document.activeElement), 'Arrow key must move focus to the selected tab')
  const node = era(7).locator('[data-mesh-node="codex"]')
  await node.press('Enter')
  assert.equal(await node.getAttribute('aria-pressed'), 'true')
  await checkText(era(7).getByRole('tabpanel'), /Codex 原生续接/)
  await captureKey(page, result, 'era-7-mesh', era(7))
  await desk.getByRole('tab', { name: 'Bot as Anything' }).click()
  await checkImage(assetImage(era(7), 'real-bot-as-anything-mcp'), 'real-bot-as-anything-mcp', result)
  await assertNoOverflow(page, result, 'Seventh era MCP screenshot')

  const main = page.locator('main')
  await requireVisible(main.getByRole('table').first(), 'Bot/Agent Task comparison table should render')
  for (const fact of ['46', '34,376', '5 类 14 景']) await checkText(main, new RegExp(fact))
  await checkImage(assetImage(main, 'brand-9letters-materials'), 'brand-9letters-materials', result)
  await captureKey(page, result, 'era-4-mini-editor', era(4))
  pass(result, 'Seven working era demos, keyboard topology switch, comparison and brand metrics')
}

async function assertGrid(locator, name) {
  const cells = await Promise.all((await locator.all()).map(item => item.boundingBox()))
  assert.equal(cells.length, 4, name + ' needs four items')
  assert(cells.every(Boolean), name + ' needs four visible items')
  assert(Math.abs(cells[0].y - cells[1].y) <= 1 && Math.abs(cells[2].y - cells[3].y) <= 1 &&
    Math.abs(cells[0].x - cells[2].x) <= 1 && Math.abs(cells[1].x - cells[3].x) <= 1 &&
    cells[0].x < cells[1].x && cells[0].y < cells[2].y, name + ' must form a 2×2 grid')
}

async function checkAgentOs(page, result) {
  const main = page.locator('main')
  const strip = main.getByRole('region', { name: 'BotStudio 角色与执行器' })
  const track = strip.locator('.role-track')
  const toggle = strip.getByRole('button')
  assert(!(await toggle.isVisible()), 'Reduced-motion mode should render a static role list')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  assert.equal(await track.evaluate(element => getComputedStyle(element).animationIterationCount), 'infinite')
  await toggle.click()
  await checkText(toggle, '继续滚动')
  assert.equal(await track.evaluate(element => getComputedStyle(element).animationPlayState), 'paused')
  await toggle.click()
  await checkText(toggle, '暂停滚动')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert.equal(await track.evaluate(element => getComputedStyle(element).animationName), 'none')
  pass(result, 'Role marquee runs continuously, can be paused and respects reduced motion')

  const gallery = main.locator('.os-gallery')
  const galleryImages = ['real-jarvis-workspace', 'real-skin-market', 'real-bot-as-anything-mcp', 'real-swarm-collab']
  for (const name of galleryImages) await checkImage(assetImage(gallery, name), name, result)
  await assertGrid(gallery.locator('figure'), 'Real device gallery')
  await captureKey(page, result, 'device-gallery', gallery)

  const stages = main.locator('[data-morph-stage]')
  assert.equal(await stages.count(), 5, 'There must be five simulator stages')
  const stageTitles = []
  for (const stage of await stages.all()) {
    await stage.click()
    assert.equal(await stage.getAttribute('aria-selected'), 'true')
    const panel = main.locator('#sidebar-panel')
    const title = (await panel.locator('h3').first().innerText()).trim()
    assert(title.length > 0)
    stageTitles.push(title)
    await assertNoOverflow(page, result, 'Simulator ' + title)
  }
  assert.equal(new Set(stageTitles).size, 5, 'Each simulator stage should change the panel title')
  await captureKey(page, result, 'sidebar-lab', main.locator('#sidebar-panel'))

  const scenarios = main.locator('[data-scenario]')
  assert.equal(await scenarios.count(), 3, 'There must be three collaboration scenarios')
  const scenarioCards = []
  for (const scenario of await scenarios.all()) {
    await scenario.click()
    assert.equal(await scenario.getAttribute('aria-selected'), 'true')
    const panel = main.locator('#scenarios-panel')
    const permissions = panel.locator('[data-permission]')
    assert.equal(await permissions.count(), 4, 'There must be four execution permission choices')
    await assertGrid(panel.locator('.permission-grid label'), 'Permissions')
    for (const permission of await permissions.all()) {
      await permission.check()
      assert(await permission.isChecked(), 'Selected permission should visibly change')
      assert.equal(await panel.locator('[data-permission]:checked').count(), 1)
    }

    const takeover = panel.locator('[data-takeover]')
    await checkText(takeover, /接管|Takeover/i)
    await takeover.click()
    await checkText(takeover, /交还|归还|Handback/i)
    await checkText(panel.locator('.os-browser [role="status"]'), '人工接管中')
    if (await scenario.getAttribute('data-scenario') === 'release') {
      await captureKey(page, result, 'manual-takeover', panel.locator('.os-controls'))
    }
    await takeover.click()
    await checkText(takeover, /接管|Takeover/i)
    await checkText(panel.locator('.os-browser [role="status"]'), 'Bot 控制中')

    const delivery = panel.locator('[data-delivery]')
    await requireVisible(delivery, 'SHA-256 delivery card is missing')
    await checkText(delivery, /SHA-256/i)
    const digest = (await delivery.locator('code').first().innerText()).trim()
    const manifest = await delivery.locator('li').allTextContents()
    assert.equal(digest, createHash('sha256').update(JSON.stringify(manifest)).digest('hex'))
    await delivery.getByRole('button', { name: '核验演练清单' }).click()
    await requireVisible(delivery.getByText('SHA-256 核验通过', { exact: true }), 'In-browser SHA-256 verification must pass')
    scenarioCards.push(digest)
    await assertNoOverflow(page, result, 'Scenario ' + (await scenario.innerText()))
  }
  assert.equal(new Set(scenarioCards).size, 3, 'Scenario switch must update the delivery digest')
  await captureKey(page, result, 'collaboration-lab', main.locator('#scenarios-panel'))
  pass(result, 'Four gallery images, five simulator states, three distinct scenarios, 2×2 permissions, takeover/handback and SHA-256 delivery')
}

async function checkBlog(page, result, context) {
  const category = id => page.locator('[data-blog-category=' + JSON.stringify(id) + ']')
  const post = id => page.locator('#blog-sidebar-cards [data-blog-post=' + JSON.stringify(id) + ']')
  const posts = page.locator('#blog-sidebar-cards [data-blog-post]:visible')
  const article = page.locator('[data-blog-article]:visible')
  const filters = [['all', '全部'], ['interaction', '交互演进'], ['architecture', '底层架构'], ['practice', '视觉与工程实践']]
  assert.equal(await page.locator('[data-blog-category]').count(), filters.length)
  for (const [id, label] of filters) {
    await checkText(category(id), label)
    await category(id).click()
    assert.equal(await category(id).getAttribute('aria-pressed'), 'true')
    const expected = blogPosts.filter(entry => id === 'all' || entry[1] === label).map(entry => entry[0])
    assert.deepEqual(await posts.evaluateAll(links => links.map(link => link.dataset.blogPost)), expected)
    assert(expected.includes(await article.getAttribute('id')), 'Selected article falls outside the category')
    await assertNoOverflow(page, result, 'Blog filter ' + label)
  }
  await category('all').click()
  for (const [id, , cover, title] of blogPosts) {
    await requireVisible(post(id).locator('img'), 'Blog row should have a thumbnail')
    if (id === 'sidebar-history') await post(id).press('Enter')
    else await post(id).click()
    assert.equal(await post(id).getAttribute('aria-current'), 'true')
    assert.equal(await article.getAttribute('id'), id)
    await checkText(article.locator('h2').first(), title)
    const image = article.locator('figure img')
    await checkImage(image, cover, result)
    const caption = (await article.locator('figcaption').innerText()).trim()
    assert(caption.length > 8, 'Blog cover should have its full caption')
    assert((await article.locator('.blog-prose').innerText()).trim().length > 250, 'Article body must include the long-form copy')
    await readClipboard(page, context, article.locator('[data-blog-copy]'), text => {
      assert(text.startsWith('# ' + title), 'Clipboard must contain raw source for the active article')
      assert(text.includes('### ') && text.trim().length > 350 && !text.includes('<figure'), 'Clipboard must include the complete Markdown body')
    })
    await assertNoOverflow(page, result, 'Blog post ' + id)
  }
  const selected = blogPosts.at(-1)
  await page.goBack()
  await requireVisible(article.and(page.locator('[id=' + JSON.stringify(blogPosts.at(-2)[0]) + ']')), 'Previous article should restore with browser Back')
  await page.goForward()
  await requireVisible(article.and(page.locator('[id=' + JSON.stringify(selected[0]) + ']')), 'Active article should restore with browser Forward')
  await page.reload({ waitUntil: 'networkidle' })
  await requireVisible(article.and(page.locator('[id=' + JSON.stringify(selected[0]) + ']')), 'Active article should restore on reload')
  assert.equal(await article.getAttribute('id'), selected[0], 'Article permalink did not survive reload')
  await checkText(article.locator('h2').first(), selected[3])
  await captureKey(page, result, 'article-cover', article.locator('figure').first())
  pass(result, 'Seven exact titles, seven thumbnail/cover pairings, four filters, Markdown copy and article permalink')
}

async function checkChangelog(page, result, context) {
  const main = page.locator('main')
  await checkImage(assetImage(main, 'real-subagent-focus'), 'real-subagent-focus', result)
  const entries = JSON.parse(readFileSync(new URL('../.vitepress/theme/editorial/changelog-data.json', import.meta.url), 'utf8'))
  const endDate = date => date.match(/\d{4}-\d\d-\d\d/g)?.at(-1)
  const newestDate = entries.map(entry => endDate(entry.date)).sort().at(-1)
  const newestEntry = entries.find(entry => endDate(entry.date) === newestDate)
  const cards = main.locator('article[data-version]:visible')
  const allCount = await cards.count()
  assert(allCount >= 11, 'The complete baseline changelog must contain at least 11 dated entries')
  assert.deepEqual(await cards.evaluateAll(elements => elements.map(element => element.id)),
    entries.map(entry => entry.id), 'The changelog must show all published entries in order')
  const allText = (await cards.allInnerTexts()).join('\n')
  for (const milestone of [/0\.0\.2/, /0\.14\.0/, /1\.0\.25/, /1\.0\.28/, /1\.0\.29/, /1\.0\.32/, /1\.0\.33/, /1\.0\.34/, /1\.0\.35/, /1\.0\.36/, /Magpie/, /botd/, /Mika/, /MCP/]) {
    assert.match(allText, milestone)
  }
  const dates = (await cards.locator('.changelog-date').allTextContents()).map(endDate)
  assert(dates.length === allCount && dates.every(Boolean), 'Each changelog entry must display an update date')
  assert.equal(dates[0], newestDate, 'The changelog starts with the latest milestone')
  assert(dates.every((date, index) => index === 0 || date <= dates[index - 1]), 'The release timeline must be in reverse chronological order')
  const releaseGroups = new Set(entries.map(entry => entry.group))
  const all = main.getByRole('button', { name: /^全部(?:\s|\(|（|$)/ })
  for (const group of releaseGroups) {
    const filter = main.getByRole('button', { name: group, exact: true })
    await filter.click()
    assert.equal(await filter.getAttribute('aria-pressed'), 'true')
    const expectedIds = entries.filter(entry => entry.group === group).map(entry => entry.id)
    assert.deepEqual(await cards.evaluateAll(elements => elements.map(element => element.id)), expectedIds,
      group + ' must show the matching versions')
    await assertNoOverflow(page, result, 'Version filter ' + (await filter.innerText()))
  }
  await all.click()
  assert.equal(await cards.count(), allCount)
  const search = main.locator('input[type="search"]')
  await search.fill('Mika')
  assert(await cards.count() > 0 && await cards.count() < allCount, 'Mika search must narrow the release timeline')
  for (const card of await cards.all()) await checkText(card, /Mika/i)
  await search.fill('unmatchable-changelog-key-34798')
  assert.equal(await cards.count(), 0, 'Search with no matches should hide the entries')
  await requireVisible(main.getByText(/没有|找不到|未找到|无匹配/).first(), 'Empty search must have feedback')
  await readClipboard(page, context, main.getByRole('button', { name: /复制.*CHANGELOG/i }), text => {
    assert.match(text, /^#\s.+/)
    for (const term of [newestEntry.version, newestDate, '1.0.36', '1.0.35', '1.0.33', '1.0.32', '0.14.0', 'Magpie', 'Mika', '2026-12-03']) {
      assert(text.includes(term), 'Full copy is missing ' + term)
    }
    assert(text.trim().length > 1500, 'Clipboard must contain the full changelog while filtered')
  })
  await search.fill('')
  assert.equal(await cards.count(), allCount)
  const entry = cards.nth(3)
  const id = await entry.getAttribute('id')
  assert(id, 'Each timeline card must expose a direct fragment')
  const jump = main.locator('a[href="#' + id + '"]:visible').first()
  await requireVisible(jump, 'Timeline needs a working link to the selected release')
  await jump.click()
  await page.waitForFunction(fragment => decodeURIComponent(location.hash.slice(1)) === fragment, id)
  const response = await page.reload({ waitUntil: 'networkidle' })
  assert.equal(response?.status(), 200, 'Hard reload on a changelog anchor must succeed')
  await page.waitForFunction(fragment => {
    const rect = document.getElementById(fragment)?.getBoundingClientRect()
    return rect && rect.top < innerHeight && rect.bottom > 0
  }, id)
  await assertNoOverflow(page, result, 'Direct changelog anchor')
  await captureKey(page, result, 'anchored-entry', page.locator('article[id=' + JSON.stringify(id) + ']'))
  pass(result, 'All dated version groups, filters, search, empty state, deep anchors and full Markdown copy')
}

const routes = [
  ['', 'home', '首页', checkHome],
  ['download/', 'download', '下载页', checkDownload],
  ['evolution/', 'evolution', '演进史', checkEvolution],
  ['agent-os/', 'agent-os', 'Agent OS', checkAgentOs],
  ['blog/', 'blog', '博客专栏', checkBlog],
  ['changelog/', 'changelog', '更新日志', checkChangelog],
]

async function runCase(context, viewport, [path, key, name, verify]) {
  const page = await context.newPage()
  const result = {
    route: siteUrl(path).href, key, name, ...viewport, checks: [], screenshots: [], images: [],
    geometry: [], consoleErrors: [], pageErrors: [], failedResponses: [], failedRequests: [],
    externalRequests: [], imageResponses: {},
  }
  report.cases.push(result)
  page.setDefaultTimeout(12000)
  page.setDefaultNavigationTimeout(navigationTimeout)
  page.on('console', message => {
    if (message.type() === 'error') result.consoleErrors.push({ message: message.text(), location: message.location() })
  })
  page.on('pageerror', error => result.pageErrors.push(error.message))
  page.on('response', response => {
    const status = response.status()
    const url = response.url()
    if (status >= 400) result.failedResponses.push({ url, status })
    if (new URL(url).pathname.startsWith(siteUrl('editorial/').pathname)) result.imageResponses[url] = status
  })
  page.on('requestfailed', request => {
    const error = request.failure()?.errorText
    if (error !== 'net::ERR_ABORTED') result.failedRequests.push({ url: request.url(), error })
  })
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if ((url.protocol === 'https:' || url.protocol === 'http:') && url.origin !== base.origin) {
      result.externalRequests.push({ url: url.href, resourceType: request.resourceType() })
      await route.abort('blockedbyclient')
    } else {
      await route.continue()
    }
  })
  try {
    result.status = await openPage(page, path)
    result.heading = (await page.locator('main h1').first().innerText()).trim()
    assert.match(await page.title(), /\bBotStudio\b/, 'Page title must use the public brand')
    const containsTemplateBrand = await page.evaluate(() => /pachat/i.test(document.body.innerText) ||
      Array.from(document.links).some(link => /pachat/i.test(link.href)))
    assert(!containsTemplateBrand, 'A page contains unrelated template branding')
    await assertNoOverflow(page, result, 'Initial page')
    await capture(page, result, 'top')
    pass(result, 'HTTP 200, main heading, brand and viewport')
    await verify(page, result, context)
  } catch (error) {
    result.failure = error.stack || error.message
    await capture(page, result, 'failure').catch(() => {})
    console.error('FAIL | ' + result.width + ' | ' + result.name + ' | ' + result.failure)
  } finally {
    await page.close()
  }
  const errors = [result.consoleErrors, result.pageErrors, result.failedResponses, result.failedRequests, result.externalRequests]
  result.ok = !result.failure && errors.every(items => items.length === 0)
  if (result.ok) pass(result, 'Zero console errors, page errors or failed resource requests')
  else if (!result.failure) console.error('FAIL | ' + result.width + ' | ' + result.name + ' | network or browser errors recorded')
}

let browser
try {
  browser = await chromium.launch({ executablePath, headless: true })
  for (const viewport of viewports) {
    const context = await browser.newContext({ viewport, reducedMotion: 'reduce', colorScheme: 'light', locale: 'zh-CN' })
    try {
      for (const route of routes) await runCase(context, viewport, route)
    } finally {
      await context.close()
    }
    const currentCases = report.cases.filter(item => item.width === viewport.width)
    const observed = new Map(currentCases.flatMap(item => Object.entries(item.imageResponses)))
    const decoded = new Set(currentCases.flatMap(item => item.images.map(image => image.name)))
    const assets = Object.keys(screenshots).map(name => ({
      name, status: observed.get(siteUrl('editorial/' + name + '.webp').href) ?? null, decoded: decoded.has(name),
    }))
    const ok = assets.every(asset => asset.status === 200 && asset.decoded)
    report.imageCoverage.push({ width: viewport.width, assets, ok })
    console.log((ok ? 'PASS' : 'FAIL') + ' | ' + viewport.width + ' | 8 high-resolution WebP assets responded 200 and decoded')
  }
} catch (error) {
  report.failure = error.stack || error.message
  console.error(report.failure)
} finally {
  await browser?.close()
  report.finishedAt = new Date().toISOString()
  report.ok = !report.failure && report.cases.length === viewports.length * routes.length &&
    report.cases.every(item => item.ok) && report.imageCoverage.every(item => item.ok)
  writeFileSync(join(output, 'editorial-verification.json'), JSON.stringify(report, null, 2) + '\n')
  if (!report.ok) process.exitCode = 1
}
