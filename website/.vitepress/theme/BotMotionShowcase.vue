<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { withBase } from 'vitepress'
import { useAmbientMotion } from './useAmbientMotion'

type Role = {
  key: string
  name: string
  avatar: string
  description: string
}

const roleRows: Array<{ id: string; label: string; note: string; direction: 'forward' | 'return'; roles: Role[] }> = [
  {
    id: 'coordination',
    label: '主脑与执行',
    note: '示例角色',
    direction: 'forward',
    roles: [
      { key: 'brain', name: 'HarvisBrain', avatar: 'brain', description: '拆解与汇总' },
      { key: 'scout', name: 'ScoutBot', avatar: 'scout', description: '核对来源' },
      { key: 'design', name: 'DesignBot', avatar: 'design', description: '检查界面' },
      { key: 'writer', name: 'WriterBot', avatar: 'writer', description: '整理说明' },
      { key: 'planner', name: 'PlannerBot', avatar: 'planner', description: '拆解步骤' },
    ],
  },
  {
    id: 'delivery',
    label: '复核与交付',
    note: '示例角色',
    direction: 'return',
    roles: [
      { key: 'analyst', name: 'AnalystBot', avatar: 'analyst', description: '分析数据' },
      { key: 'developer', name: 'DeveloperBot', avatar: 'developer', description: '实现代码' },
      { key: 'reviewer', name: 'ReviewerBot', avatar: 'reviewer', description: '检查变更' },
      { key: 'translator', name: 'TranslatorBot', avatar: 'translator', description: '翻译内容' },
      { key: 'assistant', name: 'AssistantBot', avatar: 'assistant', description: '归整事项' },
    ],
  },
]

const phases = [
  { id: 'dispatch', label: 'HarvisBrain 拆解并分派任务' },
  { id: 'working', label: 'ScoutBot 与 DesignBot 并行处理' },
  { id: 'summary', label: 'HarvisBrain 汇总结果' },
] as const

const phaseIndex = ref(0)
const currentPhase = computed(() => phases[phaseIndex.value]!)
const flowEpoch = ref(0)
const {
  rootElement, motionState, motionEnabled, systemReduced, inViewport, interactionPaused,
  toggleMotion: setMotionPreference,
} = useAmbientMotion()
const roleAvatarLoading = ref<'lazy' | 'eager'>('lazy')
// A clipped role may enter on the next animation frame even if Chrome has
// deferred its image. Load the rows together when the showcase comes into view.
watch(inViewport, visible => {
  if (visible) roleAvatarLoading.value = 'eager'
})
const PHASE_INTERVAL_MS = 4_800
let phaseTimer: ReturnType<typeof setInterval> | undefined

function syncInteractionPause() {
  const rows = rootElement.value?.querySelectorAll<HTMLElement>('[data-motion-row]')
  interactionPaused.value = Boolean(rows && [...rows].some((row) => row.matches(':hover, :focus-within')))
}

function advancePhase() {
  const nextIndex = (phaseIndex.value + 1) % phases.length
  if (nextIndex === 0) flowEpoch.value += 1
  phaseIndex.value = nextIndex
}

watch(motionState, (state) => {
  if (phaseTimer) clearInterval(phaseTimer)
  phaseTimer = undefined
  if (state === 'running') phaseTimer = setInterval(advancePhase, PHASE_INTERVAL_MS)
}, { immediate: true })

onBeforeUnmount(() => {
  if (phaseTimer) clearInterval(phaseTimer)
})
</script>

<template>
  <section
    ref="rootElement"
    class="bot-motion"
    aria-labelledby="bot-motion-title"
    :data-motion-state="motionState"
    :data-flow-epoch="flowEpoch"
  >
    <div class="bot-motion__heading">
      <div>
        <p class="bot-motion__eyebrow">角色示意</p>
        <h3 id="bot-motion-title">从分工，到结果，再回到主脑。</h3>
      </div>
      <button
        class="bot-motion__toggle"
        type="button"
        :aria-pressed="motionEnabled && !systemReduced"
        :aria-label="systemReduced ? '系统已减少动态效果' : motionEnabled ? '暂停首页动态效果' : '播放首页动态效果'"
        :disabled="systemReduced"
        data-motion-toggle
        @click="setMotionPreference"
      >
        <svg v-if="motionEnabled && !systemReduced" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
          <path d="M7 5v10M13 5v10" />
        </svg>
        <svg v-else-if="systemReduced" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
          <circle cx="10" cy="10" r="7" />
          <path d="m5 15 10-10" />
        </svg>
        <svg v-else viewBox="0 0 20 20" aria-hidden="true" focusable="false">
          <path d="m7 4 9 6-9 6V4Z" />
        </svg>
        <span>{{ systemReduced ? '系统减少动态' : motionEnabled ? '暂停动态' : '播放动态' }}</span>
      </button>
    </div>

    <div class="bot-motion__belts" aria-label="Bot 角色示例">
      <div v-for="row in roleRows" :key="row.id" class="bot-motion__rail">
        <div class="bot-motion__rail-label" aria-hidden="true">
          <span class="bot-motion__rail-mark"></span>
          <span>
            <strong>{{ row.label }}</strong>
            <small>{{ row.note }}</small>
          </span>
        </div>

        <div
          class="bot-motion__window"
          data-motion-row
          role="group"
          tabindex="0"
          :aria-label="`${row.label}角色示例。聚焦此区域可暂停移动。`"
          @pointerenter="syncInteractionPause"
          @pointerleave="syncInteractionPause"
          @focusin="syncInteractionPause"
          @focusout="syncInteractionPause"
        >
          <div class="bot-motion__track" data-motion-track :data-motion-track-direction="row.direction">
            <ul class="bot-motion__group" data-motion-group="canonical">
              <li v-for="role in row.roles" :key="role.key" class="bot-motion__role" :data-bot-key="role.avatar">
                <img :src="withBase(`/experience/avatars/${role.avatar}.svg`)" alt="" width="40" height="40" :loading="roleAvatarLoading">
                <span class="bot-motion__role-copy">
                  <strong>{{ role.name }}</strong>
                  <small>{{ role.description }}</small>
                </span>
              </li>
            </ul>
            <ul class="bot-motion__group" data-motion-group="clone" aria-hidden="true" inert>
              <li v-for="role in row.roles" :key="`clone-${role.key}`" class="bot-motion__role" :data-bot-key="role.avatar">
                <img :src="withBase(`/experience/avatars/${role.avatar}.svg`)" alt="" width="40" height="40" :loading="roleAvatarLoading">
                <span class="bot-motion__role-copy">
                  <strong>{{ role.name }}</strong>
                  <small>{{ role.description }}</small>
                </span>
              </li>
            </ul>
          </div>
        </div>
      </div>
    </div>

    <div class="bot-motion__flow" data-flow-sequence="dispatch,working,summary">
      <div class="bot-motion__flow-heading">
        <div>
          <p class="bot-motion__eyebrow">协作顺序</p>
          <h4>派发 · 并行处理 · 汇总</h4>
        </div>
        <p class="bot-motion__phase" :data-flow-current="currentPhase.id" :data-flow-phase="currentPhase.id" :data-flow-epoch="flowEpoch" :data-flow-interval-ms="PHASE_INTERVAL_MS">
          <span>当前示例阶段</span>{{ currentPhase.label }}
        </p>
      </div>

      <ol class="bot-motion__steps" data-flow-sequence="dispatch,working,summary">
        <li class="bot-motion__step" data-flow-phase="dispatch" :class="{ 'is-current': currentPhase.id === 'dispatch' }" :aria-current="currentPhase.id === 'dispatch' ? 'step' : undefined">
          <span class="bot-motion__step-label">01 <span>拆解与分派</span></span>
          <div class="bot-motion__actor">
            <img :src="withBase('/experience/avatars/brain.svg')" alt="" width="44" height="44" loading="lazy">
            <span><strong>HarvisBrain</strong><small>明确目标，拆出小任务</small></span>
          </div>
        </li>

        <li class="bot-motion__connector" data-flow-link="dispatch-working" :class="{ 'is-active': currentPhase.id === 'dispatch' }" aria-hidden="true">
          <svg viewBox="0 0 24 24" focusable="false"><path d="M4 12h15m-6-6 6 6-6 6" /></svg>
          <span></span>
        </li>

        <li class="bot-motion__step bot-motion__step--partners" data-flow-phase="working" :class="{ 'is-current': currentPhase.id === 'working' }" :aria-current="currentPhase.id === 'working' ? 'step' : undefined">
          <span class="bot-motion__step-label">02 <span>伙伴并行处理</span></span>
          <div class="bot-motion__partners">
            <div class="bot-motion__actor">
              <img :src="withBase('/experience/avatars/scout.svg')" alt="" width="40" height="40" loading="lazy">
              <span><strong>ScoutBot</strong><small>核对来源</small></span>
            </div>
            <div class="bot-motion__actor">
              <img :src="withBase('/experience/avatars/design.svg')" alt="" width="40" height="40" loading="lazy">
              <span><strong>DesignBot</strong><small>检查界面</small></span>
            </div>
          </div>
        </li>

        <li class="bot-motion__connector" data-flow-link="working-summary" :class="{ 'is-active': currentPhase.id === 'summary' }" aria-hidden="true">
          <svg viewBox="0 0 24 24" focusable="false"><path d="M4 12h15m-6-6 6 6-6 6" /></svg>
          <span></span>
        </li>

        <li class="bot-motion__step" data-flow-phase="summary" :class="{ 'is-current': currentPhase.id === 'summary' }" :aria-current="currentPhase.id === 'summary' ? 'step' : undefined">
          <span class="bot-motion__step-label">03 <span>汇总结果</span></span>
          <div class="bot-motion__actor">
            <img :src="withBase('/experience/avatars/brain.svg')" alt="" width="44" height="44" loading="lazy">
            <span><strong>HarvisBrain</strong><small>整理伙伴的结果</small></span>
          </div>
        </li>
      </ol>
      <p class="bot-motion__disclosure">角色名称与分工是可配置示例；此动画仅展示协作顺序，不会执行任务。</p>
    </div>
  </section>
</template>
