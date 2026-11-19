'use strict';

const { createHash } = require('node:crypto');
const { publicBrand, publicBrandCss } = require('./bot-studio-public-brand');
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
  ${publicBrandCss}
  :root {
    color-scheme: light dark;
    font: 16px/1.6 system-ui, sans-serif;
    --transcript-canvas: #f5f6f1;
    --transcript-paper: #fff;
    --transcript-text: #202921;
    --transcript-muted: #536056;
    --transcript-line: #dce2d8;
    --transcript-green: #244d34;
    --transcript-bot-mark: #e4eddb;
    --transcript-user-mark: #eeefe9;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --transcript-canvas: #151a16;
      --transcript-paper: #1d241e;
      --transcript-text: #eff3eb;
      --transcript-muted: #b3c1b4;
      --transcript-line: #37443a;
      --transcript-green: #c1e5b5;
      --transcript-bot-mark: #2b4430;
      --transcript-user-mark: #303a31;
    }
  }
  body { margin: 0; background: var(--transcript-canvas); color: var(--transcript-text); }
  .transcript {
    box-sizing: border-box;
    max-inline-size: 45rem;
    margin: auto;
    padding: clamp(1rem, 4.4vw, 2.5rem) clamp(.9rem, 4.2vw, 2rem) 3rem;
  }
  .transcript-masthead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: .45rem 1rem;
    padding-block-end: .8rem;
    border-block-end: 1px solid var(--transcript-line);
  }
  .transcript-kind, .transcript-meta, .transcript-notice-help {
    color: var(--transcript-muted);
    font-size: .84rem;
  }
  .transcript h1 {
    margin: 1.25rem 0 .55rem;
    font-size: clamp(1.6rem, 5.5vw, 2.2rem);
    font-weight: 660;
    line-height: 1.24;
    overflow-wrap: anywhere;
  }
  .transcript p { margin: 0; }
  .transcript-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: .2rem 1.15rem;
  }
  .transcript-count { font-weight: 600; }
  .transcript-meta time { font-variant-numeric: tabular-nums; }
  .transcript-status {
    margin-block-start: 1.15rem;
    padding: 1rem 1.15rem;
    background: var(--transcript-paper);
    border: 1px solid var(--transcript-line);
    border-radius: 10px;
  }
  .transcript-notice-title { font-weight: 650; }
  .transcript-status .transcript-notice-help { margin-block-start: .25rem; }
  .transcript[data-phase=ready] .transcript-status {
    position: absolute;
    inline-size: 1px;
    block-size: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    margin: 0;
    padding: 0;
    white-space: nowrap;
    border: 0;
  }
  .transcript-retry {
    min-block-size: 2.75rem;
    margin-block-start: .65rem;
    padding: .4rem .85rem;
    color: var(--transcript-green);
    font: inherit;
    font-size: .9rem;
    background: transparent;
    border: 1px solid var(--transcript-line);
    border-radius: 6px;
    cursor: pointer;
  }
  .transcript-retry:hover { background: var(--transcript-bot-mark); }
  .transcript-retry:focus-visible, .transcript h1:focus-visible {
    outline: 2px solid var(--transcript-green);
    outline-offset: 3px;
  }
  #transcript-messages {
    list-style: none;
    margin: 1.2rem 0 0;
    padding: 0;
    background: var(--transcript-paper);
    border: 1px solid var(--transcript-line);
    border-radius: 12px;
  }
  .message {
    display: grid;
    grid-template-columns: 2rem minmax(0, 1fr);
    align-items: start;
    gap: .35rem .65rem;
    padding: clamp(.8rem, 3vw, 1.25rem);
  }
  .message + .message { border-block-start: 1px solid var(--transcript-line); }
  .speaker-mark {
    display: grid;
    place-items: center;
    inline-size: 2rem;
    block-size: 2rem;
    border-radius: 8px;
    background: var(--transcript-bot-mark);
    color: var(--transcript-green);
    font-size: .8rem;
    font-weight: 700;
  }
  .message[data-role=user] .speaker-mark {
    color: var(--transcript-muted);
    background: var(--transcript-user-mark);
  }
  .speaker {
    min-block-size: 2rem;
    display: flex;
    align-items: center;
    color: var(--transcript-green);
    font-size: .9rem;
    font-weight: 640;
  }
  .message[data-role=user] .speaker { color: var(--transcript-muted); }
  .speaker, .message-text { overflow-wrap: anywhere; }
  .message-text {
    grid-column: 2;
    white-space: pre-wrap;
    unicode-bidi: plaintext;
  }
  @media (max-width: 390px) {
    .message-text { grid-column: 1 / -1; }
  }
  [hidden] { display: none !important; }
`;

const landingScript = String.raw`
  const viewer = document.querySelector('.transcript');
  const title = document.getElementById('transcript-title');
  const statusTitle = document.getElementById('transcript-notice-title');
  const statusHelp = document.getElementById('transcript-notice-help');
  const retry = document.getElementById('transcript-retry');
  const list = document.getElementById('transcript-messages');
  const meta = document.getElementById('transcript-meta');
  const count = document.getElementById('transcript-count');
  const date = document.getElementById('transcript-date');
  const route = /^(.*)\/t\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(location.pathname);
  let currentRequest;

  function showStatus(phase, heading, help = '') {
    viewer.dataset.phase = phase;
    statusTitle.textContent = heading;
    statusHelp.textContent = help;
    statusHelp.hidden = !help;
    retry.hidden = phase !== 'network';
  }

  async function load() {
    currentRequest?.abort();
    currentRequest = undefined;
    list.replaceChildren();
    list.hidden = true;
    meta.hidden = true;
    title.textContent = '分享的对话';
    const fragment = /^#token=([A-Za-z0-9_-]{43})$/.exec(location.hash);
    if (!route || !fragment) {
      showStatus('incomplete', '分享链接不完整', '请从分享者发来的消息中重新打开完整链接。');
      return;
    }
    showStatus('loading', '正在读取对话…');
    const controller = new AbortController();
    currentRequest = controller;
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(route[1] + '/v1/transcript/shares/read', { method: 'POST',
        mode: 'same-origin', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: route[2], token: fragment[1] }) });
      if (currentRequest !== controller) return;
      if (response.status === 400) {
        showStatus('incomplete', '分享链接不完整', '请从分享者发来的消息中重新打开完整链接。');
        return;
      }
      if (response.status === 404) {
        showStatus('unavailable', '对话链接已失效', '链接可能已过期或被撤销。你可以请分享者发一条新链接。');
        return;
      }
      if (!response.ok) throw Error('Share request failed');
      const result = await response.json();
      if (currentRequest !== controller) return;
      const transcript = result.transcript;
      if (!transcript || transcript.schema !== 'botstudio.transcript-share/1' || typeof transcript.botName !== 'string' ||
          !Array.isArray(transcript.messages) || !Number.isSafeInteger(result.share?.expiresAt)) throw Error('Share response invalid');
      const messages = document.createDocumentFragment();
      for (const message of transcript.messages) {
        if (!message || (message.role !== 'user' && message.role !== 'bot') || typeof message.text !== 'string') throw Error('Share response invalid');
        const item = document.createElement('li');
        const mark = document.createElement('span');
        const speaker = document.createElement('p');
        const text = document.createElement('p');
        item.className = 'message';
        item.dataset.role = message.role;
        mark.className = 'speaker-mark';
        mark.setAttribute('aria-hidden', 'true');
        mark.textContent = message.role === 'user' ? '人' : 'B';
        speaker.className = 'speaker';
        speaker.textContent = message.role === 'user' ? '用户' : transcript.botName;
        text.className = 'message-text';
        text.textContent = message.text;
        item.append(mark, speaker, text);
        messages.append(item);
      }
      const deadline = new Date(result.share.expiresAt);
      date.dateTime = deadline.toISOString();
      date.textContent = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(deadline);
      const description = transcript.messages.length + ' 条发言';
      title.textContent = transcript.botName;
      list.append(messages);
      count.textContent = description;
      list.hidden = false;
      meta.hidden = false;
      showStatus('ready', '已打开对话，共 ' + description);
    } catch {
      if (currentRequest === controller) {
        showStatus('network', '暂时无法读取对话', '检查网络连接后，可以再试一次。');
      }
    } finally {
      clearTimeout(timeout);
      if (currentRequest === controller) currentRequest = undefined;
    }
  }

  retry.addEventListener('click', () => {
    title.focus();
    load();
  });
  addEventListener('pageshow', event => { if (event.persisted) load(); });
  addEventListener('hashchange', load);
  load();
`;

const cspHash = value => `'sha256-${createHash('sha256').update(value).digest('base64')}'`;
const landingMarkup = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>分享的对话 · Bot Studio</title><style>${landingCss}</style></head>
<body><main class="transcript" data-phase="loading"><header>
<div class="transcript-masthead">${publicBrand}<span class="transcript-kind">对话分享</span></div>
<h1 id="transcript-title" tabindex="-1">分享的对话</h1>
<div class="transcript-meta" id="transcript-meta" hidden><span id="transcript-count" class="transcript-count"></span>
<p id="transcript-expiry">链接有效至 <time id="transcript-date"></time></p></div></header>
<div class="transcript-status">
<div id="load-status" role="status" aria-atomic="true"><p id="transcript-notice-title" class="transcript-notice-title">正在读取对话…</p>
<p id="transcript-notice-help" class="transcript-notice-help" hidden></p></div>
<button type="button" id="transcript-retry" class="transcript-retry" hidden>重新读取</button>
<noscript><p class="transcript-notice-help">请启用 JavaScript 后重新打开对话。</p></noscript></div>
<ol id="transcript-messages" aria-label="对话发言" hidden></ol></main><script>${landingScript}</script></body></html>`;
const landingPolicy = `default-src 'none'; script-src ${cspHash(landingScript)}; style-src ${cspHash(landingCss)}; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;

function serveTranscriptShareLanding(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(landingMarkup),
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow, noarchive', 'X-Frame-Options': 'DENY', 'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': landingPolicy, Connection: 'close' });
  res.end(req.method === 'HEAD' ? undefined : landingMarkup);
}

module.exports = { TRANSCRIPT_SHARE_MAX_BYTES, createTranscriptShareStore, serveTranscriptShareLanding };
