'use strict';

const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const { SCHEMA, previewPackage, readPackageDocument } = require('./profile-package');

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const MAX_BYTES = 1536 * 1024;
const RECEIPT_MS = 10 * 60 * 1000;
const MAX_RECEIPTS = 16;
const invalid = () => fail('PROFILE_SHARE_INVALID');
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);

function fail(code) { throw Object.assign(new Error(code), { code }); }

function parseShareLink(base, value) {
  if (typeof value !== 'string' || value.length > 2048 || !base) invalid();
  const candidate = value.trim();
  const prefix = base + '/s/';
  if (!candidate.startsWith(prefix)) fail('PROFILE_SHARE_ORIGIN');
  const parts = candidate.slice(prefix.length).split('#token=');
  const [id, token] = parts;
  if (parts.length !== 2 || !matches(UUID, id) || !matches(TOKEN, token)) invalid();
  return { id, token };
}

function shareMetadata(share, id) {
  const summaryKeys = ['bots', 'workspaces', 'models', 'requirements', 'unboundRoles'];
  if (!share || !matches(UUID, share.id) || (id && share.id !== id) ||
      !Number.isSafeInteger(share.createdAt) || !Number.isSafeInteger(share.expiresAt) || share.expiresAt <= share.createdAt ||
      !share.summary || summaryKeys.some(key => !Number.isSafeInteger(share.summary[key]) || share.summary[key] < 0)) {
    fail('PROFILE_SHARE_INVALID_RESPONSE');
  }
  return { id: share.id, createdAt: share.createdAt, expiresAt: share.expiresAt,
    publisherName: typeof share.publisherName === 'string' ? share.publisherName.slice(0, 80) : 'Bot Studio',
    summary: Object.fromEntries(summaryKeys.map(key => [key, share.summary[key]])),
    ...(Array.isArray(share.botNames) ? { botNames: share.botNames.filter(v => typeof v === 'string').slice(0, 3).map(v => v.slice(0, 80)) } : {}),
    ...(Array.isArray(share.workspaceNames) ? { workspaceNames: share.workspaceNames.filter(v => typeof v === 'string').slice(0, 3).map(v => v.slice(0, 80)) } : {}) };
}

function createProfileShareDesktop({ getClient, project, importCurrent, importNew, readVaults, validateVaultName, assertOpen, now = Date.now }) {
  const attemptsKey = randomBytes(32);
  const receipts = new Map();

  async function read(client, key) {
    const result = await client.profileShare('read', key);
    const share = shareMetadata(result?.share, key.id);
    if (result.profilePackage?.schema !== SCHEMA) fail('PROFILE_SHARE_INVALID_RESPONSE');
    let packageValue;
    try { packageValue = readPackageDocument(result.profilePackage); }
    catch { fail('PROFILE_SHARE_INVALID_RESPONSE'); }
    return { share, packageValue, preview: previewPackage(packageValue) };
  }

  return async function profileShare(action, input = {}) {
    assertOpen();
    if (!input || Object.getPrototypeOf(input) !== Object.prototype) invalid();
    const client = getClient();
    switch (action) {
      case 'capability': {
        const result = await client.profileShare('capability');
        return { available: result.enabled, signedIn: result.signedIn };
      }
      case 'create': {
        const { selection, digest, days, attemptId } = input;
        if (!matches(DIGEST, digest) || !matches(UUID, attemptId) || ![1, 7, 30].includes(days)) invalid();
        const profilePackage = await project(selection, now());
        if (previewPackage(profilePackage).digest !== digest) fail('PROFILE_PREVIEW_STALE');
        if (Buffer.byteLength(JSON.stringify(profilePackage)) > MAX_BYTES) fail('PROFILE_SHARE_TOO_LARGE');
        const token = createHmac('sha256', attemptsKey).update(attemptId).digest('base64url');
        assertOpen();
        const result = await client.profileShare('create', { id: attemptId, token, days, profilePackage });
        return { share: shareMetadata(result?.share, attemptId), link: `${client.url}/s/${attemptId}#token=${token}` };
      }
      case 'list': {
        const result = await client.profileShare('list');
        if (!Array.isArray(result?.shares)) fail('PROFILE_SHARE_INVALID_RESPONSE');
        return { shares: result.shares.map(share => shareMetadata(share)) };
      }
      case 'revoke': {
        if (!matches(UUID, input.id)) invalid();
        const result = await client.profileShare('revoke', { id: input.id });
        if (result?.ok !== true) fail('PROFILE_SHARE_INVALID_RESPONSE');
        return {};
      }
      case 'preview': {
        const authority = client.profileShareUrl === undefined ? client.url : client.profileShareUrl;
        const key = parseShareLink(authority, input.link);
        const { share, packageValue, preview } = await read(client, key);
        assertOpen();
        for (const [id, receipt] of receipts) if (!receipt.busy && receipt.until <= now()) receipts.delete(id);
        if (receipts.size >= MAX_RECEIPTS) {
          const oldest = [...receipts.keys()].find(id => !receipts.get(id).busy);
          if (!oldest) fail('PROFILE_SHARE_BUSY');
          receipts.delete(oldest);
        }
        const receiptId = randomUUID();
        const profileSource = { shareId: share.id, publisherName: share.publisherName, authority };
        receipts.set(receiptId, { key, profileSource, digest: preview.digest, until: now() + RECEIPT_MS, busy: false });
        return { receiptId, ...preview, expiresAt: share.expiresAt, canCreateVault: readVaults().canCreate,
          publisherName: share.publisherName,
          botNames: packageValue.profile.bots.map(bot => bot.name), workspaceNames: packageValue.workspaces.map(space => space.name) };
      }
      case 'import': {
        if (!matches(UUID, input.receiptId)) invalid();
        const receipt = receipts.get(input.receiptId);
        if (!receipt || receipt.until <= now()) fail('PROFILE_SHARE_PREVIEW_EXPIRED');
        if (receipt.busy) fail('PROFILE_SHARE_BUSY');
        const createVault = input.vaultName !== undefined;
        const name = createVault ? validateVaultName(input.vaultName) : null;
        if (createVault && !readVaults().canCreate) fail('PROFILE_SHARE_VAULT_UNAVAILABLE');
        async function verify() {
          const latest = await read(client, receipt.key);
          if (latest.preview.digest !== receipt.digest || latest.share.publisherName !== receipt.profileSource.publisherName ||
              receipt.until <= now()) fail('PROFILE_SHARE_PREVIEW_EXPIRED');
          assertOpen();
          return latest.packageValue;
        }
        receipt.busy = true;
        try {
          const packageValue = await verify();
          const result = createVault ? await importNew(name, packageValue, receipt.profileSource, verify) : await importCurrent(packageValue, receipt.profileSource);
          if (result?.ok && !result.canceled) receipts.delete(input.receiptId);
          return result;
        } finally { receipt.busy = false; }
      }
      default: invalid();
    }
  };
}

module.exports = { createProfileShareDesktop };
