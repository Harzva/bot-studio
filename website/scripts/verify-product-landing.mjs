import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { documentRoutes } from './document-routes.mjs'

// Run against the built site at either / or its real deployment prefix, e.g.
// OPENBOT_DOCS_URL=http://127.0.0.1:4198/openbot/ \
// OPENBOT_WEB_PREVIEW_EVIDENCE=/absolute/evidence/landing \
// node scripts/verify-product-landing.mjs
// The existing product-preview and idle-demo suites remain separate regression
// gates. This suite exercises the new marketing/documentation boundary.
const website = fileURLToPath(new URL('../', import.meta.url))
const site = new URL(process.env.OPENBOT_DOCS_URL || 'http://127.0.0.1:4198/')
assert(!site.search && !site.hash, 'OPENBOT_DOCS_URL must not contain a query or fragment')
// Public-host document/resource loading may need a separate allowance; keep
// the 12-second interaction limits and all network assertions unchanged.
const navigationTimeout = Number(process.env.OPENBOT_DOCS_NAVIGATION_TIMEOUT || 12000)
assert(Number.isInteger(navigationTimeout) && navigationTimeout >= 12000 && navigationTimeout <= 60000, 'OPENBOT_DOCS_NAVIGATION_TIMEOUT must be an integer between 12000 and 60000 ms')
const basePath = site.pathname.replace(/\/+$/, '')
const base = site.origin + basePath + '/'
const pathFor = route => basePath + (route === '/' ? '/' : route + '.html')
const evidence = process.env.OPENBOT_WEB_PREVIEW_EVIDENCE || process.env.OPENBOT_DOCS_EVIDENCE || mkdtempSync(join(tmpdir(), 'openbot-product-landing-'))
mkdirSync(evidence, { recursive: true })
const manifest = JSON.parse(readFileSync(join(website, 'public/experience/manifest.json'), 'utf8'))
const executablePath = process.env.OPENBOT_DOCS_BROWSER || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
].find(existsSync)
assert(executablePath, 'Set OPENBOT_DOCS_BROWSER to an installed Chromium/Chrome executable')
const report = {
  base, navigationTimeout, browser: executablePath, previewSourceSha256: manifest.sourceSha256,
  checks: [], errors: [], failedResponses: [], failedRequests: [], forbiddenRequests: [], sockets: [], screenshots: [],
  keyboard: [], internalLinks: [], anchors: [], faq: [], viewports: [],
  scope: 'Built consumer landing and its transition to DefaultTheme documentation. Browser widths are not a physical mobile-device test. Existing preview and idle-demo suites are required separately.',
}
const iframeSelector = 'iframe[title="BotStudio 可交互界面演示"]'
let browser, context, page
const check = name => { report.checks.push(name); console.log('PASS | ' + name) }
const hrefSelector = href => 'a[href=' + JSON.stringify(href) + ']'
const landing = () => page.locator('.product-landing')
const experience = () => landing().locator('.product-experience')
const frame = () => page.frameLocator(iframeSelector)

async function screenshot(name, fullPage = false) {
  const filename = 'landing-' + name + '.png'
  await page.screenshot({ path: join(evidence, filename), fullPage, animations: 'disabled' })
  report.screenshots.push(filename)
}
async function readyLanding() {
  await landing().locator('h1').waitFor()
  await page.waitForFunction(() => Boolean(document.querySelector('#app')?.__vue_app__))
  await page.waitForFunction(() => ['true', 'false'].includes(document.querySelector('.product-experience')?.getAttribute('data-demo-enabled')))
}
async function home() {
  const response = await page.goto(base, { waitUntil: 'networkidle' })
  assert.equal(response.status(), 200, 'The built homepage must return 200')
  await readyLanding()
}
async function tabTo(locator, name) {
  assert.equal(await locator.count(), 1, name + ' must identify exactly one control')
  assert(await locator.isVisible(), name + ' must be visible')
  if (await locator.evaluate(element => element === document.activeElement)) await page.keyboard.press('Shift+Tab')
  const unfocused = await locator.evaluate(element => {
    const style = getComputedStyle(element)
    return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth, outlineColor: style.outlineColor, outlineOffset: style.outlineOffset, boxShadow: style.boxShadow }
  })
  for (let count = 0; count < 100; count++) {
    await page.keyboard.press('Tab')
    if (await locator.evaluate(element => element === document.activeElement)) {
      await page.waitForFunction(() => {
        const active = document.activeElement
        if (!active?.matches(':focus-visible')) return false
        const rect = active.getBoundingClientRect()
        return rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth
      })
      const focus = await locator.evaluate(element => {
        const style = getComputedStyle(element)
        const rect = element.getBoundingClientRect()
        return {
          visible: element === document.activeElement && element.matches(':focus-visible'), outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth, outlineColor: style.outlineColor,
          outlineOffset: style.outlineOffset, boxShadow: style.boxShadow,
          inViewport: rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth,
        }
      })
      assert(focus.visible && focus.inViewport, name + ' must receive visible keyboard focus within the viewport')
      const outlineChanged = ['outlineStyle', 'outlineWidth', 'outlineColor', 'outlineOffset'].some(key => focus[key] !== unfocused[key])
      const visibleOutline = focus.outlineStyle !== 'none' && parseFloat(focus.outlineWidth) > 0 && !['transparent', 'rgba(0, 0, 0, 0)'].includes(focus.outlineColor)
      assert((outlineChanged && visibleOutline) || (focus.boxShadow !== unfocused.boxShadow && focus.boxShadow !== 'none'), name + ' must add a visible focus indicator beyond its unfocused decoration')
      report.keyboard.push({ name, tabs: count + 1, unfocused, ...focus })
      return
    }
  }
  assert.fail(name + ' is not reachable through ordinary Tab navigation')
}
async function assertNoOverflow(label) {
  const bounds = await page.evaluate(() => ({
    viewport: innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth,
  }))
  report.viewports.push({ label, ...bounds })
  assert(bounds.document <= bounds.viewport + 1 && bounds.body <= bounds.viewport + 1, label + ' has outer horizontal overflow: ' + JSON.stringify(bounds))
}
async function assertAnchor(rawHref, name) {
  await home()
  const link = landing().locator(hrefSelector(rawHref) + ':visible').first()
  assert(await link.isVisible(), 'A visible link is required for ' + rawHref)
  // Keyboard activation also exercises a skip link that is intentionally
  // positioned offscreen until it receives focus.
  await tabTo(link, name + ' section navigation')
  await page.keyboard.press('Enter')
  const hash = new URL(rawHref, base).hash
  await page.waitForFunction(hash => location.hash === hash, hash)
  const id = decodeURIComponent(hash.slice(1))
  await page.waitForFunction(id => {
    const element = document.getElementById(id)
    if (!element) return false
    const rect = element.getBoundingClientRect()
    return rect.top < innerHeight && rect.bottom > 0
  }, id)
  report.anchors.push({ name, href: rawHref, target: id, reached: true })
}

try {
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-proxy-server'] })
  // Playwright's serviceWorkers:'block' injects a navigator.serviceWorker read
  // into every frame, which itself throws in the intentionally opaque preview.
  // Use a fresh default context; the static product does not register workers.
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce', locale: 'zh-CN' })
  // Refuse real service/account/model traffic before it can leave the browser.
  await context.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (!['GET', 'HEAD'].includes(request.method()) || /\/api(?:\/|$)/i.test(url.pathname) || (/^https?:$/.test(url.protocol) && url.origin !== site.origin)) {
      report.forbiddenRequests.push({ url: request.url(), method: request.method() })
      await route.abort('blockedbyclient')
    } else await route.continue()
  })
  await context.routeWebSocket('**', socket => {
    report.sockets.push(socket.url())
    socket.close()
  })
  page = await context.newPage()
  await page.emulateMedia({ colorScheme: null })
  page.setDefaultTimeout(12000)
  page.setDefaultNavigationTimeout(navigationTimeout)
  page.on('pageerror', error => report.errors.push(error.message))
  page.on('response', response => { if (response.status() >= 400) report.failedResponses.push({ url: response.url(), status: response.status() }) })
  page.on('requestfailed', request => {
    if (request.failure()?.errorText !== 'net::ERR_ABORTED') report.failedRequests.push({ url: request.url(), error: request.failure()?.errorText })
  })
  page.on('websocket', socket => { if (!report.sockets.includes(socket.url())) report.sockets.push(socket.url()) })
  await home()

  assert.equal(await page.locator('main').count(), 1, 'The parent page must have exactly one semantic main')
  assert.equal(await page.locator('h1').count(), 1, 'The parent page must have exactly one h1')
  assert.equal(await landing().locator('main h1').count(), 1)
  assert.equal(await landing().locator('header').count(), 1)
  assert.equal(await landing().locator('footer').count(), 1)
  assert.equal(await page.locator('.VPDoc, .VPNav, .VPSidebar, .VPDocAsideOutline').count(), 0, 'The consumer homepage must own its shell')
  assert.equal(await experience().count(), 1, 'The existing App experience must be embedded once')
  assert((await page.title()).includes('BotStudio'))
  check('The standalone consumer homepage owns one header, main, h1 and footer without the documentation shell')

  const marketing = await landing().evaluate(element => {
    const copy = element.cloneNode(true)
    copy.querySelectorAll('.product-experience').forEach(node => node.remove())
    const productCopy = copy.cloneNode(true)
    // Published package versions belong to the explicitly labelled platform
    // download details; they must remain absent from the rest of the pitch.
    productCopy.querySelectorAll('.platform-cards__detail').forEach(node => node.remove())
    return { text: copy.textContent.replace(/\s+/g, ' ').trim(), versionText: productCopy.textContent, codeBlocks: copy.querySelectorAll('pre, table, .vp-code-group, [class*="language-"]').length }
  })
  assert.equal(marketing.codeBlocks, 0, 'Marketing sections must not turn into code blocks or reference tables')
  assert(!/\bv?\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/.test(marketing.versionText), 'Version metadata outside verified platform download details belongs in documentation')
  assert(!/OPENBOT_[A-Z_]+|\/api\/|127\.0\.0\.1|localhost|WebSocket|docker\s+(?:run|compose)|(?:GET|POST|PUT|PATCH|DELETE)\s+\/|\b(?:ASAR|SHA-?256|CI\/CD)\b/i.test(marketing.text), 'Marketing sections contain infrastructure payload')
  assert(marketing.text.length > 200, 'The homepage needs substantive product copy')
  const hero = landing().locator('h1').locator('xpath=ancestor::section[1]')
  assert.equal(await hero.count(), 1, 'The product promise belongs to a semantic hero section')
  const heroLinks = await hero.locator('a[href]').evaluateAll(elements => elements.map(element => ({ text: element.textContent.trim(), rawHref: element.getAttribute('href'), href: element.href })))
  const guideCTA = heroLinks.find(link => new URL(link.href).origin === site.origin && /\/guide\/[^/]+\.html$/.test(new URL(link.href).pathname))
  const previewCTA = heroLinks.find(link => {
    const url = new URL(link.href)
    return url.origin === site.origin && url.pathname === new URL(base).pathname && Boolean(url.hash)
  })
  assert(guideCTA?.text, 'The hero needs a labeled link to an actual getting-started guide')
  assert(previewCTA?.text, 'The hero needs a labeled link to the live preview section')
  const previewTarget = decodeURIComponent(new URL(previewCTA.href).hash.slice(1))
  assert(await page.evaluate(id => {
    const target = document.getElementById(id)
    return Boolean(target?.matches('.product-experience') || target?.querySelector('.product-experience'))
  }, previewTarget), 'The preview CTA must target the actual App experience')
  const downloadLinks = await landing().locator('a[href]').evaluateAll(elements => elements.filter(element => element.hasAttribute('download') || /\.(?:dmg|pkg|exe|msi|deb|AppImage|zip)(?:[?#]|$)/i.test(element.getAttribute('href')) || /下载|download/i.test(element.textContent)).map(element => ({ text: element.textContent.trim(), href: element.getAttribute('href'), platform: element.closest('[data-platform-card]')?.getAttribute('data-platform-card') || null })))
  assert.deepEqual(downloadLinks, [
    { text: '平台与下载', href: '#platforms', platform: null },
    { text: '下载', href: basePath + '/download/', platform: null },
    { text: '查看 macOS 下载', href: pathFor('/guide/platforms') + '#macos', platform: 'macos' },
    { text: '查看 Windows 预览下载', href: pathFor('/guide/platforms') + '#windows', platform: 'windows' },
  ], 'The public landing links to the download center and the verified platform details')
  assert.equal(await landing().locator('[data-platform-card="macos"] a').getAttribute('href'), pathFor('/guide/platforms') + '#macos')
  check('Product copy stays consumer-facing and its hero offers a real guide and actual preview without a fake download')
  const firstScreen = await hero.evaluate((element, hrefs) => [element.querySelector('h1'), ...hrefs.map(href => Array.from(element.querySelectorAll('a[href]')).find(link => link.getAttribute('href') === href))].map(node => {
    if (!node) return false
    const rect = node.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth
  }), [guideCTA.rawHref, previewCTA.rawHref])
  assert.deepEqual(firstScreen, [true, true, true], 'The product promise and both real CTAs must be visible in the desktop first screen')
  check('The desktop first screen shows the product promise and both actual entry points')

  const ids = await page.locator('[id]').evaluateAll(elements => elements.map(element => element.id))
  assert.equal(new Set(ids).size, ids.length, 'Parent-page anchor IDs must be unique')
  const links = await landing().locator('a[href]').evaluateAll(elements => elements.map(element => ({ text: element.textContent.trim() || element.getAttribute('aria-label') || '', rawHref: element.getAttribute('href'), href: element.href })))
  const internal = new Map()
  const sectionLinks = new Map()
  for (const link of links) {
    assert(link.text, 'Every landing link needs an accessible label')
    assert(link.rawHref && link.rawHref !== '#', 'Landing links must have concrete destinations')
    const url = new URL(link.href)
    assert(['http:', 'https:', 'mailto:'].includes(url.protocol), 'Landing links must use a navigable protocol: ' + link.href)
    if (url.origin !== site.origin) continue
    assert(url.pathname === basePath || url.pathname.startsWith(basePath + '/'), 'Landing link escapes deployment prefix: ' + link.href)
    const route = url.pathname.slice(basePath.length).replace(/\.html$/, '').replace(/\/$/, '') || '/'
    const researchPdf = /^\/research\/[^/]+\.pdf$/.test(route)
    assert(researchPdf || documentRoutes.some(document => (document.replace(/\/$/, '') || '/') === route), 'Unknown internal landing destination: ' + link.href)
    if (route === '/' && url.hash) {
      assert(ids.includes(decodeURIComponent(url.hash.slice(1))), 'Missing homepage section: ' + link.href)
      sectionLinks.set(url.hash, link)
    } else internal.set(url.pathname + url.hash, { ...link, researchPdf })
  }
  assert(sectionLinks.size >= 2, 'The product navigation must link to real sections')
  for (const link of internal.values()) {
    const url = new URL(link.href)
    const response = await context.request.get(url.href, { maxRedirects: 0 })
    assert.equal(response.status(), 200, 'Internal landing destination must exist: ' + link.href)
    const contentType = response.headers()['content-type'] || ''
    if (link.researchPdf) {
      assert.match(contentType, /^application\/pdf\b/i, 'Research destination must serve a PDF: ' + link.href)
      assert.equal((await response.body()).subarray(0, 5).toString(), '%PDF-', link.href)
    } else {
      assert.match(contentType, /text\/html/, 'Internal destination must be a page: ' + link.href)
    }
    if (url.hash && !link.researchPdf) {
      const body = await response.text()
      const escaped = decodeURIComponent(url.hash.slice(1)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      assert(new RegExp('id=["\\\']' + escaped + '["\\\']').test(body), 'Missing destination document anchor: ' + link.href)
    }
    report.internalLinks.push({ text: link.text, href: link.href, status: response.status() })
  }
  for (const link of sectionLinks.values()) await assertAnchor(link.rawHref, link.text)
  check('Landing links honor the deployment prefix, return real pages or PDF files, and section links scroll to their targets')

  await home()
  const previewLink = hero.locator(hrefSelector(previewCTA.rawHref) + ':visible').first()
  await tabTo(previewLink, 'Hero preview CTA')
  await page.keyboard.press('Enter')
  await page.waitForFunction(id => location.hash === '#' + id && document.getElementById(id)?.getBoundingClientRect().top < innerHeight, previewTarget)
  assert.equal(await experience().locator('iframe').count(), 0, 'An anchor must not silently start a preview under reduced motion')
  check('The hero preview CTA is reachable and usable by ordinary keyboard navigation')

  await home()
  const guideLink = hero.locator(hrefSelector(guideCTA.rawHref) + ':visible').first()
  await tabTo(guideLink, 'Hero getting-started CTA')
  await page.keyboard.press('Enter')
  await page.waitForURL(guideCTA.href)
  await page.locator('.VPDoc h1').waitFor()
  assert.equal(await landing().count(), 0)
  assert(await page.locator('.VPNav').isVisible())
  assert(await page.locator('.VPSidebar').isVisible())
  assert(await page.locator('.VPDocAsideOutline').isVisible())
  const searchButton = page.getByRole('button', { name: '搜索文档', exact: true }).first()
  await tabTo(searchButton, 'Documentation search')
  await page.keyboard.press('Enter')
  const search = page.locator('.VPLocalSearchBox')
  await search.waitFor({ state: 'visible' })
  await search.locator('input[type="search"]').fill('接管')
  await search.locator('a.result').first().waitFor()
  assert(await search.locator('a.result').count() > 0)
  await page.keyboard.press('Escape')
  await search.waitFor({ state: 'hidden' })
  await page.locator('.VPSidebar ' + hrefSelector(pathFor('/reference/node-api'))).click()
  await page.waitForURL(site.origin + pathFor('/reference/node-api'))
  const group = page.locator('.vp-code-group').first()
  await group.locator('.tabs label').filter({ hasText: /^Python$/ }).click()
  await group.locator('.language-python.active').waitFor()
  assert((await group.locator('.blocks .active').innerText()).includes('urllib.request'))
  await group.locator('.tabs label').filter({ hasText: /^Node.js$/ }).click()
  await group.locator('.language-js.active').waitFor()
  assert((await group.locator('.blocks .active').innerText()).includes('await fetch'))
  await screenshot('documentation-boundary')
  await page.locator('.VPNavBarMenu ' + hrefSelector(pathFor('/'))).click()
  await page.waitForURL(base)
  await readyLanding()
  assert.equal(await page.locator('.VPDoc, .VPSidebar').count(), 0)
  check('Following the real hero guide preserves DefaultTheme sidebar, outline, keyboard search and working code groups; product navigation restores the standalone homepage')

  const themeButton = landing().locator('header .VPSwitchAppearance:visible').first()
  const beforeTheme = await page.locator('html').evaluate(element => element.classList.contains('dark'))
  const beforeSurface = await landing().evaluate(element => getComputedStyle(element).backgroundColor)
  await tabTo(themeButton, 'Homepage theme toggle')
  await page.keyboard.press('Enter')
  await page.waitForFunction(before => document.documentElement.classList.contains('dark') !== before, beforeTheme)
  const afterSurface = await landing().evaluate(element => getComputedStyle(element).backgroundColor)
  assert.notEqual(afterSurface, beforeSurface, 'Theme activation must visibly change the product surface')
  await page.reload({ waitUntil: 'networkidle' })
  await readyLanding()
  assert.equal(await page.locator('html').evaluate(element => element.classList.contains('dark')), !beforeTheme, 'The homepage theme choice must survive reload')
  await tabTo(themeButton, 'Homepage theme toggle after reload')
  await page.keyboard.press('Space')
  await page.waitForFunction(before => document.documentElement.classList.contains('dark') === before, beforeTheme)
  check('The homepage owns a keyboard-operable light/dark toggle that changes the rendered surface and preserves its choice across reload')

  const disclosures = landing().locator('details')
  for (let index = 0; index < await disclosures.count(); index++) {
    const detail = disclosures.nth(index)
    const summary = detail.locator('summary')
    assert.equal(await summary.count(), 1)
    const name = (await summary.innerText()).trim()
    assert(name, 'FAQ summaries need an accessible question')
    assert.equal(await detail.evaluate(element => element.open), false, 'FAQ answers should start collapsed')
    await tabTo(summary, 'FAQ: ' + name)
    await page.keyboard.press('Enter')
    assert.equal(await detail.evaluate(element => element.open), true)
    assert((await detail.innerText()).trim().length > name.length + 10, 'Opening a FAQ must reveal an actual answer')
    await page.keyboard.press('Space')
    assert.equal(await detail.evaluate(element => element.open), false)
    report.faq.push({ name, keyboardExpanded: true, keyboardCollapsed: true })
  }
  const faqButtons = landing().locator('[aria-expanded][aria-controls]:not(header *)')
  for (let index = 0; index < await faqButtons.count(); index++) {
    const button = faqButtons.nth(index)
    const id = await button.getAttribute('aria-controls')
    const panel = page.locator('[id=' + JSON.stringify(id) + ']')
    assert.equal(await panel.count(), 1, 'A disclosure must control an existing answer')
    assert.equal(await button.getAttribute('aria-expanded'), 'false')
    await tabTo(button, 'FAQ disclosure: ' + (await button.innerText()).trim())
    await page.keyboard.press('Enter')
    assert.equal(await button.getAttribute('aria-expanded'), 'true')
    assert(await panel.isVisible())
    assert((await panel.innerText()).trim().length > 10)
    await page.keyboard.press('Space')
    assert.equal(await button.getAttribute('aria-expanded'), 'false')
    assert(!(await panel.isVisible()))
    report.faq.push({ id, keyboardExpanded: true, keyboardCollapsed: true })
  }
  check(report.faq.length ? 'Every FAQ disclosure reveals and hides a substantive answer using Enter and Space' : 'The homepage has no FAQ disclosure requiring keyboard interaction')

  for (const size of [{ width: 1440, height: 1000 }, { width: 980, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size)
    await page.evaluate(() => scrollTo(0, 0))
    await assertNoOverflow(size.width + 'px poster')
    assert(await landing().locator('h1').isVisible())
    if (size.width === 390) {
      const menu = landing().locator('header button[aria-expanded][aria-controls]:visible')
      if (await menu.count()) {
        assert.equal(await menu.count(), 1)
        assert.equal(await menu.getAttribute('aria-expanded'), 'false')
        await tabTo(menu, 'Mobile product navigation')
        await page.keyboard.press('Enter')
        assert.equal(await menu.getAttribute('aria-expanded'), 'true')
        const panel = page.locator('[id=' + JSON.stringify(await menu.getAttribute('aria-controls')) + ']')
        assert(await panel.isVisible())
        const menuLinks = await panel.locator('a[href]').evaluateAll(elements => elements.map(element => ({ rawHref: element.getAttribute('href'), href: element.href })))
        const menuTarget = menuLinks.find(link => {
          const url = new URL(link.href)
          return url.origin === site.origin && url.pathname === new URL(base).pathname && Boolean(url.hash)
        }) || menuLinks.find(link => {
          const url = new URL(link.href)
          return url.origin === site.origin && url.pathname.startsWith(basePath + '/') && url.pathname !== new URL(base).pathname
        })
        assert(menuTarget, 'Mobile navigation must expose a real product section or document')
        const mobileLink = panel.locator(hrefSelector(menuTarget.rawHref)).first()
        const menuDestination = new URL(menuTarget.href)
        await tabTo(mobileLink, 'Mobile product section or document navigation')
        await page.keyboard.press('Enter')
        if (menuDestination.pathname === new URL(base).pathname) {
          await page.waitForFunction(hash => location.hash === hash, menuDestination.hash)
          const id = decodeURIComponent(menuDestination.hash.slice(1))
          await page.waitForFunction(id => {
            const rect = document.getElementById(id)?.getBoundingClientRect()
            return Boolean(rect && rect.top < innerHeight && rect.bottom > 0)
          }, id)
        } else {
          await page.waitForURL(menuTarget.href)
          await page.locator('.VPDoc h1').waitFor()
          await page.goBack({ waitUntil: 'networkidle' })
          await readyLanding()
        }
        await page.waitForFunction(() => document.querySelector('.product-landing header button[aria-expanded][aria-controls]')?.getAttribute('aria-expanded') === 'false')
        assert.equal(await menu.getAttribute('aria-expanded'), 'false', 'Selecting mobile navigation must close its menu')
      } else {
        assert(await hero.locator(hrefSelector(guideCTA.rawHref)).isVisible() && await hero.locator(hrefSelector(previewCTA.rawHref)).isVisible(), 'The compact page must retain its actual guide and preview entry points')
      }
    }
    await screenshot('poster-' + size.width, true)
  }
  check('Desktop, 980px and 390px poster layouts stay within the viewport and compact product navigation remains keyboard usable')

  await page.setViewportSize({ width: 1440, height: 1000 })
  await experience().scrollIntoViewIfNeeded()
  const tryButton = experience().getByRole('button', { name: '点击体验', exact: true })
  await tabTo(tryButton, 'Try the real App preview')
  await page.keyboard.press('Enter')
  await experience().locator(iframeSelector).waitFor()
  await page.waitForFunction(version => document.querySelector('.product-experience')?.getAttribute('data-app-version') === version, manifest.appVersion)
  await frame().locator('#chat-input').waitFor()
  assert.equal(await experience().locator('iframe').count(), 1)
  assert.equal(await page.locator('iframe').count(), 1, 'The landing must not mount a duplicate hidden preview')
  assert.equal(await experience().locator('.frame-state').count(), 0)
  assert.equal(await experience().locator('iframe').getAttribute('sandbox'), 'allow-scripts')
  assert.equal(await frame().locator('#app-ver').innerText(), 'v' + manifest.appVersion)
  assert.deepEqual(await frame().locator('#bot-list .bot-item').evaluateAll(elements => elements.map(element => element.dataset.id).sort()), ['preview-brain', 'preview-design', 'preview-scout'])
  await frame().locator('[data-id="preview-scout"] .bot-select').click()
  assert((await frame().locator('#messages').innerText()).includes('核对上手文档'))
  assert.equal(await frame().locator('body').evaluate(() => window.OpenBotBridge), null)
  assert.equal(await frame().locator('body').evaluate(() => { try { return Boolean(parent.document) } catch { return false } }), false)
  const previewDisclosure = await experience().locator('.experience-disclaimer').innerText()
  assert(/示例|演示/.test(previewDisclosure) && /不会调用模型|不执行任务|不会执行任务|不进行模型调用/.test(previewDisclosure), 'The preview must clearly disclose example content without executing model tasks')
  await screenshot('real-preview')
  check('The new homepage mounts the existing opaque App preview once, with the exact source version, original three Bots and real Scout conversation')

  for (const size of [{ width: 1440, height: 1000 }, { width: 980, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size)
    await experience().scrollIntoViewIfNeeded()
    await assertNoOverflow(size.width + 'px live preview')
    assert.equal(await experience().locator('iframe').count(), 1)
    if (size.width === 390) {
      const frameViewport = experience().locator('.experience-frame')
      const scroll = await frameViewport.evaluate(element => {
        const before = element.scrollLeft
        element.scrollLeft = element.scrollWidth
        return { before, after: element.scrollLeft, width: element.clientWidth, content: element.scrollWidth, overflow: getComputedStyle(element).overflowX }
      })
      assert(scroll.content > scroll.width && scroll.after > scroll.before, 'The actual compact preview must scroll inside its own viewport')
      assert.equal(scroll.overflow, 'auto')
    }
    await screenshot('preview-' + size.width)
  }
  const collapse = experience().getByRole('button', { name: '收起', exact: true })
  await tabTo(collapse, 'Collapse the App preview')
  await page.keyboard.press('Enter')
  assert.equal(await experience().locator('iframe').count(), 0)
  await assertNoOverflow('390px collapsed preview')
  check('The live preview stays inside all three page widths, scrolls internally on mobile, and can be collapsed from the keyboard')

  assert.deepEqual(report.errors, [])
  assert.deepEqual(report.failedResponses, [])
  assert.deepEqual(report.failedRequests, [])
  assert.deepEqual(report.forbiddenRequests, [])
  assert.deepEqual(report.sockets, [])
  check('The complete consumer-to-docs-to-preview flow has no runtime/resource errors, external account/model/API writes or socket connections')
  report.ok = true
} catch (error) {
  report.ok = false
  report.error = error.stack
  process.exitCode = 1
  if (page) {
    report.failureUrl = page.url()
    await screenshot('failure').catch(() => {})
  }
  console.error(error.stack)
} finally {
  await browser?.close()
  writeFileSync(join(evidence, 'product-landing-verification.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ ok: report.ok, passed: report.checks.length, checks: report.checks, error: report.error, evidence }, null, 2))
}
