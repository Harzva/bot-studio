<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useData, withBase } from 'vitepress'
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
const statusHref = withBase('/guide/status.html')
const contributingHref = withBase('/development/contributing.html')
const repositoryHref = 'https://github.com/Harzva/openbot'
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
      { label: '模型与设备', href: withBase('/#models') },
      { label: '支持范围', href: statusHref },
    ],
  },
  {
    id: 'docs-deployment',
    title: '文档与部署',
    links: [
      { label: '快速开始', href: startHref },
      { label: '使用指南', href: docsHref },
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
      { label: 'GitHub 源码', href: repositoryHref, external: true },
      { label: '参与贡献', href: contributingHref },
      { label: '版本记录', href: withBase('/development/changelog.html') },
      { label: '架构设计', href: withBase('/concepts/architecture.html') },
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
        <a class="landing-brand" :href="withBase('/')" aria-label="OpenBot 首页" @click="closeNavigation">
          <img :src="withBase('/openbot-mark.svg')" alt="" width="34" height="34">
          <span>OpenBot</span>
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
          <a href="#models" @click="closeNavigation">模型与设备</a>
          <a href="#platforms" @click="closeNavigation">平台与下载</a>
          <a :href="docsHref" @click="closeNavigation">文档</a>
          <a :href="repositoryHref" target="_blank" rel="noreferrer" @click="closeNavigation">GitHub</a>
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
          <h1 id="landing-title">把事情，交给你的 Bot 团队。</h1>
          <p>一个主脑，和一群各有所长的伙伴。分工、执行、汇总，在一个对话里完成。</p>
          <div class="landing-actions">
            <a class="landing-button landing-button-primary" :href="startHref">开始使用</a>
            <a class="landing-button landing-button-secondary" href="#product-experience">在线体验</a>
          </div>
        </div>

        <ProductExperience />
      </section>

      <section id="features" class="landing-section landing-delegation landing-delegation--motion" aria-labelledby="delegation-title">
        <div class="landing-section-copy">
          <h2 id="delegation-title">一句交办，伙伴们分头行动。</h2>
          <p>主脑守住目标，把清楚的小任务交给伙伴；伙伴各自完成，再把结果交回来。以下角色仅用于说明可配置的分工。</p>
        </div>
        <BotMotionShowcase />
      </section>

      <section id="screens" class="landing-screen-section" aria-labelledby="screens-title">
        <div class="landing-screen-inner">
          <div class="landing-section-copy">
            <h2 id="screens-title">打开屏幕，知道工作进行到哪。</h2>
            <p>处理网页任务时，打开对应工作屏查看当前页面。需要登录或人工判断时，接过这一屏；处理完再交还。</p>
          </div>

          <ol class="screen-handoff" aria-label="工作屏幕的使用方式">
            <li><strong>查看</strong><span>确认当前页面</span></li>
            <li><strong>接管</strong><span>处理需要你判断的部分</span></li>
            <li><strong>交还</strong><span>Bot 基于新画面继续</span></li>
          </ol>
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

      <section id="platforms" class="landing-section landing-platforms" aria-labelledby="platforms-title">
        <div class="landing-section-copy">
          <h2 id="platforms-title">选择适合你的设备</h2>
          <p>Mac 提供公开预览版；Android 正在开发中，Windows 与 iOS 的状态和进展也在这里说明。</p>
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
            <p>OpenBot 不包含模型额度。你连接的服务账户决定可用额度与费用。</p>
          </details>
          <details>
            <summary>现在怎样开始？</summary>
            <p>Mac 已有公开预览版；也可以从源码启动，按<a :href="startHref">开始指南</a>完成首次对话并连接自己的模型服务。详细能力见<a :href="statusHref">支持范围</a>。</p>
          </details>
        </div>
      </section>

      <CompanionField :start-href="startHref" />
    </main>

    <footer class="landing-footer">
      <div class="landing-footer-inner">
        <div class="landing-footer-main">
          <div class="landing-footer-intro">
            <a class="landing-brand footer-brand" :href="withBase('/')" aria-label="OpenBot 首页">
              <img :src="withBase('/openbot-mark.svg')" alt="" width="34" height="34" loading="lazy">
              <span>OpenBot</span>
            </a>
            <p class="landing-footer-tagline">把工作交给伙伴，再回来查看结果。</p>
            <p class="landing-footer-description">在自己的电脑或服务器上运行，按 Bot 选择模型与执行器。</p>
            <a class="landing-footer-start" :href="startHref">开始使用</a>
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
