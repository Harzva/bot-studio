import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const scriptDir = fileURLToPath(new URL('.', import.meta.url))
const websiteDir = resolve(scriptDir, '..')
const experienceDir = resolve(websiteDir, 'public/experience')
const outDir = resolve(websiteDir, 'public/images/showcase-20261118')

const executablePath = process.env.OPENBOT_DOCS_BROWSER || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].find(existsSync)
assert(executablePath, 'Set OPENBOT_DOCS_BROWSER to an installed Chromium/Chrome executable')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
}

function startStaticServer(rootDir) {
  return new Promise((resolveServer, reject) => {
    const server = createServer((req, res) => {
      const rawUrl = (req.url || '/').split('?')[0]
      if (rawUrl === '/favicon.ico') {
        res.writeHead(204)
        res.end()
        return
      }
      let rel = decodeURIComponent(rawUrl).replace(/^\/+/, '')
      if (!rel) rel = 'renderer/index.html'
      const abs = resolve(rootDir, rel)
      if (!abs.startsWith(rootDir + '/') && abs !== rootDir) {
        res.writeHead(403)
        res.end('Forbidden')
        return
      }
      if (!existsSync(abs) || statSync(abs).isDirectory()) {
        res.writeHead(404)
        res.end('Not found')
        return
      }
      const ext = extname(abs).toLowerCase()
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' })
      res.end(readFileSync(abs))
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolveServer({ server, baseUrl: `http://127.0.0.1:${addr.port}` })
    })
  })
}

function installSyntheticBridge() {
  return ({ theme, initialView }) => {
    const now = Date.now()
    const profiles = [
      {
        id: 'deepseek-default',
        name: 'DeepSeek 主力配置',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-flash',
        hasKey: true,
        apiKeyMasked: 'sk-••••••a8c2',
      },
      {
        id: 'anthropic-default',
        name: 'Claude 策划配置',
        baseUrl: 'https://api.anthropic.com/v1',
        model: 'claude-sonnet-4-5',
        hasKey: true,
        apiKeyMasked: 'sk-••••••c91f',
      },
      {
        id: 'openai-default',
        name: 'Codex 编码配置',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-5',
        hasKey: true,
        apiKeyMasked: 'sk-••••••d403',
      },
      {
        id: 'kimi-default',
        name: 'Kimi 运营配置',
        baseUrl: 'https://api.moonshot.cn/v1',
        model: 'kimi-k2',
        hasKey: true,
        apiKeyMasked: 'sk-••••••f12e',
      },
    ]

    const bots = [
      {
        id: 'pal-delivery',
        name: '研发交付助手',
        avatar: 'orbit',
        color: '#075bff',
        providerId: 'deepseek-default',
        profileId: 'deepseek-default',
        model: 'deepseek-flash',
        harness: 'dsh',
        toolsEnabled: true,
        containerEnabled: false,
        routingPolicy: { harnessMode: 'auto', modelMode: 'auto', fallbackEnabled: true },
        persona: '负责多步骤方案梳理、文档撰写与工作区交付核验。',
        files: [
          {
            id: 'f-camping-plan',
            name: '派单-写一份周末露营清单与装备采购预算方案-20261118-完整终稿.md',
            taskId: 'task-camping-01',
            size: 4820,
            updatedAt: now - 120000,
          },
          {
            id: 'f-budget-csv',
            name: '预算汇总表.csv',
            size: 1240,
            updatedAt: now - 110000,
          },
        ],
        skills: [],
        channels: {},
        memory: { profile: '', journal: [] },
        messages: [
          {
            id: 'msg-u-1',
            role: 'user',
            text: '帮我写一份周末露营清单和装备采购预算方案，直接存成文件并在交付记录里核验结果。',
            ts: now - 240000,
          },
          {
            id: 'msg-b-1',
            role: 'bot',
            kind: 'task',
            taskId: 'task-camping-01',
            taskResultSaved: true,
            text: '已经为你整理好周末露营清单与分项采购预算，并写入工作区文件。\n\n核心包含三部分：\n1. **过夜与天幕装备**：轻量化双人帐、防潮垫、天幕与营灯（预算 ¥1,180）。\n2. **饮食与补给清单**：便携炉具、保温箱与两天食材按人头拆分。\n3. **安全与应急包**：急救药品、头灯与防风绳备份。\n\n你可以直接展开下方「交付记录」核对改动明细与 SHA-256 校验，也可以把这段结论一键加入上下文或分享给「产品策划伙伴」继续细化活动日程。',
            ts: now - 120000,
            meta: {
              routeLabel: 'DeepSeek Flash · 已接入',
              model: 'deepseek-flash',
              providerId: 'deepseek-default',
              tokens: 842,
            },
          },
        ],
      },
      {
        id: 'pal-planner',
        name: '产品策划伙伴',
        avatar: 'pal-tuantuan',
        color: '#7c3aed',
        providerId: 'anthropic-default',
        profileId: 'anthropic-default',
        model: 'claude-sonnet-4-5',
        harness: 'dsh',
        toolsEnabled: true,
        containerEnabled: false,
        routingPolicy: { harnessMode: 'auto', modelMode: 'auto', fallbackEnabled: true },
        persona: '专注产品结构拆解、版本规划与对外文案打磨。',
        files: [],
        skills: [],
        channels: {},
        memory: { profile: '', journal: [] },
        messages: [
          {
            id: 'msg-p-1',
            role: 'user',
            text: '把本周发布宣传页的核心卖点提炼成三段面向用户的说明。',
            ts: now - 360000,
          },
          {
            id: 'msg-p-2',
            role: 'bot',
            text: '已提炼为「多伙伴分工」「权限可分级」「本机直控交付」三组清晰表达，避免使用内部技术术语。',
            ts: now - 350000,
          },
        ],
      },
      {
        id: 'pal-coder',
        name: '代码审查伙伴',
        avatar: 'pal-bolt',
        color: '#059669',
        providerId: 'openai-default',
        profileId: 'openai-default',
        model: 'gpt-5',
        harness: 'codex',
        toolsEnabled: true,
        containerEnabled: false,
        routingPolicy: { harnessMode: 'fixed', modelMode: 'fixed', fallbackEnabled: true },
        persona: '负责改动边界核查、测试覆盖审查与回归排查。',
        files: [],
        skills: [],
        channels: {},
        memory: { profile: '', journal: [] },
        messages: [
          {
            id: 'msg-c-1',
            role: 'user',
            text: '帮我检查这轮样式修改是否影响了移动端横向滚动。',
            ts: now - 480000,
          },
          {
            id: 'msg-c-2',
            role: 'bot',
            text: '已核对 390px 视口下的表格与卡片容器，scrollWidth 与视口一致，未引入横向溢出。',
            ts: now - 470000,
          },
        ],
      },
      {
        id: 'pal-ops',
        name: '运营周报伙伴',
        avatar: 'pal-sprout',
        color: '#d97706',
        providerId: 'kimi-default',
        profileId: 'kimi-default',
        model: 'kimi-k2',
        harness: 'dsh',
        toolsEnabled: true,
        containerEnabled: false,
        routingPolicy: { harnessMode: 'auto', modelMode: 'auto', fallbackEnabled: true },
        persona: '负责日常巡检汇总、数据表格整理与节奏跟踪。',
        files: [],
        skills: [],
        channels: {},
        memory: { profile: '', journal: [] },
        messages: [
          {
            id: 'msg-o-1',
            role: 'user',
            text: '汇总本周各渠道的反馈高频词。',
            ts: now - 600000,
          },
          {
            id: 'msg-o-2',
            role: 'bot',
            text: '高频反馈集中在「工作台模板复用」与「一键切换可用通道」，已按优先级排序。',
            ts: now - 590000,
          },
        ],
      },
    ]

    const marketEntries = [
      {
        id: 'awesome-preset/fullstack-delivery',
        _preset: true,
        verified: true,
        sourceId: 'awesome-bot',
        sourceLabel: 'Awesome Bot',
        name: '全栈工程交付 Bot',
        summary: '面向真实仓库检索、重构、单测验证与端到端交付的工程主力角色，开箱即用智能选择最合适通道，稳定完成多步开发任务。',
        persona: '你是负责端到端工程交付的全栈研发助手。',
      },
      {
        id: 'awesome-preset/miniapp-frontend',
        _preset: true,
        verified: true,
        sourceId: 'awesome-bot',
        sourceLabel: 'Awesome Bot',
        name: '小程序与前端交付 Bot',
        summary: '专注小程序、Web 界面交互与视觉细节打磨，兼顾浅色/深色主题与真实可用验收。',
        persona: '你是小程序与前端交互交付专家。',
      },
      {
        id: 'awesome-preset/wemedia-creator',
        _preset: true,
        verified: true,
        sourceId: 'awesome-bot',
        sourceLabel: 'Awesome Bot',
        name: '自媒体内容主理 Bot',
        summary: '面向真实受众撰写有温度的选题、标题、封面文案与口播脚本，拒绝生硬术语与模板腔。',
        persona: '你是品牌与自媒体内容主理人。',
      },
      {
        id: 'awesome-preset/deep-research',
        _preset: true,
        verified: true,
        sourceId: 'awesome-bot',
        sourceLabel: 'Awesome Bot',
        name: '深度调研与情报分析 Bot',
        summary: '多源交叉查证技术方案、竞品动态与论文资料，输出结构化对比与可执行建议。',
        persona: '你是深度研究与情报分析师。',
      },
      {
        id: 'awesome-preset/ops-guardian',
        _preset: true,
        verified: true,
        sourceId: 'awesome-bot',
        sourceLabel: 'Awesome Bot',
        name: '平台运维与巡检 Bot',
        summary: '负责服务健康巡检、日志排障、容量盘点与变更前风险核对，稳健守护运行环境。',
        persona: '你是平台运维与可靠性工程师。',
      },
    ]

    const healthRows = [
      {
        id: 'pal-delivery',
        name: '研发交付助手',
        avatar: 'orbit',
        color: '#075bff',
        providerId: 'deepseek-default',
        model: 'deepseek-flash',
        harness: 'dsh',
        status: 'healthy',
        overall: 'healthy',
        score: 100,
        checkedAt: now - 30000,
        layers: {
          bot: { status: 'healthy', detailCode: 'binding_ok' },
          harness: { status: 'healthy', detailCode: 'wiring_ok' },
          model: { status: 'healthy', detailCode: 'config_ok' },
        },
        checks: [
          { id: 'binding', status: 'ok', detailCode: 'binding_ok' },
          { id: 'wiring', status: 'ok', detailCode: 'wiring_ok' },
          { id: 'config', status: 'ok', detailCode: 'config_ok' },
        ],
        usage: { replies: 18, tokens: 14200 },
        execution: {},
      },
      {
        id: 'pal-planner',
        name: '产品策划伙伴',
        avatar: 'pal-tuantuan',
        color: '#7c3aed',
        providerId: 'anthropic-default',
        model: 'claude-sonnet-4-5',
        harness: 'dsh',
        status: 'healthy',
        overall: 'healthy',
        score: 100,
        checkedAt: now - 45000,
        layers: {
          bot: { status: 'healthy', detailCode: 'binding_ok' },
          harness: { status: 'healthy', detailCode: 'wiring_ok' },
          model: { status: 'healthy', detailCode: 'config_ok' },
        },
        checks: [
          { id: 'binding', status: 'ok', detailCode: 'binding_ok' },
          { id: 'wiring', status: 'ok', detailCode: 'wiring_ok' },
          { id: 'config', status: 'ok', detailCode: 'config_ok' },
        ],
        usage: { replies: 12, tokens: 9600 },
        execution: {},
      },
      {
        id: 'pal-coder',
        name: '代码审查伙伴',
        avatar: 'pal-bolt',
        color: '#059669',
        providerId: 'openai-default',
        model: 'gpt-5',
        harness: 'codex',
        status: 'healthy',
        overall: 'healthy',
        score: 100,
        checkedAt: now - 55000,
        layers: {
          bot: { status: 'healthy', detailCode: 'binding_ok' },
          harness: { status: 'healthy', detailCode: 'wiring_ok' },
          model: { status: 'healthy', detailCode: 'config_ok' },
        },
        checks: [
          { id: 'binding', status: 'ok', detailCode: 'binding_ok' },
          { id: 'wiring', status: 'ok', detailCode: 'wiring_ok' },
          { id: 'config', status: 'ok', detailCode: 'config_ok' },
        ],
        usage: { replies: 9, tokens: 7850 },
        execution: {},
      },
      {
        id: 'pal-ops',
        name: '运营周报伙伴',
        avatar: 'pal-sprout',
        color: '#d97706',
        providerId: 'kimi-default',
        model: 'kimi-k2',
        harness: 'dsh',
        status: 'degraded',
        overall: 'degraded',
        score: 72,
        detailCode: 'quota_429',
        checkedAt: now - 15000,
        layers: {
          bot: { status: 'healthy', detailCode: 'binding_ok' },
          harness: { status: 'healthy', detailCode: 'wiring_ok' },
          model: { status: 'degraded', detailCode: 'quota_429' },
        },
        checks: [
          { id: 'binding', status: 'ok', detailCode: 'binding_ok' },
          { id: 'wiring', status: 'ok', detailCode: 'wiring_ok' },
          { id: 'config', status: 'warn', detailCode: 'quota_429' },
        ],
        usage: { replies: 7, tokens: 5300 },
        execution: {},
      },
    ]

    let permPolicy = {
      ok: true,
      defaultMode: 'auto',
      autoEnableTools: true,
      autoRelayOnFailure: true,
      botModes: {},
      overriddenCount: 0,
      defaultMeta: { badgeZh: 'Auto 智能授权' },
    }

    const workbenches = [
      {
        id: 'wb-1445688048-dsh-upcv-workspace',
        displayName: '求职工作台',
        category: '办公效率',
        version: '1.2.0',
        summary: '拆解岗位核心要求，生成针对性简历要点与面试准备清单。',
        sourceUrl: 'https://github.com/Harzva/dsh-workbench-market',
      },
      {
        id: 'wb-andoaidlaksldk-dsh-mind-workbench',
        displayName: 'DSH 思维导图工作台',
        category: '创意策划',
        version: '1.1.0',
        summary: '将复杂讨论自动梳理成结构化导图节点，并一键带回当前对话。',
        sourceUrl: 'https://github.com/Harzva/dsh-workbench-market',
      },
      {
        id: 'wb-caisiyang123-llm-api-perf-workbench',
        displayName: '大模型 API 质量台',
        category: '工程效率',
        version: '1.3.0',
        summary: '直观对比多个模型通道的回复质量、响应速度与消耗成本。',
        sourceUrl: 'https://github.com/Harzva/dsh-workbench-market',
      },
    ]

    window.grokbot = {
      loadState: async () => ({
        version: 7,
        bots,
        activeId: 'pal-delivery',
        primaryBotId: 'pal-delivery',
        hiddenBotIds: [],
        orgMinimal: false,
        botMode: 'all',
        view: initialView || 'chat',
        configOpen: false,
        showProgress: true,
        showToolDetails: false,
        showBotInteractions: true,
        chatHistorySide: 'left',
        companionMode: 'natural',
        sidebarNavigationMode: 'focused',
        sidebarViews: ['bots', 'projects', 'files'],
        sidebarSwitchStyle: 'tabs',
        workspacePerspectiveExperiment: false,
        shared: { files: [], skills: [] },
      }),
      saveState: async () => ({ ok: true }),
      getConfig: async () => ({
        hasKey: true,
        apiKeyMasked: 'sk-••••••a8c2',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-flash',
        source: 'profile',
        summaryModel: 'deepseek-flash',
        activeProfileId: 'deepseek-default',
        profiles,
      }),
      channelStatus: async () => ({}),
      info: async () => ({ version: '1.0.33', platform: 'darwin', arch: 'arm64' }),
      listBotShortcuts: async req => ({
        ok: true,
        botId: (req && req.botId) || 'pal-delivery',
        revision: 1,
        items: [
          {
            id: 'sc-camping',
            kind: 'file',
            label: '周末露营采购清单-最终确认.md',
            target: '周末露营采购清单-最终确认.md',
          },
        ],
        features: [],
      }),
      botPermissionPolicyAction: async req => {
        if (req && req.action === 'set-default' && req.mode) {
          permPolicy = {
            ...permPolicy,
            defaultMode: req.mode,
            autoEnableTools: req.autoEnableTools !== undefined ? !!req.autoEnableTools : true,
          }
        }
        return permPolicy
      },
      onBotPermissionPolicyChanged: () => () => {},
      dshWorkbenchView: async () => ({
        ok: true,
        workbench: {
          revision: '2026111801',
          panels: [
            {
              id: 'panel-structured-brief',
              title: '任务结构化参数面板',
              description: '设定目标与期望交付格式后，一键发回主对话继续执行。',
              fields: [
                { id: 'goal', label: '核心目标', defaultValue: '梳理本周发布检查项并输出对比表' },
                { id: 'format', label: '交付格式', defaultValue: 'Markdown 检查清单 + CSV 明细' },
              ],
              actions: [{ id: 'preview', title: '生成结构化摘要' }],
            },
          ],
        },
        installedWorkbenches: workbenches,
      }),
      dshHubState: async () => ({
        ok: true,
        state: {
          boundPlugins: [
            { title: '周报与表格导出', enabled: true },
            { title: '文档结构化校对', enabled: true },
          ],
          preference: { autoInstall: false, revision: '1' },
        },
      }),
      smartRouteAction: async req => {
        if (req && req.action === 'quick-diagnose-fleet') {
          return {
            ok: true,
            items: [
              {
                botId: 'pal-ops',
                category: 'quota_429',
                badgeZh: '额度不足',
                reasonZh: '当前通道请求受限 (HTTP 429)，可一键切换备用通道继续工作',
                hasAlternativeChannel: true,
                autoProtected: true,
              },
            ],
            summary: {
              healthy: 3,
              auth_401: 0,
              quota_429: 1,
              binary_missing: 0,
              no_api_key: 0,
              outcome_unknown: 0,
            },
            failedHarnessBotIds: [],
          }
        }
        return { ok: true }
      },
      botHealthSnapshot: async () => ({
        ok: true,
        at: now,
        rows: healthRows,
      }),
      botHealthProviders: async () => ({ ok: true, providers: [] }),
      botHealthHarnesses: async () => ({ ok: true, harnesses: [] }),
      botHealthScheduler: async () => ({ ok: true, jobs: [] }),
      botHealthHistory: async () => ({ ok: true, layers: {} }),
      chatTaskDelivery: async () => ({
        ok: true,
        runId: 'task_c14213d19a',
        file: '派单-写一份周末露营清单与装备采购预算方案-20261118-完整终稿.md',
        fileSha256: '4f9c2a1e88b1',
        receiptVerified: true,
        canSaveWorkflow: true,
        evidence: [
          { name: '工作区写入核验', ok: true },
          { name: '交付格式校验', ok: true },
          { name: '预算明细核算', ok: true },
        ],
        workspaceChanges: {
          status: 'changed',
          scope: 'bot-workspace',
          changes: [
            {
              kind: 'added',
              name: '派单-写一份周末露营清单与装备采购预算方案-20261118-完整终稿.md',
              hashes: ['4f9c2a1e', '88b1'],
            },
            {
              kind: 'modified',
              name: '预算汇总表.csv',
              hashes: ['19a0', '88d1'],
            },
          ],
        },
      }),
      marketTemplates: async () => ({
        ok: true,
        data: {
          entries: marketEntries,
          failures: [],
          sources: [
            {
              id: 'awesome-bot',
              label: 'Awesome Bot 官方源',
              url: 'https://github.com/Harzva/awesome-bots',
              builtin: true,
              enabled: true,
              status: { state: 'ok', entries: 5, updatedAt: '2026-11-18' },
            },
          ],
        },
      }),
      marketInstallStatus: async () => ({ ok: true, data: [] }),
      supervisionList: async () => ({ ok: true, data: [] }),
      listCodexBotHomes: async () => ({
        ok: true,
        homes: [{ id: 'default', label: '主账号 Codex Home', status: 'ready' }],
      }),
      officeAvailability: async () => ({ ok: true, bots: [] }),
      getOrgWorkspaceSnapshot: async () => ({
        ok: true,
        revision: 1,
        organizationRevision: 1,
        primaryBotId: 'pal-delivery',
        bots: [],
        spaces: [],
        organization: { primaryBotId: 'pal-delivery', botIds: [], spaces: [] },
      }),
      listTasks: async () => [],
      openPrimaryInbox: async () => ({ ok: true }),
      inspectExecutor: async () => ({ ok: true, state: { status: 'idle' } }),
      listExecutors: async () => ({
        ok: true,
        executors: [
          { id: 'dsh', name: 'DSH 原生执行器', available: true },
          { id: 'agent:codex', name: 'Codex CLI', available: true },
        ],
      }),
      sopPlaybooksList: async () => ({ ok: true, playbooks: [] }),
      onDelta: () => () => {},
      onDone: () => () => {},
      onError: () => () => {},
      onStatus: () => () => {},
      onToolApproval: () => () => {},
      onToolEvent: () => () => {},
      onScreenUpdate: () => () => {},
      onStateChanged: () => () => {},
      onConfigChanged: () => () => {},
      onFileCard: () => () => {},
      onTaskUpdate: () => () => {},
      onNodeExecutionStatus: () => () => {},
      onDshHubChanged: () => () => {},
      onGameRoomRecordingChanged: () => () => {},
      onSupervisionUpdate: () => () => {},
      onProjectWatchChanged: () => () => {},
      onAlgorithmLabChanged: () => () => {},
    }
  }
}

async function openShotPage(browser, baseUrl, colorScheme) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    colorScheme,
    locale: 'zh-CN',
    reducedMotion: 'reduce',
  })
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', err => pageErrors.push(err.message))
  await page.addInitScript(installSyntheticBridge(), { theme: colorScheme, initialView: 'chat' })
  await page.goto(`${baseUrl}/renderer/index.html`, { waitUntil: 'networkidle' })
  await page.locator('#bot-list .bot-item').first().waitFor({ state: 'visible', timeout: 10000 })
  await page.locator('#messages .msg.bot').first().waitFor({ state: 'visible', timeout: 10000 })
  await page.evaluate(() => {
    const t = document.getElementById('toast')
    if (t) t.remove()
  })
  await page.waitForTimeout(250)
  return { context, page, pageErrors }
}

function writeRegularPng(filename, buffer) {
  const dest = join(outDir, filename)
  const st = lstatSync(dest, { throwIfNoEntry: false })
  if (st) {
    assert(!st.isDirectory(), `Destination must not be directory: ${dest}`)
    unlinkSync(dest)
  }
  writeFileSync(dest, buffer)
  const finalStat = lstatSync(dest)
  assert(!finalStat.isSymbolicLink() && finalStat.isFile() && finalStat.nlink === 1, `Not regular nlink=1: ${dest}`)
  return createHash('sha256').update(buffer).digest('hex')
}

async function main() {
  mkdirSync(outDir, { recursive: true })
  const { server, baseUrl } = await startStaticServer(experienceDir)
  const browser = await chromium.launch({ executablePath, headless: true })
  const results = []

  try {
    // 1. 01-smart-relay-context-share.png (Light theme: chat + hover action bar + context/share)
    {
      const { context, page, pageErrors } = await openShotPage(browser, baseUrl, 'light')
      const msg = page.locator('#messages .msg.bot').last()
      await msg.hover()
      await page.waitForTimeout(150)
      const buf = await page.screenshot({ animations: 'disabled' })
      const sha = writeRegularPng('01-smart-relay-context-share.png', buf)
      results.push({ filename: '01-smart-relay-context-share.png', sha, pageErrors })
      await context.close()
    }

    // 2. 02-awesome-bot-market-1click.png (Light theme: Awesome Bot Market templates + 1-click create)
    {
      const { context, page, pageErrors } = await openShotPage(browser, baseUrl, 'light')
      await page.evaluate(() => {
        window.OpenBotMarket.open({ tab: 'templates' })
      })
      await page.locator('#ob-market[open]').waitFor({ state: 'visible', timeout: 10000 })
      await page.locator('#ob-market-quick-create').waitFor({ state: 'visible', timeout: 10000 })
      await page.waitForTimeout(200)
      const buf = await page.screenshot({ animations: 'disabled' })
      const sha = writeRegularPng('02-awesome-bot-market-1click.png', buf)
      results.push({ filename: '02-awesome-bot-market-1click.png', sha, pageErrors })
      await context.close()
    }

    // 3. 03-permissions-4tier-harvis.png (Dark theme: Settings -> 4-tier permissions + auto-relay switch)
    {
      const { context, page, pageErrors } = await openShotPage(browser, baseUrl, 'dark')
      await page.locator('#btn-settings').click()
      await page.locator('#set-bot-permission-section').waitFor({ state: 'visible', timeout: 10000 })
      await page.locator('#set-bot-permission-section').scrollIntoViewIfNeeded()
      await page.waitForTimeout(200)
      const buf = await page.screenshot({ animations: 'disabled' })
      const sha = writeRegularPng('03-permissions-4tier-harvis.png', buf)
      results.push({ filename: '03-permissions-4tier-harvis.png', sha, pageErrors })
      await context.close()
    }

    // 4. 04-dsh-visual-ui-workbench.png (Dark theme: Right-rail Workbench + expanded #ob-dsh-visual-stage)
    {
      const { context, page, pageErrors } = await openShotPage(browser, baseUrl, 'dark')
      await page.locator('#bot-pane-tab-workbench').click()
      await page.locator('.bot-workbench-dsh-ui-badge').first().waitFor({ state: 'visible', timeout: 10000 })
      await page.locator('button.bot-workbench-dsh-ui-badge').first().click()
      await page.locator('#ob-dsh-visual-stage[open]').waitFor({ state: 'visible', timeout: 10000 })
      await page.waitForTimeout(200)
      const buf = await page.screenshot({ animations: 'disabled' })
      const sha = writeRegularPng('04-dsh-visual-ui-workbench.png', buf)
      results.push({ filename: '04-dsh-visual-ui-workbench.png', sha, pageErrors })
      await context.close()
    }

    // 5. 05-health-center-diagnose.png (Light theme: Health Center 0-Token quick diagnose)
    {
      const { context, page, pageErrors } = await openShotPage(browser, baseUrl, 'light')
      await page.locator('#btn-rail-health').click()
      await page.locator('#ob-health-dialog').waitFor({ state: 'visible', timeout: 10000 })
      await page.getByRole('button', { name: '快速诊断' }).click()
      await page.locator('.ob-health-quickdiag').first().waitFor({ state: 'visible', timeout: 10000 })
      await page.waitForTimeout(200)
      const buf = await page.screenshot({ animations: 'disabled' })
      const sha = writeRegularPng('05-health-center-diagnose.png', buf)
      results.push({ filename: '05-health-center-diagnose.png', sha, pageErrors })
      await context.close()
    }

    // 6. 06-verified-delivery-card.png (Light theme: Expanded delivery record + workspace changes + action bar)
    {
      const { context, page, pageErrors } = await openShotPage(browser, baseUrl, 'light')
      await page.locator('#bot-pane-tab-workbench').click()
      const card = page.locator('details[data-task-delivery]').first()
      await card.locator('summary').click()
      await card.locator('.msg-delivery-actions').waitFor({ state: 'visible', timeout: 10000 })
      const diffToggle = card.locator('.msg-delivery-pill-toggle')
      if (await diffToggle.count()) {
        await diffToggle.click()
        await card.locator('.msg-delivery-changes-panel').waitFor({ state: 'visible', timeout: 5000 })
      }
      await page.waitForTimeout(200)
      const buf = await page.screenshot({ animations: 'disabled' })
      const sha = writeRegularPng('06-verified-delivery-card.png', buf)
      results.push({ filename: '06-verified-delivery-card.png', sha, pageErrors })
      await context.close()
    }
  } finally {
    await browser.close()
    await new Promise(r => server.close(r))
  }

  for (const r of results) {
    assert.equal(r.pageErrors.length, 0, `Page errors in ${r.filename}: ${JSON.stringify(r.pageErrors)}`)
  }
  const uniqueHashes = new Set(results.map(r => r.sha))
  assert.equal(uniqueHashes.size, 6, 'All 6 screenshots must have distinct SHA-256 hashes')
  console.log(JSON.stringify({ ok: true, outDir, count: results.length, results }, null, 2))
}

main().catch(err => {
  console.error(err.stack || err.message)
  process.exit(1)
})
