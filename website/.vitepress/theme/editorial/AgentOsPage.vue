<script setup>
import { computed, ref, watch } from 'vue'
import { withBase } from 'vitepress'
import AgentNetwork from '../AgentNetwork.vue'
import ChoiceTabs from './ChoiceTabs.vue'
import StoryImage from './StoryImage.vue'
import data from './agent-os-data.json'

const roles = [
  '独立全栈开发者', 'AI 漫剧与人物原画师', '多智能体架构师', '一人公司创业者',
  '技术内容团队', '自动化内容运营', '硬件与嵌入式极客', '产品负责人',
  'Jarvis · 主脑', 'Clawd · 工程管家', 'Cat-Calico · 原画师', 'Antigravity-Spark · 研究',
  'Bolt · 巡检', 'Mika · 手机控制', 'Claude Code · 执行', 'Codex · 验证', 'OpenClaw · 协作',
]
const gallery = [
  ['real-jarvis-workspace', 'Jarvis 主脑工作台', '在同一个对话里发起任务、查看进度，右栏保留当前工作上下文。'],
  ['real-skin-market', '主题皮肤与桌宠工坊', '查看不同材质的伙伴皮肤与一键导入入口。'],
  ['real-bot-as-anything-mcp', 'Bot as Anything', '五类连接方式共用一套 Bot 身份，可展开查看 MCP 入口。'],
  ['real-swarm-collab', 'Swarm 并行协同', '从同一块工作屏查看多个伙伴的分工和运行状态。'],
]
const stageTabs = [
  { id: 'terminal', label: '命令行' },
  { id: 'files', label: '静态文件树' },
  { id: 'chat', label: 'AI 问答侧栏' },
  { id: 'tasks', label: 'Agent 任务流' },
  { id: 'os', label: '网状 Agent OS' },
]
const stageContent = [
  { title: 'VT100', screen: '$ ed work.c\n> 1,3p\nint main() {\n  return 0;\n}\n> w\n87' },
  { title: 'IDE · Project Explorer', sidebar: ['▾ Project', '  ▾ src/', '    main.js', '    preload.js', '  ▸ tests/'], screen: '// main.js\nimport { app } from "electron"\napp.whenReady().then(start)' },
  { title: 'AI Chat · 2021–2023', sidebar: ['▾ Project', '  src/', '  assets/'], screen: '// 在编辑器中选择内容\nconst tasks = await readTasks()', right: '把报错和相关文件粘贴到问答框。' },
  { title: 'Agent Workbench · 2024–2025', sidebar: ['◉ 修复路径', '◷ 迁移配置', '✓ 检查 Diff'], screen: 'Agent 正在收集执行输出。\n\n当前任务：修复配置路径\n已找到两个待校验文件。', right: '审批后继续运行。' },
  { title: 'BotStudio · Agent OS', sidebar: ['✦ Jarvis', '◈ Clawd', '▣ Cat-Calico', '✧ Mika'], screen: 'Jarvis 已派发 3 项任务。\n\n工程 Bot · 正在核验\n原画 Bot · 已交付皮肤\nMika · 等待手机回执', right: '工作屏 · 审批 · 交付' },
]
const permissions = [
  { id: 1, label: '请求确认', detail: '关键操作前逐次征得同意。' },
  { id: 2, label: 'Auto 智能授权', detail: '低风险步骤自动执行，敏感步骤请求确认。' },
  { id: 3, label: 'Harvis 主脑授权', detail: '由主脑按当前任务、伙伴和 Vault 边界核准。' },
  { id: 4, label: '完全授权', detail: '在你授予的范围内自动运行。' },
]
const scenarioTabs = data.scenarios.map(entry => ({ id: entry.id, label: entry.label }))
const moving = ref(true)
const stage = ref('terminal')
const scenario = ref('release')
const permission = ref(3)
const takeover = ref(false)
const verification = ref('')
const stageIndex = computed(() => stageTabs.findIndex(entry => entry.id === stage.value))
const currentStage = computed(() => data.morph[stageIndex.value])
const screen = computed(() => stageContent[stageIndex.value])
const script = computed(() => data.scenarios.find(entry => entry.id === scenario.value))
const resetPermissions = { release: 3, art: 2, mobile: 1 }

watch(scenario, (id) => {
  permission.value = resetPermissions[id]
  takeover.value = false
  verification.value = ''
})

async function verifyDelivery() {
  const current = script.value
  verification.value = '正在计算…'
  try {
    const manifest = new TextEncoder().encode(JSON.stringify(current.delivery.files))
    const digest = await crypto.subtle.digest('SHA-256', manifest)
    const sha = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
    if (script.value === current) {
      verification.value = sha === current.delivery.sha256 ? 'SHA-256 核验通过' : 'SHA-256 校验值不一致'
    }
  } catch {
    if (script.value === current) verification.value = '当前浏览器无法计算 SHA-256'
  }
}
</script>

<template>
  <main class="editorial agent-os-page">
    <section class="os-hero">
      <div class="editorial-wrap editorial-heading os-hero-inner">
        <div>
          <h1>你的 Bot 团队，<br>在一张工作网里</h1>
          <p>让熟悉工程、创作和手机任务的伙伴各自接手。你随时能查看工作屏、接管关键一步，并核验交付。</p>
          <div class="os-actions">
            <a class="editorial-button is-primary" href="#collaboration-lab">开始协同演练</a>
            <a class="editorial-button" :href="withBase('/evolution/')">看七个交互时代</a>
          </div>
        </div>
        <figure class="editorial-print">
          <StoryImage name="real-jarvis-workspace" alt="BotStudio 实机中的 Jarvis 主脑、会话输入和工作视角右栏" priority />
          <figcaption>BotStudio 1.0.36 · Jarvis 真机工作台</figcaption>
        </figure>
      </div>
    </section>

    <AgentNetwork />

    <section class="editorial-wrap role-strip" aria-label="BotStudio 角色与执行器">
      <div class="role-view" :data-moving="moving">
        <ul class="role-track">
          <li v-for="role in roles" :key="role">{{ role }}</li>
          <li v-for="role in roles" :key="role + '-repeat'" aria-hidden="true">{{ role }}</li>
        </ul>
      </div>
      <button type="button" class="editorial-button role-toggle" @click="moving = !moving">{{ moving ? '暂停滚动' : '继续滚动' }}</button>
    </section>

    <section id="real-ui" class="editorial-wrap editorial-section">
      <header class="editorial-section-heading">
        <h2>看看伙伴怎样工作</h2>
        <p>四张 BotStudio 1.0.36 真机画面，分别呈现工作台、视觉工坊、连接入口和并行协作。</p>
      </header>
      <div class="os-gallery">
        <figure v-for="[name, title, caption] in gallery" :key="name" class="editorial-print">
          <StoryImage :name="name" :alt="title" />
          <figcaption><strong>{{ title }}</strong>{{ caption }}</figcaption>
        </figure>
      </div>
    </section>

    <section id="sidebar-lab" class="editorial-wrap editorial-section">
      <header class="editorial-section-heading">
        <h2>侧边栏五代演进模拟器</h2>
        <p>切换五种界面，看看文件、对话、任务和伙伴怎样重新分配工作。</p>
      </header>
      <ChoiceTabs v-model="stage" :tabs="stageTabs" scope="sidebar" label="五代侧边栏">
        <div class="os-stage">
          <div class="os-lab-window os-stage-window" :data-stage="stage">
            <div class="os-titlebar"><span>{{ screen.title }}</span><span>{{ currentStage.tag.split(' · ')[0] }} / 05</span></div>
            <div class="os-screen" :class="{ 'has-sidebar': screen.sidebar, 'has-right': screen.right }">
              <ul v-if="screen.sidebar" aria-label="示意侧边栏"><li v-for="item in screen.sidebar" :key="item">{{ item }}</li></ul>
              <pre>{{ screen.screen }}</pre>
              <p v-if="screen.right">{{ screen.right }}</p>
            </div>
          </div>
          <div class="os-stage-notes">
            <h3>{{ currentStage.title }}</h3>
            <dl>
              <div><dt>侧边栏形态</dt><dd>{{ currentStage.sidebarType }}</dd></div>
              <div><dt>持续多久</dt><dd>{{ currentStage.lifecycle }}</dd></div>
              <div><dt>谁管理上下文</dt><dd>{{ currentStage.contextOwner }}</dd></div>
              <div><dt>人在做什么</dt><dd>{{ currentStage.humanRole }}</dd></div>
            </dl>
          </div>
        </div>
      </ChoiceTabs>
    </section>

    <section id="collaboration-lab" class="editorial-wrap editorial-section">
      <header class="editorial-section-heading">
        <h2>多 Bot 协同工作台演练</h2>
        <p>选一套来自实际工作的剧本，试试调整授权、接管浏览器工作屏和核验交付清单。演练在当前页面运行。</p>
      </header>

      <ChoiceTabs v-model="scenario" :tabs="scenarioTabs" scope="scenarios" label="协同工作剧本">
        <div class="os-workbench">
          <div class="os-chat">
            <h3>{{ script.groupTitle }}</h3>
            <p class="os-group">{{ script.subtitle }}</p>
            <ol class="os-messages" aria-label="协同对话">
              <li v-for="message in script.messages" :key="message.sender" :class="{ 'human-message': message.alignRight }">
                <span class="os-message-icon" aria-hidden="true">{{ message.icon || '人' }}</span>
                <div>
                  <p class="os-sender"><b>{{ message.sender }}</b><span>{{ message.badge }}</span></p>
                  <blockquote v-if="message.quote">{{ message.quote }}</blockquote>
                  <p>{{ message.text }}</p>
                </div>
              </li>
            </ol>
          </div>
          <div class="os-controls">
            <section class="os-browser">
              <div class="os-titlebar"><h3>浏览器工作屏</h3><span role="status">{{ takeover ? '人工接管中' : 'Bot 控制中' }}</span></div>
              <div class="os-browser-body">
                <strong>{{ script.browserTitle }}</strong>
                <code>{{ script.id === 'release' ? withBase(script.browserUrl) : script.browserUrl }}</code>
                <p>{{ takeover ? 'Bot 暂停操作。你可以查看并确认当前页面。' : 'Bot 正在处理这个工作屏。可以在关键步骤接管。' }}</p>
                <button type="button" data-takeover class="editorial-button" @click="takeover = !takeover">{{ takeover ? 'Handback · 交还给 Bot' : 'Takeover · 人工接管' }}</button>
              </div>
            </section>

            <fieldset class="os-permissions">
              <legend>四级执行权限</legend>
              <div class="permission-grid">
                <label v-for="item in permissions" :key="item.id">
                  <input v-model="permission" :name="'permission-' + scenario" type="radio" :value="item.id" :data-permission="item.id">
                  <span>{{ item.id }} · {{ item.label }}</span>
                </label>
              </div>
              <p aria-live="polite">{{ permissions[permission - 1].detail }}</p>
            </fieldset>
          </div>
        </div>
        <section data-delivery class="os-delivery">
          <div>
            <h3>{{ script.delivery.title }}</h3>
            <ul><li v-for="file in script.delivery.files" :key="file">{{ file }}</li></ul>
          </div>
          <div>
            <h4>SHA-256 交付核验</h4>
            <p>演练清单校验值</p>
            <code>{{ script.delivery.sha256 }}</code>
            <template v-if="script.delivery.artifact">
              <p>{{ script.delivery.artifact.label }}</p>
              <code>{{ script.delivery.artifact.sha }}</code>
            </template>
            <button type="button" class="editorial-button" @click="verifyDelivery">核验演练清单</button>
            <p class="os-verify-status" role="status">{{ verification }}</p>
          </div>
        </section>
      </ChoiceTabs>
    </section>

    <section class="editorial-wrap editorial-section os-faq">
      <h2>关于 BotStudio 与 Agent OS</h2>
      <details v-for="item in data.faqs" :key="item.q">
        <summary>{{ item.q }}</summary>
        <p>{{ item.a }}</p>
      </details>
    </section>

    <footer class="editorial-wrap editorial-end">
      <a :href="withBase('/blog/')">阅读官方博客</a>
      <a :href="withBase('/changelog/')">查看更新日志</a>
      <a :href="withBase('/download/')">下载 BotStudio</a>
    </footer>
  </main>
</template>

<style scoped>
.os-hero {
  background:
    radial-gradient(ellipse at 0% 10%, #f9dfc9 0, transparent 57%),
    radial-gradient(ellipse at 68% 0, #f5ddec 0, transparent 58%),
    radial-gradient(ellipse at 93% 83%, #dfece3 0, transparent 55%),
    var(--paper);
}
.os-hero-inner { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.05fr); align-items: center; gap: clamp(1.25rem, 4.5vw, 4rem); }
.os-hero-inner h1 { font-size: clamp(2.45rem, 4.6vw, 4.3rem); }
.os-actions { display: flex; flex-wrap: wrap; gap: .65rem; margin-block-start: 1.1rem; }
.role-strip { display: flex; align-items: center; gap: .75rem; padding-block: .8rem; }
.role-view { flex: 1; min-width: 0; overflow: hidden; }
.role-track { display: flex; width: max-content; padding: 0; margin: 0; list-style: none; }
.role-track li { margin-inline-end: .5rem; padding: .22rem .6rem; border: 1px solid var(--rule); border-radius: 6px; color: var(--muted); white-space: nowrap; font-size: .84rem; }
.role-toggle { flex: none; }
@media (prefers-reduced-motion: no-preference) {
  .role-track { animation: role-roll 36s infinite linear; }
  .role-view[data-moving="false"] .role-track,
  .role-view:hover .role-track { animation-play-state: paused; }
  @keyframes role-roll { to { transform: translateX(-50%); } }
}
@media (prefers-reduced-motion: reduce) {
  .role-track { width: auto; flex-wrap: wrap; gap: .3rem 0; }
  .role-track li[aria-hidden="true"], .role-toggle { display: none; }
}
.os-gallery { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .9rem; }
.os-gallery figure { display: flex; flex-direction: column; }
.os-gallery img { width: 100%; aspect-ratio: 1.62; object-fit: contain; background: #f4f0eb; }
.os-gallery strong { display: block; color: var(--ink); margin-block-end: .2rem; }
.os-stage { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr); gap: clamp(1rem, 3vw, 2rem); }
.os-lab-window { border: 1px solid #373941; border-radius: 11px; color: #edf0f4; background: #23262b; align-self: start; overflow: hidden; }
.os-titlebar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: .35rem 1rem; padding: .55rem .8rem; color: inherit; background: color-mix(in srgb, currentColor 8%, transparent); font-size: .8rem; }
.os-screen { display: grid; min-height: 200px; font: .78rem / 1.55 var(--vp-font-family-mono); }
.os-stage-window[data-stage="terminal"] { color: #e3f6c9; background: #263326; }
.os-screen.has-sidebar { grid-template-columns: minmax(0, .65fr) minmax(0, 1fr); }
.os-screen.has-right { grid-template-columns: minmax(0, .65fr) minmax(0, 1fr) minmax(0, .65fr); }
.os-screen ul { padding: .75rem .55rem; margin: 0; list-style: none; border-inline-end: 1px solid #ffffff30; }
.os-screen p { padding: .7rem .55rem; border-inline-start: 1px solid #ffffff30; }
.os-screen pre { padding: .75rem; white-space: pre-wrap; overflow-wrap: anywhere; }
.os-screen li, .os-screen p { overflow-wrap: anywhere; }
.os-stage-notes h3 { font-weight: 740; font-size: clamp(1.15rem, 2vw, 1.45rem); margin-block-end: .45rem; }
.os-stage-notes dl { color: var(--muted); }
.os-stage-notes dl div { padding-block: .38rem; border-block-end: 1px solid var(--rule); }
.os-stage-notes dt { color: var(--ink); font-size: .81rem; font-weight: 680; }
.os-stage-notes dd { font-size: .88rem; }
.os-workbench { display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr); border: 1px solid var(--rule); border-radius: 12px; background: var(--panel); }
.os-chat, .os-controls { padding: clamp(.85rem, 2vw, 1.25rem); }
.os-controls { display: grid; gap: 1rem; align-content: start; background: #f7f0e6; border-inline-start: 1px solid var(--rule); }
.os-chat h3, .os-delivery h3 { font-weight: 720; font-size: 1.18rem; }
.os-group { color: var(--muted); font-size: .85rem; }
.os-messages { list-style: none; padding: 0; margin: .8rem 0 0; font-size: .89rem; }
.os-messages li { display: flex; gap: .6rem; padding: .65rem 0; border-top: 1px solid var(--rule); }
.os-message-icon { flex: 0 0 1.7rem; height: 1.7rem; text-align: center; background: #eee2d1; border-radius: 7px; }
.os-sender { display: flex; flex-wrap: wrap; gap: .15rem .5rem; align-items: baseline; margin-block-end: .25rem; }
.os-sender span { color: var(--muted); font-size: .78rem; }
.os-messages blockquote { border-inline-start: 2px solid #d6bd9e; margin-block: .2rem; padding-inline-start: .55rem; color: var(--muted); font-size: .8rem; overflow-wrap: anywhere; }
.os-browser { border: 1px solid var(--rule); border-radius: 9px; overflow: hidden; background: #fff; }
.os-browser .os-titlebar h3 { font-weight: 720; }
.os-browser .os-titlebar span { color: #513824; }
.os-browser-body { padding: .8rem; font-size: .86rem; }
.os-browser-body code, .os-delivery code { display: block; margin-block: .35rem .45rem; color: #564331; font: .78rem / 1.4 var(--vp-font-family-mono); overflow-wrap: anywhere; }
.os-browser-body p { margin-block-end: .6rem; }
.os-permissions { min-width: 0; padding: 0; }
.os-permissions legend { font-weight: 720; margin-block-end: .45rem; }
.permission-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .4rem; }
.permission-grid label { display: flex; align-items: center; gap: .4rem; min-height: 46px; padding: .35rem .4rem; font-size: .82rem; border: 1px solid var(--rule); border-radius: 7px; background: #fff; cursor: pointer; }
.permission-grid label:has(input:checked) { border-color: var(--accent); font-weight: 680; }
.permission-grid input { flex: none; accent-color: var(--accent); }
.os-permissions p { color: var(--muted); margin-block-start: .45rem; font-size: .82rem; }
.os-delivery { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 1rem; border: 1px solid #cdd7c7; border-radius: 10px; margin-block-start: .85rem; padding: 1rem; background: #edf2e8; }
.os-delivery h4 { font-weight: 720; }
.os-delivery p, .os-delivery ul { font-size: .85rem; }
.os-delivery ul { list-style: disc; margin: .35rem 0 0; padding-inline-start: 1.15rem; overflow-wrap: anywhere; }
.os-verify-status { min-height: 1.5em; margin-block-start: .3rem; color: #31562c; font-weight: 650; }
.os-faq details { border-block-end: 1px solid var(--rule); padding-block: .8rem; }
.os-faq summary { font-weight: 690; }
.os-faq details p { color: var(--muted); max-width: 70ch; margin-block: .45rem 0; }
@media (max-width: 680px) {
  .os-hero-inner, .os-stage, .os-workbench, .os-delivery { grid-template-columns: minmax(0, 1fr); }
  .os-controls { border-inline-start: 0; border-block-start: 1px solid var(--rule); }
  .os-gallery { gap: .55rem; }
  .os-gallery figcaption { font-size: .82rem; }
  .os-screen.has-right { grid-template-columns: minmax(0, .7fr) minmax(0, 1fr); }
  .os-screen p { grid-column: 1 / -1; border-inline-start: 0; border-block-start: 1px solid #ffffff30; }
}
</style>
