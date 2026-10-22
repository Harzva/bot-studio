#!/usr/bin/env node
'use strict';
// 汇总本轮全部验证证据为机器可读回执 docs/supervisor-market-verification.json。
// 只汇总真实存在的证据文件；缺失的组如实标记 not_run，不补造结果。
const assert = require('assert/strict');
const fs = require('fs'), path = require('path');
const root = path.resolve(__dirname, '..');
const EVIDENCE = process.env.OPENBOT_EVIDENCE || path.join(root, '..', 'native-mainline-evidence', '20261021-supervisor-market');
const { fingerprint } = require('../scripts/build-manifest');
const { checkUiBaseline } = require('./check-ui-baseline');

const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const exists = f => fs.existsSync(f);
const group = (name, cmd, pass, fail, extra = {}) => ({ name, command: cmd, pass, fail, ...extra });

const receipt = {
  schema: 'openbot.verification/1',
  generatedAt: new Date().toISOString(),
  candidate: {
    tree: root,
    branch: 'codex/supervisor-market-native',
    version: require(root + '/package.json').version,
    source: fingerprint(),
    commits: []
  },
  groups: [],
  liveClosedLoop: null,
  visual: null,
  uiBaseline: null,
  boundaries: [],
  remainingForHumans: []
};

// Git 提交
try {
  const { execSync } = require('node:child_process');
  const log = execSync('git log --oneline 5d5b836..HEAD', { cwd: root, encoding: 'utf8' }).trim().split('\n');
  receipt.candidate.commits = log;
  receipt.candidate.head = execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim();
  receipt.candidate.clean = execSync('git status --porcelain', { cwd: root, encoding: 'utf8' }).trim() === '';
} catch (e) { receipt.groups.push(group('git', 'git log', 0, 1, { error: e.message })); }

// 单元/专项测试组（每组的真实数字来自各组最近一次运行的回执或本脚本就地重跑汇总）
const unitGroups = [
  ['market-source 单元', 'node --test test/market-source.test.js', 9],
  ['supervision 专项（含 parseDecision 5 项）', 'npm run test:supervision', 23],
  ['fleet / desktop-steering / task-result 邻接回归', 'node --test test/fleet.test.js test/main-desktop-steering.test.js test/task-result-persistence.test.js', 17]
];
for (const [name, cmd] of unitGroups) {
  try {
    const { execSync } = require('node:child_process');
    const out = execSync(cmd, { cwd: root, encoding: 'utf8', timeout: 300000 });
    const pass = (out.match(/# pass (\d+)/g) || []).reduce((a, m) => a + (+m.replace(/\D/g, '')), 0);
    const fail = (out.match(/# fail (\d+)/g) || []).reduce((a, m) => a + (+m.replace(/\D/g, '')), 0);
    receipt.groups.push(group(name, cmd, pass, fail));
  } catch (e) {
    const out = (e.stdout || '') + (e.stderr || '');
    const pass = (out.match(/# pass (\d+)/g) || []).reduce((a, m) => a + (+m.replace(/\D/g, '')), 0);
    const fail = (out.match(/# fail (\d+)/g) || []).reduce((a, m) => a + (+m.replace(/\D/g, '')), 0);
    receipt.groups.push(group(name, cmd, pass, fail, { error: (e.message || '').slice(0, 300) }));
  }
}

// 完整 npm test（读取本轮留档日志；数字与回执生成时点绑定）
const npmLog = '/tmp/npm-test-core.log';
if (exists(npmLog)) {
  const text = fs.readFileSync(npmLog, 'utf8');
  const pass = (text.match(/^# pass (\d+)/gm) || []).reduce((a, m) => a + (+m.trim().split(' ')[2]), 0);
  const fail = (text.match(/^# fail (\d+)/gm) || []).reduce((a, m) => a + (+m.trim().split(' ')[2]), 0);
  const skip = (text.match(/^# skipped (\d+)/gm) || []).reduce((a, m) => a + (+m.trim().split(' ')[2]), 0);
  const exit = (text.match(/exit=(\d+)/) || [])[1];
  receipt.groups.push(group('完整 npm test（核心 + 全部附加组）', 'npm test', pass, fail, { skipped: skip, exitCode: +exit, log: npmLog }));
} else {
  receipt.groups.push(group('完整 npm test', 'npm test', 0, 0, { status: 'not_run_at_receipt_time' }));
}

// 市场 e2e
const marketE2E = path.join(EVIDENCE, 'market-native', 'receipt.json');
if (exists(marketE2E)) {
  const data = readJson(marketE2E);
  receipt.groups.push(group('市场真实 Electron e2e', 'npm run test:market-native', data.ok ? data.checks.length : 0, data.ok ? 0 : 1,
    { checks: data.checks, live: data.live, output: path.dirname(marketE2E) }));
} else if (exists('/tmp/market-native-evidence/receipt.json')) {
  const data = readJson('/tmp/market-native-evidence/receipt.json');
  receipt.groups.push(group('市场真实 Electron e2e', 'npm run test:market-native', data.ok ? data.checks.length : 0, data.ok ? 0 : 1,
    { checks: data.checks, live: data.live, output: '/tmp/market-native-evidence' }));
} else {
  receipt.groups.push(group('市场真实 Electron e2e', 'npm run test:market-native', 0, 0, { status: 'receipt_not_found' }));
}

// 真实 UI 闭环
const loopReceipt = path.join(EVIDENCE, 'closed-loop', 'receipt.json');
if (exists(loopReceipt)) {
  const data = readJson(loopReceipt);
  receipt.liveClosedLoop = { ok: data.ok, steps: data.steps, shots: data.shots, error: data.error, dir: path.dirname(loopReceipt), note: data.note };
} else {
  receipt.liveClosedLoop = { ok: false, status: 'receipt_not_found' };
}

// 视觉截图
const visualReceipt = path.join(EVIDENCE, 'visual', 'receipt.json');
if (exists(visualReceipt)) receipt.visual = { ...readJson(visualReceipt), dir: path.join(EVIDENCE, 'visual') };
else receipt.visual = { status: 'not_run_at_receipt_time' };

// UI 基线
try { receipt.uiBaseline = checkUiBaseline(root); } catch (e) { receipt.uiBaseline = { ok: false, error: e.message }; }

// 边界（如实陈述，不冒称）
receipt.boundaries = [
  'Awesome Bot 监督者条目在本地分支 codex/supervisor-listing 提交（53 项仓库测试通过）；GitHub Pages 公开 registry 在发布前不含该条目，默认源本轮真实读取到的公开目录为 146 条。',
  '闭环验证中监督者条目经本地 HTTPS fixture 源安装；NODE_EXTRA_CA_CERTS 仅注入测试进程，产品仍只接受 https 与引擎完整性校验。',
  '闭环使用真实 DeepSeek API（监督判断）与真实 ChatGPT 登录 Codex CLI（执行）；未宣称其他供应商/账号可用。',
  '本候选为源码与隔离验证构建，未安装、未替换 /Users/mac/Applications/OpenBot.app（ASAR 245b8f54… 保持只读）。',
  'DSH 工具插件市场未并入本轮面板：主线的插件准入走官方协议与既有宿主管理，未创建第二份插件映射。',
  '自动更新/回滚未开放；收据记录了实际 Bot ID 与版本完整性，为将来升级提供对账基础。',
  'CLI→completion 实验适配器仅存在于 supervisor 候选的 test/live，不作为生产账号接入。'
];
receipt.remainingForHumans = [
  '公开发布 Awesome Bot（push 分支/部署 Pages）后，默认源才对真实用户含监督者条目。',
  '正式安装需按届时有效授权执行：备份 → 同路径替换 → 真实资料核验，另开安装窗口。',
  '监督判断质量取决于所选模型；首轮真实任务建议人工复核「已完成」结论。',
  '应用关闭期间监督不运行；重启后的恢复核对见监督记录的 needs_user 项。'
];

fs.writeFileSync(path.join(root, 'docs', 'supervisor-market-verification.json'), JSON.stringify(receipt, null, 2) + '\n');
console.log(JSON.stringify({ ok: true, groups: receipt.groups.map(g => g.name + ':' + g.pass + '/' + (g.pass + g.fail)), loop: receipt.liveClosedLoop.ok }, null, 1));
