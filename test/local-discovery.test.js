'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { scanLocalDiscovery } = require('../src/local-discovery');
test('selected roots are scanned before deep descendants consume the shared budget',async t=>{
  const {root,write}=await fixture(t);
  await write('a/package.json','{"name":"a"}');await write('z/package.json','{"name":"z"}');
  for(let i=0;i<30;i++)await write(`a/deep/${i}.txt`,'unread');
  const result=await scanLocalDiscovery({roots:[path.join(root,'a'),path.join(root,'z')],limits:{maxEntries:10}});
  assert.equal(result.projects.length,2);assert.equal(result.coverage.complete,false);
});
test('explicit source and content roots without manifests have entry-name evidence, not inferred agent ownership',async t=>{
  const {root,write}=await fixture(t);
  await write('swift/README.md','# Finder');await write('swift/Sources/main.swift','PRIVATE_SOURCE');
  await write('memory/README.md','# Memory');await write('memory/00_Core/private.md','PRIVATE_MEMORY');
  await write('tools/deploy.py','PRIVATE_SCRIPT');await write('tools/monitor.py','PRIVATE_SCRIPT');
  const result=await scanLocalDiscovery({roots:['swift','memory','tools'].map(p=>path.join(root,p))});
  assert.equal(result.projects.length,3);assert.ok(result.projects.every(p=>p.ownership==='unknown'&&p.evidenceRefs.length));assert.doesNotMatch(JSON.stringify(result),/PRIVATE_/);
});
test('an exact history working directory needs its live identity and does not inspect descendants', async t => {
  const { root, write } = await fixture(t);
  await write('working/unrelated/package.json', '{"name":"outside-history-scope"}');
  const folder = path.join(root, 'working');
  const stat = await fs.lstat(folder, { bigint: true });
  const trusted = { path: folder, dev: String(stat.dev), ino: String(stat.ino),
    birthtime: String(stat.birthtimeNs || stat.birthtimeMs), scanChildren: false };
  const batches = [];
  const found = await scanLocalDiscovery({ roots: [folder], historyRoots: [trusted], onBatch: value => batches.push(value) });
  assert.deepEqual(found.projects.map(project => [project.name, project.type]), [['working', 'history-candidate']]);
  assert.equal(found.coverage.directoriesVisited, 1);
  assert.deepEqual(batches[0].evidence, found.evidence);
  await assert.rejects(scanLocalDiscovery({ roots: [root], historyRoots: [trusted] }), /explicitly authorized root paths/);
  await fs.rename(folder, path.join(root, 'original'));
  await write('working/package.json', '{"name":"replacement"}');
  const replaced = await scanLocalDiscovery({ roots: [folder], historyRoots: [trusted] });
  assert.equal(replaced.projects.length, 0);
  assert.ok(replaced.coverage.exceptions.some(error => error.code === 'HISTORY_ROOT_CHANGED'));
});
test('plain history directories merge into the deepest observed repository but explicit independent roots stay distinct', async t => {
  const { root, write } = await fixture(t);
  await write('outer/.git/HEAD', 'ref: refs/heads/main');
  await write('outer/inner/.git/HEAD', 'ref: refs/heads/main');
  await write('outer/inner/plain/subfolder/scratch.txt');
  await write('outer/manual/scratch.txt');
  const roots = ['outer', 'outer/inner', 'outer/inner/plain/subfolder', 'outer/manual'].map(folder => path.join(root, folder));
  const historyRoots = await Promise.all(roots.map(async (folder, index) => {
    const stat = await fs.lstat(folder, { bigint: true });
    return { path: folder, dev: String(stat.dev), ino: String(stat.ino), birthtime: String(stat.birthtimeNs || stat.birthtimeMs),
      scanChildren: false, selectedManually: index === 3 };
  }));
  const found = await scanLocalDiscovery({ roots, historyRoots });
  const [outer, inner, subfolder, manual] = roots;
  assert.deepEqual(found.projects.map(project => project.checkoutPaths[0]).sort(), [outer, inner, manual].sort());
  const childEvidence = found.evidence.find(row => row.kind === 'agent-history-workdir' && row.path === subfolder);
  const nearest = found.projects.find(project => project.canonicalPath === inner);
  assert.ok(nearest.evidenceRefs.includes(childEvidence.id));
  assert.deepEqual(nearest.checkoutPaths, [inner]);
});
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-discovery-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (name, body = '') => { const file = path.join(root, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, body); };
  return { root, write };
}
test('explicit metadata sources collect safe Profile package, Vault and Agent counts', async t => {
  const { root, write } = await fixture(t);
  await write('project/package.json', '{"name":"metadata-project"}');
  const metadata = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-discovery-metadata-'));
  t.after(() => fs.rm(metadata, { recursive: true, force: true }));
  await fs.writeFile(path.join(metadata, 'Bot-Studio-Profile.json'), JSON.stringify({
    schema: 'botstudio.profile-package/1',
    profile: { profiles: [{ id: 'engineering', name: '工程连接' }], bots: [{ id: 'bot-1' }] }
  }));
  await fs.writeFile(path.join(metadata, 'vault.json'), JSON.stringify({ schema: 'botstudio.vault/1', vaultId: 'engineering', name: '工程运维', bots: 9 }));
  const result = await scanLocalDiscovery({ roots: [root], metadataSources: [{ path: metadata, label: '工程运维' }] });
  assert.deepEqual(result.packages.map(row => ({ name: row.name, profileCount: row.profileCount, botCount: row.botCount })),
    [{ name: 'Bot-Studio-Profile.json', profileCount: 1, botCount: 1 }]);
  assert.deepEqual(result.botVaults.map(row => ({ name: row.name, count: row.count })), [{ name: '工程运维', count: 9 }]);
  assert.equal(result.metadataCoverage, 'complete');
  assert.doesNotMatch(JSON.stringify(result), /engineering/); // IDs are not exposed from the package projection.
});
test('worktrees share a common repository identity; same names in different repos stay distinct', async t => {
  const { root, write } = await fixture(t);
  await write('main/.git/HEAD', 'ref: refs/heads/main');
  await write('main/package.json', '{"name":"same-name"}');
  await write('checkout/.git', `gitdir: ${root}/main/.git/worktrees/checkout\n`);
  await write('checkout/package.json', '{"name":"same-name"}');
  await write('other/.git/HEAD', 'ref: refs/heads/main');
  await write('other/package.json', '{"name":"same-name"}');
  const result = await scanLocalDiscovery({ roots: [root] });
  assert.equal(result.projects.length, 2);
  assert.equal(result.projects.find(p => p.checkoutPaths.length === 2).name, 'same-name');
  assert.equal(result.coverage.complete, true);
});
test('does not recurse symlinks, dependencies, caches, backups or secret content', async t => {
  const { root, write } = await fixture(t);
  for (const folder of ['node_modules/hidden', 'cache/hidden', 'backups/hidden']) await write(`${folder}/package.json`, '{"name":"excluded"}');
  await write('app/package.json', '{"name":"visible","scripts":{"postinstall":"MALICIOUS"},"token":"PRIVATE_SECRET"}');
  await write('app/.env', 'PRIVATE_SECRET');
  await write('app/AGENTS.md', 'PRIVATE_RULE_BODY');
  await write('app/skills/tool/SKILL.md', 'PRIVATE_SKILL_BODY');
  await fs.symlink(path.join(root, 'app'), path.join(root, 'alias'));
  await fs.symlink(root, path.join(root, 'app/loop'));
  const result = await scanLocalDiscovery({ roots: [root] });
  assert.equal(result.projects.length, 1);
  assert.equal(result.skills.length, 1);
  assert.equal(result.memorySources.length, 1);
  assert.ok(result.coverage.skipped.symlink >= 2);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SECRET|PRIVATE_RULE_BODY|PRIVATE_SKILL_BODY|MALICIOUS/);
});
test('limits and abort produce explicit incomplete coverage, never fake completion', async t => {
  const { root, write } = await fixture(t);
  await write('deep/app/package.json', '{"name":"deep"}');
  await write('package.json', '{"name":"root"}');
  const depth = await scanLocalDiscovery({ roots: [root], limits: { maxDepth: 0 } });
  assert.equal(depth.status, 'partial'); assert.ok(depth.coverage.limitsReached.includes('maxDepth'));
  const bytes = await scanLocalDiscovery({ roots: [root], limits: { maxBytes: 1 } });
  assert.ok(bytes.coverage.limitsReached.includes('maxBytes')); assert.equal(bytes.coverage.bytesRead, 0);
  const entries = await scanLocalDiscovery({ roots: [root], limits: { maxEntries: 1 } });
  assert.equal(entries.coverage.entriesVisited, 1); assert.ok(entries.coverage.limitsReached.includes('maxEntries'));
  const controller = new AbortController(); controller.abort();
  const cancelled = await scanLocalDiscovery({ roots: [root], signal: controller.signal });
  assert.equal(cancelled.status, 'aborted'); assert.equal(cancelled.projects.length, 0); assert.equal(cancelled.coverage.complete, false);
  const active = new AbortController();
  const during = await scanLocalDiscovery({ roots: [root], signal: active.signal, onBatch: () => active.abort() });
  assert.equal(during.status, 'aborted'); assert.equal(during.projects.length, 1);
});
test('README alone does not turn every directory into a project; content candidates need corroboration', async t => {
  const { root, write } = await fixture(t);
  await write('notes/README.md', '# Notes');
  await write('factory/README.md', '# Publication factory'); await write('factory/drafts/one.md', 'PRIVATE_ARTICLE');
  const result = await scanLocalDiscovery({ roots: [root] });
  assert.equal(result.projects.length, 1); assert.equal(result.projects[0].type, 'content-candidate');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ARTICLE/);
});
test('agent homes are opt in and metadata only, private sessions never read', async t => {
  const { root, write } = await fixture(t);
  await write('source/package.json', '{"name":"app"}');
  await write('home/config.toml', 'token="PRIVATE_HOME_SECRET"');
  await write('home/MEMORY.md', 'PRIVATE_MEMORY'); await write('home/sessions/private.jsonl', 'PRIVATE_CHAT');
  const noHome = await scanLocalDiscovery({ roots: [path.join(root, 'source')] }); assert.equal(noHome.agentSources.length, 0);
  const result = await scanLocalDiscovery({ roots: [path.join(root, 'source')], agentHomes: [{ path: path.join(root, 'home'), runtime: 'codex' }] });
  assert.equal(result.agentSources.length, 1); assert.equal(result.memorySources.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_HOME_SECRET|PRIVATE_MEMORY|PRIVATE_CHAT|private.jsonl/);
});
test('missing roots and symlink roots are reported without following them', async t => {
  const { root } = await fixture(t); await fs.symlink(root, path.join(root, 'link'));
  const result = await scanLocalDiscovery({ roots: [path.join(root, 'missing'), path.join(root, 'link')] });
  assert.equal(result.status, 'partial'); assert.equal(result.projects.length, 0); assert.equal(result.coverage.exceptions.length, 2);
});
test('checkout identity detects path replacement without letting model choose a new path', async t => {
  const { root, write } = await fixture(t);
  await write('app/package.json', '{"name":"app"}');
  const first = await scanLocalDiscovery({ roots: [root] });
  const original = first.projects[0].checkoutIdentities[0];
  assert.equal(original.path, first.projects[0].checkoutPaths[0]);
  await fs.rename(path.join(root, 'app'), path.join(root, 'saved'));
  await write('app/package.json', '{"name":"replacement"}');
  const stat = await fs.stat(original.path, { bigint: true });
  assert.notDeepEqual({ dev: String(stat.dev), ino: String(stat.ino) }, { dev: original.dev, ino: original.ino });
});
test('manifest and README extraction expose only short redacted labels', async t => {
  const { root, write } = await fixture(t);
  await write('app/package.json', JSON.stringify({ name: 'Application', apiKey: 'PRIVATE_CONFIG_SECRET', description: 'PRIVATE_DESCRIPTION', scripts: { start: 'PRIVATE_SCRIPT' } }));
  await write('app/README.md', '# Product token=PRIVATE_TOKEN\nPRIVATE_BODY\n');
  const result = await scanLocalDiscovery({ roots: [root] });
  assert.equal(result.projects[0].name, 'Application');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_CONFIG_SECRET|PRIVATE_DESCRIPTION|PRIVATE_SCRIPT|PRIVATE_TOKEN|PRIVATE_BODY/);
});
test('Git repository modules become components without inflating project count or losing mini-program markers',async t=>{
  const {root,write}=await fixture(t);await write('repo/.git/HEAD','ref: refs/heads/main');await write('repo/package.json','{"name":"Product"}');await write('repo/api/package.json','{"name":"API"}');await write('repo/miniprogram/project.config.json','{"projectname":"Mini program"}');await write('repo/miniprogram/.codex/ignored.json','PRIVATE_CONFIG_BODY');
  const result=await scanLocalDiscovery({roots:[root]});assert.equal(result.projects.length,1);const project=result.projects[0];assert.equal(project.name,'Product');assert.equal(project.components.length,2);const mini=project.components.find(component=>component.name==='Mini program');assert.deepEqual(mini.manifests,['project.config.json']);assert.deepEqual(mini.agentMarkers,['.codex']);assert.ok(project.agentMarkers.includes('.codex'));assert.ok(mini.evidenceRefs.every(ref=>project.evidenceRefs.includes(ref)));assert.equal(project.checkoutIdentities.length,1);assert.doesNotMatch(JSON.stringify(result),/PRIVATE_CONFIG_BODY/);
  const {buildAnalysisBatches}=require('../src/discovery-profile');const batches=buildAnalysisBatches(result);assert.equal(batches[0].projects[0].components.length,2);assert.doesNotMatch(JSON.stringify(batches),/canonicalPath|checkoutIdentities|"path"|gitCommonDir/);
});
test('non-Git manifest parent groups nested manifests but siblings and nested independent repositories remain projects',async t=>{
  const {root,write}=await fixture(t);await write('suite/package.json','{"name":"Suite"}');await write('suite/frontend/package.json','{"name":"Frontend"}');await write('suite/deep/package/pyproject.toml','name = "Nested package"');await write('suite/independent/.git/HEAD','ref: refs/heads/main');await write('suite/independent/package.json','{"name":"Independent"}');await write('sibling/package.json','{"name":"Sibling"}');
  const result=await scanLocalDiscovery({roots:[root]});assert.equal(result.projects.length,3);assert.equal(result.projects.find(project=>project.name==='Suite').components.length,2);assert.ok(result.projects.find(project=>project.name==='Independent'));assert.ok(result.projects.find(project=>project.name==='Sibling'));
});
test('content research parent never absorbs its nested standalone software projects',async t=>{
  const {root,write}=await fixture(t);await write('research-space/README.md','# Research operations');await write('research-space/AGENTS.md','PRIVATE_RULES');await write('research-space/first/package.json','{"name":"First research project"}');await write('research-space/second/package.json','{"name":"Second research project"}');
  const result=await scanLocalDiscovery({roots:[root]});assert.equal(result.projects.length,3);assert.equal(result.projects.filter(project=>project.type==='content-candidate').length,1);assert.ok(result.projects.every(project=>project.components.length===0));
});
test('components of multiple worktrees remain in one family with both checkout identities',async t=>{
  const {root,write}=await fixture(t);await write('main/.git/HEAD','ref: refs/heads/main');await write('main/package.json','{"name":"Product"}');await write('main/module/package.json','{"name":"Module"}');await write('worktree/.git',`gitdir: ${root}/main/.git/worktrees/worktree\n`);await write('worktree/package.json','{"name":"Product"}');await write('worktree/module/package.json','{"name":"Module"}');
  const result=await scanLocalDiscovery({roots:[root]});assert.equal(result.projects.length,1);const project=result.projects[0];assert.equal(project.checkoutPaths.length,2);assert.equal(project.checkoutIdentities.length,2);assert.equal(project.components.length,2);assert.equal(new Set(project.components.map(component=>component.path)).size,2);
});
test('overlapping chosen roots are traversed ancestor-first so selection order cannot inflate module count',async t=>{
  const {root,write}=await fixture(t);await write('suite/package.json','{"name":"Suite"}');await write('suite/module/package.json','{"name":"Module"}');const result=await scanLocalDiscovery({roots:[path.join(root,'suite/module'),path.join(root,'suite')]});assert.equal(result.projects.length,1);assert.equal(result.projects[0].components.length,1);
});

test('test-run artifacts do not become projects unless their directory is explicitly selected', async t => {
  const { root, write } = await fixture(t);
  await write('product/package.json', '{"name":"Product"}');
  await write('.run/handoff/pytest/test_repo/.git/HEAD', 'ref: refs/heads/main');
  await write('.run/handoff/pytest/test_repo/package.json', '{"name":"Test fixture"}');
  await write('pytest-of-user/pytest-0/project/package.json', '{"name":"Temporary fixture"}');
  await write('.pytest_cache/fixture/package.json', '{"name":"Cache fixture"}');
  const result = await scanLocalDiscovery({ roots: [root] });
  assert.deepEqual(result.projects.map(p => p.name), ['Product']);
  const selected = await scanLocalDiscovery({ roots: [path.join(root, '.run/handoff/pytest/test_repo')] });
  assert.deepEqual(selected.projects.map(p => p.name), ['Test fixture']);
});

test('incremental previousCache skips unchanged file reads and detects modified manifests', async t => {
  const { root, write } = await fixture(t);
  await write('alpha/package.json', '{"name":"Alpha"}');
  await write('alpha/README.md', '# Alpha Title\n');
  await write('beta/package.json', '{"name":"Beta"}');
  const cacheOut1 = {};
  const first = await scanLocalDiscovery({ roots: [root], cacheOut: cacheOut1 });
  assert.equal(first.projects.length, 2);
  assert.ok(first.coverage.filesRead >= 3);
  assert.ok(cacheOut1.cache && Object.keys(cacheOut1.cache).length >= 3);

  const cacheOut2 = {};
  const second = await scanLocalDiscovery({ roots: [root], previousCache: cacheOut1.cache, cacheOut: cacheOut2 });
  assert.deepEqual(second.projects.map(p => p.name).sort(), ['Alpha', 'Beta']);
  assert.equal(second.coverage.filesRead, 0);
  assert.equal(second.coverage.bytesRead, 0);

  await write('beta/package.json', '{"name":"Beta Renamed"}');
  const third = await scanLocalDiscovery({ roots: [root], previousCache: cacheOut2.cache, cacheOut: {} });
  assert.deepEqual(third.projects.map(p => p.name).sort(), ['Alpha', 'Beta Renamed']);
  assert.equal(third.coverage.filesRead, 1);
});

test('renderer error helpers suppress raw SNAKE_CASE and IPC-wrapped codes outside details', async () => {
  const fsSync = require('node:fs');
  const vm = require('node:vm');

  const wsSrc = fsSync.readFileSync(path.join(__dirname, '../renderer/openbot-unified-workspace.js'), 'utf8');
  const wsStart = wsSrc.indexOf('    var HUMAN_ERROR_BY_CODE = {');
  const wsEnd = wsSrc.indexOf('    function isUnknownOutcome(', wsStart);
  assert.ok(wsStart > 0 && wsEnd > wsStart);
  const wsCtx = { tr: zh => zh };
  vm.runInNewContext(wsSrc.slice(wsStart, wsEnd), wsCtx);

  const ldSrc = fsSync.readFileSync(path.join(__dirname, '../renderer/openbot-local-discovery.js'), 'utf8');
  const ldStart = ldSrc.indexOf('  var HUMAN_DISCOVERY_ERRORS = {');
  const ldEnd = ldSrc.indexOf('  function renderDetailsNode(', ldStart);
  assert.ok(ldStart > 0 && ldEnd > ldStart);
  const ldCtx = { tr: zh => zh };
  vm.runInNewContext(ldSrc.slice(ldStart, ldEnd), ldCtx);

  const adversarialPayloads = [
    { code: 'UNKNOWN_NEW_CODE', message: 'UNKNOWN_NEW_CODE: something broke' },
    { code: 'BOT_BUSY', message: 'BOT_BUSY: task active' },
    { message: 'Error: BOT_BUSY' },
    { message: 'STREAM_INCOMPLETE: unexpected EOF' },
    { code: 'CODEX_TURN_FAILED', message: 'CODEX_TURN_FAILED：当前 Codex Home 未登录或登录已失效（HTTP 401）' },
    { message: 'CODEX_TURN_FAILED: failed to start' },
    { message: "Error invoking remote method 'local-discovery:command': Error: BOT_BUSY" },
    { message: "Error invoking remote method 'unified-workspace:command': Error: CODEX_TURN_FAILED：当前 Codex Home 未登录" },
    { message: "Error invoking remote method 'local-discovery:command': Error: UNKNOWN_NEW_CODE: something broke" },
    // Non-underscore POSIX/Node errnos
    'connect ECONNREFUSED 127.0.0.1:8080',
    "Error invoking remote method 'local-discovery:action': Error: spawn codex ENOENT",
    'getaddrinfo ENOTFOUND api.openai.com',
    'read ECONNRESET',
    'Failed: ECONNRESET during stream',
    'Error: EACCES, permission denied',
    'Error: write EPIPE',
    'ETIMEDOUT connecting to host',
    'getaddrinfo EAI_AGAIN api.deepseek.com',
    'EISDIR: illegal operation on a directory',
    'ENOTDIR: not a directory',
    'EMFILE: too many open files',
    'ENOSPC: no space left on device',
    'EPERM: operation not permitted',
    // 3-char & 4+-char colon-prefixed codes
    'ERR: invalid config',
    'ERR：配置无效',
    'EOF: unexpected end of stream',
    'OOM: out of memory',
    'IPC: channel closed',
    'DNS: lookup failed',
    'TLS: handshake failed',
    'SSL: cert invalid',
    'ERROR: something broke',
    // Envelope-wrapped plain messages & object.error / object.path
    'Error: plain message',
    "Error invoking remote method 'x': TypeError: BOT_BUSY",
    { error: 'ECONNRESET' },
    { code: 'ENOENT', path: '/tmp/missing-file' },
    // Digit-first & underscore-first SNAKE_CASE raw error tokens
    '404_NOT_FOUND',
    '502_BAD_GATEWAY',
    '429_RATE_LIMIT',
    '_INTERNAL_ERROR',
    '__ERR_CODE',
    'Error: 404_NOT_FOUND: missing resource'
  ];

  for (const payload of adversarialPayloads) {
    const wsOut = wsCtx.messageForError(payload);
    const ldOut = ldCtx.errorText(payload);
    const rawCodePattern = /(?<![A-Za-z0-9_])(?:ECONNREFUSED|ENOENT|ENOTFOUND|ECONNRESET|EACCES|EPIPE|ETIMEDOUT|EAI_AGAIN|EISDIR|ENOTDIR|EMFILE|ENOSPC|EPERM|BOT_BUSY|CODEX_TURN_FAILED|UNKNOWN_NEW_CODE|STREAM_INCOMPLETE|ERR|EOF|OOM|IPC|SSL|ERROR|404_NOT_FOUND|502_BAD_GATEWAY|429_RATE_LIMIT|_INTERNAL_ERROR|__ERR_CODE)(?![A-Za-z0-9_])|\b(?:DNS|TLS)\s*[:：]/;
    assert.doesNotMatch(wsOut, rawCodePattern, 'workspace leaked code: ' + wsOut);
    assert.doesNotMatch(ldOut, rawCodePattern, 'discovery leaked code: ' + ldOut);
    assert.doesNotMatch(wsOut, /Error invoking remote method/i);
    assert.doesNotMatch(ldOut, /Error invoking remote method/i);
    assert.ok(wsCtx.errorDetailFor(payload).length > 0, 'workspace detail must preserve raw error for ' + JSON.stringify(payload));
    assert.ok(ldCtx.errorDetailText(payload).length > 0, 'discovery detail must preserve raw error for ' + JSON.stringify(payload));
  }

  // Verify local-discovery invoke normalizes Electron IPC rejections and preserves rawMessage
  const winStub = {
    document: { createElement: () => ({}) },
    api: {
      localDiscovery: async () => {
        throw new Error("Error invoking remote method 'local-discovery:command': Error: BOT_BUSY");
      }
    }
  };
  vm.runInNewContext(ldSrc, { window: winStub, Object, Array, String, Number, Boolean, Error, Promise, Math, JSON, Date, Set, Map, RegExp });
  assert.equal(typeof winStub.OpenBotLocalDiscovery.errorDetailText, 'function');
  await assert.rejects(
    winStub.OpenBotLocalDiscovery.openRecentProject({ scope: { spaceId: 'personal', scopeRevision: 1 }, canonicalPath: '/tmp/x' }),
    err => !/\bBOT_BUSY\b/.test(err.message) && !/Error invoking remote method/i.test(err.message) && /BOT_BUSY/.test(err.detail) && /BOT_BUSY/.test(err.rawMessage)
  );

  // Non-code acronyms, filenames, and localized API_ERROR messages remain intact
  const preservedCases = [
    [{ message: 'HTTP 502 Bad Gateway' }, 'HTTP 502 Bad Gateway'],
    [{ message: 'API key is missing' }, 'API key is missing'],
    [{ message: 'HTTP 401 Unauthorized: API key invalid' }, 'HTTP 401 Unauthorized: API key invalid'],
    [{ message: 'Codex failed: HTTP 500' }, 'Codex failed: HTTP 500'],
    [{ message: 'TLS 证书校验失败，检查网关证书' }, 'TLS 证书校验失败，检查网关证书'],
    [{ message: '缺少 AGENTS.md 文件' }, '缺少 AGENTS.md 文件'],
    [{ message: 'UTF-8 编码错误' }, 'UTF-8 编码错误'],
    [{ message: 'SHA256 校验失败' }, 'SHA256 校验失败'],
    [{ code: 'API_ERROR', message: 'API Key 无效或已过期' }, 'API Key 无效或已过期']
  ];
  for (const [input, expected] of preservedCases) {
    assert.equal(wsCtx.messageForError(input), expected);
    assert.equal(ldCtx.errorText(input), expected);
  }

  // Verify commandError preserves raw result fields & detail across resolved { ok: false } responses
  const resolvedErr = wsCtx.commandError({ ok: false, error: 'ECONNREFUSED', detail: '127.0.0.1:8080' });
  assert.doesNotMatch(resolvedErr.message, /\bECONNREFUSED\b/);
  assert.equal(resolvedErr.error, 'ECONNREFUSED');
  assert.match(resolvedErr.detail, /ECONNREFUSED/);
  assert.match(resolvedErr.detail, /127\.0\.0\.1:8080/);
  assert.match(wsCtx.errorDetailFor(resolvedErr), /ECONNREFUSED/);
  assert.match(wsCtx.errorDetailFor(resolvedErr), /127\.0\.0\.1:8080/);

  const resolvedBusy = wsCtx.commandError({
    ok: false,
    code: 'BOT_BUSY',
    message: 'BOT_BUSY: task active',
    path: '/tmp/proj',
    recoveryAction: 'wait_and_retry'
  });
  assert.equal(resolvedBusy.code, 'BOT_BUSY');
  assert.equal(resolvedBusy.rawMessage, 'BOT_BUSY: task active');
  assert.equal(resolvedBusy.path, '/tmp/proj');
  assert.equal(resolvedBusy.recoveryAction, 'wait_and_retry');
  assert.match(resolvedBusy.detail, /BOT_BUSY: task active/);
  assert.match(wsCtx.errorDetailFor(resolvedBusy), /\/tmp\/proj/);
  assert.match(wsCtx.errorDetailFor(resolvedBusy), /wait_and_retry/);
});

test('renderRunBody sanitizes run.returnError and places raw details inside <details>', () => {
  const fsSync = require('node:fs');
  const vm = require('node:vm');
  const wsSrc = fsSync.readFileSync(path.join(__dirname, '../renderer/openbot-unified-workspace.js'), 'utf8');
  const errStart = wsSrc.indexOf('    var HUMAN_ERROR_BY_CODE = {');
  const errEnd = wsSrc.indexOf('    function isUnknownOutcome(', errStart);
  const runStart = wsSrc.indexOf("      if (run.returnStatus) {\n        var returnSection = sectionBlock(tr('结果回传', 'Result return'));");
  const runEnd = wsSrc.indexOf("        if (run.returnStatus === 'needs_repair')", runStart);
  assert.ok(errStart > 0 && errEnd > errStart && runStart > 0 && runEnd > runStart);

  function makeNode(tag, className, text) {
    return {
      tagName: tag.toUpperCase(),
      className: className || '',
      textContent: text || '',
      children: [],
      appendChild(child) { this.children.push(child); return child; }
    };
  }
  const ctx = {
    tr: zh => zh,
    el: (tag, cls, txt) => makeNode(tag, cls, txt),
    sectionBlock: title => makeNode('section', 'ouw-detail-section', title),
    formatStatus: s => s,
    run: { id: 'run_1', returnStatus: 'failed', returnError: { code: 'UW_RETURN_INTERRUPTED', message: 'ECONNRESET: socket hang up' } },
    returnSection: null
  };
  vm.runInNewContext(wsSrc.slice(errStart, errEnd), ctx);
  vm.runInNewContext(wsSrc.slice(runStart, runEnd) + '\n}', ctx);

  const errDiv = ctx.returnSection.children.find(c => c.className === 'ouw-run-return-error');
  const detailsEl = ctx.returnSection.children.find(c => c.tagName === 'DETAILS' && c.className === 'ouw-error-details');
  assert.ok(errDiv, 'must render return error text node');
  assert.doesNotMatch(errDiv.textContent, /\bUW_RETURN_INTERRUPTED\b|\bECONNRESET\b/);
  assert.ok(detailsEl, 'must render <details class="ouw-error-details">');
  const codeNode = detailsEl.children.find(c => c.tagName === 'CODE');
  assert.match(codeNode.textContent, /UW_RETURN_INTERRUPTED/);
  assert.match(codeNode.textContent, /ECONNRESET/);
});

test('openRecentProjectEntry sanitizes errnos and IPC errors via OpenBotLocalDiscovery and keeps toast clean', async () => {
  const fsSync = require('node:fs');
  const vm = require('node:vm');
  const ldSrc = fsSync.readFileSync(path.join(__dirname, '../renderer/openbot-local-discovery.js'), 'utf8');
  const htmlSrc = fsSync.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');

  const fnStart = htmlSrc.indexOf('function renderRecentProjectsMenu(){');
  const fnEnd = htmlSrc.indexOf('function setRecentProjectsMenu(', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart);

  function makeEl(tag) {
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      title: '',
      id: '',
      disabled: false,
      dataset: {},
      attributes: {},
      children: [],
      setAttribute(k, v) { this.attributes[k] = v; },
      appendChild(c) { this.children.push(c); return c; },
      replaceChildren(...args) { this.children = args; }
    };
    return node;
  }

  const menuNode = makeEl('div');
  const toasts = [];
  let nextErr = null;
  const win = {
    document: { createElement: makeEl },
    api: {
      localDiscovery: async action => {
        if (action === 'openRecentProject') throw nextErr;
        return { ok: true, projects: [] };
      }
    }
  };
  vm.runInNewContext(ldSrc, { window: win, Object, Array, String, Number, Boolean, Error, Promise, Math, JSON, Date, Set, Map, RegExp });

  const htmlCtx = {
    window: win,
    document: win.document,
    $: sel => sel === '#recent-projects-menu' ? menuNode : null,
    tr: zh => zh,
    state: { botMode: 'all' },
    recentProjectsMenuOpen: true,
    recentProjectsCache: { projects: [], updatedAt: null, loading: false, opening: false, lastError: null },
    unifiedWorkspaceScope: () => ({ spaceId: 'personal', scopeRevision: 1 }),
    setRecentProjectsMenu: () => {},
    unifiedWorkspaceController: null,
    toast: msg => toasts.push(msg),
    shortRecentPath: p => p
  };
  vm.runInNewContext(htmlSrc.slice(fnStart, fnEnd), htmlCtx);

  const testCases = [
    new Error('connect ECONNREFUSED 127.0.0.1:8080'),
    new Error("Error invoking remote method 'local-discovery:action': Error: spawn codex ENOENT"),
    new Error('ERR: invalid config'),
    new Error("Error invoking remote method 'local-discovery:command': Error: BOT_BUSY")
  ];

  for (const err of testCases) {
    nextErr = err;
    htmlCtx.openRecentProjectEntry({ projectId: 'p1', canonicalPath: '/tmp/p1', name: 'p1' });
    await new Promise(r => setImmediate(r));
    const msg = toasts[toasts.length - 1];
    assert.doesNotMatch(msg, /\b(?:ECONNREFUSED|ENOENT|ERR|BOT_BUSY)\b|Error invoking remote method/i);
    assert.ok(htmlCtx.recentProjectsCache.lastError && htmlCtx.recentProjectsCache.lastError.detail.length > 0);
    const serializedMenu = JSON.stringify(menuNode);
    assert.match(serializedMenu, /owld-error-details/);
  }

  // Fallback safety when OpenBotLocalDiscovery.errorText is absent
  const savedErrorText = win.OpenBotLocalDiscovery.errorText;
  win.OpenBotLocalDiscovery.errorText = null;
  nextErr = new Error('ECONNREFUSED raw leak check');
  htmlCtx.openRecentProjectEntry({ projectId: 'p1', canonicalPath: '/tmp/p1', name: 'p1' });
  await new Promise(r => setImmediate(r));
  assert.doesNotMatch(toasts[toasts.length - 1], /ECONNREFUSED/);
  win.OpenBotLocalDiscovery.errorText = savedErrorText;
});

test('DiscoveryDialog clears actionErrorDetail after retry succeeds', async () => {
  const fsSync = require('node:fs');
  const vm = require('node:vm');
  const ldSrc = fsSync.readFileSync(path.join(__dirname, '../renderer/openbot-local-discovery.js'), 'utf8');

  function makeNode(tag) {
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      dataset: {},
      children: [],
      get childNodes() { return this.children; },
      classList: { toggle() {} },
      setAttribute() {},
      addEventListener() {},
      removeEventListener() {},
      focus() {},
      contains() { return false; },
      querySelectorAll() { return []; },
      appendChild(c) { this.children.push(c); return c; },
      append(...args) { args.forEach(a => this.appendChild(a)); },
      replaceChildren(...args) { this.children = args; }
    };
    return node;
  }

  let scanCalls = 0;
  const body = makeNode('body');
  const doc = { activeElement: null, body, createElement: makeNode, addEventListener() {}, removeEventListener() {} };
  const scope = { spaceId: 'personal', scopeRevision: 1 };
  const win = {
    document: doc,
    setTimeout,
    clearTimeout,
    api: {
      localDiscovery: async action => {
        if (action === 'state') return { ok: true, scope, status: 'idle', roots: [{ path: '/tmp/r', name: 'r' }], agentOptions: [], selectedAgentIds: [] };
        if (action === 'scan') {
          scanCalls++;
          if (scanCalls === 1) throw new Error("Error invoking remote method 'local-discovery:scan': Error: BOT_BUSY");
          return { ok: true, scope, status: 'scanned', roots: [{ path: '/tmp/r', name: 'r' }], inventory: { id: 's1', status: 'complete', projects: [] } };
        }
        return { ok: true, scope };
      }
    }
  };
  vm.runInNewContext(ldSrc, { window: win, Object, Array, String, Number, Boolean, Error, Promise, Math, JSON, Date, Set, Map, RegExp });

  const dlg = win.OpenBotLocalDiscovery.open({ scope, getCurrentScope: () => scope });
  await new Promise(r => setImmediate(r));
  const ok1 = await dlg.scan();
  assert.equal(ok1, false);
  assert.match(dlg.actionErrorDetail, /BOT_BUSY/);
  assert.equal(dlg.statusDetailsMount.children.length, 1);

  const ok2 = await dlg.scan();
  assert.equal(ok2, true);
  assert.equal(dlg.actionError, '');
  assert.equal(dlg.actionErrorDetail, '');
  assert.equal(dlg.statusDetailsMount.children.length, 0);
  dlg.close();
});

test('renderRecentProjectsMenu preserves focused item across async refreshRecentProjectsCache re-render', async () => {
  const fsSync = require('node:fs');
  const vm = require('node:vm');
  const htmlSrc = fsSync.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  const fnStart = htmlSrc.indexOf('function renderRecentProjectsMenu(){');
  const fnEnd = htmlSrc.indexOf('function captureMoreMenu(){', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart);

  const doc = { activeElement: null, body: { tagName: 'BODY' } };
  function makeEl(tag) {
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      title: '',
      id: '',
      disabled: false,
      dataset: {},
      attributes: {},
      children: [],
      classList: { toggle() {} },
      setAttribute(k, v) { this.attributes[k] = v; },
      appendChild(c) { this.children.push(c); return c; },
      replaceChildren(...args) {
        if (doc.activeElement && this.contains(doc.activeElement)) doc.activeElement = doc.body;
        this.children = args;
      },
      contains(target) {
        if (target === this) return true;
        return this.children.some(c => c === target || (typeof c.contains === 'function' && c.contains(target)));
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = n => {
          for (const c of n.children || []) {
            if (sel === 'button:not(:disabled)' && c.tagName === 'BUTTON' && !c.disabled) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      focus() { doc.activeElement = this; }
    };
    return node;
  }
  doc.createElement = makeEl;
  const menuNode = makeEl('div');
  const triggerNode = makeEl('button');
  let resolveRefresh;
  const ctx = {
    window: {
      OpenBotLocalDiscovery: {
        open: () => {},
        recentProjects: () => new Promise(resolve => { resolveRefresh = resolve; })
      }
    },
    document: doc,
    $: sel => sel === '#recent-projects-menu' ? menuNode : sel === '#btn-recent-projects' ? triggerNode : null,
    tr: zh => zh,
    state: { botMode: 'all' },
    recentProjectsMenuOpen: false,
    moreMenuOpen: false,
    setMoreMenu: () => {},
    recentProjectsCache: {
      projects: [
        { projectId: 'p1', canonicalPath: '/tmp/p1', name: 'P1', online: true },
        { projectId: 'p2', canonicalPath: '/tmp/p2', name: 'P2', online: true }
      ],
      updatedAt: null,
      loading: false,
      opening: false,
      lastError: null
    },
    unifiedWorkspaceScope: () => ({ spaceId: 'personal', scopeRevision: 1 }),
    shortRecentPath: p => p
  };
  vm.runInNewContext(htmlSrc.slice(fnStart, fnEnd), ctx);

  ctx.setRecentProjectsMenu(true, true);
  assert.equal(doc.activeElement.dataset.recentProjectId, 'p1');

  // Async refresh reorders projects (p2 first, p1 second) and rebuilds DOM
  resolveRefresh({
    projects: [
      { projectId: 'p2', canonicalPath: '/tmp/p2', name: 'P2', online: true },
      { projectId: 'p1', canonicalPath: '/tmp/p1', name: 'P1', online: true }
    ]
  });
  await new Promise(r => setImmediate(r));
  assert.notEqual(doc.activeElement, doc.body, 'focus must not drop to body after async re-render');
  assert.equal(doc.activeElement.dataset.recentProjectId, 'p1', 'focus must stay on matching project across async re-render');

  // Verify refreshRecentProjectsCache clears stale lastError on clean completion
  ctx.recentProjectsCache.lastError = { message: 'old err', detail: 'ECONNREFUSED' };
  const p = ctx.refreshRecentProjectsCache();
  resolveRefresh({ projects: [{ projectId: 'p1', canonicalPath: '/tmp/p1', name: 'P1', online: true }] });
  await p;
  assert.equal(ctx.recentProjectsCache.lastError, null);
});

test('BUG-LASTERROR-1: openRecentProject failure preserves empty-detail errors and survives menu-reopen refresh until dismissed', async () => {
  const fsSync = require('node:fs');
  const vm = require('node:vm');
  const ldSrc = fsSync.readFileSync(path.join(__dirname, '../renderer/openbot-local-discovery.js'), 'utf8');
  const htmlSrc = fsSync.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  const fnStart = htmlSrc.indexOf('function renderRecentProjectsMenu(){');
  const fnEnd = htmlSrc.indexOf('function captureMoreMenu(){', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart);

  const doc = { activeElement: null, body: { tagName: 'BODY' } };
  function makeEl(tag) {
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      title: '',
      id: '',
      disabled: false,
      dataset: {},
      attributes: {},
      children: [],
      classList: {
        _set: new Set(['hidden']),
        toggle(cls, force) {
          if (force === undefined) {
            if (this._set.has(cls)) this._set.delete(cls);
            else this._set.add(cls);
          } else if (force) this._set.add(cls);
          else this._set.delete(cls);
        },
        contains(cls) { return this._set.has(cls); }
      },
      setAttribute(k, v) { this.attributes[k] = v; },
      appendChild(c) { this.children.push(c); return c; },
      replaceChildren(...args) { this.children = args; },
      contains(target) {
        if (target === this) return true;
        return this.children.some(c => c === target || (typeof c.contains === 'function' && c.contains(target)));
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = n => {
          for (const c of n.children || []) {
            if (sel === 'button:not(:disabled)' && c.tagName === 'BUTTON' && !c.disabled) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      focus() { doc.activeElement = this; }
    };
    return node;
  }
  doc.createElement = makeEl;
  const menuNode = makeEl('div');
  const triggerNode = makeEl('button');
  const toasts = [];
  let recentProjectsBehaviour = async () => ({ ok: true, projects: [] });
  let openRecentBehaviour = async () => { throw new Error('Plain failure without detail'); };
  const win = {
    document: doc,
    api: {
      localDiscovery: async (action, input) => {
        if (action === 'recentProjects') return recentProjectsBehaviour(input);
        if (action === 'openRecentProject') return openRecentBehaviour(input);
        return { ok: true };
      }
    }
  };
  vm.runInNewContext(ldSrc, { window: win, Object, Array, String, Number, Boolean, Error, Promise, Math, JSON, Date, Set, Map, RegExp });

  const ctx = {
    window: win,
    document: doc,
    $: sel => sel === '#recent-projects-menu' ? menuNode : sel === '#btn-recent-projects' ? triggerNode : null,
    tr: zh => zh,
    state: { botMode: 'all' },
    recentProjectsMenuOpen: false,
    moreMenuOpen: false,
    setMoreMenu: () => {},
    recentProjectsCache: { projects: [{ projectId: 'p1', canonicalPath: '/tmp/p1', name: 'P1', online: true }], updatedAt: null, loading: false, opening: false, lastError: null },
    unifiedWorkspaceScope: () => ({ spaceId: 'personal', scopeRevision: 1 }),
    unifiedWorkspaceController: null,
    toast: msg => toasts.push(msg),
    shortRecentPath: p => p
  };
  vm.runInNewContext(htmlSrc.slice(fnStart, fnEnd), ctx);

  // 1. Error with empty errorDetailText must still populate lastError (source: 'open')
  const origErrorDetailText = win.OpenBotLocalDiscovery.errorDetailText;
  win.OpenBotLocalDiscovery.errorDetailText = () => '';
  ctx.setRecentProjectsMenu(true, false);
  await new Promise(r => setImmediate(r));
  ctx.openRecentProjectEntry({ projectId: 'p1', canonicalPath: '/tmp/p1', name: 'P1' });
  await new Promise(r => setImmediate(r));
  assert.equal(ctx.recentProjectsCache.lastError?.message, 'Plain failure without detail');
  assert.equal(ctx.recentProjectsCache.lastError?.detail, '');
  assert.equal(ctx.recentProjectsCache.lastError?.source, 'open');
  win.OpenBotLocalDiscovery.errorDetailText = origErrorDetailText;

  // 2. Reopening menu triggers refreshRecentProjectsCache(), which must NOT wipe source === 'open' error
  openRecentBehaviour = async () => {
    const e = new Error('工程目录当前不可访问或已被替换');
    e.code = 'DISCOVERY_PROJECT_OFFLINE';
    throw e;
  };
  ctx.openRecentProjectEntry({ canonicalPath: '/tmp/deleted-repo', name: 'deleted-repo' });
  await new Promise(r => setImmediate(r));
  assert.equal(ctx.recentProjectsCache.lastError?.source, 'open');
  assert.match(ctx.recentProjectsCache.lastError?.detail || '', /DISCOVERY_PROJECT_OFFLINE/);

  let resolveReopenRefresh;
  recentProjectsBehaviour = () => new Promise(resolve => { resolveReopenRefresh = resolve; });
  ctx.setRecentProjectsMenu(true, false);
  assert.ok(menuNode.children.some(c => c.className === 'recent-projects-error'));
  await new Promise(r => setImmediate(r));
  resolveReopenRefresh({ ok: true, projects: [{ canonicalPath: '/tmp/deleted-repo', name: 'deleted-repo', online: false }] });
  await new Promise(r => setImmediate(r));
  assert.equal(ctx.recentProjectsCache.lastError?.source, 'open', 'refreshRecentProjectsCache must not wipe open error');
  assert.ok(menuNode.children.some(c => c.className === 'recent-projects-error'), 'error banner must remain rendered after refresh resolves');

  // 3. Explicit menu dismissal clears source === 'open' error
  ctx.setRecentProjectsMenu(false, false);
  assert.equal(ctx.recentProjectsCache.lastError, null);

  // 4. refreshRecentProjectsCache() rejection records sanitized source === 'list' error, cleared on next clean refresh
  recentProjectsBehaviour = async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:9'); };
  ctx.setRecentProjectsMenu(true, false);
  await new Promise(r => setImmediate(r));
  assert.equal(ctx.recentProjectsCache.lastError?.source, 'list');
  assert.doesNotMatch(ctx.recentProjectsCache.lastError?.message || '', /ECONNREFUSED/);
  assert.match(ctx.recentProjectsCache.lastError?.detail || '', /ECONNREFUSED/);
  assert.ok(menuNode.children.some(c => c.className === 'recent-projects-error'));

  recentProjectsBehaviour = async () => ({ ok: true, projects: [{ projectId: 'p1', canonicalPath: '/tmp/p1', name: 'P1', online: true }] });
  await ctx.refreshRecentProjectsCache();
  assert.equal(ctx.recentProjectsCache.lastError, null);
});

test('scanLocalDiscovery records discoveredRows and safe rosterSnapshotCount across metadataSources & agentHomes', async t => {
  const { root, write } = await fixture(t);
  await write('app/package.json', '{"name":"app"}');
  await write('app/sub/index.js', 'console.log(1)');
  const metadata = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-meta-roster-'));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-agent-roster-'));
  t.after(async () => {
    await fs.rm(metadata, { recursive: true, force: true });
    await fs.rm(home, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(metadata, 'bots.json'), JSON.stringify({
    bots: [{ id: 'b1', name: 'One', apiKey: 'SECRET_BOT_KEY_1' }, { id: 'b2', name: 'Two' }]
  }));
  await fs.writeFile(path.join(home, 'vault.json'), JSON.stringify({ name: 'HomeVault', bots: 3 }));
  const result = await scanLocalDiscovery({
    roots: [root],
    metadataSources: [{ path: metadata, label: '当前资料库' }],
    agentHomes: [{ path: home, runtime: 'codex' }]
  });
  assert.equal(result.discoveredRows, result.coverage.directoriesVisited);
  assert.ok(result.discoveredRows >= 3);
  assert.equal(result.rosterSnapshotCount, 5);
  assert.deepEqual(result.botVaults.map(v => ({ name: v.name, count: v.count })).sort((a, b) => a.name.localeCompare(b.name)), [
    { name: 'HomeVault', count: 3 },
    { name: '当前资料库', count: 2 }
  ]);
  assert.doesNotMatch(JSON.stringify(result), /SECRET_BOT_KEY_1/);
});

test('collectLocalAgentActivity supports configurable budgets while preserving default 5-session fast path', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { collectLocalAgentActivity } = require('../src/discovery-priority');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-prio-budget-'));
  const realRoot = await fs.realpath(root);
  t.after(() => fs.rm(realRoot, { recursive: true, force: true }));
  const codexHome = path.join(realRoot, 'codex-home');
  const projDir = path.join(realRoot, 'my-proj');
  await fs.mkdir(codexHome, { recursive: true });
  await fs.mkdir(projDir, { recursive: true });
  const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, tokens_used INTEGER, has_user_event INTEGER, updated_at_ms INTEGER, archived INTEGER)');
  const insert = db.prepare('INSERT INTO threads (id, cwd, title, tokens_used, has_user_event, updated_at_ms, archived) VALUES (?, ?, ?, ?, ?, ?, 0)');
  for (let i = 1; i <= 8; i++) {
    insert.run(`thr_${i}`, projDir, `Session ${i}`, 100 * i, 1, 1700000000000 + i * 1000);
  }
  db.close();

  const fastBuckets = collectLocalAgentActivity({ agentHomes: [{ path: codexHome, runtime: 'codex' }] });
  const fastBucket = fastBuckets.get(projDir);
  assert.equal(fastBucket.sessionCount, 8);
  assert.equal(fastBucket.recentSessions.length, 5);

  const fullBuckets = collectLocalAgentActivity({
    agentHomes: [{ path: codexHome, runtime: 'codex' }],
    timeBudgetMs: 10000,
    maxBytes: 32 * 1024 * 1024,
    maxFiles: 1000,
    maxSessionsPerRoot: 10
  });
  const fullBucket = fullBuckets.get(projDir);
  assert.equal(fullBucket.sessionCount, 8);
  assert.equal(fullBucket.recentSessions.length, 8);
});

test('reportPreview preserves scanId, templateData, reportData, originalReport, and referenceBinding', () => {
  const { reportPreview } = require('../src/discovery-web-overview');
  const preview = reportPreview({
    scanId: 'scan_abc123',
    templateData: { rows: [] },
    reportData: { audit: {} },
    originalReport: '/tmp/ref.html',
    referenceBinding: { deviceId: 'dev-1' },
    projects: []
  }, { staticSnapshot: true });
  assert.equal(preview.scanId, 'scan_abc123');
  assert.deepEqual(preview.templateData, { rows: [] });
  assert.deepEqual(preview.reportData, { audit: {} });
  assert.equal(preview.originalReport, '/tmp/ref.html');
  assert.deepEqual(preview.referenceBinding, { deviceId: 'dev-1' });
});
