'use strict';

const { createHash } = require('node:crypto');
const { createHostedShareStore, shareId } = require('./hosted-share-store');
const { SCHEMA, readPackageDocument, previewPackage } = require('./profile-package');
const { redactSecrets } = require('./agent-memory-migration');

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
  :root{color-scheme:light dark;font:15px/1.55 system-ui,sans-serif;--surface:#f7f8fa;--text:#222630;--muted:#535c6b;--line:#d5d9e1;--field:#fff;--accent:#225ac8;--on-accent:#fff}
  @media(prefers-color-scheme:dark){:root{--surface:#17191d;--text:#edf0f5;--muted:#b2bac7;--line:#434a56;--field:#20242b;--accent:#a9c5ff;--on-accent:#132449}}
  body{margin:0;background:var(--surface);color:var(--text)}
  main{max-width:30rem;margin:clamp(2rem,12vh,8rem) auto;padding:1.5rem}
  h1{font-size:1.65rem;line-height:1.25;margin:0 0 .65rem}
  p{margin:0 0 1.45rem;color:var(--muted)}
  label{display:block;font-size:.85rem;font-weight:550;margin-bottom:.35rem}
  input{box-sizing:border-box;width:100%;color:var(--text);background:var(--field);font:inherit;padding:.55rem .65rem;border:1px solid var(--line);border-radius:6px}
  button{font:inherit;font-size:.93rem;font-weight:600;min-block-size:2.3rem;margin:.85rem 0 .45rem;padding:.35rem .85rem;color:var(--on-accent);background:var(--accent);border:0;border-radius:6px;cursor:pointer}
  button:hover{filter:brightness(.92)}
  button:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
  output{display:block;min-height:1.5em;font-size:.85rem;color:var(--muted)}
`;
const landingScript = String.raw`
  const status = document.getElementById('copy-status');
  const link = document.getElementById('share-link');
  const button = document.getElementById('copy-link');
  if (/^#token=[A-Za-z0-9_-]{43}$/.test(location.hash)) {
    link.value = location.href;
    document.getElementById('share-actions').hidden = false;
  } else {
    status.textContent = '请使用分享者发给你的完整链接。';
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(link.value);
      status.textContent = '已复制链接';
    } catch {
      link.select();
      status.textContent = '无法自动复制，请复制已选中的链接。';
    }
  }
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
<title>Bot Studio Profile</title><style>${landingCss}</style></head>
<body><main><h1>Bot Studio 配置分享</h1><p>复制完整链接，在 Bot Studio 的「导入 Profile」中粘贴并预览。</p>
<div id="share-actions" hidden><label for="share-link">分享链接</label>
<input id="share-link" type="text" readonly spellcheck="false" autocomplete="off">
<button id="copy-link" type="button" command="--copy" commandfor="share-link">复制链接</button></div>
<output id="copy-status" role="status"></output></main><script>${landingScript}</script></body></html>`;

function serveProfileShareLanding(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(landingMarkup),
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow, noarchive', 'X-Frame-Options': 'DENY', 'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'none'; script-src ${cspHash(landingScript)}; style-src ${cspHash(landingCss)}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, Connection: 'close' });
  res.end(req.method === 'HEAD' ? undefined : landingMarkup);
}

module.exports = { PROFILE_SHARE_MAX_BYTES, createProfileShareStore, serveProfileShareLanding, shareId };
