'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const { constants } = fsSync;
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { crc32, inflateRawSync } = require('node:zlib');
const { extractPdfText } = require('./browser-ocr');
const { extractOfficeText, isOfficePart } = require('./knowledge-office-parts');
const { looksLikeSecretValue } = require('./protocol-sanitizer');

const KNOWLEDGE_IMPORT_EXTENSIONS = Object.freeze(['md', 'markdown', 'txt', 'csv', 'tsv', 'pdf', 'docx', 'xlsx', 'pptx']);
const MAX_FILES = 80;
const MAX_ENTRIES = 1500;
const MAX_DEPTH = 12;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_PDF_BYTES = 16 * 1024 * 1024;
const MAX_OFFICE_FILE_BYTES = 12 * 1024 * 1024;
const MAX_OFFICE_XML_BYTES = 8 * 1024 * 1024;
const MAX_XML_PART_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_DOCUMENTS = 240;
const MAX_CHUNK = 6000;
const MAX_FILE_CHUNKS = 16;
const MAX_SKIPPED = 120;
const MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_BATCH_MS = 45_000;
const SECRET_NAME = /(?:^|[._ -])(?:\.env|env|credentials?|secrets?|passwords?|passphrases?|private[-_ ]?key|api[-_ ]?keys?|access[-_ ]?tokens?|id[-_](?:rsa|ed25519|ecdsa))(?:[._ -]|$)|\.(?:p12|pfx|pem|key|kdbx)$/i;
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const KV_SECRET_RE = /(?:["']?(?:api[_-]?key|password|x-api-key|x-goog-api-key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|auth[_-]?token)["']?)\s*[:=]\s*(?!\[REDACTED(?:_KEY)?\]|\[redacted\]|["']\[REDACTED(?:_KEY)?\]["']|["']\[redacted\]["'])(?:"[^"\r\n]{6,}"|'[^'\r\n]{6,}'|[^\s"',;]{6,})/i;
const SKIP_DIR_NAMES = /^(?:node_modules|bower_components|vendor|dist|build|out|target|coverage|__pycache__|venv|bot-benchmark-tmp)$/i;

function hasSecretContent(value) {
  if (typeof value !== 'string' || !value) return false;
  return PRIVATE_KEY.test(value) || looksLikeSecretValue(value, { includeXApiKey: true }) || KV_SECRET_RE.test(value);
}

function isBlockedImportRoot(pathname) {
  if (typeof pathname !== 'string' || !pathname || !path.isAbsolute(pathname)) return true;
  const resolved = path.resolve(pathname);
  if (resolved === path.parse(resolved).root) return true;
  if (resolved === '/Volumes' || /^\/Volumes\/[^/]+$/.test(resolved)) return true;
  const homes = [];
  for (const candidate of [os.homedir(), process.env.HOME]) {
    if (typeof candidate === 'string' && path.isAbsolute(candidate)) {
      const r = path.resolve(candidate);
      if (!homes.includes(r)) homes.push(r);
      try {
        const real = fsSync.realpathSync(r);
        if (!homes.includes(real)) homes.push(real);
      } catch (_) {}
    }
  }
  if (homes.includes(resolved)) return true;
  const tmpResolved = path.resolve(os.tmpdir());
  let tmpReal = '';
  try { tmpReal = fsSync.realpathSync(tmpResolved); } catch (_) { tmpReal = ''; }
  const blockedExact = new Set([
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
    '/System',
    '/Library',
    '/Applications',
    tmpResolved,
    tmpReal,
    ...homes.map(h => path.join(h, 'Library'))
  ].filter(Boolean));
  if (blockedExact.has(resolved)) return true;
  const blockedPrefixes = [
    '/System' + path.sep,
    '/Library' + path.sep,
    '/private/tmp' + path.sep,
    ...homes.map(h => path.join(h, 'Library') + path.sep)
  ];
  if (tmpResolved !== '/tmp' && tmpReal !== '/tmp') {
    blockedPrefixes.push('/tmp' + path.sep);
  }
  if (blockedPrefixes.some(prefix => resolved.startsWith(prefix))) return true;
  if (process.platform === 'darwin' && /^\/Users\/[^/]+\/Library(?:\/|$)/.test(resolved)) {
    const insideTmp = resolved.startsWith(tmpResolved + path.sep) || (tmpReal && resolved.startsWith(tmpReal + path.sep));
    if (!insideTmp) return true;
  }
  if (/(?:^|\/)bot-benchmark-tmp(?:\/|$)/.test(resolved)) return true;
  return false;
}

function failed(code) {
  return Object.assign(new Error(code), { code });
}

function leafReason(name) {
  if (name.startsWith('.')) return 'hidden';
  if (SECRET_NAME.test(name)) return 'secret';
  return '';
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

async function readSelectedFile(filename, root, budget, signal) {
  if (!isInside(root, filename) || await fs.realpath(filename) !== filename) throw failed('symlink');
  const before = await fs.lstat(filename);
  if (before.isSymbolicLink()) throw failed('symlink');
  if (!before.isFile()) throw failed('not-file');
  if (before.size > budget) throw failed('size-limit');
  const file = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const opened = await file.stat();
    if (!opened.isFile() || !sameFile(before, opened) || await fs.realpath(filename) !== filename) throw failed('changed');
    if (opened.size > budget) throw failed('size-limit');
    const bytes = Buffer.alloc(opened.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat();
    if (offset !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs ||
        !sameFile(opened, await fs.lstat(filename)) || await fs.realpath(filename) !== filename) throw failed('changed');
    return bytes.subarray(0, offset);
  } finally { await file.close(); }
}

function decode(bytes) {
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  try {
    const result = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(result)) throw failed('encoding');
    return result;
  } catch { throw failed('encoding'); }
}

const PDF_TEXT = `
ObjC.import('Foundation');
ObjC.import('PDFKit');
const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const document = $.PDFDocument.alloc.initWithData(data);
const count = Number(document.pageCount || 0);
if (!count || count > 300 || document.isLocked) throw Error('PDF unavailable');
let length = 0;
for (let i = 0; i < count; i++) {
  const value = ObjC.unwrap(document.pageAtIndex(i).string);
  if (typeof value !== 'string' || !value.trim()) continue;
  length += value.length;
  if (length > 240000) throw Error('PDF text limit');
  $.NSFileHandle.fileHandleWithStandardOutput.writeData($(value + '\\n\\n').dataUsingEncoding($.NSUTF8StringEncoding));
}
`;

const DOCX_TEXT = `
ObjC.import('Foundation');
const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
const doc = $.NSXMLDocument.alloc.initWithDataOptionsError(data, $.NSXMLNodeLoadExternalEntitiesNever, null);
const word = ['http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'http://purl.oclc.org/ooxml/wordprocessingml/main'];
if (!word.includes(ObjC.unwrap(doc.rootElement.URI))) throw Error('Invalid Word document');
const paragraphs = doc.nodesForXPathError('//*[local-name()="p"]', null);
if (Number(paragraphs.count || 0) > 12000) throw Error('Paragraph count limit');
for (let i = 0; i < Number(paragraphs.count || 0); i++) {
  const line = paragraphs.objectAtIndex(i);
  if (!word.includes(ObjC.unwrap(line.URI))) continue;
  const nodes = line.nodesForXPathError('.//*[local-name()="t" or local-name()="tab" or local-name()="br"]', null);
  let value = '';
  for (let j = 0; j < Number(nodes.count || 0); j++) {
    const node = nodes.objectAtIndex(j);
    if (!word.includes(ObjC.unwrap(node.URI))) continue;
    const name = ObjC.unwrap(node.localName);
    if (name === 'tab') value += '\\t';
    else if (name === 'br') value += '\\n';
    else value += ObjC.unwrap(node.stringValue) || '';
  }
  if (value.trim()) $.NSFileHandle.fileHandleWithStandardOutput.writeData($(value + '\\n\\n').dataUsingEncoding($.NSUTF8StringEncoding));
}
`;

function nativeText(program, args, bytes, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }, stdio: ['pipe', 'pipe', 'ignore']
    });
    const chunks = [];
    let size = 0, error;
    const stop = reason => { error = failed(reason); child.kill('SIGKILL'); };
    const stopBatch = () => stop('selection-limit');
    signal.addEventListener('abort', stopBatch, { once: true });
    const timer = setTimeout(() => stop('parse-limit'), 6000);
    timer.unref();
    child.stdin.on('error', () => {});
    child.on('error', () => { error = failed('parse-failed'); });
    child.stdout.on('data', chunk => {
      if (error) return;
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) { stop('parse-limit'); return; }
      chunks.push(chunk);
    });
    child.once('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stopBatch);
      if (error || code !== 0) reject(error || failed('parse-failed'));
      else resolve(Buffer.concat(chunks, size));
    });
    child.stdin.end(bytes);
  });
}

function readOfficeParts(bytes, accepts) {
  let eocd = bytes.length - 22;
  const minimum = Math.max(0, eocd - 65535);
  while (eocd >= minimum && (bytes.readUInt32LE(eocd) !== 0x06054b50 ||
      eocd + 22 + bytes.readUInt16LE(eocd + 20) !== bytes.length)) eocd--;
  if (eocd < minimum) throw failed('parse-failed');
  const count = bytes.readUInt16LE(eocd + 10);
  const centralStart = bytes.readUInt32LE(eocd + 16);
  let at = centralStart;
  if (!count || count > 2048 || bytes.readUInt32LE(eocd + 4) ||
      bytes.readUInt16LE(eocd + 8) !== count || at + bytes.readUInt32LE(eocd + 12) !== eocd) throw failed('parse-failed');
  const parts = new Map();
  let expandedTotal = 0;
  for (let index = 0; index < count; index++) {
    if (at + 46 > eocd || bytes.readUInt32LE(at) !== 0x02014b50) throw failed('parse-failed');
    const length = bytes.readUInt16LE(at + 28);
    const next = at + 46 + length + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
    if (next > eocd) throw failed('parse-failed');
    const name = bytes.subarray(at + 46, at + 46 + length);
    const filename = name.toString('utf8');
    if (accepts(filename)) {
      const expanded = bytes.readUInt32LE(at + 24);
      expandedTotal += expanded;
      if (!expanded || expanded > MAX_XML_PART_BYTES || expandedTotal > MAX_OFFICE_XML_BYTES) throw failed('parse-limit');
      const flags = bytes.readUInt16LE(at + 8);
      const method = bytes.readUInt16LE(at + 10);
      const local = bytes.readUInt32LE(at + 42);
      if (parts.has(filename) || flags & ~0x080e || ![0, 8].includes(method) || local + 30 + length > centralStart ||
          bytes.readUInt32LE(local) !== 0x04034b50 || bytes.readUInt16LE(local + 6) !== flags ||
          bytes.readUInt16LE(local + 8) !== method || bytes.readUInt16LE(local + 26) !== length ||
          !name.equals(bytes.subarray(local + 30, local + 30 + length))) throw failed('parse-failed');
      const start = local + 30 + length + bytes.readUInt16LE(local + 28);
      const end = start + bytes.readUInt32LE(at + 20);
      if (start > centralStart || end > centralStart) throw failed('parse-failed');
      const payload = bytes.subarray(start, end);
      let document;
      try { document = method === 0 ? payload : inflateRawSync(payload, { maxOutputLength: expanded }); }
      catch { throw failed('parse-failed'); }
      if (document.length !== expanded || crc32(document) !== bytes.readUInt32LE(at + 16)) throw failed('parse-failed');
      const xml = decode(document);
      if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) throw failed('parse-failed');
      parts.set(filename, document);
    }
    at = next;
  }
  if (!parts.size || at !== eocd) throw failed('parse-failed');
  return parts;
}

async function extract(bytes, extension, signal) {
  if (extension === 'xlsx' || extension === 'pptx') {
    const parts = readOfficeParts(bytes, name => isOfficePart(name, extension));
    return extractOfficeText(parts, extension, { signal });
  }
  if (extension !== 'pdf' && extension !== 'docx') return decode(bytes);
  if (process.platform !== 'darwin') throw failed('unsupported');
  if (extension === 'pdf') {
    if (bytes.subarray(0, 5).toString('ascii') !== '%PDF-') throw failed('parse-failed');
    try {
      const { pages, limited } = await extractPdfText(bytes, { signal });
      signal.throwIfAborted();
      // Preserve the previous import identity for embedded PDF text, including
      // the readable pages of a previously imported mixed document.
      const embedded = pages.filter(page => !page.ocr && page.text.trim()).map(page => page.text).join('\n\n');
      const scanned = pages.filter(page => page.ocr && page.text.trim())
        .map(({ number, text }) => ({ label: 'p. ' + number, text }));
      if (!limited && !scanned.length) return embedded;
      return { sections: [{ text: embedded, legacyPdf: true }, ...scanned], limited };
    } catch (error) {
      if (error.code === 'OCR_UNAVAILABLE') {
        const text = decode(await nativeText('/usr/bin/osascript', ['-l', 'JavaScript', '-e', PDF_TEXT], bytes, signal));
        // The text-layer fallback cannot confirm extraction of scanned pages.
        return { text, complete: false };
      }
      throw failed(error.code === 'OCR_TIMEOUT' || error.code === 'OCR_BUSY' ? 'parse-limit' : 'parse-failed');
    }
  }
  const member = 'word/document.xml';
  return decode(await nativeText('/usr/bin/osascript', ['-l', 'JavaScript', '-e', DOCX_TEXT], readOfficeParts(bytes, name => name === member).get(member), signal));
}

function knowledgeChunks(text, limit) {
  let rest = text.replace(/\r\n?/g, '\n').trim();
  const chunks = [];
  while (rest.length && chunks.length <= limit) {
    let end = Math.min(rest.length, MAX_CHUNK);
    if (end < rest.length) {
      const paragraph = rest.lastIndexOf('\n\n', end);
      const line = rest.lastIndexOf('\n', end);
      const space = rest.lastIndexOf(' ', end);
      if (paragraph >= MAX_CHUNK / 2) end = paragraph;
      else if (line >= MAX_CHUNK / 2) end = line;
      else if (space >= MAX_CHUNK / 2) end = space;
      else if (/^[\uDC00-\uDFFF]$/.test(rest[end])) end--;
    }
    chunks.push(rest.slice(0, end).trimEnd());
    rest = rest.slice(end).trimStart();
  }
  if (chunks.length > limit) throw failed('chunk-limit');
  return chunks;
}

function documentSections(extracted, limit) {
  const text = typeof extracted === 'string' ? extracted : extracted.text;
  if (typeof text === 'string') {
    if (hasSecretContent(text)) throw failed('secret');
    return { chunks: knowledgeChunks(text, Math.min(limit, MAX_FILE_CHUNKS)).map(body => ({ body })), limited: false };
  }
  if (extracted.sections.some(section => hasSecretContent(section.text))) throw failed('secret');
  const chunks = [];
  let limited = extracted.limited;
  for (const { label, text, legacyPdf } of extracted.sections) {
    if (!text.trim()) continue;
    const remaining = limit - chunks.length;
    if (!remaining) { limited = true; break; }
    const location = String(label || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 80);
    try {
      const bodies = knowledgeChunks(text, legacyPdf ? Math.min(remaining, MAX_FILE_CHUNKS) : remaining);
      for (const [index, body] of bodies.entries()) {
        chunks.push({ body, location, legacyPdf,
          part: bodies.length > 1 ? (index + 1) + '/' + bodies.length : '' });
      }
    } catch (error) {
      if (error.code !== 'chunk-limit') throw error;
      limited = true;
    }
  }
  return { chunks, limited };
}

const SKIP_CODES = new Set(['unsupported', 'symlink', 'not-file', 'size-limit', 'changed', 'encoding',
  'parse-limit', 'parse-failed', 'chunk-limit', 'selection-limit', 'secret']);

async function collectKnowledgeDocuments({ selectedPaths, directory, trackSources = false }) {
  if (!Array.isArray(selectedPaths) || typeof directory !== 'boolean') throw new TypeError('Invalid import selection');
  const result = { documents: [], files: 0, skipped: [] };
  if (trackSources === true) result.sourceGroups = [];
  const controller = new AbortController();
  const { signal } = controller;
  const seen = new Set();
  let totalBytes = 0, inspected = 0, attempted = 0;
  const skip = (file, reason) => {
    if (signal.aborted) return;
    const row = { file: file.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 400), reason };
    if (result.skipped.length < MAX_SKIPPED) result.skipped.push(row);
    else if (reason === 'selection-limit') result.skipped[MAX_SKIPPED - 1] = row;
  };
  const canContinue = () => !signal.aborted && attempted < MAX_FILES && inspected < MAX_ENTRIES &&
    totalBytes < MAX_TOTAL_BYTES && result.documents.length < MAX_DOCUMENTS;

  async function importFile(filename, root, relative) {
    const extension = path.extname(relative).toLowerCase().slice(1);
    if (!KNOWLEDGE_IMPORT_EXTENSIONS.includes(extension)) return skip(relative, 'unsupported');
    if (seen.has(filename)) return;
    seen.add(filename);
    if (!canContinue()) return skip(relative, 'selection-limit');
    attempted++;
    try {
      const sizeLimit = extension === 'pdf' ? MAX_PDF_BYTES
        : ['docx', 'xlsx', 'pptx'].includes(extension) ? MAX_OFFICE_FILE_BYTES : MAX_FILE_BYTES;
      const bytes = await readSelectedFile(filename, root, Math.min(sizeLimit, MAX_TOTAL_BYTES - totalBytes), signal);
      signal.throwIfAborted();
      totalBytes += bytes.length;
      const extracted = await extract(bytes, extension, signal);
      signal.throwIfAborted();
      const { chunks, limited } = documentSections(extracted, MAX_DOCUMENTS - result.documents.length);
      if (limited) skip(relative, 'selection-limit');
      if (!chunks.length) {
        if (!limited) skip(relative, 'empty');
        return;
      }
      const name = path.basename(relative).replace(/[\x00-\x1f\x7f]/g, ' ').trim();
      const source = relative.split(path.sep).join('/').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 1000);
      const documents = chunks.map(({ body, location, part, legacyPdf }, index) => {
        const labels = location || legacyPdf ? [location, part].filter(Boolean)
          : chunks.length > 1 ? [(index + 1) + '/' + chunks.length] : [];
        const suffix = labels.length ? ' · ' + labels.join(' · ') : '';
        return { title: (name || 'Document').slice(0, 170 - suffix.length) + suffix, body, source: source + suffix };
      });
      if (result.sourceGroups) {
        const id = createHash('sha256').update('bot-knowledge-local-file-v1\0').update(filename).digest('hex');
        result.sourceGroups.push({ id, complete: !limited && extracted.complete !== false, documents, label: source.slice(0, 400) });
      }
      result.documents.push(...documents);
      result.files++;
    } catch (error) { skip(relative, SKIP_CODES.has(error.code) ? error.code : 'unreadable'); }
  }

  async function walk(root, folder, relative, depth) {
    if (!isInside(root, folder) || await fs.realpath(folder) !== folder) return skip(relative, 'symlink');
    signal.throwIfAborted();
    if (depth > MAX_DEPTH) return skip(relative, 'selection-limit');
    const handle = await fs.opendir(folder);
    for await (const item of handle) {
      if (!canContinue()) { skip(relative, 'selection-limit'); break; }
      inspected++;
      const name = path.join(relative, item.name);
      const location = path.join(folder, item.name);
      const reason = leafReason(item.name);
      if (reason) skip(name, reason);
      else if (item.isSymbolicLink()) skip(name, 'symlink');
      else if (item.isDirectory()) {
        if (SKIP_DIR_NAMES.test(item.name)) { skip(name, 'unsupported'); continue; }
        try { await walk(root, location, name, depth + 1); }
        catch (_) { skip(name, 'unreadable'); }
      } else if (item.isFile()) await importFile(location, root, name);
      else skip(name, 'not-file');
    }
  }

  async function collect() {
    for (const selected of selectedPaths.slice(0, MAX_FILES)) {
      if (typeof selected !== 'string' || !path.isAbsolute(selected) || selected.includes('\0')) continue;
      const name = path.basename(selected);
      if (!canContinue()) { skip(name, 'selection-limit'); break; }
      const reason = leafReason(name);
      if (reason) { skip(name, reason); continue; }
      try {
        const stat = await fs.lstat(selected);
        signal.throwIfAborted();
        if (stat.isSymbolicLink()) { skip(name, 'symlink'); continue; }
        if (directory ? !stat.isDirectory() : !stat.isFile()) { skip(name, 'not-file'); continue; }
        const pathname = await fs.realpath(selected);
        if (!sameFile(stat, await fs.lstat(pathname))) { skip(name, 'changed'); continue; }
        signal.throwIfAborted();
        if (directory) {
          if (isBlockedImportRoot(pathname)) { skip(name || '/', 'unsupported'); continue; }
          await walk(pathname, pathname, name, 0);
        } else await importFile(pathname, path.dirname(pathname), name);
      } catch (_) { skip(name, 'unreadable'); }
    }
    if (selectedPaths.length > MAX_FILES) skip('', 'selection-limit');
    return result;
  }

  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort(failed('selection-limit'));
      const receipt = { files: result.files, documents: [...result.documents], skipped: [
        ...result.skipped.slice(0, MAX_SKIPPED - 1), { file: '', reason: 'selection-limit' },
      ] };
      if (result.sourceGroups) receipt.sourceGroups = [...result.sourceGroups];
      resolve(receipt);
    }, MAX_BATCH_MS);
  });
  try { return await Promise.race([collect(), timeout]); }
  finally { clearTimeout(timer); }
}

module.exports = { collectKnowledgeDocuments, KNOWLEDGE_IMPORT_EXTENSIONS };
