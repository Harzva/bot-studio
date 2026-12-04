import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { platformCards } from '../.vitepress/theme/platforms.ts'

// Exercise an already-built artifact at its actual deployment prefix:
// OPENBOT_DOCS_URL=http://127.0.0.1:4198/openbot/ \
// OPENBOT_PLATFORMS_EVIDENCE=/absolute/evidence/platforms \
// node scripts/verify-platforms.mjs
// No server/build, App, real account, external release request or binary download.
const site = new URL(process.env.OPENBOT_DOCS_URL || 'http://127.0.0.1:4198/openbot/')
assert(!site.search && !site.hash, 'OPENBOT_DOCS_URL must not contain a query or fragment')
// Public-host document/resource loading may need a separate allowance; keep
// the 12-second interaction limits and all network assertions unchanged.
const navigationTimeout = Number(process.env.OPENBOT_DOCS_NAVIGATION_TIMEOUT || 12000)
assert(Number.isInteger(navigationTimeout) && navigationTimeout >= 12000 && navigationTimeout <= 60000, 'OPENBOT_DOCS_NAVIGATION_TIMEOUT must be an integer between 12000 and 60000 ms')
const basePath = site.pathname.replace(/\/+$/, '')
const base = site.origin + basePath + '/'
const pathFor = route => basePath + (route === '/' ? '/' : route + '.html')
const urlFor = route => site.origin + pathFor(route)
const ownsPath = pathname => pathname === basePath || pathname.startsWith(basePath + '/')
const requestedEvidence = process.env.OPENBOT_PLATFORMS_EVIDENCE || mkdtempSync(join(tmpdir(), 'openbot-platforms-'))
mkdirSync(requestedEvidence, { recursive: true })
const evidence = existsSync(join(requestedEvidence, 'platforms-verification.json'))
  ? mkdtempSync(join(requestedEvidence, 'rerun-')) : requestedEvidence
const executablePath = process.env.OPENBOT_DOCS_BROWSER || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
].find(existsSync)
assert(executablePath, 'Set OPENBOT_DOCS_BROWSER to an installed Chrome/Chromium executable')

// These are the independently agreed public-availability checkpoint, rather
// than expectations derived solely from the component rendering its own data.
// Updating this contract requires checking public release evidence again.
const publicCheckpoint = [
  { id: 'macos', name: 'macOS', status: 'preview', statusLabel: '公开下载' },
  { id: 'windows', name: 'Windows', status: 'preview', statusLabel: '未签名预览' },
  { id: 'android', name: 'Android', status: 'development', statusLabel: '开发中' },
  { id: 'harmonyos', name: 'HarmonyOS', status: 'development', statusLabel: '开发中' },
  { id: 'ios', name: 'iOS', status: 'development', statusLabel: '开发中' },
]
const surfaces = [
  { route: '/', name: 'home' },
  { route: '/guide/overview', name: 'overview' },
]
const downloadGuide = '/guide/platforms'
const hooks = { wrapper: '.platform-cards', card: '[data-platform-card]', action: '.platform-cards__action' }
const metadataPath = fileURLToPath(new URL('../.vitepress/theme/platforms.ts', import.meta.url))
const releaseManifest = JSON.parse(readFileSync(new URL('../public/downloads/releases.json', import.meta.url), 'utf8'))
const publishedChecksums = readFileSync(new URL('../public/downloads/SHA256SUMS.txt', import.meta.url), 'utf8')
const windowsReleaseUrl = 'https://wave.sh.cn/openbot/downloads/Bot-Studio-1.0.34-win-x64-preview-setup.exe'
const macReleaseUrl = 'https://github.com/Harzva/bot-studio/releases/tag/v1.0.36'
const macDownloadUrl = 'https://github.com/Harzva/bot-studio/releases/download/v1.0.36/Bot.Studio-1.0.36-arm64.dmg'
const report = {
  base, navigationTimeout, browser: executablePath, startedAt: new Date().toISOString(),
  metadataSha256: createHash('sha256').update(readFileSync(metadataPath)).digest('hex'),
  publicCheckpoint, cases: [], checks: [], screenshots: [], surfaces: [], links: [], navigation: [], keyboard: [], layouts: [], staticStates: [],
  errors: [], console: [], failedResponses: [], failedRequests: [], forbiddenRequests: [], sockets: [], currentSystem: [],
  scope: 'Homepage and overview cards in light/dark at 390/768/1440px, plus the standalone download page at 390/1440px. The current-system hint is checked against emulated browser platforms.',
  releasePolicy: 'This suite verifies the Wave installer link and public GitHub Apple Silicon DMG link without making external binary requests.',
  screenshotPolicy: 'PNG evidence requires independent visual review; geometry checks do not certify every painted pixel.',
}
let browser, page, context
const cards = () => page.locator(hooks.card)
const wrapper = () => page.locator(hooks.wrapper)
const card = id => page.locator('[data-platform-card=' + JSON.stringify(id) + ']')
const action = id => card(id).locator('a[href]')
const hrefSelector = href => 'a[href=' + JSON.stringify(href) + ']'
const expectedHref = platform => platform.action.external ? platform.action.href : site.origin + basePath + platform.action.href
const downloadPage = () => page.locator('.VPPage main.download-page')

async function screenshot(name, locator = wrapper()) {
  const filename = 'platforms-' + name + '.png'
  await locator.screenshot({ path: join(evidence, filename), animations: 'disabled' })
  report.screenshots.push(filename)
}

async function newPage(contextOptions = {}) {
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce', colorScheme: 'light', locale: 'zh-CN', ...contextOptions })
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url())
    const servicePath = /\/(?:api|v1|v2|oauth|auth|login|account|session|completions|responses|models|chat\/completions)(?:\/|$)/i.test(url.pathname)
    if (request.method() !== 'GET' || url.origin !== site.origin || !ownsPath(url.pathname) || servicePath) {
      report.forbiddenRequests.push({ case: report.cases.at(-1)?.name, url: request.url(), method: request.method() })
      await route.abort('blockedbyclient')
    } else await route.continue()
  })
  await context.routeWebSocket('**', socket => {
    report.sockets.push({ case: report.cases.at(-1)?.name, url: socket.url() })
    socket.close()
  })
  context.on('page', opened => {
    opened.setDefaultTimeout(12000)
    opened.setDefaultNavigationTimeout(navigationTimeout)
    opened.on('pageerror', error => report.errors.push({ case: report.cases.at(-1)?.name, url: opened.url(), error: error.message, stack: error.stack }))
    opened.on('console', message => {
      if (['error', 'warning'].includes(message.type())) report.console.push({ case: report.cases.at(-1)?.name, type: message.type(), text: message.text(), location: message.location() })
    })
    opened.on('response', response => {
      if (response.status() >= 400) report.failedResponses.push({ case: report.cases.at(-1)?.name, url: response.url(), status: response.status() })
    })
    opened.on('requestfailed', request => report.failedRequests.push({ case: report.cases.at(-1)?.name, url: request.url(), error: request.failure()?.errorText }))
    opened.on('websocket', socket => {
      if (!report.sockets.some(item => item.url === socket.url())) report.sockets.push({ case: report.cases.at(-1)?.name, url: socket.url() })
    })
  })
  page = await context.newPage()
}

async function ready(route) {
  const title = route === '/' ? '.product-landing h1' : route === downloadGuide ? '.VPPage h1' : '.VPDoc h1'
  await page.locator(title).waitFor()
  await page.waitForFunction(() => Boolean(document.querySelector('#app')?.__vue_app__))
  if (route !== downloadGuide) await wrapper().waitFor()
  await page.evaluate(() => document.fonts.ready)
}

async function visit(route) {
  const response = await page.goto(urlFor(route), { waitUntil: 'networkidle' })
  assert.equal(response?.status(), 200, route + ' must return HTTP 200')
  await ready(route)
}

async function runCase(name, callback) {
  const item = { name, ok: false, startedAt: new Date().toISOString() }
  report.cases.push(item)
  const started = Date.now()
  page = context = undefined
  try {
    await callback(item)
    item.ok = true
    report.checks.push(name)
  } catch (error) {
    item.error = error.stack
    process.exitCode = 1
    if (page && !page.isClosed()) {
      item.failureUrl = page.url()
      const filename = 'platforms-failure-' + report.cases.length + '.png'
      await page.screenshot({ path: join(evidence, filename), fullPage: true, animations: 'disabled' }).then(() => report.screenshots.push(filename)).catch(() => {})
    }
  } finally {
    item.elapsedWallMs = Date.now() - started
    await context?.close()
    console.log(JSON.stringify({ case: name, ok: item.ok, elapsedWallMs: item.elapsedWallMs, error: item.error }))
  }
}

async function renderedSurface(surface) {
  assert.equal(await wrapper().count(), 1, surface.name + ': exactly one shared platform grid')
  assert.equal(await cards().count(), 5, surface.name + ': all five platforms must be rendered')
  const actual = await cards().evaluateAll(elements => elements.map(element => ({
    id: element.getAttribute('data-platform-card'), status: element.getAttribute('data-platform-status'),
    heading: element.querySelector('h3')?.textContent.trim(), headingId: element.querySelector('h3')?.id,
    labelledBy: element.getAttribute('aria-labelledby'), text: element.textContent.replace(/\s+/g, ' ').trim(),
    actionCount: element.querySelectorAll('a[href]').length,
  })))
  assert.deepEqual(actual.map(({ id, status, heading }) => ({ id, status, name: heading })), publicCheckpoint.map(({ id, status, name }) => ({ id, status, name })), surface.name + ': rendered availability must match the independent public checkpoint')
  for (const platform of platformCards) {
    const item = actual.find(item => item.id === platform.id)
    assert.equal(item.actionCount, 1, platform.id + ': exactly one concrete action')
    assert(item.headingId && item.labelledBy === item.headingId, platform.id + ': article must have an actual accessible heading')
    assert(await card(platform.id).isVisible(), surface.name + ': ' + platform.name + ' is hidden')
    assert(await page.locator('main').evaluate((element, id) => element.contains(document.querySelector('[data-platform-card="' + id + '"]')), platform.id), 'Cards belong in the main page content')
    for (const text of [platform.statusLabel, platform.description, platform.detail]) assert(item.text.includes(text), surface.name + ': ' + platform.id + ' is missing metadata copy: ' + text)
    const link = action(platform.id)
    assert.equal((await link.innerText()).trim(), platform.action.label)
    assert.equal(await link.getAttribute('download'), null, 'No card may turn a release page or a plan into a binary download')
    assert.equal(await link.evaluate(element => element.href), expectedHref(platform), surface.name + ': ' + platform.id + ' action destination')
    assert(await link.isVisible(), platform.id + ': action must stay visible')
    if (platform.action.external) {
      assert.equal(await link.getAttribute('target'), '_blank')
      const rel = (await link.getAttribute('rel') || '').split(/\s+/)
      assert(rel.includes('noopener') && rel.includes('noreferrer'), 'The external release page needs safe new-tab attributes')
    } else assert(!await link.getAttribute('target'), 'Plan and progress actions stay in the current tab')
    assert.equal(await card(platform.id).locator('svg:not([aria-hidden="true"]):not([aria-hidden="true"] svg)').count(), 0, 'Platform illustrations must not add repeated accessible text')
  }
  const ids = await page.locator('[id]').evaluateAll(elements => elements.map(element => element.id))
  assert.equal(new Set(ids).size, ids.length, surface.name + ': page IDs must be unique, including reusable card headings and real section anchors')
  return { ...surface, url: page.url(), cards: actual }
}

async function tabTo(locator, label) {
  assert.equal(await locator.count(), 1, label + ': one control')
  assert(await locator.isVisible(), label + ': visible control')
  if (await locator.evaluate(element => element === document.activeElement)) await page.keyboard.press('Shift+Tab')
  const before = await locator.evaluate(element => {
    const style = getComputedStyle(element)
    return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth, outlineColor: style.outlineColor, outlineOffset: style.outlineOffset, boxShadow: style.boxShadow }
  })
  for (let tabs = 1; tabs <= 120; tabs++) {
    await page.keyboard.press('Tab')
    if (!await locator.evaluate(element => element === document.activeElement)) continue
    const focus = await locator.evaluate(element => {
      const style = getComputedStyle(element), r = element.getBoundingClientRect()
      return { visible: element.matches(':focus-visible'), outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth, outlineColor: style.outlineColor, outlineOffset: style.outlineOffset, boxShadow: style.boxShadow, inViewport: r.top >= -1 && r.bottom <= innerHeight + 1 && r.left >= -1 && r.right <= innerWidth + 1 }
    })
    assert(focus.visible && focus.inViewport, label + ': ordinary Tab must scroll the focused action into view')
    const outlineChanged = ['outlineStyle', 'outlineWidth', 'outlineColor', 'outlineOffset'].some(key => focus[key] !== before[key])
    const visibleOutline = focus.outlineStyle !== 'none' && parseFloat(focus.outlineWidth) > 0 && !['transparent', 'rgba(0, 0, 0, 0)'].includes(focus.outlineColor)
    assert((outlineChanged && visibleOutline) || (focus.boxShadow !== before.boxShadow && focus.boxShadow !== 'none'), label + ': focus needs a visible indicator beyond its resting decoration')
    report.keyboard.push({ label, tabs, before, ...focus })
    return
  }
  assert.fail(label + ': action is not reachable by ordinary Tab navigation')
}

async function layout(surface, width, scheme) {
  const geometry = await wrapper().evaluate(element => {
    const rect = node => {
      const r = node.getBoundingClientRect()
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
    }
    return {
      viewport: innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth, wrapper: rect(element),
      cards: Array.from(element.querySelectorAll('[data-platform-card]'), node => ({
        id: node.getAttribute('data-platform-card'), rect: rect(node), width: node.clientWidth, contentWidth: node.scrollWidth,
        children: Array.from(node.children, child => ({ tag: child.tagName, class: child.className, rect: rect(child), width: child.clientWidth, contentWidth: child.scrollWidth, height: child.clientHeight, contentHeight: child.scrollHeight })),
        inlineGroups: Array.from(node.querySelectorAll('.platform-cards__topline, a[href]'), group => ({ rect: rect(group), items: Array.from(group.children, child => rect(child)) })),
        action: rect(node.querySelector('a[href]')),
      })),
    }
  })
  const label = surface.name + ' ' + width + 'px ' + scheme
  assert(geometry.document <= width + 1 && geometry.body <= width + 1, label + ': outer horizontal overflow ' + JSON.stringify(geometry))
  const overlap = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1
  for (const [index, item] of geometry.cards.entries()) {
    assert(item.rect.left >= -1 && item.rect.right <= width + 1, label + ': ' + item.id + ' leaves viewport')
    assert(item.contentWidth <= item.width + 1, label + ': ' + item.id + ' content overflows its card')
    assert(item.action.width >= 44 && item.action.height >= 44, label + ': ' + item.id + ' needs a 44px touch target')
    for (const child of item.children) {
      assert(child.rect.left >= item.rect.left - 1 && child.rect.right <= item.rect.right + 1 && child.rect.top >= item.rect.top - 1 && child.rect.bottom <= item.rect.bottom + 1, label + ': ' + item.id + ' child leaves its card: ' + child.class)
      assert(child.contentWidth <= child.width + 1, label + ': ' + item.id + ' text/content overflow: ' + child.class)
      assert(child.contentHeight <= child.height + 1, label + ': ' + item.id + ' text/content is vertically clipped: ' + child.class)
    }
    for (let i = 0; i < item.children.length; i++) for (let j = i + 1; j < item.children.length; j++) assert(!overlap(item.children[i].rect, item.children[j].rect), label + ': overlapping content within ' + item.id)
    for (const group of item.inlineGroups) {
      for (const r of group.items) assert(r.left >= group.rect.left - 1 && r.right <= group.rect.right + 1 && r.top >= group.rect.top - 1 && r.bottom <= group.rect.bottom + 1, label + ': ' + item.id + ' inline content leaves its row')
      for (let i = 0; i < group.items.length; i++) for (let j = i + 1; j < group.items.length; j++) assert(!overlap(group.items[i], group.items[j]), label + ': ' + item.id + ' inline icon, status or action text overlap')
    }
    for (const other of geometry.cards.slice(index + 1)) assert(!overlap(item.rect, other.rect), label + ': platform cards overlap')
    await action(item.id).scrollIntoViewIfNeeded()
    assert(await action(item.id).evaluate(element => {
      const r = element.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return Boolean(hit && (hit === element || element.contains(hit)))
    }), label + ': ' + item.id + ' action is blocked by another element')
  }
  report.layouts.push({ surface: surface.name, width, scheme, ...geometry })
  await screenshot(surface.name + '-' + width + '-' + scheme)
}

async function staticState(label) {
  await wrapper().scrollIntoViewIfNeeded()
  await page.mouse.move(2, 2)
  const snapshot = () => wrapper().evaluate(element => Array.from(element.querySelectorAll('*'), node => {
    const style = getComputedStyle(node), r = node.getBoundingClientRect(), root = element.getBoundingClientRect()
    return { tag: node.tagName, class: node.getAttribute('class'), x: r.left - root.left, y: r.top - root.top, width: r.width, height: r.height, transform: style.transform, animationName: style.animationName, running: node.getAnimations().filter(animation => animation.playState === 'running').length }
  }))
  const before = await snapshot()
  await action('macos').hover()
  await delay(450)
  const after = await snapshot()
  assert.equal(after.length, before.length, label + ': cards must not mount a moving alternate presentation')
  assert(before.length > 0 && before.every(item => item.running === 0 && item.animationName === 'none'), label + ': platform cards must have no running animation')
  for (const [index, item] of after.entries()) {
    assert.equal(item.running, 0, label + ': no animation on hover')
    assert.equal(item.animationName, 'none', label + ': no platform animation is introduced')
    for (const key of ['x', 'y', 'width', 'height']) assert(Math.abs(item[key] - before[index][key]) < 0.1, label + ': platform content moves: ' + key)
    assert.equal(item.transform, before[index].transform, label + ': platform transform changes')
  }
  report.staticStates.push({ label, sampleWallMs: 450, before, after })
}

try {
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-proxy-server'] })

  await runCase('Platform metadata matches the Apple Silicon DMG and Windows preview packages', async () => {
    assert.deepEqual(platformCards.map(({ id, name, status, statusLabel }) => ({ id, name, status, statusLabel })), publicCheckpoint)
    const mac = platformCards.find(platform => platform.id === 'macos')
    assert.equal(mac.action.href, '/guide/platforms.html#macos')
    assert(!mac.action.external)
    assert.equal(mac.detail, '1.0.36 · Apple Silicon · DMG 400.4 MB')
    const windows = platformCards.find(platform => platform.id === 'windows')
    assert.equal(windows.detail, '1.0.34 · Windows 11 x64 实测 · EXE 297.2 MB')
    assert.equal(windows.action.href, '/guide/platforms.html#windows')
    assert.equal(windows.action.label, '查看 Windows 预览下载')
    const macRelease = releaseManifest.platforms.find(platform => platform.id === 'macos')
    assert.equal(macRelease.releaseUrl, macReleaseUrl)
    assert.equal(macRelease.requiresRepositoryAccess, false)
    const [dmg] = macRelease.packages
    const [exe] = releaseManifest.platforms.find(platform => platform.id === 'windows').packages
    assert.equal(dmg.name, 'Bot.Studio-1.0.36-arm64.dmg')
    assert.equal(dmg.url, macDownloadUrl)
    assert.equal(dmg.bytes, 400391575)
    assert.equal(dmg.sha256, '43385911530e871e1a8873d8e69034fdfac60d830b02297caa90fed394dcc82e')
    assert.equal(exe.name, new URL(windowsReleaseUrl).pathname.split('/').at(-1))
    assert.equal(exe.bytes, 297193413)
    assert.equal(exe.signing, 'unsigned')
    assert.equal(exe.testedOn, 'Windows 11 x64')
    assert.equal(exe.url, windowsReleaseUrl)
    assert.equal(exe.sha256, 'd8eec6d786cba402b3d0cb4c6e2ca91934463b142f7c3ea6f090f46e54945070')
    for (const { name, sha256 } of [dmg, exe]) {
      assert(publishedChecksums.split('\n').includes(sha256 + '  ' + name))
    }
    for (const platform of platformCards.filter(platform => platform.status === 'development')) {
      assert.equal(platform.action.href, '/guide/platforms.html#' + platform.id)
      assert(!platform.action.external)
      assert(!/下载|download|安装|获取应用|试用/.test(platform.action.label), platform.id + ': a future client must offer progress, not an unavailable download')
    }
    assert(/开发 APK 可下载.*暂无稳定发行/.test(platformCards.find(platform => platform.id === 'android').detail), 'Android must distinguish the available development archive from a stable release')
  })

  await runCase('Homepage and overview use shared cards and the download page provides the matching release links', async () => {
    await newPage()
    for (const surface of surfaces) {
      await visit(surface.route)
      report.surfaces.push(await renderedSurface(surface))
    }
    await visit(downloadGuide)
    const main = downloadPage()
    const text = await main.innerText()
    for (const phrase of ['1.0.36', 'arm64', '公开发行', 'Windows 11 x64', '1.0.34', 'Workflow 未签名预览', '297.19 MB', '工作流网页发起任务', '400.39 MB', 'Android 8.0']) {
      assert(text.includes(phrase), 'The download page must disclose: ' + phrase)
    }
    assert(await main.locator(hrefSelector(windowsReleaseUrl)).first().isVisible(), 'The public Windows installer must have a visible link')
    assert(await main.locator(hrefSelector(macDownloadUrl)).first().isVisible(), 'The Apple Silicon DMG must have a visible link')
    for (const id of [...publicCheckpoint.map(platform => platform.id), 'archive']) {
      assert.equal(await main.locator('[id=' + JSON.stringify(id) + ']').count(), 1, 'The established download anchor must be unique: ' + id)
    }
  })

  await runCase('The current-system hint marks exactly the card matching each common browser platform', async () => {
    const chrome = 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0'
    const profiles = [
      { label: 'mac', contextOptions: { userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${chrome} Safari/537.36` }, expected: 'macos' },
      { label: 'windows', contextOptions: { userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${chrome} Safari/537.36` }, expected: 'windows' },
      { label: 'android', contextOptions: { userAgent: `Mozilla/5.0 (Linux; Android 14; Pixel 8) ${chrome} Mobile Safari/537.36` }, expected: 'android' },
      { label: 'harmonyos', contextOptions: { userAgent: `Mozilla/5.0 (Phone; OpenHarmony 5.0) ${chrome} Safari/537.36 ArkWeb/4.1.6.1 Mobile` }, expected: 'harmonyos' },
      { label: 'iphone', contextOptions: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1' }, expected: 'ios' },
      // iPadOS reports a desktop Mac user agent; multi-touch must resolve to iOS.
      { label: 'ipad-as-desktop-mac', contextOptions: { userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${chrome} Safari/537.36` }, touch: 3, expected: 'ios' },
      { label: 'linux-desktop', contextOptions: { userAgent: `Mozilla/5.0 (X11; Linux x86_64) ${chrome} Safari/537.36` }, expected: null },
    ]
    for (const profile of profiles) {
      await newPage({ ...profile.contextOptions, hasTouch: Boolean(profile.touch) })
      if (profile.touch) await context.addInitScript(touchPoints => {
        Object.defineProperty(navigator, 'maxTouchPoints', { value: touchPoints, configurable: true })
      }, profile.touch)
      await visit('/')
      if (profile.expected) await card(profile.expected).locator('[data-platform-current]').waitFor()
      else await page.waitForTimeout(300)
      const marked = await cards().evaluateAll(elements => elements.filter(element => element.querySelector('[data-platform-current]')).map(element => element.getAttribute('data-platform-card')))
      assert.deepEqual(marked, profile.expected ? [profile.expected] : [], profile.label + ': the current-system hint must match the actual browser platform')
      if (profile.expected) {
        const chip = card(profile.expected).locator('[data-platform-current]')
        assert(await chip.isVisible(), profile.label + ': hint must be visible on the matching card')
        assert.equal((await chip.innerText()).trim(), '当前系统', profile.label + ': hint copy')
        const expectedStatus = publicCheckpoint.find(platform => platform.id === profile.expected).statusLabel
        assert.equal((await card(profile.expected).locator('.platform-cards__status').innerText()).trim(), expectedStatus, profile.label + ': availability status must stay next to the hint')
      }
      assert.equal(await action(profile.expected ?? 'macos').count(), 1, profile.label + ': the hint must not add or replace card actions')
      report.currentSystem.push({ label: profile.label, marked, expected: profile.expected })
      await context.close()
      page = context = undefined
    }
  })

  await runCase('Every internal card action stays under the deployment prefix and reaches an HTTP 200 section', async () => {
    await newPage()
    const destinations = new Map()
    for (const surface of surfaces) {
      await visit(surface.route)
      for (const platform of platformCards) {
        const href = await action(platform.id).evaluate(element => element.href)
        assert.equal(href, expectedHref(platform), surface.name + ': actual action must match metadata and public state')
        const url = new URL(href)
        assert.equal(url.origin, site.origin)
        assert(ownsPath(url.pathname), 'Internal action escaped deployment prefix: ' + href)
        assert.equal(url.pathname, pathFor('/guide/platforms'))
        assert.equal(url.hash, '#' + platform.id)
        destinations.set(href, { platform: platform.id, url })
      }
    }
    for (const [href, { platform, url }] of destinations) {
      // APIRequestContext does not use browser routing: constrain it explicitly.
      assert.equal(url.origin, site.origin)
      assert(ownsPath(url.pathname))
      const response = await context.request.get(href, { maxRedirects: 0 })
      assert.equal(response.status(), 200, href + ' must be a real page, without a redirect hiding a wrong prefix')
      assert(/text\/html/.test(response.headers()['content-type'] || ''), href + ' must serve HTML')
      const html = await response.text()
      assert(new RegExp('id=["\\\']' + platform + '["\\\']').test(html), href + ' is missing its actual section anchor')
      report.links.push({ platform, href, status: response.status(), anchor: platform })
      await response.dispose()
    }
  })

  await runCase('The three progress actions navigate to real sections and actual navigation returns to the homepage cards', async () => {
    await newPage()
    for (const platform of platformCards.filter(platform => platform.id !== 'macos')) {
      await visit('/')
      await action(platform.id).click()
      await page.waitForURL(expectedHref(platform))
      await ready('/guide/platforms')
      await page.waitForFunction(id => {
        const rect = document.getElementById(id)?.getBoundingClientRect()
        return Boolean(rect && rect.top >= -1 && rect.top < innerHeight && rect.bottom > 0)
      }, platform.id)
      assert((await downloadPage().locator('[id=' + JSON.stringify(platform.id) + ']').innerText()).includes(platform.name))
      const reached = page.url()
      await page.locator('.VPNavBarMenu ' + hrefSelector(pathFor('/')) + ':visible').first().click()
      await page.waitForURL(base)
      await ready('/')
      await page.locator('.product-landing header ' + hrefSelector('#platforms') + ':visible').first().click()
      await page.waitForFunction(() => {
        const r = document.getElementById('platforms')?.getBoundingClientRect()
        return location.hash === '#platforms' && r && r.top < innerHeight && r.bottom > 0
      })
      assert.equal(await cards().count(), 5)
      report.navigation.push({ platform: platform.id, reached, returned: page.url(), actualClicks: true })
    }
  })

  await runCase('Platform cards and installer links receive visible keyboard focus', async () => {
    await newPage()
    for (const surface of surfaces) {
      await visit(surface.route)
      for (const platform of platformCards) await tabTo(action(platform.id), surface.name + ': ' + platform.name)
    }
    await visit(downloadGuide)
    await tabTo(downloadPage().locator(hrefSelector(windowsReleaseUrl)).first(), 'download: Windows installer')
    await tabTo(downloadPage().locator(hrefSelector(macDownloadUrl)).first(), 'download: Apple Silicon DMG')
  })

  await runCase('Six light/dark layouts per surface have clear cards, 44px actions and no overflow or overlap', async () => {
    await newPage()
    for (const scheme of ['light', 'dark']) {
      // Follow the actual theme control on the wide homepage; docs inherit it.
      await page.setViewportSize({ width: 1440, height: 1000 })
      await visit('/')
      if (await page.locator('html').evaluate(element => element.classList.contains('dark')) !== (scheme === 'dark')) {
        await page.locator('.product-landing header .VPSwitchAppearance').click()
        await page.waitForFunction(dark => document.documentElement.classList.contains('dark') === dark, scheme === 'dark')
      }
      for (const width of [390, 768, 1440]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
        for (const surface of surfaces) {
          await visit(surface.route)
          assert.equal(await page.locator('html').evaluate(element => element.classList.contains('dark')), scheme === 'dark', 'The real chosen theme must persist between surfaces')
          await renderedSurface(surface)
          await layout(surface, width, scheme)
        }
      }
    }
  })

  await runCase('The standalone download page uses the available width and keeps both desktop actions clear', async () => {
    await newPage()
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
      await visit(downloadGuide)
      assert.equal(await page.locator('.VPSidebar').count(), 0, 'The download page must not render the documentation sidebar')
      const main = downloadPage()
      const geometry = await main.evaluate(element => ({
        pageWidth: element.getBoundingClientRect().width,
        contentWidth: element.querySelector('.download-container').getBoundingClientRect().width,
        viewport: window.innerWidth,
        document: document.documentElement.scrollWidth,
      }))
      assert(geometry.pageWidth > width * 0.9, 'The main layout should use the available width')
      assert(geometry.document <= width + 1, 'The download page must not overflow the viewport')
      const sections = await Promise.all(['#windows', '#macos'].map(id => main.locator(id).boundingBox()))
      const [win, mac] = sections
      if (width > 600) {
        assert(geometry.contentWidth >= 960, 'Desktop should leave room for both install choices')
        assert(win.x + win.width <= mac.x + 1 && Math.abs(win.y - mac.y) <= 1, 'Windows and macOS should sit side by side')
      } else {
        assert(Math.abs(win.x - mac.x) <= 1 && win.y + win.height <= mac.y + 1, 'The desktop platforms should stack on narrow screens')
      }
      for (const href of [macDownloadUrl, windowsReleaseUrl]) {
        const link = main.locator(hrefSelector(href)).first()
        const bounds = await link.boundingBox()
        assert(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1 && bounds.height >= 44, 'Download links must stay visible and touch-friendly')
      }
      report.layouts.push({ surface: 'download', width, ...geometry })
      await page.screenshot({ path: join(evidence, 'download-' + width + '.png'), fullPage: true, animations: 'disabled' })
      report.screenshots.push('download-' + width + '.png')
    }
  })

  await runCase('Release details reveal the installer checksum and archive links by keyboard', async () => {
    await newPage()
    await visit(downloadGuide)
    const win = downloadPage().locator('#windows')
    const releaseDetails = win.locator('details')
    assert.equal(await releaseDetails.getAttribute('open'), null)
    await tabTo(releaseDetails.locator('summary'), 'download: Windows installation information')
    await page.keyboard.press('Enter')
    await releaseDetails.locator('code').filter({ hasText: 'd8eec6d786cba402b3d0cb4c6e2ca91934463b142f7c3ea6f090f46e54945070' }).waitFor({ state: 'visible' })
    const archive = downloadPage().locator('#archive')
    await archive.locator('summary').click()
    for (const name of ['SHA256SUMS.txt', 'releases.json']) {
      const path = basePath + '/downloads/' + name
      const control = archive.locator(hrefSelector(path))
      assert(await control.isVisible(), 'The archive link should resolve under this site’s prefix')
      assert.notEqual(await control.getAttribute('download'), null, 'Archive files should activate as downloads')
    }
  })

  await runCase('Platform cards stay static under reduced motion and the existing shared pause control', async () => {
    await newPage()
    await visit('/')
    assert(await page.locator('[data-motion-toggle]').isDisabled(), 'The existing reduced-motion setting remains effective')
    assert(await page.locator('[data-companion-toggle]').isDisabled(), 'The existing companion reduced-motion setting remains effective')
    await staticState('system reduced motion')
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const toggle = page.locator('[data-motion-toggle]')
    await toggle.waitFor()
    await page.waitForFunction(() => !document.querySelector('[data-motion-toggle]')?.disabled)
    if (await toggle.getAttribute('aria-pressed') === 'true') await toggle.click()
    await page.waitForFunction(() => ['[data-motion-toggle]', '[data-companion-toggle]'].every(selector => document.querySelector(selector)?.getAttribute('aria-pressed') === 'false'))
    await staticState('shared homepage motion paused')
    assert.equal(await page.locator('iframe').count(), 0, 'Viewing or pausing the cards must not start the real App preview')
  })

  report.integrity = { ok: ['errors', 'console', 'failedResponses', 'failedRequests', 'forbiddenRequests', 'sockets'].every(key => report[key].length === 0), allowedNetwork: 'Same-origin GETs under the actual deployment prefix only', realModelCalls: 0, externalReleaseRequests: 0, binaryDownloads: 0 }
  for (const key of ['errors', 'console', 'failedResponses', 'failedRequests', 'forbiddenRequests', 'sockets']) assert.deepEqual(report[key], [], 'Strict browser/network gate: ' + key)
  report.ok = report.cases.every(item => item.ok)
} catch (error) {
  report.ok = false
  report.error = error.stack
  process.exitCode = 1
  console.error(error.stack)
} finally {
  await browser?.close()
  report.finishedAt = new Date().toISOString()
  writeFileSync(join(evidence, 'platforms-verification.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ ok: report.ok, passed: report.checks.length, cases: report.cases.length, failures: report.cases.filter(item => !item.ok).map(({ name, error }) => ({ name, error })), error: report.error, evidence }, null, 2))
}
