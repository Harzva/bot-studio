import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'

// Run against a built artifact, including its actual deployment prefix:
// OPENBOT_DOCS_URL=http://127.0.0.1:4198/openbot/ \
// OPENBOT_WEB_MOTION_EVIDENCE=/absolute/evidence/motion \
// node scripts/verify-product-motion.mjs
// This suite deliberately never starts the App preview or calls a service.
// Existing landing, preview, idle-demo and documentation suites remain gates.
const website = fileURLToPath(new URL('../', import.meta.url))
const site = new URL(process.env.OPENBOT_DOCS_URL || 'http://127.0.0.1:4198/')
assert(!site.search && !site.hash, 'OPENBOT_DOCS_URL must not include a query or fragment')
const base = site.origin + site.pathname.replace(/\/+$/, '') + '/'
const evidence = process.env.OPENBOT_WEB_MOTION_EVIDENCE || process.env.OPENBOT_WEB_PREVIEW_EVIDENCE || mkdtempSync(join(tmpdir(), 'openbot-product-motion-'))
mkdirSync(evidence, { recursive: true })
const manifest = JSON.parse(readFileSync(join(website, 'public/experience/manifest.json'), 'utf8'))
const expectedAvatarKeys = ['brain', 'scout', 'design', 'writer', 'planner', 'analyst', 'developer', 'reviewer', 'translator', 'assistant'].sort()
assert.deepEqual(Object.keys(manifest.avatarCharacters || {}).sort(), expectedAvatarKeys, 'The built export must declare all ten App-backed avatar roles')
const executablePath = process.env.OPENBOT_DOCS_BROWSER || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
].find(existsSync)
assert(executablePath, 'Set OPENBOT_DOCS_BROWSER to an installed Chrome/Chromium executable')
const hooks = {
  root: '[data-motion-state]', track: '[data-motion-track]', row: '[data-motion-row]',
  group: '[data-motion-group]', canonical: '[data-motion-group="canonical"]', clone: '[data-motion-group="clone"]',
  card: '[data-bot-key]', toggle: '[data-motion-toggle]', current: '[data-flow-current]',
}
const report = {
  base, browser: executablePath, previewSourceSha256: manifest.sourceSha256,
  avatarCharacters: manifest.avatarCharacters,
  startedAt: new Date().toISOString(), cases: [], checks: [], screenshots: [],
  errors: [], failedResponses: [], failedRequests: [], forbiddenRequests: [], sockets: [],
  timingPolicy: 'Moving and stationary CSS transforms are sampled across at least 1.1 seconds of actual wall time. No Playwright clock is installed. The loop-boundary case alone explicitly seeks the actual CSS Animation.currentTime and is labelled a controlled seek, not an observed full-duration loop.',
  visibilityPolicy: 'Offscreen coverage uses actual scrolling and measured viewport geometry. Hidden-state coverage explicitly overrides document.hidden/visibilityState and dispatches visibilitychange; it is not a physical minimize or background-tab test.',
  scope: 'Ambient below-fold motion and visible cooperation phases only. Existing App preview manual interactions and 20-second idle autoplay remain covered by the separate unchanged preview/idle suites. Responsive browser widths do not claim physical mobile-device coverage.',
}
let browser, currentPage
const root = page => page.locator(hooks.root)
const tracks = page => root(page).locator(hooks.track)
const toggle = page => root(page).locator(hooks.toggle)
const isOutsideViewport = rect => rect.bottom <= 0 || rect.top >= rect.viewport

async function waitState(page, state) {
  await page.waitForFunction(({ selector, state }) => document.querySelector(selector)?.getAttribute('data-motion-state') === state, { selector: hooks.root, state })
}

async function screenshot(page, name, { fullPage = false } = {}) {
  const filename = 'motion-' + name + '.png'
  // Keep actual animation frames: animations:'disabled' would erase the evidence.
  await page.screenshot({ path: join(evidence, filename), fullPage, animations: 'allow' })
  report.screenshots.push(filename)
  return filename
}

async function snapshot(page) {
  return tracks(page).evaluateAll(elements => elements.map(element => {
    const style = getComputedStyle(element)
    const matrix = new DOMMatrixReadOnly(style.transform === 'none' ? undefined : style.transform)
    const rect = element.getBoundingClientRect()
    return {
      direction: element.getAttribute('data-motion-track-direction') || element.getAttribute('data-motion-track'), x: matrix.m41, y: matrix.m42,
      width: rect.width, height: rect.height, at: performance.now(),
      animations: element.getAnimations().map(animation => ({
        playState: animation.playState, currentTime: animation.currentTime,
        duration: animation.effect?.getComputedTiming().duration,
      })),
    }
  }))
}

async function sample(page, ms = 1100) {
  assert(ms >= 1000, 'CSS motion samples must use meaningful actual wall time')
  const before = await snapshot(page)
  const started = Date.now()
  await delay(ms)
  const after = await snapshot(page)
  assert.equal(before.length, 2, 'The showcase must have exactly two actual moving tracks')
  assert.equal(after.length, 2)
  const elapsedWallMs = Date.now() - started
  assert(elapsedWallMs >= ms - 5)
  return { elapsedWallMs, before, after, deltas: after.map((item, index) => item.x - before[index].x) }
}

function assertMoving(sampled, label) {
  assert(sampled.deltas.every(value => Number.isFinite(value) && Math.abs(value) > 1), label + ': both tracks must actually move: ' + JSON.stringify(sampled.deltas))
  assert(sampled.deltas[0] * sampled.deltas[1] < 0, label + ': the two rows must actually move in opposite directions')
}

function assertStill(sampled, label) {
  assert(sampled.deltas.every(value => Math.abs(value) < 0.25), label + ': both track transforms must remain stationary: ' + JSON.stringify(sampled.deltas))
}

async function clearInteraction(page) {
  // A real outside click clears button focus without programmatic blur or
  // scrolling the below-fold showcase out of view.
  await page.mouse.click(2, 2)
  await page.mouse.move(2, 2)
}

async function showMotion(page) {
  await root(page).scrollIntoViewIfNeeded()
  await clearInteraction(page)
  await waitState(page, 'running')
}

async function assertNoOverflow(page, label) {
  const bounds = await page.evaluate(() => ({ viewport: innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth }))
  assert(bounds.document <= bounds.viewport + 1 && bounds.body <= bounds.viewport + 1, label + ': outer horizontal overflow ' + JSON.stringify(bounds))
  return bounds
}

async function assertContent(page, { requireUnclipped = false } = {}) {
  await page.waitForFunction(selector => Array.from(document.querySelectorAll(selector + ' img')).every(image => image.complete && image.naturalWidth > 0), hooks.canonical)
  const content = await root(page).locator(hooks.canonical).evaluateAll(groups => groups.map(group => ({
    text: group.textContent.replace(/\s+/g, ' ').trim(),
    hidden: group.getAttribute('aria-hidden'), inert: group.inert,
    cards: Array.from(group.querySelectorAll('[data-bot-key]')).map(card => {
      const rect = card.getBoundingClientRect()
      const clipping = []
      let painted = true
      for (let ancestor = card.parentElement; ancestor && ancestor !== document.body; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor)
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) painted = false
        const bounds = ancestor.getBoundingClientRect()
        const clipX = ['hidden', 'clip', 'auto', 'scroll'].includes(style.overflowX)
        const clipY = ['hidden', 'clip', 'auto', 'scroll'].includes(style.overflowY)
        if (clipX || clipY) clipping.push({
          element: ancestor.getAttribute('data-motion-row') || ancestor.className,
          x: !clipX || (rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1),
          y: !clipY || (rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1),
        })
      }
      return {
        key: card.getAttribute('data-bot-key'), text: card.textContent.replace(/\s+/g, ' ').trim(),
        width: rect.width, height: rect.height, clipping,
        accessible: !card.closest('[aria-hidden="true"], [hidden], [inert]'),
        painted: painted && getComputedStyle(card).visibility !== 'hidden' && Number(getComputedStyle(card).opacity) > 0,
        images: Array.from(card.querySelectorAll('img')).map(image => ({ src: image.src, currentSrc: image.currentSrc, complete: image.complete, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight })),
      }
    }),
  })))
  assert.equal(content.length, 2, 'Each row needs one canonical accessible content group')
  for (const group of content) {
    assert(group.hidden !== 'true' && !group.inert, 'Canonical Bot content must remain accessible')
    assert.equal(group.cards.length, 5, 'Each row needs exactly five canonical Bot roles')
    assert.equal(new Set(group.cards.map(card => card.key)).size, group.cards.length, 'Canonical card keys must be unique within a row')
    assert(group.cards.every(card => card.key && card.text.length > 3), 'Bot cards must retain readable names and descriptions')
    for (const card of group.cards) {
      assert(card.width > 0 && card.height > 0, 'Each canonical Bot card must have rendered dimensions')
      assert(card.accessible && card.painted, 'Canonical Bot content must stay visible and exposed to assistive technology')
      assert.equal(card.images.length, 1, 'Each canonical Bot role must use its actual exported avatar')
      const expected = new URL('experience/avatars/' + card.key + '.svg', base).href
      assert.equal(card.images[0].src, expected, 'Avatar URLs must honor the actual deployment prefix')
      assert.equal(card.images[0].currentSrc, expected)
      assert(card.images[0].complete && card.images[0].naturalWidth > 0 && card.images[0].naturalHeight > 0, 'Every exported avatar must actually load and decode')
      assert(manifest.generated['avatars/' + card.key + '.svg'], 'Every role must map to an avatar in the actual export manifest')
      if (requireUnclipped) assert(card.clipping.every(clip => clip.x && clip.y), 'Reduced-motion canonical cards must remain fully readable within every clipping ancestor: ' + card.key + ' ' + JSON.stringify(card.clipping))
    }
  }
  assert.deepEqual(content.flatMap(group => group.cards.map(card => card.key)).sort(), expectedAvatarKeys, 'The ten canonical Bot roles must exactly match the exported App role mapping')
  const clones = await root(page).locator(hooks.clone).evaluateAll(groups => groups.map(group => ({ hidden: group.getAttribute('aria-hidden'), inert: group.inert })))
  assert.equal(clones.length, 2)
  assert(clones.every(group => group.hidden === 'true' && group.inert), 'Repeated loop content must remain hidden from assistive technology and keyboard navigation')
  return content
}

async function flowSnapshot(page) {
  return page.locator(hooks.current).evaluate(element => ({
    phase: element.getAttribute('data-flow-phase') || element.getAttribute('data-flow-current'),
    epoch: element.getAttribute('data-flow-epoch'),
    text: element.textContent.replace(/\s+/g, ' ').trim(), at: performance.now(),
  }))
}

async function assertFlowStill(page, label, ms = 6200) {
  const before = await flowSnapshot(page)
  await delay(ms)
  const after = await flowSnapshot(page)
  assert.equal(after.phase, before.phase, label + ': the workflow phase must stay paused beyond a normal phase interval')
  assert.equal(after.text, before.text, label + ': visible workflow status must stay paused')
  assert.equal(after.epoch, before.epoch, label + ': paused workflow must not silently complete loops')
  return { elapsedWallMs: after.at - before.at, before, after }
}

async function assertFlowResumes(page, label) {
  const before = await flowSnapshot(page)
  await page.waitForFunction(({ selector, phase }) => {
    const element = document.querySelector(selector)
    return (element?.getAttribute('data-flow-phase') || element?.getAttribute('data-flow-current')) !== phase
  }, { selector: hooks.current, phase: before.phase }, { timeout: 7000 })
  const after = await flowSnapshot(page)
  assert.notEqual(after.text, before.text, label + ': resumed phase must have different readable status')
  return { before, after }
}

async function tabTo(page, locator, label) {
  assert.equal(await locator.count(), 1, label + ' must identify one control')
  if (await locator.evaluate(element => element === document.activeElement)) await page.keyboard.press('Shift+Tab')
  for (let index = 0; index < 100; index++) {
    await page.keyboard.press('Tab')
    if (await locator.evaluate(element => element === document.activeElement)) return index + 1
  }
  assert.fail(label + ' must be reachable by ordinary Tab navigation')
}

async function newPage({ reducedMotion = 'no-preference', viewport = { width: 1440, height: 1000 }, auditIntervals = false } = {}) {
  // Do not set serviceWorkers:'block': Playwright 1.62 would inject a forbidden
  // navigator.serviceWorker read into the intentionally opaque App iframe.
  const context = await browser.newContext({ viewport, reducedMotion, colorScheme: null, locale: 'zh-CN' })
  await context.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const servicePath = /\/(?:api|v1|v2|oauth|auth|login|account|session|completions|responses|models|chat\/completions)(?:\/|$)/i.test(url.pathname)
    const unsafe = !['GET', 'HEAD'].includes(request.method()) || servicePath || (/^https?:$/.test(url.protocol) && url.origin !== site.origin)
    if (unsafe) {
      report.forbiddenRequests.push({ case: report.cases.at(-1)?.name, url: request.url(), method: request.method() })
      await route.abort('blockedbyclient')
    } else await route.continue()
  })
  await context.routeWebSocket('**', socket => {
    report.sockets.push({ case: report.cases.at(-1)?.name, url: socket.url() })
    socket.close()
  })
  const page = await context.newPage()
  currentPage = page
  page.setDefaultTimeout(12000)
  page.on('pageerror', error => report.errors.push({ case: report.cases.at(-1)?.name, error: error.message }))
  page.on('response', response => {
    if (response.status() >= 400) report.failedResponses.push({ case: report.cases.at(-1)?.name, url: response.url(), status: response.status() })
  })
  page.on('requestfailed', request => report.failedRequests.push({ case: report.cases.at(-1)?.name, url: request.url(), error: request.failure()?.errorText }))
  page.on('websocket', socket => report.sockets.push({ case: report.cases.at(-1)?.name, url: socket.url() }))
  if (auditIntervals) await page.addInitScript(() => {
    // Observe the native interval lifecycle without changing callback delivery,
    // native wall time, delay values, or CSS animation timelines.
    const nativeSetInterval = window.setInterval.bind(window)
    const nativeClearInterval = window.clearInterval.bind(window)
    window.__motionIntervalAudit = { documentToken: crypto.randomUUID(), records: [] }
    window.setInterval = (handler, timeout, ...args) => {
      const id = nativeSetInterval(handler, timeout, ...args)
      window.__motionIntervalAudit.records.push({ id, delay: Number(timeout), startedAt: performance.now(), clearedAt: null })
      return id
    }
    window.clearInterval = id => {
      for (const record of window.__motionIntervalAudit.records) if (record.id === id && record.clearedAt === null) record.clearedAt = performance.now()
      nativeClearInterval(id)
    }
  })
  const response = await page.goto(base, { waitUntil: 'networkidle' })
  assert.equal(response?.status(), 200, 'The built homepage must return 200')
  await page.waitForFunction(() => Boolean(document.querySelector('#app')?.__vue_app__))
  await root(page).waitFor()
  await page.waitForFunction(selector => ['running', 'paused', 'offscreen', 'reduced'].includes(document.querySelector(selector)?.getAttribute('data-motion-state')), hooks.root)
  assert.equal(await page.locator(hooks.root).count(), 1, 'Only one ambient motion showcase is mounted')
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
      item.lastState = await currentPage.evaluate(selector => {
        const node = document.querySelector(selector)
        return { motion: node ? { ...node.dataset } : null, scrollY, viewport: { width: innerWidth, height: innerHeight } }
      }, hooks.root).catch(() => null)
      await screenshot(currentPage, 'failure-' + report.cases.length).catch(() => {})
    }
  } finally {
    item.elapsedWallMs = Date.now() - started
    if (currentPage && !currentPage.isClosed()) await currentPage.context().close()
    console.log(JSON.stringify({ case: name, ok: item.ok, elapsedWallMs: item.elapsedWallMs, error: item.error }))
  }
}

try {
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-proxy-server'] })

  await runCase('Two below-fold Bot rows actually travel in opposite directions', 'Actual wall-time CSS transform samples and unchanged-animation screenshots', async item => {
    const page = await newPage()
    item.initialBounds = await root(page).evaluate(element => {
      const rect = element.getBoundingClientRect()
      return { top: rect.top, bottom: rect.bottom, viewport: innerHeight }
    })
    assert(item.initialBounds.top >= item.initialBounds.viewport - 1, 'The Bot showcase belongs below the initial product hero')
    await showMotion(page)
    item.content = await assertContent(page)
    item.beforeImage = await screenshot(page, 'actual-travel-before')
    item.sample = await sample(page, 1300)
    assertMoving(item.sample, 'Visible ambient motion')
    item.afterImage = await screenshot(page, 'actual-travel-after')
    item.bounds = await assertNoOverflow(page, 'Desktop motion')
    assert.equal(await page.locator('.product-experience iframe').count(), 0, 'Ambient motion does not itself start the App preview')
  })

  await runCase('Loop geometry stays continuous at the actual CSS animation boundary', 'Controlled CSS Animation.currentTime seek; not a full-duration real-time loop observation', async item => {
    const page = await newPage()
    await showMotion(page)
    item.rows = await tracks(page).evaluateAll(elements => elements.map(track => {
      const canonical = track.querySelector('[data-motion-group="canonical"]')
      const clone = track.querySelector('[data-motion-group="clone"]')
      if (!canonical || !clone) throw new Error('Each moving row needs canonical and cloned content groups')
      if (clone.getAttribute('aria-hidden') !== 'true' || !clone.inert) throw new Error('Loop clones must be aria-hidden and inert')
      if (clone.querySelector('a[href], button, input, select, textarea, [tabindex="0"]')) throw new Error('Loop clones must not add keyboard stops')
      const animation = track.getAnimations().find(candidate => Number(candidate.effect?.getComputedTiming().duration) > 0)
      if (!animation) throw new Error('A real CSS animation is required for the track')
      const duration = Number(animation.effect.getComputedTiming().duration)
      const clip = track.closest('[data-motion-row]') || track.parentElement
      const clipRect = clip.getBoundingClientRect()
      const capture = () => Array.from(track.querySelectorAll('[data-bot-key]')).map(card => {
        const rect = card.getBoundingClientRect()
        return { key: card.getAttribute('data-bot-key'), left: rect.left, right: rect.right, width: rect.width }
      }).filter(card => card.right > clipRect.left + 3 && card.left < clipRect.right - 3).sort((a, b) => a.left - b.left)
      const original = { currentTime: animation.currentTime, playState: animation.playState }
      animation.pause()
      animation.currentTime = duration - 1
      const before = capture()
      animation.currentTime = duration + 1
      const after = capture()
      const result = {
        direction: track.getAttribute('data-motion-track-direction') || track.getAttribute('data-motion-track'), duration, seekEpsilonMs: 1,
        canonicalWidth: canonical.getBoundingClientRect().width, cloneWidth: clone.getBoundingClientRect().width,
        canonicalText: canonical.textContent.replace(/\s+/g, ' ').trim(), cloneText: clone.textContent.replace(/\s+/g, ' ').trim(),
        before, after,
      }
      animation.currentTime = original.currentTime
      if (original.playState === 'running') animation.play()
      return result
    }))
    assert.equal(item.rows.length, 2)
    for (const row of item.rows) {
      assert(Math.abs(row.canonicalWidth - row.cloneWidth) < 0.5, 'Repeated groups must have equal physical widths')
      assert.equal(row.canonicalText, row.cloneText, 'The loop copy must repeat actual content exactly')
      assert(row.before.length >= 2 && row.after.length >= 2, 'Boundary samples must include multiple actual visible cards')
      assert.equal(row.before.length, row.after.length, 'Visible card count must not pop at the loop boundary')
      for (let index = 0; index < row.before.length; index++) {
        assert.equal(row.before[index].key, row.after[index].key, 'Bot order must remain continuous across the loop seam')
        assert(Math.abs(row.before[index].left - row.after[index].left) < 1, 'Visible cards must not jump at the loop seam')
      }
    }
    await screenshot(page, 'loop-boundary-geometry')
  })

  await runCase('Pointer hover pauses both moving rows and leaving resumes them', 'Actual pointer movement plus actual wall-time CSS samples', async item => {
    const page = await newPage()
    await showMotion(page)
    // Hover the stationary viewport, not its continuously moving child group.
    await root(page).locator(hooks.row).first().hover()
    await waitState(page, 'paused')
    item.paused = await sample(page)
    assertStill(item.paused, 'Pointer hover')
    await page.mouse.move(2, 2)
    await waitState(page, 'running')
    item.resumed = await sample(page)
    assertMoving(item.resumed, 'Pointer leave')
  })

  await runCase('Ordinary keyboard row focus pauses motion and adds a visible focus indicator', 'Ordinary Tab navigation and actual wall-time CSS samples', async item => {
    const page = await newPage()
    await showMotion(page)
    const row = root(page).locator(hooks.row).first()
    assert.equal(await row.getAttribute('role'), 'group', 'The focusable Bot row must retain group semantics')
    const styleOf = element => {
      const style = getComputedStyle(element)
      return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth, outlineColor: style.outlineColor, outlineOffset: style.outlineOffset, boxShadow: style.boxShadow }
    }
    item.unfocused = await row.evaluate(styleOf)
    item.tabs = await tabTo(page, row, 'Focusable Bot row')
    item.focus = await row.evaluate(element => {
      const style = getComputedStyle(element)
      const rect = element.getBoundingClientRect()
      return { focusVisible: element.matches(':focus-visible'), outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth, outlineColor: style.outlineColor, outlineOffset: style.outlineOffset, boxShadow: style.boxShadow, width: rect.width, height: rect.height, text: element.textContent.trim(), name: element.getAttribute('aria-label') }
    })
    assert(item.focus.focusVisible, 'The Bot row needs visible keyboard focus')
    const changedOutline = ['outlineStyle', 'outlineWidth', 'outlineColor', 'outlineOffset'].some(key => item.focus[key] !== item.unfocused[key])
    const visibleOutline = item.focus.outlineStyle !== 'none' && parseFloat(item.focus.outlineWidth) > 0 && !['transparent', 'rgba(0, 0, 0, 0)'].includes(item.focus.outlineColor)
    assert((changedOutline && visibleOutline) || (item.focus.boxShadow !== item.unfocused.boxShadow && item.focus.boxShadow !== 'none'), 'Keyboard focus must add a visible indicator beyond the unfocused decoration')
    assert(item.focus.name, 'The focusable Bot row needs an accessible group name')
    await waitState(page, 'paused')
    item.paused = await sample(page)
    assertStill(item.paused, 'Keyboard focus')
    for (let index = 0; index < 80; index++) {
      await page.keyboard.press('Tab')
      if (await root(page).evaluate(element => !element.contains(document.activeElement))) break
    }
    assert(await root(page).evaluate(element => !element.contains(document.activeElement)), 'Keyboard navigation can leave the showcase')
    await showMotion(page)
    item.resumed = await sample(page)
    assertMoving(item.resumed, 'Focus leave')
  })

  await runCase('Explicit ambient pause and resume persist across reload independently of App autoplay', 'Actual toggle clicks, reloads, and wall-time CSS samples', async item => {
    const page = await newPage()
    await showMotion(page)
    item.appAutoplayBefore = await page.locator('.product-experience').getAttribute('data-demo-enabled')
    assert.equal(await toggle(page).getAttribute('aria-pressed'), 'true', 'Pressed means ambient motion is enabled')
    assert.equal(await toggle(page).getAttribute('aria-label'), '暂停首页动态效果')
    item.pauseTabs = await tabTo(page, toggle(page), 'Ambient motion toggle')
    // The toggle stays operable while focused; row focus owns transient pause.
    await waitState(page, 'running')
    await page.keyboard.press('Enter')
    await clearInteraction(page)
    await waitState(page, 'paused')
    assert.equal(await toggle(page).getAttribute('aria-pressed'), 'false')
    assert.equal(await toggle(page).getAttribute('aria-label'), '播放首页动态效果')
    assert.equal(await page.evaluate(() => localStorage.getItem('openbot-landing-ambient-motion')), 'off')
    item.paused = await sample(page)
    assertStill(item.paused, 'Explicit pause')
    item.pausedFlow = await assertFlowStill(page, 'Explicit ambient pause')
    assert.equal(await page.locator('.product-experience').getAttribute('data-demo-enabled'), item.appAutoplayBefore, 'Ambient preference must not alter the App autoplay preference')
    await page.reload({ waitUntil: 'networkidle' })
    await page.waitForFunction(() => Boolean(document.querySelector('#app')?.__vue_app__))
    await root(page).scrollIntoViewIfNeeded()
    await clearInteraction(page)
    await waitState(page, 'paused')
    assert.equal(await toggle(page).getAttribute('aria-pressed'), 'false')
    assert.equal(await toggle(page).getAttribute('aria-label'), '播放首页动态效果')
    assert.equal(await page.evaluate(() => localStorage.getItem('openbot-landing-ambient-motion')), 'off')
    item.afterPausedReload = await sample(page)
    assertStill(item.afterPausedReload, 'Persisted explicit pause')
    item.resumeTabs = await tabTo(page, toggle(page), 'Ambient motion toggle after reload')
    await page.keyboard.press('Space')
    await clearInteraction(page)
    await waitState(page, 'running')
    assert.equal(await toggle(page).getAttribute('aria-pressed'), 'true')
    assert.equal(await toggle(page).getAttribute('aria-label'), '暂停首页动态效果')
    assert.equal(await page.evaluate(() => localStorage.getItem('openbot-landing-ambient-motion')), 'on')
    item.resumed = await sample(page)
    assertMoving(item.resumed, 'Explicit resume')
    item.resumedFlow = await assertFlowResumes(page, 'Explicit ambient resume')
    await page.reload({ waitUntil: 'networkidle' })
    await page.waitForFunction(() => Boolean(document.querySelector('#app')?.__vue_app__))
    await showMotion(page)
    assert.equal(await toggle(page).getAttribute('aria-pressed'), 'true')
    assert.equal(await page.evaluate(() => localStorage.getItem('openbot-landing-ambient-motion')), 'on')
    item.afterResumedReload = await sample(page)
    assertMoving(item.afterResumedReload, 'Persisted explicit resume')
    assert.equal(await page.locator('.product-experience').getAttribute('data-demo-enabled'), item.appAutoplayBefore)
    assert.equal(await page.locator('.product-experience iframe').count(), 0, 'Ambient preference tests do not interact with or start the App')
  })

  await runCase('Actual offscreen scrolling stops the rows and returning resumes them', 'Actual scrolling, viewport geometry and wall-time CSS samples', async item => {
    const page = await newPage()
    await showMotion(page)
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }))
    item.offscreenBounds = await root(page).evaluate(element => {
      const rect = element.getBoundingClientRect()
      return { top: rect.top, bottom: rect.bottom, viewport: innerHeight }
    })
    assert(isOutsideViewport(item.offscreenBounds), 'The real showcase must be wholly outside the viewport')
    await waitState(page, 'offscreen')
    // The DOM state can precede Chrome's application of the CSS pause.
    await page.waitForFunction(({ rootSelector, trackSelector }) => {
      const elements = [...document.querySelector(rootSelector).querySelectorAll(trackSelector)]
      return elements.length === 2 && elements.every(element => {
        const animations = element.getAnimations()
        return animations.length > 0 && animations.every(animation => animation.playState === 'paused' && !animation.pending)
      })
    }, { rootSelector: hooks.root, trackSelector: hooks.track })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    item.paused = await sample(page)
    assertStill(item.paused, 'Actual offscreen showcase')
    item.pausedFlow = await assertFlowStill(page, 'Actual offscreen showcase')
    await showMotion(page)
    item.resumed = await sample(page)
    assertMoving(item.resumed, 'Returned visible showcase')
    item.resumedFlow = await assertFlowResumes(page, 'Returned visible showcase')
  })

  await runCase('Controlled hidden-state simulation stops motion and restoration resumes it', 'Explicit document.hidden/visibilityState simulation plus actual wall-time CSS samples', async item => {
    const page = await newPage()
    await showMotion(page)
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true })
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await page.waitForFunction(selector => document.querySelector(selector)?.getAttribute('data-motion-state') !== 'running', hooks.root)
    item.simulatedState = await root(page).getAttribute('data-motion-state')
    item.paused = await sample(page)
    assertStill(item.paused, 'Simulated hidden document')
    item.pausedFlow = await assertFlowStill(page, 'Simulated hidden document')
    await page.evaluate(() => {
      delete document.hidden
      delete document.visibilityState
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitState(page, 'running')
    item.resumed = await sample(page)
    assertMoving(item.resumed, 'Restored visible document')
    item.resumedFlow = await assertFlowResumes(page, 'Restored visible document')
    item.limit = 'Controlled visibility event only; physical window minimize/backgrounding was not tested.'
  })

  await runCase('Reduced motion keeps complete accessible Bot content static in a fresh context', 'Fresh prefers-reduced-motion context and actual wall-time CSS samples', async item => {
    const page = await newPage({ reducedMotion: 'reduce' })
    await root(page).scrollIntoViewIfNeeded()
    await clearInteraction(page)
    await waitState(page, 'reduced')
    item.content = await assertContent(page, { requireUnclipped: true })
    item.sample = await sample(page, 1300)
    assertStill(item.sample, 'Reduced-motion content')
    item.pausedFlow = await assertFlowStill(page, 'Reduced-motion workflow')
    assert.equal(await page.locator('.product-experience').getAttribute('data-demo-enabled'), 'false', 'Reduced-motion App autoplay defaults remain separate and unchanged')
    assert.equal(await page.locator('.product-experience iframe').count(), 0)
    item.bounds = await assertNoOverflow(page, 'Reduced-motion desktop')
    await screenshot(page, 'reduced-motion-accessible-content')
  })

  await runCase('Changing the live reduced-motion media preference stops and restores ambient activity', 'Actual emulateMedia preference changes plus wall-time CSS and phase samples', async item => {
    const page = await newPage()
    await showMotion(page)
    item.running = await sample(page)
    assertMoving(item.running, 'Before live media change')
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: null })
    await waitState(page, 'reduced')
    item.reduced = await sample(page)
    assertStill(item.reduced, 'Live reduced-motion media preference')
    item.content = await assertContent(page, { requireUnclipped: true })
    item.pausedFlow = await assertFlowStill(page, 'Live reduced-motion workflow')
    assert.equal(await page.evaluate(() => localStorage.getItem('openbot-landing-ambient-motion')), null, 'Media changes must not overwrite the user preference')
    await page.emulateMedia({ reducedMotion: 'no-preference', colorScheme: null })
    await showMotion(page)
    item.resumed = await sample(page)
    assertMoving(item.resumed, 'Live media preference restored')
    item.resumedFlow = await assertFlowResumes(page, 'Live media preference restored')
  })

  await runCase('Cooperation phases visibly cycle after real documentation navigation and remount without stale timers', 'Actual same-document navigation; native interval lifecycle audit; wall-time phase sampling without clock acceleration', async item => {
    const page = await newPage({ auditIntervals: true })
    const current = page.locator(hooks.current)
    assert.equal(await current.count(), 1, 'The workflow needs one visible current-phase status')
    await showMotion(page)
    item.phaseIntervalMs = Number(await current.getAttribute('data-flow-interval-ms'))
    assert(item.phaseIntervalMs >= 3500 && item.phaseIntervalMs <= 5500, 'The phase interval must give each workflow step time to read')
    const intervalAudit = () => page.evaluate(period => ({
      documentToken: window.__motionIntervalAudit.documentToken,
      records: window.__motionIntervalAudit.records.filter(record => record.delay === period),
      active: window.__motionIntervalAudit.records.filter(record => record.delay === period && record.clearedAt === null),
    }), item.phaseIntervalMs)
    item.beforeNavigation = await intervalAudit()
    assert.equal(item.beforeNavigation.active.length, 1, 'One native phase interval runs before leaving the homepage')
    const docsLink = page.locator('.landing-navigation a[href$="/guide/overview.html"]')
    assert.equal(await docsLink.count(), 1)
    await docsLink.click()
    await page.waitForURL(new URL('guide/overview.html', base).href)
    await page.locator('.VPDoc h1').waitFor()
    assert.equal(await root(page).count(), 0, 'The ambient component must unmount on documentation pages')
    item.onDocumentation = await intervalAudit()
    assert.equal(item.onDocumentation.documentToken, item.beforeNavigation.documentToken, 'The real product link must use same-document client navigation so component cleanup is exercised')
    assert.equal(item.onDocumentation.active.length, 0, 'No stale phase interval may remain after the component unmounts')
    const homeHref = new URL(base).pathname
    const homeLink = page.locator('.VPNavBarMenu a[href=' + JSON.stringify(homeHref) + ']')
    assert.equal(await homeLink.count(), 1)
    await homeLink.click()
    await page.waitForURL(base)
    await root(page).waitFor()
    await showMotion(page)
    item.afterRemount = await intervalAudit()
    assert.equal(item.afterRemount.documentToken, item.beforeNavigation.documentToken)
    assert.equal(item.afterRemount.active.length, 1, 'Returning home must create exactly one phase interval, without accumulating timers')
    await current.scrollIntoViewIfNeeded()
    await clearInteraction(page)
    item.sequence = await current.evaluate(element => (element.getAttribute('data-flow-sequence') || element.closest('[data-flow-sequence]')?.getAttribute('data-flow-sequence') || '').split(',').map(value => value.trim()).filter(Boolean))
    assert(item.sequence.length >= 3 && item.sequence.length <= 4, 'The workflow must declare its actual three- or four-phase sequence')
    assert.equal(new Set(item.sequence).size, item.sequence.length, 'Declared workflow phases must be distinct')
    item.samples = []
    const started = Date.now()
    while (Date.now() - started < 24000) {
      const value = await current.evaluate(element => {
        const rect = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        const flow = element.closest('[data-flow-sequence]')
        const active = Array.from(flow.querySelectorAll('[aria-current="step"]')).map(step => ({ phase: step.getAttribute('data-flow-phase'), background: getComputedStyle(step).backgroundColor, text: step.textContent.replace(/\s+/g, ' ').trim() }))
        return { phase: element.getAttribute('data-flow-phase') || element.getAttribute('data-flow-current'), epoch: element.getAttribute('data-flow-epoch'), text: element.textContent.replace(/\s+/g, ' ').trim(), active, visible: rect.width > 0 && rect.height > 0 && rect.top < innerHeight && rect.bottom > 0 && style.visibility !== 'hidden' && style.display !== 'none', at: performance.now() }
      })
      assert(value.visible && value.text, 'The sampled workflow status must actually be visible and readable')
      assert(item.sequence.includes(value.phase), 'Visible phase must belong to the declared workflow sequence')
      assert.equal(value.active.length, 1, 'The actual workflow must visibly designate one current step')
      assert.equal(value.active[0].phase, value.phase, 'The rendered current workflow step must agree with the readable status')
      const previous = item.samples.at(-1)
      if (!previous || previous.phase !== value.phase || previous.text !== value.text) {
        item.samples.push(value)
        value.image = await screenshot(page, 'flow-phase-' + item.samples.length)
      }
      // Sample 1 can begin partway through its phase. A repetition of sample 2
      // after every declared phase measures a complete observed loop period.
      if (item.samples.length >= item.sequence.length + 2 && item.samples.at(-1).phase === item.samples[1].phase) break
      await delay(400)
    }
    assert.equal(new Set(item.samples.map(value => value.phase)).size, item.sequence.length, 'The visible cooperation indicator must traverse every declared phase in actual wall time')
    assert.equal(new Set(item.samples.map(value => value.text)).size, item.sequence.length, 'Each visible cooperation phase must have distinct legible copy')
    for (let index = 1; index < item.samples.length; index++) {
      const expected = item.sequence[(item.sequence.indexOf(item.samples[index - 1].phase) + 1) % item.sequence.length]
      assert.equal(item.samples[index].phase, expected, 'The observed workflow must follow its declared sequence, including wraparound')
    }
    assert(item.samples.length >= item.sequence.length + 2 && item.samples.at(-1).phase === item.samples[1].phase, 'Observe an actual return to a phase after a complete loop')
    item.observedLoopWallMs = item.samples.at(-1).at - item.samples[1].at
    assert(item.observedLoopWallMs >= 10500 && item.observedLoopWallMs <= 18000, 'The cooperation loop must remain a legible approximately 12–16 seconds')
    item.afterCycle = await intervalAudit()
    assert.equal(item.afterCycle.active.length, 1, 'A full real workflow cycle must retain exactly one native phase timer')
    assert.equal(await page.locator('.product-experience iframe').count(), 0, 'Below-fold cooperation must not mount the offscreen App preview')
  })

  await runCase('Narrow, tablet and dark layouts keep motion content and controls within the page', 'Fresh isolated contexts; rendered viewport geometry and screenshots', async item => {
    item.viewports = []
    for (const width of [390, 768, 1440]) {
      const page = await newPage({ viewport: { width, height: 920 } })
      const theme = page.locator('.landing-header .VPSwitchAppearance')
      assert.equal(await theme.count(), 1)
      if (await page.locator('html').evaluate(element => element.classList.contains('dark'))) await theme.click()
      await page.waitForFunction(() => !document.documentElement.classList.contains('dark'))
      await showMotion(page)
      await assertContent(page)
      const light = { width, theme: 'light', bounds: await assertNoOverflow(page, 'Light ' + width) }
      await screenshot(page, 'light-' + width)
      item.viewports.push(light)
      await theme.click()
      await page.waitForFunction(() => document.documentElement.classList.contains('dark'))
      await showMotion(page)
      const dark = { width, theme: 'dark', bounds: await assertNoOverflow(page, 'Dark ' + width) }
      dark.control = await toggle(page).evaluate(element => {
        const rect = element.getBoundingClientRect()
        return { left: rect.left, right: rect.right, width: rect.width, height: rect.height, viewport: innerWidth }
      })
      assert(dark.control.left >= 0 && dark.control.right <= width + 1 && dark.control.width >= 24 && dark.control.height >= 24, 'The narrow/dark pause control must remain within the page and usable')
      await screenshot(page, 'dark-' + width)
      item.viewports.push(dark)
      await page.context().close()
      currentPage = undefined
    }
  })

  await runCase('Ambient browsing makes zero service, account, write or socket requests and zero browser errors', 'Strict aggregate audit across all fresh contexts', async item => {
    assert.deepEqual(report.errors, [], 'No browser errors, including intentionally opaque App-frame errors')
    assert.deepEqual(report.failedResponses, [], 'No failed static asset responses')
    assert.deepEqual(report.failedRequests, [], 'No failed requests, including blocked attempts')
    assert.deepEqual(report.forbiddenRequests, [], 'No API/model/account, external or write request attempts')
    assert.deepEqual(report.sockets, [], 'No WebSocket attempts')
    item.counts = { errors: report.errors.length, failedResponses: report.failedResponses.length, failedRequests: report.failedRequests.length, forbiddenRequests: report.forbiddenRequests.length, sockets: report.sockets.length }
  })

  report.ok = report.cases.every(item => item.ok)
  if (!report.ok) process.exitCode = 1
} catch (error) {
  report.ok = false
  report.error = error.stack
  process.exitCode = 1
} finally {
  if (browser) await browser.close()
  report.finishedAt = new Date().toISOString()
  writeFileSync(join(evidence, 'product-motion-verification.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ ok: report.ok, checks: report.checks.length, failures: report.cases.filter(item => !item.ok).map(item => ({ name: item.name, error: item.error })), error: report.error, evidence }, null, 2))
}
