<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { withBase } from 'vitepress'
import { detectPlatformId, platformCards, type PlatformCard } from './platforms'

const props = withDefaults(defineProps<{
  compact?: boolean
  idPrefix?: string
}>(), {
  compact: false,
  idPrefix: 'platform-card',
})

// Resolved after mount so server-rendered markup stays stable; without a
// recognizable system no card is highlighted and all four stay equal.
const currentPlatform = ref<PlatformCard['id'] | null>(null)
onMounted(() => {
  currentPlatform.value = detectPlatformId({
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    maxTouchPoints: navigator.maxTouchPoints,
    userAgentDataPlatform: navigator.userAgentData?.platform,
  })
})

function headingId(prefix: string, platformId: string) {
  return `${prefix}-${platformId}`
}

function actionHref(href: string, external?: boolean) {
  return external ? href : withBase(href)
}
</script>

<template>
  <div class="platform-cards" :class="{ 'platform-cards--compact': props.compact }">
    <article
      v-for="platform in platformCards"
      :key="platform.id"
      class="platform-cards__card"
      :class="{ 'platform-cards__card--current': currentPlatform === platform.id }"
      :aria-labelledby="headingId(props.idPrefix, platform.id)"
      :data-platform-card="platform.id"
      :data-platform-status="platform.status"
    >
      <div class="platform-cards__topline">
        <span class="platform-cards__icon" aria-hidden="true">
          <svg v-if="platform.id === 'macos'" viewBox="0 0 48 48" fill="none" focusable="false">
            <rect x="9" y="8" width="30" height="24" rx="3" />
            <path d="M5 37h38l-3 4H8l-3-4Z" />
            <path d="M19 37h10" />
          </svg>
          <svg v-else-if="platform.id === 'windows'" viewBox="0 0 48 48" fill="none" focusable="false">
            <path d="m8 11 14-2v13H8V11Zm18-2 14-2v15H26V9ZM8 26h14v13L8 37V26Zm18 0h14v15l-14-2V26Z" />
          </svg>
          <svg v-else-if="platform.id === 'android'" viewBox="0 0 48 48" fill="none" focusable="false">
            <path d="m15 11-3-4m21 4 3-4" />
            <path d="M13 20a11 11 0 0 1 22 0H13Z" />
            <path d="M13 22v10a3 3 0 0 0 3 3h16a3 3 0 0 0 3-3V22H13Z" />
            <path d="M18 35v6m12-6v6M8 23v8m32-8v8" />
            <circle cx="20" cy="16" r="1" />
            <circle cx="28" cy="16" r="1" />
          </svg>
          <svg v-else-if="platform.id === 'harmonyos'" viewBox="0 0 48 48" fill="none" focusable="false">
            <path d="M12 24a12 12 0 1 1 24 0" />
            <path d="M16 28a10 10 0 0 0 16 0" />
            <path d="M9 34h30" />
            <circle cx="24" cy="39" r="1.4" />
          </svg>
          <svg v-else viewBox="0 0 48 48" fill="none" focusable="false">
            <rect x="14" y="5" width="20" height="38" rx="5" />
            <path d="M20 10h8" />
            <circle cx="24" cy="37" r="1.2" />
          </svg>
        </span>

        <span class="platform-cards__meta">
          <span
            v-if="currentPlatform === platform.id"
            class="platform-cards__current"
            data-platform-current
          >当前系统</span>
          <span class="platform-cards__status">{{ platform.statusLabel }}</span>
        </span>
      </div>

      <h3 :id="headingId(props.idPrefix, platform.id)">{{ platform.name }}</h3>
      <p class="platform-cards__description">{{ platform.description }}</p>
      <p class="platform-cards__detail">{{ platform.detail }}</p>

      <a
        class="platform-cards__action"
        :href="actionHref(platform.action.href, platform.action.external)"
        :target="platform.action.external ? '_blank' : undefined"
        :rel="platform.action.external ? 'noopener noreferrer' : undefined"
      >
        <span>{{ platform.action.label }}</span>
        <svg viewBox="0 0 20 20" fill="none" aria-hidden="true" focusable="false">
          <path d="M4 10h11m-4-4 4 4-4 4" />
        </svg>
      </a>
    </article>
  </div>
</template>
