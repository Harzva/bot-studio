<script setup>
import { withBase } from 'vitepress'
import EraDemo from './EraDemo.vue'
import StoryImage from './StoryImage.vue'
import data from './evolution-data.json'

const columns = ['时代', '侧边栏里的主角', '上下文与资产归属', '代表工具']
const comparisons = [
  ['终端命令行', '无侧边栏，纯字符流', '由使用者记住路径、行号与编辑模式', 'ed / vi / Emacs'],
  ['图形 IDE 与轻量编辑器', '静态文件树、类视图与扩展坞', '磁盘目录与 LSP 语义索引', 'Turbo Pascal / IntelliJ IDEA / VS Code'],
  ['辅助问答', '左文件树与右侧 AI Chat', '对话片段依靠使用者在应用间转交', 'Copilot / Early Cursor'],
  ['Agent 任务队列', '活动任务卡片与差异比较', '依附于一次运行的任务线程', 'Devin / Windsurf / Claude Code'],
  ['持久功能型 Bot', '具名、可复用的职能名册', '每个角色托管文件、工程、画风和长期记忆', 'OpenClaw / Grokbot'],
  ['网状 Agent OS', '伙伴网、工作屏与交付卡', 'Vault 隔离、人工接管、跨会话协作与可核验成果', 'BotStudio 1.0.36'],
]
const metrics = [
  ['46', '个常驻 Bot'],
  ['34,376', '条跨 Vault 索引'],
  ['5 类 14 景', 'Bot as Anything'],
]
</script>

<template>
  <main class="editorial evolution-page">
    <header class="editorial-wrap editorial-heading evolution-intro">
      <p class="evolution-period">1969–2026</p>
      <h1>一条侧边栏，<br>七个交互时代</h1>
      <p>从终端里逐行输入命令，到把文件、工程和创作交给熟悉你的 Bot。沿刻度向下，亲手操作每一代工作台。</p>
    </header>

    <div class="evolution-history">
      <nav aria-label="交互时代" class="era-navigation">
        <div class="editorial-wrap era-navigation-inner">
          <span class="era-navigation-title" aria-hidden="true">演进史</span>
          <a v-for="era in data.eras" :key="era.id" :href="'#era-' + era.id" :aria-label="era.shortLabel" :title="era.shortLabel"><span>{{ era.id }}</span><span class="era-nav-text">{{ era.shortLabel }}</span></a>
        </div>
      </nav>
      <ol class="editorial-wrap era-timeline">
        <li v-for="era in data.eras" :id="'era-' + era.id" :key="era.id" class="era-card" :data-era="era.id">
          <span class="era-tick" aria-hidden="true">{{ era.id }}</span>
          <div class="era-story">
            <p class="era-date">{{ era.yearBadge }}</p>
            <h2>{{ era.title }}</h2>
            <p class="era-change">{{ era.sidebarBadge }}</p>
            <p>{{ era.copy }}</p>
            <footer>
              <span>{{ era.metrics }}</span>
              <a v-if="era.source" class="editorial-text-link" :href="era.source.href">{{ era.source.label }} ↗</a>
            </footer>
          </div>
          <EraDemo :era="era.id" />
        </li>
      </ol>
    </div>

    <section id="bot-and-task" class="editorial-wrap editorial-section">
      <header class="editorial-section-heading">
        <h2>为什么 Bot 比 Agent Task 更底层？</h2>
        <p>任务解决一次目标。常驻 Bot 有姓名和职责，可以持续托管文件、工程、人物画风与跨会话上下文，并在下一次交办时接着工作。</p>
      </header>
      <table class="comparison-table">
        <thead><tr><th v-for="column in columns" :key="column" scope="col">{{ column }}</th></tr></thead>
        <tbody>
          <tr v-for="row in comparisons" :key="row[0]">
            <th scope="row">{{ row[0] }}</th>
            <td v-for="(cell, index) in row.slice(1)" :key="cell"><span class="comparison-label" aria-hidden="true">{{ columns[index + 1] }}</span>{{ cell }}</td>
          </tr>
        </tbody>
      </table>
    </section>

    <section id="openbot-to-botstudio" class="editorial-wrap editorial-section">
      <header class="editorial-section-heading">
        <h2>从 OpenBot 到 BotStudio</h2>
        <p>把桌面工作台织成一张网。</p>
      </header>
      <div class="evolution-story">
        <div class="evolution-founder">
          <b>Harzva</b>
          <span>BotStudio 创建者</span>
          <a class="editorial-text-link" href="https://github.com/Harzva/bot-studio">查看 GitHub 主仓 ↗</a>
        </div>
        <div>
          <p>最初的 OpenBot 0.0.2–0.0.3 想给本地 Bot 一个稳定的桌面工作空间。使用 Claude Code、Codex、Antigravity 与 OpenClaw 的开发者和创作者，可以从同一处交办工程、绘画和资产管理任务。</p>
          <p>从 1.0.25 到 1.0.36，伙伴开始各自守着工程目录、人物设定和 Vault。Jarvis 把跨伙伴工作串起来，Mika 接上手机任务，Antigravity <code>botd</code> 连通桌面，Magpie 接手模型供应商路由。Bot as Anything 把常驻伙伴接入其他工作流。</p>
          <a class="editorial-text-link" :href="withBase('/changelog/')">查看每个版本的更新 →</a>
        </div>
      </div>
      <dl class="evolution-metrics" aria-label="1.0.36 演进记录">
        <div v-for="[value, label] in metrics" :key="label"><dt>{{ label }}</dt><dd>{{ value }}</dd></div>
      </dl>
    </section>

    <section id="brand-studio" class="editorial-wrap editorial-section">
      <header class="editorial-section-heading">
        <h2>把九个字母做成伙伴</h2>
        <p>平面原稿、软陶与羊毛毡共用一套比例和配色。你可以从这份对照出发，设计一款皮肤、一位新伙伴，或者把自己的工具接进来。</p>
      </header>
      <figure class="editorial-print">
        <StoryImage name="brand-9letters-materials" alt="BOT STUDIO 九个字母在平面、软陶、羊毛毡三种材质与多种尺寸的品牌对照" />
        <figcaption>BotStudio 九字母三材质和多尺寸共创对照</figcaption>
      </figure>
      <div class="evolution-contribute">
        <a class="editorial-button is-primary" href="https://github.com/Harzva/bot-studio">参与共创 ↗</a>
        <a class="editorial-button" :href="withBase('/blog/#art-consistency-bot')">阅读角色与皮肤设计</a>
      </div>
    </section>

    <footer class="editorial-wrap editorial-end">
      <a :href="withBase('/agent-os/')">动手体验 Agent OS</a>
      <a :href="withBase('/blog/')">阅读官方博客</a>
      <a :href="withBase('/download/')">下载 BotStudio</a>
    </footer>
  </main>
</template>

<style scoped>
.evolution-intro { position: relative; isolation: isolate; }
.evolution-intro::before {
  position: absolute;
  z-index: -1;
  inset: 0;
  background: radial-gradient(ellipse at 75% 45%, #f2dfed 0%, transparent 58%), radial-gradient(ellipse at 30% 0%, #ffe7cf 0%, transparent 55%);
  content: '';
}
.evolution-intro .evolution-period {
  margin: 0 0 .6rem;
  font: 600 .875rem / 1.5 var(--vp-font-family-mono);
  color: var(--accent);
}
@supports (animation-timeline: scroll()) {
  @media (prefers-reduced-motion: no-preference) {
    .evolution-intro h1 {
      position: sticky;
      top: calc(var(--vp-nav-height, 64px) + .5rem);
      pointer-events: none;
    }
    .evolution-intro h1, .evolution-intro > p:last-child {
      animation: evolution-title-fade linear both;
      animation-timeline: scroll(root block);
      animation-range: 70px 390px;
    }
    @keyframes evolution-title-fade { to { opacity: .22; transform: translateY(-.35rem); } }
  }
}
.era-navigation {
  position: sticky;
  z-index: 3;
  top: var(--vp-nav-height, 64px);
  border-block: 1px solid var(--rule);
  background: linear-gradient(to bottom, var(--paper) 76%, #fdfbf7e8);
}
.era-navigation-inner { display: flex; align-items: center; justify-content: space-between; gap: .45rem; min-height: 58px; }
.era-navigation-title { font-size: .8rem; font-weight: 700; color: var(--muted); }
.era-navigation a { display: inline-flex; gap: .35rem; align-items: center; min-height: 36px; color: var(--ink); font-size: .8rem; }
.era-navigation a:hover { color: var(--accent); text-decoration: underline; text-underline-offset: .2rem; }
.era-navigation a span:first-child {
  display: inline-grid;
  place-items: center;
  width: 1.5rem;
  height: 1.5rem;
  border-radius: 100%;
  background: #eee4d7;
  font: 680 .75rem var(--vp-font-family-mono);
}
.era-timeline {
  position: relative;
  margin-block: 0;
  padding: 2rem 0;
  list-style: none;
}
.era-timeline::before {
  content: '';
  position: absolute;
  inset: 0 auto 0 50%;
  width: 18px;
  transform: translateX(-50%);
  background:
    linear-gradient(90deg, transparent calc(50% - .5px), #cbbaa8 calc(50% - .5px) calc(50% + .5px), transparent calc(50% + .5px)),
    repeating-linear-gradient(to bottom, #d5c8b9 0 1px, transparent 1px 14px);
}
.era-card {
  --era-color: #f1dec3;
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: clamp(3.8rem, 8vw, 6.5rem);
  align-items: center;
  padding-block: clamp(2rem, 4vw, 4rem);
  isolation: isolate;
  scroll-margin-block-start: calc(var(--vp-nav-height, 64px) + 56px);
}
.era-card:nth-child(even) .era-story { grid-column: 2; grid-row: 1; }
.era-card:nth-child(even) .era-demo { grid-column: 1; grid-row: 1; }
.era-card::before {
  content: '';
  z-index: -1;
  position: absolute;
  inset: 0 0 0 50%;
  background: radial-gradient(ellipse, var(--era-color), transparent 69%);
  pointer-events: none;
}
.era-card:nth-child(even)::before { inset: 0 50% 0 0; }
.era-card[data-era="2"] { --era-color: #f4e9c9; }
.era-card[data-era="3"] { --era-color: #f4dcd6; }
.era-card[data-era="4"] { --era-color: #daecde; }
.era-card[data-era="5"] { --era-color: #dfe7f4; }
.era-card[data-era="6"] { --era-color: #e8ddf1; }
.era-card[data-era="7"] { --era-color: #f2dbe6; }
.era-tick {
  display: grid;
  place-items: center;
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  width: 1.9rem;
  height: 1.9rem;
  border: 3px solid var(--paper);
  border-radius: 50%;
  background: var(--era-color);
  font: 720 .8rem var(--vp-font-family-mono);
}
.era-story h2 { margin: .35rem 0 .55rem; font-weight: 750; font-size: clamp(1.45rem, 2.8vw, 2.05rem); line-height: 1.24; letter-spacing: -.035em; }
.era-story p { margin-block: .5rem; }
.era-story .era-date { margin: 0; color: var(--accent); font: 650 .85rem / 1.5 var(--vp-font-family-mono); }
.era-story .era-change { color: #684029; font-weight: 690; font-size: .9rem; }
.era-story footer { display: grid; gap: .45rem; margin-block-start: .65rem; color: var(--muted); font-size: .825rem; }
.comparison-table { width: 100%; table-layout: fixed; background: var(--panel); border: 1px solid var(--rule); border-collapse: collapse; text-align: start; }
.comparison-table th, .comparison-table td { padding: .8rem .85rem; text-align: start; vertical-align: top; border-block-end: 1px solid var(--rule); overflow-wrap: anywhere; }
.comparison-table thead { color: var(--muted); background: #f1eae0; font-size: .9rem; }
.comparison-table tbody tr:last-child { background: #fbf0df; }
.comparison-label { display: none; }
.evolution-story { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 3fr); gap: 1.6rem; }
.evolution-story p { margin: 0 0 1rem; }
.evolution-founder { display: grid; align-content: start; gap: .35rem; padding: 1.15rem; background: #f2ebe1; border-radius: 12px; }
.evolution-founder b { font-size: 1.35rem; }
.evolution-founder span { color: var(--muted); }
.evolution-metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); border-block: 1px solid var(--rule); margin-block: 1.6rem 0; }
.evolution-metrics div { display: flex; flex-direction: column-reverse; padding: .85rem .65rem; }
.evolution-metrics div + div { border-inline-start: 1px solid var(--rule); }
.evolution-metrics dd { font-size: clamp(1.15rem, 4vw, 2.5rem); font-weight: 760; line-height: 1.2; }
.evolution-metrics dt { margin-block-start: .45rem; font-size: .85rem; }
.evolution-contribute { display: flex; flex-wrap: wrap; gap: .75rem; margin-block-start: 1.2rem; }
@media (max-width: 1010px) { .era-nav-text { display: none; } }
@media (max-width: 720px) {
  .era-timeline { padding-inline-start: 1.4rem; padding-block-start: .35rem; }
  .era-timeline::before { left: .45rem; width: 8px; }
  .era-card { grid-template-columns: minmax(0, 1fr); gap: .8rem; }
  .era-card:nth-child(even) .era-story, .era-card:nth-child(even) .era-demo { grid-area: auto; }
  .era-card::before, .era-card:nth-child(even)::before { inset: 30% 0 0; }
  .era-tick { left: -.95rem; top: 2.25rem; width: 1.4rem; height: 1.4rem; font-size: .65rem; }
  .era-navigation-inner { gap: .1rem; }
  .era-navigation a { justify-content: center; min-width: 34px; min-height: 44px; }
  .evolution-story { grid-template-columns: 1fr; }
  .comparison-table, .comparison-table tbody { display: block; }
  .comparison-table thead { position: absolute; width: 1px; height: 1px; clip-path: inset(50%); overflow: hidden; }
  .comparison-table tr { display: grid; grid-template-columns: minmax(0, 1fr); padding: .65rem; }
  .comparison-table tr + tr { border-block-start: 1px solid var(--rule); }
  .comparison-table th, .comparison-table td { padding: .15rem; border: 0; }
  .comparison-label { display: inline; font-size: .75rem; font-weight: 650; color: var(--muted); margin-inline-end: .45rem; }
}
</style>
