'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Bounded directory discovery only. History bodies remain behind the owner's
// history opt-in. Desktop-managed accounts need not export CODEX_HOME to apps.
function localCodexHomes(env = process.env, home = os.homedir()) {
  const rows = [];
  const add = (directory, label) => {
    if (rows.length < 16 && !rows.some(row => row.path === directory)) rows.push({ path: directory, label });
  };
  if (env.CODEX_HOME && path.isAbsolute(env.CODEX_HOME)) add(env.CODEX_HOME, 'Codex · ' + path.basename(env.CODEX_HOME));
  add(path.join(home, '.codex'), 'Codex · .codex');
  const accounts = path.join(home, '.codex-managed-agent', 'accounts');
  try {
    for (const entry of fs.readdirSync(accounts, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || rows.length >= 16) continue;
      const directory = path.join(accounts, entry.name), stat = fs.lstatSync(directory);
      if (stat.uid === process.getuid() && fs.existsSync(path.join(directory, 'state_5.sqlite'))) add(directory, 'Codex · ' + entry.name);
    }
  } catch (_) { /* Missing/denied managed roots do not conceal the standard home. */ }
  return rows;
}
module.exports = { localCodexHomes };
