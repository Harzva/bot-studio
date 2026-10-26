'use strict';
const crypto = require('node:crypto');
const { normalizeDesktopArtifact } = require('./action-ledger');
const MAX_BYTES = 1024 * 1024;
function desktopArtifactRequest(value, { mode, delegated = false, capabilities = [] } = {}) {
  if (value === undefined) return undefined;
  const fail = (message, code = 'BAD_DESKTOP_ARTIFACT') => { throw Object.assign(new Error(message), { code }); };
  if (mode !== 'desktop' || delegated) fail('文件完成核验只能由用户在云桌面任务中指定');
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== 2 || !Object.hasOwn(value, 'name') || !Object.hasOwn(value, 'content') ||
      typeof value.content !== 'string') fail('请填写工作目录中的文件名和预期 UTF-8 内容');
  const bytes = Buffer.from(value.content, 'utf8');
  if (bytes.length > MAX_BYTES) fail('预期文件内容不能超过 1 MiB');
  const artifact = normalizeDesktopArtifact({ name: value.name, sha256: crypto.createHash('sha256').update(bytes).digest('hex') });
  if (!capabilities.includes('workspace-file-verification')) fail('目标节点尚不支持文件完成核验，请先升级该节点', 'NODE_DESKTOP_UPGRADE_REQUIRED');
  return artifact;
}
module.exports = { desktopArtifactRequest, MAX_BYTES };
