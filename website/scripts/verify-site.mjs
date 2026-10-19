import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const siteUrl = new URL(process.env.OPENBOT_DOCS_URL || 'http://127.0.0.1:4177')
assert(!siteUrl.search && !siteUrl.hash, 'OPENBOT_DOCS_URL must not contain a query or fragment')
const basePath = siteUrl.pathname.replace(/\/+$/, '')
const base = siteUrl.origin + basePath
const pathFor = route => basePath + (route === '/' ? '/' : route + '.html')
const urlFor = route => siteUrl.origin + pathFor(route)
const output = resolve(process.env.OPENBOT_DOCS_EVIDENCE || fileURLToPath(new URL('../../../developer-docs-evidence', import.meta.url)))
const executablePath = process.env.OPENBOT_DOCS_BROWSER || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'
].find(existsSync)
assert(executablePath, 'Set OPENBOT_DOCS_BROWSER to an installed Chromium/Chrome executable')
const routes = ['/', '/tools', '/guide/overview', '/guide/quickstart', '/guide/models', '/guide/harness', '/guide/computer-use', '/guide/jarvis',
  '/deployment/overview', '/deployment/self-host', '/deployment/network', '/deployment/hosted', '/concepts/architecture',
  '/reference/node-api', '/reference/configuration', '/reference/errors', '/development/contributing', '/development/changelog']
const checks = [], errors = [], failedRequests = [], documents = new Map()
let browser, page, failure
mkdirSync(output, { recursive: true })
const pass = name => { checks.push(name); console.log('PASS | ' + name) }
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
    await page.locator('.VPContent h1').waitFor()
    assert((await page.title()).includes('OpenBot'), 'Missing brand title on ' + route)
    documents.set(route, await page.evaluate(() => ({
      ids: Array.from(document.querySelectorAll('[id]'), el => el.id),
      links: Array.from(document.querySelectorAll('.VPContent a[href]'), el => ({ href: el.href, rawHref: el.getAttribute('href') }))
    })))
  }
  pass(routes.length + ' product, tool and documentation routes render with a title and heading')
  let anchors = 0
  for (const [from, document] of documents) for (const link of document.links) {
    const href = link.href
    const url = new URL(href)
    if (url.origin !== siteUrl.origin) continue
    const belongsToSite = url.pathname === basePath || url.pathname.startsWith(basePath + '/')
    // Explicit absolute links can lead to a sibling product on the same Pages host.
    if (!belongsToSite && /^(?:https?:)?\/\//.test(link.rawHref)) continue
    assert(url.pathname === basePath || url.pathname.startsWith(basePath + '/'), 'Internal link escapes the documentation base from ' + from + ': ' + href)
    const route = url.pathname.slice(basePath.length).replace(/\.html$/, '').replace(/\/$/, '') || '/'
    assert(documents.has(route), 'Unknown internal route from ' + from + ': ' + href)
    if (url.hash) { assert(documents.get(route).ids.includes(decodeURIComponent(url.hash.slice(1))), 'Missing internal anchor from ' + from + ': ' + href); anchors++ }
  }
  pass('all article links and ' + anchors + ' heading anchors resolve')
  await page.goto(urlFor('/'), { waitUntil: 'networkidle' })
  await page.goto(urlFor('/guide/overview'), { waitUntil: 'networkidle' })
  assert(await page.locator('.VPSidebar').isVisible())
  assert(await page.locator('.VPDocAsideOutline').isVisible())
  await page.locator(`.VPNavBarMenu a[href=${JSON.stringify(pathFor('/deployment/overview'))}]`).click()
  await page.waitForURL(urlFor('/deployment/overview'))
  await page.locator(`.VPSidebar a[href=${JSON.stringify(pathFor('/reference/node-api'))}]`).click()
  await page.waitForURL(urlFor('/reference/node-api'))
  pass('header, left navigation and right page outline are usable')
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
  const theme = page.locator('.VPNavBarAppearance .VPSwitchAppearance')
  await theme.click()
  await page.waitForFunction(() => document.documentElement.classList.contains('dark'))
  await page.reload({ waitUntil: 'networkidle' })
  assert(await page.evaluate(() => document.documentElement.classList.contains('dark')))
  await page.screenshot({ path: resolve(output, 'docs-dark.png') })
  await theme.click()
  await page.waitForFunction(() => !document.documentElement.classList.contains('dark'))
  pass('theme selection switches and survives reload')
  await page.goto(urlFor('/'), { waitUntil: 'networkidle' })
  await page.screenshot({ path: resolve(output, 'docs-desktop.png') })
  await page.goto(urlFor('/reference/node-api'), { waitUntil: 'networkidle' })
  await page.screenshot({ path: resolve(output, 'api-desktop.png') })
  await page.setViewportSize({ width: 390, height: 844 })
  assert(await page.getByRole('button', { name: '文档导航' }).isVisible())
  await page.getByRole('button', { name: '文档导航' }).click()
  await page.locator('.VPSidebar.open').waitFor()
  await page.locator(`.VPSidebar a[href=${JSON.stringify(pathFor('/deployment/network'))}]`).click()
  await page.waitForURL(urlFor('/deployment/network'))
  await page.locator('.VPSidebar.open').waitFor({ state: 'detached', timeout: 5000 })
  assert(!(await page.locator('.VPSidebar').getAttribute('class')).includes('open'))
  const width = await page.evaluate(() => ({ document: document.documentElement.scrollWidth, viewport: innerWidth }))
  assert(width.document <= width.viewport + 1, 'Page overflows mobile viewport')
  await page.screenshot({ path: resolve(output, 'docs-mobile.png') })
  pass('mobile sidebar opens, navigates, closes and avoids page overflow')
  await page.goto(urlFor('/not-a-document'), { waitUntil: 'networkidle' })
  assert(await page.getByText('页面未找到', { exact: true }).isVisible())
  await page.getByRole('link', { name: '返回产品首页' }).click()
  await page.waitForURL(urlFor('/'))
  pass('unknown URL has a localized recovery link')
  await page.goto(urlFor('/'), { waitUntil: 'networkidle' })
  for (const width of [390, 768, 1440]) {
    await page.setViewportSize({ width, height: 960 })
    assert(await page.locator('.VPHero').isVisible(), 'Product headline must remain visible')
    assert(await page.getByRole('link', { name: '从源码开始', exact: true }).isVisible())
    assert(await page.locator('.product-preview img').evaluate(image => image.complete && image.naturalWidth > 0))
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Product page overflows at ' + width)
  }
  assert((await page.locator('.VPHome').innerText()).includes('源码按邀请开放'))
  await page.getByRole('link', { name: '从源码开始', exact: true }).click()
  await page.waitForURL(urlFor('/guide/quickstart'))
  pass('product home, fixture image, responsive widths, access notice and primary action work')
  await page.goto(urlFor('/tools'), { waitUntil: 'networkidle' })
  for (const name of ['CodexHome Manager', 'AgentWorkOS', 'DSH SuperTerminal']) assert((await page.locator('main').innerText()).includes(name))
  pass('public developer tools have their own discoverable product page')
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
  writeFileSync(resolve(output, 'site-verification.json'), JSON.stringify({ ok: !failure, baseUrl: urlFor('/'), routes: routes.length, passed: checks.length, checks, errors, failedRequests, failure, screenshotsRequireVisualReview: true, realModelCalls: 0 }, null, 2) + '\n')
}
