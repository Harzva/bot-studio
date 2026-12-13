'use strict';

const { createHash, timingSafeEqual } = require('node:crypto');

const MS_PER_DAY = 86_400_000;
const TOMBSTONE_MS = 30 * MS_PER_DAY;
const MAX_OWNER_SHARES = 30;
const MAX_STORED_SHARES = 2048;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const tables = Object.freeze({ profile: 'profile_shares', transcript: 'transcript_shares' });
const digestToken = token => createHash('sha256').update(token).digest('hex');
const compareHash = (left, right) => timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));

function shareId(value) {
  return typeof value === 'string' && UUID.test(value);
}

function shareToken(value) {
  return typeof value === 'string' && TOKEN.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value;
}

function createHostedShareStore(db, { now, fail, kind, documentKey, schema, parseDocument, documentError,
  bytes, ownerBytes, globalBytes, oversizeError, validateText = () => true, describe, project, retiredFields }) {
  if (!Object.hasOwn(tables, kind)) throw new Error('Invalid hosted share kind');
  const table = tables[kind];
  const invalid = 'invalid_' + kind + '_share';
  const unavailable = kind + '_share_unavailable';
  const retiredValues = retiredFields.map(field => '$.' + field);
  const placeholders = retiredFields.map(() => '?').join(', ');
  // Additive tables keep the account DB readable by earlier releases.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${table} (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts(id), token_digest TEXT NOT NULL,
      package_digest TEXT NOT NULL, days INTEGER NOT NULL CHECK (days IN (1, 7, 30)),
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER,
      summary TEXT NOT NULL, payload TEXT, payload_bytes INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ${table}_owner ON ${table}(owner, expires_at);
    CREATE INDEX IF NOT EXISTS ${table}_expiry ON ${table}(expires_at);
  `);
  const find = db.prepare(`SELECT id, owner, token_digest, package_digest, days, created_at, expires_at, revoked_at,
    summary, payload IS NOT NULL AS has_payload FROM ${table} WHERE id = ?`);
  const readPayload = db.prepare(`SELECT payload FROM ${table} WHERE id = ?`);
  const ownerList = db.prepare(`SELECT id, created_at, expires_at, summary FROM ${table}
    WHERE owner = ? AND expires_at > ? AND revoked_at IS NULL ORDER BY created_at DESC, id`);
  const ownerCapacity = db.prepare(`SELECT count(*) AS shares, coalesce(sum(payload_bytes), 0) AS bytes
    FROM ${table} WHERE owner = ? AND expires_at > ? AND revoked_at IS NULL`);
  const globalCapacity = db.prepare(`SELECT count(*) AS shares, coalesce(sum(payload_bytes), 0) AS bytes FROM ${table}`);
  const save = db.prepare(`INSERT INTO ${table}
    (id, owner, token_digest, package_digest, days, created_at, expires_at, summary, payload, payload_bytes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const release = db.prepare(`UPDATE ${table} SET payload = NULL, payload_bytes = 0, summary = json_remove(summary, ${placeholders})
    WHERE expires_at <= ? AND payload IS NOT NULL`);
  const discard = db.prepare(`DELETE FROM ${table} WHERE expires_at <= ?`);
  const retire = db.prepare(`UPDATE ${table} SET revoked_at = ?, payload = NULL, payload_bytes = 0,
    summary = json_remove(summary, ${placeholders}) WHERE id = ? AND owner = ? AND revoked_at IS NULL`);

  function metadata(row, includeNames = false) {
    return { id: row.id, createdAt: row.created_at, expiresAt: row.expires_at, ...project(JSON.parse(row.summary), includeNames) };
  }

  function sweep(timestamp = now()) {
    release.run(...retiredValues, timestamp);
    discard.run(timestamp - TOMBSTONE_MS);
  }

  function create(owner, { id, token, days, [documentKey]: input }, publisher) {
    if (!shareId(id) || !shareToken(token) || ![1, 7, 30].includes(days) || input?.schema !== schema) fail(400, invalid);
    let document;
    try { document = parseDocument(input); }
    catch (error) {
      if (oversizeError && error?.code === oversizeError) fail(413, kind + '_share_too_large');
      fail(400, documentError);
    }
    const payload = JSON.stringify(document);
    const size = Buffer.byteLength(payload);
    if (size > bytes) fail(413, kind + '_share_too_large');
    if (payload.includes(token) || !validateText(document)) fail(400, documentError);
    const proof = digestToken(token);
    const { digest, summary } = describe(document, publisher);
    const timestamp = now();
    const prior = find.get(id);
    if (prior) {
      if (prior.owner !== owner || prior.days !== days || prior.package_digest !== digest || !compareHash(prior.token_digest, proof)) {
        fail(409, kind + '_share_conflict');
      }
      if (prior.expires_at <= timestamp || prior.revoked_at !== null || !prior.has_payload) fail(410, unavailable);
      return { share: metadata(prior) };
    }
    sweep(timestamp);
    const mine = ownerCapacity.get(owner, timestamp);
    const total = globalCapacity.get();
    if (mine.shares >= MAX_OWNER_SHARES || mine.bytes + size > ownerBytes ||
        total.shares >= MAX_STORED_SHARES || total.bytes + size > globalBytes) fail(429, kind + '_share_quota');
    const expiresAt = timestamp + days * MS_PER_DAY;
    const encodedSummary = JSON.stringify(summary);
    save.run(id, owner, proof, digest, days, timestamp, expiresAt, encodedSummary, payload, size);
    return { share: metadata({ id, created_at: timestamp, expires_at: expiresAt, summary: encodedSummary }) };
  }

  return {
    create, sweep,
    list: owner => ({ shares: ownerList.all(owner, now()).map(row => metadata(row, true)) }),
    read({ id, token }) {
      if (!shareId(id) || !shareToken(token)) fail(400, invalid);
      const row = find.get(id);
      if (!row || !compareHash(row.token_digest, digestToken(token)) || row.expires_at <= now() ||
          row.revoked_at !== null || !row.has_payload) fail(404, unavailable);
      return { share: metadata(row), [documentKey]: JSON.parse(readPayload.get(id).payload) };
    },
    revoke(owner, { id }) {
      if (!shareId(id)) fail(400, invalid);
      if (find.get(id)?.owner !== owner) fail(404, unavailable);
      retire.run(now(), ...retiredValues, id, owner);
      return { ok: true };
    },
  };
}

module.exports = { createHostedShareStore, shareId };
