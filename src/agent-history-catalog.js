'use strict';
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
].map(([runtime,label,directory,reader]) => Object.freeze({runtime,label,directory,reader})));
function defaultAgentHomes(env = process.env, home = os.homedir()) {
  if (env.OPENBOT_AGENT_HISTORY_SOURCES !== undefined) {
    let rows; try { rows = JSON.parse(env.OPENBOT_AGENT_HISTORY_SOURCES); } catch {}
    if (!Array.isArray(rows) || rows.length > 32 || rows.some(r => !r || !CATALOG.some(c => c.runtime === r.runtime) || typeof r.path !== 'string' || !path.isAbsolute(r.path) || r.path.includes('\0'))) throw Object.assign(new Error('智能体历史来源配置无效'), {code:'AGENT_HISTORY_INVALID_SOURCES'});
    return rows.map(r => ({...CATALOG.find(c => c.runtime === r.runtime), path:r.path, label:typeof r.label==='string'?r.label.slice(0,128):CATALOG.find(c=>c.runtime===r.runtime).label}));
  }
  const rows = CATALOG.map(c => ({
    ...c,
    path: c.reader === 'kimi'
      ? effectiveKimiCodeHome(env, home) || path.join(home, c.directory)
      : c.reader === 'claude'
        ? effectiveClaudeConfigDir(env, home) || path.join(home, c.directory)
        : path.join(home, c.directory)
  }));
  for (const [runtime,key] of [['workbuddy','WORKBUDDY_CONFIG_DIR'],['codebuddy','CODEBUDDY_CONFIG_DIR']]) if (env[key] && path.isAbsolute(env[key])) rows.unshift({...CATALOG.find(c=>c.runtime===runtime),path:env[key]});
  const unique = rows.filter((r,i) => rows.findIndex(x=>x.path===r.path && x.runtime===r.runtime)===i);
  const managed = require('./codex-homes').localCodexHomes(env, home)
    .filter(source => !unique.some(row => row.runtime === 'codex' && row.path === source.path))
    .slice(0, Math.max(0, 32 - unique.length)).map(source => ({ ...CATALOG[0], ...source }));
  // Preserve every standard adapter while respecting the scanner's 32-source
  // budget even on machines with many desktop-managed Codex accounts.
  return [...managed, ...unique];
}
module.exports = { CATALOG, defaultAgentHomes };
