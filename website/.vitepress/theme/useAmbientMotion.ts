import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

// Each visible region owns eligibility. The saved visitor preference is shared
// by the two website illustrations, independently of App-preview autoplay.
const STORAGE_KEY = 'openbot-landing-ambient-motion'
const PREFERENCE_EVENT = 'openbot:ambient-motion-preference'

export function useAmbientMotion() {
  const rootElement = ref<HTMLElement | null>(null)
  const explicitPreference = ref<'on' | 'off' | null>(null)
  const motionEnabled = ref(false)
  const motionReady = ref(false)
  const systemReduced = ref(false)
  const pageVisible = ref(true)
  const inViewport = ref(false)
  const interactionPaused = ref(false)
  let observer: IntersectionObserver | undefined
  let motionQuery: MediaQueryList | undefined

  const motionState = computed(() => {
    if (!motionReady.value || systemReduced.value) return 'reduced'
    if (!motionEnabled.value) return 'paused'
    if (!pageVisible.value || !inViewport.value) return 'offscreen'
    if (interactionPaused.value) return 'paused'
    return 'running'
  })

  function readStoredPreference(): 'on' | 'off' | null {
    try {
      const value = window.localStorage.getItem(STORAGE_KEY)
      return value === 'on' || value === 'off' ? value : null
    } catch {
      return null
    }
  }

  function applyPreference(value: 'on' | 'off' | null) {
    explicitPreference.value = value
    motionEnabled.value = value === null ? !systemReduced.value : value === 'on'
  }

  function toggleMotion() {
    if (systemReduced.value) return
    const next = motionEnabled.value ? 'off' : 'on'
    applyPreference(next)
    try {
      window.localStorage.setItem(STORAGE_KEY, next)
    } catch {
      // Same-page controls still agree when browser storage is unavailable.
    }
    window.dispatchEvent(new CustomEvent(PREFERENCE_EVENT, { detail: next }))
  }

  function receivePreference(event: Event) {
    const value = (event as CustomEvent).detail
    if (value === 'on' || value === 'off') applyPreference(value)
  }

  function receiveStorage(event: StorageEvent) {
    if (event.key !== STORAGE_KEY && event.key !== null) return
    applyPreference(readStoredPreference())
  }

  function syncVisibility() {
    pageVisible.value = document.visibilityState === 'visible'
  }

  function syncReduced(event: MediaQueryListEvent | MediaQueryList) {
    systemReduced.value = event.matches
    if (explicitPreference.value === null) motionEnabled.value = !event.matches
  }

  onMounted(() => {
    motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
    systemReduced.value = motionQuery.matches
    applyPreference(readStoredPreference())
    motionReady.value = true
    syncVisibility()
    if (typeof IntersectionObserver !== 'undefined' && rootElement.value) {
      observer = new IntersectionObserver(entries => {
        inViewport.value = entries.some(entry => entry.isIntersecting && entry.intersectionRatio >= 0.08)
      }, { threshold: [0, 0.08] })
      observer.observe(rootElement.value)
    } else inViewport.value = true
    document.addEventListener('visibilitychange', syncVisibility)
    window.addEventListener(PREFERENCE_EVENT, receivePreference)
    window.addEventListener('storage', receiveStorage)
    if ('addEventListener' in motionQuery) motionQuery.addEventListener('change', syncReduced)
    else motionQuery.addListener(syncReduced)
  })

  onBeforeUnmount(() => {
    observer?.disconnect()
    document.removeEventListener('visibilitychange', syncVisibility)
    window.removeEventListener(PREFERENCE_EVENT, receivePreference)
    window.removeEventListener('storage', receiveStorage)
    if (motionQuery) {
      if ('removeEventListener' in motionQuery) motionQuery.removeEventListener('change', syncReduced)
      else motionQuery.removeListener(syncReduced)
    }
  })

  return { rootElement, motionState, motionEnabled, systemReduced, inViewport, interactionPaused, toggleMotion }
}
