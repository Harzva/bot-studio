<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { withBase } from 'vitepress'
import StoryImage from './StoryImage.vue'
import entries from './changelog-data.json'

const groups = ['全部', ...new Set(entries.map(entry => entry.group))]
const group = ref('全部')
const query = ref('')
const notice = ref('')
const copyField = ref(null)
const showCopyField = ref(false)

function normalized(value) {
  return value.normalize('NFKC').toLowerCase().replace(/[–—−]/g, '-')
}

const visible = computed(() => {
  const terms = normalized(query.value).trim().split(/\s+/).filter(Boolean)
  return entries.filter(entry => {
    if (group.value !== '全部' && group.value !== entry.group) return false
    const text = normalized([entry.group, entry.version, entry.date, entry.title, entry.summary, ...entry.highlights, ...(entry.milestones || []).flat()].join(' '))
    return terms.every(term => text.includes(term))
  })
})

const markdown = '# BotStudio CHANGELOG\n\n' + entries.map(entry => {
  const highlights = entry.highlights.map(item => '- ' + item)
  const milestones = (entry.milestones || []).map(([version, date, detail]) => '- **' + version + ' · ' + date + '** — ' + detail)
  return ['## ' + entry.version, entry.date + ' · ' + entry.badge, entry.title, entry.summary, [...highlights, ...milestones].join('\n')].join('\n\n')
}).join('\n\n') + '\n'

function clearFilters() {
  group.value = '全部'
  query.value = ''
}

async function restoreAnchor() {
  const id = window.location.hash.slice(1)
  if (!entries.some(entry => entry.id === id)) return
  if (!visible.value.some(entry => entry.id === id)) clearFilters()
  await nextTick()
  document.getElementById(id)?.scrollIntoView({ block: 'start' })
}

onMounted(() => {
  restoreAnchor()
  window.addEventListener('hashchange', restoreAnchor)
})
onUnmounted(() => window.removeEventListener('hashchange', restoreAnchor))

async function copyChangelog() {
  try {
    await navigator.clipboard.writeText(markdown)
    showCopyField.value = false
    notice.value = '已复制完整 CHANGELOG.md。'
  } catch {
    showCopyField.value = true
    notice.value = '完整更新日志已选中，可以手动复制。'
    await nextTick()
    copyField.value?.focus()
    copyField.value?.select()
  }
}
</script>

<template>
  <main class="editorial changelog-page">
    <div class="editorial-wrap">
      <header class="editorial-heading">
        <h1>版本更新日志</h1>
        <p>从 OpenBot 0.0.2 到 BotStudio 1.0.36，查找各个阶段的推出时间和改动。</p>
      </header>

      <figure class="editorial-print changelog-cover">
        <StoryImage name="real-subagent-focus" alt="BotStudio 的 Subagent 派单桥与 Codex 接入设置" priority />
        <figcaption>
          <strong>BotStudio 1.0.36</strong>
          <span>12 月 1 日 · Apple Silicon 正式发布<br>12 月 2 至 3 日 · 桌面桥与 MCP App 后续更新</span>
          <a class="editorial-text-link" :href="withBase('/download/#macos')">查看 macOS 下载</a>
        </figcaption>
      </figure>

      <section id="changelog-search" class="changelog-controls" aria-label="筛选版本更新">
        <div class="changelog-actions">
          <label for="version-search">搜索版本与功能
            <input id="version-search" v-model="query" type="search" placeholder="例如 1.0.32、Mika 或 Vault">
          </label>
          <button id="copy-changelog" type="button" class="editorial-button is-primary" @click="copyChangelog">复制完整 CHANGELOG.md</button>
        </div>
        <p v-if="notice" class="copy-notice" role="status">{{ notice }}</p>
        <textarea v-if="showCopyField" ref="copyField" class="changelog-copy-field" aria-label="完整 CHANGELOG.md" readonly :value="markdown" />
        <div class="editorial-filters" role="group" aria-label="版本段">
          <button v-for="label in groups" :key="label" type="button" class="editorial-button" :data-version-filter="label" :aria-pressed="group === label" @click="group = label">{{ label }}</button>
        </div>
        <p class="changelog-count" role="status">{{ visible.length }} 条更新</p>
      </section>

      <p v-if="!visible.length" class="changelog-empty">
        没有找到匹配的更新。
        <button type="button" class="editorial-button" @click="clearFilters">清除筛选</button>
      </p>

      <ol v-else class="changelog-list">
        <li v-for="entry in visible" :key="entry.id">
          <article :id="entry.id" :data-version="entry.group" class="changelog-entry">
            <header>
              <p class="changelog-date">{{ entry.date }}</p>
              <p class="changelog-badge">{{ entry.badge }}</p>
              <a class="editorial-text-link changelog-link" :href="'#' + entry.id" :aria-label="entry.version + '的链接'">本条链接 ↗</a>
            </header>
            <div>
              <p class="changelog-version">{{ entry.version }}</p>
              <h2>{{ entry.title }}</h2>
              <p class="changelog-summary">{{ entry.summary }}</p>
              <ul class="changelog-highlights"><li v-for="item in entry.highlights" :key="item">{{ item }}</li></ul>
              <dl v-if="entry.milestones" class="changelog-milestones">
                <div v-for="[version, date, detail] in entry.milestones" :key="version"><dt>{{ version }} · {{ date }}</dt><dd>{{ detail }}</dd></div>
              </dl>
            </div>
          </article>
        </li>
      </ol>

      <footer class="editorial-end">
        <a :href="withBase('/evolution/')">关于 · 演进史</a>
        <a :href="withBase('/blog/')">阅读官方博客</a>
        <a href="https://github.com/Harzva/bot-studio/releases">GitHub Releases ↗</a>
      </footer>
    </div>
  </main>
</template>

<style scoped>
.changelog-cover { display: grid; grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr); gap: .8rem 1.5rem; align-items: center; }
.changelog-cover img { width: 100%; }
.changelog-cover figcaption { display: grid; gap: .6rem; padding: .8rem; }
.changelog-cover strong { font-size: 1.35rem; color: var(--ink); }
.changelog-controls { margin-block: 1.75rem 1rem; }
.changelog-actions { display: flex; flex-wrap: wrap; align-items: end; gap: .6rem; margin-block-end: .8rem; }
.changelog-actions label { display: grid; gap: .35rem; flex: 1 1 15rem; color: var(--muted); font-size: .88rem; font-weight: 680; }
.changelog-actions input, .changelog-copy-field { width: 100%; min-height: 44px; padding: .45rem .65rem; border: 1px solid var(--rule); border-radius: 7px; background: var(--panel); color: var(--ink); }
.changelog-copy-field { min-height: 100px; margin-block: .3rem 1rem; }
.copy-notice, .changelog-count { color: var(--muted); font-size: .85rem; margin-block: .45rem; }
.changelog-empty { padding-block: 1.5rem 3rem; }
.changelog-empty button { margin-inline-start: .65rem; }
.changelog-list { list-style: none; margin: 0 0 2rem; padding: 0; }
.changelog-entry {
  display: grid;
  grid-template-columns: minmax(0, 12rem) minmax(0, 1fr);
  gap: .65rem 1.4rem;
  border-block-start: 1px solid var(--rule);
  padding-block: 1.5rem;
  overflow-wrap: anywhere;
}
.changelog-date { font: 680 .85rem / 1.45 var(--vp-font-family-mono); color: var(--accent); }
.changelog-badge, .changelog-link, .changelog-version { color: var(--muted); font-size: .85rem; }
.changelog-entry h2 { font-size: clamp(1.25rem, 3vw, 1.8rem); font-weight: 750; line-height: 1.25; margin-block: .3rem .5rem; }
.changelog-summary, .changelog-highlights, .changelog-milestones { font-size: .95rem; }
.changelog-highlights { padding-inline-start: 1.15rem; list-style: disc; margin-block: .65rem 0; }
.changelog-highlights li + li { margin-block-start: .3rem; }
.changelog-milestones { margin-block: 1rem 0; display: grid; gap: .45rem; }
.changelog-milestones div { border-inline-start: 2px solid var(--rule); padding-inline-start: .55rem; }
.changelog-milestones dt { font-weight: 690; }
.changelog-milestones dd { color: var(--muted); }
@media (max-width: 680px) {
  .changelog-cover, .changelog-entry { grid-template-columns: minmax(0, 1fr); }
  .changelog-entry header { display: flex; flex-wrap: wrap; align-items: center; gap: .25rem .65rem; }
}
</style>
