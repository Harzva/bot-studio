'use strict';

const { createHash } = require('node:crypto');
const { createHostedShareStore } = require('./hosted-share-store');
const { SCHEMA, TRANSCRIPT_SHARE_MAX_BYTES, readTranscriptShareDocument, summarizeTranscript } = require('./transcript-share');

function createTranscriptShareStore(db, { now, fail }) {
  return createHostedShareStore(db, {
    now, fail, kind: 'transcript', documentKey: 'transcript', schema: SCHEMA,
    parseDocument: readTranscriptShareDocument, documentError: 'invalid_transcript', oversizeError: 'TRANSCRIPT_SHARE_TOO_LARGE',
    bytes: TRANSCRIPT_SHARE_MAX_BYTES,
    ownerBytes: 4 * 1024 * 1024, globalBytes: 128 * 1024 * 1024, retiredFields: ['botName'],
    describe(document) {
      return { digest: createHash('sha256').update(JSON.stringify(document)).digest('hex'), summary: summarizeTranscript(document) };
    },
    project: summary => ({ summary }),
  });
}

const landingCss = `
  :root{color-scheme:light dark;font:16px/1.65 system-ui,sans-serif;--surface:#f7f8fa;--paper:#fff;--text:#212632;--muted:#525c6a;--line:#e0e3e9;--personal:#e8effb;--personal-text:#294b85;--focus:#225ac8}
  @media(prefers-color-scheme:dark){:root{--surface:#181b21;--paper:#232730;--text:#f0f3fa;--muted:#bac3d2;--line:#3a414e;--personal:#283a58;--personal-text:#d2e0ff;--focus:#a8c5ff}}
  body{margin:0;background:var(--surface);color:var(--text)}
  main{box-sizing:border-box;max-width:48rem;margin:auto;padding:clamp(1.5rem,6vw,3.5rem) clamp(1rem,4vw,2.25rem) 3rem}
  header{padding-bottom:1.05rem;border-bottom:1px solid var(--line)}
  .brand,.meta,.speaker{font-size:.85rem;color:var(--muted)}
  .brand,.speaker{font-weight:650}
  h1{font-size:clamp(1.5rem,5vw,2.2rem);line-height:1.22;margin:.45rem 0;overflow-wrap:anywhere}
  p{margin:0}
  #load-status{margin:.85rem 0;color:var(--muted)}
  #transcript-messages{list-style:none;margin:1.15rem 0;padding:0;display:grid;gap:.65rem}
  .message{box-sizing:border-box;inline-size:fit-content;max-inline-size:min(100%,40rem);min-inline-size:0;padding:.7rem .9rem;border:1px solid var(--line);border-radius:8px;background:var(--paper)}
  .message[data-role=user]{justify-self:end;background:var(--personal);border-color:transparent}
  .message[data-role=user] .speaker{color:var(--personal-text)}
  .speaker,.message-text{overflow-wrap:anywhere}
  .message-text{margin-top:.25rem;white-space:pre-wrap;unicode-bidi:plaintext}
  [hidden]{display:none!important}
`;

const landingScript = String.raw`
  const title = document.getElementById('transcript-title');
  const status = document.getElementById('load-status');
  const list = document.getElementById('transcript-messages');
  const expiry = document.getElementById('transcript-expiry');
  const date = document.getElementById('transcript-date');
  const route = /^(.*)\/t\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(location.pathname);
  const fragment = /^#token=([A-Za-z0-9_-]{43})$/.exec(location.hash);
  async function load() {
    list.replaceChildren();
    expiry.hidden = true;
    title.textContent = '分享的对话';
    if (!route || !fragment) {
      status.textContent = '请使用分享者发送的完整链接。';
      return;
    }
    status.textContent = '正在读取对话…';
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(route[1] + '/v1/transcript/shares/read', { method: 'POST',
        mode: 'same-origin', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: route[2], token: fragment[1] }) });
      if (response.status === 404) {
        status.textContent = '分享链接已过期、撤销或无法使用。';
        return;
      }
      if (!response.ok) throw Error('Share request failed');
      const result = await response.json();
      const transcript = result.transcript;
      if (!transcript || transcript.schema !== 'botstudio.transcript-share/1' || typeof transcript.botName !== 'string' ||
          !Array.isArray(transcript.messages) || !Number.isSafeInteger(result.share?.expiresAt)) throw Error('Share response invalid');
      const messages = document.createDocumentFragment();
      for (const message of transcript.messages) {
        if (!message || (message.role !== 'user' && message.role !== 'bot') || typeof message.text !== 'string') throw Error('Share response invalid');
        const item = document.createElement('li');
        const speaker = document.createElement('p');
        const text = document.createElement('p');
        item.className = 'message';
        item.dataset.role = message.role;
        speaker.className = 'speaker';
        speaker.textContent = message.role === 'user' ? '用户' : transcript.botName;
        text.className = 'message-text';
        text.textContent = message.text;
        item.append(speaker, text);
        messages.append(item);
      }
      const deadline = new Date(result.share.expiresAt);
      date.dateTime = deadline.toISOString();
      date.textContent = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(deadline);
      title.textContent = transcript.botName;
      list.append(messages);
      expiry.hidden = false;
      status.textContent = transcript.messages.length + ' 条发言';
    } catch {
      status.textContent = '暂时无法读取对话，请重新打开链接。';
    } finally {
      clearTimeout(timeout);
    }
  }
  addEventListener('pageshow', event => { if (event.persisted) load(); });
  load();
`;

const cspHash = value => `'sha256-${createHash('sha256').update(value).digest('base64')}'`;
const landingMarkup = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>分享的对话 · Bot Studio</title><style>${landingCss}</style></head>
<body><main><header><p class="brand">Bot Studio</p><h1 id="transcript-title">分享的对话</h1>
<p id="transcript-expiry" class="meta" hidden>链接有效至 <time id="transcript-date"></time></p></header>
<p id="load-status" role="status" aria-atomic="true">正在读取对话…</p>
<ol id="transcript-messages" aria-label="对话发言"></ol></main><script>${landingScript}</script></body></html>`;
const landingPolicy = `default-src 'none'; script-src ${cspHash(landingScript)}; style-src ${cspHash(landingCss)}; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;

function serveTranscriptShareLanding(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(landingMarkup),
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow, noarchive', 'X-Frame-Options': 'DENY', 'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': landingPolicy, Connection: 'close' });
  res.end(req.method === 'HEAD' ? undefined : landingMarkup);
}

module.exports = { TRANSCRIPT_SHARE_MAX_BYTES, createTranscriptShareStore, serveTranscriptShareLanding };
