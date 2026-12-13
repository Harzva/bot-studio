'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');

const { CliBridge } = require('../src/cli-bridge');
const { createOpenBotMcpServer } = require('../src/cli-bridge-mcp');
const { ExternalExecutor } = require('../src/external-executor');
const { Store } = require('../src/store');
const {
  redactTraceText,
  loadDistillationEvolution,
  previewBotForgeSync,
  applyBotForgeSync,
  rollbackBotForgeSync
} = require('../src/bot-forge-sync');

const ROOT = path.resolve(__dirname, '..');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CSS_PATH = path.join(ROOT, 'renderer/openbot-bot-workbench-pane.css');
const JS_PATH = path.join(ROOT, 'renderer/openbot-bot-workbench-pane.js');
const SCREENSHOT_DIR = '/Volumes/SanDisk/Builds/bot-forge/multisource-20261125/ui-screenshots';
const EVO_SCREENSHOT_DIR = '/Volumes/SanDisk/Builds/botstudio-swarm-20261125/screenshots';
const ORIGIN = 'http://127.0.0.1:8739';
const testOpts = { timeout: 25000 };

function createFakeStageDir(baseDir) {
  const stageDir = path.join(baseDir, 'stage');
  fs.mkdirSync(path.join(stageDir, 'runtime-skills', 'grok-gitopsbot', 'sandisk-build-guard'), { recursive: true });
  fs.mkdirSync(path.join(stageDir, 'runtime-skills', 'grok-gitopsbot', 'codesign-preflight'), { recursive: true });

  const skill1 = [
    '---',
    'name: "sandisk-build-guard"',
    'description: "强制核验 SanDisk APFS 卷、UUID 与可用空间并禁止 T7 构建"',
    'triggers: ["SanDisk", "UUID", "构建存储"]',
    '---',
    '1. 核对 /Volumes/SanDisk APFS 与 UUID。',
    '2. 确认 >= 10 GiB 可用空间。'
  ].join('\n');

  const skill2 = [
    '---',
    'name: "codesign-preflight"',
    'description: "安装或替换正式包前核验 codesign 与 .last-app-path"',
    'triggers: ["codesign", ".last-app-path", "正式安装"]',
    '---',
    '1. 校验 codesign --verify --deep --strict。',
    '2. 写入 dist/.last-app-path 并单独授权正式安装。'
  ].join('\n');

  fs.writeFileSync(path.join(stageDir, 'runtime-skills', 'grok-gitopsbot', 'sandisk-build-guard', 'SKILL.md'), skill1, 'utf8');
  fs.writeFileSync(path.join(stageDir, 'runtime-skills', 'grok-gitopsbot', 'codesign-preflight', 'SKILL.md'), skill2, 'utf8');

  const personaBlock = [
    '<!-- BOT-FORGE:BEGIN release-build-guardian -->',
    '## [bot-forge] 构建发布与存储守卫',
    '职责路由：执行 macOS 构建、外置 SanDisk 存储核验与正式安装发布门禁时调用。',
    '- [规则] 统一在 /Volumes/SanDisk 构建，不使用 T7。',
    '- [规则] 上一轮测试结果不明确时先查实状态再开启下一轮。',
    '<!-- BOT-FORGE:END release-build-guardian -->'
  ].join('\n');

  fs.writeFileSync(path.join(stageDir, 'staged-bots-patch.json'), JSON.stringify({
    schema: 'bot-forge.botstudio-sync-patch/1',
    generatedAt: '2026-11-25T03:00:00.000Z',
    roleMappings: [
      {
        roleId: 'release-build-guardian',
        roleName: '构建发布与存储守卫',
        matched: true,
        strategy: 'builtin_mapping',
        targetBotId: 'grok-gitopsbot',
        targetBotName: 'GitOpsBot',
        mcpCapabilitySummary: '执行 macOS 构建、外置 SanDisk 存储核验与正式安装发布门禁时调用。',
        personaBlock,
        skillsPatch: [
          { id: 'sandisk-build-guard', name: 'SanDisk 构建存储守卫', desc: '强制核验 SanDisk APFS 卷、UUID 与可用空间并禁止 T7 构建 [关键词: SanDisk, UUID]' },
          { id: 'codesign-preflight', name: '签名预检与安装守卫', desc: '安装或替换正式包前核验 codesign 与 .last-app-path [关键词: codesign, 正式安装]' }
        ]
      }
    ]
  }, null, 2), 'utf8');

  return stageDir;
}

test('CliBridge & MCP openbot_bots expose evolved capabilitySummary and skills without leaking private fields', testOpts, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-bf-mcp-'));
  const state = {
    version: 6,
    primaryBotId: 'grok-gitopsbot',
    bots: [
      {
        id: 'grok-gitopsbot',
        name: 'GitOpsBot',
        title: 'Release Guard',
        providerId: 'p',
        model: 'deepseek-flash',
        harness: 'dsh',
        executionLocation: 'local',
        persona: 'PRIVATE_DESKTOP_BASE\n\n<!-- BOT-FORGE:BEGIN release-build-guardian -->\n## [bot-forge] 构建守卫\n职责路由：执行 macOS 构建存储校验与签名门禁时调用。\n<!-- BOT-FORGE:END release-build-guardian -->',
        messages: [{ role: 'user', text: 'PRIVATE_DESKTOP_MESSAGE' }],
        memory: { profile: 'PRIVATE_DESKTOP_MEMORY', journal: [] },
        files: [],
        skills: [
          { id: 'sandisk-build-guard', name: 'SanDisk 构建存储守卫', desc: '核验 APFS UUID 与 >=10GiB 空间' },
          { id: 'disabled-one', name: '已停用技能', desc: '不应暴露' }
        ],
        disabledSkillIds: ['disabled-one']
      }
    ]
  };

  class NoopExecutor {
    async execute(opt) { return { text: 'ok:' + opt.messages[0].text, stop: 'done' }; }
    async close() {}
  }

  const bridge = new CliBridge({
    home,
    getState: () => state,
    config: { effective: () => ({ apiKey: 'PRIVATE_API_KEY', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }) },
    availabilityForBot: () => '',
    loadExecutor: () => NoopExecutor
  });
  const status = await bridge.start();
  const token = fs.readFileSync(path.join(home, 'cli-bridge', 'token'), 'utf8').trim();
  const clientFacade = {
    call: async (method, route, body) => {
      const res = await fetch(`http://127.0.0.1:${status.port}${route}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined
      });
      return res.json();
    }
  };
  const server = createOpenBotMcpServer({ client: clientFacade });
  const mcp = new Client({ name: 'bf-mcp-test', version: '0.1.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), mcp.connect(ct)]);
  t.after(async () => {
    await mcp.close();
    await server.close();
    await bridge.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const { tools } = await mcp.listTools();
  assert.deepEqual(tools.map(x => x.name).sort(),
    [
      'openbot_bots',
      'openbot_cancel',
      'openbot_dispatch',
      'openbot_knowledge_read',
      'openbot_knowledge_search',
      'openbot_settings_action',
      'openbot_settings_describe',
      'openbot_settings_read',
      'openbot_settings_receipt',
      'openbot_settings_update',
      'openbot_space_dispatch',
      'openbot_space_knowledge_read',
      'openbot_space_knowledge_search',
      'openbot_space_messages',
      'openbot_space_overview',
      'openbot_space_post',
      'openbot_spaces',
      'openbot_task',
      'openbot_ui_skin',
    ]);

  const listed = await mcp.callTool({ name: 'openbot_bots', arguments: { all: true } });
  const parsed = JSON.parse(listed.content[0].text);
  assert.equal(parsed.bots.length, 1);
  const bot = parsed.bots[0];
  assert.equal(bot.title, 'Release Guard');
  assert.match(bot.capabilitySummary, /执行 macOS 构建存储校验与签名门禁时调用/);
  assert.equal(bot.skillCount, 1);
  assert.equal(bot.skills.length, 1);
  assert.equal(bot.skills[0].id, 'sandisk-build-guard');

  const rawStr = JSON.stringify(parsed);
  assert.equal(rawStr.includes('PRIVATE_DESKTOP_BASE'), false);
  assert.equal(rawStr.includes('PRIVATE_DESKTOP_MESSAGE'), false);
  assert.equal(rawStr.includes('PRIVATE_DESKTOP_MEMORY'), false);
  assert.equal(rawStr.includes('PRIVATE_API_KEY'), false);
});

test('ExternalExecutor injects Bot L1 skills only for cli channel while keeping memory/messages/files isolated', testOpts, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-bf-exec-'));
  const bots = [{
    id: 'grok-gitopsbot',
    name: 'GitOpsBot',
    providerId: 'p',
    model: 'test-model',
    harness: 'legacy',
    toolsEnabled: false,
    persona: '职责：构建守卫',
    messages: [{ role: 'user', text: 'PRIVATE_LOCAL_CHAT' }],
    summary: { text: 'PRIVATE_LOCAL_SUMMARY', upTo: 1 },
    memory: { profile: 'PRIVATE_LOCAL_MEMORY', journal: [] },
    files: [{ name: 'secret.txt', content: 'PRIVATE_FILE' }],
    skills: [
      { id: 'sandisk-build-guard', name: 'SanDisk 构建存储守卫', desc: '强制使用 /Volumes/SanDisk 与 UUID 核验 [关键词: SanDisk, UUID]' }
    ]
  }];
  const state = { bots, primaryBotId: 'grok-gitopsbot', shared: { files: [], skills: [] } };
  const calls = [];
  const executor = new ExternalExecutor({
    runtime: {
      home,
      state,
      store: new Store(home),
      config: { effective: () => ({ apiKey: 'fake-key', baseUrl: 'http://127.0.0.1:9/v1', model: 'test-model', profileId: 'p' }) },
      hub: {}
    },
    llm: {
      chatOnce: async req => {
        calls.push(req);
        return { content: 'DONE', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
      }
    }
  });
  t.after(() => {
    executor.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  await executor.execute({
    id: 'cli_task_with_skills',
    botId: 'grok-gitopsbot',
    origin: { channel: 'cli' },
    messages: [{ role: 'user', text: '请帮我核验 SanDisk 构建盘 UUID' }]
  });
  await executor.execute({
    id: 'hub_task_isolated',
    botId: 'grok-gitopsbot',
    origin: { channel: 'hub' },
    messages: [{ role: 'user', text: '你好，检查 SanDisk' }]
  });

  assert.equal(calls.length, 2);
  const cliSystem = JSON.stringify(calls[0].messages);
  assert.ok(cliSystem.includes('SanDisk 构建存储守卫') && cliSystem.includes('强制使用 /Volumes/SanDisk 与 UUID 核验'), 'CLI subagent channel must receive Bot L1 skill catalog/match');
  assert.equal(cliSystem.includes('PRIVATE_LOCAL_'), false);
  assert.equal(cliSystem.includes('PRIVATE_FILE'), false);

  const hubSystem = JSON.stringify(calls[1].messages);
  assert.equal(hubSystem.includes('SanDisk 构建存储守卫'), false, 'Non-CLI hub channel must retain strict skill isolation');
});

test('bot-forge-sync service performs read-only preview, selective apply with snapshot, and clean rollback', testOpts, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-bf-sync-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const stageDir = createFakeStageDir(tmp);
  const userDataDir = path.join(tmp, 'userdata');
  fs.mkdirSync(userDataDir, { recursive: true });

  const bot = {
    id: 'grok-gitopsbot',
    name: 'GitOpsBot',
    persona: 'Initial GitOps Persona.',
    skills: [{ id: 'old-skill', name: '旧技能', desc: '保留原有技能' }],
    disabledSkillIds: []
  };

  const preview = previewBotForgeSync({ bot, stageDir, userDataDir });
  assert.equal(preview.ok, true);
  assert.equal(preview.found, true);
  assert.equal(preview.roleId, 'release-build-guardian');
  assert.equal(preview.skills.length, 2);
  assert.equal(preview.hasRollbackSnapshot, false);
  assert.equal(fs.existsSync(path.join(userDataDir, 'bot-forge-snapshots')), false, 'preview must be strictly read-only');

  // Apply persona + only the first selected skill
  const applied = applyBotForgeSync({
    bot,
    stageDir,
    userDataDir,
    includePersona: true,
    selectedSkillIds: ['sandisk-build-guard']
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.summary.addedSkillsCount, 1);
  assert.equal(applied.patch.skills.length, 2);
  assert.ok(applied.patch.persona.includes('BOT-FORGE:BEGIN release-build-guardian'));
  assert.ok(applied.patch.persona.length <= 7950);
  assert.equal(applied.hasRollbackSnapshot, true);

  for (const sk of applied.patch.skills) {
    assert.deepEqual(Object.keys(sk).sort(), ['desc', 'id', 'name']);
    assert.match(sk.id, /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/);
  }

  // Rollback restores exact initial state
  const rolled = rollbackBotForgeSync({ botId: bot.id, userDataDir });
  assert.equal(rolled.ok, true);
  assert.equal(rolled.patch.persona, 'Initial GitOps Persona.');
  assert.equal(rolled.patch.skills.length, 1);
  assert.equal(rolled.patch.skills[0].id, 'old-skill');
  assert.equal(rolled.hasRollbackSnapshot, false);
});

let browser;
test.before(async () => {
  browser = await chromium.launch({
    headless: true,
    ...(fs.existsSync(CHROME_PATH) ? { executablePath: CHROME_PATH } : {}),
    args: ['--no-sandbox', '--disable-gpu', '--disable-background-networking']
  });
});

test.after(async () => {
  if (browser) await browser.close();
});

for (const theme of ['light', 'dark']) {
  test(`Bot workbench diff review drawer (${theme} mode): preview, selective apply, rollback, >=11px typography & screenshots`, testOpts, async () => {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      colorScheme: theme
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', e => pageErrors.push(String(e)));

    await page.route(ORIGIN + '/', route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html>
<html data-theme="${theme}">
<head>
  <meta charset="utf-8">
  <style>
    :root {
      --bg: ${theme === 'dark' ? '#1c1d21' : '#f6f7f9'};
      --bg-panel: ${theme === 'dark' ? '#25272d' : '#ffffff'};
      --bg-soft: ${theme === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.05)'};
      --bg-field: ${theme === 'dark' ? '#1e2025' : '#ffffff'};
      --bg-hover: ${theme === 'dark' ? '#32353d' : 'rgba(15,23,42,0.08)'};
      --border: ${theme === 'dark' ? '#434752' : '#d4d4d8'};
      --border-soft: ${theme === 'dark' ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.12)'};
      --text: ${theme === 'dark' ? '#f2f3f5' : '#18181b'};
      --text-2: ${theme === 'dark' ? '#c2c6d0' : '#52525b'};
      --text-3: ${theme === 'dark' ? '#9aa0ad' : '#71717a'};
      --accent: ${theme === 'dark' ? '#60a5fa' : '#0b66d6'};
      --accent-soft: ${theme === 'dark' ? 'rgba(96,165,250,0.18)' : 'rgba(11,102,214,0.11)'};
      --focus: ${theme === 'dark' ? '#60a5fa' : '#0b66d6'};
      --mac-control: ${theme === 'dark' ? '#2e3139' : '#f4f4f5'};
    }
    body { margin: 0; padding: 16px; background: var(--bg); color: var(--text); font: 13px system-ui, -apple-system, sans-serif; color-scheme: ${theme}; }
    .btn { font: inherit; padding: 4px 9px; border: 1px solid var(--border-soft); border-radius: 7px; background: var(--mac-control); color: inherit; cursor: pointer; }
    #bot-workbench-panel { width: 356px; padding: 12px; border-radius: 12px; background: var(--bg-panel); border: 1px solid var(--border-soft); }
  </style>
</head>
<body><section id="bot-workbench-panel"></section></body>
</html>`
    }));

    await page.goto(ORIGIN + '/');
    await page.addStyleTag({ path: CSS_PATH });
    await page.addScriptTag({ path: JS_PATH });

    const metrics = await page.evaluate(async () => {
      const root = document.getElementById('bot-workbench-panel');
      let hasSnapshot = false;
      let appliedSkills = [];
      const appliedPayloads = [];
      let rolledBack = 0;

      const makeSkillsSnapshot = () => ({
        ok: true,
        botId: 'grok-gitopsbot',
        isPersonalLocal: true,
        layers: {
          enabled: [
            { slug: 'old-skill', id: 'old-skill', name: '原有发布检查', summary: '既有能力卡片', sourceKind: 'bot' },
            ...appliedSkills
          ],
          pool: [],
          agentNative: []
        },
        disabled: [],
        shadowed: []
      });

      const makePreview = () => ({
        ok: true,
        found: true,
        stageDir: '/Volumes/SanDisk/Builds/bot-forge/multisource-20261125/botstudio-stage',
        botId: 'grok-gitopsbot',
        roleId: 'release-build-guardian',
        roleName: '构建发布与存储守卫',
        mcpCapabilitySummary: '执行构建、SanDisk 磁盘核验与代码签名检查时调用。',
        persona: {
          beforeLength: 420,
          afterLength: 780,
          maxChars: 7950,
          changed: true,
          blockPreview: '<!-- BOT-FORGE:BEGIN release-build-guardian -->\n## [bot-forge] 构建发布与存储守卫\n- [规则] 统一在 /Volumes/SanDisk 构建。\n<!-- BOT-FORGE:END release-build-guardian -->'
        },
        skills: [
          {
            id: 'sandisk-build-guard',
            slug: 'sandisk-build-guard',
            name: 'SanDisk 构建存储守卫',
            desc: '核验 APFS UUID 与 >= 10 GiB 可用空间。',
            status: appliedSkills.some(s => s.slug === 'sandisk-build-guard') ? 'unchanged' : 'new'
          },
          {
            id: 'codesign-preflight',
            slug: 'codesign-preflight',
            name: '签名预检与安装守卫',
            desc: '安装前检查 codesign 与 .last-app-path。',
            status: appliedSkills.some(s => s.slug === 'codesign-preflight') ? 'unchanged' : 'new'
          }
        ],
        availableRoles: [{ roleId: 'release-build-guardian', roleName: '构建发布与存储守卫', targetBotId: 'grok-gitopsbot' }],
        hasRollbackSnapshot: hasSnapshot
      });

      const bridge = {
        listBotSkills: async () => makeSkillsSnapshot(),
        toggleBotSkill: async () => makeSkillsSnapshot(),
        previewBotForgeSync: async () => makePreview(),
        applyBotForgeSync: async (payload) => {
          appliedPayloads.push(payload);
          hasSnapshot = true;
          appliedSkills = (payload.selectedSkillIds || []).map(id => ({
            slug: id,
            id,
            name: id === 'sandisk-build-guard' ? 'SanDisk 构建存储守卫' : '签名预检与安装守卫',
            summary: '来自 bot-forge 增量锻造',
            sourceKind: 'bot'
          }));
          return {
            ok: true,
            summary: { addedSkillsCount: appliedSkills.length, updatedSkillsCount: 0, totalSkills: 1 + appliedSkills.length },
            preview: makePreview(),
            skillsSnapshot: makeSkillsSnapshot()
          };
        },
        rollbackBotForgeSync: async () => {
          rolledBack += 1;
          hasSnapshot = false;
          appliedSkills = [];
          return { ok: true, preview: makePreview(), skillsSnapshot: makeSkillsSnapshot() };
        }
      };

      const pane = window.OpenBotBotWorkbenchPane.mount({ root, bridge, tr: zh => zh, openSkills: () => {} });
      pane.render({ id: 'grok-gitopsbot', name: 'GitOpsBot', executionLocation: 'local', skills: [] }, true);
      await new Promise(r => setTimeout(r, 30));

      const triggerBtn = root.querySelector('#workbench-bot-forge-review');
      triggerBtn.click();
      await new Promise(r => setTimeout(r, 30));

      // Expand persona diff preview for screenshot inspection
      const diffDet = root.querySelector('.bot-workbench-forge-diff-details');
      if (diffDet) diffDet.open = true;

      // Measure minimum font size and horizontal overflow inside drawer
      const panel = root.querySelector('.bot-workbench-forge-panel');
      let minFontPx = 999;
      for (const el of panel.querySelectorAll('*')) {
        const fs = Number.parseFloat(getComputedStyle(el).fontSize);
        if (Number.isFinite(fs) && fs < minFontPx) minFontPx = fs;
      }
      const overflowPx = root.scrollWidth - root.clientWidth;

      // Uncheck codesign-preflight, keep sandisk-build-guard + persona, click apply
      const secondCb = root.querySelector('input[data-forge-skill-id="codesign-preflight"]');
      secondCb.click();
      root.querySelector('#workbench-bot-forge-apply').click();
      await new Promise(r => setTimeout(r, 35));

      const skillsAfterApply = root.querySelectorAll('[data-skill-slug]').length;
      const hasRollbackBtn = Boolean(root.querySelector('#workbench-bot-forge-rollback'));

      return {
        appliedPayloads,
        skillsAfterApply,
        hasRollbackBtn,
        minFontPx,
        overflowPx,
        rolledBackBeforeClick: rolledBack
      };
    });

    assert.equal(metrics.appliedPayloads.length, 1);
    assert.equal(metrics.appliedPayloads[0].includePersona, true);
    assert.deepEqual(metrics.appliedPayloads[0].selectedSkillIds, ['sandisk-build-guard']);
    assert.equal(metrics.skillsAfterApply, 2);
    assert.equal(metrics.hasRollbackBtn, true);
    assert.ok(metrics.minFontPx >= 11, `Expected all text >= 11px, got ${metrics.minFontPx}px`);
    assert.ok(metrics.overflowPx <= 1, `Expected no horizontal overflow, got ${metrics.overflowPx}px`);

    await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${theme}.png`), fullPage: true });

    // Trigger rollback and confirm pre-sync skill list restores cleanly
    const afterRollback = await page.evaluate(async () => {
      document.querySelector('#workbench-bot-forge-rollback').click();
      await new Promise(r => setTimeout(r, 35));
      return {
        skillsAfterRollback: document.querySelectorAll('[data-skill-slug]').length,
        hasRollbackAfter: Boolean(document.querySelector('#workbench-bot-forge-rollback'))
      };
    });
    assert.equal(afterRollback.skillsAfterRollback, 1);
    assert.equal(afterRollback.hasRollbackAfter, false);
    assert.deepEqual(pageErrors, []);

    await context.close();
  });
}

test('loadDistillationEvolution & redactTraceText load bounded funnel/trace/eval metadata and ignore symlinks safely', testOpts, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-bf-evo-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  assert.equal(
    redactTraceText('Use sk-1234567890abcdef1234 and Bearer mysecrettoken99 in /Users/alice/private/key.pem\nline2'),
    'Use [SECRET_REDACTED] and Bearer [REDACTED] in /Users/[USER]/private/key.pem line2'
  );

  const runRoot = path.join(tmp, 'multisource-20261125');
  const stageDir = path.join(runRoot, 'botstudio-stage');
  fs.mkdirSync(path.join(runRoot, 'refined'), { recursive: true });
  fs.mkdirSync(path.join(runRoot, 'forge'), { recursive: true });
  fs.mkdirSync(stageDir, { recursive: true });
  fs.mkdirSync(path.join(stageDir, 'runtime-skills', 'grok-gitopsbot', 'sandisk-build-guard'), { recursive: true });
  fs.writeFileSync(
    path.join(stageDir, 'runtime-skills', 'grok-gitopsbot', 'sandisk-build-guard', 'SKILL.md'),
    '---\nname: "sandisk-build-guard"\ndescription: "SanDisk check"\n---\nUse /Volumes/SanDisk.\n',
    'utf8'
  );
  fs.writeFileSync(path.join(stageDir, 'staged-bots-patch.json'), JSON.stringify({
    schema: 1,
    generatedAt: '2026-11-25T10:00:00Z',
    roleMappings: [{
      roleId: 'release-build-guardian',
      roleName: '构建发布与存储守卫',
      targetBotId: 'grok-gitopsbot',
      strategy: 'merge_meta_profile_and_skills',
      mcpCapabilitySummary: 'Build & codesign guard',
      personaBlock: '<!-- BOT-FORGE:BEGIN release-build-guardian -->\n- Rule 1\n<!-- BOT-FORGE:END release-build-guardian -->',
      attachedSkillDirs: ['runtime-skills/grok-gitopsbot/sandisk-build-guard']
    }]
  }), 'utf8');
  fs.writeFileSync(path.join(runRoot, 'refined', 'index.json'), JSON.stringify({
    schema: 1,
    sessionCount: 30,
    totalRawBytes: 192221761,
    totalL1Bytes: 585100,
    totalL2Bytes: 32056,
    overallL1ReductionPct: 99.7,
    overallL2ReductionPct: 99.98,
    totalEstL1Tokens: 164277,
    totalEstL2Tokens: 9073,
    totalSecretsRedacted: 485,
    sessions: [
      { sourceAgent: 'codex' },
      { sourceAgent: 'codex' },
      { sourceAgent: 'claude sk-1234567890abcdef1234' }
    ]
  }), 'utf8');
  fs.writeFileSync(path.join(runRoot, 'forge', 'evidence.jsonl'), [
    JSON.stringify({ id: 'ev_1', signalType: 'explicit_correction' }),
    JSON.stringify({ id: 'ev_2', signalType: 'standing_rule' }),
    JSON.stringify({ id: 'ev_3', signalType: 'friction_loop' }),
    'not-json-line'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(runRoot, 'forge', 'botstudio-upgrades.json'), JSON.stringify({
    upgrades: [{
      botId: 'release-build-guardian',
      botName: '构建发布与存储守卫',
      metaProfilePatch: {
        rulesDelta: [{
          id: 'rl_1',
          text: 'Never use sk-abcdefghijklmnop or /Users/alice/secret in builds',
          kind: 'hard_rule',
          confidence: 0.91,
          evidenceRefs: [{
            atomId: 'ev_1',
            sessionId: '01a1fd09-ba39-7991-8224-80985c855c18',
            sourceAgent: 'codex',
            lineRef: 2771,
            turnIndex: 64,
            signalType: 'explicit_correction',
            excerpt: 'Stop Bearer supersecrettoken123 in /Users/alice/Builds'
          }]
        }],
        skillsToAttach: [{
          id: 'sandisk-build-guard',
          name: 'SanDisk 构建守卫',
          confidence: 0.95,
          evidenceRefs: [{ atomId: 'ev_1' }]
        }]
      }
    }]
  }), 'utf8');

  const benchDir = path.join(tmp, 'closed-loop-exp-20261125');
  fs.mkdirSync(benchDir, { recursive: true });
  fs.writeFileSync(path.join(benchDir, 'eval-summary.json'), JSON.stringify({
    suiteId: 'bot-forge-closed-loop-20261125 Bearer mysecrettoken99',
    generatedAt: '2026-11-25T01:02:34.958Z',
    harnessV2: { version: 2, activePersona: 3, activeRules: 43, activeSkills: 6 },
    arms: [
      { name: 'v0', label: 'Bare Codex', avgScore: 17, fullPassCount: 0, checksPassed: 3, checksTotal: 20, tasks: [{}, {}, {}] },
      { name: 'v1', label: 'Harness v1', avgScore: 83, fullPassCount: 3, checksPassed: 16, checksTotal: 20, tasks: [{}, {}, {}] },
      { name: 'v2', label: 'Harness v2', avgScore: 89, fullPassCount: 4, checksPassed: 18, checksTotal: 20, tasks: [{}, {}, {}] }
    ]
  }), 'utf8');

  const userDataDir = path.join(tmp, 'userdata');
  fs.mkdirSync(userDataDir, { recursive: true });
  const bot = { id: 'grok-gitopsbot', name: 'GitOpsBot', persona: 'Init', skills: [], disabledSkillIds: [] };

  const preview = previewBotForgeSync({ bot, stageDir, userDataDir });
  assert.equal(preview.evolution?.available, true);
  assert.equal(preview.evolution.runId, 'multisource-20261125');
  assert.equal(preview.evolution.funnel.sessionCount, 30);
  assert.deepEqual(preview.evolution.funnel.bySource, { codex: 2, 'claude [SECRET_REDACTED]': 1 });
  assert.equal(preview.evolution.evidenceSummary.totalAtoms, 3);
  assert.equal(preview.evolution.roleTrace.rules.length, 1);
  assert.equal(preview.evolution.roleTrace.rules[0].text.includes('sk-'), false);
  assert.equal(preview.evolution.roleTrace.rules[0].text.includes('/Users/alice'), false);
  assert.equal(preview.evolution.roleTrace.rules[0].evidence[0].excerpt.includes('supersecrettoken123'), false);
  assert.equal(preview.evolution.benchmark.suiteId.includes('mysecrettoken99'), false);
  assert.match(preview.evolution.benchmark.suiteId, /Bearer \[REDACTED\]/);
  assert.equal(preview.evolution.benchmark.arms.length, 3);
  assert.equal(preview.evolution.benchmark.arms[2].avgScore, 89);
  assert.equal(preview.evolution.governance.hasSnapshot, false);

  applyBotForgeSync({ bot, stageDir, userDataDir, includePersona: true, selectedSkillIds: ['sandisk-build-guard'] });
  const afterApply = previewBotForgeSync({ bot, stageDir, userDataDir });
  assert.equal(afterApply.evolution.governance.hasSnapshot, true);
  assert.equal(afterApply.evolution.governance.modeOctal, '0600');

  // Symlinked optional files are safely ignored (fail-closed without crashing preview)
  fs.unlinkSync(path.join(runRoot, 'refined', 'index.json'));
  fs.symlinkSync(path.join(stageDir, 'staged-bots-patch.json'), path.join(runRoot, 'refined', 'index.json'));
  const symEvo = loadDistillationEvolution({ stageDir, roleId: 'release-build-guardian', userDataDir, botId: bot.id });
  assert.equal(symEvo.funnel, null);
  assert.equal(symEvo.available, true);
});

for (const theme of ['light', 'dark']) {
  test(`Bot Workbench evolution visualizer renders 3-tab funnel/trace/eval cleanly in ${theme} mode`, testOpts, async t => {
    fs.mkdirSync(EVO_SCREENSHOT_DIR, { recursive: true });
    const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext({ viewport: { width: 420, height: 860 }, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', e => pageErrors.push(String(e)));

    await page.route(ORIGIN + '/', route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html>
<html data-theme="${theme}">
<head>
  <meta charset="utf-8">
  <style>
    :root {
      --bg: ${theme === 'dark' ? '#1c1d21' : '#f6f7f9'};
      --bg-panel: ${theme === 'dark' ? '#25272d' : '#ffffff'};
      --bg-soft: ${theme === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.05)'};
      --bg-field: ${theme === 'dark' ? '#1e2025' : '#ffffff'};
      --bg-hover: ${theme === 'dark' ? '#32353d' : 'rgba(15,23,42,0.08)'};
      --border: ${theme === 'dark' ? '#434752' : '#d4d4d8'};
      --border-soft: ${theme === 'dark' ? 'rgba(255,255,255,0.14)' : 'rgba(15,23,42,0.12)'};
      --text: ${theme === 'dark' ? '#f2f3f5' : '#18181b'};
      --text-2: ${theme === 'dark' ? '#c2c6d0' : '#52525b'};
      --text-3: ${theme === 'dark' ? '#9aa0ad' : '#71717a'};
      --accent: ${theme === 'dark' ? '#60a5fa' : '#0b66d6'};
      --accent-soft: ${theme === 'dark' ? 'rgba(96,165,250,0.18)' : 'rgba(11,102,214,0.11)'};
      --focus: ${theme === 'dark' ? '#60a5fa' : '#0b66d6'};
      --mac-control: ${theme === 'dark' ? '#2e3139' : '#f4f4f5'};
    }
    body { margin: 0; padding: 16px; background: var(--bg); color: var(--text); font: 13px system-ui, -apple-system, sans-serif; color-scheme: ${theme}; }
    .btn { font: inherit; padding: 4px 9px; border: 1px solid var(--border-soft); border-radius: 7px; background: var(--mac-control); color: inherit; cursor: pointer; }
    #bot-workbench-panel { width: 356px; padding: 12px; border-radius: 12px; background: var(--bg-panel); border: 1px solid var(--border-soft); }
  </style>
</head>
<body><section id="bot-workbench-panel"></section></body>
</html>`
    }));

    await page.goto(ORIGIN + '/');
    await page.addStyleTag({ path: CSS_PATH });
    await page.addScriptTag({ path: JS_PATH });

    const metrics = await page.evaluate(async () => {
      const root = document.getElementById('bot-workbench-panel');
      const evolutionPayload = {
        available: true,
        runId: 'multisource-20261125',
        funnel: {
          sessionCount: 30,
          totalRawBytes: 192221761,
          totalL1Bytes: 585100,
          totalL2Bytes: 32056,
          overallL1ReductionPct: 99.7,
          overallL2ReductionPct: 99.98,
          totalEstL1Tokens: 164277,
          totalEstL2Tokens: 9073,
          totalSecretsRedacted: 485,
          bySource: { codex: 25, claude: 5 }
        },
        evidenceSummary: {
          totalAtoms: 19,
          bySignalType: { explicit_correction: 12, standing_rule: 6, friction_loop: 1 }
        },
        roleTrace: {
          roleId: 'release-build-guardian',
          roleName: '构建发布与存储守卫',
          rules: [{
            id: 'rl_1',
            text: '后续构建与依赖缓存统一放在 /Volumes/SanDisk，不得写入 T7 或内盘。',
            kind: 'hard_rule',
            confidence: 0.94,
            evidence: [{
              atomId: 'ev_1',
              sourceAgent: 'codex',
              sessionId: '01a1fd09-ba3',
              lineRef: 2771,
              turnIndex: 64,
              signalType: 'explicit_correction',
              excerpt: '用户明确纠正：后续所有构建都在闪迪，不要再使用 T7。'
            }]
          }],
          skills: [{ id: 'sandisk-build-guard', name: 'SanDisk 构建守卫', confidence: 0.95, evidenceCount: 3 }]
        },
        benchmark: {
          suiteId: 'bot-forge-closed-loop-20261125',
          generatedAt: '2026-11-25T01:02:34Z',
          harnessV2: { version: 2, activePersona: 3, activeRules: 43, activeSkills: 6 },
          arms: [
            { name: 'v0', label: 'Bare Codex', avgScore: 17, fullPassCount: 0, taskCount: 5, checksPassed: 3, checksTotal: 20 },
            { name: 'v1', label: 'Harness v1', avgScore: 83, fullPassCount: 3, taskCount: 5, checksPassed: 16, checksTotal: 20 },
            { name: 'v2', label: 'Harness v2', avgScore: 89, fullPassCount: 4, taskCount: 5, checksPassed: 18, checksTotal: 20 }
          ]
        },
        governance: { hasSnapshot: true, modeOctal: '0600', capturedAt: '2026-11-25T03:30:00Z' }
      };

      const bridge = {
        listBotSkills: async () => ({
          ok: true, botId: 'grok-gitopsbot', isPersonalLocal: true,
          layers: { enabled: [], pool: [], agentNative: [] }, disabled: [], shadowed: []
        }),
        previewBotForgeSync: async () => ({
          ok: true,
          found: true,
          stageDir: '/Volumes/SanDisk/Builds/bot-forge/multisource-20261125/botstudio-stage',
          botId: 'grok-gitopsbot',
          roleId: 'release-build-guardian',
          roleName: '构建发布与存储守卫',
          mcpCapabilitySummary: '执行构建、SanDisk 核验与代码签名检查时调用。',
          persona: { beforeLength: 420, afterLength: 780, maxChars: 7950, changed: true, blockPreview: '' },
          skills: [{ id: 'sandisk-build-guard', slug: 'sandisk-build-guard', name: 'SanDisk 构建守卫', desc: '核验 SanDisk APFS UUID', status: 'new' }],
          availableRoles: [{ roleId: 'release-build-guardian', roleName: '构建发布与存储守卫', targetBotId: 'grok-gitopsbot' }],
          hasRollbackSnapshot: true,
          evolution: evolutionPayload
        })
      };

      const pane = window.OpenBotBotWorkbenchPane.mount({ root, bridge, tr: zh => zh, openSkills: () => {} });
      pane.render({ id: 'grok-gitopsbot', name: 'GitOpsBot', executionLocation: 'local', skills: [] }, true);
      await new Promise(r => setTimeout(r, 30));

      root.querySelector('#workbench-bot-forge-review').click();
      await new Promise(r => setTimeout(r, 30));

      const evo = root.querySelector('[data-testid="bot-forge-evolution"]');
      const funnelText = evo.textContent;
      const funnelTabEl = root.querySelector('[data-forge-evo-tab="funnel"]');
      const funnelSelected = funnelTabEl.getAttribute('aria-selected');
      const funnelControls = funnelTabEl.getAttribute('aria-controls');
      const funnelTabIndex = funnelTabEl.tabIndex;
      const traceInitialTabIndex = root.querySelector('[data-forge-evo-tab="trace"]').tabIndex;
      const panelLabelledBy = root.querySelector('#bot-forge-evo-panel').getAttribute('aria-labelledby');

      // Keyboard navigation: ArrowRight from funnel moves selection + focus to trace
      funnelTabEl.focus();
      funnelTabEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      const activeIdAfterArrow = document.activeElement?.id || '';
      const traceText = root.querySelector('[data-testid="bot-forge-evolution"]').textContent;
      const traceSelected = root.querySelector('[data-forge-evo-tab="trace"]').getAttribute('aria-selected');

      root.querySelector('[data-forge-evo-tab="bench"]').click();
      const benchText = root.querySelector('[data-testid="bot-forge-evolution"]').textContent;
      const benchSelected = root.querySelector('[data-forge-evo-tab="bench"]').getAttribute('aria-selected');

      // Switch back to funnel for full screenshot capture
      root.querySelector('[data-forge-evo-tab="funnel"]').click();

      const panel = root.querySelector('.bot-workbench-forge-panel');
      let minFontPx = 999;
      for (const el of panel.querySelectorAll('*')) {
        const fs = Number.parseFloat(getComputedStyle(el).fontSize);
        if (Number.isFinite(fs) && fs < minFontPx) minFontPx = fs;
      }
      return {
        funnelText,
        funnelSelected,
        funnelControls,
        funnelTabIndex,
        traceInitialTabIndex,
        panelLabelledBy,
        activeIdAfterArrow,
        traceText,
        traceSelected,
        benchText,
        benchSelected,
        minFontPx,
        overflowPx: root.scrollWidth - root.clientWidth,
        panelText: panel.textContent
      };
    });

    assert.equal(metrics.funnelSelected, 'true');
    assert.equal(metrics.funnelControls, 'bot-forge-evo-panel');
    assert.equal(metrics.panelLabelledBy, 'bot-forge-evo-tab-funnel');
    assert.equal(metrics.funnelTabIndex, 0);
    assert.equal(metrics.traceInitialTabIndex, -1);
    assert.equal(metrics.activeIdAfterArrow, 'bot-forge-evo-tab-trace');
    assert.match(metrics.funnelText, /30 会话/);
    assert.match(metrics.funnelText, /99\.7%/);
    assert.match(metrics.funnelText, /19 条/);
    assert.match(metrics.funnelText, /0600 原子快照/);
    assert.equal(metrics.traceSelected, 'true');
    assert.match(metrics.traceText, /2771/);
    assert.match(metrics.traceText, /explicit_correction/);
    assert.equal(metrics.benchSelected, 'true');
    assert.match(metrics.benchText, /\+72 分/);
    assert.match(metrics.benchText, /89\/100/);
    assert.ok(metrics.minFontPx >= 11, `Expected min font >= 11px, got ${metrics.minFontPx}`);
    assert.ok(metrics.overflowPx <= 1, `Expected overflow <= 1px, got ${metrics.overflowPx}`);
    assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(metrics.panelText), false);
    assert.deepEqual(pageErrors, []);

    await page.screenshot({ path: path.join(EVO_SCREENSHOT_DIR, `${theme}-evolution.png`), fullPage: true });
    await context.close();
  });
}
