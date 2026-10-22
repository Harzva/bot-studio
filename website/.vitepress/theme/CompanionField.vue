<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { withBase } from 'vitepress'
import { useAmbientMotion } from './useAmbientMotion'

declare const __OPENBOT_COMPANION_MARK__: string
declare const __OPENBOT_PRODUCE_AVATARS__: Record<string, string>
declare const __OPENBOT_PRODUCE_CSS__: string
const companionMark = __OPENBOT_COMPANION_MARK__
const produceAvatars = __OPENBOT_PRODUCE_AVATARS__
// The app character cast ships one shared stylesheet; avatars render inline
// without per-instance copies.
const produceStyle = `<style>${__OPENBOT_PRODUCE_CSS__}</style>`

defineProps<{
  startHref: string
}>()

type FaceKind = 'ob' | 'character'
type CompanionFace = {
  id: number
  kind: FaceKind
  character?: string
  x: number
  y: number
  size: number
  color?: string
  angle?: number
  shadow?: boolean
  mobile: boolean
  tablet: boolean
}

const lineup = [
  { id: 1, character: 'garlic', x: 47, y: 90, size: 72, shadow: true, mobile: true },
  { id: 2, character: 'strawberry', x: 8, y: 88, size: 62, shadow: true, mobile: true },
  { id: 3, character: 'peach', x: 17, y: 91, size: 58, shadow: true },
  { id: 4, character: 'banana', x: 27, y: 89, size: 64, shadow: true, mobile: true },
  { id: 5, character: 'carrot', x: 37, y: 91, size: 60, shadow: true },
  { id: 6, character: 'pumpkin', x: 58, y: 91, size: 66, shadow: true, mobile: true },
  { id: 7, character: 'watermelon', x: 68, y: 89, size: 62, shadow: true, mobile: true },
  { id: 8, character: 'broccoli', x: 78, y: 91, size: 60, shadow: true },
  { id: 9, character: 'jelly', x: 88, y: 89, size: 64, shadow: true, mobile: true },
  { id: 10, character: 'ink', x: 95.5, y: 91, size: 54, shadow: true },
]

const castFloaters = [
  { id: 11, character: 'cloud', x: 5, y: 14, size: 64, mobile: true },
  { id: 12, character: 'bolt', x: 14, y: 27, size: 50 },
  { id: 13, character: 'lemon', x: 26, y: 9, size: 54, mobile: true },
  { id: 14, character: 'blueberry', x: 37, y: 18, size: 46 },
  { id: 15, character: 'pear', x: 49, y: 7, size: 52 },
  { id: 16, character: 'pineapple', x: 62, y: 9, size: 56, mobile: true },
  { id: 17, character: 'eggplant', x: 74, y: 17, size: 52 },
  { id: 18, character: 'chili', x: 85, y: 9, size: 54, mobile: true },
  { id: 19, character: 'mushroom', x: 94, y: 22, size: 52 },
  { id: 20, character: 'peas', x: 95.5, y: 40, size: 48 },
]

const obPalette = ['#2875FF', '#99CD45', '#FF6068', '#49CFD6', '#A38AF7', '#FFCE48', '#9664F5', '#6C9BEF', '#FF953E', '#F65B8B', '#8EB84B', '#54BFF3', '#FF8277', '#FFD324', '#B8DD39', '#FF535C', '#42DEBE']

const obMarks: CompanionFace[] = [
  { id: 21, kind: 'ob', x: 20, y: 5, size: 44, color: '#FFCE48', angle: -5, mobile: true },
  { id: 22, kind: 'ob', x: 33, y: 6, size: 40, color: '#6C9BEF', angle: 4, mobile: true },
  { id: 23, kind: 'ob', x: 45, y: 5, size: 46, color: '#FF953E', angle: -4, mobile: true },
  { id: 24, kind: 'ob', x: 57, y: 5, size: 42, color: '#49CFD6', angle: 5, mobile: true },
  { id: 25, kind: 'ob', x: 69, y: 6, size: 40, color: '#F65B8B', angle: -6, mobile: true },
  { id: 26, kind: 'ob', x: 80, y: 5, size: 44, color: '#99CD45', angle: 4, mobile: true },
  { id: 27, kind: 'ob', x: 12, y: 27, size: 44, color: '#A38AF7', angle: 5 },
  { id: 28, kind: 'ob', x: 31, y: 24, size: 42, color: '#42DEBE', angle: -4, mobile: true },
  { id: 29, kind: 'ob', x: 44, y: 23, size: 44, color: '#FF535C', angle: 4, mobile: true },
  { id: 30, kind: 'ob', x: 57, y: 25, size: 42, color: '#54BFF3', angle: -5, mobile: true },
  { id: 31, kind: 'ob', x: 70, y: 24, size: 44, color: '#FFD324', angle: 5, mobile: true },
  { id: 32, kind: 'ob', x: 88, y: 27, size: 40, color: '#8EB84B', angle: -4, mobile: true },
  { id: 33, kind: 'ob', x: 4, y: 42, size: 46, color: '#54BFF3', angle: -5, mobile: true },
  { id: 34, kind: 'ob', x: 96, y: 44, size: 44, color: '#FF6068', angle: 5, mobile: true },
  { id: 35, kind: 'ob', x: 6, y: 58, size: 48, color: '#FFD324', angle: 4, mobile: true },
  { id: 36, kind: 'ob', x: 94, y: 60, size: 46, color: '#49CFD6', angle: -5, mobile: true },
  { id: 37, kind: 'ob', x: 4, y: 72, size: 44, color: '#9664F5', angle: 5 },
  { id: 38, kind: 'ob', x: 12, y: 78, size: 44, color: '#FF6068', angle: -4, mobile: true },
  { id: 39, kind: 'ob', x: 24, y: 79, size: 42, color: '#6C9BEF', angle: 4, tablet: true },
  { id: 40, kind: 'ob', x: 36, y: 77, size: 46, color: '#B8DD39', angle: -5, tablet: true },
  { id: 41, kind: 'ob', x: 48, y: 81, size: 40, color: '#FF953E', angle: 4, tablet: true },
  { id: 42, kind: 'ob', x: 60, y: 77, size: 44, color: '#FF535C', angle: -4, tablet: true },
  { id: 43, kind: 'ob', x: 72, y: 79, size: 42, color: '#54BFF3', angle: 5, tablet: true },
  { id: 44, kind: 'ob', x: 84, y: 77, size: 44, color: '#A38AF7', angle: -5, tablet: true },
  { id: 45, kind: 'ob', x: 93, y: 79, size: 40, color: '#42DEBE', angle: 4, tablet: true },
  { id: 46, kind: 'ob', x: 16, y: 52, size: 44, color: '#FFCE48', angle: -4, tablet: true },
  { id: 47, kind: 'ob', x: 84, y: 52, size: 42, color: '#99CD45', angle: 4, tablet: true },
  { id: 48, kind: 'ob', x: 10, y: 34, size: 40, color: '#F65B8B', angle: 4 },
  { id: 49, kind: 'ob', x: 90, y: 34, size: 40, color: '#6C9BEF', angle: -4 },
  { id: 50, kind: 'ob', x: 22, y: 68, size: 40, color: '#9664F5', angle: -4, tablet: true },
  { id: 51, kind: 'ob', x: 78, y: 68, size: 40, color: '#FFD324', angle: 4, tablet: true },
  { id: 52, kind: 'ob', x: 66, y: 74, size: 40, color: '#8EB84B', angle: -4, tablet: true },
].map((mark, index) => ({ ...mark, color: mark.color ?? obPalette[index % obPalette.length] }))

const faces: CompanionFace[] = [
  ...lineup.map(face => ({ ...face, kind: 'character' as const, angle: 0 })),
  ...castFloaters.map(face => ({ ...face, kind: 'character' as const, angle: 0 })),
  ...obMarks,
]

const { rootElement, motionState, motionEnabled, systemReduced, toggleMotion } = useAmbientMotion()
const focused = ref(false)
const canMove = computed(() => motionState.value === 'running' && !focused.value)
type BrainLink = { id: number; x: number; y: number }
type VisibleFace = { id: number; index: number; element: HTMLElement; x: number; y: number; distance: number }
type TouchTap = { pointerId: number; startX: number; startY: number }
const brainActive = ref(false)
const brainPosition = ref({ x: 0, y: 0 })
const brainLinks = ref<BrainLink[]>([])
const brainViewBox = ref('0 0 1 1')
const neighborRadius = ref(190)
const selectedFaceIds = ref('')
const greetingIds = ref('')
const brainAvatarSrc = withBase('/experience/avatars/brain.svg')

const BLINK_DURATION_MS = 380
const BRAIN_CURSOR_SIZE = 46
const BRAIN_NEIGHBOR_LIMIT = 3
const GREET_NEIGHBOR_LIMIT = 3
const BRAIN_HYSTERESIS_RADIUS = 1.12
const BRAIN_REPLACEMENT_RATIO = 0.82
const COPY_LINK_GUARD = 18
const RIPPLE_EXTENT = 31
const RIPPLE_LIMIT = 6
const RIPPLE_MIN_DISTANCE = 24
const RIPPLE_THROTTLE_MS = 100
const TAP_SLOP = 8
let nextBlinkTimer: number | undefined
let blinkEndTimer: number | undefined
let doubleBlinkTimer: number | undefined
let currentBlink: HTMLElement | null = null
let gazeFrame = 0
let pointerPosition: { x: number; y: number } | null = null
let brainFrame = 0
let latestBrainPointer: { clientX: number; clientY: number } | null = null
let brainSelectionDirty = false
let selectedFaceElements = new Map<number, HTMLElement>()
let selectedFaceOrder: number[] = []
let greetingSideById = new Map<number, number>()
let touchTap: TouchTap | null = null
let lastRipplePoint: { x: number; y: number } | null = null
let lastRippleAt = 0
let resizeObserver: ResizeObserver | undefined
const rippleElements = new Set<HTMLElement>()
const rippleTimers = new Map<HTMLElement, number>()
// Transforms on these SVG circles use the mark's 1050-unit viewBox. This
// elliptical gaze limit keeps diagonal pupil motion inside the smallest B counter.
const GAZE_X_LIMIT = 38
const GAZE_Y_LIMIT = 16

function fieldFaces() {
  return rootElement.value?.querySelectorAll<HTMLElement>('[data-companion-face]') ?? []
}

function clearBlinkTimers() {
  if (nextBlinkTimer !== undefined) window.clearTimeout(nextBlinkTimer)
  if (blinkEndTimer !== undefined) window.clearTimeout(blinkEndTimer)
  if (doubleBlinkTimer !== undefined) window.clearTimeout(doubleBlinkTimer)
  nextBlinkTimer = undefined
  blinkEndTimer = undefined
  doubleBlinkTimer = undefined
  if (currentBlink) currentBlink.classList.remove('is-blinking')
  currentBlink = null
}

function clearGaze() {
  pointerPosition = null
  if (gazeFrame) window.cancelAnimationFrame(gazeFrame)
  gazeFrame = 0
  fieldFaces().forEach(face => {
    face.style.setProperty('--companion-gaze-x', '0px')
    face.style.setProperty('--companion-gaze-y', '0px')
  })
}

function randomFace(): HTMLElement | undefined {
  // The scheduled wink only paints on OB eyes; cast characters blink through
  // their own character-library animation instead.
  const list = Array.from(fieldFaces()).filter(face => {
    if (face.dataset.companionKind !== 'ob') return false
    const bounds = face.getBoundingClientRect()
    return face.getClientRects().length > 0 && bounds.width > 0 && bounds.height > 0
  })
  if (list.length < 2) return list[0]
  const choices = list.filter(face => face !== currentBlink)
  return choices[Math.floor(Math.random() * choices.length)]
}

function scheduleBlink(delay = 2200 + Math.random() * 1100) {
  if (!canMove.value) return
  nextBlinkTimer = window.setTimeout(() => {
    nextBlinkTimer = undefined
    const face = randomFace()
    if (!face || !canMove.value) {
      scheduleBlink()
      return
    }
    currentBlink = face
    face.classList.add('is-blinking')
    blinkEndTimer = window.setTimeout(() => {
      blinkEndTimer = undefined
      face.classList.remove('is-blinking')
      currentBlink = null
      if (!canMove.value) return
      if (Math.random() < 0.1) {
        doubleBlinkTimer = window.setTimeout(() => {
          doubleBlinkTimer = undefined
          if (!canMove.value) return scheduleBlink()
          currentBlink = face
          face.classList.add('is-blinking')
          blinkEndTimer = window.setTimeout(() => {
            blinkEndTimer = undefined
            face.classList.remove('is-blinking')
            currentBlink = null
            scheduleBlink()
          }, BLINK_DURATION_MS)
        }, 170)
      } else {
        scheduleBlink()
      }
    }, BLINK_DURATION_MS)
  }, delay)
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value))
}

function brainRadiusFor(width: number) {
  if (width <= 640) return 108
  if (width <= 900) return 145
  return 190
}

function greetRadiusFor(width: number) {
  if (width <= 640) return 120
  if (width <= 900) return 160
  return 210
}

function elementUsesNativeCursor(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest('h2, p, a, button, input, textarea, select, [contenteditable="true"], [role="button"]'))
}

function hasTextSelection() {
  return Boolean(window.getSelection()?.isCollapsed === false)
}

function localRect(element: Element, rootRect: DOMRect, padding = 0) {
  const rect = element.getBoundingClientRect()
  return {
    left: rect.left - rootRect.left - padding,
    top: rect.top - rootRect.top - padding,
    right: rect.right - rootRect.left + padding,
    bottom: rect.bottom - rootRect.top + padding,
  }
}

function copyInkRects(root: HTMLElement, rootRect: DOMRect, padding: number) {
  return Array.from(root.querySelectorAll('[data-companion-copy] h2, [data-companion-copy] p, [data-companion-copy] a, [data-companion-copy] button, [data-companion-copy] input, [data-companion-copy] textarea, [data-companion-copy] select, [data-companion-copy] [contenteditable="true"], [data-companion-copy] [role="button"]'))
    .filter(element => element.getClientRects().length > 0)
    .map(element => localRect(element, rootRect, padding))
}

function rectsOverlap(a: { left: number; top: number; right: number; bottom: number }, b: { left: number; top: number; right: number; bottom: number }) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}

function segmentIntersectsRect(x1: number, y1: number, x2: number, y2: number, rect: { left: number; top: number; right: number; bottom: number }) {
  const dx = x2 - x1
  const dy = y2 - y1
  let lower = 0
  let upper = 1
  const p = [-dx, dx, -dy, dy]
  const q = [x1 - rect.left, rect.right - x1, y1 - rect.top, rect.bottom - y1]
  for (let index = 0; index < 4; index += 1) {
    if (p[index] === 0) {
      if (q[index] < 0) return false
      continue
    }
    const ratio = q[index] / p[index]
    if (p[index] < 0) lower = Math.max(lower, ratio)
    else upper = Math.min(upper, ratio)
    if (lower > upper) return false
  }
  return true
}

function cursorWouldCoverCopy(root: HTMLElement, rootRect: DOMRect, x: number, y: number) {
  const cursorRect = {
    left: x - BRAIN_CURSOR_SIZE / 2,
    top: y - BRAIN_CURSOR_SIZE / 2,
    right: x + BRAIN_CURSOR_SIZE / 2,
    bottom: y + BRAIN_CURSOR_SIZE / 2,
  }
  const copy = root.querySelector('[data-companion-copy]')
  if (!copy) return false
  return Array.from(copy.querySelectorAll('h2, p, a, button, input, textarea, select, [contenteditable="true"], [role="button"]'))
    .some(element => rectsOverlap(cursorRect, localRect(element, rootRect, 4)))
}

function visibleFaces(rootRect: DOMRect): VisibleFace[] {
  return Array.from(fieldFaces()).flatMap((element, index) => {
    const rect = element.getBoundingClientRect()
    if (!element.isConnected || !element.getClientRects().length || rect.width <= 0 || rect.height <= 0) return []
    const style = window.getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden') return []
    const id = Number(element.dataset.faceId)
    if (!Number.isFinite(id)) return []
    return [{
      id,
      index,
      element,
      x: rect.left + rect.width / 2 - rootRect.left,
      y: rect.top + rect.height / 2 - rootRect.top,
      distance: 0,
    }]
  })
}

function applyGreetings(candidates: VisibleFace[], pointerX: number) {
  const cast = candidates
    .filter(face => face.element.dataset.companionKind === 'character')
    .sort((a, b) => a.distance - b.distance || a.index - b.index)
    .slice(0, GREET_NEIGHBOR_LIMIT)
  const nextSideById = new Map<number, number>()
  cast.forEach(face => {
    const bounds = face.element.getBoundingClientRect()
    const centerX = bounds.left + bounds.width / 2 - (face.element.closest('[data-companion-field]')?.getBoundingClientRect().left ?? 0)
    nextSideById.set(face.id, pointerX < centerX ? -1 : 1)
  })
  const next = cast.map(face => face.id)
  const previous = greetingIds.value ? greetingIds.value.split(',').map(Number) : []
  const changed = previous.length !== next.length || next.some((id, index) => id !== previous[index])
  if (changed) greetingIds.value = next.join(',')
  if (changed || [...nextSideById.entries()].some(([id, side]) => greetingSideById.get(id) !== side)) {
    greetingSideById = nextSideById
    cast.forEach(face => {
      face.element.style.setProperty('--hand-side', String(greetingSideById.get(face.id) ?? 1))
    })
  }
}

function clearGreetings() {
  const previous = greetingIds.value ? greetingIds.value.split(',').map(Number) : []
  greetingIds.value = ''
  greetingSideById = new Map()
  previous.forEach(id => {
    const element = rootElement.value?.querySelector<HTMLElement>(`[data-companion-face][data-face-id="${id}"]`)
    element?.style.removeProperty('--hand-side')
  })
}

function resolveBrainSelection(root: HTMLElement, rootRect: DOMRect, x: number, y: number, radius: number) {
  const copyGuards = copyInkRects(root, rootRect, COPY_LINK_GUARD)
  const candidates = visibleFaces(rootRect)
    .map(face => ({ ...face, distance: Math.hypot(face.x - x, face.y - y) }))
    .filter(face => face.distance <= radius * BRAIN_HYSTERESIS_RADIUS)
    .filter(face => !copyGuards.some(guard => segmentIntersectsRect(x, y, face.x, face.y, guard)))
    .sort((a, b) => a.distance - b.distance || a.index - b.index)
  const withinRadius = candidates.filter(face => face.distance <= radius)
  const candidateById = new Map(candidates.map(face => [face.id, face]))
  const selected = selectedFaceOrder
    .map(id => candidateById.get(id))
    .filter((face): face is VisibleFace => Boolean(face))
  const selectedIds = new Set(selected.map(face => face.id))
  const newcomers = withinRadius.filter(face => !selectedIds.has(face.id))

  for (const newcomer of newcomers) {
    if (selected.length < BRAIN_NEIGHBOR_LIMIT) {
      selected.push(newcomer)
      selectedIds.add(newcomer.id)
      continue
    }
    selected.sort((a, b) => a.distance - b.distance || a.index - b.index)
    const farthest = selected[selected.length - 1]
    if (newcomer.distance < farthest.distance * BRAIN_REPLACEMENT_RATIO) {
      selected.pop()
      selectedIds.delete(farthest.id)
      selected.push(newcomer)
      selectedIds.add(newcomer.id)
    }
  }

  selected.sort((a, b) => a.distance - b.distance || a.index - b.index)
  const finalSelection = selected.slice(0, BRAIN_NEIGHBOR_LIMIT)
  selectedFaceElements = new Map<number, HTMLElement>(finalSelection.map(face => [face.id, face.element] as const))
  selectedFaceOrder = finalSelection.map(face => face.id)
  selectedFaceIds.value = selectedFaceOrder.join(',')
  applyGreetings(candidates.filter(face => face.distance <= greetRadiusFor(rootRect.width)), x)
}

function updateBrainFrame() {
  brainFrame = 0
  const root = rootElement.value
  const pointer = latestBrainPointer
  if (!canMove.value || !brainActive.value || !root || !pointer) return clearBrainCursor()

  const rootRect = root.getBoundingClientRect()
  const x = pointer.clientX - rootRect.left
  const y = pointer.clientY - rootRect.top
  if (brainSelectionDirty) {
    if (cursorWouldCoverCopy(root, rootRect, x, y)) return clearBrainCursor()
    brainPosition.value = { x, y }
    brainViewBox.value = `0 0 ${Math.max(1, rootRect.width)} ${Math.max(1, rootRect.height)}`
    neighborRadius.value = brainRadiusFor(rootRect.width)
    resolveBrainSelection(root, rootRect, x, y, neighborRadius.value)
    brainSelectionDirty = false
  }

  const links: BrainLink[] = []
  let needsReselection = false
  selectedFaceOrder.forEach(id => {
    const element = selectedFaceElements.get(id)
    if (!element || !element.isConnected || !element.getClientRects().length) {
      needsReselection = true
      return
    }
    const bounds = element.getBoundingClientRect()
    if (bounds.width <= 0 || bounds.height <= 0 || window.getComputedStyle(element).display === 'none') {
      needsReselection = true
      return
    }
    links.push({ id, x: bounds.left + bounds.width / 2 - rootRect.left, y: bounds.top + bounds.height / 2 - rootRect.top })
  })
  if (needsReselection) {
    brainSelectionDirty = true
    resolveBrainSelection(root, rootRect, x, y, neighborRadius.value)
    return requestBrainFrame()
  }
  brainLinks.value = links
  if (links.length) brainFrame = window.requestAnimationFrame(updateBrainFrame)
}

function requestBrainFrame(reselect = false) {
  if (reselect) brainSelectionDirty = true
  if (brainFrame || !brainActive.value || !canMove.value) return
  brainFrame = window.requestAnimationFrame(updateBrainFrame)
}

function clearBrainCursor() {
  latestBrainPointer = null
  brainActive.value = false
  brainSelectionDirty = false
  brainLinks.value = []
  selectedFaceElements.clear()
  selectedFaceOrder = []
  selectedFaceIds.value = ''
  clearGreetings()
  if (brainFrame) window.cancelAnimationFrame(brainFrame)
  brainFrame = 0
}

function removeRipple(element: HTMLElement) {
  const timer = rippleTimers.get(element)
  if (timer !== undefined) window.clearTimeout(timer)
  rippleTimers.delete(element)
  rippleElements.delete(element)
  element.remove()
}

function clearRipples() {
  Array.from(rippleElements).forEach(removeRipple)
  lastRipplePoint = null
  lastRippleAt = 0
}

function createRipple(x: number, y: number) {
  const root = rootElement.value
  const layer = root?.querySelector<HTMLElement>('[data-companion-ripple-layer]')
  if (!canMove.value || systemReduced.value || !root || !layer) return
  const rootRect = root.getBoundingClientRect()
  const rippleBounds = { left: x - RIPPLE_EXTENT, top: y - RIPPLE_EXTENT, right: x + RIPPLE_EXTENT, bottom: y + RIPPLE_EXTENT }
  if (copyInkRects(root, rootRect, 6).some(rect => rectsOverlap(rippleBounds, rect))) return
  const ripple = document.createElement('span')
  ripple.className = 'companion-field-ripple'
  ripple.setAttribute('data-companion-ripple', '')
  ripple.setAttribute('aria-hidden', 'true')
  ripple.style.left = `${x}px`
  ripple.style.top = `${y}px`
  ripple.style.setProperty('--companion-ripple-duration', `${700 + Math.random() * 300}ms`)
  ripple.addEventListener('animationend', () => removeRipple(ripple), { once: true })
  layer.appendChild(ripple)
  rippleElements.add(ripple)
  if (rippleElements.size > RIPPLE_LIMIT) removeRipple(rippleElements.values().next().value as HTMLElement)
  const timer = window.setTimeout(() => removeRipple(ripple), 1100)
  rippleTimers.set(ripple, timer)
}

function maybeRipple(x: number, y: number) {
  const now = performance.now()
  const distance = lastRipplePoint ? Math.hypot(x - lastRipplePoint.x, y - lastRipplePoint.y) : Number.POSITIVE_INFINITY
  if (lastRipplePoint && (distance < RIPPLE_MIN_DISTANCE || now - lastRippleAt < RIPPLE_THROTTLE_MS)) return
  createRipple(x, y)
  lastRipplePoint = { x, y }
  lastRippleAt = now
}

function clearPointerEffects(clearTransient = false) {
  clearBrainCursor()
  touchTap = null
  if (clearTransient) clearRipples()
}

function onPointerMove(event: PointerEvent) {
  if (!canMove.value) return clearPointerEffects(true)
  if (event.pointerType === 'touch') {
    clearBrainCursor()
    clearGaze()
    if (touchTap?.pointerId === event.pointerId && Math.hypot(event.clientX - touchTap.startX, event.clientY - touchTap.startY) > TAP_SLOP) {
      touchTap = null
      clearRipples()
    }
    return
  }

  pointerPosition = { x: event.clientX, y: event.clientY }
  if (!gazeFrame) gazeFrame = window.requestAnimationFrame(applyGaze)

  if (!window.matchMedia('(pointer: fine)').matches || elementUsesNativeCursor(event.target) || hasTextSelection()) {
    clearPointerEffects(true)
    return
  }
  const root = rootElement.value
  if (!root) return clearBrainCursor()
  const rootRect = root.getBoundingClientRect()
  const x = event.clientX - rootRect.left
  const y = event.clientY - rootRect.top
  if (cursorWouldCoverCopy(root, rootRect, x, y)) {
    clearPointerEffects(true)
    return
  }
  latestBrainPointer = { clientX: event.clientX, clientY: event.clientY }
  brainPosition.value = { x, y }
  brainActive.value = true
  brainSelectionDirty = true
  requestBrainFrame()
  maybeRipple(x, y)
}

function onPointerDown(event: PointerEvent) {
  if (event.pointerType === 'touch') {
    clearBrainCursor()
    clearGaze()
  }
  if (event.pointerType !== 'touch' || !canMove.value || elementUsesNativeCursor(event.target)) {
    touchTap = null
    return
  }
  touchTap = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY }
}

function onPointerUp(event: PointerEvent) {
  const tap = touchTap
  touchTap = null
  if (!tap || tap.pointerId !== event.pointerId || event.pointerType !== 'touch' || !canMove.value) return
  if (Math.hypot(event.clientX - tap.startX, event.clientY - tap.startY) > TAP_SLOP || elementUsesNativeCursor(event.target)) return
  const root = rootElement.value
  if (!root) return
  const rect = root.getBoundingClientRect()
  createRipple(event.clientX - rect.left, event.clientY - rect.top)
}

function onPointerCancel(event: PointerEvent) {
  if (touchTap?.pointerId === event.pointerId) touchTap = null
}

function onFieldWheel() {
  clearPointerEffects(true)
}

function onWindowResize() {
  const root = rootElement.value
  if (root) neighborRadius.value = brainRadiusFor(root.getBoundingClientRect().width)
  if (!brainActive.value || !canMove.value) return
  requestBrainFrame(true)
}

function applyGaze() {
  gazeFrame = 0
  const point = pointerPosition
  if (!point || !canMove.value) return clearGaze()
  fieldFaces().forEach(face => {
    if (face.dataset.companionKind === 'character') return
    const bounds = face.getBoundingClientRect()
    const horizontal = clamp((point.x - (bounds.left + bounds.width / 2)) / (bounds.width * 0.65), -1, 1)
    const vertical = clamp((point.y - (bounds.top + bounds.height / 2)) / (bounds.height * 0.8), -1, 1)
    const gazeLength = Math.hypot(horizontal, vertical)
    const gazeScale = gazeLength > 1 ? 1 / gazeLength : 1
    face.style.setProperty('--companion-gaze-x', `${(horizontal * gazeScale * GAZE_X_LIMIT).toFixed(1)}px`)
    face.style.setProperty('--companion-gaze-y', `${(vertical * gazeScale * GAZE_Y_LIMIT).toFixed(1)}px`)
  })
}

function onPointerLeave() {
  clearGaze()
  clearPointerEffects(true)
}

function focusPausesField(target: EventTarget | null) {
  return target instanceof HTMLElement && target.hasAttribute('data-companion-guide')
}

function onFocusIn(event: FocusEvent) {
  focused.value = focusPausesField(event.target)
}

function onFocusOut(event: FocusEvent) {
  focused.value = focusPausesField(event.relatedTarget)
}

function onWindowScroll() {
  if (brainActive.value || touchTap) clearPointerEffects(true)
}

const castMotionAttribute = computed(() => canMove.value ? 'auto' : 'paused')
const greetingList = computed(() => greetingIds.value ? greetingIds.value.split(',').map(Number) : [])

onMounted(() => {
  onWindowResize()
  window.addEventListener('resize', onWindowResize, { passive: true })
  window.addEventListener('scroll', onWindowScroll, { passive: true, capture: true })
  if (typeof ResizeObserver !== 'undefined' && rootElement.value) {
    resizeObserver = new ResizeObserver(onWindowResize)
    resizeObserver.observe(rootElement.value)
  }
})

watch([motionState, focused], () => {
  clearBlinkTimers()
  clearPointerEffects(true)
  if (canMove.value) {
    clearGaze()
    nextBlinkTimer = window.setTimeout(() => {
      nextBlinkTimer = undefined
      if (canMove.value) scheduleBlink(0)
    }, 900 + Math.random() * 500)
  } else {
    clearGaze()
  }
}, { immediate: true })

onBeforeUnmount(() => {
  clearBlinkTimers()
  clearGaze()
  clearPointerEffects(true)
  resizeObserver?.disconnect()
  window.removeEventListener('resize', onWindowResize)
  window.removeEventListener('scroll', onWindowScroll, true)
})
</script>

<template>
  <section
    ref="rootElement"
    class="landing-final-cta companion-field"
    data-companion-field
    :data-companion-state="motionState"
    :data-companion-focused="focused ? 'true' : undefined"
    :data-companion-count="faces.length"
    :data-companion-brain-active="brainActive ? 'true' : 'false'"
    :data-companion-neighbor-radius="neighborRadius"
    :data-companion-selected-ids="selectedFaceIds"
    :data-companion-greeting-ids="greetingIds"
    :data-companion-brain-link-count="brainLinks.length"
    data-companion-visible-count-desktop="52"
    data-companion-visible-count-tablet="40"
    data-companion-visible-count-mobile="26"
    aria-labelledby="final-cta-title"
    @pointermove="onPointerMove"
    @pointerdown="onPointerDown"
    @pointerup="onPointerUp"
    @pointercancel="onPointerCancel"
    @pointerleave="onPointerLeave"
    @wheel.passive="onFieldWheel"
    @focusin="onFocusIn"
    @focusout="onFocusOut"
  >
    <div class="companion-field-art" data-companion-field-art aria-hidden="true" inert>
      <div class="companion-field-ripple-layer" data-companion-ripple-layer />
      <span class="companion-produce-style" aria-hidden="true" v-html="produceStyle" />
      <svg
        class="companion-brain-links"
        data-companion-brain-links
        :viewBox="brainViewBox"
        preserveAspectRatio="none"
        aria-hidden="true"
        inert
      >
        <line
          v-for="link in brainLinks"
          :key="link.id"
          :data-companion-link-to="link.id"
          :x1="brainPosition.x"
          :y1="brainPosition.y"
          :x2="link.x"
          :y2="link.y"
        />
      </svg>
      <img
        v-if="brainActive"
        class="companion-brain-cursor"
        data-companion-brain-cursor
        :src="brainAvatarSrc"
        alt=""
        aria-hidden="true"
        inert
        :style="{ left: `${brainPosition.x}px`, top: `${brainPosition.y}px` }"
      >
      <span
        v-for="face in faces"
        :key="face.id"
        class="companion-face"
        :class="{
          'companion-face--character': face.kind === 'character',
          'companion-face--shadow': face.kind === 'character' && face.shadow,
          'is-greeting': greetingList.includes(face.id),
          'companion-face--tablet-hide': face.tablet === true,
          'companion-face--mobile-hide': !face.mobile,
        }"
        data-companion-face
        data-companion-body
        :data-companion-kind="face.kind"
        :data-face-id="face.id"
        :data-character-id="face.character"
        :style="{
          '--face-x': `${face.x}%`,
          '--face-y': `${face.y}%`,
          '--face-size': `${face.size}px`,
          '--face-color': face.color,
          '--face-angle': `${face.angle ?? 0}deg`,
          '--face-float-duration': `${(3.2 + (face.id % 7) * 0.2).toFixed(1)}s`,
          '--face-float-delay': `${-((face.id * 0.53) % 4.2).toFixed(2)}s`,
        }"
      >
        <span v-if="face.kind === 'ob'" class="companion-mark" v-html="companionMark" />
        <template v-else>
          <span
            class="companion-cast"
            v-html="produceAvatars[face.character ?? '']"
            :data-motion="castMotionAttribute"
          />
          <svg class="companion-hand" data-companion-hand viewBox="0 0 44 64" aria-hidden="true" focusable="false">
            <path class="companion-hand-arm" d="M22 64V46" />
            <g class="companion-hand-palm">
              <rect class="companion-hand-skin" x="10" y="26" width="24" height="20" rx="10" />
              <rect class="companion-hand-skin" x="11" y="16" width="7.5" height="17" rx="3.75" />
              <rect class="companion-hand-skin" x="20" y="12" width="7.5" height="21" rx="3.75" />
              <rect class="companion-hand-skin" x="29" y="17" width="7.5" height="16" rx="3.75" />
              <rect class="companion-hand-skin" x="4.5" y="30" width="11" height="7" rx="3.5" />
            </g>
          </svg>
        </template>
      </span>
    </div>

    <div class="companion-copy" data-companion-copy>
      <h2 id="final-cta-title">从你的第一个 Bot 开始。</h2>
      <p>从一项容易核对的工作开始，再慢慢组起自己的团队。</p>
      <div class="companion-field-actions">
        <a class="landing-button landing-button-light" :href="startHref" data-companion-guide>开始使用</a>
        <div class="companion-motion-control">
          <button
            class="companion-motion-toggle"
            type="button"
            data-companion-toggle
            :aria-pressed="motionEnabled && !systemReduced"
            :aria-label="systemReduced ? '系统已减少动态' : motionEnabled ? '暂停首页伙伴动态' : '恢复首页伙伴动态'"
            :aria-describedby="systemReduced ? 'companion-motion-system-note' : undefined"
            :disabled="systemReduced"
            @click="toggleMotion"
          >
            <svg v-if="motionEnabled && !systemReduced" viewBox="0 0 20 20" aria-hidden="true">
              <path d="M7 5v10M13 5v10" />
            </svg>
            <svg v-else viewBox="0 0 20 20" aria-hidden="true">
              <path d="m7 5 8 5-8 5z" />
            </svg>
            <span>{{ systemReduced ? '系统已减少动态' : motionEnabled ? '暂停动态' : '恢复动态' }}</span>
          </button>
          <p v-if="systemReduced" id="companion-motion-system-note" class="companion-motion-note">
            系统“减少动态”已开启，伙伴会保持静止。
          </p>
        </div>
      </div>
    </div>
  </section>
</template>
