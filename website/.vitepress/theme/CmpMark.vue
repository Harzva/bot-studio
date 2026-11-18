<script setup lang="ts">
import { computed } from 'vue'
import { CMP_MARKS, type CmpMarkId } from './compare-data'

const props = withDefaults(
  defineProps<{
    id: CmpMarkId
    size?: number
    decorative?: boolean
  }>(),
  {
    size: 40,
    decorative: true,
  },
)

const spec = computed(() => CMP_MARKS[props.id])
</script>

<template>
  <svg
    class="cmp-mark-svg"
    :width="size"
    :height="size"
    viewBox="0 0 40 40"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    :aria-hidden="decorative ? 'true' : undefined"
    :role="decorative ? undefined : 'img'"
    :aria-label="decorative ? undefined : spec.name"
  >
    <rect x="1.5" y="1.5" width="37" height="37" rx="9.5" :fill="id === 'bot-studio' ? '#075bff' : spec.softBg" :stroke="id === 'bot-studio' ? '#075bff' : spec.accent" stroke-opacity="0.35" stroke-width="1.25" />

    <template v-if="id === 'bot-studio'">
      <circle cx="14.5" cy="20" r="6" stroke="#ffffff" stroke-width="2.4" />
      <path d="M23.5 14v12h4.2a3.3 3.3 0 0 0 0-6.6h-4.2m0 0h3.6a2.7 2.7 0 0 0 0-5.4h-3.6Z" stroke="#ffffff" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" />
    </template>

    <template v-else-if="id === 'openclaw'">
      <path d="M15 11c-4.5 2.5-6 6-6 9s1.5 6.5 6 9" :stroke="spec.accent" stroke-width="2.3" stroke-linecap="round" />
      <path d="M25 11c4.5 2.5 6 6 6 9s-1.5 6.5-6 9" :stroke="spec.accent" stroke-width="2.3" stroke-linecap="round" />
      <circle cx="20" cy="20" r="3.4" :fill="spec.accent" />
    </template>

    <template v-else-if="id === 'claude-code'">
      <path d="M11.5 14.5 17 20l-5.5 5.5" :stroke="spec.accent" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" />
      <line x1="19" y1="25.5" x2="27.5" y2="25.5" :stroke="spec.accent" stroke-width="2.3" stroke-linecap="round" />
      <path d="M26 11.5v5M23.8 12.8l4.4 2.4M28.2 12.8l-4.4 2.4" :stroke="spec.accent" stroke-width="1.6" stroke-linecap="round" />
    </template>

    <template v-else-if="id === 'codex'">
      <circle cx="20" cy="20" r="8.5" :stroke="spec.accent" stroke-width="2" stroke-dasharray="16 5" />
      <circle cx="20" cy="20" r="4.5" :stroke="spec.accent" stroke-width="1.8" />
      <circle cx="20" cy="20" r="1.8" :fill="spec.accent" />
    </template>

    <template v-else-if="id === 'cursor'">
      <polygon points="14,11 28,19.5 21.5,21.5 19.5,28.5" :stroke="spec.accent" stroke-width="2.1" stroke-linejoin="round" :fill="spec.softBg" />
      <line x1="21.5" y1="21.5" x2="26.5" y2="26.5" :stroke="spec.accent" stroke-width="2.1" stroke-linecap="round" />
    </template>

    <template v-else-if="id === 'devin'">
      <line x1="13" y1="20" x2="20" y2="12.5" :stroke="spec.accent" stroke-width="2" />
      <line x1="20" y1="12.5" x2="27" y2="20" :stroke="spec.accent" stroke-width="2" />
      <line x1="13" y1="20" x2="20" y2="27.5" :stroke="spec.accent" stroke-width="2" />
      <circle cx="13" cy="20" r="2.6" :fill="spec.accent" />
      <circle cx="20" cy="12.5" r="2.6" :fill="spec.accent" />
      <circle cx="27" cy="20" r="2.6" :fill="spec.accent" />
      <circle cx="20" cy="27.5" r="2.6" :fill="spec.accent" />
    </template>

    <template v-else-if="id === 'manus'">
      <path d="M11.5 23.5a8.5 8.5 0 0 1 17 0" :stroke="spec.accent" stroke-width="2.1" stroke-linecap="round" />
      <path d="M14.5 25a5.5 5.5 0 0 1 11 0" :stroke="spec.accent" stroke-width="2.1" stroke-linecap="round" />
      <circle cx="20" cy="25.5" r="2.2" :fill="spec.accent" />
    </template>

    <template v-else-if="id === 'antigravity'">
      <polygon points="20,10.5 27.5,23.5 12.5,23.5" :stroke="spec.accent" stroke-width="2.1" stroke-linejoin="round" :fill="spec.softBg" />
      <rect x="12" y="27" width="16" height="2.4" rx="1.2" :fill="spec.accent" />
    </template>

    <template v-else-if="id === 'hermes'">
      <path d="M10 15.5h5.5l2.5 3M30 15.5h-5.5l-2.5 3" :stroke="spec.accent" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
      <path d="M12 20.5h4.5l3.5 4 3.5-4H28" :stroke="spec.accent" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" />
      <circle cx="20" cy="14" r="2.1" :fill="spec.accent" />
    </template>
  </svg>
</template>
