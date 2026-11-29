'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { effectiveKimiCodeHome } = require('./kimi-native-session');
const { effectiveClaudeConfigDir } = require('./claude-native-session');
// Execution support and readable local history are separate capabilities.
const CATALOG = Object.freeze([
  ['codex', 'Codex', '.codex', 'codex'],
  ['workbuddy', 'WorkBuddy', '.workbuddy', 'buddy'],
  ['codebuddy', 'CodeBuddy', '.codebuddy', 'buddy'],
  ['kimi', 'Kimi Code', '.kimi-code', 'kimi'],
  ['kimi', 'Kimi CLI', '.kimi', null],
  ['claude', 'Claude Code', '.claude', 'claude'],
  ['pi', 'Pi', '.pi/agent', 'pi'],
  ['hermes', 'Hermes', '.hermes', 'hermes'],
  ['zcode', 'ZCode', '.zcode', 'opencode'],
  ['opencode', 'OpenCode', '.local/share/opencode', 'opencode'],
  ['cursor-agent', 'Cursor', '.cursor', null],
  ['gemini', 'Gemini', '.gemini', 'gemini'],
  ['grok', 'Grok', '.grok', 'grok'],
  ['dsh', 'DSH', '.dsh', null],
  ['qwen', 'Qwen', '.qwen', null],
  ['agy', 'Antigravity', '.gemini/antigravity-cli', 'agy'],
  ['agy', 'Antigravity IDE', '.gemini/antigravity', 'agy'],
  ['goose', 'Goose', '.local/share/goose', null],
  ['copilot', 'Copilot', '.copilot', null],
  ['amp', 'Amp', '.amp', null],
  ['aider', 'Aider', '.aider', null],
  ['cline', 'Cline', '.cline', null],
  ['hermespet', 'HermesPet', '.hermespet', null],
  ['harvis', 'Harvis', '.harvis', null],
  ['openclaw', 'OpenClaw', '.openclaw', null],
  ['muse', 'Muse Code', '.muse', null],
  ['t3', 'T3 Code', '.t3/userdata', null],
].map(([runtime,label,directory,reader]) => Object.freeze({runtime,label,directory,reader})));
const isAbsForPlatform = (value, platform) => typeof value === 'string' && !value.includes('\0') &&
  (path.isAbsolute(value) || (platform === 'win32' && /^[a-zA-Z]:[\\/]/.test(value)));
function defaultAgentHomes(env = process.env, home = os.homedir(), platform = process.platform) {
  if (env.OPENBOT_AGENT_HISTORY_SOURCES !== undefined) {
    let rows; try { rows = JSON.parse(env.OPENBOT_AGENT_HISTORY_SOURCES); } catch {}
    if (!Array.isArray(rows) || rows.length > 32 || rows.some(r => !r || !CATALOG.some(c => c.runtime === r.runtime) || typeof r.path !== 'string' || !path.isAbsolute(r.path) || r.path.includes('\0'))) throw Object.assign(new Error('智能体历史来源配置无效'), {code:'AGENT_HISTORY_INVALID_SOURCES'});
    return rows.map(r => ({...CATALOG.find(c => c.runtime === r.runtime), path:r.path, label:typeof r.label==='string'?r.label.slice(0,128):CATALOG.find(c=>c.runtime===r.runtime).label}));
  }
  const rows = CATALOG.map(c => {
    let resolved;
    if (c.reader === 'kimi') {
      resolved = effectiveKimiCodeHome(env, home) || path.join(home, c.directory);
    } else if (c.reader === 'claude') {
      resolved = effectiveClaudeConfigDir(env, home) || path.join(home, c.directory);
    } else if (c.runtime === 't3') {
      resolved = isAbsForPlatform(env.T3_USERDATA_DIR, platform) ? env.T3_USERDATA_DIR : path.join(home, '.t3', 'userdata');
    } else if (platform === 'win32' && c.runtime === 'opencode' && isAbsForPlatform(env.LOCALAPPDATA, platform)) {
      resolved = path.join(env.LOCALAPPDATA, 'opencode');
    } else if (platform === 'win32' && c.runtime === 'goose' && isAbsForPlatform(env.APPDATA, platform)) {
      resolved = path.join(env.APPDATA, 'Block', 'goose');
    } else {
      resolved = path.join(home, c.directory);
    }
    return { ...c, path: resolved };
  });
  for (const [runtime,key] of [['workbuddy','WORKBUDDY_CONFIG_DIR'],['codebuddy','CODEBUDDY_CONFIG_DIR']]) if (env[key] && path.isAbsolute(env[key])) rows.unshift({...CATALOG.find(c=>c.runtime===runtime),path:env[key]});
  const unique = rows.filter((r,i) => rows.findIndex(x=>x.path===r.path && x.runtime===r.runtime)===i);
  const managed = require('./codex-homes').localCodexHomes(env, home)
    .filter(source => !unique.some(row => row.runtime === 'codex' && row.path === source.path))
    .slice(0, 32).map(source => ({ ...CATALOG[0], ...source }));
  if (!managed.length) return unique;
  const remaining = Math.max(0, 32 - managed.length);
  if (unique.length <= remaining) return [...managed, ...unique];
  // Prioritize existing on-disk homes ahead of absent catalog entries under the 32-source cap.
  const existing = [];
  const absent = [];
  for (const row of unique) {
    let exists = false;
    try { exists = fs.existsSync(row.path); } catch {}
    (exists ? existing : absent).push(row);
  }
  const selected = [...existing, ...absent].slice(0, remaining);
  return [...managed, ...selected];
}
module.exports = { CATALOG, defaultAgentHomes };
