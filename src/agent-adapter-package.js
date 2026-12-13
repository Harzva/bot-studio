'use strict';
const semver = require('semver');
const hostVersion = require('../package.json').version;
const PLATFORMS = Object.freeze(['darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64']);
const LOGOS = Object.freeze(['generic', 'dsh', 'pi', 'legacy', 'codex', 'claude', 'gemini', 'kimi', 'qwen', 'grok', 'agy',
  'opencode', 'cursor-agent', 'goose', 'copilot', 'amp', 'aider', 'codebuddy', 'workbuddy', 'cline']);
const fail = () => Object.assign(new Error('适配包元数据无效'), { code: 'INVALID_MANIFEST' });
const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
const fields = (value, allowed) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => allowed.includes(key));
function normalizePackage(value) {
  const out = {};
  if (value.packageVersion !== undefined) {
    if (!text(value.packageVersion, 80) || semver.valid(value.packageVersion) !== value.packageVersion) throw fail();
    out.packageVersion = value.packageVersion;
  }
  if (value.compatibility !== undefined) {
    const c = value.compatibility;
    if (!fields(c, ['host', 'agent', 'platforms'])) throw fail();
    const compatibility = {};
    for (const key of ['host', 'agent']) if (c[key] !== undefined) {
      if (!text(c[key], 160) || !semver.validRange(c[key])) throw fail();
      compatibility[key] = c[key];
    }
    if (c.platforms !== undefined) {
      if (!Array.isArray(c.platforms) || !c.platforms.length || c.platforms.length > PLATFORMS.length ||
          new Set(c.platforms).size !== c.platforms.length || !c.platforms.every(p => PLATFORMS.includes(p))) throw fail();
      compatibility.platforms = [...c.platforms];
    }
    out.compatibility = compatibility;
  }
  if (value.source !== undefined) {
    if (!fields(value.source, ['repository', 'revision']) || !text(value.source.repository, 2048) ||
        !text(value.source.revision, 64) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.source.revision)) throw fail();
    let url; try { url = new URL(value.source.repository); } catch (_) { throw fail(); }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) throw fail();
    out.source = { repository: value.source.repository, revision: value.source.revision };
  }
  if (value.logo !== undefined) {
    if (!fields(value.logo, ['builtinId']) || !LOGOS.includes(value.logo.builtinId)) throw fail();
    out.logo = { builtinId: value.logo.builtinId };
  }
  return out;
}
function compatibilityFor(metadata, { version = hostVersion, platform = process.platform + '-' + process.arch, agentVersion } = {}) {
  const c = metadata?.compatibility || {};
  const match = (range, observed) => range === undefined || !semver.valid(observed || '') ? 'unknown' : semver.satisfies(observed, range) ? 'compatible' : 'incompatible';
  return { host: match(c.host, version), platform: c.platforms ? c.platforms.includes(platform) ? 'compatible' : 'incompatible' : 'unknown',
    agent: match(c.agent, agentVersion) };
}
function assertHostCompatible(metadata, options) {
  const result = compatibilityFor(metadata, options);
  if (result.host === 'incompatible' || result.platform === 'incompatible') {
    throw Object.assign(new Error('适配包不兼容当前 Bot Studio 版本或平台，原配置保持'), { code: 'ADAPTER_INCOMPATIBLE' });
  }
  return result;
}
module.exports = { normalizePackage, compatibilityFor, assertHostCompatible, PLATFORMS, LOGOS };
