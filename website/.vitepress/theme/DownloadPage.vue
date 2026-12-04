<script setup>
import { withBase } from 'vitepress'
import releases from '../../public/downloads/releases.json'

const platforms = Object.fromEntries(releases.platforms.map(platform => [platform.id, platform]))
const windows = platforms.windows.packages[0]
const mac = platforms.macos.packages[0]
const android = platforms.android.packages[0]
const ios = platforms.ios.packages[0]
const harmony = platforms.harmonyos.packages[0]
const archives = releases.platforms.flatMap(platform => platform.packages.slice(1).filter(asset => asset.url))

function size(asset) {
  return (asset.bytes / 1_000_000).toFixed(2) + ' MB'
}

function isExternal(asset) {
  return /^https:\/\//.test(asset.url)
}

function packageHref(asset) {
  return isExternal(asset) ? asset.url : withBase('/downloads/' + asset.name)
}
</script>

<template>
  <main class="download-page" aria-labelledby="downloads-title">
    <div class="download-container">
      <header class="download-intro">
        <h1 id="downloads-title">下载 BotStudio</h1>
        <p>选择你的设备，查看可用的安装包与系统要求。</p>
      </header>

      <div class="desktop-downloads" aria-label="桌面安装包">
        <section id="windows" class="desktop-section" aria-labelledby="windows-title">
          <h2 id="windows-title">Windows</h2>
          <ul class="package-meta" role="list" aria-label="安装包信息">
            <li>{{ windows.version }}</li>
            <li>{{ windows.testedOn }}</li>
            <li>EXE · {{ size(windows) }}</li>
          </ul>
          <p id="windows-note" class="download-note"><strong>Workflow 未签名预览</strong>。Windows 或浏览器可能显示安全提示。</p>
          <a class="download-button primary-download" :href="packageHref(windows)" :download="isExternal(windows) ? undefined : ''" aria-describedby="windows-note">下载 Windows 安装包</a>

          <details class="download-details">
            <summary>安装说明与校验值</summary>
            <div class="detail-body">
              <p>已在 Windows 11 x64 实机验证安装、网页派单以及回执回读。较长的临时目录可能影响安装。</p>
              <p>SHA-256 <code>{{ windows.sha256 }}</code></p>
              <p>在安装包所在目录打开 PowerShell，运行 <code>Get-FileHash .\{{ windows.name }} -Algorithm SHA256</code> 核对。</p>
            </div>
          </details>
        </section>

        <section id="macos" class="desktop-section" aria-labelledby="macos-title">
          <h2 id="macos-title">macOS</h2>
          <ul class="package-meta" role="list" aria-label="安装包信息">
            <li>{{ mac.version }}</li>
            <li>Apple Silicon (arm64)</li>
            <li>DMG · {{ size(mac) }}</li>
          </ul>
          <p id="macos-note" class="download-note"><strong>公开发行</strong>。适用于搭载 Apple 芯片的 Mac。</p>
          <a class="download-button pilot-download" :href="packageHref(mac)" aria-describedby="macos-note">下载 macOS 安装包</a>

          <details class="download-details">
            <summary>安装说明与校验值</summary>
            <div class="detail-body">
              <p v-if="mac.releaseDate">发布于 <time :datetime="mac.releaseDate">{{ mac.releaseDate }}</time>。</p>
              <p>安装包 <code>{{ mac.name }}</code>。Intel 芯片 Mac 暂无安装包。</p>
              <p>SHA-256 <code>{{ mac.sha256 }}</code></p>
              <p><a :href="platforms.macos.releaseUrl">查看 GitHub 发布与校验清单</a></p>
              <p><a :href="withBase('/guide/quickstart.html')">查看本机快速开始</a></p>
            </div>
          </details>
        </section>
      </div>

      <p class="release-note">Windows 版支持从工作流网页发起任务和查看进度，Agent 可以读取同一份回执。</p>

      <section class="mobile-downloads" aria-labelledby="mobile-downloads-title">
        <h2 id="mobile-downloads-title">移动设备</h2>

        <section id="android" class="mobile-row" aria-labelledby="android-title">
          <div class="mobile-summary">
            <div>
              <h3 id="android-title">Android</h3>
              <p><template v-if="android.minimumOsVersion">Android {{ android.minimumOsVersion }} 及以上 · </template>{{ android.version }} · APK {{ size(android) }}</p>
            </div>
            <a class="download-button mobile-button" :href="packageHref(android)" download>下载 Android 预览 APK</a>
          </div>
          <details class="download-details">
            <summary>连接方式与校验值</summary>
            <div class="detail-body">
              <p>让手机与 Mac 连到同一局域网，在 Mac 端进入「设置 → 应用连接 → 手机网页」，生成配对链接。在 Android 上选择「连接设备 → Mac」，粘贴链接并确认。</p>
              <p>SHA-256 <code>{{ android.sha256 }}</code></p>
            </div>
          </details>
        </section>

        <section id="ios" class="mobile-row" aria-labelledby="ios-title">
          <div class="mobile-summary">
            <div>
              <h3 id="ios-title">iPhone 与 iPad</h3>
              <p id="ios-safari">在 Mac 生成手机网页配对二维码，用 Safari 扫码连接。</p>
              <p>{{ ios.version }} 原生预览仅适用于 iOS 模拟器。</p>
            </div>
            <a id="ios-native-preview" class="download-button mobile-button" :href="packageHref(ios)" download>下载 iOS 模拟器 ZIP</a>
          </div>
          <details class="download-details">
            <summary>Safari 连接、模拟器要求与校验值</summary>
            <div class="detail-body">
              <p>让手机与 Mac 连到同一局域网，在 Mac 的 BotStudio 中生成「手机网页」配对二维码，再用 Safari 打开。</p>
              <p>原生预览 {{ ios.version }}<template v-if="ios.build">（构建 {{ ios.build }}）</template>需 Mac、Xcode 和 iOS 模拟器<template v-if="ios.minimumOsVersion">（iOS {{ ios.minimumOsVersion }} 或更新版本）</template>。iPhone 与 iPad 原生版待开放。</p>
              <p>SHA-256 <code>{{ ios.sha256 }}</code></p>
            </div>
          </details>
        </section>

        <section id="harmonyos" class="mobile-row" aria-labelledby="harmonyos-title">
          <div class="mobile-summary">
            <div>
              <h3 id="harmonyos-title">HarmonyOS</h3>
              <p>{{ harmony.version }} · 调试 HAP，需匹配设备的签名配置</p>
            </div>
            <a class="download-button mobile-button" :href="packageHref(harmony)" download>下载 HarmonyOS 调试 HAP</a>
          </div>
          <details class="download-details">
            <summary>实机支持与校验值</summary>
            <div class="detail-body">
              <p>在华为平板 BKY-W10（HarmonyOS 4.2）验证配对和任务交办。公开市场发行仍在准备。</p>
              <p>SHA-256 <code>{{ harmony.sha256 }}</code></p>
            </div>
          </details>
        </section>
      </section>

      <details id="archive" class="download-details release-archive">
        <summary>旧版软件包与校验清单</summary>
        <div class="detail-body archive-body">
          <p class="verification-links">
            <a :href="withBase('/downloads/SHA256SUMS.txt')" download>SHA-256 校验清单</a>
            <a :href="withBase('/downloads/releases.json')" download>下载清单 JSON</a>
          </p>
          <ul>
            <li v-for="asset in archives" :key="asset.name">
              <a :href="packageHref(asset)" :download="isExternal(asset) ? undefined : ''">{{ asset.name }}</a>
            </li>
          </ul>
        </div>
      </details>

      <footer class="download-footer">
        <a :href="withBase('/guide/status.html')">支持范围</a>
        <a :href="withBase('/deployment/network.html')">设备连接与网络</a>
        <a :href="withBase('/deployment/self-host.html')">自建 Linux Node</a>
        <a :href="withBase('/#product-experience')">体验网页演示</a>
      </footer>
    </div>
  </main>
</template>

<style scoped>
.download-page {
  --canvas: #f8f7f3;
  --ink: #1c2724;
  --muted: #4f5e58;
  --rule: #c7d0c8;
  --accent: var(--vp-c-brand-1);
  --accent-hover: #0345cb;
  --on-accent: #fff;
  --focus: var(--accent);
  --code-bg: #eaece6;
  color: var(--ink);
  background: var(--canvas);
  font-family: var(--vp-font-family-base);
  padding-block: clamp(2.7rem, 6vw, 5rem) 3.25rem;
}

.dark .download-page {
  --canvas: #1b211e;
  --ink: #f0f3ec;
  --muted: #bac8bf;
  --rule: #4b5d52;
  --accent: var(--vp-c-brand-1);
  --accent-hover: #adc7ff;
  --on-accent: #17233a;
  --code-bg: #2e3a33;
}

.download-container {
  width: min(100% - 3rem, 68rem);
  margin-inline: auto;
}

.download-intro {
  margin-block-end: clamp(2rem, 5vw, 3.75rem);
}

.download-intro h1 {
  font-size: clamp(2.5rem, 6.5vw, 4.6rem);
  font-weight: 720;
  line-height: 1.12;
  letter-spacing: -.048em;
}

.download-intro p {
  margin-block-start: .85rem;
  color: var(--muted);
  font-size: clamp(1rem, 2vw, 1.18rem);
  line-height: 1.65;
}

.desktop-downloads {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  border-block: 1px solid var(--rule);
}

.desktop-section {
  min-width: 0;
  padding-block: 1.8rem .5rem;
}

.desktop-section:first-child {
  padding-inline-end: clamp(1.25rem, 4vw, 3.4rem);
  border-inline-end: 1px solid var(--rule);
}

.desktop-section:last-child {
  padding-inline-start: clamp(1.25rem, 4vw, 3.4rem);
}

.desktop-section h2,
.mobile-downloads h2 {
  font-size: clamp(1.65rem, 3vw, 2.1rem);
  font-weight: 690;
  line-height: 1.25;
  letter-spacing: -.032em;
}

.package-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: .35rem .7rem;
  margin-block: .75rem 0;
  color: var(--muted);
  font-size: .89rem;
  line-height: 1.55;
  font-variant-numeric: tabular-nums;
}

.package-meta li + li {
  padding-inline-start: .7rem;
  border-inline-start: 1px solid var(--rule);
}

.download-note {
  margin-block: .9rem .95rem;
  color: var(--muted);
  line-height: 1.6;
}

.download-note strong {
  color: var(--ink);
  font-weight: 650;
}

.download-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-block-size: 2.8rem;
  max-width: 100%;
  padding: .5rem 1rem;
  border: 1px solid var(--accent);
  border-radius: .45rem;
  color: var(--accent);
  font-size: .95rem;
  font-weight: 650;
  line-height: 1.4;
  text-align: center;
}

.download-button:hover {
  border-color: var(--accent-hover);
  color: var(--accent-hover);
  text-decoration: underline;
  text-underline-offset: .18em;
}

.primary-download {
  background: var(--accent);
  color: var(--on-accent);
}

.primary-download:hover {
  background: var(--accent-hover);
  color: var(--on-accent);
}

.download-details {
  margin-block-start: .75rem;
  color: var(--muted);
  line-height: 1.65;
}

.download-details summary {
  width: fit-content;
  min-block-size: 2.75rem;
  padding-block: .6rem;
  color: var(--accent);
  cursor: pointer;
  font-size: .9rem;
  font-weight: 600;
}

.download-details summary:hover {
  text-decoration: underline;
  text-underline-offset: .18em;
}

.detail-body {
  padding-block: 0 .9rem;
  font-size: .92rem;
  overflow-wrap: anywhere;
}

.detail-body > * + * {
  margin-block-start: .6rem;
}

.detail-body code {
  padding: .08rem .24rem;
  border-radius: .2rem;
  background: var(--code-bg);
  color: var(--ink);
  font-family: var(--vp-font-family-mono);
  font-size: .88em;
}

.detail-body a,
.download-footer a {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: .2em;
}

.download-page :is(a, summary):focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 3px;
}

.download-page [id] {
  scroll-margin-top: calc(var(--vp-nav-height) + 1.25rem);
}

.release-note {
  margin-block: .85rem 0;
  color: var(--muted);
  font-size: .88rem;
  line-height: 1.65;
}

.mobile-downloads {
  margin-block-start: clamp(2.25rem, 5.5vw, 4.25rem);
}

.mobile-downloads > h2 {
  margin-block-end: 1rem;
}

.mobile-row {
  border-block-start: 1px solid var(--rule);
  padding-block: 1rem .35rem;
}

.mobile-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: .7rem 1.25rem;
}

.mobile-summary h3 {
  font-size: 1.08rem;
  font-weight: 680;
  line-height: 1.4;
}

.mobile-summary p {
  margin-block-start: .2rem;
  color: var(--muted);
  font-size: .9rem;
  line-height: 1.6;
}

.mobile-button {
  flex: 0 0 auto;
}

.mobile-row .download-details {
  margin-block-start: .1rem;
}

.release-archive {
  margin-block-start: 0;
  padding-block: .4rem;
  border-block: 1px solid var(--rule);
}

.archive-body ul {
  padding-inline-start: 1.2em;
  list-style-type: disc;
}

.archive-body li + li {
  margin-block-start: .3rem;
}

.verification-links,
.download-footer {
  display: flex;
  flex-wrap: wrap;
  gap: .5rem 1.2rem;
}

.download-footer {
  margin-block-start: 1.3rem;
  font-size: .88rem;
}

@media (max-width: 42rem) {
  .download-container {
    width: calc(100% - 2.5rem);
  }

  .desktop-downloads {
    grid-template-columns: minmax(0, 1fr);
  }

  .desktop-section:first-child {
    padding-inline-end: 0;
    border-inline-end: 0;
    border-block-end: 1px solid var(--rule);
  }

  .desktop-section:last-child {
    padding-inline-start: 0;
  }

  .desktop-section {
    padding-block-start: 1.35rem;
  }

  .primary-download {
    width: 100%;
  }

  .mobile-summary {
    flex-wrap: wrap;
  }
}

@media (forced-colors: active) {
  .download-page :is(a, summary):focus-visible {
    outline-color: Highlight;
  }
}
</style>
