<script setup lang="ts">
import { computed } from 'vue'
import { withBase } from 'vitepress'
import CmpMark from './CmpMark.vue'
import {
  COMPARE_HUB_META,
  SHOWCASE_GALLERY,
  getCompareArticle,
  type CmpMarkId,
} from './compare-data'

const props = defineProps<{
  slug: string
}>()

const article = computed(() => getCompareArticle(props.slug) ?? null)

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

const isRoundup = computed(() => article.value?.kind === 'roundup')
const isMatchup = computed(() => article.value?.kind === 'matchup')

const relatedArticles = computed(() =>
  (article.value?.relatedSlugs ?? [])
    .map(s => getCompareArticle(s))
    .filter((item): item is NonNullable<typeof item> => Boolean(item)),
)

function articleHref(slug: string): string {
  return withBase(`/compare/${slug}.html`)
}
</script>

<template>
  <article v-if="article" class="cmp-page cmp-article">
    <header class="cmp-hero cmp-hero--article">
      <div class="cmp-hero-grid" aria-hidden="true" />
      <div class="cmp-container cmp-article-hero-grid">
        <div class="cmp-article-hero-copy">
          <nav class="cmp-breadcrumb" aria-label="面包屑导航">
            <a :href="withBase('/compare.html')">← 返回产品对比中心</a>
          </nav>
          <p class="cmp-eyebrow">{{ article.eyebrow }} · {{ article.categoryLabel }}</p>
          <h1 id="cmp-article-title" class="cmp-h1">{{ article.title }}</h1>
          <p class="cmp-lead">{{ article.standfirst }}</p>
          <p class="cmp-meta-date">核对日期：{{ article.checkedDate }}</p>
        </div>

        <div :class="['cmp-art', 'cmp-hero-stage', `cmp-art--${article.gradientTone}`]" aria-hidden="true">
          <div v-if="isRoundup" class="cmp-lockup-cluster cmp-lockup-cluster--stage">
            <CmpMark v-for="markId in roundupClusterMarks" :key="markId" :id="markId" :size="40" />
          </div>
          <div v-else class="cmp-stage-duel">
            <div class="cmp-stage-side">
              <CmpMark :id="article.sides.a.mark" :size="44" />
              <span class="cmp-stage-name">{{ article.sides.a.name }}</span>
              <span class="cmp-stage-tag">{{ article.sides.a.tagline }}</span>
            </div>
            <span class="cmp-vs-chip cmp-vs-chip--lg">VS</span>
            <div v-if="article.sides.b" class="cmp-stage-side">
              <CmpMark :id="article.sides.b.mark" :size="44" />
              <span class="cmp-stage-name">{{ article.sides.b.name }}</span>
              <span class="cmp-stage-tag">{{ article.sides.b.tagline }}</span>
            </div>
          </div>
        </div>
      </div>
    </header>

    <section class="cmp-container cmp-section" aria-labelledby="cmp-short-answer">
      <div class="cmp-answer-box">
        <h2 id="cmp-short-answer" class="cmp-answer-label">一句话结论</h2>
        <p class="cmp-answer-text">{{ article.shortAnswer }}</p>
        <p v-if="article.disclosure" class="cmp-disclosure">{{ article.disclosure }}</p>
      </div>

      <div class="cmp-decision-grid">
        <div class="cmp-decision-card cmp-decision-card--a">
          <h3>{{ article.chooseA.heading }}</h3>
          <ul>
            <li v-for="(bullet, idx) in article.chooseA.bullets" :key="idx">{{ bullet }}</li>
          </ul>
        </div>
        <div v-if="article.chooseB" class="cmp-decision-card cmp-decision-card--b">
          <h3>{{ article.chooseB.heading }}</h3>
          <ul>
            <li v-for="(bullet, idx) in article.chooseB.bullets" :key="idx">{{ bullet }}</li>
          </ul>
        </div>
      </div>
    </section>

    <section v-if="article.plansNote" class="cmp-container cmp-section" aria-labelledby="cmp-plans-title">
      <div class="cmp-plans-box">
        <h2 id="cmp-plans-title" class="cmp-h2">{{ article.plansNote.heading }}</h2>
        <div class="cmp-plans-grid">
          <div class="cmp-plans-col">
            <h3>{{ isMatchup ? '共同配合与订阅方式' : 'Bot Studio 的订阅策略' }}</h3>
            <p>{{ article.plansNote.lead }}</p>
          </div>
          <div class="cmp-plans-col">
            <h3>{{ isMatchup ? '接入 Bot Studio 协同' : `${article.sides.b?.name || '对比产品'} 的计费方式` }}</h3>
            <p>{{ article.plansNote.rivalPolicy }}</p>
          </div>
        </div>
      </div>
    </section>

    <section class="cmp-container cmp-section" aria-labelledby="cmp-matrix-title">
      <div class="cmp-section-head">
        <h2 id="cmp-matrix-title" class="cmp-h2">核心差异一览</h2>
        <p class="cmp-section-lead">{{ article.matrixIntro }}</p>
      </div>

      <div class="cmp-table-wrap" tabindex="0" role="region" aria-labelledby="cmp-matrix-title">
        <table v-if="isRoundup" class="cmp-table cmp-table--roundup">
          <caption class="cmp-sr-only">{{ article.title }} 核心矩阵</caption>
          <thead>
            <tr>
              <th scope="col">产品</th>
              <th scope="col">最适合什么场景</th>
              <th scope="col">运行位置与订阅策略</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in article.matrixRows" :key="row.id">
              <th scope="row">{{ row.dimension }}</th>
              <td>{{ row.sideA }}</td>
              <td>{{ row.sideB }}</td>
            </tr>
          </tbody>
        </table>

        <table v-else class="cmp-table">
          <caption class="cmp-sr-only">{{ article.sides.a.name }} 与 {{ article.sides.b?.name }} 核心差异对照表</caption>
          <thead>
            <tr>
              <th scope="col">对比维度</th>
              <th scope="col" :class="{ 'cmp-col-highlight': !isMatchup }">
                {{ article.sides.a.name }}
              </th>
              <th scope="col">{{ article.sides.b?.name }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in article.matrixRows" :key="row.id">
              <th scope="row">{{ row.dimension }}</th>
              <td :class="{ 'cmp-col-highlight': !isMatchup }">
                <span v-if="row.advantage === 'a'" class="cmp-adv-badge" title="此项更占优">
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                    <path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                  <span class="cmp-sr-only">占优：</span>
                </span>
                <span>{{ row.sideA }}</span>
              </td>
              <td>
                <span v-if="row.advantage === 'b'" class="cmp-adv-badge" title="此项更占优">
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                    <path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                  <span class="cmp-sr-only">占优：</span>
                </span>
                <span>{{ row.sideB }}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <section v-if="article.roundupBreakdowns?.length" class="cmp-container cmp-section" aria-labelledby="cmp-breakdowns-title">
      <div class="cmp-section-head">
        <h2 id="cmp-breakdowns-title" class="cmp-h2">三类订阅与架构路线拆解</h2>
      </div>
      <div class="cmp-breakdown-grid">
        <div v-for="card in article.roundupBreakdowns" :key="card.title" class="cmp-breakdown-card">
          <h3>{{ card.title }}</h3>
          <p class="cmp-breakdown-tools">{{ card.tools }}</p>
          <p>{{ card.summary }}</p>
        </div>
      </div>
    </section>

    <section v-if="article.roundupEntries?.length" class="cmp-container cmp-section" aria-labelledby="cmp-entries-title">
      <div class="cmp-section-head">
        <h2 id="cmp-entries-title" class="cmp-h2">9 款产品逐一实测评价</h2>
      </div>
      <ol class="cmp-roundup-list">
        <li v-for="entry in article.roundupEntries" :key="entry.rank" class="cmp-roundup-item">
          <div class="cmp-roundup-head">
            <div class="cmp-roundup-title-group">
              <span class="cmp-rank-num">{{ entry.rank }}</span>
              <CmpMark :id="entry.mark" :size="36" />
              <h3 :id="`cmp-entry-${entry.mark}`">{{ entry.name }}</h3>
            </div>
            <a
              v-if="entry.compareSlug"
              :href="articleHref(entry.compareSlug)"
              class="cmp-pill-link"
            >
              查看 1v1 深度对比 →
            </a>
          </div>
          <dl class="cmp-roundup-specs">
            <div>
              <dt>最适合</dt>
              <dd>{{ entry.bestFor }}</dd>
            </div>
            <div>
              <dt>运行位置</dt>
              <dd>{{ entry.runsOn }}</dd>
            </div>
            <div>
              <dt>模型与订阅</dt>
              <dd>{{ entry.models }}</dd>
            </div>
            <div>
              <dt>费用方式</dt>
              <dd>{{ entry.pricing }}</dd>
            </div>
          </dl>
          <p class="cmp-roundup-summary">{{ entry.summary }}</p>
        </li>
      </ol>
    </section>

    <section class="cmp-container cmp-section" aria-labelledby="cmp-topics-title">
      <div class="cmp-section-head">
        <h2 id="cmp-topics-title" class="cmp-h2">五大维度深度对比</h2>
      </div>
      <div class="cmp-topics-list">
        <section v-for="topic in article.topics" :key="topic.index" class="cmp-topic-block">
          <h3 :id="`cmp-topic-${topic.index}`">{{ topic.title }}</h3>
          <div class="cmp-topic-grid">
            <div :class="['cmp-topic-card', { 'cmp-topic-card--highlight': !isMatchup && !isRoundup }]">
              <h4>{{ topic.leftName }}</h4>
              <p>{{ topic.leftBody }}</p>
            </div>
            <div class="cmp-topic-card">
              <h4>{{ topic.rightName }}</h4>
              <p>{{ topic.rightBody }}</p>
            </div>
          </div>
        </section>
      </div>

      <div v-if="article.synergyNote" class="cmp-synergy-box">
        <h3 id="cmp-synergy">两者都能在 Bot Studio 中一起用</h3>
        <p>{{ article.synergyNote }}</p>
      </div>
    </section>

    <section v-if="isRoundup" class="cmp-container cmp-section" aria-labelledby="cmp-article-gallery-title">
      <div class="cmp-section-head">
        <h2 id="cmp-article-gallery-title" class="cmp-h2">{{ COMPARE_HUB_META.showcaseHeading }}</h2>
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

    <section class="cmp-container cmp-section" aria-labelledby="cmp-faq-title">
      <div class="cmp-section-head">
        <h2 id="cmp-faq-title" class="cmp-h2">常见问题</h2>
      </div>
      <div class="cmp-faq-list">
        <details v-for="(faq, idx) in article.faqs" :key="idx" class="cmp-faq-item">
          <summary class="cmp-faq-q">
            <span>{{ faq.question }}</span>
            <span class="cmp-faq-chevron" aria-hidden="true" />
          </summary>
          <div class="cmp-faq-a">
            <p>{{ faq.answer }}</p>
          </div>
        </details>
      </div>
    </section>

    <section v-if="relatedArticles.length" class="cmp-container cmp-section" aria-labelledby="cmp-related-title">
      <div class="cmp-section-head">
        <h2 id="cmp-related-title" class="cmp-h2">继续阅读更多对比</h2>
      </div>
      <div class="cmp-related-grid">
        <a
          v-for="rel in relatedArticles"
          :key="rel.slug"
          :href="articleHref(rel.slug)"
          class="cmp-related-card"
        >
          <span class="cmp-cat-tag">{{ rel.categoryLabel }}</span>
          <strong>{{ rel.cardTitle }}</strong>
          <span class="cmp-read-link">阅读对比 →</span>
        </a>
      </div>
    </section>

    <section class="cmp-container cmp-cta-band" aria-labelledby="cmp-article-cta-title">
      <div class="cmp-cta-copy">
        <h2 id="cmp-article-cta-title" class="cmp-h2">{{ COMPARE_HUB_META.closingHeading }}</h2>
        <p>{{ COMPARE_HUB_META.closingBody }}</p>
      </div>
      <a class="cmp-cta-btn" :href="withBase('/guide/quickstart.html')">
        <span>{{ COMPARE_HUB_META.closingActionLabel }}</span>
        <span aria-hidden="true">→</span>
      </a>
    </section>
  </article>
  <section v-else class="cmp-page cmp-container cmp-section">
    <h1 class="cmp-h1">未找到对应对比页面</h1>
    <p class="cmp-lead">请返回产品对比中心浏览全部评测。</p>
    <a class="cmp-read-link" :href="withBase('/compare.html')">← 返回产品对比中心</a>
  </section>
</template>
