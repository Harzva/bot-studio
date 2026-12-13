'use strict';

// Project Media used to persist routing preferences alongside a standalone
// workbench. Read its grouping data only. No URLs, commands, runtime paths,
// output destinations or grants are imported from the old descriptor.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const invalid = () => Object.assign(new Error('请核对工程素材工作台的 instance.json 配置。'),
  { code: 'PROJECT_MEDIA_INVALID_STATE' });
const unbound = () => Object.assign(new Error('素材来源不在当前工程已授权的目录内，或目录已变更。请检查文件授权。'),
  { code: 'PROJECT_MEDIA_SOURCE_UNBOUND' });
const defaultOrder = ['成片', '工程素材', '参考片'];
const defaultRules = [{ prefix: 'exports/', group: '成片' }, { prefix: 'references/', group: '参考片' }];

function readSettings(project) {
  const folder = path.join(project, '.project-media-workbench');
  const file = path.join(folder, 'instance.json');
  let fd;
  try {
    const meta = fs.lstatSync(folder);
    if (!meta.isDirectory() || meta.uid !== process.getuid() || meta.mode & 0o022 ||
        fs.realpathSync(folder) !== folder) throw invalid();
    const original = fs.lstatSync(file, { bigint: true });
    if (!original.isFile() || original.nlink !== 1n || original.uid !== BigInt(process.getuid()) ||
        original.mode & 0o022n || original.size > 256n * 1024n || fs.realpathSync(file) !== file) throw invalid();
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const same = stat => stat.isFile() && stat.ino === original.ino && stat.dev === original.dev &&
      stat.size === original.size && stat.ctimeNs === original.ctimeNs && stat.nlink === 1n;
    if (!same(fs.fstatSync(fd, { bigint: true }))) throw invalid();
    const data = Buffer.alloc(Number(original.size));
    if (fs.readSync(fd, data, 0, data.length, 0) !== data.length ||
        !same(fs.lstatSync(file, { bigint: true })) || fs.realpathSync(file) !== file) throw invalid();
    const parsed = JSON.parse(data.toString('utf8'));
    if (parsed?.project !== project || parsed.id !== hash(project).slice(0, 12)) throw invalid();
    return { parsed, digest: hash(data) };
  } catch (error) {
    if (fd === undefined && error.code === 'ENOENT') return null;
    throw invalid();
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function label(value) {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() || value.length > 120 ||
      /[\\/\u0000-\u001f\u007f\p{Bidi_Control}]/u.test(value)) throw invalid();
  return value;
}

function sourceEntry(source, roots, excluded) {
  const dir = source?.directory;
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || path.resolve(dir) !== dir ||
      typeof source.id !== 'string' || !/^[a-z0-9-]{1,120}$/.test(source.id)) throw invalid();
  // Check lexical containment before looking up anything on disk.
  const root = roots.find(r => dir === r.canonicalPath || dir.startsWith(r.canonicalPath + path.sep));
  if (!root || (dir !== root.canonicalPath && path.relative(root.canonicalPath, dir).split(path.sep).some(excluded))) {
    throw unbound();
  }
  try {
    if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) throw unbound();
  } catch { throw unbound(); }
  const rules = source.rules === undefined ? [] : source.rules;
  if (!Array.isArray(rules) || rules.length > 100) throw invalid();
  return { root, base: dir, dir, label: label(source.label), group: label(source.group),
    rules: rules.map(rule => {
      if (typeof rule?.prefix !== 'string' || rule.prefix.length > 1000 ||
          (rule.excludeSegments !== undefined && (!Array.isArray(rule.excludeSegments) || rule.excludeSegments.length > 100))) throw invalid();
      return { prefix: rule.prefix, group: label(rule.group), excludeSegments: (rule.excludeSegments || []).map(label) };
    }) };
}

function projectMediaSources(roots, excluded) {
  const configs = roots.map(root => readSettings(root.canonicalPath)).filter(Boolean);
  if (!configs.length) {
    return { digest: '', priority: defaultOrder, sources: roots.map(root => ({
      root, dir: root.canonicalPath, base: root.canonicalPath,
      label: root.name || path.basename(root.canonicalPath), group: '工程素材', rules: defaultRules,
    })) };
  }
  const sources = [], priority = [];
  for (const { parsed } of configs) {
    const order = parsed.groupPriority === undefined ? defaultOrder : parsed.groupPriority;
    if (!Array.isArray(order) || order.length > 100 || !Array.isArray(parsed.sources) ||
        !parsed.sources.length || parsed.sources.length + sources.length > 100) throw invalid();
    for (const item of order) if (!priority.includes(label(item))) priority.push(item);
    for (const source of parsed.sources) sources.push(sourceEntry(source, roots, excluded));
  }
  return { sources, priority, digest: hash(JSON.stringify(configs.map(c => c.digest))) };
}

function mediaGroup(source, file) {
  const parts = path.relative(source.base, file).split(path.sep);
  const rel = parts.join('/');
  const match = source.rules.find(rule => rel.startsWith(rule.prefix) &&
    !parts.some(name => rule.excludeSegments?.includes(name)));
  return match?.group || source.group;
}

module.exports = { projectMediaSources, mediaGroup };
