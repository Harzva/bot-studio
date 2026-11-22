'use strict';

// Desktop extension ABI. This module accepts data, never executable schema or
// renderer markup. The host owns identity, authorization and lifecycle.
const semver = require('semver');
const crypto = require('node:crypto');
const HOST_API_VERSION = '1.1.0';
const MANIFEST_SCHEMA = 'openbot.desktop-plugin/1';
const CATALOG_SCHEMA = 'openbot.desktop-plugin-catalog/1';
const ID = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_DATA_BYTES = 1024 * 1024;
const RENDERER_ASSET_CAPABILITY = 'desktop.renderer-assets.v1';
const RENDERER_ASSET_IDS = Object.freeze(['superterminal', 'desktop-capture', 'virtual-office']);
const RENDERER_ASSET_KEY = 'openbot-desktop-2026-10';
function fail(message, code = 'DESKTOP_PLUGIN_INVALID') { throw Object.assign(new Error(message), { code }); }
function plain(value, depth = 0) {
  if (depth > 24) fail('Plugin data is nested too deeply');
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || typeof value === 'number' && Number.isFinite(value)) return value;
  if (!value || typeof value !== 'object' || ![Object.prototype, Array.prototype, null].includes(Object.getPrototypeOf(value))) fail('Plugin data must be plain JSON');
  const keys = Reflect.ownKeys(value);
  if (keys.length > 2048) fail('Plugin data has too many fields');
  if (Array.isArray(value)) {
    if (keys.length !== value.length + 1) fail('Sparse or decorated plugin arrays are forbidden');
    return Array.from({ length: value.length }, (_, i) => {
      const d = Object.getOwnPropertyDescriptor(value, String(i));
      if (!d || !Object.hasOwn(d, 'value')) fail('Plugin getters are forbidden');
      return plain(d.value, depth + 1);
    });
  }
  const out = {};
  if (keys.some(key => typeof key !== 'string')) fail('Symbol plugin fields are forbidden');
  for (const key of keys.sort()) {
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || ['__proto__', 'prototype', 'constructor', 'toJSON'].includes(key) || !d || !Object.hasOwn(d, 'value')) fail('Unsafe plugin data field');
    out[key] = plain(d.value, depth + 1);
  }
  return out;
}
function canonical(value) {
  const text = JSON.stringify(plain(value));
  if (Buffer.byteLength(text) > MAX_DATA_BYTES) fail('Plugin data exceeds the size limit');
  return text;
}
const digest = value => crypto.createHash('sha256').update(canonical(value)).digest('hex');
function fields(value, allowed, required = allowed) {
  if (!value || Array.isArray(value) || typeof value !== 'object' || Object.keys(value).some(k => !allowed.includes(k)) || required.some(k => !Object.hasOwn(value, k))) fail('Unexpected or missing plugin fields');
  return value;
}
function text(value, max = 160) { if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value)) fail('Invalid plugin text'); return value; }
function id(value) { if (typeof value !== 'string' || value.length > 100 || !ID.test(value)) fail('Invalid plugin identifier'); return value; }
function list(value, max, validate) {
  if (!Array.isArray(value) || value.length > max) fail('Invalid plugin list');
  const items = value.map(validate);
  if (new Set(items.map(x => typeof x === 'object' ? x.id : x)).size !== items.length) fail('Duplicate plugin entries');
  return items;
}
function relative(value) {
  text(value, 240);
  if (value.startsWith('/') || value.includes('\\') || value.split('/').some(x => !x || ['.', '..', 'node_modules', '.git'].includes(x)) || value.includes(':')) fail('Plugin path must stay inside its bundle');
  return value;
}
function version(value) { if (typeof value !== 'string' || value.length > 64 || semver.valid(value) !== value) fail('An exact semantic plugin version is required'); return value; }
function schema(value, depth = 0) {
  if (depth > 8) fail('Plugin schema is nested too deeply');
  if (value?.anyOf !== undefined) {
    fields(value,['anyOf','description'],['anyOf']);
    if(!Array.isArray(value.anyOf)||value.anyOf.length<2||value.anyOf.length>4)fail('Invalid schema alternatives');
    if(value.description!==undefined)text(value.description,600);
    value.anyOf.forEach(child=>schema(child,depth+1));return value;
  }
  fields(value, ['type', 'description', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems'], ['type']);
  if (!['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'].includes(value.type)) fail('Unsupported plugin schema type');
  if (value.description !== undefined) text(value.description, 600);
  const allowed = { object: ['properties', 'required', 'additionalProperties'], array: ['items', 'minItems', 'maxItems'], string: ['minLength', 'maxLength'], number: ['minimum', 'maximum'], integer: ['minimum', 'maximum'], boolean: [], null: [] }[value.type];
  if (Object.keys(value).some(k => !['type', 'description', 'enum', ...allowed].includes(k))) fail('Schema keyword does not apply to this type');
  if (value.enum !== undefined && (!Array.isArray(value.enum) || !value.enum.length || value.enum.length > 64 || value.enum.some(v => v !== null && !['string', 'boolean', 'number'].includes(typeof v)))) fail('Invalid plugin schema enum');
  if (value.type === 'object') {
    if (value.additionalProperties !== false || !value.properties || Array.isArray(value.properties) || typeof value.properties !== 'object' || Object.keys(value.properties).length > 64) fail('Plugin object schemas must enumerate their fields');
    for (const [key, child] of Object.entries(value.properties)) { if (!/^[A-Za-z][A-Za-z0-9_-]{0,99}$/.test(key)) fail('Invalid schema property'); schema(child, depth + 1); }
    if (value.required !== undefined && (!Array.isArray(value.required) || new Set(value.required).size !== value.required.length || value.required.some(k => !Object.hasOwn(value.properties, k)))) fail('Invalid required schema fields');
  }
  if (value.type === 'array') { if (!value.items) fail('Array item schema is required'); schema(value.items, depth + 1); }
  for (const key of ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems']) if (value[key] !== undefined && (!Number.isFinite(value[key]) || !['minimum', 'maximum'].includes(key) && (!Number.isSafeInteger(value[key]) || value[key] < 0 || value[key] > 65536))) fail('Invalid schema limit');
  for (const [min, max] of [['minimum', 'maximum'], ['minLength', 'maxLength'], ['minItems', 'maxItems']]) if (value[min] !== undefined && value[max] !== undefined && value[min] > value[max]) fail('Inverted schema limits');
  return value;
}
function validateValue(spec, raw) {
  const value = plain(raw); canonical(value); schema(plain(spec));
  function visit(s, v) {
    if(s.anyOf){for(const child of s.anyOf){try{visit(child,v);return;}catch{}}fail('Value does not match a schema alternative');}
    if (s.enum && !s.enum.some(x => Object.is(x, v))) fail('Value is outside the declared enum');
    switch (s.type) {
      case 'object':
        if (!v || Array.isArray(v) || typeof v !== 'object' || Object.keys(v).some(k => !Object.hasOwn(s.properties, k)) || (s.required || []).some(k => !Object.hasOwn(v, k))) fail('Value does not match its object schema');
        for (const [k, x] of Object.entries(v)) visit(s.properties[k], x); break;
      case 'array':
        if (!Array.isArray(v) || v.length < (s.minItems || 0) || v.length > (s.maxItems ?? 2048)) fail('Value does not match its array schema');
        v.forEach(x => visit(s.items, x)); break;
      case 'string': if (typeof v !== 'string' || v.length < (s.minLength || 0) || v.length > (s.maxLength ?? 65536)) fail('Value does not match its string schema'); break;
      case 'number': case 'integer': if (typeof v !== 'number' || !Number.isFinite(v) || s.type === 'integer' && !Number.isSafeInteger(v) || v < (s.minimum ?? -Infinity) || v > (s.maximum ?? Infinity)) fail('Value does not match its number schema'); break;
      case 'boolean': if (typeof v !== 'boolean') fail('Value does not match its boolean schema'); break;
      case 'null': if (v !== null) fail('Value does not match its null schema'); break;
    }
  }
  visit(spec, value); return value;
}
function validateManifest(raw) {
  const m = plain(raw); canonical(m);
  const required = ['schema', 'id', 'name', 'version', 'hostApi', 'platforms', 'architectures', 'minimumOS', 'runtime', 'entry', 'dataVersion', 'capabilities', 'contributions', 'nativeHelpers'];
  fields(m, [...required, 'requiredHostCapabilities', 'rendererAssets'], required);
  if (m.schema !== MANIFEST_SCHEMA) fail('Unknown desktop plugin manifest');
  id(m.id); text(m.name); version(m.version);
  if (typeof m.hostApi !== 'string' || m.hostApi.length > 100 || !semver.validRange(m.hostApi) || m.hostApi === '*') fail('An explicit host API range is required');
  list(m.platforms, 3, x => { if (!['darwin', 'win32', 'linux'].includes(x)) fail('Invalid plugin platform'); return x; });
  list(m.architectures, 3, x => { if (!['arm64', 'x64'].includes(x)) fail('Invalid plugin architecture'); return x; });
  if (!m.platforms.length || !m.architectures.length) fail('Plugin target is missing');
  fields(m.minimumOS, m.platforms, []);
  for (const v of Object.values(m.minimumOS)) version(v);
  fields(m.runtime, ['kind', 'node', 'nativeAddons']);
  if (m.runtime.kind !== 'node-process' || m.runtime.nativeAddons !== false || typeof m.runtime.node !== 'string' || m.runtime.node.length > 100 || !semver.validRange(m.runtime.node) || m.runtime.node === '*') fail('Plugins require a compatible Node process without native addons');
  relative(m.entry); if (!/\.(?:c|m)?js$/.test(m.entry)) fail('Plugin entry must be built JavaScript');
  if (!Number.isSafeInteger(m.dataVersion) || m.dataVersion < 1) fail('Invalid plugin data version');
  list(m.capabilities, 64, id);
  // Optional for older plugins. Older strict hosts reject manifests containing
  // this field instead of accepting a plugin whose broker they do not provide.
  if (m.requiredHostCapabilities !== undefined) list(m.requiredHostCapabilities, 64, id);
  if (m.rendererAssets !== undefined) {
    if (!RENDERER_ASSET_IDS.includes(m.id) || !m.requiredHostCapabilities?.includes(RENDERER_ASSET_CAPABILITY)) {
      fail('Plugin cannot provide desktop renderer assets');
    }
    fields(m.rendererAssets, ['scripts', 'styles']);
    const assets = (items, extension) => list(items, 8, asset => {
      fields(asset, ['path', 'bytes', 'sha256']);
      if (typeof asset.path !== 'string' || !/^renderer\/[a-z0-9][a-z0-9._-]{0,94}$/.test(asset.path) ||
          !asset.path.endsWith(extension) || !Number.isSafeInteger(asset.bytes) || asset.bytes < 1 ||
          asset.bytes > 4 * 1024 * 1024 || !HASH.test(asset.sha256 || '')) fail('Invalid renderer asset pin');
      return asset.path;
    });
    const scripts = assets(m.rendererAssets.scripts, '.js');
    const styles = assets(m.rendererAssets.styles, '.css');
    if (!scripts.length && !styles.length) fail('A renderer asset manifest must contain assets');
  }
  fields(m.contributions, ['tools', 'actions', 'settings', 'panels']);
  const methods = new Set();
  for (const kind of ['tools', 'actions', 'settings', 'panels']) list(m.contributions[kind], 64, c => {
    fields(c, ['id', 'title', 'method', 'description', 'input', 'capabilities', 'visibility'], ['id', 'title', 'method', 'input', 'capabilities']);
    id(c.id); id(c.method); text(c.title); if (c.description !== undefined) text(c.description, 1200);
    if (c.visibility !== undefined) {
      if (!Array.isArray(c.visibility) || !c.visibility.length || c.visibility.length > 2 ||
          c.visibility.some(v => !['model', 'app'].includes(v)) || new Set(c.visibility).size !== c.visibility.length) {
        fail('Invalid contribution visibility');
      }
    }
    schema(c.input); if (c.input.type !== 'object') fail('Contribution input must be an object');
    list(c.capabilities, 64, x => { id(x); if (!m.capabilities.includes(x)) fail('Contribution uses an undeclared capability'); return x; });
    // One command identity across surfaces prevents ambiguous authorization.
    if (methods.has(c.id)) fail('Contribution identity is duplicated across surfaces'); methods.add(c.id);
    return c;
  });
  list(m.nativeHelpers, 32, h => {
    fields(h, ['id', 'path', 'sha256']); id(h.id); relative(h.path); if (!HASH.test(h.sha256)) fail('Invalid native helper pin'); return h;
  });
  if (new Set(m.nativeHelpers.map(h => h.path)).size !== m.nativeHelpers.length) fail('Duplicate native helper paths');
  return m;
}
function assertCompatible(manifest, host = {}) {
  const m = validateManifest(manifest);
  const current = { api: HOST_API_VERSION, platform: process.platform, arch: process.arch, node: process.versions.node, ...host };
  if ((m.requiredHostCapabilities || []).some(capability => !Array.isArray(current.capabilities) || !current.capabilities.includes(capability))) fail('Plugin requires capabilities unavailable on this desktop host', 'DESKTOP_PLUGIN_INCOMPATIBLE');
  if (!semver.satisfies(current.api, m.hostApi) || !m.platforms.includes(current.platform) || !m.architectures.includes(current.arch) || !semver.satisfies(current.node, m.runtime.node) ||
      m.minimumOS[current.platform] && (!semver.valid(current.osVersion) || semver.lt(current.osVersion, m.minimumOS[current.platform]))) fail('Plugin is incompatible with this desktop host', 'DESKTOP_PLUGIN_INCOMPATIBLE');
  return m;
}
function https(value) {
  if (typeof value !== 'string' || value.length > 2048) fail('Invalid plugin artifact URL');
  let u; try { u = new URL(value); } catch { fail('Invalid plugin artifact URL'); }
  if (u.protocol !== 'https:' || u.username || u.password || u.hash || u.port && u.port !== '443') fail('Plugin downloads require HTTPS without credentials');
  return u;
}
function validateRelease(raw) {
  const r = plain(raw); fields(r, ['manifest', 'packageName', 'artifact']); validateManifest(r.manifest);
  if (typeof r.packageName !== 'string' || r.packageName.length > 214 || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(r.packageName)) fail('Invalid plugin package name');
  fields(r.artifact, ['url', 'bytes', 'sha256', 'bundleSha256']); https(r.artifact.url);
  if (!Number.isSafeInteger(r.artifact.bytes) || r.artifact.bytes < 1 || r.artifact.bytes > 32 * 1024 * 1024 || !HASH.test(r.artifact.sha256) || !HASH.test(r.artifact.bundleSha256)) fail('Invalid pinned plugin artifact');
  return r;
}
function verifyCatalog(raw, { keys, checkpoint, now = Date.now() } = {}) {
  const e = plain(raw); canonical(e); fields(e, ['schema', 'keyId', 'payload', 'signature']);
  if (e.schema !== CATALOG_SCHEMA) fail('Unknown plugin catalog schema'); id(e.keyId);
  const trust = Array.isArray(keys) && keys.find(k => k.id === e.keyId);
  if (!trust || trust.revoked) fail('Plugin publisher is not trusted', 'DESKTOP_PLUGIN_UNTRUSTED');
  const p = e.payload; fields(p, ['publisher', 'channel', 'sequence', 'issuedAt', 'expiresAt', 'releases', 'minimumVersions', 'revocations']);
  if (!['stable', 'preview'].includes(p.channel) || !trust.channels?.includes(p.channel)) fail('Publisher channel is not trusted', 'DESKTOP_PLUGIN_UNTRUSTED');
  if (p.publisher !== trust.publisher || !Number.isSafeInteger(p.sequence) || p.sequence < 1 || !Number.isSafeInteger(p.issuedAt) || !Number.isSafeInteger(p.expiresAt) || p.issuedAt < 0 || p.expiresAt <= p.issuedAt || p.expiresAt - p.issuedAt > 31 * 86400_000) fail('Invalid catalog lifetime or publisher');
  if (!Number.isSafeInteger(now) || p.issuedAt > now + 300_000 || p.expiresAt <= now) fail('Plugin catalog is expired or from the future', 'DESKTOP_PLUGIN_CATALOG_EXPIRED');
  if (typeof e.signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(e.signature)) fail('Invalid catalog signature encoding');
  let key; try { key = crypto.createPublicKey(trust.publicKey); } catch { fail('Invalid publisher key', 'DESKTOP_PLUGIN_UNTRUSTED'); }
  if (key.asymmetricKeyType !== 'ed25519' || !crypto.verify(null, Buffer.from(canonical({ schema: e.schema, keyId: e.keyId, payload: p })), key, Buffer.from(e.signature, 'base64'))) fail('Plugin catalog signature does not match', 'DESKTOP_PLUGIN_SIGNATURE');
  const contentDigest = digest(p);
  if (checkpoint && (checkpoint.publisher !== p.publisher || checkpoint.channel !== p.channel || !Number.isSafeInteger(checkpoint.sequence) || !HASH.test(checkpoint.digest) || p.sequence < checkpoint.sequence || p.sequence === checkpoint.sequence && contentDigest !== checkpoint.digest)) fail('Plugin catalog rollback or equivocation refused', 'DESKTOP_PLUGIN_CATALOG_ROLLBACK');
  if (!Array.isArray(p.releases) || p.releases.length > 128) fail('Too many plugin releases');
  fields(p.minimumVersions, trust.pluginIds || [], []);
  for (const v of Object.values(p.minimumVersions)) version(v);
  if (!Array.isArray(p.revocations) || p.revocations.length > 256) fail('Invalid catalog revocations');
  for (const r of p.revocations) { fields(r, ['id', 'version', 'bundleSha256']); id(r.id); version(r.version); if (!trust.pluginIds?.includes(r.id) || !HASH.test(r.bundleSha256)) fail('Invalid revoked plugin release'); }
  const identities = new Set();
  for (const release of p.releases) {
    validateRelease(release); const m = release.manifest, k = m.id + '@' + m.version;
    if (identities.has(k)) fail('Duplicate plugin release'); identities.add(k);
    if (!trust.pluginIds?.includes(m.id) || !trust.artifactOrigins?.includes(https(release.artifact.url).origin)) fail('Publisher exceeded its trusted scope', 'DESKTOP_PLUGIN_UNTRUSTED');
    if (m.rendererAssets && (e.keyId !== RENDERER_ASSET_KEY || p.publisher !== 'openbot')) {
      fail('Renderer assets require the Bot Studio publisher', 'DESKTOP_PLUGIN_UNTRUSTED');
    }
    if (p.minimumVersions[m.id] && semver.lt(m.version, p.minimumVersions[m.id]) || p.revocations.some(r => r.id === m.id && r.version === m.version && r.bundleSha256 === release.artifact.bundleSha256)) fail('Catalog advertises a disallowed plugin release', 'DESKTOP_PLUGIN_REVOKED');
  }
  return { catalog: e, checkpoint: { publisher: p.publisher, channel: p.channel, sequence: p.sequence, digest: contentDigest }, releases: p.releases };
}
module.exports = { HOST_API_VERSION, MANIFEST_SCHEMA, CATALOG_SCHEMA, MAX_DATA_BYTES, RENDERER_ASSET_CAPABILITY, RENDERER_ASSET_IDS, RENDERER_ASSET_KEY, plain, canonical, digest, fields, relative, validateManifest, validateValue, validateRelease, assertCompatible, verifyCatalog };
