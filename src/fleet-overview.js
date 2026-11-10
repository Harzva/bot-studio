'use strict';

// Pure projection over the same activity records used by the Bot dashboard.
// It never reads files, infers membership, or treats missing usage as zero.
const { readAccounting, emptyAccounting, unknownAccounting, mergeAccounting } = require('./usage-accounting');

function duration(record) {
  return record.status === 'done' && Number.isSafeInteger(record.endedAt) && record.endedAt >= record.startedAt
    ? record.endedAt - record.startedAt : null;
}

function hasKnownUsage(accounting) {
  return !!accounting && (Object.values(accounting.tokens).some(metric => metric.known > 0) ||
    Object.values(accounting.cache).some(metric => metric.known > 0) || accounting.cost.known > 0);
}

function metric(value) {
  return { value: value.value, known: value.known, missing: value.missing, overflow: value.overflow };
}

function usageSummary(accounting) {
  if (!accounting) return null;
  return {
    rounds: accounting.rounds,
    unknownRuns: accounting.unknownRuns,
    tokens: {
      input: metric(accounting.tokens.input),
      output: metric(accounting.tokens.output),
      total: metric(accounting.tokens.total)
    },
    cache: {
      hit: metric(accounting.cache.hit),
      miss: metric(accounting.cache.miss),
      write: metric(accounting.cache.write)
    },
    cost: {
      known: accounting.cost.known,
      missing: accounting.cost.missing,
      byCurrency: Object.keys(accounting.cost.byCurrency).sort().map(currency => {
        const item = accounting.cost.byCurrency[currency];
        return { currency, amount: item.amount, known: item.known, missing: item.missing, overflow: item.overflow };
      })
    }
  };
}

function blankBot(botId) {
  return {
    botId,
    invocations: 0,
    modelRequests: 0,
    active: 0,
    completed: 0,
    failed: 0,
    canceled: 0,
    interrupted: 0,
    unknownResults: 0,
    measuredDurationCount: 0,
    averageDurationMs: null,
    outgoingRelations: 0,
    incomingRelations: 0,
    outgoingTasks: 0,
    incomingTasks: 0,
    uniquePartnerCount: 0,
    completionConfirmed: 0,
    completionUnmet: 0,
    completionUnknown: 0,
    knownUsageRuns: 0,
    missingUsageRuns: 0,
    accounting: emptyAccounting(),
    _durationSum: 0,
    _outgoing: new Map(),
    _incoming: new Map(),
    _partners: new Set(),
    _outgoingFailed: 0,
    _outgoingUnknown: 0,
    _outgoingCompleted: 0
  };
}

function blankCell(fromBotId, toBotId) {
  return {
    fromBotId,
    toBotId,
    taskCount: 0,
    selection: { unknown: 0, autonomous: 0, user: 0, fixed: 0 },
    completed: 0,
    failed: 0,
    canceled: 0,
    interrupted: 0,
    unknownResults: 0,
    completionConfirmed: 0,
    completionUnmet: 0,
    completionUnknown: 0,
    measuredDurationCount: 0,
    averageDurationMs: null,
    _durationSum: 0
  };
}

function addPartner(map, botId, taskCount) {
  map.set(botId, (map.get(botId) || 0) + taskCount);
}

function topPartners(map, limit) {
  return [...map].map(([botId, taskCount]) => ({ botId, taskCount }))
    .sort((a, b) => b.taskCount - a.taskCount || a.botId.localeCompare(b.botId))
    .slice(0, limit);
}

function buildFleetOverview(records, visibleIds) {
  if (!Array.isArray(records)) return null;
  const visible = visibleIds instanceof Set ? visibleIds : new Set(visibleIds || []);
  const bots = new Map();
  const tasks = new Map();
  const row = botId => {
    if (!bots.has(botId)) bots.set(botId, blankBot(botId));
    return bots.get(botId);
  };
  // A fleet view lists every currently visible Bot, including one with no
  // recorded activity. Missing records stay an explicit zero here because the
  // ledger coverage is already reported separately by the parent activity view.
  for (const botId of visible) row(botId);

  for (const record of records) {
    if (!record || !visible.has(record.botId)) continue;
    const bot = row(record.botId);
    if (record.kind === 'model-request') bot.modelRequests++;
    else {
      bot.invocations++;
      if (!record.status || record.status === 'unknown') bot.unknownResults++;
      else if (record.status === 'done') bot.completed++;
      else if (['failed', 'canceled', 'interrupted'].includes(record.status)) bot[record.status]++;
      const measured = duration(record);
      if (measured != null) {
        bot.measuredDurationCount++;
        bot._durationSum += measured;
      }
      if (record.taskId && record.delegatorBotId && record.delegatorBotId !== record.botId &&
          visible.has(record.delegatorBotId)) {
        const key = `${record.taskId}\0${record.delegatorBotId}\0${record.botId}`;
        if (!tasks.has(key)) tasks.set(key, []);
        tasks.get(key).push(record);
      }
    }
    const accounting = readAccounting(record.accounting);
    if (hasKnownUsage(accounting)) bot.knownUsageRuns++;
    else bot.missingUsageRuns++;
    if (bot.accounting) {
      try { bot.accounting = mergeAccounting(bot.accounting, accounting || unknownAccounting()); }
      catch (_) { bot.accounting = null; }
    }
  }

  const cells = new Map();
  for (const [key, attempts] of tasks) {
    const [, fromBotId, toBotId] = key.split('\0');
    attempts.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
    const first = attempts[0], latest = attempts[attempts.length - 1];
    const cellKey = `${fromBotId}\0${toBotId}`;
    if (!cells.has(cellKey)) cells.set(cellKey, blankCell(fromBotId, toBotId));
    const cell = cells.get(cellKey);
    cell.taskCount++;
    cell.selection[['unknown', 'autonomous', 'user', 'fixed'].includes(first.selection) ? first.selection : 'unknown']++;
    if (latest.status === 'done') cell.completed++;
    else if (latest.status === 'failed') cell.failed++;
    else if (latest.status === 'canceled') cell.canceled++;
    else if (latest.status === 'interrupted') cell.interrupted++;
    else cell.unknownResults++;
    if (latest.completionStatus === 'confirmed') cell.completionConfirmed++;
    else if (latest.completionStatus === 'unmet') cell.completionUnmet++;
    else cell.completionUnknown++;
    const measured = duration(latest);
    if (measured != null) {
      cell.measuredDurationCount++;
      cell._durationSum += measured;
    }
  }

  for (const cell of cells.values()) {
    const from = row(cell.fromBotId), to = row(cell.toBotId);
    from.outgoingRelations++;
    to.incomingRelations++;
    from.outgoingTasks += cell.taskCount;
    to.incomingTasks += cell.taskCount;
    from._partners.add(cell.toBotId);
    to._partners.add(cell.fromBotId);
    addPartner(from._outgoing, cell.toBotId, cell.taskCount);
    addPartner(to._incoming, cell.fromBotId, cell.taskCount);
    from._outgoingCompleted += cell.completed;
    from._outgoingFailed += cell.failed;
    from._outgoingUnknown += cell.unknownResults;
    from.completionConfirmed += cell.completionConfirmed;
    from.completionUnmet += cell.completionUnmet;
    from.completionUnknown += cell.completionUnknown;
    to.completionConfirmed += cell.completionConfirmed;
    to.completionUnmet += cell.completionUnmet;
    to.completionUnknown += cell.completionUnknown;
    cell.averageDurationMs = cell.measuredDurationCount ? cell._durationSum / cell.measuredDurationCount : null;
    delete cell._durationSum;
  }

  const rows = [...bots.values()].map(bot => {
    bot.averageDurationMs = bot.measuredDurationCount ? bot._durationSum / bot.measuredDurationCount : null;
    bot.uniquePartnerCount = bot._partners.size;
    bot.topOutgoing = topPartners(bot._outgoing, 3);
    bot.topIncoming = topPartners(bot._incoming, 3);
    bot.usage = usageSummary(bot.accounting);
    delete bot._durationSum;
    delete bot._outgoing;
    delete bot._incoming;
    delete bot._partners;
    return bot;
  }).sort((a, b) => b.invocations - a.invocations || b.modelRequests - a.modelRequests ||
    a.botId.localeCompare(b.botId));

  const participants = new Map();
  for (const cell of cells.values()) {
    participants.set(cell.fromBotId, (participants.get(cell.fromBotId) || 0) + cell.taskCount);
    participants.set(cell.toBotId, (participants.get(cell.toBotId) || 0) + cell.taskCount);
  }
  const matrixBotIds = [...participants.keys()]
    .sort((a, b) => participants.get(b) - participants.get(a) || a.localeCompare(b));
  const matrixCells = [...cells.values()].sort((a, b) => b.taskCount - a.taskCount ||
    a.fromBotId.localeCompare(b.fromBotId) || a.toBotId.localeCompare(b.toBotId));
  const hubs = rows.filter(bot => bot.outgoingTasks > 0)
    .sort((a, b) => b.outgoingTasks - a.outgoingTasks || b.uniquePartnerCount - a.uniquePartnerCount ||
      a.botId.localeCompare(b.botId))
    .slice(0, 3)
    .map(bot => ({ botId: bot.botId, outgoingTasks: bot.outgoingTasks, uniquePartners: bot.uniquePartnerCount }));
  const bottlenecks = rows.filter(bot => bot.outgoingTasks >= 3 &&
    (bot._outgoingFailed + bot._outgoingUnknown) / bot.outgoingTasks >= 1 / 3)
    .sort((a, b) => (b._outgoingFailed + b._outgoingUnknown) - (a._outgoingFailed + a._outgoingUnknown) ||
      a.botId.localeCompare(b.botId))
    .slice(0, 3)
    .map(bot => ({ botId: bot.botId, outgoingTasks: bot.outgoingTasks,
      failed: bot._outgoingFailed, unknown: bot._outgoingUnknown }));
  const resourceHotspots = rows.filter(bot => bot.modelRequests >= 5 && bot.modelRequests > bot.invocations * 1.5)
    .sort((a, b) => b.modelRequests / Math.max(1, b.invocations) - a.modelRequests / Math.max(1, a.invocations) ||
      a.botId.localeCompare(b.botId))
    .slice(0, 3)
    .map(bot => ({ botId: bot.botId, modelRequests: bot.modelRequests, invocations: bot.invocations }));
  const oneWay = matrixCells.filter(cell => cell.taskCount >= 2 &&
    !cells.has(`${cell.toBotId}\0${cell.fromBotId}`))
    .slice(0, 5)
    .map(cell => ({ fromBotId: cell.fromBotId, toBotId: cell.toBotId, taskCount: cell.taskCount }));
  const reciprocal = matrixCells.filter(cell => {
    const reverse = cells.get(`${cell.toBotId}\0${cell.fromBotId}`);
    return cell.taskCount >= 2 && reverse && reverse.taskCount >= 2;
  }).filter(cell => cell.fromBotId < cell.toBotId)
    .sort((a, b) => Math.min(b.taskCount, cells.get(`${b.toBotId}\0${b.fromBotId}`).taskCount) -
      Math.min(a.taskCount, cells.get(`${a.toBotId}\0${a.fromBotId}`).taskCount))
    .slice(0, 4)
    .map(cell => ({ fromBotId: cell.fromBotId, toBotId: cell.toBotId, outgoing: cell.taskCount,
      incoming: cells.get(`${cell.toBotId}\0${cell.fromBotId}`).taskCount }));
  const isolated = rows.filter(bot => bot.invocations > 0 && bot.uniquePartnerCount === 0)
    .sort((a, b) => b.invocations - a.invocations || a.botId.localeCompare(b.botId))
    .slice(0, 5)
    .map(bot => ({ botId: bot.botId, invocations: bot.invocations }));

  // Remove private counters after deriving insights so the IPC payload stays
  // a stable, documented read model.
  for (const bot of rows) {
    delete bot._outgoingCompleted;
    delete bot._outgoingFailed;
    delete bot._outgoingUnknown;
  }
  return {
    bots: rows,
    matrix: { botIds: matrixBotIds, cells: matrixCells },
    insights: { hubs, bottlenecks, resourceHotspots, oneWay, reciprocal, isolated }
  };
}

module.exports = { buildFleetOverview };
