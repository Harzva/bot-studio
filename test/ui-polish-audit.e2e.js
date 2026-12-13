'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { seed } = require('./settings-renderer-fixture.cjs');

const ROOT = path.resolve(__dirname, '..');
const EVIDENCE_DIR = process.env.OPENBOT_UI_EVIDENCE ||
  fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'openbot-polish-visual-'));
assert.ok(path.isAbsolute(EVIDENCE_DIR));
const SHOT_DIR = path.join(EVIDENCE_DIR, 'screenshots');

function hasEmojis(str) {
  const cleaned = String(str || '').replace(/[↔↕↗↖↘↙▶◀▼▲●○•©®™✓]/g, '');
  return /(?:[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}|\p{Regional_Indicator}|[\u200D\uFE0E\uFE0F])/u.test(cleaned);
}

test('Full-App UI Polish & Interaction Visual Audit (Light + Dark, Multi-Viewport)', async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const browser = await chromium.launch({
    headless: true,
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: ['--disable-background-networking']
  });

  const errors = [];
  const pageErrors = [];
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      deviceScaleFactor: 2
    });
    const page = await context.newPage();
    page.on('pageerror', (err) => pageErrors.push(String(err && err.stack || err)));

    await seed(page, { root: ROOT, errors, executorFixture: 'sources', composerHistory: true });

    await page.addInitScript(() => {
      function enhanceBridge(bridge) {
        if (!bridge || bridge.__uiAuditEnhanced) return bridge;
        bridge.__uiAuditEnhanced = true;
        const fx = window.__fixture;
        if (fx && fx.state) {
          fx.config.hasKey = true;
          fx.state.bots = [
            {
              id: 'ui_bot',
              name: 'HarvisBrain',
              avatar: 'peek',
              color: '#2563eb',
              harness: 'codex',
              model: 'deepseek-flash',
              persona: '统筹多个执行伙伴、工程上下文与发布验收。',
              executorBinding: { schema: 1, executorId: 'agent:codex', transport: 'appserver', model: 'deepseek-flash', revision: 2, generation: 1 },
              executorCapabilities: { steerSupported: true, followupSupported: true, primaryInboxSupported: true },
              followupSupported: true,
              primaryInboxSupported: true,
              messages: [
                { id: 'u1', role: 'user', text: '把今天各智能体的工程会话关系、技能配置和构建验收清单梳理一下。', ts: Date.now() - 180000 },
                { id: 'b1', role: 'bot', text: '已完成初步梳理：\n\n1. 已识别本机 Codex、Kimi Code、WorkBuddy 与 Claude Code 来源。\n2. 已为当前 Bot 配置渐进式技能注入（按关键词 / `/` 显式触发）。\n3. 你可以直接打开右上角「工作区」或「工程关系」查看详情。', ts: Date.now() - 120000, skillReceipt: { source: 'bot', skills: [{ slug: 'release-check', name: '发布验收' }, { slug: 'omini', name: 'Omini 会商' }] } }
              ],
              files: [{ id: 'f1', name: '发布验收清单.md', content: '# 验收\n- UI 检查', ts: Date.now() }],
              skills: [
                { id: 'skill-release', slug: 'release-check', name: '发布验收', description: '自动核对 UI baseline 与 SanDisk 打包校验', enabled: true },
                { id: 'skill-design', slug: 'macos-craft', name: '桌面视觉精修', description: '检查对齐、暗黑对比度与原生控件质感', enabled: true }
              ],
              channels: {},
              memory: { profile: '', journal: [] }
            },
            {
              id: 'ui_other',
              name: 'ScoutBot',
              avatar: 'sprout',
              color: '#16a34a',
              harness: 'dsh',
              model: 'deepseek-flash',
              persona: '负责代码与日志侦察。',
              executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'deepseek-flash', revision: 1, generation: 1 },
              messages: [],
              files: [],
              skills: [],
              channels: {},
              memory: { profile: '', journal: [] }
            },
            {
              id: 'ui_verify',
              name: 'VerifyBot',
              avatar: 'orb',
              color: '#ea580c',
              harness: 'dsh',
              model: 'qwen-plus',
              persona: '独立验收与回归核对。',
              executorBinding: { schema: 1, executorId: 'dsh', transport: null, model: 'qwen-plus', revision: 1, generation: 1 },
              messages: [],
              files: [],
              skills: [],
              channels: {},
              memory: { profile: '', journal: [] }
            }
          ];
          fx.state.primaryBotId = 'ui_bot';
          fx.state.activeId = 'ui_bot';
          fx.tasks = [
            {
              id: 'task_active_1',
              botId: 'ui_bot',
              conversationId: 'chat:ui_bot',
              title: '全量 UI 细节排查与 Kimi 视觉验收',
              status: 'running',
              createdAt: Date.now() - 25000
            }
          ];
        }

        const roots = [
          { id: 'root-openbot', name: 'OpenBot 主线', path: '/Volumes/SanDisk/OpenBot/unified-final-release-20261123/source', canonicalPath: '/Volumes/SanDisk/OpenBot/unified-final-release-20261123/source', kind: 'project', revision: 1 },
          { id: 'root-docs', name: 'BotStudio 文档仓', path: require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', ""), canonicalPath: require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', ""), kind: 'project', revision: 1 }
        ];
        const projects = [
          { id: 'proj-openbot', name: 'Bot Studio 主干升级', rootIds: ['root-openbot'], bots: [{ botId: 'ui_bot', role: 'owner' }, { botId: 'ui_verify', role: 'participant' }], sessions: [{ threadId: 'thr-studio-1', rootId: 'root-openbot', origin: { mode: 'resume', adapterId: 'agent:codex', sourceId: 'codex:harzva', sourceSessionId: 'native-c1' } }], tasks: [] },
          { id: 'proj-docs', name: '桌面资产与规范中心', rootIds: ['root-docs'], bots: [{ botId: 'ui_other', role: 'owner' }], sessions: [{ threadId: 'thr-studio-2', rootId: 'root-docs' }], tasks: [] }
        ];
        const threads = [
          { id: 'thr-studio-1', title: 'Skill System 2.0 渐进式披露落地与验收', projectId: 'proj-openbot', updatedAt: Date.now() - 60000, participatingBotId: 'ui_bot' },
          { id: 'thr-studio-2', title: 'UI 精修与多视图回归检查', projectId: 'proj-docs', updatedAt: Date.now() - 120000, participatingBotId: 'ui_other' },
          { id: 'thr-studio-3', title: '日常对话与模型路由复盘', updatedAt: Date.now() - 180000, participatingBotId: 'ui_verify' }
        ];

        const panoramaData = {
          roots,
          projects,
          bots: [
            { id: 'ui_bot', name: 'HarvisBrain', configuredHarnessId: 'agent:codex', projects: [{ projectId: 'proj-openbot', role: 'owner' }], threadIds: ['thr-studio-1'] },
            { id: 'ui_verify', name: 'VerifyBot', configuredHarnessId: 'dsh', projects: [{ projectId: 'proj-openbot', role: 'participant' }], threadIds: ['thr-studio-3'] },
            { id: 'ui_other', name: 'ScoutBot', configuredHarnessId: 'dsh', projects: [{ projectId: 'proj-docs', role: 'owner' }], threadIds: ['thr-studio-2'] }
          ],
          installations: {
            agents: [
              { id: 'agent:codex', harnessId: 'agent:codex', name: 'Codex', installed: true },
              { id: 'agent:claude', harnessId: 'agent:claude', name: 'Claude Code', installed: true },
              { id: 'agent:kimi', harnessId: 'agent:kimi', name: 'Kimi Code', installed: true },
              { id: 'agent:grok', harnessId: 'agent:grok', name: 'Grok', installed: true },
              { id: 'agent:opencode', harnessId: 'agent:opencode', name: 'OpenCode', installed: true },
              { id: 'agent:workbuddy', harnessId: 'agent:workbuddy', name: 'WorkBuddy', installed: true },
              { id: 'agent:gemini', harnessId: 'agent:gemini', name: 'Gemini CLI', installed: true },
              { id: 'agent:hermes', harnessId: 'agent:hermes', name: 'Hermes Agent', installed: true },
              { id: 'agent:zcode', harnessId: 'agent:zcode', name: 'ZCode', installed: true },
              { id: 'agent:copilot', harnessId: 'agent:copilot', name: 'Copilot', installed: true },
              { id: 'agent:cursor', harnessId: 'agent:cursor', name: 'Cursor Agent', installed: true },
              { id: 'agent:deepseek', harnessId: 'agent:deepseek', name: 'DeepSeek Harness', installed: true }
            ]
          },
          history: {
            status: 'available',
            harnesses: [
              {
                id: 'agent:codex',
                sources: [
                  {
                    sourceId: 'codex:harzva',
                    label: 'Codex · harzva-2a5155e0',
                    status: 'available',
                    relationshipProjects: [
                      { sourceProjectId: 'sp-openbot', name: 'Bot Studio 主干', rootIds: ['root-openbot'], sessionCount: 42, archivedSessionCount: 3 }
                    ],
                    unassigned: { threadCount: 1078, archivedThreadCount: 12, unknownCount: 0 }
                  },
                  {
                    sourceId: 'codex:wenxuan',
                    label: 'Codex · wenxuan-2b28e500',
                    status: 'available',
                    relationshipProjects: [],
                    unassigned: { threadCount: 0, archivedThreadCount: 0, unknownCount: 0 }
                  }
                ]
              },
              {
                id: 'agent:gemini',
                sources: [
                  {
                    sourceId: 'gemini:default',
                    label: 'Gemini CLI',
                    status: 'available',
                    relationshipProjects: [],
                    unassigned: { threadCount: 0, archivedThreadCount: 0, unknownCount: 0 }
                  }
                ]
              },
              {
                id: 'agent:kimi',
                sources: [
                  {
                    sourceId: 'kimi:main',
                    label: 'Kimi Code',
                    status: 'available',
                    relationshipProjects: [],
                    unassigned: { threadCount: 43, archivedThreadCount: 0, unknownCount: 0 }
                  }
                ]
              },
              {
                id: 'agent:grok',
                sources: [
                  {
                    sourceId: 'grok:main',
                    label: 'Grok',
                    status: 'available',
                    relationshipProjects: [],
                    unassigned: { threadCount: 97, archivedThreadCount: 0, unknownCount: 0 }
                  }
                ]
              },
              {
                id: 'agent:workbuddy',
                sources: [
                  {
                    sourceId: 'wb:main',
                    label: 'WorkBuddy',
                    status: 'available',
                    relationshipProjects: [{ sourceProjectId: 'sp-docs', name: 'WorkBuddy 资产', rootIds: ['root-docs'], sessionCount: 19, archivedThreadCount: 0 }],
                    unassigned: { threadCount: 1, archivedThreadCount: 0, unknownCount: 0 }
                  }
                ]
              }
            ]
          },
          directoryFacts: { directories: [], parents: [], worktreeGroups: [] }
        };

        // Hold chat promise so UI renders a genuine live generating state (Steer Tray + Task Target Select)
        bridge.chat = () => new Promise(() => {});
        bridge.steerChat = async () => ({ ok: true });
        bridge.listFollowups = async () => ({ ok: true, items: [] });
        bridge.listTasks = async (botId) => ({
          ok: true,
          tasks: botId ? (fx?.tasks || []).filter((t) => t.botId === botId) : [...(fx?.tasks || [])]
        });
        bridge.cancelTask = async ({ id }) => ({ ok: true, task: { id, status: 'canceled', cancelPending: true } });

        bridge.unifiedWorkspaceState = async (req = {}) => ({
          ok: true,
          spaceId: req.spaceId || 'personal',
          scopeRevision: req.scopeRevision ?? 1,
          projects: structuredClone(projects),
          roots: structuredClone(roots),
          threads: structuredClone(threads),
          tasks: structuredClone(fx?.tasks || []),
          bots: structuredClone(panoramaData.bots),
          installations: structuredClone(panoramaData.installations),
          localSources: [],
          revision: 1
        });
        bridge.unifiedWorkspaceDevelopmentPanorama = async (req = {}) => ({
          ok: true,
          spaceId: req.spaceId || 'personal',
          scopeRevision: req.scopeRevision ?? 1,
          ...structuredClone(panoramaData)
        });
        bridge.unifiedWorkspaceAgentHistory = async (req = {}) => ({
          ok: true,
          spaceId: req.spaceId || 'personal',
          scopeRevision: req.scopeRevision ?? 1,
          items: [
            { id: (req.sourceId || 's') + ':t1', nativeId: 'native-c1', title: 'Skill System 2.0 架构方案评审', membership: req.projectId ? 'assigned' : 'projectless', updatedAt: Date.now() - 3600000 }
          ],
          nextCursor: null
        });
        bridge.unifiedWorkspaceDetail = async (req = {}) => ({
          ok: true,
          spaceId: req.spaceId || 'personal',
          scopeRevision: req.scopeRevision ?? 1,
          entity: req.ref || {}
        });

        bridge.listBotSkills = async ({ botId }) => ({
          ok: true,
          botId,
          effectiveSkills: [
            { id: 'skill-release', slug: 'release-check', name: '发布验收', description: '自动核对 UI baseline 与 SanDisk 打包校验', origin: 'bot', enabled: true },
            { id: 'skill-omini', slug: 'omini', name: 'Omini 多模型会商', description: '触发本地 Omini critic / advice 只读复核', origin: 'host', enabled: true }
          ],
          hostCatalog: [
            { slug: 'omini', name: 'Omini 会商', description: '本机 ~/.agents/skills/omini', attached: true },
            { slug: 'frontend-ui-skill-suite', name: '前端 UI 设计套件', description: '本机 ~/.agents/skills/frontend-ui-skill-suite', attached: false },
            { slug: 'youtube-to-bilibili', name: 'YouTube 搬运 B 站', description: '本机 ~/.agents/skills/youtube-to-bilibili', attached: false }
          ],
          nativeSkills: [{ name: 'codex-system-skill', source: 'codex-native', readOnly: true }],
          overrides: []
        });
        bridge.botActiveAcceptance = async ({ botId }) => ({ ok: true, botId, mode: 'off', revision: 1 });
        bridge.sopPlaybooksList = async () => ({
          ok: true,
          revision: 1,
          items: [{ id: 'sop-ui-audit', workflowId: 'wf-1', title: 'UI 发布前回归与截图自检流程', stepCount: 4, updatedAt: Date.now() - 5000 }]
        });
        bridge.sharedDshWorkbenchView = async () => ({
          ok: true,
          available: true,
          botId: 'ui_bot',
          providerBotId: 'ui_bot',
          providers: [{ id: 'ui_bot', name: 'HarvisBrain' }],
          workbenches: [{ id: 'wb-1', title: '前端视觉调试台', kind: 'workbench' }]
        });
        bridge.dshHubState = async () => ({
          ok: true,
          installed: [{ id: 'dsh-ui', name: 'UI Workbench', title: 'UI Workbench', hasUiStage: true }]
        });
        bridge.dshWorkbenchView = async (botId) => ({
          ok: true,
          botId,
          revision: '335484aaef1190bc',
          plugins: [
            { id: 'dsh-ui', name: 'UI Workbench', enabled: true },
            { id: 'dsh-git', name: 'Git Inspector', enabled: true }
          ],
          panels: [{ id: 'panel-qa', title: '视觉验收面板', actions: [{ id: 'run-audit', title: '触发全页面截图自检' }] }],
          installedWorkbenches: [],
          approvals: []
        });
        bridge.botWorkbenchDeliveryDrafts = async () => ({
          ok: true,
          drafts: [],
          playbooks: [{ id: 'sop-ui-audit', workflowId: 'wf-1', name: 'UI 发布前回归与截图自检流程', stepsCount: 4, updatedAt: Date.now() - 5000 }]
        });

        const healthRows = [
          {
            id: 'ui_bot', name: 'HarvisBrain', avatar: 'peek', color: '#2563eb',
            status: 'healthy', overall: 'healthy', score: 98,
            harness: 'codex', harnessId: 'agent:codex', harnessName: 'Codex App Server',
            model: 'deepseek-flash', providerId: 'deepseek',
            layers: {
              connection: { status: 'healthy', score: 100 },
              model: { status: 'healthy', score: 98 },
              tools: { status: 'healthy', score: 96 }
            },
            usage: { botReplies: 28, userMessages: 31, totalMessages: 59, invocations: 14, meteredRuns: 14, totalTokens: 48200, inputTokens: 32100, outputTokens: 16100 },
            checks: [{ id: 'c1', name: 'App Server 握手', status: 'pass', reason: '响应耗时 42ms' }]
          },
          {
            id: 'ui_other', name: 'ScoutBot', avatar: 'sprout', color: '#16a34a',
            status: 'degraded', overall: 'degraded', score: 74,
            harness: 'dsh', harnessId: 'dsh', harnessName: 'DeepSeek Harness',
            model: 'deepseek-flash', providerId: 'deepseek',
            issue: '上游模型限流冷却中 (30s)', faultOwner: 'external',
            layers: {
              connection: { status: 'healthy', score: 95 },
              model: { status: 'degraded', score: 62 },
              tools: { status: 'healthy', score: 88 }
            },
            usage: { botReplies: 12, userMessages: 14, totalMessages: 26, invocations: 8, meteredRuns: 8, totalTokens: 19400, inputTokens: 12800, outputTokens: 6600 },
            checks: [{ id: 'c2', name: '连通性校验', status: 'fail', reason: 'HTTP 429 限流', detailCode: 'UPSTREAM_RATE_LIMIT' }]
          },
          {
            id: 'ui_verify', name: 'VerifyBot', avatar: 'orb', color: '#ea580c',
            status: 'unhealthy', overall: 'unhealthy', score: 45,
            harness: 'kimi', harnessId: 'agent:kimi', harnessName: 'Kimi Code CLI',
            model: 'k3.1-pro', providerId: 'kimi',
            issue: '需要重新完成 OAuth 登录授权', faultOwner: 'external',
            layers: {
              connection: { status: 'healthy', score: 92 },
              model: { status: 'unhealthy', score: 25 },
              tools: { status: 'healthy', score: 84 }
            },
            usage: { botReplies: 6, userMessages: 7, totalMessages: 13, invocations: 4, meteredRuns: 0, totalTokens: 0 },
            checks: [{ id: 'c3', name: '凭据有效性', status: 'fail', reason: '401 Unauthorized' }]
          }
        ];

        bridge.botHealthSnapshot = async () => ({ ok: true, at: Date.now(), rows: structuredClone(healthRows) });
        bridge.botHealthSuggestions = async ({ botId }) => ({ ok: true, bots: [{ botId, suggestions: [], suppressed: [] }] });
        bridge.botHealthHistory = async () => ({ ok: true, items: [], rows: [] });
        bridge.botHealthProviders = async () => ({
          ok: true, at: Date.now(),
          providers: [
            { id: 'deepseek', name: 'DeepSeek', lamp: 'warn', hasKey: true, models: [{ model: 'deepseek-flash', status: 'ok', overall: 'healthy', score: 95 }] },
            { id: 'kimi', name: 'Kimi Code', lamp: 'bad', hasKey: false, models: [{ model: 'k3.1-pro', status: 'bad', overall: 'unhealthy', score: 45 }] }
          ]
        });
        bridge.botHealthHarness = async () => ({
          ok: true, at: Date.now(),
          harnesses: [
            { id: 'agent:codex', name: 'Codex App Server', kind: 'native', lamp: 'ok', botCount: 1, model: 'gpt-6.1-sol' },
            { id: 'dsh', name: 'DeepSeek Harness', kind: 'api', lamp: 'warn', botCount: 1, model: 'deepseek-flash' }
          ]
        });
        bridge.botHealthSchedulerState = async () => ({ ok: true, enabled: false, intervalMs: 900000 });
        bridge.officeAvailability = async () => ({ ok: true, observedAt: Date.now(), bots: [], harnesses: [], magpie: { installed: true, running: false } });
        bridge.smartRouteAction = async () => ({ ok: true });
        bridge.orgWorkspaceState = async () => ({ ok: true, spaces: [{ id: 'personal', name: '个人空间', bots: ['ui_bot', 'ui_other', 'ui_verify'] }], activeSpaceId: 'personal' });
        bridge.orgWorkspaceView = async () => ({ ok: true, spaceId: 'personal', botId: 'ui_bot', mode: 'single', messages: [], runs: [] });

        bridge.fleetHealthReport = async () => ({
          ok: true,
          checkedAt: Date.now(),
          bots: structuredClone(healthRows),
          harnesses: [
            { id: 'agent:codex', name: 'Codex App Server', kind: 'native', status: 'healthy', botCount: 1, model: 'gpt-6.1-sol' },
            { id: 'dsh', name: 'DeepSeek Harness', kind: 'api', status: 'degraded', botCount: 1, model: 'deepseek-flash' }
          ],
          providers: [
            { id: 'deepseek', name: 'DeepSeek', lamp: 'warn', models: ['deepseek-flash', 'deepseek-chat'] },
            { id: 'kimi', name: 'Kimi Code', lamp: 'bad', models: ['k3.1-pro'] }
          ]
        });

        bridge.botDashboardSnapshot = async () => ({
          ok: true,
          generatedAt: Date.now(),
          bots: fx.state.bots.map((b, i) => ({
            id: b.id, name: b.name, role: b.persona, harness: b.harness, model: b.model,
            messagesCount: 28 - i * 8, tasksCount: 5 - i, activeDays: 7,
            health: { overall: i === 0 ? 'healthy' : (i === 1 ? 'degraded' : 'unhealthy'), layers: { l1: 'healthy', l2: i === 0 ? 'healthy' : 'degraded', l3: 'healthy' } }
          })),
          spaces: [{ id: 'personal', name: '个人空间', botsCount: 3, messagesCount: 64 }],
          organization: { name: 'Bot Studio 本机编队', note: '实时本地执行器与会话汇总' }
        });

        bridge.localDiscovery = async (action, req = {}) => ({
          ok: true,
          spaceId: req.scope?.spaceId || 'personal',
          scopeRevision: req.scope?.scopeRevision ?? 1,
          candidates: [
            { id: 'disc-1', name: 'Bot Studio', path: '/Volumes/SanDisk/OpenBot/unified-final-release-20261123/source', sessionCount: 42, recommended: true },
            { id: 'disc-2', name: 'WorkBuddy Workspace', path: require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', ""), sessionCount: 19, recommended: true }
          ],
          agents: panoramaData.installations.agents.slice(0, 5),
          projects: [
            { id: 'disc-1', name: 'Bot Studio', path: '/Volumes/SanDisk/OpenBot/unified-final-release-20261123/source', sessionCount: 42, recommended: true },
            { id: 'disc-2', name: 'WorkBuddy Workspace', path: require('node:path').join(require('node:os').tmpdir(), 'openbot-public-acceptance', ""), sessionCount: 19, recommended: true }
          ],
          summary: { agentCount: 5, projectCount: 2, sessionCount: 61 }
        });

        return bridge;
      }

      const prev = window.grokbot;
      if (prev) enhanceBridge(prev);
      else {
        let currentBridge;
        Object.defineProperty(window, 'grokbot', {
          configurable: true,
          get() { return currentBridge; },
          set(v) { currentBridge = enhanceBridge(v); }
        });
      }
    });

    await page.goto('file://' + path.join(ROOT, 'renderer/index.html'));
    await page.waitForSelector('#chat-input');
    await page.waitForSelector('#btn-recent-projects');

    // Wait for #composer-task-targets select from active running task, choose conversation target, then trigger live generating turn so BOTH Steer Tray and <select> render together
    await page.waitForSelector('#composer-task-targets select');
    await page.locator('#composer-task-targets select').selectOption('conversation');
    const chatInput = page.locator('#chat-input');
    await chatInput.fill('正在整理全量 UI 检查项，先核对头部和输入栏对齐。');
    await chatInput.press('Enter');
    await page.waitForSelector('#btn-send.stop');
    await page.waitForSelector('#ob-composer-steer-tray[hidden]', { state: 'attached' });
    await chatInput.fill('把本次检查结果排到下一条。');
    await page.waitForSelector('#ob-composer-steer-tray:not([hidden])');
    await page.waitForSelector('#composer-task-targets select');

    // Open Right Workbench Panel ("插件" / DSH tab)
    const openRightBtn = page.locator('#btn-workspace-associations, #btn-bot-sessions').first();
    if (await openRightBtn.isVisible()) await openRightBtn.click();
    const dshTab = page.locator('#bot-pane-tab-dsh');
    if (await dshTab.isVisible()) await dshTab.click();
    await page.waitForTimeout(350);

    // 1. Assert Light Mode Chat + Live Steer Tray + Task Target Select + Right Pane layout integrity
    const chatLightMetrics = await page.evaluate(() => {
      const header = document.getElementById('bot-header');
      const headerRect = header.getBoundingClientRect();
      const clippedHeaderBtns = [];
      for (const btn of header.querySelectorAll('.header-actions button')) {
        const r = btn.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.right > headerRect.right + 1.5 || r.right > window.innerWidth + 1.5) {
          clippedHeaderBtns.push({ id: btn.id || btn.textContent.trim(), right: r.right, headerRight: headerRect.right, winW: window.innerWidth });
        }
      }
      const actions = Array.from(document.querySelectorAll('.composer-tools-actions > *:not([hidden])'))
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && !el.hidden;
        });
      const tops = actions.map((el) => Math.round(el.getBoundingClientRect().top));
      const rowSpread = tops.length ? (Math.max(...tops) - Math.min(...tops)) : 0;

      const taskSelect = document.querySelector('#composer-task-targets select');
      const taskSelectStyle = taskSelect ? getComputedStyle(taskSelect) : null;
      const steerTray = document.getElementById('ob-composer-steer-tray');
      const steerText = steerTray?.innerText || '';
      const composerText = document.querySelector('.composer')?.innerText || '';
      const workbench = document.getElementById('bot-workbench-panel');
      const workbenchOverflow = workbench ? (workbench.scrollWidth - workbench.clientWidth) : 0;
      const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
      return {
        clippedHeaderBtns,
        rowSpread,
        steerVisible: !!(steerTray && !steerTray.hidden && steerTray.getBoundingClientRect().height > 0),
        taskSelectVisible: !!(taskSelect && taskSelect.getBoundingClientRect().height > 0),
        taskSelectAppearance: taskSelectStyle?.appearance || taskSelectStyle?.webkitAppearance,
        taskSelectHeight: taskSelect ? Math.round(taskSelect.getBoundingClientRect().height) : null,
        steerText,
        composerText,
        workbenchOverflow,
        docOverflow
      };
    });

    assert.deepEqual(chatLightMetrics.clippedHeaderBtns, [], 'Header buttons must NOT clip at 1280px with right pane open');
    assert.equal(chatLightMetrics.steerVisible, true, 'Live Steer Tray must be visible during active generation');
    assert.equal(chatLightMetrics.taskSelectVisible, true, 'Composer task-target <select> must be visible with running tasks');
    assert.equal(chatLightMetrics.taskSelectAppearance, 'none', 'Task-target <select> must use custom styled appearance: none');
    assert.ok(chatLightMetrics.taskSelectHeight >= 24 && chatLightMetrics.taskSelectHeight <= 28, 'Task-target <select> height should harmonize (~26px), got ' + chatLightMetrics.taskSelectHeight);
    assert.ok(chatLightMetrics.rowSpread <= 8, 'Composer actions must align on ONE horizontal row at 1280px, got spread=' + chatLightMetrics.rowSpread);
    assert.equal(hasEmojis(chatLightMetrics.steerText), false, 'Steer tray must contain ZERO raw emojis');
    assert.equal(hasEmojis(chatLightMetrics.composerText), false, 'Composer must contain ZERO raw emojis');
    assert.ok(chatLightMetrics.workbenchOverflow <= 2, 'Right workbench pane must not overflow horizontally, got ' + chatLightMetrics.workbenchOverflow);
    assert.ok(chatLightMetrics.docOverflow <= 1, 'Document must have zero horizontal overflow');

    await page.screenshot({ path: path.join(SHOT_DIR, '01-chat-composer-steer-light-1280.png') });

    // 2. Dark Mode + Active Steer Tray With Draft + Slash Skill Popover Open
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'dark');
      document.body.setAttribute('data-theme', 'dark');
      document.body.classList.add('dark');
    });
    await chatInput.fill('/');
    await chatInput.dispatchEvent('input');
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOT_DIR, '02-chat-slash-skills-dark-1280.png') });
    await chatInput.fill('');
    await chatInput.dispatchEvent('input');

    // 3. Compact Viewport 1024x720 Header + Right-Pane Tab Bar Check
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
      document.body.setAttribute('data-theme', 'light');
      document.body.classList.remove('dark');
    });
    await page.setViewportSize({ width: 1024, height: 720 });
    await page.waitForTimeout(300);
    const compactMetrics = await page.evaluate(() => {
      const header = document.getElementById('bot-header');
      const headerRect = header.getBoundingClientRect();
      const clipped = [];
      for (const btn of header.querySelectorAll('.header-actions button')) {
        const r = btn.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        if (r.right > headerRect.right + 1.5 || r.right > window.innerWidth + 1.5) {
          clipped.push({ id: btn.id || btn.textContent.trim(), right: r.right, headerRight: headerRect.right });
        }
      }
      const tabs = Array.from(document.querySelectorAll('#bot-right-pane [data-bot-pane-tab]:not([hidden])'));
      const tabTops = tabs.map((el) => Math.round(el.getBoundingClientRect().top));
      const tabSpread = tabTops.length ? (Math.max(...tabTops) - Math.min(...tabTops)) : 0;
      const info = el => {
        const r=el.getBoundingClientRect(),s=getComputedStyle(el);
        return { id:el.id||el.className, text:el.matches('button')?el.innerText:'', x:r.x,y:r.y,w:r.width,h:r.height,
          textWidth:el.scrollWidth, pad:s.padding, gap:s.gap, min:s.minWidth, font:s.fontSize,grid:s.gridTemplateColumns };
      };
      const panel=document.getElementById('bot-right-pane');
      return { clipped, tabSpread, geometry:[panel,panel.querySelector('.bot-pane-header'),
        panel.querySelector('[role="tablist"]'),...panel.querySelectorAll('.bot-pane-header button:not([hidden])')].filter(Boolean).map(info) };
    });
    fs.writeFileSync(path.join(EVIDENCE_DIR,'compact-layout.json'), JSON.stringify(compactMetrics,null,2));
    await page.screenshot({ path: path.join(SHOT_DIR, '03-header-compact-1024.png') });
    assert.deepEqual(compactMetrics.clipped, [], 'Header buttons must NOT clip at 1024px even with right pane open');
    assert.ok(compactMetrics.tabSpread <= 4, 'Right pane tabs must sit cleanly on a single row at 1024px, got spread=' + compactMetrics.tabSpread);

    // Reset viewport to 1280x860 & open "会话" tab in right pane to click "工程关系"
    await page.setViewportSize({ width: 1280, height: 860 });
    const sessionsTab = page.locator('#bot-pane-tab-sessions');
    if (await sessionsTab.isVisible()) await sessionsTab.click();
    await page.waitForSelector('[data-ouw-action="project-relationships"]');
    await page.locator('[data-ouw-action="project-relationships"]').first().click();
    await page.locator('.ouw-relationships-page, [data-ouw-page^="ProjectRelationships:"]').waitFor({ state: 'visible' });
    if (await page.locator('#bot-pane-close').isVisible()) await page.locator('#bot-pane-close').click();
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(SHOT_DIR, '06-relations-hierarchy-light-1280.png') });
    assert.equal(await page.locator('.ouw-close-button').isVisible(), true,
      'Asynchronous workspace details must not hide the return action in hierarchy view');

    const treeAgents = page.locator('[data-ouw-rel-branch^="agent:"] > summary');
    assert.equal(await treeAgents.count(),4);
    assert.equal(await treeAgents.locator('.ouw-relations-identity[data-brand]').count(),4);
    const project = page.locator('[data-ouw-rel-branch="project:proj-openbot"]');
    if (!(await project.evaluate(el=>el.open))) await project.locator(':scope > summary').click();
    await project.locator('[data-ouw-rel-row="bot:ui_bot"] .ob-agent-bot-avatar').waitFor();
    await page.screenshot({path:path.join(SHOT_DIR,'06b-relations-tree-people-light.png')});

    // Switch to Graph Mode
    await page.locator('[data-ouw-relation-mode="graph"]').click();
    await page.waitForSelector('.ouw-relations-map');
    await page.waitForTimeout(350);

    const graphMetrics = await page.evaluate(() => {
      const closeBtn = document.querySelector('.ouw-close-button');
      const closeRect = closeBtn?.getBoundingClientRect();
      const emptyZeroNodes = Array.from(document.querySelectorAll('.ouw-relations-node[data-empty="true"]'));
      const nodeTitles = Array.from(document.querySelectorAll('.ouw-relations-node-title')).map((el) => el.textContent.trim());
      const identicalUnassignedHeadlines = nodeTitles.filter((t) => t === '未归工程').length;
      const colHeaders = Array.from(document.querySelectorAll('.ouw-relations-column > h3')).map((h) => h.innerText.replace(/\s+/g, ' ').trim());
      const mapEl = document.querySelector('.ouw-relations-map');
      const mapRect = mapEl?.getBoundingClientRect();
      const cols = Array.from(document.querySelectorAll('.ouw-relations-column'));
      const lastColRect = cols.length ? cols[cols.length - 1].getBoundingClientRect() : null;
      const wirePaths = Array.from(document.querySelectorAll('.ouw-relations-wires path'));
      const firstWireOpacity = wirePaths.length ? parseFloat(getComputedStyle(wirePaths[0]).opacity) : 1;
      const summaryStats = Array.from(document.querySelectorAll('.ouw-relations-stat')).map((el) => el.innerText.replace(/\s+/g, ' ').trim());
      return {
        returnControls: Array.from(document.querySelectorAll('.ouw-close-button')).map(btn => {
          const r = btn.getBoundingClientRect();
          return { text: btn.innerText, hidden: btn.hidden, x:r.x, y:r.y, w:r.width, h:r.height,
            host: btn.closest('[data-openbot-unified-workspace-content]')?.className,
            parent: btn.closest('[hidden]')?.className, parentId: btn.closest('[hidden]')?.id };
        }),
        viewport: window.innerWidth,
        agents: Array.from(document.querySelectorAll('.ouw-relations-node[data-node-type="agent"]'),el=>{
          const mark=el.querySelector('.ouw-relations-identity');
          return { runtime:el.dataset.ouwRelNode.slice(6), brand:mark?.dataset.brand,
            painted:!!mark?.querySelector('img')?.naturalWidth && mark.getBoundingClientRect().width>0 };
        }),
        botFaces: document.querySelectorAll('.ouw-relations-node[data-node-type="bot"] .ob-agent-bot-avatar > *').length,
        clippedLabels: Array.from(document.querySelectorAll('.ouw-relations-node-title')).filter(label=>{
          const head=label.parentElement, bounds=head.getBoundingClientRect();
          const text=document.createRange();text.selectNodeContents(label);
          const fragments=Array.from(text.getClientRects()).filter(r=>r.width>0&&r.height>0);
          return !fragments.length || fragments.some(r=>r.right>bounds.right+1||r.left<bounds.left-1||
            r.bottom>bounds.bottom+1||r.top<bounds.top-1) ||
            label.scrollWidth>label.clientWidth+1 || label.scrollHeight>label.clientHeight+1 ||
            head.scrollWidth>head.clientWidth+1;
        }).map(label=>label.innerText),
        closeInViewport: !!(closeRect && closeRect.width > 0 && closeRect.right <= window.innerWidth + 1),
        emptyZeroNodesCount: emptyZeroNodes.length,
        identicalUnassignedHeadlines,
        colHeaders,
        firstWireOpacity,
        summaryStats,
        lastColFitsMap: !!(mapRect && lastColRect && lastColRect.right <= mapRect.right - 1),
        docOverflow: document.documentElement.scrollWidth - window.innerWidth
      };
    });
    fs.writeFileSync(path.join(EVIDENCE_DIR, 'relations-layout.json'), JSON.stringify(graphMetrics,null,2));
    await page.screenshot({ path: path.join(SHOT_DIR, '04-relations-graph-light-1280.png') });
    assert.equal(graphMetrics.closeInViewport, true, 'Return to chat button must be visible inside viewport');
    assert.equal(graphMetrics.agents.length,4);
    assert.ok(graphMetrics.agents.every(a=>a.runtime===a.brand && a.painted),JSON.stringify(graphMetrics.agents));
    assert.equal(graphMetrics.botFaces,3);
    assert.deepEqual(graphMetrics.clippedLabels,[],'Every visible relationship title must fit');
    assert.equal(graphMetrics.emptyZeroNodesCount, 0, 'Zero-session unassigned sources must be hidden by default');
    assert.equal(graphMetrics.identicalUnassignedHeadlines, 0, 'Unassigned boxes must display real source names instead of identical 未归工程 titles');
    assert.ok(graphMetrics.firstWireOpacity >= 0.45, 'Default graph wire opacity must be >= 0.45 for clear readability, got ' + graphMetrics.firstWireOpacity);
    assert.ok(graphMetrics.summaryStats.some((s) => s.includes('4 / 12')), 'KPI summary must reconcile visible vs total agents (4 / 12): ' + JSON.stringify(graphMetrics.summaryStats));
    assert.equal(graphMetrics.lastColFitsMap, true, 'All 5 graph columns must fit inside .ouw-relations-map at 1280px without right-border clipping');
    assert.ok(graphMetrics.docOverflow <= 1, 'Relations view must not cause document horizontal overflow');

    // 5b. Unselected Dark Mode Relations Graph (verify dark default wires)
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'dark');
      document.body.setAttribute('data-theme', 'dark');
      document.body.classList.add('dark');
    });
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SHOT_DIR, '05b-relations-graph-unselected-dark-1280.png') });

    // 5. Scroll inside Graph + Select a Node + Dark Mode
    await page.evaluate(() => {
      const map = document.querySelector('.ouw-relations-map');
      if (map) map.scrollTop = 120;
    });
    await page.locator('.ouw-relations-node').first().click();
    await page.waitForSelector('.ouw-relations-selected');
    await page.waitForTimeout(250);
    const scrolledStickyCheck = await page.evaluate(() => {
      const tb = document.querySelector('.ouw-relations-toolbar')?.getBoundingClientRect();
      const close = document.querySelector('.ouw-close-button')?.getBoundingClientRect();
      return {
        toolbarVisibleTop: !!(tb && tb.top >= 0 && tb.height > 0),
        closeVisibleTop: !!(close && close.top >= 0 && close.right <= window.innerWidth + 1)
      };
    });
    assert.equal(scrolledStickyCheck.toolbarVisibleTop, true, 'Relations toolbar must remain fixed above scrollable map');
    assert.equal(scrolledStickyCheck.closeVisibleTop, true, 'Return to chat header button must remain visible when scrolled');
    await page.screenshot({ path: path.join(SHOT_DIR, '05-relations-graph-scrolled-selected-dark-1280.png') });

    const currentAgent=page.locator('.ouw-relations-node[data-node-type="agent"][aria-pressed="true"]');
    const selectedBrand=await currentAgent.locator('.ouw-relations-identity').getAttribute('data-brand');
    assert.ok(selectedBrand);
    assert.equal(await page.locator('.ouw-relations-selected-head [data-brand]').getAttribute('data-brand'), selectedBrand);
    // Selecting an executor filters to immediate neighbors. Clear it before
    // moving to a Bot two links away, then verify keyboard selection.
    await currentAgent.press('Enter');
    await page.locator('.ouw-relations-selected').waitFor({state:'hidden'});
    const owner=page.locator('[data-ouw-rel-node="bot:ui_bot"]');
    await owner.focus(); await page.keyboard.press('Enter');
    await page.locator('.ouw-relations-selected-head .ob-agent-bot-avatar').waitFor();
    assert.equal(await owner.getAttribute('aria-pressed'),'true');
    assert.equal(await owner.evaluate(btn=>document.activeElement===btn),true);
    await page.screenshot({path:path.join(SHOT_DIR,'05c-relations-owner-keyboard-dark.png')});

    // Close workspace detail back to Chat & switch back to bots view
    await page.locator('.ouw-close-button').click();
    await page.locator('.ouw-relations-map').waitFor({ state:'hidden' });
    await page.waitForTimeout(200);

    // 7 & 8. Health Center Light + Dark
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
      document.body.setAttribute('data-theme', 'light');
      document.body.classList.remove('dark');
      window.OpenBotHealthCenter?.open({ tab: 'overview' });
    });
    await page.waitForSelector('#ob-health-dialog:not([hidden])');
    await page.waitForTimeout(300);
    const healthAudit = await page.evaluate(() => {
      const text = document.getElementById('ob-health-dialog')?.innerText || '';
      const tiny = [];
      for (const el of document.querySelectorAll('#ob-health-dialog .ob-health-layer-label, #ob-health-dialog .ob-health-layer-state, #ob-health-dialog .ob-health-usage-label, #ob-health-dialog .ob-health-usage-sub, #ob-health-dialog .ob-health-foot-meta, #ob-health-dialog .ob-health-card-actions .ob-health-btn')) {
        const fs = parseFloat(getComputedStyle(el).fontSize);
        if (fs < 10.9) tiny.push({ cls: el.className, fs });
      }
      return { text, tiny };
    });
    assert.equal(hasEmojis(healthAudit.text), false, 'Health center must contain zero raw emojis');
    assert.deepEqual(healthAudit.tiny, [], 'Health center labels/buttons must all be >= 11px, got: ' + JSON.stringify(healthAudit.tiny));
    await page.screenshot({ path: path.join(SHOT_DIR, '07-health-center-light-1280.png') });

    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'dark');
      document.body.setAttribute('data-theme', 'dark');
      document.body.classList.add('dark');
    });
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SHOT_DIR, '08-health-center-dark-1280.png') });
    await page.keyboard.press('Escape');
    await page.waitForSelector('#ob-health-dialog[hidden]', { state: 'attached' });
    await page.waitForTimeout(200);

    // 9 & 9b. Global Hub Dark + Light
    await page.locator('#btn-organize').click();
    await page.waitForSelector('#org-workspaces-dialog:not([hidden]), #org-drawer:not(.hidden)');
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOT_DIR, '09-global-hub-dark-1280.png') });
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
      document.body.setAttribute('data-theme', 'light');
      document.body.classList.remove('dark');
    });
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SHOT_DIR, '09b-global-hub-light-1280.png') });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);

    // 11 & 11b. Local Discovery ("扫描本机") Light + Dark (verify zero duplicate actions)
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
      document.body.setAttribute('data-theme', 'light');
      document.body.classList.remove('dark');
      window.OpenBotLocalDiscovery?.open?.({
        scope: { spaceId: 'personal', scopeRevision: 1 },
        getCurrentScope: () => ({ spaceId: 'personal', scopeRevision: 1 }),
        defaultBotId: 'ui_bot',
        botId: 'ui_bot'
      });
    });
    const discDialog = page.locator('.owld-dialog');
    await discDialog.first().waitFor({ state: 'visible' });
    await page.waitForTimeout(300);
    const discoveryAudit = await page.evaluate(() => ({
      chooseCount: document.querySelectorAll('.owld-dialog [data-owld-action="choose-roots"]').length,
      overviewCount: document.querySelectorAll('.owld-dialog [data-owld-action="open-overview-web"], .owld-dialog [data-owld-action="web-overview"]').length
    }));
    assert.equal(discoveryAudit.chooseCount, 1, 'Idle Local Discovery must show choose-roots exactly once, got ' + discoveryAudit.chooseCount);
    assert.equal(discoveryAudit.overviewCount, 1, 'Idle Local Discovery must show web-overview exactly once, got ' + discoveryAudit.overviewCount);
    await page.screenshot({ path: path.join(SHOT_DIR, '11-local-discovery-light-1280.png') });

    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'dark');
      document.body.setAttribute('data-theme', 'dark');
      document.body.classList.add('dark');
    });
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SHOT_DIR, '11b-local-discovery-dark-1280.png') });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);

    // 10 & 10b. Board View Light + Dark
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
      document.body.setAttribute('data-theme', 'light');
      document.body.classList.remove('dark');
    });
    await page.locator('.view-tab[data-view="board"]').click();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SHOT_DIR, '10-board-view-light-1280.png') });
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'dark');
      document.body.setAttribute('data-theme', 'dark');
      document.body.classList.add('dark');
    });
    await page.waitForTimeout(200);
    assert.equal(hasEmojis(await page.locator('#board-view').innerText()), false, 'Board view must contain zero raw emojis');
    await page.screenshot({ path: path.join(SHOT_DIR, '10b-board-view-dark-1280.png') });

    // 12 & 12b. Skin Workshop ("主题皮肤与桌宠工坊") Light + Dark + External Emoji Pack Filter Check
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
      document.body.setAttribute('data-theme', 'light');
      document.body.classList.remove('dark');
    });
    const skinRailBtn = page.locator('#app-rail #btn-rail-skin');
    if (await skinRailBtn.isVisible()) await skinRailBtn.click();
    else await page.evaluate(() => window.OpenBotSkinMarket?.open?.());
    await page.waitForSelector('#ob-skin-dialog:not([hidden])');
    await page.waitForTimeout(300);
    const skinText = await page.locator('#ob-skin-dialog').innerText();
    assert.equal(hasEmojis(skinText), false, 'Skin Workshop must contain zero raw emojis, got sample: ' + skinText.slice(0, 120));
    await page.screenshot({ path: path.join(SHOT_DIR, '12-skin-market-light-1280.png') });
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'dark');
      document.body.setAttribute('data-theme', 'dark');
      document.body.classList.add('dark');
    });
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(SHOT_DIR, '12b-skin-market-dark-1280.png') });
    await page.evaluate(() => {
      window.OpenBotSkinRegistry?.registerCustomSkinPack?.({
        schemaVersion: 'openbot.skin-pack/1',
        id: 'audit.skin.emoji-badge-test',
        seriesId: 'audit-emoji-badge',
        name: '自定义扩展系列',
        badge: '🐱🇨🇳1️⃣👨‍👩‍👧 TEST',
        characters: ['opcat']
      });
      window.OpenBotSkinMarket?.open?.();
    });
    await page.waitForSelector('#ob-skin-dialog [data-series="audit-emoji-badge"]');
    const customSkinText = await page.locator('#ob-skin-dialog').innerText();
    assert.ok(customSkinText.includes('TEST'), 'Sanitized ASCII custom pack badge must remain visible');
    assert.equal(hasEmojis(customSkinText), false, 'External skin pack emoji badges (flags/keycaps/ZWJ) must be stripped completely');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#ob-skin-dialog[hidden]', { state: 'attached' });
    await page.waitForTimeout(200);

    // Multi-viewport responsive checks (1440x900 & 980x720) in chat view
    await page.evaluate(() => {
      document.documentElement.setAttribute('data-theme', 'light');
      document.body.setAttribute('data-theme', 'light');
      document.body.classList.remove('dark');
    });
    await page.locator('.view-tab[data-view="chat"]').click();
    assert.equal(hasEmojis(await page.locator('#bot-header').innerText()), false, 'Chat header must contain zero raw emojis');
    assert.equal(hasEmojis(await page.locator('#bot-right-pane').innerText().catch(() => '')), false, 'Right pane must contain zero raw emojis');
    for (const vp of [{ width: 1440, height: 900 }, { width: 980, height: 720 }]) {
      await page.setViewportSize(vp);
      await page.waitForTimeout(200);
      const vpCheck = await page.evaluate(() => {
        const header = document.getElementById('bot-header');
        const hRect = header.getBoundingClientRect();
        const clipped = Array.from(header.querySelectorAll('.header-actions button')).filter((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && (r.right > hRect.right + 1.5 || r.right > window.innerWidth + 1.5);
        }).map((b) => b.id || b.textContent.trim());
        return { clipped, docOverflow: document.documentElement.scrollWidth - window.innerWidth };
      });
      assert.deepEqual(vpCheck.clipped, [], 'Zero header button clipping at ' + vp.width + 'x' + vp.height);
      assert.ok(vpCheck.docOverflow <= 1, 'Zero horizontal overflow at ' + vp.width + 'x' + vp.height);
    }

    assert.equal(pageErrors.length, 0, 'Zero pageerror expected, got: ' + JSON.stringify(pageErrors));
  } finally {
    await browser.close();
  }
});
