'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { buildReportData, writeTemplateReport } = require('../src/discovery-template-report');
const { projectReportDetails } = require('../src/discovery-report-details');

const GROUND_TRUTH_HTML = '/Volumes/SanDisk/OpenBot/project-import-bot-profile-20261126/outputs/20261126-project-import-ranking/工程导入推荐.html';
const CHROME_PATH = process.env.OPENBOT_TEST_CHROMIUM || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function makeTmpDir(t, prefix = 'discovery-report-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function extractReportJson(html) {
  const marker = '<script type="application/json" id="report-data">';
  const start = html.indexOf(marker);
  assert.ok(start >= 0, 'missing report-data script');
  const end = html.indexOf('</script>', start + marker.length);
  assert.ok(end > start, 'unterminated report-data script');
  return JSON.parse(html.slice(start + marker.length, end));
}

function reportWithMetrics(metrics) {
  return buildReportData({
    deviceId: 'local-test',
    deviceName: 'local-test',
    inventory: { status: 'complete', roots: [] },
    preview: {
      projects: [{
        id: 'project-test', name: '工程', canonicalPath: '/tmp/project-test',
        priority: { tier: 'high', reasons: [] }, workTags: [], starterRecommendations: [],
        existingProjects: [], reportDetails: { sourceRecords: [] }, metrics
      }]
    }
  });
}

test('usage keeps user inputs unknown when only token coverage is available', () => {
  const report = reportWithMetrics({
    sessionCount: 1, tokenTotal: 7, tokenStatus: 'measured',
    humanInterventions: 0, humanInterventionsSource: 'unavailable', activeAgents: []
  });
  assert.equal(report.audit.usage.tokens, 7);
  assert.equal(report.audit.usage.userInputs, null);
  assert.equal(report.audit.usageStatus, 'partial');
});

test('usage keeps tokens unknown when only human-input coverage is available', () => {
  const report = reportWithMetrics({
    sessionCount: 1, tokenTotal: 0, tokenStatus: 'unavailable',
    humanInterventions: 2, humanInterventionsSource: 'measured', activeAgents: []
  });
  assert.equal(report.audit.usage.tokens, null);
  assert.equal(report.audit.usage.userInputs, 2);
  assert.equal(report.audit.usageStatus, 'partial');
});

test('package and Vault projections keep only report-safe fields', () => {
  const report = buildReportData({
    deviceId: 'local-test', deviceName: 'local-test',
    inventory: {
      status: 'complete', roots: [],
      packages: [{ name: 'package', schema: 'v1', profileCount: 2, profileNames: ['工程 Profile'], botCount: 1, secret: 'PRIVATE_PACKAGE_SECRET' }],
      botVaults: [{ name: 'Vault', count: 3, apiKey: 'PRIVATE_VAULT_KEY' }]
    },
    preview: { projects: [] }
  });
  assert.deepEqual(report.inventory.packages, [{ name: 'package', schema: 'v1', profileCount: 2, profileNames: ['工程 Profile'], botCount: 1 }]);
  assert.deepEqual(report.inventory.botVaults, [{ name: 'Vault', count: 3 }]);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_PACKAGE_SECRET|PRIVATE_VAULT_KEY/);
});

test('known session totals retain a pending import boundary without usage data', () => {
  const report = reportWithMetrics({
    sessionCount: 2, tokenTotal: 0, tokenStatus: 'unavailable',
    humanInterventions: 0, humanInterventionsSource: 'unavailable', activeAgents: []
  });
  assert.equal(report.rows[0].sessionImportMode, 'pending');
  assert.equal(report.rows[0].sessionImportLabel, '待核对会话边界');
  assert.equal(report.audit.readonlySessionTotal, null);
});

test('history index totals stay separate from filesystem project totals', () => {
  const report = buildReportData({
    deviceId: 'local-test', deviceName: 'local-test',
    inventory: { status: 'partial', roots: [], historySummary: {
      projectCount: 12, sessionCount: 48, sourceCount: 4, coverage: 'partial'
    } },
    preview: { projects: [] }
  });
  assert.equal(report.audit.count, 0);
  assert.equal(report.audit.historyProjectTotal, 12);
  assert.equal(report.audit.historySessionTotal, 48);
  assert.equal(report.audit.historySourceCount, 4);
  assert.equal(report.inventory.historySummary.coverage, 'partial');
});

test('reference report data keeps ranking, usage, T3 and embedded artwork', () => {
  const report = buildReportData({
    deviceId: 'local-test', deviceName: 'local-test',
    inventory: { status: 'complete', roots: [] },
    preview: { projects: [] },
    reportData: {
      audit: {
        projectSessionTotal: 8, projectMain: 3, projectConfirmed: 2,
        usage: { tokens: 99, userInputs: 7, agentCount: 1, count: 8, bySource: [] }
      },
      rows: [{
        rank: 1, name: '历史工程', folder: '/tmp/history-project', tier: '优先导入',
        main: 3, confirmed: 2, sessionTotal: 8, sourceCounts: [{ name: 'Codex', main: 3, total: 8 }],
        profile: { name: '历史 BOT', role: 'software', executor: 'auto', reason: '已有 profile' },
        initialProfile: { id: 'engineering', title: '工程开发 BOT', avatarKey: 'studio-t1', description: '共享工程能力', executor: '自动选择', systemPrompt: '核对工程', context: [], skills: [] },
        usage: { tokens: 99, userInputs: 7, agents: ['Codex'], agentCount: 1, count: 8 },
        workTags: ['工程开发']
      }],
      t3: [{ name: 'T3 工程', folder: '/tmp/t3', stage: '精确命中候选目录', imported: 2, native: 1 }],
      taxonomy: ['工程开发'],
      agentLogos: { Codex: 'data:image/svg+xml;base64,ZmFrZQ==' },
      botLogos: { '': 'data:image/svg+xml;base64,ZmFrZQ==' },
      sharedRoles: [{ profileId: 'engineering', projectRanks: [1], evidence: ['共享工程'], profile: { id: 'engineering', title: '工程开发 BOT', avatarKey: 'studio-t1', description: '共享工程能力', executor: '自动选择', systemPrompt: '核对工程', context: [], skills: [] } }]
    }
  });
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].tier, '优先导入');
  assert.equal(report.rows[0].sessionTotal, 8);
  assert.equal(report.audit.projectSessionTotal, 8);
  assert.equal(report.audit.projectMain, 3);
  assert.equal(report.t3.length, 1);
  assert.deepEqual(report.taxonomy, ['工程开发']);
  assert.equal(report.agentLogos.Codex, 'data:image/svg+xml;base64,ZmFrZQ==');
  assert.equal(report.sharedRoles.length, 1);
  assert.equal(report.audit.projectProfileCount, 1);
  assert.equal(report.audit.projectProfileRecommendationCount, 1);
});

// ---------------- Stage 1 Tests ----------------

test('Stage 1: writeTemplateReport names file by scanId, falls back to safeId, and marks smoke fixtures', t => {
  const reportsDir = path.join(makeTmpDir(t), 'reports');
  const validScan = writeTemplateReport(reportsDir, {
    scanId: 'scan_abc_123-XYZ',
    deviceId: 'dev-alpha',
    deviceName: 'Alpha Studio',
    inventory: { id: 'scan_abc_123-XYZ', status: 'complete', roots: [] },
    preview: { projects: [] }
  });
  assert.equal(path.basename(validScan.path), '工程发现-scan_abc_123-XYZ.html');
  assert.equal(validScan.data.scanId, 'scan_abc_123-XYZ');
  assert.equal(validScan.data.reportKind, 'device-scan');
  assert.equal(validScan.data.device.scanId, 'scan_abc_123-XYZ');
  assert.equal(validScan.data.device.reportKind, 'device-scan');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(validScan.path).mode & 0o777, 0o600);
  }

  const smoke = writeTemplateReport(reportsDir, {
    deviceId: 'local-acceptance',
    deviceName: 'Smoke Host',
    inventory: { status: 'complete', roots: [] },
    preview: { projects: [] }
  });
  assert.equal(path.basename(smoke.path), '工程发现-local-acceptance.html');
  assert.equal(smoke.data.scanId, null);
  assert.equal(smoke.data.reportKind, 'smoke-fixture');
  assert.equal(smoke.data.device.isSmokeFixture, true);
  assert.equal(smoke.data.device.reportKind, 'smoke-fixture');
});

test('Stage 1 DOM: renders scanId/device/status/source, hides index-nav & 历史索引 when absent, keeps partial numbers', async t => {
  if (!fs.existsSync(CHROME_PATH)) {
    t.skip('Chrome binary not available');
    return;
  }
  const { chromium } = require('playwright-core');
  const reportsDir = makeTmpDir(t);
  const { path: htmlPath } = writeTemplateReport(reportsDir, {
    scanId: 'scan_stage1_dom_01',
    deviceId: 'dev-stage1',
    deviceName: 'Stage1 MacBook',
    inventory: { status: 'partial', roots: [] },
    preview: {
      projects: [{
        id: 'p1', name: 'Partial Usage Project', canonicalPath: '/tmp/nonexistent-stage1-proj',
        priority: { tier: 'high', reasons: [] }, workTags: [], starterRecommendations: [],
        existingProjects: [], reportDetails: { sourceRecords: [] },
        metrics: {
          sessionCount: 3, tokenTotal: 12345, tokenStatus: 'measured',
          humanInterventions: 0, humanInterventionsSource: 'unavailable',
          activeAgents: [{ runtime: 'codex', sessions: 3 }]
        }
      }]
    }
  });

  const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto('file://' + htmlPath);

  const dom = await page.evaluate(() => ({
    title: document.title,
    identityText: document.getElementById('device-identity').textContent,
    identityHidden: document.getElementById('device-identity').hidden,
    indexNavHidden: document.getElementById('index-nav').hidden,
    overviewTitles: [...document.querySelectorAll('#overview dt')].map(el => el.textContent),
    usageText: document.getElementById('usage-overview').textContent,
    methodText: document.getElementById('method').textContent
  }));

  assert.deepEqual(errors, []);
  assert.equal(dom.identityHidden, false);
  assert.match(dom.identityText, /Stage1 MacBook/);
  assert.match(dom.identityText, /scan_stage1_dom_01/);
  assert.match(dom.identityText, /部分采集/);
  assert.match(dom.identityText, /Bot Studio 本地发现/);
  assert.equal(dom.indexNavHidden, true);
  assert.deepEqual(dom.overviewTitles, ['Bot Studio 候选', '主会话', 'T3 当次登记']);
  assert.match(dom.usageText, /12,345.*\(部分采集\)/);
  assert.match(dom.methodText, /scan_stage1_dom_01/);
  assert.match(dom.methodText, /Stage1 MacBook/);
});

// ---------------- Stage 2 Tests ----------------

test('Stage 2: rejects cross-device referenceBinding and never auto-reads Ground Truth without explicit input', () => {
  const rejectedByBinding = buildReportData({
    deviceId: 'new-macbook',
    deviceName: 'New MacBook',
    referenceBinding: { deviceId: 'macstudio' },
    templateData: {
      audit: { count: 999, discoveredRows: 999 },
      rows: [{ rank: 1, name: 'Leaked Project', folder: '/Users/macstudio/secret', tier: '优先导入', main: 10, sessionTotal: 10 }],
      t3: []
    },
    inventory: { status: 'complete', roots: [] },
    preview: { projects: [] }
  });
  assert.equal(rejectedByBinding.rows.length, 0);
  assert.equal(rejectedByBinding.audit.count, 0);

  const rejectedByDevice = buildReportData({
    deviceId: 'new-macbook',
    deviceName: 'New MacBook',
    reportData: {
      device: { id: 'macstudio', name: 'Mac Studio' },
      audit: { count: 1 },
      rows: [{ rank: 1, name: 'MacStudio Only', folder: '/tmp/ms', tier: '优先导入', main: 1, sessionTotal: 1 }],
      t3: []
    },
    inventory: { status: 'complete', roots: [] },
    preview: { projects: [] }
  });
  assert.equal(rejectedByDevice.rows.length, 0);

  const genericWithoutReference = buildReportData({
    deviceId: 'new-macbook',
    deviceName: 'New MacBook',
    inventory: { status: 'complete', roots: [] },
    preview: { projects: [] }
  });
  assert.equal(genericWithoutReference.rows.length, 0);
  assert.equal(genericWithoutReference.originalReport, '');
});

test('Stage 2: Ground Truth projection preserves all 22 metrics, separates profile vs initialProfile, and renders DOM cleanly', async t => {
  if (!fs.existsSync(GROUND_TRUTH_HTML)) {
    t.skip('Ground Truth HTML not available on disk');
    return;
  }
  const reportsDir = makeTmpDir(t);
  const { path: outPath, data } = writeTemplateReport(reportsDir, {
    scanId: 'scan_gt_verify_01',
    deviceId: 'macstudio-ref',
    deviceName: 'Mac Studio',
    inventory: { status: 'complete', roots: [] },
    preview: { projects: [] },
    originalReport: GROUND_TRUTH_HTML
  });

  // 20 structural / data metrics
  assert.equal(data.rows.length, 103);
  assert.equal(data.audit.discoveredRows, 223);
  assert.equal(data.audit.projectSessionTotal, 3803);
  assert.equal(data.audit.projectMain, 553);
  assert.equal(data.audit.projectConfirmed, 499);
  assert.equal(data.t3.length, 19);
  assert.equal(data.audit.t3Count, 19);
  assert.equal(data.audit.t3Imported, 76);
  assert.equal(data.audit.usage.agentCount, 9);
  assert.equal(data.audit.sourceCoverage.length, 10);
  assert.equal(data.audit.usage.tokens, 78881055853);
  assert.equal(data.audit.usage.userInputs, 6685);
  assert.equal(Object.keys(data.agentLogos).length, 10);
  assert.equal(Object.keys(data.botLogos).length, 27);
  assert.equal(data.rows.filter(r => r.profile).length, 39);
  assert.equal(data.audit.projectProfileCount, 39);
  assert.equal(data.rows.filter(r => r.initialProfile).length, 12);
  assert.equal(data.audit.projectProfileRecommendationCount, 12);
  assert.equal(data.sharedRoles.length, 3);
  assert.equal(data.audit.sharedProfileCount, 3);
  assert.equal(data.rosterSnapshotCount, 45);
  assert.equal(data.taxonomy.length, 33);
  assert.ok(Array.isArray(data.audit.usage.bySource) && data.audit.usage.bySource.length > 0);
  assert.ok(Array.isArray(data.audit.usage.codexAccounts) && data.audit.usage.codexAccounts.length > 0);

  // Knowledge graph check: 165 nodes, 437 edges
  const kdSource = fs.readFileSync(path.join(__dirname, '../src/discovery-template-assets/knowledge-data.js'), 'utf8');
  const ctx = {};
  vm.runInNewContext(kdSource, ctx);
  const graph = ctx.buildProjectKnowledgeGraph(data.rows, {
    agentLogos: data.agentLogos,
    botLogos: data.botLogos,
    sharedRoles: data.sharedRoles
  });
  assert.equal(graph.nodes.length, 165);
  assert.equal(graph.edges.length, 437);

  // Also test templateData direct pass-through (same 22 metrics)
  const viaTemplateData = buildReportData({
    deviceId: 'macstudio-ref',
    deviceName: 'Mac Studio',
    scanId: 'scan_gt_verify_02',
    templateData: extractReportJson(fs.readFileSync(GROUND_TRUTH_HTML, 'utf8')),
    inventory: { status: 'complete', roots: [] },
    preview: { projects: [] }
  });
  assert.equal(viaTemplateData.rows.length, 103);
  assert.equal(viaTemplateData.rows.filter(r => r.profile).length, 39);
  assert.equal(viaTemplateData.rows.filter(r => r.initialProfile).length, 12);

  if (!fs.existsSync(CHROME_PATH)) return;
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto('file://' + outPath);

  const dom = await page.evaluate(() => ({
    logoCount: document.querySelectorAll('img.logo').length,
    profileCardCount: document.querySelectorAll('details.profile-card').length,
    overviewTitles: [...document.querySelectorAll('#overview dt')].map(el => el.textContent),
    entryCount: document.querySelectorAll('#entries > li').length,
    t3Count: document.querySelectorAll('#t3-list > li').length,
    identity: document.getElementById('device-identity').textContent,
    usageText: document.getElementById('usage-overview').textContent,
    indexNavHidden: document.getElementById('index-nav').hidden
  }));

  assert.deepEqual(errors, []);
  assert.equal(dom.logoCount, 301);
  assert.equal(dom.profileCardCount, 21);
  assert.equal(dom.entryCount, 103);
  assert.equal(dom.t3Count, 19);
  assert.deepEqual(dom.overviewTitles, ['Bot Studio 候选', '主会话', 'T3 当次登记']);
  assert.match(dom.identity, /Mac Studio/);
  assert.match(dom.identity, /scan_gt_verify_01/);
  assert.match(dom.usageText, /78,881,055,853/);
  assert.equal(dom.indexNavHidden, true);
});

// ---------------- Stage 3 Tests ----------------

test('Stage 3: discovery-report-details exposes conventions/gitStatus when given, otherwise keeps null', () => {
  const inventory = {
    projects: [{ id: 'p1', name: 'Repo 1', canonicalPath: '/tmp/repo1', evidenceRefs: ['e1'] }],
    evidence: [{ id: 'e1', kind: 'manifest', format: 'package.json', path: '/tmp/repo1/package.json' }]
  };

  const withoutConv = projectReportDetails(inventory, []);
  assert.equal(withoutConv.get('p1').fileCount, null);
  assert.equal(withoutConv.get('p1').conventions, null);
  assert.equal(withoutConv.get('p1').gitStatus, null);

  const convMap = new Map([['p1', { conventions: { fileCount: 18, score: 80, fileStatus: 'complete', fileTypes: {}, rubric: [] }, files: 2 }]]);
  const gitMap = new Map([['p1', { git: true, gitStatus: '有 Git 仓库', remoteKey: 'github.com/acme/repo1' }]]);
  const withConv = projectReportDetails(inventory, [], { conventionsByProject: convMap, gitStatusByProject: gitMap });
  assert.equal(withConv.get('p1').fileCount, 18);
  assert.equal(withConv.get('p1').conventions.score, 80);
  assert.equal(withConv.get('p1').git, true);
  assert.equal(withConv.get('p1').gitStatus, '有 Git 仓库');
});

test('Stage 3: generic mode without T3 or usage keeps unknowns as null and never fakes 0 or measured', () => {
  const ledger = {
    byProject: new Map([
      ['p1', {
        main: 4, confirmed: 4, recent: 4, latest: '2026-11-28 10:00', latestMs: Date.parse('2026-11-28T02:00:00Z'),
        archived: 0, user: 4, legacy: 0, claude: 0, pi: 0, delegated: 0, automated: 0, unknown: 0,
        workBuddyPlayground: 0, sessionTotal: 4, t3: null,
        sources: ['Codex'], sourceCounts: [{ name: 'Codex', main: 4, total: 4, exact: 4, imported: 0 }],
        usage: null, sessionCoverage: 'verified'
      }]
    ]),
    t3Rows: null,
    t3Status: 'unavailable',
    t3Stats: { t3Count: null, t3Imported: null, t3Native: null, t3Zero: null, t3MatchedId: null, t3Main: null, t3Exec: null, t3Delegated: null, t3Stages: null, t3InCandidates: null, t3ScopeExcluded: null },
    auditUsage: null,
    usageStatus: 'not_available',
    usageReason: '未发现可读 usage 索引。',
    sourceCoverage: [{ name: 'Codex', runtime: 'codex', status: 'verified', total: 4, reason: '已核对索引' }],
    codexStats: { codexIndexCount: 1, codexDiscoveryCount: 1, codexRows: 4, codexDistinct: 4, indexedNonempty: 1, indexFailures: 0, remoteExcluded: 0 },
    agentHealthByName: new Map(),
    notes: []
  };

  const report = buildReportData({
    deviceId: 'generic-no-t3',
    deviceName: 'Clean Linux Box',
    scanId: 'scan_generic_not3',
    ledger,
    inventory: { status: 'complete', roots: [] },
    preview: {
      projects: [{
        id: 'p1', name: 'Service API', canonicalPath: '/tmp/service-api', type: 'software',
        manifests: ['package.json'], workTags: ['工程开发'], existingProjects: [], starterRecommendations: []
      }]
    }
  });

  assert.equal(report.audit.t3Count, null);
  assert.equal(report.audit.t3Imported, null);
  assert.equal(report.audit.t3Native, null);
  assert.equal(report.rows[0].t3, null);
  assert.equal(report.audit.usageStatus, 'not_available');
  assert.notEqual(report.audit.usageStatus, 'measured');
  assert.equal(report.rows[0].sourceCounts.reduce((s, x) => s + x.main, 0), report.rows[0].main);
  assert.equal(report.rows[0].sourceCounts.reduce((s, x) => s + x.total, 0), report.rows[0].sessionTotal);
});

test('Stage 3: generic mode integrates conventions, git, full ledger, fixed ranking, sharedRoles, and local SVG logos', t => {
  const root = makeTmpDir(t, 'stage3-generic-');
  const projAlpha = path.join(root, 'alpha-app');
  const projBeta = path.join(root, 'beta-service');
  const projScratch = path.join(root, 'tmp', 'smoke-1');
  fs.mkdirSync(path.join(projAlpha, 'src'), { recursive: true });
  fs.mkdirSync(path.join(projAlpha, '.git'), { recursive: true });
  fs.writeFileSync(path.join(projAlpha, 'package.json'), '{"name":"alpha-app"}');
  fs.writeFileSync(path.join(projAlpha, 'README.md'), '# Alpha App\n');
  fs.writeFileSync(path.join(projAlpha, 'src', 'index.js'), 'console.log(1);\n');

  fs.mkdirSync(path.join(projBeta, 'src'), { recursive: true });
  fs.mkdirSync(path.join(projBeta, '.git'), { recursive: true });
  fs.writeFileSync(path.join(projBeta, 'package.json'), '{"name":"beta-service"}');
  fs.writeFileSync(path.join(projBeta, 'src', 'server.js'), 'console.log(2);\n');

  fs.mkdirSync(projScratch, { recursive: true });
  fs.writeFileSync(path.join(projScratch, 'note.txt'), 'scratch');

  const ledger = {
    byProject: new Map([
      ['alpha', {
        main: 5, confirmed: 5, recent: 5, latest: '2026-11-28 12:00', latestMs: 1764300000000,
        archived: 0, user: 5, legacy: 0, claude: 0, pi: 0, delegated: 1, automated: 0, unknown: 0,
        workBuddyPlayground: 0, sessionTotal: 6, t3: null,
        sources: ['Codex', 'Claude Code'],
        sourceCounts: [
          { name: 'Codex', main: 3, total: 4, exact: 4, imported: 0 },
          { name: 'Claude Code', main: 2, total: 2, exact: 2, imported: 0 }
        ],
        usage: { tokens: 5000, tokenKnown: 6, tokenPartial: 0, mainTokens: 4000, mainTokenKnown: 5, mainTokenPartial: 0, userInputs: 12, userKnown: 6, userPartial: 0, mainUserInputs: 10, mainUserKnown: 5, mainUserPartial: 0, agents: ['Codex', 'Claude Code'], agentCount: 2, codexAccounts: [{ label: 'poom', main: 3, count: 4 }], mainCount: 5, count: 6, sessions: [] },
        sessionCoverage: 'verified'
      }],
      ['beta', {
        main: 3, confirmed: 2, recent: 3, latest: '2026-11-27 12:00', latestMs: 1764200000000,
        archived: 0, user: 2, legacy: 1, claude: 0, pi: 0, delegated: 0, automated: 0, unknown: 0,
        workBuddyPlayground: 0, sessionTotal: 3, t3: null,
        sources: ['Codex'],
        sourceCounts: [{ name: 'Codex', main: 3, total: 3, exact: 3, imported: 0 }],
        usage: { tokens: 2000, tokenKnown: 3, tokenPartial: 0, mainTokens: 2000, mainTokenKnown: 3, mainTokenPartial: 0, userInputs: 4, userKnown: 3, userPartial: 0, mainUserInputs: 4, mainUserKnown: 3, mainUserPartial: 0, agents: ['Codex'], agentCount: 1, codexAccounts: [{ label: 'poom', main: 3, count: 3 }], mainCount: 3, count: 3, sessions: [] },
        sessionCoverage: 'verified'
      }],
      ['scratch', {
        main: 10, confirmed: 10, recent: 10, latest: '2026-11-28 13:00', latestMs: 1764303600000,
        archived: 0, user: 10, legacy: 0, claude: 0, pi: 0, delegated: 0, automated: 0, unknown: 0,
        workBuddyPlayground: 0, sessionTotal: 10, t3: null,
        sources: ['Codex'],
        sourceCounts: [{ name: 'Codex', main: 10, total: 10, exact: 10, imported: 0 }],
        usage: null, sessionCoverage: 'verified'
      }]
    ]),
    t3Rows: null,
    t3Status: 'unavailable',
    t3Stats: null,
    auditUsage: {
      tokens: 7000, tokenKnown: 9, tokenPartial: 0, mainTokens: 6000, mainTokenKnown: 8, mainTokenPartial: 0,
      userInputs: 16, userKnown: 9, userPartial: 0, mainUserInputs: 14, mainUserKnown: 8, mainUserPartial: 0,
      agents: ['Claude Code', 'Codex'], agentCount: 2, codexAccounts: [{ label: 'poom', main: 6, count: 7 }],
      mainCount: 8, count: 9, bySource: [], measuredAt: '2026-11-29 09:00'
    },
    usageStatus: 'measured',
    usageReason: '已从可读日志汇总。',
    sourceCoverage: [{ name: 'Codex', runtime: 'codex', status: 'verified', total: 7, reason: '已读取' }],
    codexStats: { codexIndexCount: 1, codexDiscoveryCount: 1, codexRows: 7, codexDistinct: 7, indexedNonempty: 1, indexFailures: 0, remoteExcluded: 0 },
    agentHealthByName: new Map(),
    notes: []
  };

  const report = buildReportData({
    deviceId: 'new-device-01',
    deviceName: 'New Dev Box',
    scanId: 'scan_stage3_full',
    ledger,
    computeConventions: true,
    inventory: {
      id: 'scan_stage3_full',
      status: 'complete',
      roots: [{ path: root, status: 'scanned' }],
      discoveredRows: 12
    },
    preview: {
      bots: [{ id: 'bot-1', name: 'CustomBot', avatar: 'pal-opcat' }],
      projects: [
        // Deliberately pass scratch first, beta second, alpha third to verify rankTemplateProjects reorders!
        { id: 'scratch', name: 'smoke-1', canonicalPath: projScratch, type: 'other', existingProjects: [] },
        { id: 'beta', name: 'beta-service', canonicalPath: projBeta, type: 'software', manifests: ['package.json'], workTags: ['工程开发'], existingProjects: [] },
        { id: 'alpha', name: 'alpha-app', canonicalPath: projAlpha, type: 'software', manifests: ['package.json'], workTags: ['工程开发'], existingProjects: [] }
      ]
    }
  });

  // Ranking order: alpha (优先导入, main=5) -> beta (优先导入, main=3) -> scratch (不建议单独导入, main=10)
  assert.deepEqual(report.rows.map(r => r.id), ['alpha', 'beta', 'scratch']);
  assert.deepEqual(report.rows.map(r => r.rank), [1, 2, 3]);
  assert.equal(report.rows[0].tier, '优先导入');
  assert.equal(report.rows[1].tier, '优先导入');
  assert.equal(report.rows[2].tier, '不建议单独导入');

  // Conventions and git status populated
  assert.ok(report.rows[0].conventions.fileCount >= 3);
  assert.equal(report.rows[0].git, true);
  assert.equal(report.rows[0].gitStatus, '有 Git 仓库');

  // Shared roles computed and initialProfile attached WITHOUT polluting row.profile
  assert.ok(report.sharedRoles.length >= 1);
  assert.equal(report.sharedRoles[0].profileId, 'engineering');
  assert.deepEqual(report.sharedRoles[0].projectRanks, [1, 2]);
  assert.ok(report.rows[0].initialProfile);
  assert.equal(report.rows[0].profile, null);
  assert.equal(report.audit.projectProfileCount, 0);
  assert.equal(report.audit.projectProfileRecommendationCount, 2);

  // Logos embedded locally
  assert.ok(report.agentLogos.Codex.startsWith('data:image/'));
  assert.ok(report.agentLogos['Claude Code'].startsWith('data:image/'));
  assert.ok(report.botLogos[''].startsWith('data:image/svg+xml'));
  assert.ok(report.botLogos.CustomBot.startsWith('data:image/svg+xml'));
  assert.ok(report.botLogos['proposal:studio-t1'].startsWith('data:image/svg+xml'));

  // Session sourceCounts invariants
  for (const row of report.rows) {
    assert.equal(row.sourceCounts.reduce((s, x) => s + x.main, 0), row.main);
    assert.equal(row.sourceCounts.reduce((s, x) => s + x.total, 0), row.sessionTotal);
  }

  // T3 stays null when not measured
  assert.equal(report.audit.t3Count, null);
  assert.equal(report.audit.t3Imported, null);
  assert.equal(report.rows[0].t3, null);
  assert.equal(report.audit.discoveredRows, 12);
  assert.ok(report.taxonomy.includes('工程开发'));
});

test('Stage 3 E2E: writeTemplateReport runs full conventions + session-ledger from agentHomes and renders DOM with 0 errors', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const root = makeTmpDir(t, 'stage3-e2e-');
  const reportsDir = path.join(root, 'reports');
  const wsRoot = path.join(root, 'workspace');
  const proj1 = path.join(wsRoot, 'core-engine');
  const proj2 = path.join(wsRoot, 'cli-tooling');
  fs.mkdirSync(path.join(proj1, 'src'), { recursive: true });
  fs.mkdirSync(path.join(proj1, '.git'), { recursive: true });
  fs.writeFileSync(path.join(proj1, 'package.json'), '{"name":"core-engine"}');
  fs.writeFileSync(path.join(proj1, 'README.md'), '# Core Engine');
  fs.writeFileSync(path.join(proj1, 'src', 'app.js'), 'module.exports = 1;\n');

  fs.mkdirSync(path.join(proj2, 'src'), { recursive: true });
  fs.mkdirSync(path.join(proj2, '.git'), { recursive: true });
  fs.writeFileSync(path.join(proj2, 'package.json'), '{"name":"cli-tooling"}');
  fs.writeFileSync(path.join(proj2, 'src', 'cli.js'), 'module.exports = 2;\n');

  const codexHome = path.join(root, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(path.join(codexHome, '.harvis-account.json'), JSON.stringify({ accountLabel: 'poom' }));
  const nowSec = Math.floor(Date.now() / 1000);
  const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT, source TEXT, created_at INTEGER, updated_at INTEGER,
      archived INTEGER, tokens_used INTEGER, model_provider TEXT
    );
  `);
  const insert = db.prepare('INSERT INTO threads (id, cwd, source, created_at, updated_at, archived, tokens_used, model_provider) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (let i = 1; i <= 4; i++) {
    insert.run(`thr_p1_${i}`, proj1, 'vscode', nowSec - i * 60, nowSec - i * 30, 0, 1500, 'openai');
  }
  for (let i = 1; i <= 3; i++) {
    insert.run(`thr_p2_${i}`, proj2, 'cli', nowSec - i * 60, nowSec - i * 30, 0, 900, 'openai');
  }
  db.close();

  const histDb = new DatabaseSync(path.join(codexHome, 'thread_history_1.sqlite'));
  histDb.exec(`
    CREATE TABLE thread_items (thread_id TEXT, item_id TEXT, item_type TEXT);
    CREATE TABLE thread_history_projection_state (thread_id TEXT, next_rollout_byte_offset INTEGER);
  `);
  const insItem = histDb.prepare('INSERT INTO thread_items (thread_id, item_id, item_type) VALUES (?, ?, ?)');
  const insState = histDb.prepare('INSERT INTO thread_history_projection_state (thread_id, next_rollout_byte_offset) VALUES (?, ?)');
  for (let i = 1; i <= 4; i++) {
    insItem.run(`thr_p1_${i}`, `item_${i}`, 'userMessage');
    insState.run(`thr_p1_${i}`, 0);
  }
  for (let i = 1; i <= 3; i++) {
    insItem.run(`thr_p2_${i}`, `item_b_${i}`, 'userMessage');
    insState.run(`thr_p2_${i}`, 0);
  }
  histDb.close();

  const { path: reportPath, data } = writeTemplateReport(reportsDir, {
    scanId: 'scan_e2e_ledger_01',
    deviceId: 'dev-e2e-01',
    deviceName: 'E2E Workstation',
    agentHomes: [{ id: 'codex-default', runtime: 'codex', path: codexHome }],
    inventory: {
      id: 'scan_e2e_ledger_01',
      status: 'complete',
      roots: [{ path: wsRoot, status: 'scanned' }],
      discoveredRows: 5
    },
    preview: {
      projects: [
        { id: 'p2', name: 'cli-tooling', canonicalPath: proj2, type: 'software', manifests: ['package.json'], workTags: ['工程开发'], existingProjects: [] },
        { id: 'p1', name: 'core-engine', canonicalPath: proj1, type: 'software', manifests: ['package.json'], workTags: ['工程开发'], existingProjects: [] }
      ]
    }
  });

  assert.equal(path.basename(reportPath), '工程发现-scan_e2e_ledger_01.html');
  assert.deepEqual(data.rows.map(r => r.id), ['p1', 'p2']);
  assert.equal(data.rows[0].main, 4);
  assert.equal(data.rows[1].main, 3);
  assert.equal(data.audit.projectMain, 7);
  assert.equal(data.audit.projectSessionTotal, 7);
  assert.equal(data.audit.usage.tokens, 8700);
  assert.equal(data.audit.usage.mainUserInputs, 7);
  assert.ok(['measured', 'partial'].includes(data.audit.usageStatus));
  assert.equal(data.audit.t3Count, null);
  assert.equal(data.rows[0].t3, null);
  assert.equal(data.sharedRoles.length, 1);
  assert.equal(data.sharedRoles[0].profileId, 'engineering');
  assert.ok(data.botLogos['proposal:studio-t1'].startsWith('data:image/svg+xml'));
  assert.ok(data.agentLogos.Codex.startsWith('data:image/'));

  if (!fs.existsSync(CHROME_PATH)) return;
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto('file://' + reportPath);

  const dom = await page.evaluate(() => ({
    entries: document.querySelectorAll('#entries > li').length,
    logos: document.querySelectorAll('img.logo').length,
    identity: document.getElementById('device-identity').textContent,
    usage: document.getElementById('usage-overview').textContent,
    t3Context: document.getElementById('t3-context').textContent
  }));

  assert.deepEqual(errors, []);
  assert.equal(dom.entries, 2);
  assert.ok(dom.logos >= 6);
  assert.match(dom.identity, /E2E Workstation/);
  assert.match(dom.identity, /scan_e2e_ledger_01/);
  assert.match(dom.usage, /8,700/);
  assert.match(dom.t3Context, /T3 对账待采集/);
});

test('Stage 3: canonicalizes and deduplicates inventory.agents and projects recommendedBotProfile only on eligible tiers', () => {
  const report = buildReportData({
    deviceId: 'dedup-dev',
    deviceName: 'Dedup Workstation',
    scanId: 'scan_dedup_agents_01',
    inventory: {
      status: 'complete',
      roots: [],
      agentSources: [
        { id: 'codex-1', runtime: 'codex', evidence: ['主目录 1'] },
        { id: 'codex-2', runtime: 'codex', evidence: ['主目录 2'] },
        { id: 'codex-3', runtime: 'codex', evidence: ['主目录 3'] },
        { id: 'codex-4', runtime: 'codex', evidence: ['主目录 4'] },
        { id: 'codex-5', runtime: 'codex', evidence: ['主目录 5'] },
        { id: 'codex-6', runtime: 'codex', evidence: ['主目录 6'] },
        { id: 'kimi-a', runtime: 'kimi', evidence: ['Kimi 会话'] },
        { id: 'kimi-b', runtime: 'Kimi Code', evidence: ['工程会话归属'] },
        { id: 'gemini-a', runtime: 'gemini', evidence: ['Gemini 会话'] },
        { id: 'gemini-b', runtime: 'Gemini CLI', evidence: ['工程会话归属'] },
        { id: 'agy-cli', runtime: 'Antigravity CLI', evidence: ['CLI 索引'] },
        { id: 'agy-ide', runtime: 'Antigravity IDE', evidence: ['IDE 索引'] }
      ]
    },
    preview: {
      projects: [
        {
          id: 'p-elig-1', name: 'App One', canonicalPath: '/workspace/app-one', type: 'software',
          manifests: ['package.json'], workTags: ['工程开发'], existingProjects: [],
          recommendedBotProfile: { id: 'proj-app-one', name: 'App One 专属 BOT', executorId: 'auto', persona: '维护 App One' },
          metrics: {
            sessionCount: 5, mainSessions: 4, tokenTotal: 100, tokenStatus: 'measured',
            humanInterventions: 4, humanInterventionsSource: 'measured',
            activeAgents: [
              { runtime: 'codex', sessions: 3, main: 3 },
              { runtime: 'kimi', sessions: 2, main: 1 }
            ]
          }
        },
        {
          id: 'p-elig-2', name: 'App Two', canonicalPath: '/workspace/app-two', type: 'software',
          manifests: ['package.json'], workTags: ['工程开发'], existingProjects: [],
          recommendedBotProfile: { id: 'proj-app-two', name: 'App Two 专属 BOT', executorId: 'auto', persona: '维护 App Two' },
          metrics: {
            sessionCount: 4, mainSessions: 3, tokenTotal: 80, tokenStatus: 'measured',
            humanInterventions: 3, humanInterventionsSource: 'measured',
            activeAgents: [
              { runtime: 'gemini', sessions: 2, main: 2 },
              { runtime: 'Antigravity IDE', sessions: 2, main: 1 }
            ]
          }
        },
        {
          id: 'p-scratch', name: 'smoke-check', canonicalPath: '/tmp/smoke-check', type: 'other',
          existingProjects: [],
          recommendedBotProfile: { id: 'proj-scratch', name: '不应保留的 BOT', executorId: 'auto' },
          metrics: { sessionCount: 0, mainSessions: 0, activeAgents: [] }
        },
        {
          id: 'p-dup', name: 'Dup Repo', canonicalPath: '/workspace/dup-repo', type: 'software',
          duplicate: true, duplicateName: 'App One', existingProjects: [],
          recommendedBotProfile: { id: 'proj-dup', name: '归并工程不应保留 BOT', executorId: 'auto' },
          metrics: { sessionCount: 1, mainSessions: 1, activeAgents: [{ runtime: 'codex', sessions: 1, main: 1 }] }
        }
      ]
    }
  });

  // Canonical deduplication of inventory.agents
  const agentNames = report.inventory.agents.map(a => a.name);
  assert.deepEqual(agentNames, ['Codex', 'Kimi Code', 'Gemini CLI', 'Antigravity']);
  assert.equal(report.audit.agentSourceCount, 4);
  const codexAgent = report.inventory.agents.find(a => a.name === 'Codex');
  assert.equal(codexAgent.sessions, 4, 'Codex sessions must not be multiplied by 6 homes');
  assert.match(codexAgent.evidence, /主目录 1/);
  assert.match(codexAgent.evidence, /主目录 6/);
  const agyAgent = report.inventory.agents.find(a => a.name === 'Antigravity');
  assert.equal(agyAgent.sessions, 2);
  assert.match(agyAgent.evidence, /CLI 索引/);
  assert.match(agyAgent.evidence, /IDE 索引/);

  // Base profile projection only for eligible tiers (not 不建议单独导入 / 建议归并), separate from initialProfile
  const byId = new Map(report.rows.map(r => [r.id, r]));
  assert.equal(byId.get('p-elig-1').profile.title, 'App One 专属 BOT');
  assert.equal(byId.get('p-elig-2').profile.title, 'App Two 专属 BOT');
  assert.equal(byId.get('p-elig-1').initialProfile.id, 'engineering');
  assert.notEqual(byId.get('p-elig-1').profile.title, byId.get('p-elig-1').initialProfile.title);
  assert.equal(byId.get('p-scratch').tier, '不建议单独导入');
  assert.equal(byId.get('p-scratch').profile, null);
  assert.equal(byId.get('p-dup').tier, '建议归并');
  assert.equal(byId.get('p-dup').profile, null);
  assert.equal(report.audit.projectProfileCount, report.rows.filter(r => r.profile).length);
  assert.equal(report.audit.projectProfileCount, 2);
});

test('Phase 1: Generic #tpl-agent-stage renders agentAnalytics, cross-agent badge, skill summary with 0 mobile overflow, while Reference stays untouched', async t => {
  const reportsDir = makeTmpDir(t, 'phase1-tpl-');
  const { path: reportPath, data } = writeTemplateReport(reportsDir, {
    deviceId: 'phase1-gen',
    deviceName: 'Phase1 Generic Box',
    scanId: 'scan_phase1_tpl_01',
    inventory: {
      status: 'complete',
      roots: [],
      agentSources: [
        { id: 'codex', runtime: 'codex', evidence: ['本地 Codex'] },
        { id: 'claude', runtime: 'claude', evidence: ['本地 Claude'] }
      ]
    },
    preview: {
      projects: [
        {
          id: 'p1', name: 'Cross Repo', canonicalPath: '/workspace/cross-repo', type: 'software',
          manifests: ['package.json'], workTags: ['工程开发'], existingProjects: [],
          metrics: {
            sessionCount: 8, mainSessions: 6, tokenTotal: 4000, tokenStatus: 'measured',
            humanInterventions: 6, humanInterventionsSource: 'measured',
            activeAgents: [
              { runtime: 'codex', sessions: 5, main: 4 },
              { runtime: 'claude', sessions: 3, main: 2 }
            ]
          }
        }
      ]
    },
    agentCapabilities: {
      summary: { agentCount: 1, agentsWithSkills: 1, agentsWithWorkflows: 1, uniqueSkillCount: 2, sharedSkillCount: 1, workflowCount: 1, mcpAndPluginCount: 0, ruleAndSubagentCount: 0 },
      agents: [
        {
          runtime: 'codex', name: 'Codex', isSharedPool: false, accounts: ['poom'],
          counts: { skills: 2, workflows: 1, rules: 0, subagents: 0, mcpServers: 0, plugins: 0 },
          skills: [
            { name: 'shared-s', kind: 'skill', sharedLink: true, description: 'Shared' },
            { name: 'local-s', kind: 'skill', sharedLink: false, description: 'Local' }
          ],
          workflows: [{ name: 'auto-w', kind: 'automation', schedule: 'DAILY', description: 'Daily' }],
          mcpServers: [], plugins: [], rules: [], subagents: []
        }
      ],
      catalog: [
        { name: 'shared-s', kind: 'skill', agents: [{ runtime: 'codex', name: 'Codex' }], suggestedRoles: ['engineering'] }
      ]
    },
    agentAnalytics: {
      codex: {
        runtime: 'codex', name: 'Codex', totalSessions: 12, matchedSessions: 5, unmatchedSessions: 7, unmatchedDirCount: 2,
        unmatchedTopDirs: [{ label: 'old-proj', count: 5, exists: true }, { label: 'scratch', count: 2, exists: false }],
        composition: { main: 7, confirmedMain: 6, delegated: 3, automated: 1, unknown: 1, importedT3: 0 },
        resumeReady: 4, readOnlyCount: 1, recent30d: 6, latestMs: 1_700_000_000_000,
        tokenTotal: 4000, tokenStatus: 'measured', userInputs: 6, userStatus: 'measured'
      }
    },
    machineSummary: { totalReadableSessions: 15, matchedSessions: 8, unmatchedSessions: 7, unmatchedDirCount: 2, multiAgentProjectCount: 1 }
  });

  assert.ok(data.agentAnalytics?.codex);
  assert.equal(data.machineSummary?.multiAgentProjectCount, 1);

  if (!fs.existsSync(CHROME_PATH)) return;
  const { chromium } = require('playwright-core');
  const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 398, height: 850 } });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto('file://' + reportPath);

  const dom = await page.evaluate(() => ({
    stageText: document.getElementById('tpl-agent-stage')?.innerText || '',
    hasAnalyticsCard: Boolean(document.getElementById('tpl-agent-analytics')),
    crossBadges: document.querySelectorAll('#tpl-agent-stage .tpl-cross-badge').length,
    noOverflow: document.documentElement.scrollWidth <= window.innerWidth
  }));

  assert.deepEqual(errors, []);
  assert.equal(dom.hasAnalyticsCard, true);
  assert.equal(dom.crossBadges, 1);
  assert.equal(dom.noOverflow, true);
  assert.match(dom.stageText, /会话构成与整机健康分析/);
  assert.match(dom.stageText, /主会话（人工确认）/);
  assert.match(dom.stageText, /Resume 可接管率/);
  assert.match(dom.stageText, /整机未归属会话 · 另有 7 条历史会话位于未选中的 2 个工作目录/);
  assert.match(dom.stageText, /多 Agent 交叉 \+1/);
  assert.match(dom.stageText, /共 3 项能力 · 1 项跨 Agent 共享 · 2 项为该 Agent 独有/);
});

test('Stage 3 DOM: template report renders Generic Agent Skill & Workflow section without altering Reference mode', async t => {
  const { chromium } = require('playwright-core');
  const chrome = process.env.DISCOVERY_TEST_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const root = makeTmpDir(t, 'stage3-caps-');
  const out = writeTemplateReport(root, {
    deviceId: 'dev-cap-1',
    deviceName: 'Cap Device',
    scanId: 'scan_caps_1',
    inventory: { id: 'scan_caps_1', status: 'complete', roots: [{ path: root, status: 'scanned' }] },
    preview: {
      bots: [],
      projects: [{ id: 'p1', name: 'cap-proj', canonicalPath: root, type: 'software', manifests: ['package.json'], existingProjects: [] }]
    },
    agentCapabilities: {
      summary: { agentCount: 1, agentsWithSkills: 1, agentsWithWorkflows: 1, uniqueSkillCount: 1, sharedSkillCount: 0, workflowCount: 1, ruleAndSubagentCount: 1, mcpAndPluginCount: 1 },
      agents: [{
        runtime: 'codex', name: 'Codex', accounts: ['harzva'],
        counts: { skills: 1, workflows: 1, rules: 1, subagents: 0, mcpServers: 1, plugins: 0 },
        skills: [{ name: 'demo-skill', kind: 'skill', description: 'Demo skill', sharedLink: false }],
        workflows: [{ name: 'nightly', kind: 'automation', schedule: 'RRULE:FREQ=DAILY' }],
        rules: [{ name: 'AGENTS.md', kind: 'rule' }], subagents: [], mcpServers: [{ name: 'demo-mcp', kind: 'mcp' }], plugins: []
      }],
      catalog: [{ name: 'demo-skill', kind: 'skill' }]
    }
  });
  const html = fs.readFileSync(out.path, 'utf8');
  assert.match(html, /"agentCapabilities":/);
  if (fs.existsSync(chrome)) {
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(require('node:url').pathToFileURL(out.path).href);
    assert.equal(await page.locator('#capabilities-nav').isVisible(), true);
    assert.equal(await page.locator('#agent-capabilities').isVisible(), true);
    assert.equal(await page.locator('.tpl-agent-rail-item').count(), 1);
    assert.match(await page.locator('#tpl-agent-stage').innerText(), /Codex.*1 个.*Workflow \/ MCP·插件.*工程 × Session 矩阵.*Skill & Workflow 能力矩阵.*demo-skill.*nightly.*demo-mcp/s);
    assert.deepEqual(errors, []);
  }
});
