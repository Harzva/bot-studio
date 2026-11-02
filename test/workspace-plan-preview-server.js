'use strict';
// Development evidence only: production renderer + real import/reset stores
// through a loopback bridge. No Electron IPC, installed App or model execution.
const http = require('node:http'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { createWorkspacePlanImport } = require('../src/workspace-plan-import');
const { createWorkspacePlanReset, prepareWorkspacePlanReset } = require('../src/workspace-plan-reset');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { commitProfile } = require('../src/meta-profile-transaction');
const { write, read } = require('../src/workspace-plan-files');
const ROOT = path.resolve(__dirname, '..'), output = process.env.OPENBOT_PLAN_PREVIEW_OUTPUT, input = process.env.OPENBOT_PLAN_PREVIEW_INPUT;
if (!output || !path.isAbsolute(output) || !input || !path.isAbsolute(input) || fs.existsSync(output)) throw Error('Use new explicit evidence output and existing workflow plan input.');
fs.mkdirSync(output, { mode: 0o700, recursive: true }); const home = path.join(output, 'profile'); fs.mkdirSync(home, { mode: 0o700 });
const bundle = read(input, null), token = crypto.randomBytes(24).toString('hex');
let state = { primaryBotId: 'preview_owner', activeId: 'preview_owner', bots: [{ id: 'preview_owner', name: '原有主 BOT', harness: 'dsh', model: '', providerId: 'original', toolsEnabled: false, messages: [], files: [], skills: [], memory: { profile: '', journal: [] } }], shared: { skills: [], files: [] } };
let config = { activeProfileId: 'original', profiles: [{ id: 'original', name: '原有配置（隔离样例）', apiKey: '', baseUrl: '', model: '' }] };
write(path.join(home, 'bots.json'), state); write(path.join(home, 'config.json'), config);
let organization, importer, reset, busy = false;
const events = [];
async function open() {
  organization = await openOrgWorkspaceService({ home: path.join(home, 'org-workspaces'), getBots: () => state.bots, getPrimaryBotId: () => state.primaryBotId,
    runText: async () => { throw Error('Preview cannot execute models'); } });
  importer = createWorkspacePlanImport({ home, getState: () => state, getConfig: () => config, getOrganization: async () => organization, isIdle: () => !busy,
    commit(next, data) { commitProfile(home, { state: next, configData: data }); state = next; config = data; } });
  reset = createWorkspacePlanReset({ home, isIdle: () => !busy });
}
function log(event) { events.push({ at: new Date().toISOString(), ...event }); write(path.join(output, 'events.json'), events); }
let base;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, base);
  const theme = url.searchParams.get('previewTheme') || /(?:^|;\s*)openbot-preview-theme=(light|dark)(?:;|$)/.exec(req.headers.cookie || '')?.[1];
  const appearance = source => ['light', 'dark'].includes(theme) ? source.replace(/\(prefers-color-scheme:\s*(light|dark)\)/g, (_match, value) => value === theme ? '(min-width: 0px)' : '(max-width: 0px)') : source;
  try {
    if (req.method === 'POST' && url.pathname === '/plan') {
      if (req.headers.origin !== base || req.headers['x-preview-token'] !== token) throw Error('Rejected preview bridge request');
      let bytes = ''; for await (const chunk of req) { bytes += chunk; if (bytes.length > 1000000) throw Error('Request too large'); }
      const { action, input } = JSON.parse(bytes); let result;
      if (action === 'preview') result = importer.preview(bundle);
      else if (action === 'apply') result = await importer.apply(input);
      else if (action === 'inspect') result = await importer.inspect(input);
      else if (action === 'update-benchmark') result = importer.updateBenchmark(input);
      else if (action === 'list') result = { ...importer.list(), pendingReset: reset.pending(), lastResult: reset.lastResult() };
      else if (action === 'reset-preview') result = reset.preview(input);
      else if (action === 'reset') {
        // Explicit fixture dialog stands in for Electron's native modal here.
        result = reset.schedule(input); busy = true;
        await organization.close();
        const receipt = await prepareWorkspacePlanReset({ home, isBoundaryHeld: () => busy });
        state = read(path.join(home, 'bots.json'), null); config = read(path.join(home, 'config.json'), null);
        busy = false; await open(); log({ action: 'startup-reset', receipt });
      } else throw Error('Unknown preview action');
      log({ action, ok: result.ok, batchId: result.batch?.batchId, status: result.batch?.status, botCount: state.bots.length });
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(result)); return;
    }
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
    if (url.pathname === '/') {
      if (['light', 'dark'].includes(theme)) res.setHeader('set-cookie', 'openbot-preview-theme=' + theme + '; SameSite=Strict; Path=/');
      const script = `<script>
      const confirmPreviewReset=()=>new Promise(resolve=>{const modal=document.createElement('dialog');modal.setAttribute('aria-label','确认隔离演示重置');modal.innerHTML='<p>此演示将备份并重置隔离空间，真实 OpenBot 资料不受影响。</p><button autofocus data-cancel>取消演示重置</button> <button data-confirm>确认演示重置</button>';const finish=answer=>{modal.close();modal.remove();resolve(answer);};modal.querySelector('[data-cancel]').onclick=()=>finish(false);modal.querySelector('[data-confirm]').onclick=()=>finish(true);modal.oncancel=event=>{event.preventDefault();finish(false);};document.body.append(modal);modal.showModal();});
      const invoke=async(action,input={})=>{if(action==='reset'&&!await confirmPreviewReset())return {ok:false,canceled:true};return fetch('/plan',{method:'POST',headers:{'content-type':'application/json','x-preview-token':${JSON.stringify(token)}},body:JSON.stringify({action,input})}).then(r=>r.json());};
      const options={invoke,onApplied:r=>{window.previewApplied=r;},onOpenSettings:({botId})=>{document.getElementById('preview-note').textContent='已选择 '+botId+' 的设置入口（浏览器展示）';},onOpenResources:({botId,batch})=>{document.getElementById('preview-note').textContent='已选择 '+batch.name+' / '+botId+' 的空间资料与技能入口（浏览器展示）';},onContinueImport:()=>showPreview()};
      async function showPreview(){window.OpenBotWorkspacePlan.open({...options,preview:await invoke('preview')});}
      document.addEventListener('DOMContentLoaded',()=>{const bar=document.createElement('div');bar.style='position:fixed;z-index:9999;bottom:8px;left:8px;background:var(--bg-panel,#fff);color:var(--text,#111);padding:8px;border:1px solid #aaa;font:12px system-ui';bar.innerHTML='<span id="preview-note">源码浏览器演示 · 隔离资料 · 不执行模型</span> <button id="preview-open">导入方案预览</button> <button id="preview-manage">管理导入空间</button>';document.body.append(bar);document.getElementById('preview-open').onclick=showPreview;document.getElementById('preview-manage').onclick=()=>window.OpenBotWorkspacePlan.manage(options);showPreview();});
      </script>`;
      const html = fs.readFileSync(path.join(ROOT, 'renderer/index.html'), 'utf8')
        .replace("connect-src 'none'", "connect-src 'self'") // Loopback test bridge only; product CSP stays unchanged.
        .replace('</head>', script + '</head>');
      res.setHeader('content-type', 'text/html;charset=utf-8'); res.end(appearance(html)); return;
    }
    const relative = decodeURIComponent(url.pathname).slice(1), file = path.resolve(ROOT, 'renderer', relative);
    const browserSources = new Set(['bot-directory-context.js', 'context.js', 'delegation-graph.js', 'bot-role-labels.js', 'board-layout.js', 'chat-handoffs.js', 'bot-scope.js']);
    if (relative.startsWith('src/') && browserSources.has(relative.slice(4))) {
      res.setHeader('content-type', 'text/javascript'); res.end(fs.readFileSync(path.join(ROOT, relative))); return;
    }
    if (!file.startsWith(path.join(ROOT, 'renderer') + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404).end(); return; }
    res.setHeader('content-type', ({ '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.html': 'text/html' })[path.extname(file)] || 'application/octet-stream');
    res.end(path.extname(file) === '.css' ? appearance(fs.readFileSync(file, 'utf8')) : fs.readFileSync(file));
  } catch (error) { log({ action: 'error', code: error.code, message: error.message }); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: false, code: error.code, message: error.message })); }
});
(async () => {
  await open();
  const seed = process.env.OPENBOT_PLAN_PREVIEW_SEED;
  if (seed) {
    if (!path.isAbsolute(seed)) throw Error('Seed must be an explicit existing plan file.');
    const preview = importer.preview(read(seed, null));
    const applied = await importer.apply({ previewToken: preview.previewToken, draft: preview.draft });
    log({ action: 'seed-previous-plan', batchId: applied.batch.batchId, botCount: state.bots.length });
  }
  server.listen(0, '127.0.0.1', () => { base = 'http://127.0.0.1:' + server.address().port; write(path.join(output, 'server.json'), { url: base, pid: process.pid, home, mode: 'source-browser-real-stores' }); console.log(base); });
})().catch(error => { console.error(error); process.exitCode = 1; });
process.on('SIGTERM', async () => { server.close(); if (organization) await organization.close(); process.exit(0); });
