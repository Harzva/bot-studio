(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpenBotNodeExecutionState = factory();
})(typeof window === 'object' ? window : globalThis, function () {
  'use strict';

  function rowsOf(result) {
    return Array.isArray(result?.nodes) ? result.nodes : [];
  }

  function nodeId(row) {
    return String(row.nodeId || row.id || '');
  }

  function newest(previous, next) {
    if (previous && next && Number.isSafeInteger(previous.epoch) && Number.isSafeInteger(next.epoch) &&
        (next.epoch < previous.epoch ||
         (next.epoch === previous.epoch && (next.identityRevision || 0) < (previous.identityRevision || 0)))) {
      return previous;
    }
    return next;
  }

  function withRows(result, rows) {
    var defaultRow = rows.find(row => nodeId(row) === String(result.defaultNodeId || ''));
    var merged = Object.assign({}, result, defaultRow, {
      nodes: rows,
      anyConnected: rows.some(row => row.connected === true),
    });
    if (result.selectedNodeId) merged.selectedStatus = rows.find(row => nodeId(row) === String(result.selectedNodeId));
    return merged;
  }

  function merge(previous, next) {
    if (!next) return null;
    if (Array.isArray(next.nodes)) {
      // Membership and the default share a pool revision. Individual rows
      // have independent connection epochs and identity revisions.
      if (Number.isSafeInteger(previous?.statusRevision) && Number.isSafeInteger(next.statusRevision) &&
          next.statusRevision < previous.statusRevision) return previous;
      var oldRows = rowsOf(previous);
      return withRows(next, next.nodes.map(row => newest(oldRows.find(old => nodeId(old) === nodeId(row)), row)));
    }
    if (!next.selectedNodeId || !next.selectedStatus) return newest(previous, next);
    var rows = rowsOf(previous).slice();
    var selectedIndex = rows.findIndex(row => nodeId(row) === String(next.selectedNodeId));
    if (selectedIndex >= 0) {
      var old = rows[selectedIndex];
      rows[selectedIndex] = newest(old, Object.assign({}, old, next.selectedStatus));
    } else {
      rows.push(Object.assign({ nodeId: next.selectedNodeId, id: next.selectedNodeId }, next.selectedStatus));
    }
    return withRows(Object.assign({}, previous, next), rows);
  }

  function selected(execution, selectedNodeId) {
    if (!execution) return null;
    var id = String(selectedNodeId || execution.defaultNodeId || '');
    if (execution.selectedNodeId === id && execution.selectedStatus) return execution.selectedStatus;
    var rows = rowsOf(execution);
    return rows.find(row => nodeId(row) === id) || (rows.length ? null : execution);
  }

  function forBot(bot, result, missingHostMessage) {
    if (!bot) return result;
    var hostId = String(bot.nodeHostId || result.defaultHostId || '');
    if (!hostId) return result;
    var matched = rowsOf(result).find(row => String(row.hostId || row.host?.id || '') === hostId);
    return matched || { id: '', nodeId: '', hostId: hostId, available: false, connected: false, message: missingHostMessage };
  }

  return Object.freeze({ merge, selected, forBot });
});
