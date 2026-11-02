'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { sha } = require('./unified-provenance');
const MAX_BYTES = 16 * 1024 * 1024;
const fail = message => { throw Object.assign(new Error(message), { code: 'DISCOVERY_INVALID_IMPORT' }); };

// Exported identities, application receipts and filesystem metadata are never
// authority. The host rescans selected roots, or reuses its own durable receipt.
function parseDiscoveryImport(value) {
  if (typeof value === 'string') {
    if (Buffer.byteLength(value) > MAX_BYTES) fail('Meta Profile 文件超过 16 MiB');
    try { value = JSON.parse(value); } catch { fail('Meta Profile 不是有效 JSON'); }
  }
  if (!value || value.schemaVersion !== 'openbot.meta-profile-export/1') fail('请选择本机发现导出的 Meta Profile 文件');
  if (!Array.isArray(value.roots) || !value.roots.length || value.roots.length > 32) fail('导入方案需要 1–32 个项目目录');
  const roots = value.roots.map(row => typeof row === 'string' ? row : row?.path);
  if (roots.some(root => typeof root !== 'string' || !path.isAbsolute(root) || root.length > 4096 || /[\x00-\x1f]/.test(root))) fail('导入目录无效');
  if (new Set(roots).size !== roots.length) fail('导入目录重复');
  if (!value.proposal || typeof value.proposal !== 'object' || Array.isArray(value.proposal) || Buffer.byteLength(JSON.stringify(value.proposal)) > 1024 * 1024) fail('导入文件缺少有效初始化方案');
  const projects = value.inventory?.projects;
  if (!Array.isArray(projects) || projects.length > 1000) fail('导入文件缺少项目标签');
  const names = {};
  for (const row of projects) {
    if (!row || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(row.id || '') || ['__proto__','constructor','prototype'].includes(row.id) || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 160 || /[\x00-\x1f]/.test(row.name) || Object.hasOwn(names,row.id)) fail('导入项目标签无效');
    names[row.id] = row.name;
  }
  return { roots, proposal: structuredClone(value.proposal), names };
}
async function readDiscoveryImport(file) {
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_BYTES) fail('请选择不超过 16 MiB 的 JSON 文件');
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) { const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null); if (!bytesRead) break; offset += bytesRead; }
    const after = await handle.stat();
    if (offset !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) fail('文件读取期间发生变化，请重试');
    return parseDiscoveryImport(buffer.subarray(0, offset).toString('utf8'));
  } finally { await handle.close(); }
}
function importKey({ roots, proposal, names }) {
  // Ignore unused scan labels and nonsemantic export fields.
  const ids = new Set([...(proposal.workspaces || []).flatMap(row => row.projectIds || []), ...(proposal.bots || []).flatMap(row => row.projectIds || []), ...(proposal.skills || []).flatMap(row => row.projectIds || []), ...(proposal.continuity || []).map(row => row.projectId)]);
  return sha({ roots: [...roots].sort(), proposal, names: Object.fromEntries([...ids].sort().map(id => [id, names[id] || ''])) });
}
module.exports = { parseDiscoveryImport, readDiscoveryImport, importKey };
