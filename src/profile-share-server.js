'use strict';

const { createHash } = require('node:crypto');
const { createHostedShareStore, shareId } = require('./hosted-share-store');
const { SCHEMA, readPackageDocument, previewPackage } = require('./profile-package');
const { redactSecrets } = require('./agent-memory-migration');
const { publicBrand, publicBrandCss } = require('./bot-studio-public-brand');

const PROFILE_SHARE_MAX_BYTES = 1536 * 1024;
const DEFAULT_PUBLISHER = 'Bot Studio 用户';
const LOCAL_PATH = /(?:\/(?:Users|Volumes|home|private\/var)\/|[A-Za-z]:\\(?:Users|Documents and Settings)\\)/i;

function hasPrivateText(value) {
  if (typeof value === 'string') return LOCAL_PATH.test(value) || redactSecrets(value).text !== value;
  return value !== null && typeof value === 'object' && Object.values(value).some(hasPrivateText);
}

function displayLabel(value, maxLength) {
  if (typeof value !== 'string') return '';
  const label = value.normalize('NFC').replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ').trim();
  if (hasPrivateText(label) || /\S+@\S+\.\S+/.test(label)) return '';
  return Array.from(label).slice(0, maxLength).join('');
}

function publisherLabel({ displayName, login }) {
  if (typeof displayName !== 'string' || displayName.trim().toLowerCase() === login?.trim().toLowerCase()) return DEFAULT_PUBLISHER;
  return displayLabel(displayName, 80) || DEFAULT_PUBLISHER;
}

function sampleNames(values, maxLength) {
  return values.slice(0, 3).map(item => displayLabel(item.name, maxLength)).filter(Boolean);
}

function projectMetadata(description, includeNames = false) {
  const { publisherName = DEFAULT_PUBLISHER, botNames = [], workspaceNames = [], ...summary } = description;
  return { publisherName, summary, ...(includeNames ? { botNames, workspaceNames } : {}) };
}

function createProfileShareStore(db, { now, fail }) {
  return createHostedShareStore(db, {
    now, fail, kind: 'profile', documentKey: 'profilePackage', schema: SCHEMA,
    parseDocument: readPackageDocument, documentError: 'invalid_profile_package', bytes: PROFILE_SHARE_MAX_BYTES,
    ownerBytes: 16 * 1024 * 1024, globalBytes: 256 * 1024 * 1024,
    validateText: portable => !hasPrivateText(portable), project: projectMetadata,
    retiredFields: ['publisherName', 'botNames', 'workspaceNames'],
    describe(portable, publisher = {}) {
      const { digest, summary } = previewPackage(portable);
      return { digest, summary: { ...summary, publisherName: publisherLabel(publisher),
        botNames: sampleNames(portable.profile.bots, 40), workspaceNames: sampleNames(portable.workspaces, 64) } };
    },
  });
}

const landingCss = `
  :root{color-scheme:light dark;font:16px/1.55 system-ui,sans-serif;--surface:#f7f8f5;--text:#242c26;--muted:#506056;--line:#c7d1c8;--field:#fff;--on-accent:#fff;--warning:#8e3f19}
  @media(prefers-color-scheme:dark){:root{--surface:#1a201c;--text:#edf3ee;--muted:#b6c6bb;--line:#495a50;--field:#222c25;--on-accent:#193124;--warning:#ffc39e}}
  ${publicBrandCss}
  body{margin:0;background:var(--surface);color:var(--text)}
  main{box-sizing:border-box;max-width:35rem;margin:auto;padding:clamp(1.5rem,7vw,4rem) clamp(1rem,5vw,2rem) max(2rem,env(safe-area-inset-bottom))}
  header{padding-bottom:1rem;border-bottom:1px solid var(--line)}
  h1{font-size:clamp(1.55rem,5vw,2rem);line-height:1.24;margin:1.3rem 0 .55rem;overflow-wrap:anywhere}
  p{margin:0;color:var(--muted)}
  #share-actions{margin-top:1.35rem}
  label{display:block;font-size:.86rem;font-weight:600;margin-bottom:.38rem}
  input{box-sizing:border-box;width:100%;min-height:2.75rem;color:var(--text);background:var(--field);font:inherit;padding:.52rem .72rem;border:1px solid var(--line);border-radius:.45rem}
  button{font:inherit;font-size:.92rem;font-weight:650;min-height:2.75rem;margin-top:.75rem;padding:.4rem .9rem;color:var(--on-accent);background:var(--bs-public-accent);border:0;border-radius:.45rem;cursor:pointer}
  @media(hover:hover){button:hover{filter:brightness(.93)}}
  button:focus-visible,input:focus-visible{outline:2px solid var(--bs-public-accent);outline-offset:3px}
  button[aria-disabled=true]{cursor:progress}
  output{display:block;font-size:.88rem;color:var(--bs-public-accent);overflow-wrap:anywhere}
  output:not(:empty){margin-top:.8rem}
  output[data-state=problem]{color:var(--warning)}
`;
const landingScript = String.raw`
  const status = document.getElementById('copy-status');
  const title = document.getElementById('profile-share-title');
  const guide = document.getElementById('profile-import-guide');
  const link = document.getElementById('share-link');
  const button = document.getElementById('copy-link');
  const actions = document.getElementById('share-actions');
  const initialTitle = title.textContent;
  const initialGuide = guide.textContent;
  let copying = false;
  function updateLink() {
    const valid = /^#token=[A-Za-z0-9_-]{43}$/.test(location.hash);
    link.value = valid ? location.origin + location.pathname + location.hash : '';
    actions.hidden = !valid;
    title.textContent = valid ? initialTitle : '分享链接不完整';
    guide.textContent = valid ? initialGuide : '请向分享者索取原始链接，再打开一次。';
    status.textContent = '';
    delete status.dataset.state;
  }
  async function copy() {
    if (copying || !link.value) return;
    const value = link.value;
    copying = true;
    button.setAttribute('aria-disabled', 'true');
    status.textContent = '正在复制链接…';
    delete status.dataset.state;
    try {
      await navigator.clipboard.writeText(value);
      if (link.value !== value) return;
      status.dataset.state = 'success';
      status.textContent = '链接已复制。打开 Bot Studio 后即可粘贴。';
    } catch {
      if (link.value !== value) return;
      link.focus();
      link.select();
      status.dataset.state = 'problem';
      status.textContent = '链接已选中，请手动复制。';
    } finally {
      copying = false;
      button.removeAttribute('aria-disabled');
    }
  }
  updateLink();
  addEventListener('hashchange', updateLink);
  if ('CommandEvent' in window) {
    document.addEventListener('command', event => {
      if (event.source === button && event.command === '--copy') copy();
    }, true);
  } else {
    button.addEventListener('click', copy);
  }
`;
const cspHash = value => `'sha256-${createHash('sha256').update(value).digest('base64')}'`;
const landingMarkup = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>分享的 Profile · Bot Studio</title><style>${landingCss}</style></head>
<body><main><header>${publicBrand}</header>
<h1 id="profile-share-title">分享的 Profile</h1>
<p id="profile-import-guide">复制链接，在 Bot Studio 的「导入 Profile」中粘贴，即可预览并选择要导入的内容。</p>
<div id="share-actions" hidden><label for="share-link">完整分享链接</label>
<input id="share-link" type="text" readonly spellcheck="false" autocomplete="off" aria-describedby="profile-import-guide">
<button id="copy-link" type="button" command="--copy" commandfor="share-link">复制链接</button></div>
<output id="copy-status" role="status" aria-atomic="true"></output>
<noscript><p>开启 JavaScript 后即可复制分享链接。</p></noscript></main><script>${landingScript}</script></body></html>`;

function serveProfileShareLanding(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(landingMarkup),
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow, noarchive', 'X-Frame-Options': 'DENY', 'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'none'; script-src ${cspHash(landingScript)}; style-src ${cspHash(landingCss)}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, Connection: 'close' });
  res.end(req.method === 'HEAD' ? undefined : landingMarkup);
}

module.exports = { PROFILE_SHARE_MAX_BYTES, createProfileShareStore, serveProfileShareLanding, shareId };
