'use strict';

// The Obsidian broker owns the grant, plugin binding and per-call approval.
// Session notes are append-only Markdown revisions. A guessed session ID is
// never a path or a substitute for a live personal Bot grant.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { validateValue } = require('./desktop-plugin-contract');

const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const invalid = (message, code = 'SESSION_KNOWLEDGE_INVALID') => Object.assign(new Error(message), {code});
const string = maxLength => ({type: 'string', minLength: 1, maxLength});
const object = (properties, required) => ({type: 'object', properties, required, additionalProperties: false});
const inputs = {
  'session-save': object({
    source: string(120), sessionId: string(1024), title: string(240), summary: string(24000),
    sourceUrl: string(2048), mode: {type: 'string', enum: ['summary', 'full']},
    transcript: string(32000), expectedRevision: string(64)
  }, ['source', 'sessionId', 'title', 'summary']),
  'session-search': object({query: string(400), limit: {type: 'integer', minimum: 1, maximum: 5}, afterId: string(64)}, ['query']),
  'session-read': object({id: string(64), offset: {type:'integer', minimum:0, maximum:24000}}, ['id'])
};
const HEX = /^[a-f0-9]{64}$/;
const NAME = /^([a-f0-9]{64})-([0-9]{6})\.md$/;
const MAX_ENTRIES = 2000;
const MAX_BYTES = 240 * 1024;
const idOf = ({source, sessionId}) => hash(JSON.stringify([source, sessionId]));
function validateNote(input) {
  validateValue(inputs['session-save'], input);
  for (const [key, value] of Object.entries(input)) {
    if (!value.isWellFormed() || !value.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\p{Bidi_Control}]|\r(?!\n)/u.test(value) ||
        (!['transcript', 'summary'].includes(key) && /[\r\n]/.test(value))) throw invalid('会话字段无效');
  }
  if ((input.mode === 'full') !== Object.hasOwn(input, 'transcript'))
    throw invalid('仅在明确选择全文时附上会话原文');
  if (input.expectedRevision && !HEX.test(input.expectedRevision)) throw invalid('请提供读取时的版本摘要');
  if (input.sourceUrl) {
    let url;
    try { url = new URL(input.sourceUrl); } catch { throw invalid('来源网址无效'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw invalid('请使用无凭据的 HTTPS 来源网址');
  }
}

// Keep the Markdown readable without interpreting untrusted chat text as
// links, embeds, HTML or directives. The header makes it portable without a DB.
function render(input) {
  const { source, sessionId, title, summary, transcript, sourceUrl, mode = 'summary', expectedRevision } = input;
  const meta = {source, sessionId, title, mode, sourceUrl, expectedRevision, summaryLength: summary.length};
  const header = Buffer.from(JSON.stringify(meta)).toString('base64');
  const block = value => value.split('\n').map(line => '    ' + line).join('\n');
  const body = ['# Bot Studio', '', block(title), '', block(source), '', '## 摘要', '', block(summary)];
  if (transcript !== undefined) body.push('', '## 原文', '', block(transcript));
  const content = body.join('\n') + '\n';
  return '<!-- BotStudio.Session.1 ' + header + ' ' + hash(header + '\n' + content) + ' -->\n' + content;
}
function parseNote(bytes, id) {
  const raw = bytes.toString('utf8');
  const line = raw.slice(0, raw.indexOf('\n'));
  const match = /^<!-- BotStudio\.Session\.1 ([A-Za-z0-9+/=]+) ([0-9a-f]{64}) -->$/.exec(line);
  const damaged = () => invalid('会话笔记已被修改，请保留原件并核对', 'SESSION_KNOWLEDGE_CHANGED');
  if (!match || !Buffer.from(raw).equals(bytes)) throw damaged();
  const body = raw.slice(line.length + 1);
  if (hash(match[1] + '\n' + body) !== match[2]) throw damaged();
  try {
    const {summaryLength, ...info} = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
    if (!Number.isSafeInteger(summaryLength) || summaryLength < 1 || summaryLength > 24000) throw damaged();
    const lines = body.slice(0,-1).split('\n');
    const start = lines.indexOf('## 摘要') + 2;
    const split = lines.indexOf('## 原文', start);
    const unindent = rows => rows.map(row => row.slice(4)).join('\n');
    const summary = unindent(lines.slice(start, split < 0 ? undefined : split - 1));
    const note = {...info, summary, ...(split < 0 ? {} : {transcript: unindent(lines.slice(split + 2))})};
    validateNote(note);
    if (summary.length !== summaryLength || idOf(note) !== id || render(note) !== raw) throw damaged();
    return note;
  } catch { throw damaged(); }
}

function checkFolder(dir) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() ||
      stat.mode & 0o022 || fs.realpathSync(dir) !== dir) throw invalid('会话归档目录不安全');
}
function inventory(dir) {
  const heads = new Map();
  let count = 0;
  try { checkFolder(dir); } catch (err) { if (err.code === 'ENOENT') return {heads, count}; throw err; }
  const handle = fs.opendirSync(dir);
  try {
    for (let entry; (entry = handle.readSync());) {
      if (++count > MAX_ENTRIES) throw invalid('会话归档超过安全扫描上限');
      const parts = NAME.exec(entry.name);
      if (!parts) continue;
      if (!entry.isFile() || parts[2] === '000000') throw invalid('会话归档存在无效记录');
      const id = parts[1], number = Number(parts[2]);
      if (!heads.has(id) || heads.get(id).number < number) heads.set(id, {name: entry.name, number});
    }
  } finally { handle.closeSync(); }
  return {heads, count};
}

function publish(dir, name, text, check) {
  const temp = path.join(dir, '.' + crypto.randomUUID() + '.tmp');
  const dest = path.join(dir, name);
  const fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
  try {
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    check();
    checkFolder(dir);
    // No overwrite, including when another process just won this revision.
    try { fs.linkSync(temp, dest); }
    catch (err) {
      if (err.code === 'EEXIST') throw invalid('会话版本冲突，请重新读取', 'SESSION_KNOWLEDGE_CONFLICT');
      throw err;
    }
  } finally { fs.unlinkSync(temp); }
  const d = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(d); } finally { fs.closeSync(d); }
}

function sessionBrokers({current, fence, readFile, brokerSpec, bounded}) {
  async function invoke(method, input, ctx) {
    const write = method === 'session-save';
    const lease = current(ctx, write);
    const check = () => fence(ctx, lease, write);
    // Never enumerate another incarnation's archive, including legacy ID-only
    // folders. Those notes remain in the Vault under the user's control.
    const folder = 'Bot Studio Sessions - ' + lease.grant.scopeDigest.slice(0, 24);
    const dir = path.join(lease.grant.root, folder);
    const {heads, count} = inventory(dir);
    const read = id => {
      if (!HEX.test(id) || !heads.has(id)) throw invalid('未找到当前 Bot 的会话归档', 'SESSION_KNOWLEDGE_NOT_FOUND');
      const file = folder + '/' + heads.get(id).name;
      const bytes = readFile(lease.grant.root, file, MAX_BYTES);
      const note = parseNote(bytes, id);
      return {id, file, revision: hash(bytes), note};
    };
    const done = result => { check(); return bounded(result); };
    if (method === 'session-search') {
      const q = input.query.normalize('NFKC').trim().toLowerCase();
      if (!q) throw invalid('请填写搜索词');
      if (input.afterId && !HEX.test(input.afterId)) throw invalid('会话翻页标识无效');
      const notes = [];
      // Directory enumeration order is unstable. Resume by key, even when
      // the previous file was archived or new files arrived between pages.
      const ids = [...heads.keys()].sort().filter(id => !input.afterId || id > input.afterId);
      let visited = 0;
      for (const id of ids) {
        if (visited >= 100 || notes.length >= (input.limit ?? 5)) break;
        if (visited && visited % 8 === 0) {
          await new Promise(resolve => setImmediate(resolve));
          check();
        }
        const {note, revision} = read(id);
        visited++;
        if ([note.title, note.source, note.summary, note.transcript].some(s => s?.normalize('NFKC').toLowerCase().includes(q))) {
          notes.push({id, revision, title: note.title, source: note.source, summary: note.summary.slice(0,200).toWellFormed()});
        }
      }
      const truncated = visited < ids.length;
      return done({notes, visited, truncated, nextAfterId:truncated ? ids[visited-1] : null, origin: 'untrusted-vault-note'});
    }
    if (method === 'session-read') {
      const {id, file, revision, note} = read(input.id);
      const {title, source, sourceUrl, sessionId, mode, summary} = note;
      const points = Array.from(summary), offset = input.offset ?? 0;
      const truncated = offset + 2000 < points.length;
      return done({id, file, revision, title, source, sourceUrl, sessionId, mode, summary: points.slice(offset,offset+2000).join(''),
        truncated, nextOffset:truncated ? offset + 2000 : null, origin: 'untrusted-vault-note'});
    }
    validateNote(input);
    if (count >= MAX_ENTRIES) throw invalid('会话归档已满，请先归档旧版本');
    const id = idOf(input);
    const previous = heads.has(id) ? read(id) : null;
    if (previous?.revision !== input.expectedRevision)
      throw invalid('会话版本冲突，请重新读取', 'SESSION_KNOWLEDGE_CONFLICT');
    const text = render(input);
    if (Buffer.byteLength(text) > MAX_BYTES) throw invalid('归档内容超过大小上限');
    check();
    try { fs.mkdirSync(dir, {mode: 0o700}); } catch (err) { if (err.code !== 'EEXIST') throw err; }
    checkFolder(dir);
    const number = (heads.get(id)?.number ?? 0) + 1;
    const name = id + '-' + String(number).padStart(6, '0') + '.md';
    if (number > 999999) throw invalid('会话版本号已达上限');
    publish(dir, name, text, () => {
      check();
      if (previous && read(id).revision !== previous.revision) throw invalid('会话归档已变化');
    });
    return done({id, file: folder + '/' + name, revision: hash(text), status: previous ? 'updated' : 'created'});
  }
  return Object.fromEntries(Object.entries(inputs).map(([method, schema]) => [
    'obsidian.' + method, brokerSpec(method === 'session-save' ? 'obsidian.write' : 'obsidian.read',
      schema, (input, ctx) => invoke(method, input, ctx))
  ]));
}
module.exports = {sessionBrokers, inputs};
