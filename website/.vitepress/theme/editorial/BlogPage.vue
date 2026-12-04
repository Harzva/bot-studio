<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { data as posts } from './blog-posts.data.js'
import StoryImage from './StoryImage.vue'

const categories = [
  { key: 'all', label: '全部' },
  { key: 'interaction', label: '交互演进' },
  { key: 'architecture', label: '底层架构' },
  { key: 'practice', label: '视觉与工程实践' },
]

const category = ref(categories[0].key)
const activeId = ref(posts[0].id)
const visiblePosts = computed(() => postsFor(category.value))
const copyMessage = ref('')
const showCopyField = ref(false)

function postsFor(key) {
  const selected = categories.find(item => item.key === key)
  return selected && key !== 'all' ? posts.filter(post => post.category === selected.label) : posts
}

function selectPost(id) {
  if (activeId.value === id) return
  activeId.value = id
  copyMessage.value = ''
  showCopyField.value = false
}

function selectCategory(key) {
  if (category.value === key) return

  const nextPosts = postsFor(key)
  selectPost((nextPosts.find(post => post.id === activeId.value) ?? nextPosts[0]).id)
  category.value = key

  const url = new URL(window.location.href)
  if (key === 'all') url.searchParams.delete('category')
  else url.searchParams.set('category', key)
  url.hash = activeId.value === nextPosts[0].id ? '' : activeId.value
  window.history.replaceState({ ...window.history.state, scrollPosition: window.scrollY }, '')
  window.history.pushState({}, '', url)
}

function fragmentTarget(hash) {
  try {
    return document.getElementById(decodeURIComponent(hash.slice(1)))
  } catch {
    return null
  }
}

async function restoreSelection(event) {
  const url = new URL(window.location.href)
  const key = url.searchParams.get('category')
  const target = fragmentTarget(url.hash)
  const id = target?.closest('[data-blog-article]')?.id
  const requestedCategory = categories.find(item => item.key === key)?.key ?? 'all'
  category.value = id && !postsFor(requestedCategory).some(post => post.id === id) ? 'all' : requestedCategory
  selectPost(id ?? postsFor(category.value)[0].id)

  if (id) {
    await nextTick()
    // Let VitePress finish its starting scroll before targeting a hydrated article.
    if (!event) await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    if (!target.isConnected || window.location.hash !== url.hash) return
    if (event?.type === 'hashchange' && target.id === id) target.focus({ preventScroll: true })
    target.scrollIntoView({ block: 'start' })
  }
}

onMounted(() => {
  restoreSelection()
  window.addEventListener('hashchange', restoreSelection)
  window.addEventListener('popstate', restoreSelection)
})

onUnmounted(() => {
  window.removeEventListener('hashchange', restoreSelection)
  window.removeEventListener('popstate', restoreSelection)
})

async function copyMarkdown(post) {
  try {
    await navigator.clipboard.writeText(post.markdown)
    if (activeId.value !== post.id) return
    showCopyField.value = false
    copyMessage.value = '已复制本文 Markdown 源码。'
  } catch {
    if (activeId.value !== post.id) return
    showCopyField.value = true
    copyMessage.value = '请复制下方已选中的 Markdown 源码。'
    await nextTick()
    const field = document.getElementById(`${post.id}-source`)
    field?.focus()
    field?.select()
  }
}
</script>

<template>
  <main class="editorial blog-page" aria-labelledby="blog-title">
    <div class="editorial-wrap">
      <header class="editorial-heading blog-heading">
        <div>
          <h1 id="blog-title">BotStudio 官方博客</h1>
          <p>从编程侧边栏的演进，到 Agent OS 的底层架构与工程实践。</p>
        </div>
        <div id="blog-category-filters" class="editorial-filters blog-filters" role="group" aria-label="按分类筛选文章">
          <button
            v-for="item in categories"
            :key="item.key"
            type="button"
            :aria-pressed="category === item.key"
            :data-blog-category="item.key"
            @click="selectCategory(item.key)"
          >{{ item.label }}</button>
        </div>
      </header>

      <div class="blog-layout">
        <aside class="blog-sidebar">
          <nav id="blog-sidebar-cards" class="blog-index vp-raw" aria-label="博客文章">
            <ul>
              <li v-for="post in visiblePosts" :key="post.id">
                <a
                  :href="`#${post.id}`"
                  :aria-current="activeId === post.id ? 'true' : undefined"
                  :data-blog-post="post.id"
                >
                  <span class="blog-thumbnail">
                    <StoryImage :name="post.cover" alt="" />
                  </span>
                  <span>
                    <span class="blog-index-category">{{ post.category }}</span>
                    <span class="blog-index-title">{{ post.title }}</span>
                  </span>
                </a>
              </li>
            </ul>
          </nav>
        </aside>

        <div class="blog-reading-pane">
          <article
            v-for="post in posts"
            v-show="activeId === post.id"
            :id="post.id"
            :key="post.id"
            :aria-labelledby="`${post.id}-title`"
            class="blog-article"
            data-blog-article
            tabindex="-1"
          >
            <header>
              <div class="blog-meta">
                <span>{{ post.category }}</span>
                <time :datetime="post.date">{{ post.date }}</time>
              </div>
              <h2 :id="`${post.id}-title`">{{ post.title }}</h2>
              <p class="blog-dek">{{ post.subtitle }}</p>
            </header>

            <figure class="blog-figure">
              <div class="editorial-print">
                <StoryImage :name="post.cover" :alt="post.caption" :priority="activeId === post.id" />
              </div>
              <figcaption>{{ post.caption }}</figcaption>
            </figure>

            <div class="blog-copy">
              <button
                type="button"
                class="editorial-button"
                data-blog-copy
                @click="copyMarkdown(post)"
              >复制本文 Markdown 源码</button>
              <p class="blog-copy-status" role="status">{{ activeId === post.id ? copyMessage : '' }}</p>
              <textarea
                v-if="showCopyField && activeId === post.id"
                :id="`${post.id}-source`"
                :value="post.markdown"
                readonly
                rows="5"
                aria-label="本文 Markdown 源码"
              ></textarea>
            </div>

            <div class="blog-prose" v-html="post.html"></div>
          </article>
        </div>
      </div>
    </div>
  </main>
</template>

<style scoped>
.blog-page {
  padding-block-end: clamp(3rem, 8vw, 6rem);
}

.blog-heading {
  display: grid;
  gap: 1.15rem;
  align-items: end;
}

.blog-layout {
  display: grid;
  align-items: start;
  gap: clamp(1.6rem, 4vw, 3.5rem);
}

.blog-sidebar,
.blog-reading-pane {
  min-inline-size: 0;
}

.blog-filters {
  gap: .35rem .45rem;
}

.blog-filters button {
  padding: .48rem .7rem;
  min-block-size: 2.75rem;
  border: 1px solid var(--rule);
  border-radius: 7px;
  color: var(--ink);
  font-size: .84rem;
  font-weight: 600;
}

.blog-filters button[aria-pressed="true"] {
  border-color: currentColor;
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: .22em;
}

.blog-index {
  border-block: 1px solid var(--rule);
  overflow-y: auto;
  scrollbar-gutter: stable;
}

.blog-index li + li {
  border-block-start: 1px solid var(--rule);
}

.blog-index a {
  display: grid;
  grid-template-columns: minmax(3.4rem, 22%) minmax(0, 1fr);
  align-items: center;
  gap: .65rem;
  padding: .75rem .5rem .75rem .7rem;
  border-inline-start: 3px solid transparent;
  color: var(--ink);
  text-decoration: none;
}

.blog-index a:hover {
  background: color-mix(in srgb, var(--accent) 7%, transparent);
}

.blog-index a[aria-current="true"] {
  border-inline-start-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 9%, transparent);
}

.blog-index a:focus-visible {
  outline-offset: -3px;
}

.blog-thumbnail {
  aspect-ratio: 4 / 3;
  border: 1px solid var(--rule);
  border-radius: 5px;
  overflow: hidden;
  background: var(--paper);
}

.blog-thumbnail :deep(img) {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center top;
}

.blog-index-category,
.blog-index-title {
  display: block;
}

.blog-index-category {
  margin-block-end: .18rem;
  color: var(--muted);
  font-size: .74rem;
  line-height: 1.4;
}

.blog-index-title {
  font-weight: 650;
  font-size: .88rem;
  line-height: 1.42;
  overflow-wrap: anywhere;
}

.blog-article,
.blog-prose :deep(h3) {
  scroll-margin-block-start: calc(var(--vp-nav-height, 64px) + 1rem);
}

.blog-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: .3rem .9rem;
  color: var(--muted);
  font-size: .84rem;
  font-variant-numeric: tabular-nums;
}

.blog-meta span {
  color: var(--accent);
  font-weight: 650;
}

.blog-article h2 {
  margin-block: .55rem .7rem;
  color: var(--ink);
  font-size: clamp(1.65rem, 3.25vw, 2.55rem);
  font-weight: 760;
  line-height: 1.22;
  letter-spacing: -.035em;
  text-wrap: balance;
  overflow-wrap: anywhere;
}

.blog-dek {
  color: var(--muted);
  line-height: 1.75;
}

.blog-figure {
  margin-block: 1.5rem 1.2rem;
}

.blog-copy {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: .5rem .85rem;
  padding-block-end: 1.1rem;
  border-block-end: 1px solid var(--rule);
}

.blog-copy-status {
  color: var(--muted);
  font-size: .85rem;
}

.blog-copy textarea {
  flex-basis: 100%;
  min-inline-size: 0;
  padding: .65rem;
  border: 1px solid var(--rule);
  border-radius: 6px;
  resize: vertical;
}

.blog-prose {
  margin-block-start: 1.35rem;
  color: var(--ink);
  font-size: clamp(1rem, 1.45vw, 1.07rem);
  line-height: 1.9;
  overflow-wrap: anywhere;
}

.blog-prose :deep(h3) {
  margin-block: 1.75em .65em;
  font-size: 1.16em;
  font-weight: 700;
  line-height: 1.5;
}

.blog-prose :deep(.header-anchor) {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: .18em;
}

.blog-prose :deep(p + p) {
  margin-block-start: .9em;
}

.blog-prose :deep(ol) {
  margin-block-start: .8em;
  padding-inline-start: 1.5em;
  list-style: decimal;
}

.blog-prose :deep(li + li) {
  margin-block-start: .65em;
}

.blog-prose :deep(code) {
  padding: .1em .25em;
  border-radius: 3px;
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  font-family: var(--vp-font-family-mono);
  font-size: .87em;
  box-decoration-break: clone;
}

@media (min-width: 48rem) {
  .blog-layout {
    grid-template-columns: minmax(13rem, .92fr) minmax(0, 2.2fr);
  }

  .blog-sidebar {
    position: sticky;
    inset-block-start: calc(var(--vp-nav-height, 64px) + 1.1rem);
  }

  .blog-index {
    max-block-size: calc(100vh - var(--vp-nav-height, 64px) - 2.25rem);
  }
}

@media (min-width: 78rem) {
  .blog-heading {
    grid-template-columns: minmax(0, 1fr) auto;
    column-gap: 1.8rem;
  }
}

@media (max-width: 47.99rem) {
  .blog-index {
    max-block-size: 16rem;
  }
}
</style>
