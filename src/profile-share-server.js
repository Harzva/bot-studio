'use strict';

const { createHash, timingSafeEqual } = require('node:crypto');
const { SCHEMA, readPackageDocument, previewPackage } = require('./profile-package');
const { redactSecrets } = require('./agent-memory-migration');

const PROFILE_SHARE_MAX_BYTES = 1536 * 1024;
const MS_PER_DAY = 86_400_000;
const TOMBSTONE_MS = 30 * MS_PER_DAY;
const MAX_OWNER_SHARES = 30;
const MAX_OWNER_BYTES = 16 * 1024 * 1024;
const MAX_STORED_SHARES = 2048;
const MAX_STORED_BYTES = 256 * 1024 * 1024;
const DEFAULT_PUBLISHER = 'Bot Studio 用户';
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LOCAL_PATH = /(?:\/(?:Users|Volumes|home|private\/var)\/|[A-Za-z]:\\(?:Users|Documents and Settings)\\)/i;
const digestToken = token => createHash('sha256').update(token).digest('hex');
const compareHash = (left, right) => timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));

function shareId(value) {
  return typeof value === 'string' && UUID.test(value);
}

function shareToken(value) {
  return typeof value === 'string' && TOKEN.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value;
}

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

function metadata(row, includeNames = false) {
  const { publisherName = DEFAULT_PUBLISHER, botNames = [], workspaceNames = [], ...summary } = JSON.parse(row.summary);
  return { id: row.id, createdAt: row.created_at, expiresAt: row.expires_at, publisherName, summary,
    ...(includeNames ? { botNames, workspaceNames } : {}) };
}

function createProfileShareStore(db, { now, fail }) {
  // Additive tables keep the account DB readable by versions predating this feature.
  db.exec(`
    CREATE TABLE IF NOT EXISTS profile_shares (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts(id), token_digest TEXT NOT NULL,
      package_digest TEXT NOT NULL, days INTEGER NOT NULL CHECK (days IN (1, 7, 30)),
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER,
      summary TEXT NOT NULL, payload TEXT, payload_bytes INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS profile_shares_owner ON profile_shares(owner, expires_at);
    CREATE INDEX IF NOT EXISTS profile_shares_expiry ON profile_shares(expires_at);
  `);
  const find = db.prepare(`SELECT id, owner, token_digest, package_digest, days, created_at, expires_at, revoked_at,
    summary, payload IS NOT NULL AS has_payload FROM profile_shares WHERE id = ?`);
  const readPayload = db.prepare('SELECT payload FROM profile_shares WHERE id = ?');
  const ownerList = db.prepare(`SELECT id, created_at, expires_at, summary FROM profile_shares
    WHERE owner = ? AND expires_at > ? AND revoked_at IS NULL ORDER BY created_at DESC, id`);
  const ownerCapacity = db.prepare(`SELECT count(*) AS shares, coalesce(sum(payload_bytes), 0) AS bytes
    FROM profile_shares WHERE owner = ? AND expires_at > ? AND revoked_at IS NULL`);
  const globalCapacity = db.prepare(`SELECT count(*) AS shares, coalesce(sum(payload_bytes), 0) AS bytes FROM profile_shares`);
  const save = db.prepare(`INSERT INTO profile_shares
    (id, owner, token_digest, package_digest, days, created_at, expires_at, summary, payload, payload_bytes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const release = db.prepare(`UPDATE profile_shares SET payload = NULL, payload_bytes = 0,
    summary = json_remove(summary, '$.publisherName', '$.botNames', '$.workspaceNames')
    WHERE expires_at <= ? AND payload IS NOT NULL`);
  const discard = db.prepare('DELETE FROM profile_shares WHERE expires_at <= ?');
  const retire = db.prepare(`UPDATE profile_shares SET revoked_at = ?, payload = NULL, payload_bytes = 0,
    summary = json_remove(summary, '$.publisherName', '$.botNames', '$.workspaceNames')
    WHERE id = ? AND owner = ? AND revoked_at IS NULL`);

  function sweep(timestamp = now()) {
    release.run(timestamp);
    discard.run(timestamp - TOMBSTONE_MS);
  }

  function create(owner, { id, token, days, profilePackage }, publisher = {}) {
    if (!shareId(id) || !shareToken(token) || ![1, 7, 30].includes(days) || profilePackage?.schema !== SCHEMA) {
      fail(400, 'invalid_profile_share');
    }
    let portable;
    try { portable = readPackageDocument(profilePackage); }
    catch { fail(400, 'invalid_profile_package'); }
    const payload = JSON.stringify(portable);
    const size = Buffer.byteLength(payload);
    if (size > PROFILE_SHARE_MAX_BYTES) fail(413, 'profile_share_too_large');
    if (payload.includes(token) || hasPrivateText(portable)) fail(400, 'invalid_profile_package');
    const proof = digestToken(token);
    const { digest, summary } = previewPackage(portable);
    const timestamp = now();
    const prior = find.get(id);
    if (prior) {
      if (prior.owner !== owner || prior.days !== days || prior.package_digest !== digest || !compareHash(prior.token_digest, proof)) {
        fail(409, 'profile_share_conflict');
      }
      if (prior.expires_at <= timestamp || prior.revoked_at !== null || !prior.has_payload) fail(410, 'profile_share_unavailable');
      return { share: metadata(prior) };
    }
    sweep(timestamp);
    const mine = ownerCapacity.get(owner, timestamp);
    const total = globalCapacity.get();
    if (mine.shares >= MAX_OWNER_SHARES || mine.bytes + size > MAX_OWNER_BYTES ||
        total.shares >= MAX_STORED_SHARES || total.bytes + size > MAX_STORED_BYTES) fail(429, 'profile_share_quota');
    const expiresAt = timestamp + days * MS_PER_DAY;
    const publisherName = publisherLabel(publisher);
    const description = { ...summary, publisherName, botNames: sampleNames(portable.profile.bots, 40), workspaceNames: sampleNames(portable.workspaces, 64) };
    save.run(id, owner, proof, digest, days, timestamp, expiresAt, JSON.stringify(description), payload, size);
    return { share: { id, createdAt: timestamp, expiresAt, publisherName, summary } };
  }

  return {
    create, sweep,
    list: owner => ({ shares: ownerList.all(owner, now()).map(row => metadata(row, true)) }),
    read({ id, token }) {
      if (!shareId(id) || !shareToken(token)) fail(400, 'invalid_profile_share');
      const row = find.get(id);
      if (!row || !compareHash(row.token_digest, digestToken(token)) || row.expires_at <= now() ||
          row.revoked_at !== null || !row.has_payload) fail(404, 'profile_share_unavailable');
      return { share: metadata(row), profilePackage: JSON.parse(readPayload.get(id).payload) };
    },
    revoke(owner, { id }) {
      if (!shareId(id)) fail(400, 'invalid_profile_share');
      if (find.get(id)?.owner !== owner) fail(404, 'profile_share_unavailable');
      retire.run(now(), id, owner);
      return { ok: true };
    },
  };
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
