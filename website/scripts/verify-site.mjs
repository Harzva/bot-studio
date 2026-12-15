import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { documentRoutes as routes } from './document-routes.mjs'

const siteUrl = new URL(process.env.OPENBOT_DOCS_URL || 'http://127.0.0.1:4177')
assert(!siteUrl.search && !siteUrl.hash, 'OPENBOT_DOCS_URL must not contain a query or fragment')
const basePath = siteUrl.pathname.replace(/\/+$/, '')
const base = siteUrl.origin + basePath
const canonical = route => route.replace(/\/index$/, '').replace(/\/$/, '') || '/'
const pathFor = route => basePath + (route.endsWith('/') ? route : route + '.html')
const urlFor = route => siteUrl.origin + pathFor(route)
const output = resolve(process.env.OPENBOT_DOCS_EVIDENCE || fileURLToPath(new URL('../../../developer-docs-evidence', import.meta.url)))
const executablePath = process.env.OPENBOT_DOCS_BROWSER || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'
].find(existsSync)
assert(executablePath, 'Set OPENBOT_DOCS_BROWSER to an installed Chromium/Chrome executable')
const checks = [], errors = [], failedRequests = [], documents = new Map()
let browser, page, failure
mkdirSync(output, { recursive: true })
const pass = name => { checks.push(name); console.log('PASS | ' + name) }
async function settleMotion() {
  await page.evaluate(async () => {
    await new Promise(requestAnimationFrame)
    const finite = document.getAnimations().filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime))
    await Promise.all(finite.map(animation => animation.finished.catch(() => {})))
    await new Promise(requestAnimationFrame)
  })
}
async function sidebarClosed() {
  await settleMotion()
  const state = await page.locator('.VPSidebar').evaluate(element => {
    const style = getComputedStyle(element)
    return { right: element.getBoundingClientRect().right, display: style.display, visibility: style.visibility, opacity: Number(style.opacity) }
  })
  assert(state.right <= 1 || state.display === 'none' || state.visibility === 'hidden' || state.opacity === 0, 'Mobile sidebar has not visually closed')
}

try {
  browser = await chromium.launch({ executablePath, headless: true })
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, permissions: ['clipboard-read', 'clipboard-write'] })
  page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  page.on('requestfailed', request => {
    if (request.failure()?.errorText !== 'net::ERR_ABORTED') failedRequests.push({ url: request.url(), error: request.failure()?.errorText })
  })
  for (const route of routes) {
    const response = await page.goto(urlFor(route), { waitUntil: 'networkidle' })
    assert.equal(response.status(), 200, route)
    const contentSelector = route === '/' ? '.product-landing' : route === '/bot-as-anything/index' ? 'body' : '.VPContent'
    await page.locator(contentSelector + ' h1').waitFor()
    assert((await page.title()).includes('BotStudio'), 'Missing brand title on ' + route)
    documents.set(canonical(route), await page.evaluate(selector => ({
      ids: Array.from(document.querySelectorAll('[id]'), el => el.id),
      links: Array.from(document.querySelectorAll(selector + ' a[href]'), el => ({ href: el.href, rawHref: el.getAttribute('href') }))
    }), contentSelector))
    if (route === '/bot-as-anything/index') {
      const doc = documents.get(canonical(route))
      const catalog = await page.evaluate(() => window.BotAsScenarios)
      assert(catalog?.length > 0)
      for (const mode of catalog) {
        const modeLink = page.locator('#mode-list a[href="#' + mode.id + '"]')
        await modeLink.click()
        await page.locator('#mode-list a[aria-current="true"][href="#' + mode.id + '"]').waitFor()
        assert.equal(new URL(page.url()).hash, '#' + mode.id)
        doc.ids.push(mode.id)
        for (const target of mode.scenarios) {
          const key = mode.id + '/' + target.id
          await page.locator('#target-list a[href="#' + key + '"]').click()
          await page.locator('#target-list a[aria-current="true"][href="#' + key + '"]').waitFor()
          assert.equal(new URL(page.url()).hash, '#' + key)
          assert.equal(await page.locator('#scenario-title').textContent(), target.name)
          assert.equal(await page.locator('#instruction').textContent(), target.instruction)
          doc.ids.push(key)
        }
      }
      pass('all Bot as Anything hash routes show the selected connection and instructions')
    }
  }
  pass(`${routes.length} built documentation routes render with a title and heading`)
  let anchors = 0
  const paperUrls = new Set()
  for (const [from, document] of documents) for (const link of document.links) {
    const href = link.href
    const url = new URL(href)
    if (url.origin !== siteUrl.origin) continue
    const belongsToSite = url.pathname === basePath || url.pathname.startsWith(basePath + '/')
    if (!belongsToSite && /^(?:https?:)?\/\//.test(link.rawHref)) continue
    assert(url.pathname === basePath || url.pathname.startsWith(basePath + '/'), 'Internal link escapes the documentation base from ' + from + ': ' + href)
    const route = canonical(url.pathname.slice(basePath.length).replace(/\.html$/, ''))
    if (route.startsWith('/downloads/') || route.startsWith('/bot-engine-runtime')) continue
    if (/^\/research\/[^/]+\.pdf$/.test(route)) {
      paperUrls.add(url.origin + url.pathname)
      continue
    }
    assert(documents.has(route), 'Unknown internal route from ' + from + ': ' + href)
    if (url.hash) { assert(documents.get(route).ids.includes(decodeURIComponent(url.hash.slice(1))), 'Missing internal anchor from ' + from + ': ' + href); anchors++ }
  }
  pass('all article links and ' + anchors + ' heading anchors resolve')
  for (const url of paperUrls) {
    const response = await page.request.get(url)
    assert.equal(response.status(), 200, url)
    assert.match(response.headers()['content-type'] || '', /^application\/pdf\b/i, url)
    assert.equal((await response.body()).subarray(0, 5).toString(), '%PDF-', url)
  }
  if (paperUrls.size) pass(`${paperUrls.size} linked research PDF files are served as PDFs`)
  await page.goto(urlFor('/guide/overview'), { waitUntil: 'networkidle' })
  assert(await page.locator('.VPSidebar').isVisible())
  assert(await page.locator('.VPDocAsideOutline').isVisible())
  await page.locator(`.VPNavBarMenu a[href=${JSON.stringify(pathFor('/deployment/overview'))}]`).click()
  await page.waitForURL(urlFor('/deployment/overview'))
  await page.locator(`.VPSidebar a[href=${JSON.stringify(pathFor('/reference/node-api'))}]`).click()
  await page.waitForURL(urlFor('/reference/node-api'))
  pass('header, left navigation and right page outline are usable')
  await page.locator(`.VPSidebar a[href=${JSON.stringify(pathFor('/concepts/bot-communication'))}]`).click()
  await page.waitForURL(urlFor('/concepts/bot-communication'))
  // Client-side routing changes the URL before the asynchronous article render.
  await page.waitForFunction(() => document.querySelector('main h1')?.innerText.replace(/\u200b/g, '').trim() === 'Bot 协作与通信边界', null, { timeout: 10000 })
  // VitePress adds a zero-width permalink child to headings.
  assert.equal((await page.locator('main h1').innerText()).replace(/\u200b/g, '').trim(), 'Bot 协作与通信边界')
  const communication = await page.locator('main').innerText()
  assert(communication.includes('内部函数接口') && communication.includes('HTTP(S) JSON'))
  assert(communication.includes('A2A Adapter') && communication.includes('待开发') && communication.includes('不同账号'))
  await page.screenshot({ path: resolve(output, 'communication-desktop.png') })
  pass('communication boundaries are reachable and distinguish existing interfaces from the planned cross-account adapter')
  await page.goto(urlFor('/development/architecture-report'), { waitUntil: 'networkidle' })
  const explorers = page.locator('.ar-explorer')
  assert.equal(await explorers.count(), 5, 'Architecture report must contain five interactive figures')
  const runtime = page.locator('[data-diagram="runtime"]')
  await runtime.locator('[data-node="bot"]').click()
  assert.equal(await runtime.locator('[data-inspector-title]').innerText(), 'Bot Layer')
  await runtime.locator('[data-tab="contract"]').click()
  assert((await runtime.locator('[data-inspector-content]').innerText()).includes('Bot 配置'))
  await runtime.getByRole('button', { name: '原生 Codex', exact: true }).click()
  await runtime.locator('[data-action="next"]').click()
  assert((await runtime.locator('[data-step-text]').innerText()).includes('宿主受理'))
  await runtime.locator('.ar-timeline button').last().click()
  assert((await runtime.locator('[data-outcome]').innerText()).includes('演练结果'))
  pass('architecture explorer switches inspector views, execution routes and replay steps')
  const evolution = page.locator('[data-diagram="evolution"]')
  await evolution.getByRole('button', { name: '批准发布并采用', exact: true }).click()
  await evolution.locator('.ar-timeline button').last().click()
  assert((await evolution.locator('[data-outcome]').innerText()).includes('A=v2，B=v1'))
  await evolution.getByRole('button', { name: '证据不足', exact: true }).click()
  await evolution.locator('.ar-timeline button').last().click()
  assert((await evolution.locator('[data-outcome]').innerText()).includes('不创建 v2'))
  pass('class evolution distinguishes publication, explicit adoption and rejected evidence')
  const review = page.locator('[data-diagram="review"]')
  await review.getByRole('button', { name: '授权不足', exact: true }).click()
  await review.locator('.ar-timeline button').last().click()
  assert((await review.locator('[data-outcome]').innerText()).includes('不发送咨询'))
  await review.getByRole('button', { name: '同版本重复咨询', exact: true }).click()
  await review.locator('.ar-timeline button').last().click()
  assert((await review.locator('[data-outcome]').innerText()).includes('不重复计数'))
  pass('RsiBot illustration preserves consultation authority and task-level deduplication')
  const invocation = page.locator('[data-diagram="invocation"]')
  for (const name of ['Subagent', 'Chat API', 'Agent API', 'MCP', 'Tool', '拒绝请求']) {
    await invocation.locator('.ar-scenarios').getByRole('button', { name, exact: true }).click()
    await invocation.locator('.ar-timeline button').last().click()
    assert((await invocation.locator('[data-outcome]').innerText()).includes('演练结果'))
  }
  assert((await invocation.locator('[data-outcome]').innerText()).includes('不触发目标 Bot 执行'))
  pass('five Bot publication forms and denial branch remain distinct')
  const bridge = page.locator('[data-diagram="bridge"]')
  assert((await bridge.locator('.ar-status').innerText()).includes('拟议升级'))
  for (const name of ['正常接力', '源仍忙碌', '快照变化', '目标验证失败', '恢复状态未知']) {
    await bridge.getByRole('button', { name, exact: true }).click()
    await bridge.locator('.ar-timeline button').last().click()
    const expected = name === '正常接力' ? 'commit' : 'hold'
    assert.equal(await bridge.locator('.ar-current').getAttribute('data-node'), expected)
    if (expected === 'hold') assert.equal(await bridge.locator('[data-node="commit"].ar-visited').count(), 0)
  }
  await bridge.getByRole('button', { name: '正常接力', exact: true }).click()
  await bridge.locator('[data-action="play"]').click()
  await bridge.locator('.ar-timeline button[aria-current="step"]').filter({ hasText: '2' }).waitFor()
  await bridge.locator('[data-action="reset"]').click()
  assert.equal(await bridge.locator('[data-action="play"]').getAttribute('aria-pressed'), 'false')
  pass('proposed session handoff replay blocks all four exceptional paths and supports reset')
  await runtime.screenshot({ path: resolve(output, 'architecture-explorer-desktop.png') })
  const reportTheme = page.locator('.VPNavBarAppearance .VPSwitchAppearance')
  await reportTheme.click()
  await page.waitForFunction(() => document.documentElement.classList.contains('dark'))
  await runtime.screenshot({ path: resolve(output, 'architecture-explorer-dark.png') })
  await reportTheme.click()
  await page.waitForFunction(() => !document.documentElement.classList.contains('dark'))
  await page.setViewportSize({ width: 390, height: 844 })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Architecture report overflows mobile viewport')
  await runtime.locator('[data-node="bot"]').click()
  assert.equal(await runtime.locator('[data-inspector-title]').innerText(), 'Bot Layer')
  await runtime.screenshot({ path: resolve(output, 'architecture-explorer-mobile.png') })
  await page.setViewportSize({ width: 1440, height: 1000 })
  pass('architecture explorer is interactive on mobile and has light/dark evidence screenshots')
  await page.goto(urlFor('/reference/node-api'), { waitUntil: 'networkidle' })
  const group = page.locator('.vp-code-group').first()
  await group.locator('.tabs label').filter({ hasText: /^Python$/ }).click()
  await group.locator('.language-python.active').waitFor()
  assert((await group.locator('.blocks .active').innerText()).includes('urllib.request'))
  await group.locator('.tabs label').filter({ hasText: /^Node.js$/ }).click()
  await group.locator('.language-js.active').waitFor()
  assert((await group.locator('.blocks .active').innerText()).includes('await fetch'))
  pass('curl / Python / Node.js code tabs switch real content')
  const code = group.locator('.blocks .active')
  await code.hover()
  await code.locator('button.copy').click()
  const clipboard = await page.evaluate(() => navigator.clipboard.readText())
  assert(clipboard.includes('process.env.OPENBOT_TOKEN') && clipboard.includes('await fetch'))
  pass('copy code writes the selected example to clipboard')
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
  const search = page.locator('.VPLocalSearchBox')
  await search.waitFor({ state: 'visible' })
  await search.locator('input[type="search"]').fill('接管')
  await search.locator('a.result').first().waitFor()
  assert((await search.locator('a.result').count()) > 0)
  await page.screenshot({ path: resolve(output, 'search-desktop.png') })
  await page.keyboard.press('Escape')
  await search.waitFor({ state: 'hidden' })
  pass('keyboard search returns Chinese results and Escape dismisses it')
  await page.getByRole('button', { name: '搜索文档', exact: true }).click()
  await search.locator('input[type="search"]').fill('阿里云')
  await search.locator('a.result').first().waitFor()
  const result = search.locator('a.result').first()
  assert((await result.innerText()).length > 0)
  await result.click()
  await search.waitFor({ state: 'hidden' })
  pass('Chinese cloud deployment search navigates to an actual document')
  await page.getByRole('button', { name: '搜索文档', exact: true }).click()
  await search.locator('input[type="search"]').fill('A2A')
  const communicationResult = search.locator('a.result').filter({ hasText: 'Bot 协作与通信边界' }).first()
  await communicationResult.waitFor()
  await communicationResult.click()
  await search.waitFor({ state: 'hidden' })
  assert.equal(new URL(page.url()).pathname, pathFor('/concepts/bot-communication'))
  pass('A2A search opens the communication boundary document')

  const compareQueries = [
    { query: 'OpenClaw', route: '/compare/openclaw', forbidPublic: false, navigate: true },
    { query: 'Cursor', route: '/compare/cursor', forbidPublic: false, navigate: false },
    { query: 'Claude Code', route: '/compare/claude-code', forbidPublic: true, navigate: false },
    { query: 'Hermes', route: '/compare/best-ai-agent-apps', forbidPublic: false, navigate: false },
    { query: '产品对比', route: '/compare', forbidPublic: false, navigate: false },
  ]
  for (const item of compareQueries) {
    await page.getByRole('button', { name: '搜索文档', exact: true }).click()
    await search.locator('input[type="search"]').fill(item.query)
    const targetPath = pathFor(item.route)
    const matching = search.locator(`a.result[href^="${targetPath}#"], a.result[href="${targetPath}"]`).first()
    await matching.waitFor()
    if (item.forbidPublic) {
      const publicCount = await search.locator('a.result[href*="/public/experience/"]').count()
      assert.equal(publicCount, 0, `Unexpected /public/experience/ result for ${item.query}`)
    }
    if (item.navigate) {
      await matching.click()
      await search.waitFor({ state: 'hidden' })
      await page.waitForFunction(
        ({ path, id }) => location.pathname === path && Boolean(document.getElementById(id)),
        { path: targetPath, id: decodeURIComponent(new URL(page.url()).hash.slice(1)) || '' },
        { timeout: 10000 },
      ).catch(() => {})
      const resolvedUrl = new URL(page.url())
      assert.equal(resolvedUrl.pathname, targetPath)
      const hashId = decodeURIComponent(resolvedUrl.hash.slice(1))
      assert(hashId.length > 0, `Expected non-empty #hash for ${item.query}`)
      await page.waitForFunction(id => Boolean(document.getElementById(id)), hashId, { timeout: 10000 })
    } else {
      await page.keyboard.press('Escape')
      await search.waitFor({ state: 'hidden' })
    }
  }
  pass('local search indexes all /compare* routes without /public/experience/ leaks and resolves DOM anchors')
  const theme = page.locator('.VPNavBarAppearance .VPSwitchAppearance')
  await theme.click()
  await page.waitForFunction(() => document.documentElement.classList.contains('dark'))
  await page.reload({ waitUntil: 'networkidle' })
  assert(await page.evaluate(() => document.documentElement.classList.contains('dark')))
  await page.screenshot({ path: resolve(output, 'docs-dark.png') })
  await page.screenshot({ path: resolve(output, 'communication-dark.png') })
  await theme.click()
  await page.waitForFunction(() => !document.documentElement.classList.contains('dark'))
  pass('theme selection switches and survives reload')
  await page.goto(base + '/', { waitUntil: 'networkidle' })
  await page.screenshot({ path: resolve(output, 'product-desktop.png') })
  await page.goto(urlFor('/guide/overview'), { waitUntil: 'networkidle' })
  await page.screenshot({ path: resolve(output, 'docs-desktop.png') })
  await page.goto(urlFor('/reference/node-api'), { waitUntil: 'networkidle' })
  await page.screenshot({ path: resolve(output, 'api-desktop.png') })
  await page.setViewportSize({ width: 390, height: 844 })
  assert(await page.getByRole('button', { name: '文档导航' }).isVisible())
  await page.getByRole('button', { name: '文档导航' }).click()
  await page.locator('.VPSidebar.open').waitFor()
  await settleMotion()
  await page.screenshot({ path: resolve(output, 'mobile-navigation-open.png') })
  await page.locator(`.VPSidebar a[href=${JSON.stringify(pathFor('/deployment/network'))}]`).click()
  await page.waitForURL(urlFor('/deployment/network'))
  await page.locator('.VPSidebar.open').waitFor({ state: 'detached', timeout: 5000 })
  await sidebarClosed()
  assert(!(await page.locator('.VPSidebar').getAttribute('class')).includes('open'))
  const width = await page.evaluate(() => ({ document: document.documentElement.scrollWidth, viewport: innerWidth }))
  assert(width.document <= width.viewport + 1, 'Page overflows mobile viewport')
  await page.screenshot({ path: resolve(output, 'docs-mobile.png') })
  pass('mobile sidebar opens, navigates, closes and avoids page overflow')
  await page.getByRole('button', { name: '文档导航' }).click()
  await page.locator('.VPSidebar.open').waitFor()
  await page.locator(`.VPSidebar a[href=${JSON.stringify(pathFor('/concepts/bot-communication'))}]`).click()
  await page.waitForURL(urlFor('/concepts/bot-communication'))
  await page.waitForFunction(() => document.querySelector('main h1')?.innerText.replace(/\u200b/g, '').trim() === 'Bot 协作与通信边界', null, { timeout: 10000 })
  await page.locator('.VPSidebar.open').waitFor({ state: 'detached', timeout: 5000 })
  await sidebarClosed()
  assert(await page.locator('main h1').isVisible())
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  await page.screenshot({ path: resolve(output, 'communication-mobile.png') })
  pass('mobile navigation opens the communication document without page overflow')
  await page.goto(base + '/not-a-document', { waitUntil: 'networkidle' })
  assert(await page.getByText('页面未找到', { exact: true }).isVisible())
  await page.getByRole('link', { name: '返回产品首页' }).click()
  await page.waitForURL(base + '/')
  pass('unknown URL has a localized recovery link')
  assert.equal(errors.length, 0, JSON.stringify(errors))
  assert.equal(failedRequests.length, 0, JSON.stringify(failedRequests))
  pass('no browser runtime errors or failed resource requests')
} catch (error) {
  failure = { message: error.message, stack: error.stack }
  if (page) await page.screenshot({ path: resolve(output, 'site-failure.png') }).catch(() => {})
  console.error(error.stack)
  process.exitCode = 1
} finally {
  await browser?.close()
  writeFileSync(resolve(output, 'site-verification.json'), JSON.stringify({ ok: !failure, baseUrl: base + '/', routes: routes.length, passed: checks.length, checks, errors, failedRequests, failure, screenshotsRequireVisualReview: true, realModelCalls: 0 }, null, 2) + '\n')
}
