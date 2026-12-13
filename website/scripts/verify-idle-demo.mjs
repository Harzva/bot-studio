import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'

const website = fileURLToPath(new URL('../', import.meta.url))
const base = (process.env.OPENBOT_DOCS_URL || 'http://127.0.0.1:4198/').replace(/\/?$/, '/')
const navigationTimeout = Number(process.env.OPENBOT_DOCS_NAVIGATION_TIMEOUT || 12000)
assert(Number.isInteger(navigationTimeout) && navigationTimeout >= 12000 && navigationTimeout <= 60000, 'OPENBOT_DOCS_NAVIGATION_TIMEOUT must be an integer between 12000 and 60000 ms')
const origin = new URL(base).origin
const evidence = process.env.OPENBOT_WEB_PREVIEW_EVIDENCE || mkdtempSync(join(tmpdir(), 'openbot-idle-demo-'))
mkdirSync(evidence, { recursive: true })
const manifest = JSON.parse(readFileSync(join(website, 'public/experience/manifest.json'), 'utf8'))
const siteVersion = JSON.parse(readFileSync(join(website, 'package.json'), 'utf8')).version
const executablePath = process.env.OPENBOT_DOCS_BROWSER || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
].find(existsSync)
assert(executablePath, 'Set OPENBOT_DOCS_BROWSER to an installed Chromium/Chrome executable')
const runId = new Date().toISOString().replace(/[:.]/g, '-')
const report = {
  runId, base, navigationTimeout, browser: executablePath, previewSourceSha256: manifest.sourceSha256,
  clockPolicy: 'The first case uses actual wall time, including the complete 20-second idle and 7-second scene interval. Later idle/cooldown waits explicitly use Playwright clock.fastForward with normally running timers; the cache compatibility case uses ordinary request and readiness flow. There are no product query-parameter shortcuts.',
  visibilityPolicy: 'Offscreen coverage uses actual browser scrolling. Hidden-tab coverage explicitly overrides document.hidden/visibilityState and dispatches visibilitychange because headless Chrome does not hide background tabs. It does not claim a physical minimize test.',
  cases: [], checks: [], errors: [], failedResponses: [], nonAssetRequests: [], sockets: [], screenshots: [],
}
const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-proxy-server'] })
const iframeSelector = 'iframe[title="BotStudio 可交互界面演示"]'
let currentPage

function experience(page) { return page.locator('.product-experience') }
function frame(page) { return page.frameLocator(iframeSelector) }
async function attribute(page, name) { return experience(page).getAttribute('data-demo-' + name) }
async function waitAttribute(page, name, value) {
  await page.waitForFunction(({ name, value }) => document.querySelector('.product-experience')?.getAttribute('data-demo-' + name) === value, { name, value })
}
async function controls(page) {
  return frame(page).locator('body').evaluate(() => (window.__idleDemoTraffic || []).filter(item => item.data.type === 'openbot-preview-control').map(item => item.data))
}
async function autoCount(page) { return (await controls(page)).filter(item => item.action === 'show' && item.mode === 'auto').length }
async function actualScene(page) {
  return frame(page).locator('body').evaluate(() => document.body.dataset.view === 'board' ? 'board' : ({
    'preview-brain': 'brain', 'preview-scout': 'scout', 'preview-design': 'design',
  })[document.querySelector('#bot-list .bot-item.active')?.dataset.id] || '')
}
async function expectScene(page, scene) {
  await frame(page).locator('body').evaluate(() => {})
  const child = page.frames().find(item => item.url().includes('/experience/renderer/index.html'))
  assert(child, 'The real exported App frame exists')
  await child.waitForFunction(scene => {
    if (scene === 'board') return document.body.dataset.view === 'board' && !!document.querySelector('#board-view')?.getClientRects().length
    const ids = { brain: 'preview-brain', scout: 'preview-scout', design: 'preview-design' }
    return document.body.dataset.view !== 'board' && document.querySelector('#bot-list .bot-item.active')?.dataset.id === ids[scene]
  }, scene)
  assert.equal(await actualScene(page), scene)
  if (scene === 'scout') assert((await frame(page).locator('#messages').innerText()).includes('核对上手文档'))
  if (scene === 'design') assert((await frame(page).locator('#messages').innerText()).includes('检查聊天界面的细节'))
  if (scene === 'board') assert((await frame(page).locator('#board-view').innerText()).includes('DesignBot'))
}
async function ready(page) {
  await experience(page).locator(iframeSelector).waitFor()
  await page.waitForFunction(version => document.querySelector('.product-experience')?.getAttribute('data-app-version') === version, manifest.appVersion)
  await frame(page).locator('#chat-input').waitFor()
  assert.equal(await experience(page).locator('.frame-state').count(), 0)
  await page.waitForFunction(() => (window.__idleDemoTraffic || []).some(item => item.data.type === 'openbot-preview-state' && typeof item.data.session === 'string'))
}
async function open(page) {
  await page.getByRole('button', { name: '点击体验', exact: true }).click()
  await ready(page)
}
async function choose(page, scene) {
  await page.locator('.demo-scene-button[data-demo-scene="' + scene + '"]').click()
  await expectScene(page, scene)
  // The iframe paints before it acknowledges the command. Advancing the
  // simulated clock here can expire a real, still-pending postMessage.
  const request = (await controls(page)).findLast(item => item.action === 'show' && item.mode === 'manual' && item.scene === scene)
  assert(request, 'The chosen scene must have a manual command')
  const result = await page.waitForFunction(request => window.__idleDemoTraffic
    .map(item => item.data).find(item => item.type === 'openbot-preview-result' &&
      item.session === request.session && item.requestId === request.requestId &&
      item.epoch === request.epoch && item.scene === request.scene), request)
  assert.equal((await result.jsonValue()).ok, true, 'The iframe must acknowledge the exact manual command')
}
async function advance(page, ms) { await page.clock.fastForward(ms); await delay(100) }
async function screenshot(page, name) {
  const filename = 'idle-demo-' + name + '.png'
  await page.screenshot({ path: join(evidence, filename), animations: 'disabled' })
  report.screenshots.push(filename)
}
async function newPage({ reducedMotion = 'no-preference', simulatedClock = true } = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion, locale: 'zh-CN' })
  await context.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const unsafe = !['GET', 'HEAD'].includes(request.method()) || /\/api(?:\/|$)/i.test(url.pathname) || (/^https?:$/.test(url.protocol) && url.origin !== origin)
    if (unsafe) {
      report.nonAssetRequests.push({ url: request.url(), method: request.method() })
      await route.abort('blockedbyclient')
    } else await route.continue()
  })
  const page = await context.newPage()
  currentPage = page
  page.setDefaultTimeout(12000)
  page.setDefaultNavigationTimeout(navigationTimeout)
  page.on('pageerror', error => report.errors.push({ case: report.cases.at(-1)?.name, error: error.message }))
  page.on('response', response => { if (response.status() >= 400) report.failedResponses.push({ url: response.url(), status: response.status() }) })
  page.on('websocket', socket => report.sockets.push(socket.url()))
  await page.addInitScript(() => {
    window.__idleDemoTraffic = []
    window.addEventListener('message', event => {
      if (event.data && typeof event.data.type === 'string' && event.data.type.startsWith('openbot-preview-')) {
        window.__idleDemoTraffic.push({ at: Date.now(), origin: event.origin, data: event.data })
      }
    })
  })
  if (simulatedClock) await page.clock.install({ time: new Date() })
  await page.goto(base, { waitUntil: 'networkidle' })
  await experience(page).waitFor()
  // SSR carries the same attributes. Wait for VitePress hydration before reading
  // preference defaults or exercising handlers on the real mounted component.
  await page.waitForFunction(() => Boolean(document.querySelector('#app')?.__vue_app__))
  await page.waitForFunction(() => ['true', 'false'].includes(document.querySelector('.product-experience')?.getAttribute('data-demo-enabled')))
  assert.equal(await attribute(page, 'idle-ms'), '20000', 'The shipped component retains the user-approved 20-second guard')
  await experience(page).scrollIntoViewIfNeeded()
  return page
}
async function runCase(name, timing, callback) {
  const item = { name, timing, startedAt: new Date().toISOString(), ok: false }
  report.cases.push(item)
  currentPage = undefined
  const started = Date.now()
  try {
    await callback(item)
    item.ok = true
    report.checks.push(name)
  } catch (error) {
    item.error = error.stack
    process.exitCode = 1
    if (currentPage && !currentPage.isClosed()) {
      item.lastState = await currentPage.evaluate(() => {
        const element = document.querySelector('.product-experience')
        return { demo: element ? { ...element.dataset } : null, traffic: (window.__idleDemoTraffic || []).slice(-30) }
      }).catch(() => null)
      await screenshot(currentPage, 'failure-' + runId + '-' + report.cases.length).catch(() => {})
    }
    // Keep the first failure as its own reviewable artifact, even if other cases pass.
    const firstFailure = report.cases.find(entry => !entry.ok && entry.error)
    if (firstFailure === item) {
      report.firstFailureArtifact = 'idle-demo-first-failure-' + runId + '.json'
      writeFileSync(join(evidence, report.firstFailureArtifact), JSON.stringify(item, null, 2) + '\n')
    }
  } finally {
    item.elapsedWallMs = Date.now() - started
    if (currentPage && !currentPage.isClosed()) await currentPage.context().close()
    console.log(JSON.stringify({ case: name, ok: item.ok, elapsedWallMs: item.elapsedWallMs, error: item.error }))
  }
}

try {
  await runCase('Actual wall time: poster waits 20 seconds, then the real Brain and Scout App scenes play 7 seconds apart', 'actual wall time; no Playwright clock', async item => {
    const page = await newPage({ simulatedClock: false })
    assert.equal(await attribute(page, 'enabled'), 'true')
    assert.equal(await experience(page).locator('iframe').count(), 0)
    assert.equal(await experience(page).locator('img').evaluate(node => node.complete && node.naturalWidth > 0), true)
    // A trusted input starts a fresh, observable visible-idle interval.
    await page.mouse.move(10, 10)
    const started = Date.now()
    await delay(19000)
    assert.equal(await experience(page).locator('iframe').count(), 0, 'The poster must still be present before the full 20-second idle')
    await experience(page).locator(iframeSelector).waitFor({ timeout: 6000 })
    item.autoMountWallMs = Date.now() - started
    assert(item.autoMountWallMs >= 19800, 'Auto-mount occurred before the approved idle period')
    await ready(page)
    await expectScene(page, 'brain')
    await page.waitForFunction(() => (window.__idleDemoTraffic || []).some(item => item.data.type === 'openbot-preview-result' && item.data.ok && item.data.scene === 'brain'))
    await expectScene(page, 'scout')
    const acknowledgements = await page.evaluate(() => window.__idleDemoTraffic.filter(item => item.data.type === 'openbot-preview-result' && item.data.ok))
    const brain = acknowledgements.find(item => item.data.scene === 'brain')
    const scout = acknowledgements.find(item => item.data.scene === 'scout')
    assert(brain && scout, 'Both scenes are acknowledged by the real iframe')
    item.brainToScoutWallMs = scout.at - brain.at
    assert(item.brainToScoutWallMs >= 6900 && item.brainToScoutWallMs < 11000, 'The first scene interval must be a real approximately 7 seconds')
    assert.equal(await frame(page).locator('#bot-list .bot-item').count(), 3)
    assert.equal(await frame(page).locator('#messages .msg.user').count(), 1)
    assert.equal(await frame(page).locator('#messages .msg.bot').count(), 1)
    assert.equal(await frame(page).locator('#chat-input').inputValue(), '')
    await screenshot(page, 'actual-wall-scout')
  })

  await runCase('Trusted parent movement and iframe clicks cancel playback and require a fresh 20-second idle', 'Playwright clock.fastForward after ordinary page/iframe loading', async () => {
    const page = await newPage()
    await open(page)
    await advance(page, 20500)
    await expectScene(page, 'brain')
    let before = await autoCount(page)
    assert(before >= 1)
    await page.mouse.move(12, 12)
    await waitAttribute(page, 'phase', 'waiting')
    await advance(page, 19000)
    assert.equal(await autoCount(page), before, 'Parent mousemove cancels the next automatic step')
    await expectScene(page, 'brain')
    await advance(page, 1600)
    await expectScene(page, 'scout')
    await frame(page).locator('[data-id="preview-design"] .bot-select').click()
    await expectScene(page, 'design')
    before = await autoCount(page)
    await advance(page, 19000)
    assert.equal(await autoCount(page), before, 'A trusted iframe click also starts a fresh full idle period')
    await expectScene(page, 'design')
    await advance(page, 1600)
    assert((await autoCount(page)) > before)
  })

  await runCase('Manual Design and Scout rail buttons select their actual App conversations and hold them for 20 seconds', 'Playwright clock.fastForward', async () => {
    const page = await newPage()
    await open(page)
    await choose(page, 'design')
    let before = await autoCount(page)
    await advance(page, 19000)
    assert.equal(await autoCount(page), before)
    await expectScene(page, 'design')
    await advance(page, 1600)
    await expectScene(page, 'board')
    await choose(page, 'scout')
    before = await autoCount(page)
    await advance(page, 19000)
    assert.equal(await autoCount(page), before)
    await expectScene(page, 'scout')
    await advance(page, 1600)
    await expectScene(page, 'design')
    assert.equal(await frame(page).locator('#messages .msg.bot').count(), 1, 'Navigation must not add a fictional model reply')
    await screenshot(page, 'manual-design')
  })

  await runCase('Edited and hidden-Bot drafts remain sticky blocked; explicit reset clears the session and preserves off', 'Playwright clock.fastForward', async item => {
    const page = await newPage()
    await open(page)
    const oldSession = (await controls(page)).find(message => message.action === 'connect')?.session
    assert(oldSession)
    const draft = '这段未发送草稿应保留在主脑 Bot。'
    await frame(page).locator('#chat-input').fill(draft)
    await waitAttribute(page, 'blocked', 'true')
    await frame(page).locator('[data-id="preview-scout"] .bot-select').click()
    await expectScene(page, 'scout')
    assert.equal(await frame(page).locator('#chat-input').inputValue(), '')
    let before = await autoCount(page)
    await advance(page, 22000)
    assert.equal(await autoCount(page), before)
    await expectScene(page, 'scout')
    assert.equal(await attribute(page, 'blocked'), 'true', 'The previous Bot\'s hidden draft keeps automatic playback blocked')
    await frame(page).locator('[data-id="preview-brain"] .bot-select').click()
    assert.equal(await frame(page).locator('#chat-input').inputValue(), draft)
    await frame(page).locator('#chat-input').fill('')
    await page.mouse.click(10, 10)
    await advance(page, 22000)
    assert.equal(await autoCount(page), before, 'Deleting the text does not silently clear the edited-session guard')
    assert.equal(await attribute(page, 'blocked'), 'true')
    await page.getByRole('button', { name: '关闭自动演示', exact: true }).click()
    await page.getByRole('button', { name: '重置', exact: true }).click()
    await ready(page)
    const newSession = (await controls(page)).find(message => message.action === 'connect')?.session
    assert(newSession && newSession !== oldSession, 'Reset must create a fresh protocol session')
    item.sessionChanged = true
    assert.equal(await attribute(page, 'enabled'), 'false')
    assert.equal(await attribute(page, 'blocked'), 'false')
    assert.equal(await frame(page).locator('#chat-input').inputValue(), '')
    assert.equal(await frame(page).locator('#messages .msg.user').count(), 8)
    before = await autoCount(page)
    await advance(page, 22000)
    assert.equal(await autoCount(page), before)
  })

  await runCase('A native avatar choice is a sticky edit and remains unchanged after more than 20 seconds idle', 'Playwright clock.fastForward; real App avatar picker', async () => {
    const page = await newPage()
    await open(page)
    await frame(page).locator('#btn-avatar').click()
    await frame(page).locator('#bot-appearance-popover .avatar-option[data-avatar="pal-sprout"]').click()
    await frame(page).locator('#bot-appearance-popover').waitFor({ state: 'detached' })
    await waitAttribute(page, 'blocked', 'true')
    assert.equal(await frame(page).locator('#btn-avatar [data-avatar]').getAttribute('data-avatar'), 'pal-sprout')
    const before = await autoCount(page)
    await advance(page, 22000)
    assert.equal(await autoCount(page), before)
    assert.equal(await attribute(page, 'blocked'), 'true')
    assert.equal(await frame(page).locator('#btn-avatar [data-avatar]').getAttribute('data-avatar'), 'pal-sprout')
    await expectScene(page, 'brain')
    const state = await page.evaluate(() => window.__idleDemoTraffic.filter(item => item.data.type === 'openbot-preview-state').at(-1)?.data)
    assert.equal(state?.edited, true, 'A click-only avatar edit is preserved even without input/change events')
    await screenshot(page, 'sticky-avatar-choice')
  })

  await runCase('A manually chosen Jarvis scope blocks idle and direct scene commands without partially leaving its Board', 'Playwright clock.fastForward; real App mode controls and fixed-protocol commands', async () => {
    const page = await newPage()
    await open(page)
    const jarvis = frame(page).locator('#btn-rail-jarvis')
    assert.equal(await jarvis.getAttribute('aria-pressed'), 'false')
    await jarvis.click()
    assert.equal(await jarvis.getAttribute('aria-pressed'), 'true')
    await frame(page).locator('#bot-header .view-tab[data-view="board"]').click()
    await waitAttribute(page, 'blocked', 'true')
    assert.equal(await frame(page).locator('body').getAttribute('data-bot-mode'), 'jarvis')
    await expectScene(page, 'board')
    const before = await autoCount(page)
    await advance(page, 22000)
    assert.equal(await autoCount(page), before)
    await page.locator('.demo-scene-button[data-demo-scene="scout"]').click()
    await delay(100)
    await expectScene(page, 'board')
    const state = await page.evaluate(() => window.__idleDemoTraffic.filter(item => item.data.type === 'openbot-preview-state').at(-1)?.data)
    assert.equal(state?.edited, false, 'Native scope navigation alone must not be reported as an edited session')
    const messages = await controls(page)
    const session = messages.find(message => message.action === 'connect')?.session
    const epoch = Math.max(...messages.map(message => message.epoch)) + 1
    assert(session)
    await frame(page).locator('body').evaluate(() => {
      window.__idleDemoProtocolClicks = []
      document.addEventListener('click', event => window.__idleDemoProtocolClicks.push(event.target.id || event.target.tagName), true)
    })
    await page.evaluate(({ selector, session, epoch }) => {
      const target = document.querySelector(selector).contentWindow
      for (const [index, mode] of ['auto', 'manual'].entries()) target.postMessage({
        type: 'openbot-preview-control', version: 1, session, epoch, action: 'show', mode,
        requestId: 9100 + index, scene: 'scout',
      }, '*')
    }, { selector: iframeSelector, session, epoch })
    await delay(200)
    await expectScene(page, 'board')
    assert.equal(await frame(page).locator('body').getAttribute('data-bot-mode'), 'jarvis')
    assert.deepEqual(await frame(page).locator('body').evaluate(() => window.__idleDemoProtocolClicks), [], 'Unavailable worker scenes must not first click the chat tab')
    const rejected = await page.evaluate(() => window.__idleDemoTraffic.filter(item => item.data.type === 'openbot-preview-result' && [9100, 9101].includes(item.data.requestId)).map(item => item.data))
    assert.equal(rejected.length, 2)
    assert(rejected.every(message => message.ok === false && message.reason === 'mode'))
  })

  await runCase('The off switch cancels active playback, persists after reload, and leaves manual preview usable', 'Playwright clock.fastForward', async () => {
    const page = await newPage()
    await open(page)
    await advance(page, 20500)
    await expectScene(page, 'brain')
    await page.getByRole('button', { name: '关闭自动演示', exact: true }).click()
    await waitAttribute(page, 'phase', 'off')
    const before = await autoCount(page)
    await advance(page, 30000)
    assert.equal(await autoCount(page), before)
    await expectScene(page, 'brain')
    await page.reload({ waitUntil: 'networkidle' })
    await waitAttribute(page, 'enabled', 'false')
    await experience(page).scrollIntoViewIfNeeded()
    await advance(page, 22000)
    assert.equal(await experience(page).locator('iframe').count(), 0)
    await open(page)
    await choose(page, 'design')
    const manualBefore = await autoCount(page)
    await advance(page, 22000)
    assert.equal(await autoCount(page), manualBefore)
    await expectScene(page, 'design')
    await page.getByRole('button', { name: '收起', exact: true }).click()
    assert.equal(await experience(page).locator('iframe').count(), 0)
  })

  await runCase('Reduced motion defaults to off in an isolated context while click-to-try and scene navigation remain usable', 'Playwright clock.fastForward; fresh reduced-motion context with no saved preference', async () => {
    const page = await newPage({ reducedMotion: 'reduce' })
    assert.equal(await attribute(page, 'enabled'), 'false')
    await advance(page, 22000)
    assert.equal(await experience(page).locator('iframe').count(), 0)
    await open(page)
    await choose(page, 'scout')
    const before = await autoCount(page)
    await advance(page, 22000)
    assert.equal(await autoCount(page), before)
    await expectScene(page, 'scout')
    await screenshot(page, 'reduced-motion-manual')
  })

  await runCase('Actual offscreen scrolling and simulated hidden visibility cancel playback and require fresh cooldowns', 'Playwright clock.fastForward; actual scroll; explicitly simulated visibilitychange', async item => {
    const page = await newPage()
    await open(page)
    await advance(page, 20500)
    await expectScene(page, 'brain')
    let before = await autoCount(page)
    await experience(page).evaluate(element => scrollTo(0, element.getBoundingClientRect().bottom + scrollY + 80))
    assert.equal(await experience(page).evaluate(element => element.getBoundingClientRect().bottom <= 0), true, 'The actual component is completely offscreen')
    await waitAttribute(page, 'phase', 'paused')
    await advance(page, 22000)
    assert.equal(await autoCount(page), before)
    await experience(page).scrollIntoViewIfNeeded()
    await waitAttribute(page, 'phase', 'waiting')
    await advance(page, 19000)
    assert.equal(await autoCount(page), before)
    await advance(page, 1600)
    assert((await autoCount(page)) > before)
    before = await autoCount(page)
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true })
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitAttribute(page, 'phase', 'paused')
    await advance(page, 22000)
    assert.equal(await autoCount(page), before)
    await page.evaluate(() => {
      delete document.hidden
      delete document.visibilityState
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitAttribute(page, 'phase', 'waiting')
    await advance(page, 19000)
    assert.equal(await autoCount(page), before)
    await advance(page, 1600)
    assert((await autoCount(page)) > before)
    item.hiddenCoverage = 'Controlled document.hidden/visibilityState override plus visibilitychange, followed by restoration; no claim of physical window minimize'
  })

  await runCase('Opaque sandbox and fixed scene protocol reject stale sources, sessions, epochs, versions and arbitrary selectors without DOM actions', 'Playwright clock.fastForward; controlled malicious postMessage inputs', async () => {
    const page = await newPage({ reducedMotion: 'reduce' })
    await open(page)
    assert.equal(await experience(page).locator(iframeSelector).getAttribute('sandbox'), 'allow-scripts')
    assert.equal(await page.evaluate(selector => { try { return Boolean(document.querySelector(selector).contentWindow.document) } catch { return false } }, iframeSelector), false)
    assert.equal(await frame(page).locator('body').evaluate(() => { try { localStorage.getItem('idle-demo-test'); return true } catch { return false } }), false)
    assert.equal(await frame(page).locator('body').evaluate(() => window.OpenBotBridge), null)
    const csp = await frame(page).locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content')
    assert(/(?:^|;)\s*connect-src\s+'none'\s*(?:;|$)/.test(csp), 'The generated actual App forbids network connections')
    await page.mouse.move(11, 11)
    await delay(100)
    let messages = await controls(page)
    const session = messages.find(message => message.action === 'connect')?.session
    const epoch = Math.max(...messages.map(message => message.epoch))
    assert(session && epoch > 0)
    await frame(page).locator('body').evaluate(() => {
      window.__idleDemoProtocolClicks = []
      document.addEventListener('click', event => window.__idleDemoProtocolClicks.push(event.target.id || event.target.tagName), true)
    })
    const before = await actualScene(page)
    await page.evaluate(({ selector, session, epoch }) => {
      const target = document.querySelector(selector).contentWindow
      const valid = { type: 'openbot-preview-control', version: 1, session, epoch, action: 'show', mode: 'manual', requestId: 9000, scene: 'board' }
      for (const message of [
        { ...valid, session: '0'.repeat(32) },
        { ...valid, epoch: epoch - 1 },
        { ...valid, version: 2 },
        { ...valid, scene: '#btn-send', selector: '#btn-send' },
        { ...valid, action: 'click', selector: '#btn-send' },
      ]) target.postMessage(message, '*')
      window.postMessage({ type: 'openbot-preview-state', version: 1, session, blocked: true, edited: true, scene: 'board' }, location.origin)
    }, { selector: iframeSelector, session, epoch })
    await frame(page).locator('body').evaluate(({ session, epoch }) => window.postMessage({ type: 'openbot-preview-control', version: 1, session, epoch: epoch + 1, action: 'show', mode: 'manual', requestId: 9001, scene: 'board' }, '*'), { session, epoch })
    await delay(200)
    assert.equal(await actualScene(page), before)
    assert.deepEqual(await frame(page).locator('body').evaluate(() => window.__idleDemoProtocolClicks), [])
    assert.equal(await attribute(page, 'blocked'), 'false')
    await page.evaluate(selector => { window.__idleDemoOldFrame = document.querySelector(selector).contentWindow }, iframeSelector)
    await page.getByRole('button', { name: '重置', exact: true }).click()
    await ready(page)
    messages = await controls(page)
    const currentSession = messages.find(message => message.action === 'connect')?.session
    assert(currentSession && currentSession !== session)
    await page.evaluate(({ session }) => {
      for (const data of [
        { type: 'openbot-preview-ready', version: 1, demoProtocol: 1, appVersion: 'forged-version' },
        { type: 'openbot-preview-state', version: 1, session, blocked: true, edited: true, scene: 'board' },
        { type: 'openbot-preview-result', version: 1, session, epoch: 99999, requestId: 99999, ok: true, scene: 'board' },
      ]) window.dispatchEvent(new MessageEvent('message', { source: window.__idleDemoOldFrame, origin: 'null', data }))
    }, { session })
    // Also use the current frame source with a stale session, independently of source filtering.
    await frame(page).locator('body').evaluate(({ session, parentOrigin }) => parent.postMessage({ type: 'openbot-preview-state', version: 1, session, blocked: true, edited: true, scene: 'board' }, parentOrigin), { session, parentOrigin: origin })
    await delay(200)
    assert.equal(await attribute(page, 'blocked'), 'false')
    assert.equal(await experience(page).getAttribute('data-app-version'), manifest.appVersion)
    await expectScene(page, 'brain')
  })

  await runCase('Returning visitors bypass old unversioned cached iframe and fixture protocols using the site version and fixture content hash', 'Ordinary request/readiness flow; controlled old-cache responses only for unversioned URLs', async item => {
    const expectedFixtureHash = manifest.generated['fixture.js']?.slice(0, 16)
    assert.match(expectedFixtureHash || '', /^[a-f0-9]{16}$/, 'The export manifest supplies the actual fixture content hash')
    const page = await newPage({ reducedMotion: 'reduce', simulatedClock: false })
    const cache = { iframeRequests: [], fixtureRequests: [], oldIframeHits: [], oldFixtureHits: [] }
    item.cache = cache
    item.expectedSiteVersion = siteVersion
    item.expectedFixtureHash = expectedFixtureHash
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.pathname.endsWith('/experience/renderer/index.html')) cache.iframeRequests.push(request.url())
      if (url.pathname.endsWith('/experience/fixture.js')) cache.fixtureRequests.push(request.url())
    })
    // Simulate an older visitor's cached one-way ready protocol at the old URLs.
    // Successful versioned requests continue through the real static artifact.
    const oldReady = 'parent.postMessage({type:"openbot-preview-ready",version:1,appVersion:"cached-legacy"},"*");'
    await page.route('**/experience/renderer/index.html*', async route => {
      if (new URL(route.request().url()).searchParams.has('preview')) return route.continue()
      cache.oldIframeHits.push(route.request().url())
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Old cached preview</title><script>' + oldReady + '</script>' })
    })
    await page.route('**/experience/fixture.js*', async route => {
      if (new URL(route.request().url()).searchParams.has('v')) return route.continue()
      cache.oldFixtureHits.push(route.request().url())
      await route.fulfill({ status: 200, contentType: 'text/javascript', body: '/* Old cached fixture has no demoProtocol handshake. */' + oldReady })
    })
    await open(page)
    await expectScene(page, 'brain')
    assert.equal(await frame(page).locator('#bot-list .bot-item').count(), 3)
    assert(cache.iframeRequests.length > 0, 'The actual iframe HTML was requested')
    assert(cache.fixtureRequests.length > 0, 'The actual fixture script was requested')
    for (const url of cache.iframeRequests) assert.equal(new URL(url).searchParams.get('preview'), siteVersion, 'Iframe requests use the current website release')
    for (const url of cache.fixtureRequests) assert.equal(new URL(url).searchParams.get('v'), expectedFixtureHash, 'Fixture requests use its current exported content hash')
    assert.deepEqual(cache.oldIframeHits, [], 'The old unversioned iframe cache must not be consulted')
    assert.deepEqual(cache.oldFixtureHits, [], 'The old unversioned fixture cache must not be consulted')
  })

  assert.deepEqual(report.errors, [], 'No browser page errors')
  assert.deepEqual(report.failedResponses, [], 'No failed asset requests')
  assert.deepEqual(report.nonAssetRequests, [], 'No model/API, write or external requests, including aborted attempts')
  assert.deepEqual(report.sockets, [], 'No WebSocket connections')
  report.ok = report.cases.every(item => item.ok)
  if (!report.ok) process.exitCode = 1
} catch (error) {
  report.ok = false
  report.error = error.stack
  process.exitCode = 1
} finally {
  await browser.close()
  writeFileSync(join(evidence, 'idle-demo-verification.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ ok: report.ok, checks: report.checks, failures: report.cases.filter(item => !item.ok).map(item => ({ name: item.name, error: item.error })), error: report.error, evidence }, null, 2))
}
