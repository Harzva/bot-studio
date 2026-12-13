<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useData, withBase } from 'vitepress'
import AgentNetwork from './AgentNetwork.vue'
import BotMotionShowcase from './BotMotionShowcase.vue'
import ProductExperience from './ProductExperience.vue'
import CompanionField from './CompanionField.vue'
import PlatformCards from './PlatformCards.vue'

const { isDark } = useData()
const menuOpen = ref(false)
const themeMounted = ref(false)
const displayedDark = computed(() => themeMounted.value && isDark.value)
const themeAction = computed(() => displayedDark.value ? '切换到浅色模式' : '切换到深色模式')
onMounted(() => { themeMounted.value = true })
const startHref = withBase('/guide/quickstart.html')
const docsHref = withBase('/guide/overview.html')
const usageHref = withBase('/guide/using-bot-studio.html')
const reportHref = withBase('/development/architecture-report.html')
const integrateHref = withBase('/development/integrate-and-publish.html')
const statusHref = withBase('/guide/status.html')
const architectureHref = withBase('/concepts/architecture.html')
const harnessHref = withBase('/guide/harness.html')
const contributingHref = withBase('/development/contributing.html')
const repositoryHref = 'https://github.com/Harzva/bot-studio'

type ApiLayerSpec = {
  id: 'L1' | 'L2' | 'L3' | 'L4'
  badge: string
  title: string
  unit: string
  summary: string
  studioRole: string
}

const apiLayers: ApiLayerSpec[] = [
  {
    id: 'L1',
    badge: 'L1',
    title: '大模型 API',
    unit: '按单次推理返回',
    summary: '提供语言理解、推理与生成，本身不持有任务上下文、目录权限或持久状态。',
    studioRole: '作为可替换的认知引擎，由每个 Bot 独立选择并从宿主注入凭据。',
  },
  {
    id: 'L2',
    badge: 'L2',
    title: '工具 API',
    unit: '按单次原子能力返回',
    summary: '把网页检索、正文抓取、文档识别等封装为标准化能力，加速感知与检索。',
    studioRole: '作为内置加速器接入，宿主托管凭据与出站校验，避免渲染层接触密钥。',
  },
  {
    id: 'L3',
    badge: 'L3',
    title: 'Agent API',
    unit: '按单程任务循环运行',
    summary: '把单次命令或代码修改跑通至收尾，适合在明确目录内完成一次作业。',
    studioRole: '对应 Bot 绑定的执行内核（如 DSH、Codex、Kimi），专注把单个任务做深。',
  },
  {
    id: 'L4',
    badge: 'L4',
    title: 'Bot API · BotEngine',
    unit: '持续身份、多端派单与可验交付',
    summary: '接管 Agent 的最后一公里：身份常驻、审批边界、异常恢复与跨入口履约。',
    studioRole: 'BotStudio 的核心定位——把多个伙伴能力变成可被外部直接调用的真实伙伴。',
  },
]
const activeLayerId = ref<ApiLayerSpec['id']>('L4')
const activeLayer = computed(() => apiLayers.find(item => item.id === activeLayerId.value) ?? apiLayers[3])
type FooterLink = { label: string; href: string; external?: boolean }
type FooterGroup = { id: string; title: string; links: FooterLink[] }

const footerGroups: FooterGroup[] = [
  {
    id: 'product',
    title: '产品',
    links: [
      { label: '在线体验', href: withBase('/#product-experience') },
      { label: '团队协作', href: withBase('/#features') },
      { label: '工作屏幕', href: withBase('/#screens') },
      { label: '运行底座', href: withBase('/#runtime') },
      { label: '模型与设备', href: withBase('/#models') },
      { label: '产品对比', href: withBase('/compare.html') },
      { label: '支持范围', href: statusHref },
    ],
  },
  {
    id: 'docs-deployment',
    title: '文档与部署',
    links: [
      { label: '快速开始', href: startHref },
      { label: 'BotStudio 使用指南', href: usageHref },
      { label: '部署方式', href: withBase('/deployment/overview.html') },
      { label: '自建 Linux Node', href: withBase('/deployment/self-host.html') },
      { label: '连接与网络', href: withBase('/deployment/network.html') },
    ],
  },
  {
    id: 'models-executors',
    title: '模型与执行器',
    links: [
      { label: '接入模型', href: withBase('/guide/models.html') },
      { label: '本机智能体', href: withBase('/guide/quickstart.html#复用本机智能体') },
      { label: 'DSH 与 Pi 内核', href: withBase('/guide/harness.html#当前内核') },
      { label: '组合检测', href: withBase('/guide/harness.html#验证当前组合') },
      { label: '配置参考', href: withBase('/reference/configuration.html') },
    ],
  },
  {
    id: 'open-source',
    title: '开源共创',
    links: [
      { label: '主仓源码', href: repositoryHref, external: true },
      { label: '参与贡献', href: contributingHref },
      { label: '版本更新日志', href: withBase('/changelog/') },
      { label: '架构设计', href: withBase('/concepts/architecture.html') },
      { label: '技术架构报告', href: reportHref },
      { label: '接入 Bot 与发布连接器', href: integrateHref },
      { label: '公开工具', href: withBase('/tools.html') },
    ],
  },
]

function toggleTheme() {
  isDark.value = !isDark.value
}

function closeNavigation() {
  menuOpen.value = false
}
</script>

<template>
  <div class="product-landing">
    <a class="landing-skip" href="#main-content">跳到主要内容</a>

    <header class="landing-header">
      <div class="landing-header-inner">
        <a class="landing-brand" :href="withBase('/')" aria-label="BotStudio 首页" @click="closeNavigation">
          <img :src="withBase('/openbot-mark.svg')" alt="" width="34" height="34">
          <span>BotStudio</span>
        </a>

        <button
          class="landing-menu-toggle"
          type="button"
          :aria-expanded="menuOpen"
          aria-controls="product-primary-navigation"
          :aria-label="menuOpen ? '关闭导航' : '打开导航'"
          @click="menuOpen = !menuOpen"
        >
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path v-if="!menuOpen" d="M3 5h14M3 10h14M3 15h14" />
            <path v-else d="m4 4 12 12M16 4 4 16" />
          </svg>
        </button>

        <nav
          id="product-primary-navigation"
          class="landing-navigation"
          :class="{ 'is-open': menuOpen }"
          aria-label="产品导航"
        >
          <a href="#features" @click="closeNavigation">协作方式</a>
          <a href="#screens" @click="closeNavigation">工作屏幕</a>
          <a href="#runtime" @click="closeNavigation">运行底座</a>
          <a href="#models" @click="closeNavigation">模型与设备</a>
          <a href="#platforms" @click="closeNavigation">平台与下载</a>
          <a :href="withBase('/compare.html')" @click="closeNavigation">产品对比</a>
          <a :href="withBase('/agent-os/')" @click="closeNavigation">Agent OS</a>
          <a :href="withBase('/evolution/')" @click="closeNavigation">演进史</a>
          <a :href="withBase('/blog/')" @click="closeNavigation">博客</a>
          <a :href="withBase('/changelog/')" @click="closeNavigation">更新日志</a>
          <a :href="withBase('/download/')" @click="closeNavigation">下载</a>
          <a :href="docsHref" @click="closeNavigation">文档</a>
          <a :href="repositoryHref" target="_blank" rel="noreferrer" @click="closeNavigation">GitHub 主仓</a>
        </nav>

        <button
          class="VPSwitchAppearance landing-theme-toggle"
          type="button"
          :aria-label="themeAction"
          :title="themeAction"
          :aria-pressed="displayedDark"
          @click="toggleTheme"
        >
          <svg v-if="!displayedDark" viewBox="0 0 20 20" aria-hidden="true">
            <circle cx="10" cy="10" r="3.2" />
            <path d="M10 1.7v2M10 16.3v2M18.3 10h-2M3.7 10h-2m14.16-5.86-1.42 1.42M5.56 14.44l-1.42 1.42m11.72 0-1.42-1.42M5.56 5.56 4.14 4.14" />
          </svg>
          <svg v-else viewBox="0 0 20 20" aria-hidden="true">
            <path d="M16.6 12.2A7 7 0 0 1 7.8 3.4 7.1 7.1 0 1 0 16.6 12.2Z" />
          </svg>
        </button>
      </div>
    </header>

    <main id="main-content" class="landing-main">
      <section class="landing-hero" aria-labelledby="landing-title">
        <div class="landing-hero-copy">
          <h1 id="landing-title">交给 Bot 处理，在原会话直接收结果。</h1>
          <p>在自己的 Mac 上组建 Bot 团队。交办任务、审批关键操作、查看浏览器工作屏，进度和成果回到原来的会话。</p>
          <div class="landing-actions">
            <a class="landing-button landing-button-primary" :href="startHref">按指南开始使用</a>
            <a class="landing-button landing-button-secondary" href="#product-experience">在线预览界面</a>
            <a class="landing-button landing-button-secondary" href="#agent-network">看 Agent 怎样接力</a>
          </div>
        </div>

        <ProductExperience />
      </section>

      <AgentNetwork />

      <section id="features" class="landing-section landing-delegation landing-delegation--motion" aria-labelledby="delegation-title">
        <div class="landing-section-copy">
          <h2 id="delegation-title">拆给伙伴分头做，结果汇总回来。</h2>
          <p>主脑守住目标并派发小任务，各伙伴独立完成后把结果带回主线；以下角色示意可配置的分工。</p>
        </div>
        <a class="landing-button landing-button-secondary" :href="withBase('/bot-as-anything/index.html')">探索 Bot as Anything 的接入场景</a>
        <BotMotionShowcase />
      </section>

      <section id="screens" class="landing-screen-section" aria-labelledby="screens-title">
        <div class="landing-screen-inner">
          <div class="landing-section-copy">
            <h2 id="screens-title"><span style="white-space:nowrap">交给 Bot</span> → <span style="white-space:nowrap">查看进度</span> → <span style="white-space:nowrap">在原会话收结果</span></h2>
            <p>发起任务后随时查看实时进度与工作屏幕；需要人工登录或确认时接管处理，交还后继续完成并把结果放回原对话。</p>
          </div>

          <ol class="screen-handoff" aria-label="核心使用流程">
            <li><strong>1. 交给 Bot</strong><span>在对话里说清目标、参考文件或工作目录，分派对应伙伴执行。</span></li>
            <li><strong>2. 查看进度</strong><span>在执行记录和工作屏看当前步骤；需要登录或人工判断时接管再交还。</span></li>
            <li><strong>3. 原会话收结果</strong><span>交付文件、草稿与确认记录落回同一条对话，不丢失原有草稿和上下文。</span></li>
          </ol>
        </div>
      </section>

      <section id="runtime" class="landing-section landing-runtime" aria-labelledby="runtime-title">
        <div class="landing-runtime-head">
          <div class="landing-section-copy">
            <h2 id="runtime-title">打通 AI Agent 最后一公里的 BotEngine 运行底座</h2>
            <p>大模型负责思考，Harness 负责单程执行；BotStudio 守在更贴近工作的 Runtime 层，把身份常驻、零推理成本的确定性动作、人工审批边界与真实交付落回桌面上。</p>
          </div>
          <div class="landing-runtime-links">
            <a class="landing-button landing-button-secondary" :href="architectureHref">查看架构总览</a>
            <a class="landing-button landing-button-secondary" :href="harnessHref">了解 DSH 与执行内核</a>
          </div>
        </div>

        <div class="runtime-grid">
          <article class="runtime-card" aria-label="接口四层演进">
            <h3>四层接口演进（L1 → L4）</h3>
            <p class="runtime-sub">每一层解决不同粒度的问题：L4 Bot API 并不是替代模型或执行器，而是把前三层稳定地组织成可交付的数字员工。</p>
            <div class="runtime-layer-tabs" role="tablist" aria-label="选择 API 层级">
              <button
                v-for="item in apiLayers"
                :key="item.id"
                :id="`runtime-tab-${item.id}`"
                type="button"
                role="tab"
                class="runtime-tab"
                :class="{ 'is-active': activeLayerId === item.id }"
                :aria-selected="activeLayerId === item.id"
                aria-controls="runtime-layer-panel"
                @click="activeLayerId = item.id"
              >
                <span>{{ item.badge }}</span>
                <strong>{{ item.title }}</strong>
              </button>
            </div>
            <div
              id="runtime-layer-panel"
              class="runtime-layer-panel"
              role="tabpanel"
              :aria-labelledby="`runtime-tab-${activeLayer.id}`"
            >
              <div class="runtime-layer-meta">{{ activeLayer.badge }} · {{ activeLayer.unit }}</div>
              <p><strong>能力重心：</strong>{{ activeLayer.summary }}</p>
              <p><strong>在 BotStudio 中的角色：</strong>{{ activeLayer.studioRole }}</p>
            </div>
          </article>

          <article class="runtime-card" aria-label="四层装配与三视角组织">
            <h3>DSH 四层概念 × 三视角工作台</h3>
            <p class="runtime-sub">源码演进候选方向：区分能力包、装配档案、角色预设与零模型调用工作台，并以多视角串联日常协作、工程能力检查与文件成果核验。</p>
            <dl class="runtime-spec-list">
              <div>
                <dt>Bundle（能力包） · Profile（装配档案）</dt>
                <dd>外部能力包保持纯净目录与清晰来源，不同伙伴各自保存身份、权限、记忆与宿主托管密钥。</dd>
              </div>
              <div>
                <dt>Agent Preset（预设） · Workbench（工作台）</dt>
                <dd>高频面板操作直达确定性执行通道，无需反复消耗大模型推理即可完成日常检查与审批控制。</dd>
              </div>
              <div>
                <dt>BOT · 任务会话 · 文件交付（三视角协同）</dt>
                <dd>按数字员工、固定执行器五态能力真值、以及交付物回执三条脉络互相关联，避免配置幻觉。</dd>
              </div>
            </dl>
          </article>
        </div>
      </section>

      <section id="models" class="landing-section landing-models" aria-labelledby="models-title">
        <div class="landing-section-copy">
          <h2 id="models-title">你熟悉的模型，你自己的设备。</h2>
          <p>模型由你选，工作在自己的 Mac 或自建节点上运行。</p>
        </div>
        <dl class="model-details">
          <div>
            <dt>模型与工具</dt>
            <dd>连接你自己的兼容 API，或使用已支持的本机智能体。</dd>
          </div>
          <div>
            <dt>运行设备</dt>
            <dd>先在 Mac 本地运行；需要远程执行时，再连接自建节点。</dd>
          </div>
        </dl>
      </section>

      <section id="integrations" class="landing-section landing-models">
        <div class="landing-section-copy">
          <h2>使用 Bot，连接 Bot，发布自己的应用</h2>
        </div>
        <dl class="model-details">
          <div>
            <dt>组建自己的 Bot 团队</dt>
            <dd>新建 Bot，接入模型或绑定本机智能体，再交办第一项任务。 <a :href="usageHref">BotStudio 使用指南</a></dd>
          </div>
          <div>
            <dt>了解 Bot 的运行方式</dt>
            <dd>从运行时到渠道，了解宿主如何管理身份、权限与回执，以及各项开源集成的使用范围。 <a :href="reportHref">技术架构报告</a></dd>
          </div>
          <div>
            <dt>把应用带到智能体平台</dt>
            <dd>用 AgentApp Connector 为已有的 MCP 应用生成 WorkBuddy 等平台的配置，准备豆包工作等平台的申报材料。开发者按平台流程提交，由平台审核。 <a :href="integrateHref">接入 Bot 与发布连接器</a></dd>
          </div>
        </dl>
      </section>

      <section id="platforms" class="landing-section landing-platforms" aria-labelledby="platforms-title">
        <div class="landing-section-copy">
          <h2 id="platforms-title">选择适合你的设备</h2>
          <p>搭载 Apple 芯片的 Mac 可下载安装包。Windows 11 x64 提供 Workflow 预览，移动端安装和连接方式见平台说明。</p>
        </div>
        <PlatformCards id-prefix="landing-platform" />
      </section>

      <section id="questions" class="landing-faq" aria-labelledby="questions-title">
        <h2 id="questions-title">开始之前</h2>
        <div class="faq-list">
          <details>
            <summary>需要云服务器吗？</summary>
            <p>不需要。可以先在 Mac 本机使用；需要远程执行时，再连接自己的 Linux 或 Docker 节点。</p>
          </details>
          <details>
            <summary>模型费用由谁承担？</summary>
            <p>BotStudio 不包含模型额度。你连接的服务账户决定可用额度与费用。</p>
          </details>
          <details>
            <summary>现在怎样开始？</summary>
            <p>任何人都可以在本页体验示例 Bot，演示不运行真实任务。下载适合你的安装包后，可按<a :href="startHref">快速开始</a>配置模型并完成首次对话。各入口的验证记录见<a :href="statusHref">支持范围</a>。</p>
          </details>
        </div>
      </section>

      <CompanionField :start-href="startHref" />
    </main>

    <footer class="landing-footer">
      <div class="landing-footer-inner">
        <div class="landing-footer-main">
          <div class="landing-footer-intro">
            <a class="landing-brand footer-brand" :href="withBase('/')" aria-label="BotStudio 首页">
              <img :src="withBase('/openbot-mark.svg')" alt="" width="34" height="34" loading="lazy">
              <span>BotStudio</span>
            </a>
            <p class="landing-footer-tagline">在自己的设备上运行，让伙伴各司其职。</p>
            <p class="landing-footer-description">按 Bot 选配模型与执行器，本机保留任务记录。选择自建节点时，节点管理自己的执行资料。</p>
          </div>

          <div class="landing-footer-columns">
            <nav
              v-for="group in footerGroups"
              :key="group.id"
              class="landing-footer-group"
              :aria-labelledby="`landing-footer-${group.id}`"
            >
              <h2 :id="`landing-footer-${group.id}`">{{ group.title }}</h2>
              <ul>
                <li v-for="link in group.links" :key="link.label">
                  <a
                    :href="link.href"
                    :target="link.external ? '_blank' : undefined"
                    :rel="link.external ? 'noreferrer' : undefined"
                  >{{ link.label }}</a>
                </li>
              </ul>
            </nav>
          </div>
        </div>

        <div class="landing-footer-bottom">
          <span class="landing-license">MIT 开源 · 预览阶段</span>
        </div>
      </div>
    </footer>
  </div>
</template>
