'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright-core');
const {
  MCP_APP_SCHEME,
  MCP_APP_SLOTS,
  MCP_APP_PROTOCOL_VERSION,
  createMcpAppHost,
} = require('../src/mcp-app-host');
const {
  DIFF_REVIEW_APP_ID,
  createBuiltinDiffReviewApp,
  buildDiffReviewHtml,
} = require('../src/builtin-diff-review-app');
const { seed } = require('./settings-renderer-fixture.cjs');

const ROOT = path.resolve(__dirname, '..');
const EVIDENCE_DIR = '/Volumes/SanDisk/OpenBot/ui-slot-diff-closeout-20261123/evidence';

test('mcp-app-host validates slots, handles ui/initialize, and enforces fail-closed ui:// requests with strict CSP', async () => {
  const knownBots = new Set(['bot-a']);
  const host = createMcpAppHost({ botExists: id => knownBots.has(id) });
  const diffApp = createBuiltinDiffReviewApp();

  assert.deepEqual(MCP_APP_SLOTS, ['inspector.panel', 'stage.surface']);
  assert.equal(MCP_APP_PROTOCOL_VERSION, '2026-01-26');

  assert.throws(
    () => host.registerApp({ appId: 'bad-slot', slot: 'evil.slot', handlers: {} }),
    err => err.code === 'MCP_APP_INVALID_APP'
  );

  const reg = host.registerApp(diffApp.registrationSpec());
  assert.equal(reg.slot, 'inspector.panel');
  assert.equal(host.listApps().length, 1);
  assert.equal(host.listApps()[0].slot, 'inspector.panel');

  const view = host.openView({ appId: DIFF_REVIEW_APP_ID, botId: 'bot-a' });
  assert.equal(view.slot, 'inspector.panel');
  assert.equal(view.protocolVersion, MCP_APP_PROTOCOL_VERSION);
  assert.equal('cspNonce' in view, false);

  const initRes = await host.handleRpc(view.viewId, {
    method: 'ui/initialize',
    params: {
      protocolVersion: MCP_APP_PROTOCOL_VERSION,
      appInfo: { name: 'diff-review', version: '1.0' },
      appCapabilities: {},
    },
  });
  assert.equal(initRes.protocolVersion, MCP_APP_PROTOCOL_VERSION);
  assert.equal(initRes.hostContext.slot, 'inspector.panel');
  assert.equal(initRes.hostContext.botId, 'bot-a');

  // 200 GET with nonce CSP & nosniff
  const okRes = await host.handleUiRequest(new Request(view.uri, { method: 'GET' }));
  assert.equal(okRes.status, 200);
  const csp = okRes.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /script-src 'nonce-[A-Za-z0-9+/=]+'/);
  assert.doesNotMatch(csp, /frame-ancestors\s+'none'/i);
  assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(okRes.headers.get('cache-control'), 'no-store');
  const html = await okRes.text();
  const nonceMatch = /script-src 'nonce-([^']+)'/.exec(csp);
  assert.ok(nonceMatch);
  assert.match(html, new RegExp(`nonce="${nonceMatch[1].replace(/[+]/g, '\\+')}"`));

  // 405 Method Not Allowed on POST
  const postRes = await host.handleUiRequest(new Request(view.uri, { method: 'POST' }));
  assert.equal(postRes.status, 405);
  assert.equal(postRes.headers.get('x-content-type-options'), 'nosniff');

  // 404 on traversal / wrong host / invalid token / closed view
  const travRes = await host.handleUiRequest(new Request(`${MCP_APP_SCHEME}://${DIFF_REVIEW_APP_ID}/${view.token}/%2e%2e/secret`));
  assert.equal(travRes.status, 404);
  const wrongHostRes = await host.handleUiRequest(new Request(`${MCP_APP_SCHEME}://other-app/${view.token}/index.html`));
  assert.equal(wrongHostRes.status, 404);
  const badTokenRes = await host.handleUiRequest(new Request(`${MCP_APP_SCHEME}://${DIFF_REVIEW_APP_ID}/invalid-token/index.html`));
  assert.equal(badTokenRes.status, 404);

  host.closeView(view.viewId);
  const closedRes = await host.handleUiRequest(new Request(view.uri));
  assert.equal(closedRes.status, 404);

  // Unknown bot also fail-closed
  const view2 = host.openView({ appId: DIFF_REVIEW_APP_ID, botId: 'bot-a' });
  knownBots.delete('bot-a');
  const goneBotRes = await host.handleUiRequest(new Request(view2.uri));
  assert.equal(goneBotRes.status, 404);
  host.close();
});

test('builtin diff-review app redacts secrets and sanitizes CSP nonce safely', async () => {
  const diffApp = createBuiltinDiffReviewApp();
  const secretToken = 'sk-' + 'live1234567890abcdefghijklmnop';
  diffApp.recordSnapshot('bot-1', {
    engine: 'acp',
    files: [
      {
        path: 'src/secrets.js',
        status: 'modified',
        added: 1,
        deleted: 0,
        diff: `+++ b/src/secrets.js\n+const k = "${secretToken}";\n`,
      },
    ],
    stats: { filesChanged: 1, added: 1, deleted: 0, truncated: false },
  });

  const snap = diffApp.registrationSpec().handlers.toolsCall({ botId: 'bot-1', name: 'diff.get_latest' });
  assert.equal(snap.files.length, 1);
  assert.doesNotMatch(snap.files[0].diff, new RegExp(secretToken));
  assert.match(snap.files[0].diff, /\[REDACTED\]/);

  const html = buildDiffReviewHtml({ cspNonce: 'abc123+/"<script>' });
  const tagMatch = /<script\b[^>]*>/.exec(html);
  assert.ok(tagMatch);
  assert.equal(tagMatch[0], '<script nonce="abc123+/script">');
});

test('Real Chrome E2E: sandboxed inspector.panel + stage.surface UI slots, theme sync, live refresh, model context & teardown', async () => {
  const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  assert.equal(fs.existsSync(chromePath), true, 'Google Chrome binary is required for E2E');
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

  const diffApp = createBuiltinDiffReviewApp();
  const host = createMcpAppHost({ botExists: id => id === 'ui_bot' || id === 'ui_other' });
  host.registerApp(diffApp.registrationSpec());
  host.registerApp({
    appId: 'stage-demo',
    title: 'Stage Demo App',
    slot: 'stage.surface',
    visibility: ['app'],
    handlers: {
      toolsCall({ name }) {
        return { ok: true, echoed: name };
      },
      readUiResource({ cspNonce }) {
        return {
          contentType: 'text/html; charset=utf-8',
          html: `<!doctype html><html><body data-stage-ready="false"><div id="msg">stage-loading</div><script nonce="${cspNonce}">
window.addEventListener('message', function(ev) {
  if (ev.source === window.parent && ev.data && ev.data.id) {
    document.getElementById('msg').textContent = 'stage-ready:' + (ev.data.result?.hostContext?.slot || '');
    document.body.dataset.stageReady = 'true';
  }
});
window.parent.postMessage({ jsonrpc: '2.0', id: 's1', method: 'ui/initialize', params: { protocolVersion: '2026-01-26' } }, '*');
</script></body></html>`,
        };
      },
    },
  });

  // Loopback HTTP server translating /__mcp_ui__/<appId>/<path> -> host.handleUiRequest(ui://...)
  // and serving static renderer + ../src scripts so host frame-src 'self' allows the loopback slot URI
  const rendererRoot = path.resolve(ROOT, 'renderer');
  const srcRoot = path.resolve(ROOT, 'src');
  const MIME_BY_EXT = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.json': 'application/json; charset=utf-8',
    '.woff2': 'font/woff2',
  };
  const serveStaticUnder = (rootDir, relRaw, res) => {
    const rel = decodeURIComponent(relRaw);
    const resolved = path.resolve(rootDir, rel);
    if (resolved !== rootDir && !resolved.startsWith(rootDir + path.sep)) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, { 'content-type': MIME_BY_EXT[ext] || 'application/octet-stream' });
    res.end(fs.readFileSync(resolved));
  };
  const uiServer = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (reqUrl.pathname.startsWith('/renderer/')) {
        serveStaticUnder(rendererRoot, reqUrl.pathname.slice('/renderer/'.length) || 'index.html', res);
        return;
      }
      if (reqUrl.pathname.startsWith('/src/')) {
        serveStaticUnder(srcRoot, reqUrl.pathname.slice('/src/'.length), res);
        return;
      }
      if (!reqUrl.pathname.startsWith('/__mcp_ui__/')) {
        res.writeHead(404);
        res.end('Not Found');
        return;
      }
      const rest = reqUrl.pathname.slice('/__mcp_ui__/'.length);
      const slash = rest.indexOf('/');
      const appHost = slash >= 0 ? rest.slice(0, slash) : rest;
      const tail = slash >= 0 ? rest.slice(slash) : '/';
      const uiReq = new Request(`${MCP_APP_SCHEME}://${appHost}${tail}${reqUrl.search}`, { method: req.method });
      const uiRes = await host.handleUiRequest(uiReq);
      const headers = {};
      uiRes.headers.forEach((v, k) => { headers[k] = v; });
      const buf = Buffer.from(await uiRes.arrayBuffer());
      res.writeHead(uiRes.status, headers);
      res.end(req.method === 'HEAD' ? undefined : buf);
    } catch (err) {
      res.writeHead(500);
      res.end(String(err?.message || err));
    }
  });
  await new Promise(resolve => uiServer.listen(0, '127.0.0.1', resolve));
  const { port } = uiServer.address();
  const serverOrigin = `http://127.0.0.1:${port}`;
  const uiBaseUrl = `${serverOrigin}/__mcp_ui__/`;

  const browser = await chromium.launch({
    executablePath: chromePath,
    args: ['--disable-background-networking'],
  });
  const errors = [];
  const outbound = [];

  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 860 }, colorScheme: 'light' });
    await page.route(/^https?:/i, route => {
      const url = route.request().url();
      if (url.startsWith(`${serverOrigin}/`)) return route.continue();
      outbound.push(url);
      return route.abort();
    });

    await page.exposeFunction('__nodeMcpListApps', req => {
      const list = host.listApps();
      return req?.slot ? list.filter(a => a.slot === req.slot) : list;
    });
    await page.exposeFunction('__nodeMcpOpenView', req => {
      const view = host.openView(req);
      return {
        ...view,
        url: view.uri.replace(`${MCP_APP_SCHEME}://`, uiBaseUrl),
      };
    });
    await page.exposeFunction('__nodeMcpCloseView', req => host.closeView(req.viewId));
    await page.exposeFunction('__nodeMcpRpc', async req => {
      const result = await host.handleRpc(req.viewId, { method: req.method, params: req.params }, { caller: 'app' });
      return { result };
    });
    await page.exposeFunction('__nodeRecordFileDiff', (botId, content) => {
      diffApp.recordSnapshot(botId, content);
    });

    await page.addInitScript(() => {
      if (window.self !== window.top) return;
      let currentBridge;
      const aguiListeners = [];
      window.__slotsMock = {
        emitAgui(ev) {
          for (const listener of aguiListeners) listener(ev);
        },
      };
      Object.defineProperty(window, 'grokbot', {
        configurable: true,
        enumerable: true,
        get() { return currentBridge; },
        set(next) {
          currentBridge = next;
          if (next && typeof next === 'object') {
            next.onAguiEvent = cb => { aguiListeners.push(cb); };
            next.mcpAppListApps = req => window.__nodeMcpListApps(req || null);
            next.mcpAppOpenView = req => window.__nodeMcpOpenView(req);
            next.mcpAppCloseView = req => window.__nodeMcpCloseView(req);
            next.mcpAppRpc = req => window.__nodeMcpRpc(req);
          }
        },
      });
    });

    await seed(page, {
      root: ROOT,
      errors,
      language: 'zh-CN',
      initialMessages: [{ id: 'm1', role: 'user', text: '请重构 src/app.js 并新增工具模块' }],
    });
    // Subframes in Electron never receive preload's window.grokbot bridge; mirror that isolation in Playwright.
    await page.addInitScript(() => {
      if (window.self !== window.top) {
        try { delete window.grokbot; } catch (_) {}
      }
    });
    await page.goto(`${serverOrigin}/renderer/index.html`);
    await page.waitForSelector('#chat-input');

    const snap1 = {
      engine: 'codex-app-server',
      activityId: 'turn-file-diff',
      sourceType: 'turn/diff/updated',
      files: [
        {
          path: 'src/app.js',
          status: 'modified',
          added: 2,
          deleted: 1,
          diff: '--- a/src/app.js\n+++ b/src/app.js\n@@ -1,3 +1,4 @@\n const a = 1;\n-const b = 2;\n+const b = 20;\n+const c = 3;\n export { a, b };',
          truncated: false,
        },
        {
          path: 'src/helper.js',
          status: 'added',
          added: 3,
          deleted: 0,
          diff: '--- /dev/null\n+++ b/src/helper.js\n@@ -0,0 +1,3 @@\n+export function sum(x, y) {\n+  return x + y;\n+}',
          truncated: false,
        },
      ],
      stats: { filesChanged: 2, added: 5, deleted: 1, truncated: false },
    };

    await page.evaluate(async (payload) => {
      await window.__nodeRecordFileDiff('ui_bot', payload);
      window.__slotsMock.emitAgui({
        type: 'ACTIVITY_SNAPSHOT',
        streamId: 'stream-diff-1',
        botId: 'ui_bot',
        messageId: 'activity:turn-file-diff',
        activityType: 'file_diff',
        replace: true,
        content: payload,
      });
    }, snap1);

    const openBtn = page.locator('[data-mcp-open-diff-review="true"]');
    await openBtn.waitFor({ state: 'visible' });
    await openBtn.click();

    const inspectorIframe = page.locator('iframe[data-mcp-slot="inspector.panel"][data-mcp-app-id="diff-review"]');
    await inspectorIframe.waitFor({ state: 'visible' });
    const sandboxAttr = await inspectorIframe.getAttribute('sandbox');
    assert.equal(sandboxAttr, 'allow-scripts');
    assert.equal(await inspectorIframe.getAttribute('referrerpolicy'), 'no-referrer');
    const mountedViewId = await inspectorIframe.getAttribute('data-mcp-view-id');
    assert.ok(mountedViewId);

    const frameHandle = await inspectorIframe.elementHandle();
    const frame = await frameHandle.contentFrame();
    assert.ok(frame);
    await frame.waitForSelector('body[data-ready="true"]');

    // Strict opaque-origin isolation checks inside iframe
    const sandboxCheck = await frame.evaluate(() => {
      let parentDenied = false;
      try {
        void window.parent.grokbot;
      } catch (e) {
        parentDenied = e && (e.name === 'SecurityError' || /cross-origin|blocked/i.test(String(e.message)));
      }
      return {
        origin: window.origin,
        hasOwnGrokbot: typeof window.grokbot !== 'undefined',
        parentDenied,
        summaryText: document.getElementById('summary-stats')?.textContent || '',
        bodyText: document.body.textContent || '',
      };
    });
    assert.equal(sandboxCheck.origin, 'null');
    assert.equal(sandboxCheck.hasOwnGrokbot, false);
    assert.equal(sandboxCheck.parentDenied, true);
    assert.match(sandboxCheck.summaryText, /2 个文件/);
    assert.match(sandboxCheck.bodyText, /src\/app\.js/);
    assert.match(sandboxCheck.bodyText, /src\/helper\.js/);

    // Filter test
    await frame.fill('#filter-input', 'helper');
    const filteredCount = await frame.locator('.file-card').count();
    assert.equal(filteredCount, 1);
    await frame.fill('#filter-input', '');
    assert.equal(await frame.locator('.file-card').count(), 2);

    // Light mode screenshot evidence
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'diff-review-slot-light.png') });

    // Dark mode sync & screenshot evidence
    await page.emulateMedia({ colorScheme: 'dark' });
    await frame.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'diff-review-slot-dark.png') });

    // Live refresh via 2nd AG-UI file_diff snapshot
    const snap2 = {
      engine: 'codex-app-server',
      activityId: 'turn-file-diff',
      sourceType: 'turn/diff/updated',
      files: [
        {
          path: 'src/updated.js',
          status: 'added',
          added: 1,
          deleted: 0,
          diff: '--- /dev/null\n+++ b/src/updated.js\n@@ -0,0 +1,1 @@\n+export const v = 2;',
          truncated: false,
        },
      ],
      stats: { filesChanged: 1, added: 1, deleted: 0, truncated: false },
    };
    await page.evaluate(async (payload) => {
      await window.__nodeRecordFileDiff('ui_bot', payload);
      window.__slotsMock.emitAgui({
        type: 'ACTIVITY_SNAPSHOT',
        streamId: 'stream-diff-1',
        botId: 'ui_bot',
        messageId: 'activity:turn-file-diff',
        activityType: 'file_diff',
        replace: true,
        content: payload,
      });
    }, snap2);
    await frame.waitForFunction(() => (document.body.textContent || '').includes('src/updated.js'));

    // Update model context button test
    await frame.click('#sync-btn');
    await frame.waitForFunction(() => /已同步 1 个文件/.test(document.getElementById('status-bar')?.textContent || ''));
    const ctxMsg = host.buildModelContext('ui_bot');
    assert.ok(ctxMsg && typeof ctxMsg.text === 'string');
    assert.match(ctxMsg.text, /src\/updated\.js/);

    // Stage surface slot open + close test
    await page.evaluate(() => window.OpenBotMcpAppSlots.open({
      appId: 'stage-demo',
      slot: 'stage.surface',
      botId: 'ui_bot',
      title: 'Stage Demo',
    }));
    const stageIframe = page.locator('iframe[data-mcp-slot="stage.surface"][data-mcp-app-id="stage-demo"]');
    await stageIframe.waitFor({ state: 'visible' });
    const stageFrame = await (await stageIframe.elementHandle()).contentFrame();
    await stageFrame.waitForSelector('body[data-stage-ready="true"]');
    assert.equal(await stageFrame.locator('#msg').textContent(), 'stage-ready:stage.surface');
    await page.click('[data-mcp-slot-close="stage.surface"]');
    assert.equal(await page.locator('iframe[data-mcp-slot="stage.surface"]').count(), 0);

    // Closing right drawer tears down inspector.panel slot cleanly & closes view on host
    await page.click('#bot-pane-close');
    assert.equal(await page.locator('[data-mcp-slot-container="inspector.panel"]').count(), 0);
    assert.equal(await page.locator('iframe[data-mcp-slot="inspector.panel"]').count(), 0);
    assert.throws(() => host.getView(mountedViewId), err => err.code === 'MCP_APP_VIEW_NOT_FOUND');

    assert.deepEqual(errors, []);
    assert.deepEqual(outbound, []);
  } finally {
    await browser.close();
    uiServer.close();
    host.close();
  }
});
