<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { withBase } from 'vitepress'
import { useAmbientMotion } from './useAmbientMotion'
import './agent-network.css'

type Agent = 'lead' | 'writer' | 'research' | 'review'
type RelayStep = {
  id: string
  label: string
  duration: number
  agents: Agent[]
  caption: string
  signals: { route: string; start: number; travel: number }[]
}

const steps: RelayStep[] = [
  {
    id: 'request', label: '发起请求', duration: 1500, agents: ['lead'],
    caption: '统筹 Agent 通过 API / Harness 发出整理发布说明的请求。',
    signals: [{ route: 'request', start: 90, travel: 1200 }],
  },
  {
    id: 'dispatch', label: '并行分派', duration: 2300, agents: ['lead', 'research', 'writer'],
    caption: 'BotStudio 并行分派。资料 Agent 整理变更，撰写 Agent 起草说明。',
    signals: [
      { route: 'write', start: 95, travel: 1950 },
      { route: 'research', start: 170, travel: 1550 },
    ],
  },
  {
    id: 'handoff', label: '接力复核', duration: 1900, agents: ['writer', 'review'],
    caption: '撰写 Agent 请复核 Agent 核对草稿。BotStudio 随调用传递所需的上下文。',
    signals: [{ route: 'review', start: 100, travel: 1600 }],
  },
  {
    id: 'return', label: '结果回传', duration: 2850, agents: ['review', 'writer', 'lead'],
    caption: '复核意见先回给撰写 Agent，整理好的发布说明随后交回统筹 Agent。',
    signals: [
      { route: 'review-result', start: 80, travel: 1130 },
      { route: 'final-result', start: 1330, travel: 1350 },
    ],
  },
]

const id = useId()
const callArrow = `url(#${id}-call)`
const returnArrow = `url(#${id}-return)`
const reportHref = withBase('/research/bot-studio-meta-harness.pdf')
const figure = ref<HTMLElement | null>(null)
const { rootElement, motionState, motionEnabled, systemReduced, toggleMotion } = useAmbientMotion()
const stepIndex = ref(1)
const step = computed(() => steps[stepIndex.value]!)
const returnLeg = ref<'review' | 'final'>()
const announcement = ref('')
const mode = ref<'ready' | 'playing' | 'paused' | 'manual' | 'complete'>('ready')
const playLabel = computed(() => {
  if (mode.value === 'playing') return motionEnabled.value ? '暂停演示' : '继续演示'
  if (mode.value === 'paused') return '继续演示'
  if (mode.value === 'complete') return '重播演示'
  return '播放演示'
})
const tracks = new Map<string, { path: SVGPathElement; length?: number }>()
let packets: SVGGElement[] = []
let frame = 0
let elapsed = 0
let previousTime: number | undefined

function setStep(index: number) {
  stepIndex.value = index
  returnLeg.value = undefined
  for (const packet of packets) packet.setAttribute('visibility', 'hidden')
}

function selectStep(index: number) {
  mode.value = 'manual'
  setStep(index)
  announcement.value = step.value.caption
}

function start() {
  elapsed = 0
  setStep(0)
  mode.value = 'playing'
}

function togglePlayback() {
  if (!motionEnabled.value) {
    toggleMotion()
    if (mode.value === 'playing') return
  }
  if (mode.value === 'playing') mode.value = 'paused'
  else if (mode.value === 'paused') mode.value = 'playing'
  else start()
}

function drawSignals() {
  if (step.value.id === 'return') {
    returnLeg.value = elapsed < step.value.signals[1]!.start ? 'review' : 'final'
  }
  packets.forEach((packet, index) => {
    const signal = step.value.signals[index]
    const track = signal && tracks.get(signal.route)
    if (!signal || !track || elapsed < signal.start || elapsed >= signal.start + signal.travel) {
      packet.setAttribute('visibility', 'hidden')
      return
    }
    track.length ??= track.path.getTotalLength()
    const distance = track.length * (elapsed - signal.start) / signal.travel
    const point = track.path.getPointAtLength(distance)
    const next = track.path.getPointAtLength(Math.min(distance + 1, track.length))
    const angle = Math.atan2(next.y - point.y, next.x - point.x) * 180 / Math.PI
    packet.setAttribute('transform', `translate(${point.x} ${point.y}) rotate(${angle})`)
    packet.toggleAttribute('data-return', step.value.id === 'return')
    packet.setAttribute('visibility', 'visible')
  })
}

function advance(now: number) {
  frame = 0
  if (previousTime !== undefined) elapsed += Math.min(now - previousTime, 100)
  previousTime = now
  if (elapsed >= step.value.duration) {
    if (stepIndex.value === steps.length - 1) {
      setStep(stepIndex.value)
      mode.value = 'complete'
      return
    }
    elapsed -= step.value.duration
    setStep(stepIndex.value + 1)
  }
  drawSignals()
  frame = requestAnimationFrame(advance)
}

function stop() {
  if (frame) cancelAnimationFrame(frame)
  frame = 0
  previousTime = undefined
}

function syncPlayback() {
  if (motionState.value !== 'running' || (mode.value !== 'ready' && mode.value !== 'playing')) {
    stop()
    return
  }
  if (mode.value === 'ready') start()
  if (!frame) frame = requestAnimationFrame(advance)
}

onMounted(() => {
  if (!figure.value) return
  for (const path of figure.value.querySelectorAll<SVGPathElement>('[data-relay-route]')) {
    const route = path.dataset.relayRoute
    if (route) tracks.set(route, { path })
  }
  packets = Array.from(figure.value.querySelectorAll<SVGGElement>('.relay-packet'))
  syncPlayback()
})
watch([motionState, mode], syncPlayback)
watch(systemReduced, (reduced) => {
  if (reduced) {
    mode.value = 'manual'
    setStep(stepIndex.value)
  }
})
onBeforeUnmount(stop)
</script>

<template>
  <section id="agent-network" class="agent-network-promo" :aria-labelledby="`${id}-heading`">
    <div class="relay-hero">
      <div class="relay-layout">
        <div class="relay-intro">
          <p class="relay-eyebrow">BotStudio · Agent OS</p>
          <h2 :id="`${id}-heading`">把智能体<span>接成一张网</span></h2>
          <p>你把任务交给一个 Agent，它就能请其他 Agent 分工、复核，再把结果带回来。BotStudio Runtime 接在 API 与 Harness 下面，负责路由、授权和上下文交接。</p>
          <div class="relay-links">
            <a class="relay-primary" href="#bot-evolution">看 Bot 如何演进</a>
            <a class="relay-secondary" :href="withBase('/development/architecture-report.html')">了解架构</a>
          </div>
        </div>

        <figure ref="figure" class="relay-panel" data-agent-relay :data-step="step.id" :data-return-leg="returnLeg" :aria-labelledby="`${id}-relay-title`" :aria-describedby="`${id}-relay-summary`">
          <div class="relay-panel-header">
            <h3 :id="`${id}-relay-title`">协作示例 · 整理发布说明</h3>
            <button v-if="!systemReduced" type="button" class="relay-play" data-relay-play @click="togglePlayback">{{ playLabel }}</button>
          </div>
          <div ref="rootElement" class="relay-map" aria-hidden="true">
            <div class="relay-runtime">
              <strong>BotStudio Runtime</strong>
              <span>路由 · 权限 · 上下文</span>
            </div>
            <svg class="relay-wiring" viewBox="0 0 600 320" preserveAspectRatio="none" focusable="false">
              <defs>
                <marker :id="`${id}-call`" viewBox="0 0 8 8" markerWidth="9" markerHeight="9" refX="7" refY="4" orient="auto" markerUnits="userSpaceOnUse">
                  <path d="M1 1L7 4L1 7" fill="none" stroke="#ffc28c" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
                </marker>
                <marker :id="`${id}-return`" viewBox="0 0 8 8" markerWidth="9" markerHeight="9" refX="7" refY="4" orient="auto" markerUnits="userSpaceOnUse">
                  <path d="M1 1L7 4L1 7" fill="none" stroke="#cbb9ff" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>
                </marker>
              </defs>
              <g class="relay-wires">
                <path d="M144 47V273M456 47V273M144 108Q144 125 162 125H438Q456 125 456 108"/>
                <path d="M144 212Q144 195 162 195H438Q456 195 456 212"/>
                <path d="M456 108Q456 125 474 125H500Q516 125 516 141V179Q516 195 500 195H474Q456 195 456 212"/>
                <path d="M456 47H328Q312 47 312 63V109Q312 125 296 125H162"/>
              </g>
              <g class="relay-port">
                <circle cx="144" cy="125" r="3"/>
                <circle cx="456" cy="125" r="3"/>
                <circle cx="144" cy="195" r="3"/>
                <circle cx="456" cy="195" r="3"/>
              </g>
              <path class="relay-trace" data-relay-route="request" d="M144 77V108Q144 125 162 125H212" :marker-end="callArrow"/>
              <path class="relay-entry-arrow" d="M144 106V119" :marker-end="callArrow"/>
              <path class="relay-trace" data-relay-route="write" d="M212 125H438Q456 125 456 108V77" :marker-end="callArrow"/>
              <path class="relay-trace" data-relay-route="research" d="M144 108V243" :marker-end="callArrow"/>
              <path class="relay-trace" data-relay-route="review" d="M456 77V108Q456 125 474 125H500Q516 125 516 141V179Q516 195 500 195H474Q456 195 456 212V243" :marker-end="callArrow"/>
              <path class="relay-trace relay-trace--return" data-relay-route="review-result" d="M456 243V212Q456 195 474 195H500Q516 195 516 179V141Q516 125 500 125H474Q456 125 456 108V77" :marker-end="returnArrow"/>
              <path class="relay-trace relay-trace--return" data-relay-route="final-result" d="M456 47H328Q312 47 312 63V109Q312 125 296 125H162Q144 125 144 108V77" :marker-end="returnArrow"/>
              <g v-for="packet in 2" :key="packet" class="relay-packet" visibility="hidden"><path d="M-14 0H0"/><path d="M-3-4L5 0L-3 4Z"/></g>
            </svg>
            <span class="relay-ingress">API / Harness</span>
            <div class="relay-agent" data-relay-agent="lead" :data-active="step.agents.includes('lead') || undefined">
              <svg class="relay-agent-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35"><path d="M8 1.5L14.5 8 8 14.5 1.5 8Z"/><path d="M5.5 8h5m-2.5-2.5v5"/></svg>
              统筹 Agent
            </div>
            <div class="relay-agent relay-agent--right" data-relay-agent="writer" :data-active="step.agents.includes('writer') || undefined">
              <svg class="relay-agent-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35"><path d="M3 12.8l.5-3.3 6.7-6.7 2.7 2.7-6.7 6.7L3 12.8Zm5.8-8.5 2.7 2.7"/></svg>
              撰写 Agent
            </div>
            <div class="relay-agent relay-agent--bottom" data-relay-agent="research" :data-active="step.agents.includes('research') || undefined">
              <svg class="relay-agent-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35"><path d="M4 2.5h6L12 5v8.5H4zM6 7h4M6 9.5h4"/></svg>
              资料 Agent
            </div>
            <div class="relay-agent relay-agent--right relay-agent--bottom" data-relay-agent="review" :data-active="step.agents.includes('review') || undefined">
              <svg class="relay-agent-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35"><circle cx="8" cy="8" r="5.8"/><path d="M5.2 8.1 7.1 10l3.6-4"/></svg>
              复核 Agent
            </div>
          </div>
          <figcaption class="relay-caption">
            <span :id="`${id}-relay-summary`" class="relay-sr-only">统筹 Agent 经 API 与 Harness 接入 BotStudio Runtime。Runtime 把工作分给资料与撰写 Agent，并转交复核请求、上下文和结果。这是一个网页演示。</span>
            <div class="relay-steps" role="group" aria-label="演示步骤">
              <button v-for="(item, index) in steps" :key="item.id" type="button" :data-relay-select="item.id" :aria-current="index === stepIndex ? 'step' : undefined" @click="selectStep(index)">{{ item.label }}</button>
            </div>
            <p data-relay-caption>{{ step.caption }}</p>
            <span class="relay-sr-only" role="status">{{ announcement }}</span>
          </figcaption>
        </figure>
      </div>
    </div>

    <div id="bot-evolution" class="bot-model-section">
      <div class="bot-model-overview">
        <div>
          <h2>同一个 Bot 角色，<span>在不同空间各自工作</span></h2>
          <p>把同一个复核 Bot 加入不同项目，每个工作空间都会有自己的 Bot 实例。它们可以共用一版复核清单，同时各自保留项目设置、记忆和文件。</p>
          <a class="bot-model-link" href="https://github.com/Harzva/bot-studio/blob/v1.0.36/docs/workspace-bot-instances.md">查看 Bot 类与实例文档</a>
        </div>
        <figure class="bot-model-map">
          <div class="bot-model-class">
            <span class="bot-model-label">ClassBot · 可复用角色</span>
            <strong>复核 Bot</strong>
            <span class="bot-model-version">共享资料 · 复核清单 v1</span>
          </div>
          <div class="bot-model-branches" aria-hidden="true"></div>
          <ul class="bot-model-instances">
            <li>
              <span class="bot-model-label">Instance Bot</span>
              <strong>产品发布</strong>
              <span class="bot-model-version">核对版本号与更新项</span>
            </li>
            <li>
              <span class="bot-model-label">Instance Bot</span>
              <strong>文档维护</strong>
              <span class="bot-model-version">复核文档改动与示例</span>
            </li>
          </ul>
          <figcaption>两个实例引用同一版清单，在各自的工作空间完成复核。</figcaption>
        </figure>
      </div>

      <section class="bot-research" :aria-labelledby="`${id}-research-title`">
        <h3 :id="`${id}-research-title`">双循环 · 让验证过的方法可以复用</h3>
        <ol>
          <li>
            <strong>内循环 · 实例试用新方法</strong>
            <p>复核 Bot 在产品发布空间试着验证下载链接，再用任务证据决定保留、调整还是撤回。</p>
            <span class="bot-research-arrow" aria-hidden="true">→</span>
          </li>
          <li>
            <strong>外循环 · 发布可选的类版本</strong>
            <p>经过证据核验和审批，可共享的检查方法可以发布为 ClassBot 清单 v2。</p>
          </li>
        </ol>
        <p class="bot-research-return"><span aria-hidden="true">↶</span><span>现有实例继续使用原版清单。各空间可以显式采用 v2，带着新版清单开始下一轮任务。</span></p>
        <p class="bot-research-note">Bot Studio Meta-Harness 技术报告记录了实例隔离、可选发布和显式采用等 35 项机制复验，并讨论了 Tan 等人的 MetaRSI / RSI²。</p>
        <div class="bot-research-links">
          <a class="bot-model-link" :href="reportHref">阅读 Bot Studio 论文（PDF）</a>
          <a class="bot-model-link" href="https://arxiv.org/abs/2609.06396v2">MetaRSI 相关论文</a>
        </div>
      </section>
    </div>
  </section>
</template>
