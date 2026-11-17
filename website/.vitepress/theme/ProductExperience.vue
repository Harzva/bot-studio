<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useData, withBase } from 'vitepress'
import { createIdleDemoScheduler } from '../../demo/idle-demo-scheduler.mjs'
import siteMetadata from '../../package.json'

type DemoScene = 'brain' | 'scout' | 'design' | 'board'
type DemoPhase = 'off' | 'waiting' | 'loading' | 'playing' | 'paused'
type DemoSnapshot = {
  enabled: boolean
  phase: DemoPhase
  epoch: number
  scene: DemoScene | null
  reason: string
  idleMs: number
}

const AUTO_DEMO_STORAGE_KEY = 'openbot-preview-auto-demo'
const DEMO_IDLE_MS = 20000
const DEMO_STEP_MS = 7000
const SESSION_PATTERN = /^[a-f0-9]{32}$/

const demoScenes: Array<{ id: DemoScene; name: string; description: string; avatar?: string }> = [
  { id: 'brain', name: 'HarvisBrain', description: '拆解与汇总', avatar: '/experience/avatars/brain.svg' },
  { id: 'scout', name: 'ScoutBot', description: '核对来源', avatar: '/experience/avatars/scout.svg' },
  { id: 'design', name: 'DesignBot', description: '检查界面', avatar: '/experience/avatars/design.svg' },
  { id: 'board', name: '矩阵', description: '同时看伙伴' },
]

const { isDark } = useData()

const sectionRef = ref<HTMLElement | null>(null)
const expanded = ref(false)
const loading = ref(false)
const ready = ref(false)
const failed = ref(false)
const appVersion = ref('')
const iframeKey = ref(0)
const iframeRef = ref<HTMLIFrameElement | null>(null)
const frameLoaded = ref(false)
const visible = ref(false)
const pageVisible = ref(true)
const demoEnabled = ref(true)
const demoPhase = ref<DemoPhase>('off')
const demoScene = ref<DemoScene>('brain')
const demoBlocked = ref(false)
const schedulerReason = ref('')
const childReason = ref('')
const childBlocked = ref(false)
const childEdited = ref(false)
const allowAutoOpen = ref(true)
const pendingScene = ref<DemoScene | null>(null)

let loadTimer: ReturnType<typeof setTimeout> | undefined
let observer: IntersectionObserver | undefined
let scheduler: ReturnType<typeof createIdleDemoScheduler> | null = null
let frameSession = ''
let requestId = 0

type PendingRequest = {
  epoch: number
  scene: DemoScene
  timer: ReturnType<typeof setTimeout>
  resolve: (ok: boolean) => void
}

const pendingRequests = new Map<number, PendingRequest>()
const theme = computed(() => (isDark.value ? 'dark' : 'light'))
const demoSrc = computed(() => withBase(`/experience/renderer/index.html?uiLanguage=zh-CN&preview=${siteMetadata.version}`))

function readAutoPreference() {
  if (typeof window === 'undefined') return true
  try {
    const stored = window.localStorage.getItem(AUTO_DEMO_STORAGE_KEY)
    if (stored === 'on') return true
    if (stored === 'off') return false
  } catch {
    // Private browsing and blocked storage should keep the in-memory default.
  }
  return !(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false)
}

function writeAutoPreference(enabled: boolean) {
  try {
    window.localStorage.setItem(AUTO_DEMO_STORAGE_KEY, enabled ? 'on' : 'off')
  } catch {
    // The control remains useful for this page session when storage is blocked.
  }
}

function createSession() {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  }
  const seed = `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`
  return `${seed}${seed}`.slice(0, 32).padEnd(32, '0')
}

function clearLoadTimer() {
  if (loadTimer) {
    clearTimeout(loadTimer)
    loadTimer = undefined
  }
}

function resolvePending(ok = false, request?: PendingRequest) {
  if (!request) return
  clearTimeout(request.timer)
  request.resolve(ok)
}

function cancelPending() {
  for (const [id, request] of pendingRequests) {
    pendingRequests.delete(id)
    resolvePending(false, request)
  }
}

function postControl(action: 'connect' | 'show' | 'stop', fields: Record<string, unknown> = {}) {
  const target = iframeRef.value?.contentWindow
  if (!target || !frameSession) return false
  const epoch = typeof fields.epoch === 'number'
    ? fields.epoch
    : scheduler?.getState().epoch ?? 0
  target.postMessage({
    type: 'openbot-preview-control',
    version: 1,
    session: frameSession,
    epoch,
    action,
    ...fields,
  }, '*')
  return true
}

function parentHasBlockingControl(target?: EventTarget | null) {
  if (typeof document === 'undefined') return false
  const element = target instanceof Element ? target : document.activeElement
  if (element?.matches('input,textarea,select,[contenteditable="true"],[contenteditable=""]')) return true
  return Array.from(document.querySelectorAll('dialog[open],[role="dialog"],[role="menu"],[aria-modal="true"]'))
    .some(node => node instanceof HTMLElement && node.getClientRects().length > 0)
}

function updateBlocked(target?: EventTarget | null) {
  demoBlocked.value = childBlocked.value || childEdited.value || parentHasBlockingControl(target)
}

function syncSchedulerContext() {
  if (!scheduler) return
  updateBlocked()
  scheduler.setContext({
    visible: visible.value,
    pageVisible: pageVisible.value,
    ready: ready.value,
    expanded: expanded.value,
    blocked: demoBlocked.value,
    failed: failed.value,
    allowAutoOpen: allowAutoOpen.value,
  })
}

function markFailed() {
  clearLoadTimer()
  loading.value = false
  ready.value = false
  failed.value = true
  syncSchedulerContext()
}

function waitForReady() {
  clearLoadTimer()
  loadTimer = setTimeout(() => {
    if (!ready.value) markFailed()
  }, 12000)
}

function onStep({ scene, epoch, mode }: { scene: DemoScene; epoch: number; mode: 'auto' | 'manual' }) {
  if (!ready.value || !iframeRef.value?.contentWindow || !frameSession) return Promise.resolve(false)
  const id = ++requestId
  return new Promise<boolean>(resolve => {
    const timer = setTimeout(() => {
      const request = pendingRequests.get(id)
      if (!request) return
      pendingRequests.delete(id)
      resolvePending(false, request)
    }, 2000)
    pendingRequests.set(id, { epoch, scene, timer, resolve })
    if (!postControl('show', { epoch, scene, mode, requestId: id })) {
      const request = pendingRequests.get(id)
      pendingRequests.delete(id)
      resolvePending(false, request)
    }
  })
}

function onCancel(epoch: number) {
  cancelPending()
  postControl('stop', { epoch })
}

function onSchedulerChange(snapshot: DemoSnapshot) {
  demoPhase.value = snapshot.phase
  schedulerReason.value = snapshot.reason
  if (snapshot.phase === 'playing' && snapshot.scene) demoScene.value = snapshot.scene
}

function schedulerStatus() {
  if (!demoEnabled.value) return '自动演示已关闭'
  if (childEdited.value) return '已保留你的修改，重置后恢复自动演示'
  if (demoBlocked.value) return childReason.value === 'editing' ? '演示等待编辑结束' : '演示等待你的操作'
  if (demoPhase.value === 'loading') return '正在准备示例界面'
  if (demoPhase.value === 'playing') return schedulerReason.value === 'manual' ? '已切换场景' : '自动演示中'
  if (demoPhase.value === 'waiting' && schedulerReason.value === 'interval') return '自动演示中'
  if (demoPhase.value === 'paused') return '演示已暂停'
  return '20 秒无操作后自动演示'
}

function onMessage(event: MessageEvent) {
  if (!iframeRef.value || event.source !== iframeRef.value.contentWindow || event.origin !== 'null') return

  const message = event.data
  if (!message || message.version !== 1) return

  if (message.type === 'openbot-preview-ready') {
    if (message.demoProtocol !== 1) return
    clearLoadTimer()
    loading.value = false
    ready.value = true
    failed.value = false
    appVersion.value = typeof message.appVersion === 'string' ? message.appVersion : ''
    postControl('connect', { epoch: scheduler?.getState().epoch ?? 0 })
    syncSchedulerContext()
    const requestedScene = pendingScene.value
    pendingScene.value = null
    if (requestedScene) scheduler?.choose(requestedScene)
    return
  }

  if (typeof message.session !== 'string' || message.session !== frameSession || !SESSION_PATTERN.test(message.session)) return

  if (message.type === 'openbot-preview-activity') {
    scheduler?.activity()
    return
  }

  if (message.type === 'openbot-preview-state') {
    childBlocked.value = Boolean(message.blocked)
    childEdited.value = Boolean(message.edited)
    childReason.value = typeof message.reason === 'string' ? message.reason : ''
    if (typeof message.scene === 'string' && demoScenes.some(scene => scene.id === message.scene)) {
      demoScene.value = message.scene as DemoScene
    }
    updateBlocked()
    syncSchedulerContext()
    return
  }

  if (message.type === 'openbot-preview-result') {
    if (!Number.isSafeInteger(message.requestId) || !Number.isSafeInteger(message.epoch)) return
    const request = pendingRequests.get(message.requestId)
    if (!request || request.epoch !== message.epoch || request.scene !== message.scene) return
    pendingRequests.delete(message.requestId)
    resolvePending(message.ok === true, request)
  }
}

function onFrameLoad() {
  frameLoaded.value = true
  waitForReady()
}

function mountPreview() {
  clearLoadTimer()
  frameSession = createSession()
  loading.value = true
  ready.value = false
  failed.value = false
  appVersion.value = ''
  frameLoaded.value = false
  childBlocked.value = false
  childEdited.value = false
  updateBlocked()
  iframeKey.value += 1
  nextTick(waitForReady)
  syncSchedulerContext()
}

function openPreview(manual = true) {
  expanded.value = true
  allowAutoOpen.value = true
  mountPreview()
  if (manual) scheduler?.activity()
  syncSchedulerContext()
}

function resetPreview() {
  if (!expanded.value) return
  pendingScene.value = null
  scheduler?.reset()
  mountPreview()
  syncSchedulerContext()
}

function closePreview() {
  clearLoadTimer()
  cancelPending()
  allowAutoOpen.value = false
  expanded.value = false
  loading.value = false
  ready.value = false
  failed.value = false
  appVersion.value = ''
  frameLoaded.value = false
  childBlocked.value = false
  childEdited.value = false
  updateBlocked()
  syncSchedulerContext()
}

function chooseScene(scene: DemoScene) {
  allowAutoOpen.value = true
  if (!expanded.value) {
    pendingScene.value = scene
    openPreview(true)
    return
  }
  if (!ready.value) {
    pendingScene.value = scene
    return
  }
  scheduler?.choose(scene)
}

function toggleDemo() {
  demoEnabled.value = !demoEnabled.value
  writeAutoPreference(demoEnabled.value)
  scheduler?.setEnabled(demoEnabled.value)
  if (demoEnabled.value) scheduler?.activity()
  syncSchedulerContext()
}

function onPageVisibility() {
  pageVisible.value = document.visibilityState === 'visible'
  syncSchedulerContext()
}

function onIntersection(entries: IntersectionObserverEntry[]) {
  visible.value = entries.some(entry => entry.isIntersecting && entry.intersectionRatio >= 0.15)
  syncSchedulerContext()
}

function onGlobalActivity(event: Event) {
  if (!event.isTrusted) return
  updateBlocked(event.target)
  scheduler?.activity()
  syncSchedulerContext()
}

function onParentFocusChange() {
  updateBlocked()
  syncSchedulerContext()
}

const activityEvents: Array<keyof WindowEventMap> = ['pointermove', 'pointerdown', 'click', 'keydown', 'wheel', 'touchstart', 'touchmove']

onMounted(() => {
  demoEnabled.value = readAutoPreference()
  scheduler = createIdleDemoScheduler({
    idleMs: DEMO_IDLE_MS,
    stepMs: DEMO_STEP_MS,
    onOpen: () => openPreview(false),
    onStep,
    onCancel,
    onChange: onSchedulerChange,
  })
  scheduler.setEnabled(demoEnabled.value)

  visible.value = true
  if ('IntersectionObserver' in window && sectionRef.value) {
    observer = new IntersectionObserver(onIntersection, { threshold: 0.15 })
    observer.observe(sectionRef.value)
  }
  pageVisible.value = document.visibilityState === 'visible'
  syncSchedulerContext()

  window.addEventListener('message', onMessage)
  document.addEventListener('visibilitychange', onPageVisibility)
  document.addEventListener('focusin', onParentFocusChange, true)
  document.addEventListener('focusout', onParentFocusChange, true)
  for (const eventName of activityEvents) window.addEventListener(eventName, onGlobalActivity, { capture: true, passive: true })
})

onBeforeUnmount(() => {
  clearLoadTimer()
  cancelPending()
  observer?.disconnect()
  scheduler?.destroy()
  scheduler = null
  window.removeEventListener('message', onMessage)
  document.removeEventListener('visibilitychange', onPageVisibility)
  document.removeEventListener('focusin', onParentFocusChange, true)
  document.removeEventListener('focusout', onParentFocusChange, true)
  for (const eventName of activityEvents) window.removeEventListener(eventName, onGlobalActivity, true)
})
</script>

<template>
  <section
    ref="sectionRef"
    id="product-experience"
    class="product-experience"
    :class="{ 'is-open': expanded, 'is-failed': failed }"
    :data-theme="theme"
    :data-demo-enabled="demoEnabled"
    :data-demo-phase="demoPhase"
    :data-demo-scene="demoScene"
    :data-demo-blocked="demoBlocked"
    :data-demo-idle-ms="DEMO_IDLE_MS"
    :data-app-version="ready ? appVersion : ''"
  >
    <div v-if="!expanded" class="experience-poster">
      <div class="experience-poster-bar">
        <span class="poster-label">真实应用界面 · 示例资料</span>
        <div class="poster-controls">
          <button
            class="toolbar-button demo-toggle poster-demo-toggle"
            type="button"
            :aria-pressed="demoEnabled"
            @click="toggleDemo"
          >
            {{ demoEnabled ? '关闭自动演示' : '开启自动演示' }}
          </button>
          <button class="experience-cta" type="button" @click="openPreview()">
            点击体验
            <span aria-hidden="true">→</span>
          </button>
        </div>
      </div>
      <div class="poster-media">
        <img
          :src="withBase('/screens/chat.png')"
          alt="Bot Studio 应用界面预览"
          width="1440"
          height="940"
          fetchpriority="high"
        >
      </div>
    </div>

    <div v-else class="experience-live">
      <div class="experience-toolbar">
        <div class="toolbar-title">
          <span class="status-dot" :class="{ ready }" aria-hidden="true"></span>
          <strong>Bot Studio 界面演示</strong>
          <span class="toolbar-meta">
            {{ failed ? '演示暂时不可用' : ready ? '交互预览 · 示例资料' : frameLoaded ? '正在准备界面' : '正在加载' }}
          </span>
          <span class="mobile-hint">可左右滑动体验</span>
        </div>
        <div class="toolbar-actions">
          <button
            type="button"
            class="toolbar-button demo-toggle"
            :aria-pressed="demoEnabled"
            @click="toggleDemo"
          >
            {{ demoEnabled ? '关闭自动演示' : '开启自动演示' }}
          </button>
          <button type="button" class="toolbar-button" @click="resetPreview">重置</button>
          <button type="button" class="toolbar-button" @click="closePreview">收起</button>
        </div>
      </div>

      <div class="experience-frame">
        <iframe
          :key="iframeKey"
          ref="iframeRef"
          class="experience-iframe"
          :src="demoSrc"
          title="Bot Studio 可交互界面演示"
          sandbox="allow-scripts"
          :style="{ colorScheme: theme }"
          @load="onFrameLoad"
          @error="markFailed"
        ></iframe>

        <div v-if="loading" class="frame-state frame-loading" role="status" aria-live="polite">
          <span class="state-spinner" aria-hidden="true"></span>
          <span>{{ frameLoaded ? '正在准备示例界面…' : '正在加载 Bot Studio…' }}</span>
        </div>

        <div v-if="failed" class="frame-state frame-error" role="alert">
          <strong>演示界面暂时没有响应</strong>
          <span>可以重新加载隔离的示例资料。</span>
          <button type="button" class="experience-cta compact" @click="resetPreview">重新加载</button>
        </div>
      </div>

      <nav class="demo-rail" aria-label="演示场景">
        <div class="demo-rail-heading">
          <strong>Bot 角色</strong>
          <span aria-live="polite">{{ schedulerStatus() }}</span>
        </div>
        <div class="demo-scene-list">
          <button
            v-for="scene in demoScenes"
            :key="scene.id"
            class="demo-scene-button"
            :class="{ active: demoScene === scene.id }"
            type="button"
            :data-demo-scene="scene.id"
            :aria-pressed="demoScene === scene.id"
            @click="chooseScene(scene.id)"
          >
            <img v-if="scene.avatar" :src="withBase(`${scene.avatar}?v=${siteMetadata.version}`)" alt="" width="30" height="30">
            <span v-else class="demo-scene-mark board-mark" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
            <span class="demo-scene-copy">
              <strong>{{ scene.name }}</strong>
              <small>{{ scene.description }}</small>
            </span>
          </button>
        </div>
      </nav>
    </div>

    <p class="experience-disclaimer">
      示例资料为合成内容；此预览不会调用模型或连接本机。
    </p>
  </section>
</template>

<style scoped>
.product-experience {
  --experience-border: var(--vp-c-divider);
  --experience-surface: var(--vp-c-bg-soft);
  --experience-ink: var(--vp-c-text-1);
  --experience-muted: var(--vp-c-text-2);
  --experience-brand: var(--vp-c-brand-1, #075bff);
  margin: 28px 0 38px;
  overflow: hidden;
  border: 1px solid var(--experience-border);
  border-radius: 14px;
  background: var(--experience-surface);
  color: var(--experience-ink);
}

.experience-poster {
  overflow: hidden;
  background: var(--experience-surface);
}

.experience-poster-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--experience-border);
  background: var(--experience-surface);
}

.poster-media {
  position: relative;
}

.poster-media img {
  display: block;
  width: 100%;
  height: auto;
}

.poster-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.poster-label {
  margin: 0;
  color: var(--experience-muted);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
}

.experience-cta {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 34px;
  padding: 0 14px;
  border: 1px solid var(--experience-brand);
  border-radius: 8px;
  background: var(--experience-brand);
  color: #fff;
  cursor: pointer;
  font: inherit;
  font-size: 12.5px;
  font-weight: 600;
  transition: background 160ms ease;
}

.poster-controls .experience-cta {
  position: static;
}

.experience-cta:hover {
  background: var(--vp-c-brand-2, #004bd6);
}

.experience-cta:focus-visible,
.toolbar-button:focus-visible,
.demo-scene-button:focus-visible {
  outline: 2px solid var(--experience-brand);
  outline-offset: 3px;
}

.experience-cta.compact {
  position: static;
  margin-top: 4px;
  border-color: var(--experience-brand);
}

.experience-live {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  min-height: 680px;
}

.experience-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 52px;
  padding: 0 16px 0 18px;
  border-bottom: 1px solid var(--experience-border);
  background: var(--vp-c-bg);
}

.toolbar-title,
.toolbar-actions {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}

.toolbar-title strong {
  font-size: 13px;
  letter-spacing: -0.01em;
}

.toolbar-meta {
  color: var(--experience-muted);
  font-size: 12px;
}

.mobile-hint {
  display: none;
  color: var(--experience-muted);
  font-size: 11px;
}

.status-dot {
  width: 7px;
  height: 7px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: var(--vp-c-text-3);
}

.status-dot.ready {
  background: #26a269;
  box-shadow: 0 0 0 3px color-mix(in srgb, #26a269 15%, transparent);
}

.toolbar-button {
  padding: 5px 7px;
  border: 0;
  background: transparent;
  color: var(--experience-muted);
  cursor: pointer;
  font: inherit;
  font-size: 12px;
}

.toolbar-button:hover {
  color: var(--experience-ink);
}

.demo-toggle {
  border: 1px solid var(--experience-border);
  border-radius: 8px;
  background: var(--vp-c-bg);
  color: var(--experience-ink);
}

.demo-toggle:hover {
  border-color: var(--experience-brand);
  color: var(--experience-brand);
}

.experience-frame {
  position: relative;
  min-height: 628px;
  overflow: auto;
  background: #f5f7fa;
}

.experience-iframe {
  display: block;
  width: 100%;
  min-width: 760px;
  height: 628px;
  border: 0;
  background: var(--vp-c-bg);
}

.frame-state {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 9px;
  padding: 24px;
  background: color-mix(in srgb, var(--vp-c-bg) 92%, transparent);
  color: var(--experience-muted);
  font-size: 13px;
  text-align: center;
}

.frame-error strong {
  color: var(--experience-ink);
  font-size: 15px;
}

.state-spinner {
  width: 18px;
  height: 18px;
  border: 2px solid var(--vp-c-divider);
  border-top-color: var(--experience-brand);
  border-radius: 50%;
  animation: experience-spin 700ms linear infinite;
}

.demo-rail {
  display: grid;
  gap: 9px;
  padding: 12px 16px 14px;
  border-top: 1px solid var(--experience-border);
  background: var(--vp-c-bg);
}

.demo-rail-heading {
  display: flex;
  align-items: baseline;
  gap: 9px;
  min-width: 0;
  font-size: 12px;
}

.demo-rail-heading > span {
  overflow: hidden;
  color: var(--experience-muted);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.demo-scene-list {
  display: flex;
  gap: 7px;
  overflow-x: auto;
  padding: 1px 1px 3px;
  scrollbar-width: thin;
}

.demo-scene-button {
  display: inline-flex;
  align-items: center;
  flex: 0 0 auto;
  gap: 8px;
  min-width: 145px;
  min-height: 48px;
  padding: 7px 10px;
  border: 1px solid var(--experience-border);
  border-radius: 8px;
  background: var(--vp-c-bg);
  color: var(--experience-ink);
  cursor: pointer;
  font: inherit;
  text-align: left;
}

.demo-scene-button:hover,
.demo-scene-button.active {
  border-color: var(--experience-brand);
}

.demo-scene-button.active {
  background: color-mix(in srgb, var(--experience-brand) 7%, var(--vp-c-bg));
}

.demo-scene-button img,
.demo-scene-mark {
  width: 30px;
  height: 30px;
  flex: 0 0 auto;
  border-radius: 8px;
}

.demo-scene-button img {
  object-fit: contain;
}

.demo-scene-mark {
  display: grid;
  grid-template-columns: repeat(2, 7px);
  grid-template-rows: repeat(2, 7px);
  place-content: center;
  gap: 3px;
  border: 1px solid var(--experience-border);
  background: var(--experience-surface);
}

.demo-scene-mark i {
  display: block;
  width: 7px;
  height: 7px;
  border-radius: 2px;
  background: var(--experience-brand);
}

.demo-scene-mark i:nth-child(2) { opacity: 0.72; }
.demo-scene-mark i:nth-child(3) { opacity: 0.72; }
.demo-scene-mark i:nth-child(4) { opacity: 0.46; }

.demo-scene-copy {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.demo-scene-copy strong {
  font-size: 12px;
  font-weight: 650;
  white-space: nowrap;
}

.demo-scene-copy small {
  color: var(--experience-muted);
  font-size: 11px;
  white-space: nowrap;
}

.experience-disclaimer {
  margin: 0;
  padding: 11px 16px 13px;
  border-top: 1px solid var(--experience-border);
  color: var(--experience-muted);
  font-size: 11px;
  line-height: 1.5;
}

@keyframes experience-spin {
  to { transform: rotate(360deg); }
}

@media (max-width: 640px) {
  .product-experience {
    margin: 22px 0 30px;
    border-radius: 11px;
  }

  .experience-poster {
    background: var(--experience-surface);
  }

  .experience-poster-bar {
    padding: 9px 12px;
  }

  .poster-controls {
    width: 100%;
    justify-content: flex-end;
    gap: 6px;
  }

  .poster-controls .demo-toggle,
  .poster-controls .experience-cta {
    min-height: 34px;
    padding-inline: 11px;
    font-size: 12px;
  }

  .experience-live {
    min-height: 660px;
  }

  .experience-toolbar {
    flex-wrap: wrap;
    row-gap: 7px;
    padding-block: 9px;
    padding-inline: 12px;
  }

  .toolbar-title {
    flex: 1 1 100%;
    gap: 5px;
  }

  .toolbar-title strong {
    white-space: nowrap;
  }

  .toolbar-actions {
    flex: 1 1 100%;
    justify-content: flex-end;
    gap: 5px;
  }

  .toolbar-meta {
    display: none;
  }

  .mobile-hint {
    display: inline;
  }

  .experience-frame {
    min-height: 608px;
  }

  .experience-iframe {
    height: 608px;
  }

  .toolbar-actions .demo-toggle {
    padding-inline: 6px;
  }

  .demo-rail {
    padding-inline: 12px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .experience-cta,
  .state-spinner {
    transition: none;
    animation: none;
  }
}
</style>
