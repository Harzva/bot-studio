'use strict';
const fs = require('node:fs');
const { CATALOG } = require('./agent-history-catalog');

// Detection reads directory metadata only. Selection never accepts a renderer path.
function detectAgentSelections(homes = []) {
  const runtimes = [...new Set([...CATALOG.map(row => row.runtime), ...homes.map(row => row.runtime)])];
  return runtimes.map(id => {
    const candidates = homes.filter(row => row.runtime === id);
    const availableHomes = [];
    let inaccessible = false;
    for (const row of candidates) {
      try {
        const stat = fs.lstatSync(row.path);
        if (!stat.isDirectory() || stat.isSymbolicLink()) { inaccessible = true; continue; }
        fs.accessSync(row.path, fs.constants.R_OK | fs.constants.X_OK);
        availableHomes.push({ ...row, path: fs.realpathSync(row.path) });
      } catch (error) { if (error.code !== 'ENOENT') inaccessible = true; }
    }
    return { id, label: CATALOG.find(row => row.runtime === id)?.label || id,
      available: availableHomes.length > 0, status: availableHomes.length ? 'detected' : inaccessible ? 'unreadable' : 'missing', homes: availableHomes };
  });
}
function publicAgentSelections(rows) {
  return rows.map(({ homes, ...row }) => row);
}
function validateAgentSelections(ids, rows) {
  if (!Array.isArray(ids) || ids.length > rows.length || ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length) {
    throw Object.assign(new Error('请选择有效的智能体来源。'), { code: 'DISCOVERY_AGENT_SELECTION' });
  }
  const selected = rows.filter(row => ids.includes(row.id));
  if (selected.length !== ids.length || selected.some(row => !row.available)) {
    throw Object.assign(new Error('所选智能体未检测到或无法读取，请刷新后重新选择。'), { code: 'DISCOVERY_AGENT_UNAVAILABLE' });
  }
  return selected.flatMap(row => row.homes);
}
module.exports = { detectAgentSelections, publicAgentSelections, validateAgentSelections };
