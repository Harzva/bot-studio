'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { crc32, inflateRawSync } = require('node:zlib');
const { atomicWrite } = require('./unified-thread-store');

const ORIGIN = 'https://openknowledgebank.com';
const REGISTRY_URL = ORIGIN + '/registry/bundles.json';
const REPOSITORY = 'https://github.com/salian/openknowledgebank';
const REGISTRY_BYTES = 25 * 1024 * 1024;
const CATALOG_BYTES = 8 * 1024 * 1024;
const ZIP_BYTES = 4 * 1024 * 1024;
const FILE_BYTES = 256 * 1024;
const PACK_BYTES = 5 * 1024 * 1024;
const SNAPSHOT_BYTES = 32 * 1024 * 1024;
const FILE_LIMIT = 128;
const MAX_KNOWLEDGE_PACKS = 12;
const PAGE_SIZE = 24;
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const DIGEST = /^[a-f0-9]{64}$/;
const REPOSITORY_PATH = /^bundles\/[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;
const LICENSES = new Set(['CC-BY-4.0', 'CC0-1.0']);
const PUBLISHED = new Set(['beta', 'published', 'stable']);
const UTF8 = new TextDecoder('utf-8', { fatal: true });

function error(code, message) {
  return Object.assign(new Error(message), { code });
}

function validId(id) {
  return typeof id === 'string' && id.length <= 120 && ID.test(id);
}

function validVersion(version) {
  return typeof version === 'string' && version.length <= 60 && VERSION.test(version);
}

function text(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function packUrl(id) {
  return `${ORIGIN}/downloads/${id}.zip`;
}

function bundlePage(id) {
  return `${ORIGIN}/bundles/${id}`;
}

async function boundedGet(fetchImpl, url, limit, timeout) {
  const signal = AbortSignal.timeout(timeout);
  try {
    const response = await fetchImpl(url, { signal, redirect: 'error', credentials: 'omit' });
    const advertised = Number(response.headers?.get('content-length'));
    if (!response.ok || response.redirected || (response.url && response.url !== url) ||
        !response.body || advertised > limit) {
      await response.body?.cancel();
      throw error('KNOWLEDGE_MARKET_DOWNLOAD', 'The knowledge provider returned an unexpected response.');
    }
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > limit) throw error('KNOWLEDGE_MARKET_LIMIT', 'The knowledge provider response exceeded its size limit.');
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks, length);
    } finally {
      void reader.cancel().catch(() => {});
    }
  } catch (cause) {
    if (cause.code?.startsWith?.('KNOWLEDGE_MARKET_')) throw cause;
    throw error('KNOWLEDGE_MARKET_DOWNLOAD', 'Could not reach the knowledge provider.');
  }
}

function registryItems(data) {
  if (!Array.isArray(data?.bundles) || data.bundles.length > 5000) {
    throw error('KNOWLEDGE_MARKET_REGISTRY', 'The knowledge provider registry is invalid.');
  }
  const records = new Map();
  for (const raw of data.bundles) {
    if (!raw || !validId(raw.id) || !validVersion(raw.version) || !PUBLISHED.has(raw.status) ||
        !LICENSES.has(raw.license) || raw.download_url !== packUrl(raw.id) || records.has(raw.id)) continue;
    const title = text(raw.title, 200);
    if (!title) continue;
    const description = text(raw.description, 700);
    const repoPath = raw.repo === REPOSITORY && typeof raw.path === 'string' && REPOSITORY_PATH.test(raw.path) &&
      raw.path.length <= 250 && raw.source_url === `${REPOSITORY}/tree/main/${raw.path}` ? raw.path : '';
    const source = repoPath ? raw.source_url : bundlePage(raw.id);
    const item = { id: raw.id, title, version: raw.version, description, summary: description, source,
      category: text(raw.category, 100), license: raw.license, updated: text(raw.updated, 40), status: raw.status };
    const aliases = Array.isArray(raw.aliases) ? raw.aliases.slice(0, 15).map(alias => text(alias, 100)).filter(Boolean) : [];
    const terms = `${raw.id} ${title} ${description} ${item.category} ${aliases.join(' ')}`.toLowerCase();
    records.set(raw.id, { item, terms, repoPath, aliases });
  }
  if (data.bundles.length && !records.size) throw error('KNOWLEDGE_MARKET_REGISTRY', 'No eligible knowledge bundles were found.');
  return records;
}

function parseRegistry(bytes) {
  let data;
  try { data = JSON.parse(UTF8.decode(bytes)); }
  catch { throw error('KNOWLEDGE_MARKET_REGISTRY', 'The knowledge provider registry is invalid.'); }
  return registryItems(data);
}

function invalidArchive() {
  throw error('KNOWLEDGE_MARKET_ARCHIVE', 'The knowledge bundle archive is invalid or unsupported.');
}

function zipDirectory(bytes) {
  // Locate an exact, single-volume EOCD. The bounded format supports ordinary ZIP, not ZIP64.
  const floor = Math.max(0, bytes.length - 22 - 65535);
  for (let end = bytes.length - 22; end >= floor; end -= 1) {
    if (bytes.readUInt32LE(end) !== 0x06054b50 || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length) continue;
    const count = bytes.readUInt16LE(end + 10);
    const start = bytes.readUInt32LE(end + 16);
    if (bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6) || bytes.readUInt16LE(end + 8) !== count ||
        count < 1 || count > FILE_LIMIT || start + bytes.readUInt32LE(end + 12) !== end) invalidArchive();
    return { start, end, count };
  }
  invalidArchive();
}

function archivePath(name) {
  if (!name || name.length > 250 || /[\x00-\x1f\x7f\\:]/.test(name)) invalidArchive();
  const parts = name.replace(/\/$/, '').split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) invalidArchive();
  return parts;
}

function readZipMarkdown(bytes, id) {
  const { start, end, count } = zipDirectory(bytes);
  const documents = new Map();
  const names = new Set();
  const ranges = [];
  let total = 0;
  let offset = start;
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) invalidArchive();
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const checksum = bytes.readUInt32LE(offset + 16);
    const compressed = bytes.readUInt32LE(offset + 20);
    const size = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const nameStart = offset + 46;
    const next = nameStart + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
    const mode = bytes.readUInt32LE(offset + 38) >>> 28;
    const local = bytes.readUInt32LE(offset + 42);
    if ((flags & ~0x080e) || ![0, 8].includes(method) || bytes.readUInt16LE(offset + 34) ||
        next > end || !nameLength || ![0, 4, 8].includes(mode) || size > FILE_BYTES ||
        local + 30 > start || bytes.readUInt32LE(local) !== 0x04034b50 ||
        bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 8) !== method ||
        bytes.readUInt16LE(local + 26) !== nameLength) invalidArchive();
    const data = local + 30 + nameLength + bytes.readUInt16LE(local + 28);
    const dataEnd = data + compressed;
    const nameBytes = bytes.subarray(nameStart, nameStart + nameLength);
    if (dataEnd > start || !nameBytes.equals(bytes.subarray(local + 30, local + 30 + nameLength)) ||
        (!(flags & 8) && (bytes.readUInt32LE(local + 14) !== checksum ||
          bytes.readUInt32LE(local + 18) !== compressed || bytes.readUInt32LE(local + 22) !== size))) invalidArchive();
    ranges.push([local, dataEnd]);
    const name = UTF8.decode(nameBytes);
    const parts = archivePath(name);
    if (names.has(name.toLowerCase())) invalidArchive();
    names.add(name.toLowerCase());
    offset = next;
    total += size;
    if (total > PACK_BYTES) invalidArchive();
    if (name.endsWith('/')) {
      if (size || mode === 8) invalidArchive();
      continue;
    }
    if (mode === 4) invalidArchive();
    if (!name.toLowerCase().endsWith('.md') || !size) continue;
    const relative = (parts[0] === id && parts.length > 1 ? parts.slice(1) : parts).join('/');
    if (documents.has(relative.toLowerCase())) invalidArchive();
    const input = bytes.subarray(data, dataEnd);
    const decoded = method === 0 ? input : inflateRawSync(input, { maxOutputLength: size, info: true });
    const body = method === 0 ? decoded : decoded.buffer;
    if ((method === 8 && decoded.engine.bytesWritten !== compressed) || body.length !== size || crc32(body) !== checksum) invalidArchive();
    const markdown = UTF8.decode(body);
    if (markdown.includes('\0')) invalidArchive();
    documents.set(relative.toLowerCase(), { relative, markdown });
  }
  ranges.sort((left, right) => left[0] - right[0]);
  if (offset !== end || ranges.some(([position], index) => index && position < ranges[index - 1][1])) invalidArchive();
  return documents;
}

function splitFrontMatter(markdown) {
  const normalized = markdown.replace(/\r\n?/g, '\n');
  const block = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
  if (!block) return { metadata: {}, body: normalized.trim() };
  const metadata = Object.create(null);
  // Read the registry's simple top-level scalar values. Treat the rest as data.
  for (const match of block[1].matchAll(/^(title|okb_bundle_id|okb_bundle_version|license):[ \t]*(.+)$/gm)) {
    const key = match[1];
    if (Object.hasOwn(metadata, key)) invalidArchive();
    metadata[key] = match[2].trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  return { metadata, body: normalized.slice(block[0].length).trim() };
}

function normalizePack(bytes, record) {
  const { id, title, version, source, license } = record.item;
  try {
    const markdown = readZipMarkdown(bytes, id);
    const root = markdown.get('index.md');
    if (!root) invalidArchive();
    const { metadata } = splitFrontMatter(root.markdown);
    if (metadata.okb_bundle_id !== id || metadata.okb_bundle_version !== version || metadata.license !== license) {
      throw error('KNOWLEDGE_MARKET_VERSION', 'The knowledge bundle does not match its registry version and license. Refresh the catalog and try again.');
    }
    const documents = [];
    for (const { relative, markdown: content } of markdown.values()) {
      // Operational and evaluation folders are not part of the searchable knowledge.
      if (/(?:^|\/)(?:commands|skills|scripts|evaluations)(?:\/|$)|(?:^|\/)(?:agents|claude|skill|log)\.md$/i.test(relative)) continue;
      const { metadata: front, body } = splitFrontMatter(content);
      if (!body) continue;
      const heading = /^#{1,6}\s+(.+)$/m.exec(body)?.[1];
      const documentTitle = text(front.title || heading || relative, 200);
      const documentUrl = record.repoPath
        ? `${REPOSITORY}/blob/main/${record.repoPath}/${relative.split('/').map(encodeURIComponent).join('/')}` : source;
      documents.push({ title: documentTitle, body, source: documentUrl });
    }
    if (!documents.length) invalidArchive();
    return { ref: { id, title, version, digest: sha256(bytes), source, license }, documents };
  } catch (cause) {
    if (cause.code?.startsWith?.('KNOWLEDGE_MARKET_')) throw cause;
    invalidArchive();
  }
}

function validReference(ref) {
  return !!ref && validId(ref.id) && validVersion(ref.version) && typeof ref.digest === 'string' && DIGEST.test(ref.digest);
}

function isPrivate(stat) {
  return !(stat.mode & 0o077) && (!process.getuid || stat.uid === process.getuid());
}

function privateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || !isPrivate(stat)) {
    throw error('KNOWLEDGE_MARKET_STORAGE', 'The knowledge cache directory must be private.');
  }
}

function writeCatalog(directory, records) {
  const bundles = [...records.values()].map(({ item, repoPath, aliases }) => ({
    id: item.id, title: item.title, version: item.version, description: item.description,
    category: item.category, license: item.license, updated: item.updated, status: item.status, aliases,
    repo: repoPath ? REPOSITORY : '', path: repoPath, source_url: item.source, download_url: packUrl(item.id),
  }));
  const payload = JSON.stringify(bundles);
  if (Buffer.byteLength(payload) > CATALOG_BYTES - 120) return;
  try {
    privateDirectory(directory);
    atomicWrite(path.join(directory, 'catalog-v1.json'), { schema: 1, checksum: sha256(payload), bundles });
  } catch { /* Browse the verified in-memory catalog if the optional cache is unwritable. */ }
}

function readCatalog(directory) {
  const record = readPrivateJson(directory, 'catalog-v1.json', CATALOG_BYTES);
  if (record?.schema !== 1 || !Array.isArray(record.bundles) || record.checksum !== sha256(JSON.stringify(record.bundles))) return null;
  try {
    const records = registryItems(record);
    return records.size === record.bundles.length ? records : null;
  } catch { return null; }
}

function publishSnapshot(directory, snapshot) {
  const destination = path.join(directory, snapshot.ref.digest + '.json');
  const temporary = path.join(directory, '.snapshot-' + randomUUID());
  const value = JSON.stringify(snapshot);
  const envelope = JSON.stringify({ schema: 1, checksum: sha256(value), snapshot });
  if (Buffer.byteLength(envelope) > SNAPSHOT_BYTES) invalidArchive();
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, envelope);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    // Publish only completed bytes and never overwrite an existing digest.
    try { fs.linkSync(temporary, destination); }
    catch (cause) { if (cause.code !== 'EEXIST') throw cause; }
  } finally { fs.unlinkSync(temporary); }
}

function readPrivateJson(directory, name, limit) {
  let fd;
  try {
    const directoryStat = fs.lstatSync(directory);
    if (!directoryStat.isDirectory() || !isPrivate(directoryStat)) return null;
    fd = fs.openSync(path.join(directory, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !isPrivate(stat) || stat.size < 1 || stat.size > limit) return null;
    const bytes = Buffer.allocUnsafe(stat.size);
    let count = 0;
    while (count < bytes.length) {
      const length = fs.readSync(fd, bytes, count, bytes.length - count, count);
      if (!length) return null;
      count += length;
    }
    return JSON.parse(UTF8.decode(bytes));
  } catch { return null; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function readSnapshot(directory, ref) {
  if (!validReference(ref)) return null;
  const envelope = readPrivateJson(directory, ref.digest + '.json', SNAPSHOT_BYTES);
  const snapshot = envelope?.snapshot;
  if (envelope?.schema !== 1 || !snapshot || envelope.checksum !== sha256(JSON.stringify(snapshot)) ||
      !validReference(snapshot.ref) || snapshot.ref.id !== ref.id || snapshot.ref.version !== ref.version ||
      snapshot.ref.digest !== ref.digest || !Array.isArray(snapshot.documents) || snapshot.documents.length > FILE_LIMIT) return null;
  return snapshot;
}

function queryTerms(query) {
  const value = text(query, 500).toLowerCase();
  const words = value.match(/[a-z0-9][a-z0-9_-]+|\p{Script=Han}+/gu) || [];
  const terms = words.flatMap(word => {
    if (!/^\p{Script=Han}/u.test(word)) return [word];
    const characters = Array.from(word);
    return characters.length < 3 ? [word] : characters.slice(1).map((character, i) => characters[i] + character);
  });
  return [...new Set(terms)].slice(0, 32);
}

function draftHit(doc, ref, terms) {
  const title = doc.title.toLowerCase();
  const body = doc.body.toLowerCase();
  let bestPosition = 0;
  let bestWeight = 0;
  let score = 0;
  for (const term of terms) {
    if (title.includes(term)) score += 3;
    const position = body.indexOf(term);
    if (position >= 0) {
      score += 1;
      if (term.length > bestWeight || (term.length === bestWeight && position < bestPosition)) {
        bestPosition = position;
        bestWeight = term.length;
      }
    }
  }
  if (!score) return null;
  const start = Math.max(0, bestPosition - 170);
  const excerpt = doc.body.slice(start, start + 1200).trim();
  return { score, value: { id: ref.id, title: doc.title, body: (start ? '…' : '') + excerpt +
    (start + 1200 < doc.body.length ? '…' : ''), source: doc.source, version: ref.version, digest: ref.digest, license: ref.license } };
}

function createKnowledgeMarket({ directory, fetchImpl = globalThis.fetch } = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || typeof fetchImpl !== 'function') {
    throw new TypeError('A private absolute knowledge cache directory and fetch function are required.');
  }
  let registry = null;
  let loadingRegistry;
  const preparing = new Map();

  async function loadRegistry(refresh) {
    if (!refresh && (registry ||= readCatalog(directory))) return registry;
    if (loadingRegistry) return loadingRegistry;
    loadingRegistry = (async () => {
      registry = parseRegistry(await boundedGet(fetchImpl, REGISTRY_URL, REGISTRY_BYTES, 90_000));
      writeCatalog(directory, registry);
      return registry;
    })();
    try { return await loadingRegistry; }
    finally { loadingRegistry = undefined; }
  }

  async function list({ query, offset = 0, refresh = false } = {}) {
    const words = text(query, 200).toLowerCase().split(/\s+/).filter(Boolean);
    const records = await loadRegistry(refresh === true);
    const results = [...records.values()].filter(record => words.every(word => record.terms.includes(word)));
    const position = Number.isSafeInteger(offset) ? Math.min(Math.max(0, offset), results.length) : 0;
    const items = results.slice(position, position + PAGE_SIZE).map(record => ({ ...record.item }));
    const nextOffset = position + items.length;
    return { items, total: results.length, offset: position, nextOffset: nextOffset < results.length ? nextOffset : null };
  }

  function verify(ref) {
    return readSnapshot(directory, ref)?.ref || null;
  }

  async function prepare({ id, refresh = false } = {}) {
    if (!validId(id)) throw error('KNOWLEDGE_MARKET_ID', 'Invalid knowledge bundle ID.');
    const record = (await loadRegistry(refresh === true)).get(id);
    if (!record) throw error('KNOWLEDGE_MARKET_NOT_FOUND', 'The knowledge bundle is not available.');
    const key = id + '@' + record.item.version;
    if (!preparing.has(key)) {
      const pending = (async () => {
        const bytes = await boundedGet(fetchImpl, packUrl(id), ZIP_BYTES, 20_000);
        const snapshot = normalizePack(bytes, record);
        privateDirectory(directory);
        publishSnapshot(directory, snapshot);
        const ref = verify(snapshot.ref);
        if (!ref) throw error('KNOWLEDGE_MARKET_STORAGE', 'The saved knowledge bundle could not be verified.');
        return ref;
      })();
      preparing.set(key, pending);
    }
    try { return { ...await preparing.get(key) }; }
    finally { preparing.delete(key); }
  }

  function retrieve(refs, query) {
    if (!Array.isArray(refs) || !refs.length) return [];
    const terms = queryTerms(query);
    if (!terms.length) return [];
    const hits = [];
    const seen = new Set();
    for (const ref of refs.slice(0, MAX_KNOWLEDGE_PACKS)) {
      const pack = readSnapshot(directory, ref);
      if (!pack || seen.has(pack.ref.digest)) continue;
      seen.add(pack.ref.digest);
      for (const doc of pack.documents) {
        const match = draftHit(doc, pack.ref, terms);
        if (match) hits.push(match);
      }
    }
    return hits.sort((left, right) => right.score - left.score).slice(0, 6).map(hit => hit.value);
  }

  return { list, prepare, verify, retrieve };
}

module.exports = { createKnowledgeMarket, MAX_KNOWLEDGE_PACKS };
