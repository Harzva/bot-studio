<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { withBase } from 'vitepress'
import CmpMark from './CmpMark.vue'
import {
  COMPARE_HUB_META,
  COMPARE_HUB_TABS,
  SHOWCASE_GALLERY,
  getHubArticles,
  type CmpCategory,
  type CmpMarkId,
} from './compare-data'

const activeCategory = ref<CmpCategory>('all')
const tabRefs = ref<(HTMLButtonElement | null)[]>([])

const { spotlight, duels } = getHubArticles()

const roundupClusterMarks: CmpMarkId[] = [
  'bot-studio',
  'claude-code',
  'codex',
  'cursor',
  'antigravity',
  'devin',
  'manus',
  'openclaw',
  'hermes',
]

const showSpotlight = computed(
  () => activeCategory.value === 'all' || activeCategory.value === spotlight.category,
)

const visibleDuels = computed(() => {
  if (activeCategory.value === 'all') return duels
  return duels.filter(item => item.category === activeCategory.value)
})

function setTabRef(el: unknown, index: number) {
  tabRefs.value[index] = el instanceof HTMLButtonElement ? el : null
}

function selectCategory(id: CmpCategory, focusTab = false) {
  activeCategory.value = id
  const idx = COMPARE_HUB_TABS.findIndex(t => t.id === id)
  if (idx >= 0) {
    nextTick(() => {
      const btn = tabRefs.value[idx]
      if (btn) {
        btn.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        if (focusTab) btn.focus()
      }
    })
  }
}

function onTabKeydown(ev: KeyboardEvent) {
  if (ev.isComposing || ev.keyCode === 229 || ev.altKey || ev.ctrlKey || ev.metaKey) return
  const currentIdx = COMPARE_HUB_TABS.findIndex(t => t.id === activeCategory.value)
  if (currentIdx < 0) return
  let nextIdx = -1
  if (ev.key === 'ArrowRight') {
    nextIdx = (currentIdx + 1) % COMPARE_HUB_TABS.length
  } else if (ev.key === 'ArrowLeft') {
    nextIdx = (currentIdx - 1 + COMPARE_HUB_TABS.length) % COMPARE_HUB_TABS.length
  } else if (ev.key === 'Home') {
    nextIdx = 0
  } else if (ev.key === 'End') {
    nextIdx = COMPARE_HUB_TABS.length - 1
  }
  if (nextIdx >= 0) {
    ev.preventDefault()
    selectCategory(COMPARE_HUB_TABS[nextIdx].id, true)
  }
}

function articleHref(slug: string): string {
  return withBase(`/compare/${slug}.html`)
}
</script>

<template>
  <main class="cmp-page cmp-hub">
    <section class="cmp-hero" aria-labelledby="cmp-hub-title">
      <div class="cmp-hero-grid" aria-hidden="true" />
      <div class="cmp-container cmp-hero-inner">
        <p class="cmp-eyebrow">{{ COMPARE_HUB_META.eyebrow }}</p>
        <h1 id="cmp-hub-title" class="cmp-h1">{{ COMPARE_HUB_META.title }}</h1>
        <p class="cmp-lead">{{ COMPARE_HUB_META.standfirst }}</p>
      </div>
    </section>

    <section class="cmp-container cmp-hub-catalog" aria-label="产品对比目录">
      <div
        class="cmp-tablist"
        role="tablist"
        aria-label="对比分类筛选"
        @keydown="onTabKeydown"
      >
        <button
          v-for="(tab, index) in COMPARE_HUB_TABS"
          :key="tab.id"
          :ref="el => setTabRef(el, index)"
          :id="`cmp-tab-${tab.id}`"
          class="cmp-tab"
          type="button"
          role="tab"
          :aria-selected="activeCategory === tab.id ? 'true' : 'false'"
          :tabindex="activeCategory === tab.id ? 0 : -1"
          @click="selectCategory(tab.id)"
        >
          {{ tab.label }}
        </button>
      </div>

      <div
        id="cmp-hub-panel"
        class="cmp-hub-panel"
        role="tabpanel"
        :aria-labelledby="`cmp-tab-${activeCategory}`"
      >
        <article v-if="showSpotlight" class="cmp-spotlight-card">
          <div class="cmp-art cmp-art--brand cmp-spotlight-art" aria-hidden="true">
            <div class="cmp-lockup-cluster">
              <CmpMark
                v-for="markId in roundupClusterMarks"
                :key="markId"
                :id="markId"
                :size="36"
              />
            </div>
          </div>
          <div class="cmp-spotlight-body">
            <span class="cmp-cat-tag">{{ spotlight.categoryLabel }}</span>
            <h2 class="cmp-card-title cmp-spotlight-title">
              <a :href="articleHref(spotlight.slug)" class="cmp-card-heading-link">
                {{ spotlight.cardTitle }}
              </a>
            </h2>
            <p class="cmp-card-summary">{{ spotlight.cardSummary }}</p>
            <a :href="articleHref(spotlight.slug)" class="cmp-read-link">
              <span>阅读完整横评</span>
              <span aria-hidden="true">→</span>
            </a>
          </div>
        </article>

        <div v-if="visibleDuels.length" class="cmp-card-grid">
          <article
            v-for="item in visibleDuels"
            :key="item.slug"
            class="cmp-duel-card"
          >
            <div :class="['cmp-art', `cmp-art--${item.gradientTone}`]" aria-hidden="true">
              <div class="cmp-lockup-pill">
                <CmpMark :id="item.sides.a.mark" :size="36" />
                <span class="cmp-vs-chip">VS</span>
                <CmpMark v-if="item.sides.b" :id="item.sides.b.mark" :size="36" />
              </div>
            </div>
            <div class="cmp-duel-body">
              <span class="cmp-cat-tag">{{ item.categoryLabel }}</span>
              <h2 class="cmp-card-title">
                <a :href="articleHref(item.slug)" class="cmp-card-heading-link">
                  {{ item.cardTitle }}
                </a>
              </h2>
              <p class="cmp-card-summary">{{ item.cardSummary }}</p>
              <a :href="articleHref(item.slug)" class="cmp-read-link">
                <span>阅读完整对比</span>
                <span aria-hidden="true">→</span>
              </a>
            </div>
          </article>
        </div>
      </div>
    </section>

    <section class="cmp-container cmp-section" aria-labelledby="cmp-showcase-title">
      <div class="cmp-section-head">
        <h2 id="cmp-showcase-title" class="cmp-h2">{{ COMPARE_HUB_META.showcaseHeading }}</h2>
        <p class="cmp-section-lead">{{ COMPARE_HUB_META.showcaseLead }}</p>
      </div>
      <div class="cmp-gallery-grid">
        <figure v-for="shot in SHOWCASE_GALLERY" :key="shot.filename" class="cmp-gallery-card">
          <div class="cmp-gallery-frame">
            <img
              :src="withBase(`/images/showcase-20261118/${shot.filename}`)"
              :alt="shot.alt"
              width="1440"
              height="900"
            />
          </div>
          <figcaption class="cmp-gallery-caption">
            <strong>{{ shot.title }}</strong>
            <span>{{ shot.caption }}</span>
          </figcaption>
        </figure>
      </div>
    </section>

    <section class="cmp-container cmp-cta-band" aria-labelledby="cmp-hub-cta-title">
      <div class="cmp-cta-copy">
        <h2 id="cmp-hub-cta-title" class="cmp-h2">{{ COMPARE_HUB_META.closingHeading }}</h2>
        <p>{{ COMPARE_HUB_META.closingBody }}</p>
      </div>
      <a class="cmp-cta-btn" :href="withBase('/guide/quickstart.html')">
        <span>{{ COMPARE_HUB_META.closingActionLabel }}</span>
        <span aria-hidden="true">→</span>
      </a>
    </section>
  </main>
</template>
