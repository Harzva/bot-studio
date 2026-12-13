'use strict';

// Magpie keeps a path index, not a memory store: each entry points at the
// transcript file written by the original agent. This module only reads that
// index to (a) discover extra agent homes and (b) fill in missing titles.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CATALOG } = require('./agent-history-catalog');

const DEFAULT_MAGPIE_INDEX = path.join(os.homedir(), '.cache', 'magpie', 'sessions.json');
const MAX_INDEX_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 5000;

const RUNTIME_BY_AGENT = Object.freeze({
  codex: 'codex',
  workbuddy: 'workbuddy',
  codebuddy: 'codebuddy',
  kimi: 'kimi',
  claude: 'claude',
  pi: 'pi',
  hermes: 'hermes',
  zcode: 'zcode',
  opencode: 'opencode'
});

function ownedFile(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    if (process.getuid && stat.uid !== process.getuid()) return false;
    return stat.size > 0 && stat.size <= MAX_INDEX_BYTES;
  } catch (_) {
    return false;
  }
}

function ownedDirectory(directory) {
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if (process.getuid && stat.uid !== process.getuid()) return false;
    return fs.realpathSync(directory) === directory;
  } catch (_) {
    return false;
  }
}

function markerFor(directory) {
  return path.sep + directory.split('/').join(path.sep) + path.sep;
}

function homeFor(runtime, file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return null;
  const directories = CATALOG.filter(entry => entry.runtime === runtime)
    .map(entry => entry.directory)
    .sort((a, b) => b.length - a.length);
  for (const directory of directories) {
    const marker = markerFor(directory);
    const index = file.lastIndexOf(marker);
    if (index > 0) {
      const home = file.slice(0, index + marker.length - 1);
      return ownedDirectory(home) ? home : null;
    }
  }
  return null;
}

function readMagpieIndex({ file = DEFAULT_MAGPIE_INDEX, homes = [] } = {}) {
  const unavailable = reason => ({ available: false, reason, file, sessionCount: 0, agentCount: 0,
    byAgent: {}, homes: [], titles: new Map() });
  if (typeof file !== 'string' || !path.isAbsolute(file) || !ownedFile(file)) return unavailable('MAGPIE_INDEX_MISSING');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return unavailable('MAGPIE_INDEX_INVALID');
  }
  const entries = raw && raw.files && typeof raw.files === 'object' && !Array.isArray(raw.files)
    ? Object.entries(raw.files) : [];
  const known = new Set(homes.map(home => home.runtime + '|' + path.resolve(home.path)));
  const byAgent = {};
  const titles = new Map();
  const extraHomes = [];
  let sessionCount = 0;
  for (const [transcript, meta] of entries.slice(0, MAX_ENTRIES)) {
    if (!meta || typeof meta.agent !== 'string') continue;
    const runtime = RUNTIME_BY_AGENT[meta.agent];
    if (!runtime) continue;
    const home = homeFor(runtime, transcript);
    if (!home) continue;
    sessionCount += 1;
    byAgent[runtime] = (byAgent[runtime] || 0) + 1;
    const nativeId = typeof meta.id === 'string' && meta.id
      ? meta.id
      : path.basename(transcript).replace(/\.(jsonl|db|json)$/i, '');
    if (nativeId) {
      const title = typeof meta.first === 'string' ? meta.first.trim().slice(0, 160) : '';
      if (title) titles.set(runtime + '|' + nativeId, title);
    }
    const key = runtime + '|' + home;
    if (!known.has(key)) {
      known.add(key);
      extraHomes.push({ runtime, path: home });
    }
  }
  return { available: true, reason: null, file, sessionCount, agentCount: Object.keys(byAgent).length,
    byAgent, homes: extraHomes, titles };
}

module.exports = { readMagpieIndex, homeFor, RUNTIME_BY_AGENT, DEFAULT_MAGPIE_INDEX };
