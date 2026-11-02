'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { run, RUNTIME } = require('../src/team-cli-adapter');

const installed = fs.existsSync(path.join(RUNTIME, 'node_modules/teamai-cli/dist/index.js'));
for(const fenced of [false,true]) test('pinned TeamAI: init, list, preview, delivery, update and workspace separation'+(fenced?' with macOS file fence':''), {
  skip: !installed ? 'optional backend not installed; run npm run team:install' : process.platform === 'win32' ? 'POSIX Git fixture' : fenced&&process.platform!=='darwin'?'macOS file fence':false,
  timeout: 90000
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-team-real-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace'), remote = path.join(fenced?path.join(workspace,'.openbot-team'):root, 'remote.git'), bin = path.join(fenced?path.join(workspace,'.openbot-team'):root, 'provider-fixture');
  for (const dir of [workspace, bin, path.join(workspace, '.teamai')]) fs.mkdirSync(dir, { recursive: true });
  if(fenced)fs.writeFileSync(path.join(workspace,'.gitignore'),'.openbot-team/\n');
  const url = 'https://github.com/openbot-local-fixture/team-cli-proof.git';
  function git(args, cwd = workspace) {
    const r = spawnSync('/usr/bin/git', args, { cwd, encoding: 'utf8', env: { ...process.env,
      GIT_AUTHOR_NAME: 'OpenBot Test', GIT_AUTHOR_EMAIL: 'test@localhost.invalid',
      GIT_COMMITTER_NAME: 'OpenBot Test', GIT_COMMITTER_EMAIL: 'test@localhost.invalid', GIT_ALLOW_PROTOCOL: 'file' } });
    assert.equal(r.status, 0, r.stderr); return r.stdout;
  }
  git(['init', '--bare', '-q', '-b', 'main', remote], root);
  git(['init', '-q', '-b', 'main']);
  git(['remote', 'add', 'origin', url]);
  // GitHub identity is a fixture. All actual Git transport uses the local bare
  // repository; GIT_ALLOW_PROTOCOL=file makes accidental external transport fail.
  fs.writeFileSync(path.join(bin, 'gh'), `#!${process.execPath}\nconst a=process.argv.slice(2);\n` +
    `if(a[0]==='auth'&&a[1]==='status')process.exit(0);\n` +
    `if(a[0]==='api'&&a[1]==='user'){console.log('openbot-fixture');process.exit(0);}\n` +
    `console.error('Unexpected provider operation: '+a.join(' '));process.exit(7);\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'git'), `#!${process.execPath}\nconst cp=require('node:child_process');\n` +
    `const a=process.argv.slice(2);const transport=a.some(x=>['fetch','push','clone','ls-remote','pull'].includes(x));\n` +
    `const extra=transport?['-c',${JSON.stringify('url.' + remote + '.insteadOf=' + url)}]:[];\n` +
    `const r=cp.spawnSync('/usr/bin/git',[...extra,...a],{stdio:'inherit',env:{...process.env,GIT_ALLOW_PROTOCOL:'file'}});process.exit(r.status??1);\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(workspace, '.teamai/teamai.yaml'), `team: openbot-proof
repo: ${url}
provider: git
mode: self
autoUpdate: false
sharing:
  env:
    injectShellProfile: false
  hooks:
    autoApply: false
  mcp:
    autoApply: false
toolPaths:
  openbot:
    skills: .openbot-team/resources/skills
    rules: .openbot-team/resources/rules
    agents: .openbot-team/resources/agents
`);
  git(['add', '.']); git(['commit', '-qm', 'fixture']);
  git(['push', '-q', remote, 'main']);
  const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH };
  const call = async (action, extra = {}) => {
    const result = await run({ action, workspace, ...extra }, { env, timeoutMs: 30000,...(fenced?{fileFence:{storageRoot:root}}:{}) });
    assert.equal(result.ok, true, JSON.stringify(result)); return result;
  };
  const initialized = await call('init', { repo: '.', agent: 'openbot' });
  assert.match(initialized.stdout, /initialized/);
  assert.ok(fs.existsSync(path.join(workspace, '.teamai/config.yaml')));
  const skill = path.join(workspace, '.teamai/skills/export-check/SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  const v1 = '---\nname: export-check\ndescription: Check subtitles before delivery\n---\nVerify subtitle encoding.\n';
  fs.writeFileSync(skill, v1); git(['add', '.teamai']); git(['commit', '-qm', 'add skill']);
  const listed = await call('list', { type: 'skills' });
  assert.match(listed.stdout, /export-check/);
  const target = path.join(workspace, '.openbot-team/resources/skills/export-check/SKILL.md');
  assert.equal(fs.existsSync(target), false);
  await call('preview');
  assert.equal(fs.existsSync(target), false, 'preview must not deploy a skill');
  await call('sync');
  assert.equal(fs.readFileSync(target, 'utf8'), v1);
  const v2 = v1 + 'Also verify frame rate.\n';
  fs.writeFileSync(skill, v2); git(['add', '.teamai/skills']); git(['commit', '-qm', 'update skill']);
  await call('preview'); assert.equal(fs.readFileSync(target, 'utf8'), v1);
  await call('sync'); assert.equal(fs.readFileSync(target, 'utf8'), v2);
  assert.doesNotMatch(git(['status', '--porcelain']), /\.openbot-team/, 'generated assets and runtime home are Git-ignored');
  await call('status');
  const second = path.join(root, 'second'); fs.mkdirSync(second);
  await assert.rejects(run({ action: 'list', workspace: second, type: 'skills' }, { env }), {code:'NOT_INITIALIZED'});
  const info = spawnSync(process.execPath, [path.join(__dirname, '../node/index.js'), 'team', 'info', '--json'], { encoding: 'utf8' });
  assert.equal(info.status, 0, info.stderr);
  assert.equal(JSON.parse(info.stdout).backend.version, '0.22.0');
});
