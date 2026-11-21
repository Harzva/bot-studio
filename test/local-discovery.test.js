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
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-discovery-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const write = async (name, body = '') => { const file = path.join(root, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, body); };
  return { root, write };
}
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
    { message: "Error invoking remote method 'local-discovery:command': Error: UNKNOWN_NEW_CODE: something broke" }
  ];

  for (const payload of adversarialPayloads) {
    const wsOut = wsCtx.messageForError(payload);
    const ldOut = ldCtx.errorText(payload);
    assert.doesNotMatch(wsOut, /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/, 'workspace leaked code: ' + wsOut);
    assert.doesNotMatch(ldOut, /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/, 'discovery leaked code: ' + ldOut);
    assert.doesNotMatch(wsOut, /Error invoking remote method/i);
    assert.doesNotMatch(ldOut, /Error invoking remote method/i);
    assert.ok(wsCtx.errorDetailFor(payload).length > 0, 'workspace detail must preserve raw error');
    assert.ok(ldCtx.errorDetailText(payload).length > 0, 'discovery detail must preserve raw error');
  }

  // Verify local-discovery invoke normalizes Electron IPC rejections
  const winStub = {
    document: { createElement: () => ({}) },
    api: {
      localDiscovery: async () => {
        throw new Error("Error invoking remote method 'local-discovery:command': Error: BOT_BUSY");
      }
    }
  };
  vm.runInNewContext(ldSrc, { window: winStub, Object, Array, String, Number, Boolean, Error, Promise, Math, JSON, Date, Set, Map, RegExp });
  await assert.rejects(
    winStub.OpenBotLocalDiscovery.openRecentProject({ scope: { spaceId: 'personal', scopeRevision: 1 }, canonicalPath: '/tmp/x' }),
    err => !/\bBOT_BUSY\b/.test(err.message) && !/Error invoking remote method/i.test(err.message) && /BOT_BUSY/.test(err.detail)
  );

  // Non-code acronyms in normal human prose remain intact
  assert.equal(wsCtx.messageForError({ message: 'HTTP 502 Bad Gateway' }), 'HTTP 502 Bad Gateway');
  assert.equal(ldCtx.errorText({ message: 'API key is missing' }), 'API key is missing');
});
