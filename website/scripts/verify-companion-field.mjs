import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createRequire } from 'node:module'
import { chromium } from 'playwright-core'

const require = createRequire(import.meta.url)
const produce = require('../../renderer/openbot-produce-characters.js')
const produceIds = new Set(produce.characters.map(character => character.id))
assert.equal(produceIds.size, 20, 'The character-library cast must be the known 20-companion produce family')

// Exercise an already-built and served artifact, including its real prefix:
// OPENBOT_DOCS_URL=http://127.0.0.1:4198/openbot/ \
// OPENBOT_COMPANION_EVIDENCE=/absolute/evidence/first-companions \
// node scripts/verify-companion-field.mjs
// This suite never builds, starts a server, opens the App, or calls a service.
// Existing motion, landing, preview, idle-demo and documentation gates remain.
const website = fileURLToPath(new URL('../', import.meta.url))
const site = new URL(process.env.OPENBOT_DOCS_URL || 'http://127.0.0.1:4198/')
assert(!site.search && !site.hash, 'OPENBOT_DOCS_URL must not contain a query or fragment')
const base = site.origin + site.pathname.replace(/\/+$/, '') + '/'
const requestedEvidence = process.env.OPENBOT_COMPANION_EVIDENCE || mkdtempSync(join(tmpdir(), 'openbot-companions-'))
mkdirSync(requestedEvidence, { recursive: true })
// Preserve the first report and its screenshots when the same command is rerun.
const evidence = existsSync(join(requestedEvidence, 'companion-field-verification.json'))
  ? mkdtempSync(join(requestedEvidence, 'rerun-')) : requestedEvidence
const manifest = JSON.parse(readFileSync(join(website, 'public/experience/manifest.json'), 'utf8'))
const canonicalMarkPath = readFileSync(join(website, 'public/openbot-mark.svg'), 'utf8').match(/<path\b[^>]*\bd="([^"]+)"/)?.[1]
assert(canonicalMarkPath, 'The actual exported OpenBot brand outline is required')
const executablePath = process.env.OPENBOT_DOCS_BROWSER || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
].find(existsSync)
assert(executablePath, 'Set OPENBOT_DOCS_BROWSER to an installed Chrome/Chromium executable')
const hooks = {
  root: '[data-companion-field]', toggle: '[data-companion-toggle]',
  art: '[data-companion-field-art]', face: '[data-companion-face]', body: '[data-companion-body]',
  eye: '[data-companion-eye], .ob-brand-eye', copy: '[data-companion-copy]',
  cast: '.obx-avatar', hand: '[data-companion-hand]',
  guide: '[data-companion-guide]', brain: '[data-companion-brain-cursor]', links: '[data-companion-brain-links]', line: '[data-companion-link-to]', ripple: '[data-companion-ripple]', belts: '[data-motion-state]', beltToggle: '[data-motion-toggle]',
}
const report = {
  base, browser: executablePath, previewSourceSha256: manifest.sourceSha256,
  startedAt: new Date().toISOString(), cases: [], checks: [], screenshots: [],
  errors: [], failedResponses: [], failedRequests: [], forbiddenRequests: [], sockets: [],
  timingPolicy: 'Blink closure and reopening are observed from actual computed SVG transforms across 6.5 seconds of wall time; body movement is sampled over at least 1.4 seconds and stationary states for at least 1.1 seconds. Layout clearance is sampled across an actual 4.6-second body cycle. No Playwright clock or Animation.currentTime seek is used.',
  visibilityPolicy: 'Offscreen coverage uses real scrolling and measured geometry. Hidden-state coverage explicitly overrides document.hidden/visibilityState and dispatches visibilitychange; it does not claim a physical minimize or background-tab test.',
  scope: 'Denser original OB companion art, actual body motion, pointer gaze, Brain cursor and real nearest-visible-node graph with bounded ripples, ambient preference, accessibility, reduced motion, SPA cleanup and rendered layout. Browser widths do not claim physical mobile-device coverage. Existing App preview and idle autoplay behavior retain their separate unchanged suites.',
}
let browser, currentPage
const root = page => page.locator(hooks.root)
const toggle = page => root(page).locator(hooks.toggle)
const guide = page => root(page).locator(hooks.guide)

async function waitState(page, state, selector = hooks.root, attribute = 'data-companion-state') {
  await page.waitForFunction(({ selector, attribute, state }) => document.querySelector(selector)?.getAttribute(attribute) === state, { selector, attribute, state })
}

async function screenshot(page, name, fullPage = false) {
  const filename = 'companions-' + name + '.png'
  await page.screenshot({ path: join(evidence, filename), fullPage, animations: 'allow' })
  report.screenshots.push(filename)
  return filename
}

async function clearInteraction(page) {
  await page.mouse.click(2, 2)
  await page.mouse.move(2, 2)
}

async function show(page, expectedState = 'running') {
  await root(page).scrollIntoViewIfNeeded()
  await clearInteraction(page)
  await waitState(page, expectedState)
}

async function snapshot(page) {
  return root(page).locator(hooks.eye).evaluateAll(elements => elements.map((element, index) => {
    const style = getComputedStyle(element)
    const matrix = new DOMMatrixReadOnly(style.transform === 'none' ? undefined : style.transform)
    const rect = element.getBoundingClientRect()
    const svg = element.ownerSVGElement
    const screen = svg?.getScreenCTM()
    const face = element.closest('[data-companion-face]')
    const visible = Boolean(rect.width > 0 && face && getComputedStyle(face).display !== 'none' && getComputedStyle(face).visibility !== 'hidden')
    return {
      index, visible, x: matrix.m41, y: matrix.m42, scaleY: Math.abs(matrix.m22),
      renderedX: matrix.m41 * (screen?.a || 0) + matrix.m42 * (screen?.c || 0),
      renderedY: matrix.m41 * (screen?.b || 0) + matrix.m42 * (screen?.d || 0),
      centerX: rect.left + rect.width / 2, centerY: rect.top + rect.height / 2,
      runningAnimations: element.getAnimations().filter(animation => animation.playState === 'running').length,
    }
  }))
}

async function bodies(page) {
  return root(page).locator(hooks.body).evaluateAll(elements => elements.map((element, index) => {
    const style = getComputedStyle(element)
    const matrix = new DOMMatrixReadOnly(style.transform === 'none' ? undefined : style.transform)
    const rect = element.getBoundingClientRect()
    return {
      index, visible: rect.width > 0 && style.display !== 'none',
      matrix: [matrix.m11, matrix.m12, matrix.m21, matrix.m22, matrix.m41, matrix.m42],
      x: matrix.m41, y: matrix.m42, angle: Math.atan2(matrix.m12, matrix.m11) * 180 / Math.PI,
      centerX: rect.left + rect.width / 2, centerY: rect.top + rect.height / 2,
      runningAnimations: element.getAnimations().filter(animation => animation.playState === 'running').length,
    }
  }))
}

async function observeBodies(page, ms = 1400) {
  const started = Date.now(), deadline = started + Math.max(ms, 8000), samples = []
  // Slow runners still need ten real observations as well as the full duration.
  while ((Date.now() - started < ms || samples.length < 10) && Date.now() < deadline) {
    samples.push({ wallMs: Date.now() - started, bodies: await bodies(page) })
    await delay(80)
  }
  assert(samples.length >= 10, 'Body motion needs several actual wall-time samples')
  assert(Date.now() - started >= ms, 'Body motion needs the full actual wall-time duration')
  const first = samples[0].bodies.filter(body => body.visible)
  assert(first.length >= 20, 'Dense body motion must be measured on actual visible marks')
  const ranges = first.map(body => {
    const actual = samples.map(sample => sample.bodies[body.index])
    return {
      index: body.index,
      yRange: Math.max(...actual.map(value => value.y)) - Math.min(...actual.map(value => value.y)),
      angleRange: Math.max(...actual.map(value => value.angle)) - Math.min(...actual.map(value => value.angle)),
      centerYRange: Math.max(...actual.map(value => value.centerY)) - Math.min(...actual.map(value => value.centerY)),
    }
  })
  assert(ranges.some(range => range.centerYRange >= 1.5), 'The body motion must move painted companions by at least 1.5 screen pixels')
  assert(ranges.some(range => range.angleRange >= 0.7), 'The companions must visibly tilt over actual time, not just carry an animation name')
  assert(first.every(body => body.runningAnimations > 0), 'Every visible body must animate in running state')
  return { elapsedWallMs: Date.now() - started, ranges, samples }
}

async function stationary(page, label, { pointer = true, ms = 1100 } = {}) {
  assert(ms >= 1000, 'Stationary observations need meaningful actual wall time')
  await delay(350)
  const before = await snapshot(page)
  const bodiesBefore = await bodies(page)
  if (pointer) {
    const box = await root(page).boundingBox()
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.3)
  }
  const started = Date.now()
  await delay(ms)
  const after = await snapshot(page)
  const bodiesAfter = await bodies(page)
  assert.equal(after.length, before.length)
  assert(before.some(eye => eye.visible), label + ': static companion art must remain visible')
  for (let index = 0; index < after.length; index++) {
    const a = before[index], b = after[index]
    assert([b.x, b.y, b.scaleY].every(Number.isFinite), label + ': finite eye transforms')
    assert(Math.abs(b.x - a.x) < 0.05 && Math.abs(b.y - a.y) < 0.05 && Math.abs(b.scaleY - a.scaleY) < 0.02, label + ': disabled motion must stay still despite pointer movement')
    assert(b.runningAnimations === 0, label + ': no eye animation may continue running')
    assert(Math.abs(b.x) < 0.1 && Math.abs(b.y) < 0.1, label + ': gaze must return to rest')
  }
  assert(bodiesBefore.length > 0, label + ': body animation hooks must identify the actual OB marks')
  assert.equal(bodiesAfter.length, bodiesBefore.length)
  for (const [index, body] of bodiesAfter.entries()) {
    assert(body.matrix.every(Number.isFinite), label + ': finite body matrix')
    assert(body.matrix.every((value, axis) => Math.abs(value - bodiesBefore[index].matrix[axis]) < 0.02), label + ': body bob and tilt must be fully stationary')
    assert.equal(body.runningAnimations, 0, label + ': no body animation may keep running')
  }
  const castStill = await assertCastStill(page, label)
  const brain = await assertBrainCleared(page, label)
  return { elapsedWallMs: Date.now() - started, before, after, bodiesBefore, bodiesAfter, castStill, brain }
}

async function brainState(page) {
  return root(page).evaluate((element, hooks) => {
    const r = element.getBoundingClientRect()
    const rectangle = node => {
      if (!node) return null
      const b = node.getBoundingClientRect(), style = getComputedStyle(node)
      return { x: b.left - r.left, y: b.top - r.top, width: b.width, height: b.height, centerX: b.left + b.width / 2 - r.left, centerY: b.top + b.height / 2 - r.top, opacity: parseFloat(style.opacity), display: style.display, pointerEvents: style.pointerEvents }
    }
    const cursor = element.querySelector(hooks.brain)
    const copy = element.querySelector(hooks.copy)?.getBoundingClientRect()
    const lines = Array.from(element.querySelectorAll(hooks.line)).map(line => ({
      id: line.getAttribute('data-companion-link-to'),
      x1: Number(line.getAttribute('x1')), y1: Number(line.getAttribute('y1')),
      x2: Number(line.getAttribute('x2')), y2: Number(line.getAttribute('y2')),
    }))
    return {
      active: element.getAttribute('data-companion-brain-active') === 'true',
      selected: (element.getAttribute('data-companion-selected-ids') || '').split(',').filter(Boolean),
      radius: Number(element.getAttribute('data-companion-neighbor-radius')),
      field: { width: r.width, height: r.height, left: r.left, top: r.top },
      guards: Array.from(new Set([...(element.querySelector(hooks.copy)?.querySelectorAll('h2,p,a,button') || []), ...element.querySelectorAll(hooks.toggle)])).map(node => { const b = node.getBoundingClientRect(); return { left: b.left - r.left - 18, right: b.right - r.left + 18, top: b.top - r.top - 18, bottom: b.bottom - r.top + 18 } }),
      copyGuard: copy ? { left: copy.left - r.left - 18, right: copy.right - r.left + 18, top: copy.top - r.top - 18, bottom: copy.bottom - r.top + 18 } : null,
      cursor: { ...rectangle(cursor), src: cursor?.querySelector('img')?.getAttribute('src') || cursor?.getAttribute('src'), decorative: Boolean(cursor?.closest('[aria-hidden="true"]')), focusedDescendants: cursor?.querySelectorAll('a,button,input,[tabindex]').length || 0 },
      cssCursor: getComputedStyle(element).cursor,
      finePointer: matchMedia('(pointer: fine)').matches,
      faces: Array.from(element.querySelectorAll(hooks.face)).map(face => ({ id: face.getAttribute('data-face-id'), ...rectangle(face), visible: face.getBoundingClientRect().width > 0 && getComputedStyle(face).display !== 'none' })),
      lines,
      ripples: Array.from(element.querySelectorAll(hooks.ripple)).map(ring => ({ ...rectangle(ring), animationDuration: getComputedStyle(ring).animationDuration, runningAnimations: ring.getAnimations().filter(a => a.playState === 'running').length })),
      raf: window.__companionRafAudit?.snapshot() || null,
    }
  }, hooks)
}

function segmentCrosses(a, b, box) {
  let min = 0, max = 1
  for (const [start, delta, lower, upper] of [[a.x, b.x - a.x, box.left, box.right], [a.y, b.y - a.y, box.top, box.bottom]]) {
    if (Math.abs(delta) < 1e-8) { if (start < lower || start > upper) return false; continue }
    const near = (lower - start) / delta, far = (upper - start) / delta
    min = Math.max(min, Math.min(near, far)); max = Math.min(max, Math.max(near, far))
    if (min > max) return false
  }
  return max >= 0 && min <= 1
}

async function graphPoints(page) {
  const state = await brainState(page)
  assert(state.radius > 0, 'The actual responsive neighbor radius must be exposed')
  const candidates = []
  for (let y = 32; y < state.field.height - 32; y += 28) for (let x = 32; x < state.field.width - 32; x += 32) {
    const inside = state.copyGuard && x >= state.copyGuard.left - 25 && x <= state.copyGuard.right + 25 && y >= state.copyGuard.top - 25 && y <= state.copyGuard.bottom + 25
    if (inside) continue
    const ranked = state.faces.filter(f => f.visible).map(f => ({ id: f.id, x: f.centerX, y: f.centerY, distance: Math.hypot(f.centerX - x, f.centerY - y) }))
      .filter(f => f.distance <= state.radius && !state.guards.some(guard => segmentCrosses({ x, y }, f, guard))).sort((a, b) => a.distance - b.distance)
    if (!ranked.length) continue
    const cutoff = Math.min(3, ranked.length)
    const gap = ranked.length > cutoff ? ranked[cutoff].distance - ranked[cutoff - 1].distance : state.radius
    if (gap < 12 || ranked[cutoff - 1].distance > state.radius - 10) continue
    candidates.push({ x, y, expected: ranked.slice(0, cutoff).map(f => f.id), gap, count: cutoff })
  }
  candidates.sort((a, b) => b.count - a.count || b.gap - a.gap)
  assert(candidates.length, 'The real artwork needs eligible well-separated nearest-node sample points')
  const first = candidates[0]
  const second = candidates.find(p => Math.hypot(p.x - first.x, p.y - first.y) > Math.min(state.field.width * 0.35, 200))
  assert(second, 'Nearest graph coverage needs two genuinely different eligible positions')
  return { state, points: [first, second] }
}

function assertGraph(state, point, label) {
  assert(state.active && state.cursor.display !== 'none' && state.cursor.opacity > 0, label + ': the main Brain avatar must visibly replace the background pointer')
  assert.equal(state.cssCursor, 'none', label + ': custom cursor must replace rather than double the native pointer')
  assert(state.cursor.src?.endsWith('/experience/avatars/brain.svg'), label + ': use the actual primary Brain avatar')
  assert(state.cursor.decorative && !state.cursor.focusedDescendants, label + ': cursor must remain decorative and unfocusable')
  assert.equal(state.cursor.pointerEvents, 'none', label + ': custom cursor cannot intercept clicks')
  assert(state.cursor.width >= 40 && state.cursor.width <= 52 && state.cursor.height >= 40 && state.cursor.height <= 52)
  assert(Math.abs(state.cursor.centerX - point.x) <= 1.5 && Math.abs(state.cursor.centerY - point.y) <= 1.5, label + ': cursor avatar must center on the actual pointer')
  assert(state.selected.length > 0 && state.selected.length <= 3, label + ': only a few nearest nodes may be connected')
  assert.deepEqual([...new Set(state.selected)].sort(), state.lines.map(line => line.id).sort(), label + ': selected IDs and painted lines must agree')
  for (const line of state.lines) {
    const face = state.faces.find(f => f.id === line.id)
    assert(face?.visible, label + ': hidden responsive nodes cannot be selected')
    assert(Math.hypot(face.centerX - point.x, face.centerY - point.y) <= state.radius * 1.12 + 1.5, label + ': retained neighbors must stay within the documented hysteresis range')
    assert(Math.abs(line.x1 - point.x) <= 1.5 && Math.abs(line.y1 - point.y) <= 1.5, label + ': lines must start at the Brain pointer')
    assert(Math.abs(line.x2 - face.centerX) <= 1.5 && Math.abs(line.y2 - face.centerY) <= 1.5, label + ': actual line endpoints must follow the currently bobbing body center')
    assert(!state.guards.some(guard => segmentCrosses(point, { x: line.x2, y: line.y2 }, guard)), label + ': graph lines must avoid the padded central copy')
  }
}

async function assertBrainCleared(page, label, { audit = false } = {}) {
  // Permit the normal brief visual fade, but not a lingering pointer or loop.
  await delay(180)
  const state = await brainState(page)
  assert(!state.active && state.selected.length === 0 && state.lines.length === 0 && state.ripples.length === 0, label + ': cursor, links and transient rings must all clear')
  assert(state.cssCursor !== 'none', label + ': native pointer must be restored')
  assert(!state.cursor.display || state.cursor.display === 'none' || state.cursor.width === 0 || state.cursor.opacity === 0, label + ': no visible custom pointer may linger')
  // The hand retract transition runs ~260ms; settle it before requiring rest.
  await delay(280)
  const hands = await root(page).evaluate(element => ({
    greetings: element.getAttribute('data-companion-greeting-ids') || '',
    hands: Array.from(element.querySelectorAll('[data-companion-hand]')).map(hand => ({ opacity: parseFloat(getComputedStyle(hand).opacity), running: hand.getAnimations().filter(animation => animation.playState === 'running').length })),
  }))
  assert.equal(hands.greetings, '', label + ': greeting selection must clear with the graph')
  assert(hands.hands.every(hand => hand.opacity === 0 && hand.running === 0), label + ': no waving hand may linger after the pointer effect clears')
  if (audit) {
    await delay(120)
    const before = await page.evaluate(() => window.__companionRafAudit.snapshot())
    await delay(320)
    const after = await page.evaluate(() => window.__companionRafAudit.snapshot())
    assert.equal(after.pending, 0, label + ': no interaction frame may remain scheduled')
    assert.equal(after.executed, before.executed, label + ': inactive interaction must stop requesting frames')
    return { state, rafBefore: before, rafAfter: after }
  }
  return state
}

async function observeBlink(page, ms = 6500) {
  const started = Date.now(), samples = [], minima = new Map()
  let closedImage
  while (Date.now() - started < ms) {
    const eyes = (await snapshot(page)).filter(eye => eye.visible)
    assert(eyes.length > 0, 'Real blink samples require visible eyes')
    const closed = eyes.filter(eye => eye.scaleY < 0.65)
    for (const eye of eyes) minima.set(eye.index, Math.min(minima.get(eye.index) ?? 1, eye.scaleY))
    samples.push({ wallMs: Date.now() - started, closed: closed.map(eye => eye.index), minScaleY: Math.min(...eyes.map(eye => eye.scaleY)) })
    if (closed.length && !closedImage) closedImage = await screenshot(page, 'observed-blink-' + report.cases.length)
    await delay(30)
  }
  const closure = samples.findIndex(sample => sample.closed.length > 0)
  assert(closure >= 0, 'At least one solid-dot eye must visibly close during actual wall time')
  assert(samples.slice(closure + 1).some(sample => sample.minScaleY > 0.9), 'The observed eyes must actually reopen after closure')
  assert(Date.now() - started >= ms - 5)
  return { elapsedWallMs: Date.now() - started, samples, minima: Object.fromEntries(minima), closedImage }
}

async function assertContent(page) {
  const content = await root(page).evaluate((element, { hooks, canonicalMarkPath, produceIds }) => {
    const art = element.querySelector(hooks.art)
    const copy = element.querySelector(hooks.copy)
    return {
      count: Number(element.getAttribute('data-companion-count')),
      greetingIds: (element.getAttribute('data-companion-greeting-ids') || '').split(',').filter(Boolean),
      art: { hidden: art?.getAttribute('aria-hidden'), inert: art?.inert, pointerEvents: art ? getComputedStyle(art).pointerEvents : null },
      text: copy?.textContent.replace(/\s+/g, ' ').trim(),
      obFaces: Array.from(element.querySelectorAll('[data-companion-kind="ob"]')).map(face => {
        const svg = face.querySelector('svg[data-ob-icon="openbot"]')
        const rect = face.getBoundingClientRect()
        const eyes = Array.from(face.querySelectorAll(hooks.eye))
        return {
          visible: rect.width > 0 && getComputedStyle(face).display !== 'none',
          ownOutline: svg?.querySelector('path[fill-rule="evenodd"]')?.getAttribute('d') === canonicalMarkPath,
          viewBox: svg?.getAttribute('viewBox'),
          eyes: eyes.map(eye => {
            const style = getComputedStyle(eye)
            return { tag: eye.tagName.toLowerCase(), fill: style.fill, stroke: style.stroke, strokeWidth: style.strokeWidth, radius: parseFloat(style.r || eye.getAttribute('r')) }
          }),
        }
      }),
      castFaces: Array.from(element.querySelectorAll('[data-companion-kind="character"]')).map(face => {
        const svg = face.querySelector(hooks.cast)
        const hand = face.querySelector(hooks.hand)
        return {
          character: face.getAttribute('data-character-id'),
          known: produceIds.includes(face.getAttribute('data-character-id') || ''),
          visible: face.getBoundingClientRect().width > 0 && getComputedStyle(face).display !== 'none',
          inlineAvatar: Boolean(svg?.matches('svg.obx-avatar[data-character]')),
          externalAssets: Boolean(svg?.querySelector('image, [href], [xlink\\:href]')),
          handPresent: Boolean(hand?.matches('svg[data-companion-hand]')),
          handPointerEvents: hand ? getComputedStyle(hand).pointerEvents : null,
          motionAttribute: svg?.getAttribute('data-motion'),
        }
      }),
    }
  }, { hooks, canonicalMarkPath, produceIds: [...produceIds] })
  assert.equal(content.count, content.obFaces.length + content.castFaces.length, 'Declared companion count must match actual face nodes')
  assert.equal(content.count, 52, 'The mixed crew keeps 52 faces: 20 character-library companions plus 32 OB marks')
  assert.equal(content.castFaces.length, 20, 'All 20 produce companions must be present in the document')
  assert(new Set(content.castFaces.map(face => face.character)).size === 20, 'Every cast member must be a distinct character')
  assert(content.castFaces.every(face => face.known), 'Cast faces must come from the actual character library')
  assert(content.castFaces.every(face => face.inlineAvatar && !face.externalAssets), 'Character avatars must be self-contained inline SVG without external references')
  assert(content.castFaces.every(face => face.handPresent && face.handPointerEvents === 'none'), 'Every cast companion carries a decorative hand that cannot intercept input')
  assert(content.art.hidden === 'true' && content.art.inert, 'Repeated decorative faces must be aria-hidden and inert')
  assert.equal(content.art.pointerEvents, 'none', 'Decorative faces must not intercept links or pointer targets')
  assert(content.text && content.text.length > 20, 'The original central invitation must remain readable')
  for (const face of content.obFaces) {
    assert(face.ownOutline && face.viewBox === '100 300 1050 660', 'Every OB companion must use the actual exported OB silhouette')
    assert.equal(face.eyes.length, 2, 'Each original OB face needs two actual solid-dot eyes')
    for (const eye of face.eyes) {
      const rgb = eye.fill.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/)?.slice(1).map(Number)
      assert(eye.tag === 'circle' && rgb?.every(value => value <= 40) && eye.radius >= 36, 'Eyes must be visibly enlarged dark filled circles, rather than hollow rings')
      assert(eye.stroke === 'none' || parseFloat(eye.strokeWidth) === 0, 'Solid-dot eyes must not be outlined rings')
    }
  }
  return content
}

async function assertCastStill(page, label) {
  const state = await root(page).evaluate(element => ({
    running: Array.from(element.querySelectorAll('.obx-avatar *')).filter(node => node.getAnimations().some(animation => animation.playState === 'running')).length,
    hands: Array.from(element.querySelectorAll('[data-companion-hand]')).map(hand => ({ opacity: parseFloat(getComputedStyle(hand).opacity), running: hand.getAnimations().filter(animation => animation.playState === 'running').length })),
    greetings: (element.getAttribute('data-companion-greeting-ids') || ''),
  }))
  assert.equal(state.running, 0, label + ': character-library motion must fully stop outside the running state')
  assert(state.hands.every(hand => hand.opacity === 0 && hand.running === 0), label + ': waving hands must retract and stop')
  assert.equal(state.greetings, '', label + ': greeting selection must clear')
  return state
}

async function geometry(page, label) {
  const result = await root(page).evaluate((element, hooks) => {
    const rectangle = node => {
      const r = node.getBoundingClientRect()
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
    }
    const copy = element.querySelector(hooks.copy)
    const targets = Array.from(new Set([...(copy?.querySelectorAll('h2, p, a, button') || []), ...element.querySelectorAll(hooks.toggle)]))
      .filter(node => { const r = node.getBoundingClientRect(); return r.width > 0 && r.height > 0 })
      .map(node => ({ tag: node.tagName, text: node.textContent.trim(), rect: rectangle(node) }))
    const faces = Array.from(element.querySelectorAll(hooks.face)).filter(node => node.getBoundingClientRect().width > 0 && getComputedStyle(node).display !== 'none').map(rectangle)
    const cta = element.querySelector(hooks.guide)
    const ctaRect = cta.getBoundingClientRect()
    const hit = document.elementFromPoint(ctaRect.left + ctaRect.width / 2, ctaRect.top + ctaRect.height / 2)
    return {
      viewport: innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth,
      targets, faces, ctaHit: hit === cta || cta.contains(hit),
      control: rectangle(element.querySelector(hooks.toggle)), cta: rectangle(cta),
    }
  }, hooks)
  assert(result.document <= result.viewport + 1 && result.body <= result.viewport + 1, label + ': no outer horizontal overflow')
  assert(result.ctaHit, label + ': the real guide link must win actual pointer hit testing')
  for (const name of ['control', 'cta']) {
    const rect = result[name]
    assert(rect.left >= -1 && rect.right <= result.viewport + 1 && rect.width >= 24 && rect.height >= 24, label + ': ' + name + ' must stay within the page and remain usable')
  }
  for (const face of result.faces) for (const target of result.targets) {
    const overlapX = Math.min(face.right, target.rect.right) - Math.max(face.left, target.rect.left)
    const overlapY = Math.min(face.bottom, target.rect.bottom) - Math.max(face.top, target.rect.top)
    assert(overlapX <= 1 || overlapY <= 1, label + ': decorative OB pixels must stay clear of central text and click targets: ' + target.text)
  }
  return result
}

async function tabTo(page, locator, label) {
  assert.equal(await locator.count(), 1, label + ' must identify one control')
  assert(await locator.isVisible(), label + ' must be visible')
  if (await locator.evaluate(element => element === document.activeElement)) await page.keyboard.press('Shift+Tab')
  for (let count = 1; count <= 100; count++) {
    await page.keyboard.press('Tab')
    if (await locator.evaluate(element => element === document.activeElement)) {
      const focus = await locator.evaluate(element => {
        const style = getComputedStyle(element), r = element.getBoundingClientRect()
        // Native focus scrolling rounds scrollY to an integer while layout
        // bounds remain fractional. Keep the same 1px tolerance as layout gates.
        return { visible: element.matches(':focus-visible'), outlineStyle: style.outlineStyle, outlineWidth: parseFloat(style.outlineWidth), outlineColor: style.outlineColor, boxShadow: style.boxShadow, rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right }, inViewport: r.top >= -1 && r.bottom <= innerHeight + 1 && r.left >= -1 && r.right <= innerWidth + 1 }
      })
      assert(focus.visible && focus.inViewport, label + ': ordinary Tab must provide visible focus in the viewport: ' + JSON.stringify(focus))
      assert((focus.outlineStyle !== 'none' && focus.outlineWidth > 0 && !['transparent', 'rgba(0, 0, 0, 0)'].includes(focus.outlineColor)) || focus.boxShadow !== 'none', label + ': keyboard focus needs a visible indicator')
      return { tabs: count, ...focus }
    }
  }
  assert.fail(label + ' must be reachable through ordinary Tab navigation')
}

async function newPage({ reducedMotion = 'no-preference', viewport = { width: 1440, height: 1000 }, lifecycle = false, rafAudit = false, touch = false } = {}) {
  // Keep default service-worker behavior: blocking workers injects a forbidden
  // navigator.serviceWorker read into the deliberately opaque App iframe.
  const context = await browser.newContext({ viewport, reducedMotion, colorScheme: null, locale: 'zh-CN', hasTouch: touch, isMobile: touch })
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url())
    const servicePath = /\/(?:api|v1|v2|oauth|auth|login|account|session|completions|responses|models|chat\/completions)(?:\/|$)/i.test(url.pathname)
    if (!['GET', 'HEAD'].includes(request.method()) || servicePath || (/^https?:$/.test(url.protocol) && url.origin !== site.origin)) {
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
  page.on('console', message => { if (message.type() === 'error') report.errors.push({ case: report.cases.at(-1)?.name, error: message.text(), source: 'console' }) })
  page.on('response', response => { if (response.status() >= 400) report.failedResponses.push({ case: report.cases.at(-1)?.name, url: response.url(), status: response.status() }) })
  page.on('requestfailed', request => report.failedRequests.push({ case: report.cases.at(-1)?.name, url: request.url(), error: request.failure()?.errorText }))
  page.on('websocket', socket => report.sockets.push({ case: report.cases.at(-1)?.name, url: socket.url() }))
  if (rafAudit || lifecycle) await page.addInitScript(() => {
    // Count real native callbacks without changing delivery, timing, or seeking.
    const nativeRequest = window.requestAnimationFrame.bind(window)
    const nativeCancel = window.cancelAnimationFrame.bind(window)
    const pending = new Set()
    let requested = 0, executed = 0
    window.requestAnimationFrame = callback => {
      let id
      id = nativeRequest(time => { pending.delete(id); executed++; callback(time) })
      pending.add(id); requested++; return id
    }
    window.cancelAnimationFrame = id => { pending.delete(id); nativeCancel(id) }
    window.__companionRafAudit = { snapshot: () => ({ requested, executed, pending: pending.size }) }
  })
  if (lifecycle) await page.addInitScript(() => {
    // Observe native lifecycle calls without altering callback delivery or time.
    const watched = new Set(['pointermove', 'pointerleave', 'resize', 'scroll', 'visibilitychange', 'storage', 'openbot:ambient-motion-preference'])
    const listeners = [], observers = []
    const nativeAdd = EventTarget.prototype.addEventListener, nativeRemove = EventTarget.prototype.removeEventListener
    const captureOf = options => typeof options === 'boolean' ? options : Boolean(options?.capture)
    EventTarget.prototype.addEventListener = function (type, callback, options) {
      if ((this === window || this === document) && watched.has(type) && !listeners.some(item => item.active && item.target === this && item.type === type && item.callback === callback && item.capture === captureOf(options))) {
        listeners.push({ target: this, type, callback, capture: captureOf(options), active: true })
      }
      return nativeAdd.call(this, type, callback, options)
    }
    EventTarget.prototype.removeEventListener = function (type, callback, options) {
      for (const item of listeners) if (item.target === this && item.type === type && item.callback === callback && item.capture === captureOf(options)) item.active = false
      return nativeRemove.call(this, type, callback, options)
    }
    const NativeObserver = window.IntersectionObserver
    window.IntersectionObserver = class extends NativeObserver {
      constructor(callback, options) { super(callback, options); this.record = { targets: new Set() }; observers.push(this.record) }
      observe(target) { this.record.targets.add(target); return super.observe(target) }
      unobserve(target) { this.record.targets.delete(target); return super.unobserve(target) }
      disconnect() { this.record.targets.clear(); return super.disconnect() }
    }
    window.__companionLifecycleAudit = {
      documentToken: crypto.randomUUID(),
      snapshot() {
        return {
          documentToken: this.documentToken,
          globals: listeners.filter(item => item.active).map(item => ({ target: item.target === window ? 'window' : 'document', type: item.type })).sort((a, b) => (a.target + a.type).localeCompare(b.target + b.type)),
          roots: observers.flatMap(item => Array.from(item.targets)).filter(target => target.matches('[data-companion-field], [data-motion-state]')).map(target => ({ companion: target.matches('[data-companion-field]'), connected: target.isConnected })),
        }
      },
    }
  })
  const response = await page.goto(base, { waitUntil: 'networkidle' })
  assert.equal(response?.status(), 200, 'The built homepage must return 200')
  await page.waitForFunction(() => Boolean(document.querySelector('#app')?.__vue_app__))
  await root(page).waitFor()
  assert.equal(await root(page).count(), 1, 'Exactly one companion field must mount')
  await page.waitForFunction(selector => ['running', 'paused', 'offscreen', 'reduced'].includes(document.querySelector(selector)?.getAttribute('data-companion-state')), hooks.root)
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
      item.lastState = await currentPage.evaluate(selector => ({ companion: document.querySelector(selector)?.dataset || null, scrollY, viewport: { width: innerWidth, height: innerHeight } }), hooks.root).catch(() => null)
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

  await runCase('The denser original OB crew visibly bobs, tilts, and blinks its enlarged black dot eyes', 'Actual exported silhouette, computed eye paint, 6.5-second blink and 1.4-second body wall-time observations', async item => {
    const page = await newPage()
    await show(page)
    item.content = await assertContent(page)
    item.blink = await observeBlink(page)
    item.bodyMotion = await observeBodies(page)
    item.image = await screenshot(page, 'crew-rest')
    assert.equal(await page.locator('.product-experience iframe').count(), 0, 'Companion browsing must not open the App preview')
  })

  await runCase('Real pointer movement produces bounded gaze and exiting returns every eye to rest', 'Actual side and diagonal-corner mouse events, rounded elliptical gaze bounds, and computed SVG matrices mapped to rendered pixels', async item => {
    const page = await newPage()
    await show(page)
    const box = await root(page).boundingBox()
    await page.mouse.move(box.x + box.width * 0.12, box.y + box.height * 0.28)
    await delay(240)
    item.left = await snapshot(page)
    await page.mouse.move(box.x + box.width * 0.88, box.y + box.height * 0.72)
    await delay(240)
    item.right = await snapshot(page)
    item.diagonals = []
    for (const [corner, horizontal, vertical] of [
      ['top-left', 0.04, 0.04], ['top-right', 0.96, 0.04],
      ['bottom-left', 0.04, 0.96], ['bottom-right', 0.96, 0.96],
    ]) {
      await page.mouse.move(box.x + box.width * horizontal, box.y + box.height * vertical)
      await delay(240)
      item.diagonals.push({ corner, eyes: await snapshot(page) })
    }
    const visible = item.right.filter(eye => eye.visible)
    assert(visible.some(eye => Math.abs(eye.x - item.left[eye.index].x) > 0.5 || Math.abs(eye.y - item.left[eye.index].y) > 0.5), 'Actual pointer movement must visibly affect pupil direction')
    for (const eye of [...item.left, ...item.right, ...item.diagonals.flatMap(corner => corner.eyes)]) {
      assert([eye.x, eye.y, eye.renderedX, eye.renderedY].every(Number.isFinite), 'Pointer gaze must never produce an invalid matrix')
      assert(Math.abs(eye.x) <= 38.1 && Math.abs(eye.y) <= 16.1, 'Gaze must remain bounded within its own OB eye counters')
      // CSS custom properties round each SVG-unit component to one decimal.
      // Rounding by at most .05 per axis adds < .0069 to a unit ellipse's
      // squared radius; .008 also accommodates serialized matrix precision.
      const normalizedRadiusSquared = (eye.x / 38) ** 2 + (eye.y / 16) ** 2
      assert(normalizedRadiusSquared <= 1.008, 'Combined diagonal gaze must stay inside the elliptical OB counter-safe bound: ' + JSON.stringify({ x: eye.x, y: eye.y, normalizedRadiusSquared }))
      assert(Math.abs(eye.renderedX) <= 3.4 && Math.abs(eye.renderedY) <= 1.9, 'Rendered gaze including static and animated tilt must stay within the original OB counters')
    }
    await page.mouse.move(2, 2)
    await delay(350)
    item.exit = await snapshot(page)
    assert(item.exit.every(eye => Math.abs(eye.x) < 0.1 && Math.abs(eye.y) < 0.1), 'Actual pointer exit must reset all gaze translations')
  })

  await runCase('Keyboard controls share the ambient preference across both illustrations and reload independently of App autoplay', 'Ordinary Tab, Enter and Space; real reloads; 1.1-second stationary observation', async item => {
    const page = await newPage()
    await show(page)
    item.previewBefore = await page.locator('.product-experience').getAttribute('data-demo-enabled')
    item.previewStorageBefore = await page.evaluate(() => localStorage.getItem('openbot-preview-auto-demo'))
    assert.equal(await toggle(page).getAttribute('aria-pressed'), 'true')
    item.pauseFocus = await tabTo(page, toggle(page), 'Companion pause control')
    await page.keyboard.press('Enter')
    await clearInteraction(page)
    await waitState(page, 'paused')
    assert.equal(await toggle(page).getAttribute('aria-pressed'), 'false')
    assert.equal(await page.locator(hooks.beltToggle).getAttribute('aria-pressed'), 'false', 'One preference must update the existing belts immediately')
    await waitState(page, 'paused', hooks.belts, 'data-motion-state')
    item.paused = await stationary(page, 'Explicit companion pause')
    assert.equal(await page.evaluate(() => localStorage.getItem('openbot-landing-ambient-motion')), 'off')
    await page.reload({ waitUntil: 'networkidle' })
    await show(page, 'paused')
    assert.equal(await toggle(page).getAttribute('aria-pressed'), 'false')
    assert.equal(await page.locator(hooks.beltToggle).getAttribute('aria-pressed'), 'false')
    item.reload = await stationary(page, 'Persisted companion pause')
    item.resumeFocus = await tabTo(page, toggle(page), 'Companion resume control')
    await page.keyboard.press('Space')
    await waitState(page, 'running')
    assert(await toggle(page).evaluate(element => element === document.activeElement), 'Space resume must retain focus on the companion control')
    item.focusedResumeBlink = await observeBlink(page)
    assert(await toggle(page).evaluate(element => element === document.activeElement), 'Actual blinking must resume while the companion control remains focused')
    await clearInteraction(page)
    assert.equal(await page.locator(hooks.beltToggle).getAttribute('aria-pressed'), 'true', 'Companion Space activation must also resume the existing belts')
    item.beltFocus = await tabTo(page, page.locator(hooks.beltToggle), 'Existing ambient control')
    await page.keyboard.press('Enter')
    await clearInteraction(page)
    assert.equal(await toggle(page).getAttribute('aria-pressed'), 'false', 'The existing belt control must also pause companions')
    item.beltResumeFocus = await tabTo(page, page.locator(hooks.beltToggle), 'Existing ambient resume control')
    await page.keyboard.press('Space')
    await clearInteraction(page)
    assert.equal(await toggle(page).getAttribute('aria-pressed'), 'true', 'The existing belt control must also update companions')
    assert.equal(await page.evaluate(() => localStorage.getItem('openbot-landing-ambient-motion')), 'on')
    await show(page)
    assert.equal(await page.locator('.product-experience').getAttribute('data-demo-enabled'), item.previewBefore)
    assert.equal(await page.evaluate(() => localStorage.getItem('openbot-preview-auto-demo')), item.previewStorageBefore, 'Ambient preference must not alter the App autoplay preference')
    await page.reload({ waitUntil: 'networkidle' })
    await show(page)
    assert.equal(await toggle(page).getAttribute('aria-pressed'), 'true', 'Explicit ambient resume must persist too')
    assert.equal(await page.locator('.product-experience iframe').count(), 0)
  })

  await runCase('Actual offscreen scrolling and explicitly simulated hidden state stop body motion, blinking and pointer gaze', 'Measured offscreen geometry, labelled document visibility simulation, actual stationary wall time', async item => {
    const page = await newPage()
    await show(page)
    await page.locator('.landing-hero h1').scrollIntoViewIfNeeded()
    await waitState(page, 'offscreen')
    item.offscreenBounds = await root(page).evaluate(element => { const r = element.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, viewport: innerHeight } })
    assert(item.offscreenBounds.bottom <= 0 || item.offscreenBounds.top >= item.offscreenBounds.viewport, 'The field must actually be outside the viewport')
    item.offscreen = await stationary(page, 'Actually offscreen field', { pointer: false })
    await show(page)
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true })
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitState(page, 'offscreen')
    item.simulatedHidden = await stationary(page, 'Simulated hidden document')
    await page.evaluate(() => { delete document.hidden; delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')) })
    await clearInteraction(page)
    await waitState(page, 'running')
  })

  await runCase('Live and fresh reduced motion keep a static readable crew and disable motion controls', 'Real media-query change plus a separate fresh reduced-motion context; actual stationary wall time', async item => {
    const page = await newPage()
    await show(page)
    // Exercise an explicit saved "on" preference, which the OS must override.
    await toggle(page).click()
    await waitState(page, 'paused')
    await toggle(page).click()
    await waitState(page, 'running')
    assert.equal(await page.evaluate(() => localStorage.getItem('openbot-landing-ambient-motion')), 'on')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await waitState(page, 'reduced')
    assert(await toggle(page).isDisabled(), 'A system reduced-motion preference must disable ambient motion control')
    assert(await page.locator(hooks.beltToggle).isDisabled(), 'A system reduced-motion preference must disable the existing belt control too')
    assert.equal(await toggle(page).getAttribute('aria-pressed'), 'false', 'Reduced motion must expose the companion effect as stopped even with saved on preference')
    assert.equal(await page.locator(hooks.beltToggle).getAttribute('aria-pressed'), 'false', 'Reduced motion must expose the belt effect as stopped even with saved on preference')
    item.live = await stationary(page, 'Live reduced-motion preference')
    item.liveContent = await assertContent(page)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await clearInteraction(page)
    await waitState(page, 'running')
    await page.context().close()
    const fresh = await newPage({ reducedMotion: 'reduce' })
    await show(fresh, 'reduced')
    assert(await toggle(fresh).isDisabled())
    assert(await fresh.locator(hooks.beltToggle).isDisabled())
    assert.equal(await toggle(fresh).getAttribute('aria-pressed'), 'false')
    assert.equal(await fresh.locator(hooks.beltToggle).getAttribute('aria-pressed'), 'false')
    item.fresh = await stationary(fresh, 'Fresh reduced-motion visit')
    item.freshContent = await assertContent(fresh)
    item.geometry = await geometry(fresh, 'Fresh reduced motion')
    await screenshot(fresh, 'fresh-reduced')
  })

  await runCase('The real prefixed guide works by keyboard and SPA remounts release observers and global listeners', 'Actual guide navigation, native lifecycle audit, detached-DOM observation and real client remount', async item => {
    const page = await newPage({ lifecycle: true })
    await show(page)
    const expectedGuide = new URL('guide/quickstart.html', base).href
    assert.equal(await guide(page).getAttribute('href'), new URL(expectedGuide).pathname, 'The guide CTA must retain the real deployment prefix')
    item.focus = await tabTo(page, guide(page), 'Companion getting-started guide')
    await page.waitForFunction(selector => document.querySelector(selector)?.getAttribute('data-companion-focused') === 'true', hooks.root)
    item.guideFocused = await stationary(page, 'Focused getting-started guide', { pointer: false })
    item.before = await page.evaluate(() => {
      const node = document.querySelector('[data-companion-field]')
      window.__detachedCompanionAudit = { node, mutations: 0 }
      window.__detachedCompanionAudit.observer = new MutationObserver(records => { window.__detachedCompanionAudit.mutations += records.length })
      window.__detachedCompanionAudit.observer.observe(node, { subtree: true, attributes: true })
      return window.__companionLifecycleAudit.snapshot()
    })
    await page.keyboard.press('Enter')
    await page.waitForURL(expectedGuide)
    await page.locator('.VPDoc h1').waitFor()
    assert.equal(await root(page).count(), 0)
    await delay(350)
    item.documentation = await page.evaluate(() => ({
      ...window.__companionLifecycleAudit.snapshot(),
      detachedMutations: window.__detachedCompanionAudit.mutations,
      detachedRunningAnimations: window.__detachedCompanionAudit.node.getAnimations({ subtree: true }).filter(animation => animation.playState === 'running').length,
      detachedBrainActive: window.__detachedCompanionAudit.node.getAttribute('data-companion-brain-active'),
      detachedSelected: window.__detachedCompanionAudit.node.getAttribute('data-companion-selected-ids'),
      detachedLines: window.__detachedCompanionAudit.node.querySelectorAll('[data-companion-link-to]').length,
      detachedRings: window.__detachedCompanionAudit.node.querySelectorAll('[data-companion-ripple]').length,
    }))
    assert(item.documentation.detachedBrainActive !== 'true' && !item.documentation.detachedSelected && item.documentation.detachedLines === 0 && item.documentation.detachedRings === 0, 'Unmounted graph and ripple layers must be cleared')
    assert.equal(item.documentation.detachedRunningAnimations, 0, 'Unmounted companion bodies and eyes must not keep running CSS animations')
    assert.equal(item.documentation.documentToken, item.before.documentToken, 'The real guide must perform same-document SPA navigation so cleanup is exercised')
    assert.deepEqual(item.documentation.roots, [], 'No departed ambient root may remain registered with an IntersectionObserver')
    assert(item.documentation.globals.length < item.before.globals.length, 'Unmount must release ambient global listeners')
    await delay(4800)
    item.afterQuietPeriod = await page.evaluate(() => ({ mutations: window.__detachedCompanionAudit.mutations, connected: window.__detachedCompanionAudit.node.isConnected, raf: window.__companionRafAudit.snapshot() }))
    assert.equal(item.afterQuietPeriod.raf.pending, 0, 'Static documentation must not retain the departed interaction RAF')
    assert(!item.afterQuietPeriod.connected)
    assert.equal(item.afterQuietPeriod.mutations, item.documentation.detachedMutations, 'Detached companion art must not keep blinking or reacting after unmount')
    const homeLink = page.locator('.VPNavBarMenu a[href=' + JSON.stringify(new URL(base).pathname) + ']')
    assert.equal(await homeLink.count(), 1)
    await homeLink.click()
    await page.waitForURL(base)
    await root(page).waitFor()
    await show(page)
    item.remount = await page.evaluate(() => window.__companionLifecycleAudit.snapshot())
    assert.equal(item.remount.documentToken, item.before.documentToken)
    assert.deepEqual(item.remount.globals, item.before.globals, 'A real remount must not accumulate ambient global listeners')
    assert.equal(item.remount.roots.filter(item => item.companion).length, 1, 'Only the new companion root may be observed after remount')
    assert(item.remount.roots.every(item => item.connected), 'No stale disconnected root may remain observed')
    item.remountedBlink = await observeBlink(page)
  })

  await runCase('Narrow, tablet and desktop light and dark layouts keep the crew clear of text and clickable controls', 'Fresh 390/768/1440 CSS-pixel viewports, actual 4.6-second full body-cycle clearance, hit testing and unchanged-animation screenshots', async item => {
    item.layouts = []
    for (const width of [390, 768, 1440]) {
      const page = await newPage({ viewport: { width, height: 1000 } })
      const theme = page.locator('.landing-header .VPSwitchAppearance')
      if (await page.locator('html').evaluate(element => element.classList.contains('dark'))) await theme.click()
      await page.waitForFunction(() => !document.documentElement.classList.contains('dark'))
      for (const mode of ['light', 'dark']) {
        if (mode === 'dark') {
          await theme.click()
          await page.waitForFunction(() => document.documentElement.classList.contains('dark'))
        }
        await show(page)
        const content = await assertContent(page)
        const visible = content.obFaces.filter(face => face.visible).length + content.castFaces.filter(face => face.visible).length
        const expected = width <= 640
          ? { total: 26, cast: 10, ob: 16 }
          : width <= 900 ? { total: 40, cast: 20, ob: 20 } : { total: 52, cast: 20, ob: 32 }
        assert.equal(visible, expected.total, 'Responsive face count must match actual painted layout')
        assert.equal(content.castFaces.filter(face => face.visible).length, expected.cast, width + 'px must show its documented character-library companions')
        assert.equal(content.obFaces.filter(face => face.visible).length, expected.ob, width + 'px must show its documented OB marks')
        const bodyCycle = []
        const cycleStarted = Date.now()
        while (Date.now() - cycleStarted < 4600) {
          bodyCycle.push({ wallMs: Date.now() - cycleStarted, geometry: await geometry(page, mode + ' ' + width) })
          await delay(300)
        }
        item.layouts.push({ width, mode, visible: expected.total, geometry: bodyCycle[0].geometry, bodyCycleElapsedMs: Date.now() - cycleStarted, bodyCycle, image: await screenshot(page, mode + '-' + width) })
      }
      await page.context().close()
      currentPage = undefined
    }
  })

  await runCase('The Brain cursor connects actual nearest visible Bots, follows their drift, and restores native interaction with finite ripples', 'Real fine-pointer input, current SVG endpoints and distances, documented hysteresis, bounded live ripple lifetime, native RAF accounting and emulated touch scroll', async item => {
    const page = await newPage({ rafAudit: true })
    item.neighborhoods = []
    for (const width of [1440, 768, 390]) {
      await page.setViewportSize({ width, height: 1000 })
      await show(page)
      const samples = await graphPoints(page)
      for (const point of samples.points) {
        await page.mouse.move(2, 2)
        await delay(80)
        const box = await root(page).boundingBox()
        await page.mouse.move(box.x + point.x, box.y + point.y)
        await delay(120)
        const initial = await brainState(page)
        assertGraph(initial, point, 'Initial nearest neighborhood ' + width)
        assert.deepEqual([...initial.selected].sort(), [...point.expected].sort(), 'Fresh activation must connect the actual closest eligible visible nodes, not arbitrary IDs')
        const initialSet = [...initial.selected].sort()
        await delay(520)
        const following = await brainState(page)
        assertGraph(following, point, 'Stationary Brain follows bobbing nodes ' + width)
        assert.deepEqual([...following.selected].sort(), initialSet, 'Well-separated nearest nodes must not churn while the pointer rests')
        assert(following.raf.executed > initial.raf.executed, 'The active local graph may request frames to follow real body drift')
        item.neighborhoods.push({ width, point, initial, following, geometry: await geometry(page, 'Active nearest graph ' + width) })
      }
    }
    await page.setViewportSize({ width: 1440, height: 1000 })
    await show(page)
    const { points } = await graphPoints(page)
    const box = await root(page).boundingBox()
    item.rippleSamples = []
    for (let index = 0; index < 12; index++) {
      const point = points[index % points.length]
      await page.mouse.move(box.x + point.x, box.y + point.y)
      await delay(110)
      const state = await brainState(page)
      assert(state.ripples.length <= 6, 'Painted ripple nodes must be capped even during repeated movement')
      for (const ring of state.ripples) {
        assert(ring.runningAnimations > 0, 'A ripple must be an actual finite visual animation')
        const durations = ring.animationDuration.split(',').map(v => v.trim().endsWith('ms') ? parseFloat(v) / 1000 : parseFloat(v))
        assert(durations.every(seconds => seconds > 0 && seconds <= 1.2), 'Water feedback must not create an endless animation')
        assert.equal(ring.pointerEvents, 'none', 'Ripple paint cannot intercept input')
      }
      item.rippleSamples.push({ time: Date.now(), count: state.ripples.length, ripples: state.ripples })
    }
    assert(item.rippleSamples.some(sample => sample.count > 0), 'Real background movement must produce visible water feedback')
    await delay(1300)
    item.expiredRipples = await brainState(page)
    assert.equal(item.expiredRipples.ripples.length, 0, 'Ripples must disappear after their actual finite lifetime even while the Brain remains active')
    item.graphImage = await screenshot(page, 'brain-nearest-links')
    await page.mouse.move(2, 2)
    item.exited = await assertBrainCleared(page, 'Pointer exit', { audit: true })

    const activate = async () => {
      await clearInteraction(page)
      const { points: samples } = await graphPoints(page), point = samples[0], b = await root(page).boundingBox()
      await page.mouse.move(b.x + point.x, b.y + point.y)
      await page.waitForFunction(selector => document.querySelector(selector)?.getAttribute('data-companion-brain-active') === 'true', hooks.root)
      return point
    }
    await activate()
    const paragraph = root(page).locator(hooks.copy).locator('p').first()
    await paragraph.hover()
    item.textHover = await assertBrainCleared(page, 'Readable text hover', { audit: true })
    assert.notEqual(await paragraph.evaluate(e => getComputedStyle(e).cursor), 'none', 'Text must retain a native cursor')
    await activate()
    await toggle(page).hover()
    item.controlHover = await assertBrainCleared(page, 'Pause control hover', { audit: true })
    await toggle(page).click()
    await waitState(page, 'paused')
    item.paused = await assertBrainCleared(page, 'Explicit shared pause', { audit: true })
    await toggle(page).click()
    await clearInteraction(page)
    await waitState(page, 'running')
    await activate()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await waitState(page, 'reduced')
    item.reduced = await assertBrainCleared(page, 'Reduced motion overrides active graph', { audit: true })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await show(page)
    await activate()
    await page.locator('.landing-hero h1').scrollIntoViewIfNeeded()
    await waitState(page, 'offscreen')
    item.offscreen = await assertBrainCleared(page, 'Real offscreen graph', { audit: true })
    await show(page)
    await activate()
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true })
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitState(page, 'offscreen')
    item.simulatedHidden = await assertBrainCleared(page, 'Explicitly simulated hidden graph', { audit: true })
    await page.evaluate(() => { delete document.hidden; delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')) })
    await show(page)
    await activate()
    await guide(page).hover()
    item.guideHover = await assertBrainCleared(page, 'Real guide hover', { audit: true })
    assert.equal(await guide(page).evaluate(e => getComputedStyle(e).cursor), 'pointer', 'The real action must retain its native clickable pointer')
    await guide(page).click()
    await page.waitForURL(new URL('guide/quickstart.html', base).href)
    await page.locator('.VPDoc h1').waitFor()
    item.guideDestination = page.url()
    await page.context().close()

    const touch = await newPage({ touch: true, viewport: { width: 390, height: 1000 }, rafAudit: true })
    await show(touch)
    const touchPoint = (await graphPoints(touch)).points[0], touchBox = await root(touch).boundingBox()
    await touch.touchscreen.tap(touchBox.x + touchPoint.x, touchBox.y + touchPoint.y)
    await delay(100)
    item.touchTap = await brainState(touch)
    assert(!item.touchTap.finePointer && !item.touchTap.active && item.touchTap.lines.length === 0, 'Emulated coarse touch must keep the native pointer model and cannot select a mouse Brain graph')
    assert(item.touchTap.ripples.length <= 6)
    await delay(1300)
    item.touchSettled = await assertBrainCleared(touch, 'Touch feedback settled', { audit: true })
    assert.notEqual(await root(touch).evaluate(e => getComputedStyle(e).touchAction), 'none', 'The decorative field must not disable native touch scrolling')
    const client = await touch.context().newCDPSession(touch)
    const b = await root(touch).boundingBox(), x = b.x + 28, y = Math.min(b.y + b.height * 0.7, 780)
    const beforeScroll = await touch.evaluate(() => scrollY)
    await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    for (let step = 1; step <= 6; step++) {
      await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - step * 20 }] })
      await delay(35)
    }
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await delay(450)
    const afterScroll = await touch.evaluate(() => scrollY)
    assert(afterScroll > beforeScroll + 30, 'A real Chromium-emulated touch drag must still scroll the page')
    item.touchScroll = { method: 'Chromium CDP trusted touch sequence, not a physical phone', beforeScroll, afterScroll }
    await client.detach()
  })

  await runCase('Cast companions grow a little hand and wave toward a nearby pointer, capped and fully retractable', 'Real fine-pointer approaches from both sides of named lineup members, live wave animation, cap of three simultaneous greetings, retract on exit/pause/reduce and no touch greeting', async item => {
    const page = await newPage({ rafAudit: true })
    await show(page)
    const box = await root(page).boundingBox()
    const pickCast = sideRatio => root(page).evaluate((field, ratio) => {
      const fieldBox = field.getBoundingClientRect()
      const face = Array.from(field.querySelectorAll('[data-companion-kind="character"]')).find(node => {
        const r = node.getBoundingClientRect()
        return r.width > 40 && (r.top + r.height / 2 - fieldBox.top) > fieldBox.height * 0.6 && (r.left + r.width / 2 - fieldBox.left) < fieldBox.width * ratio
      })
      if (!face) throw new Error('No addressable cast companion painted on this side')
      const r = face.getBoundingClientRect()
      return { id: face.getAttribute('data-face-id'), x: r.left + r.width / 2 - fieldBox.left, y: r.top + r.height / 2 - fieldBox.top, half: r.width / 2 }
    }, sideRatio)

    const greetState = () => root(page).evaluate(element => ({
      ids: (element.getAttribute('data-companion-greeting-ids') || '').split(',').filter(Boolean),
      hands: Array.from(element.querySelectorAll('[data-companion-kind="character"]')).filter(face => face.classList.contains('is-greeting')).map(face => {
        const hand = face.querySelector('[data-companion-hand]')
        const palm = hand.querySelector('.companion-hand-palm')
        const style = getComputedStyle(hand)
        const faceBox = face.getBoundingClientRect()
        const handBox = hand.getBoundingClientRect()
        return {
          id: face.getAttribute('data-face-id'),
          side: face.style.getPropertyValue('--hand-side').trim(),
          opacity: parseFloat(style.opacity),
          pointerEvents: style.pointerEvents,
          matrix: new DOMMatrixReadOnly(style.transform === 'none' ? undefined : style.transform),
          waveName: getComputedStyle(palm).animationName,
          waveRunning: palm.getAnimations().some(animation => animation.playState === 'running'),
          // Geometry of the hand against its own companion, in face-box units:
          // rootX is where the arm root meets the body, rootY how low it sits,
          // topRatio where the fingertips reach and rightRatio how far the hand
          // leaves the body. A hand left floating between two companions shows
          // up as a large rightRatio and a topRatio near zero.
          rootX: Number((((handBox.left + handBox.width / 2) - faceBox.left) / faceBox.width).toFixed(3)),
          rootY: Number(((handBox.bottom - faceBox.top) / faceBox.height).toFixed(3)),
          topRatio: Number(((handBox.top - faceBox.top) / faceBox.height).toFixed(3)),
          rightRatio: Number(((handBox.right - faceBox.left) / faceBox.width).toFixed(3)),
        }
      }),
    }))

    await page.mouse.move(2, 2)
    await delay(80)
    const left = await pickCast(0.55)
    await page.mouse.move(box.x + left.x - left.half - 6, box.y + left.y)
    await page.waitForFunction(() => (document.querySelector('[data-companion-field]')?.getAttribute('data-companion-greeting-ids') || '').length > 0)
    // The hand grows through a short spring transition; assert the settled pose.
    // Scale is signed: a mirrored palm settles at -1, so compare the magnitude.
    await page.waitForFunction(() => {
      const hand = document.querySelector('[data-companion-kind="character"].is-greeting [data-companion-hand]')
      if (!hand) return false
      const matrix = new DOMMatrixReadOnly(getComputedStyle(hand).transform === 'none' ? undefined : getComputedStyle(hand).transform)
      return getComputedStyle(hand).opacity === '1' && Math.abs(matrix.a) > 0.85
    })
    const leftGreeting = await greetState()
    assert(leftGreeting.ids.length > 0 && leftGreeting.ids.length <= 3, 'Only a small welcome party may wave at once')
    assert(leftGreeting.ids.includes(left.id), 'Approaching a cast member must greet that member')
    assert(leftGreeting.hands.length === leftGreeting.ids.length, 'Every greeted companion must be waving')
    for (const hand of leftGreeting.hands) {
      assert(hand.opacity === 1 && Math.abs(hand.matrix.a) > 0.85, 'A greeting hand must be grown to full size')
      assert(hand.pointerEvents === 'none', 'The waving hand cannot intercept input')
      assert(hand.waveName === 'companion-hand-wave' && hand.waveRunning, 'The grown hand must actually wave while the pointer stays')
      // The hand must belong to its companion instead of floating in the gap
      // between two of them.
      assert(hand.rootX >= 0.05 && hand.rootX <= 0.95, `The arm root must meet the body (rootX ${hand.rootX})`)
      assert(hand.rootY >= 0.78 && hand.rootY <= 1.02, `The arm root must sit on the lower body (rootY ${hand.rootY})`)
      assert(hand.topRatio >= 0.12, `The fingertips must stay below the top of the head (topRatio ${hand.topRatio})`)
      assert(hand.rightRatio <= 1.3, `The hand must stay on its own companion (rightRatio ${hand.rightRatio})`)
      assert((hand.side === '1') === (hand.rootX > 0.5), `The hand must sit on the side the pointer approaches (side ${hand.side}, rootX ${hand.rootX})`)
      // Real mirroring: the same artwork flipped for the near side, so both
      // sides never wave with the identical right hand.
      assert(Math.sign(hand.matrix.a) === Number(hand.side), `Hand side ${hand.side} must mirror the palm (scaleX ${hand.matrix.a})`)
      if (hand.id === left.id) assert.equal(hand.side, '-1', 'A pointer on the left must be greeted by the near-side hand')
    }
    await delay(700)
    const stillWaving = await greetState()
    assert(stillWaving.hands.every(hand => hand.waveRunning), 'The welcome wave must continue while the pointer stays nearby')

    const right = await pickCast(1.2)
    await page.mouse.move(box.x + right.x + right.half + 6, box.y + right.y)
    await delay(220)
    const rightGreeting = await greetState()
    assert(rightGreeting.ids.length <= 3, 'The welcome party stays capped however the pointer moves')
    const rightHand = rightGreeting.hands.find(hand => hand.id === right.id)
    assert(rightHand && rightHand.side === '1', 'A pointer on the right must flip the hand to the near side')
    assert(rightHand && rightHand.rootX > 0.5, `The flipped hand must still meet its own body (rootX ${rightHand?.rootX})`)
    assert(rightHand && rightHand.matrix.a > 0.85, 'The right-side hand must not reuse the mirrored palm')

    await page.mouse.move(2, 2)
    await assertBrainCleared(page, 'Hand retract on pointer exit', { audit: true })

    const leftAgain = await pickCast(0.55)
    await page.mouse.move(box.x + leftAgain.x - leftAgain.half - 6, box.y + leftAgain.y)
    await page.waitForFunction(() => (document.querySelector('[data-companion-field]')?.getAttribute('data-companion-greeting-ids') || '').length > 0)
    // Clicking the shared control scrolls away from the field, so the companion
    // goes offscreen; assert the belt state, then return before checking hands.
    await page.locator(hooks.beltToggle).click()
    await page.waitForFunction(() => document.querySelector('[data-motion-state]')?.getAttribute('data-motion-state') === 'paused')
    await show(page, 'paused')
    assert.equal((await greetState()).ids.length, 0, 'Explicit shared pause must end every greeting')
    await page.locator(hooks.beltToggle).click()
    await show(page, 'running')

    await page.mouse.move(box.x + leftAgain.x - leftAgain.half - 6, box.y + leftAgain.y)
    await page.waitForFunction(() => (document.querySelector('[data-companion-field]')?.getAttribute('data-companion-greeting-ids') || '').length > 0)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await waitState(page, 'reduced')
    assert.equal((await greetState()).ids.length, 0, 'Reduced motion must retract every hand')
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await show(page)

    const touch = await newPage({ touch: true, viewport: { width: 390, height: 1000 } })
    await show(touch)
    const touchBox = await root(touch).boundingBox()
    await touch.touchscreen.tap(touchBox.x + touchBox.width * 0.3, touchBox.y + touchBox.height * 0.8)
    await delay(260)
    assert.equal((await root(touch).evaluate(element => element.getAttribute('data-companion-greeting-ids') || '')), '', 'Coarse touch must not grow greeting hands')
    await touch.context().close()
  })

  await runCase('Companion browsing has zero errors, failed assets, service, write or socket attempts', 'Strict aggregate network and browser-error audit across all fresh contexts', async item => {
    assert.deepEqual(report.errors, [], 'No browser errors, including opaque App-frame errors')
    assert.deepEqual(report.failedResponses, [], 'No failed static resource responses')
    assert.deepEqual(report.failedRequests, [], 'No failed requests, including blocked attempts')
    assert.deepEqual(report.forbiddenRequests, [], 'No API/model/account, external or write attempts')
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
  writeFileSync(join(evidence, 'companion-field-verification.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ ok: report.ok, checks: report.checks.length, failures: report.cases.filter(item => !item.ok).map(item => ({ name: item.name, error: item.error })), error: report.error, evidence }, null, 2))
}
