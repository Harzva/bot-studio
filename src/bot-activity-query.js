'use strict';

// Pure projection: no filesystem access and no membership-based attribution.
const { readAccounting, emptyAccounting, unknownAccounting, mergeAccounting } = require('./usage-accounting');
const { buildFleetOverview } = require('./fleet-overview');
const { locateCalendarBinBisect, isAlgorithmSwitchEnabled } = require('./algorithm-lab');
const DAY = 86400000;
function invalid(message) { throw Object.assign(new Error(message), { code: 'BOT_ACTIVITY_INVALID_REQUEST' }); }
function dateNumber(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) invalid('Invalid calendar date');
  const n = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(n) || new Date(n).toISOString().slice(0, 10) !== value || n < 0) invalid('Invalid calendar date');
  return n;
}
function shift(date, n) { return new Date(dateNumber(date) + n * DAY).toISOString().slice(0, 10); }
function calendar(timeZone) {
  let f;
  try { f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }); f.format(0); }
  catch (_) { invalid('Invalid IANA time zone'); }
  const date = n => { const p = Object.fromEntries(f.formatToParts(n).map(v => [v.type, v.value])); return `${p.year.padStart(4, '0')}-${p.month}-${p.day}`; };
  const boundary = d => {
    const nominal = dateNumber(d); let low = nominal - 2 * DAY, high = nominal + 2 * DAY;
    // First instant whose local calendar date is >= d; handles 23/25 hour
    // days and midnight offset changes without assuming fixed UTC offsets.
    while (low < high) { const mid = Math.floor((low + high) / 2); if (date(mid) < d) low = mid + 1; else high = mid; }
    if (date(low) !== d) invalid('Calendar date does not exist in this time zone');
    return low;
  };
  return { date, boundary };
}
function requestRange(request, now) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) invalid('Invalid request');
  const allowed = ['range', 'from', 'to', 'timeZone', 'scope', 'instanceId', 'spaceId'];
  const descriptors = Object.getOwnPropertyDescriptors(request);
  if (Object.getPrototypeOf(request) !== Object.prototype || Reflect.ownKeys(descriptors).some(k => typeof k !== 'string' || !allowed.includes(k) || !Object.hasOwn(descriptors[k], 'value'))) invalid('Unsupported request fields');
  const preset = request.range ?? '7d';
  if (!['today', '7d', '30d', 'custom'].includes(preset)) invalid('Invalid range');
  const timeZone = request.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (typeof timeZone !== 'string' || !timeZone || /^[+-]/.test(timeZone)) invalid('Invalid IANA time zone');
  const cal = calendar(timeZone), today = cal.date(now);
  let from, to;
  if (preset === 'custom') { from = request.from; to = request.to; dateNumber(from); dateNumber(to); }
  else { if (request.from != null || request.to != null) invalid('Dates require custom range'); to = today; from = shift(to, preset === 'today' ? 0 : preset === '7d' ? -6 : -29); }
  const days = (dateNumber(to) - dateNumber(from)) / DAY + 1;
  if (days < 1 || days > 90 || to > today) invalid('Range must span 1 to 90 observed calendar days');
  return { range: { preset, from, to, timeZone, start: cal.boundary(from), end: cal.boundary(shift(to, 1)) }, cal, days };
}
function blankSummary() {
  return Object.fromEntries(['invocations', 'modelRequests', 'completed', 'failed', 'canceled', 'interrupted', 'active', 'unresolved', 'activeDays', 'dailyAverage', 'dailyAverageDays', 'measuredDurationCount', 'averageDurationMs', 'knownUsageRuns', 'missingUsageRuns', 'accounting'].map(k => [k, null]));
}
function duration(r) { return r.status === 'done' && Number.isSafeInteger(r.endedAt) && r.endedAt >= r.startedAt ? r.endedAt - r.startedAt : null; }
function known(a) { return a && (Object.values(a.tokens).some(v => v.known > 0) || Object.values(a.cache).some(v => v.known > 0) || a.cost.known > 0); }
function buildBotActivity(snapshot, request = {}, context = {}) {
  const now = context.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0) invalid('Invalid query clock');
  const { range, cal, days } = requestRange(request, now);
  const scope = request.scope ?? 'class';
  if (!['class', 'instance'].includes(scope)) invalid('Invalid scope');
  if (scope === 'class' && request.instanceId != null) invalid('Instance requires instance scope');
  if (request.spaceId != null && (typeof request.spaceId !== 'string' || !request.spaceId)) invalid('Invalid space');
  const ids = new Set(context.botIds || (context.bots || []).map(b => b.id || b.botId));
  const spaces = context.spaceIds ? new Set(context.spaceIds) : null;
  if (request.spaceId && spaces && !spaces.has(request.spaceId)) invalid('Space is outside this view');
  const visibleIds = new Set((context.bots || []).map(b => b.id || b.botId));
  if (!context.bots) for (const id of ids) visibleIds.add(id);
  const visibleRecords = (snapshot?.records || []).filter(r => visibleIds.has(r.botId));
  const records = visibleRecords.filter(r => ids.has(r.botId));
  const attributable = r => typeof r.workspaceInstanceId === 'string' && typeof r.spaceId === 'string' && Number.isSafeInteger(r.workspaceInstanceRevision) && r.workspaceInstanceRevision >= 1;
  const instanceMap = new Map();
  for (const r of records) if (attributable(r) && (!spaces || spaces.has(r.spaceId)) && (!request.spaceId || r.spaceId === request.spaceId)) {
    const item = { id: r.workspaceInstanceId, botId: r.botId, spaceId: r.spaceId, revision: r.workspaceInstanceRevision };
    const key = `${item.id}\0${item.botId}\0${item.spaceId}\0${item.revision}`; instanceMap.set(key, item);
  }
  const instances = [...instanceMap.values()].sort((a, b) => a.id.localeCompare(b.id) || a.revision - b.revision);
  if (scope === 'instance' && (typeof request.instanceId !== 'string' || !instances.some(i => i.id === request.instanceId))) invalid('Unknown captured instance');
  // One stable instance ID cannot acquire another bot/space identity.
  if (scope === 'instance') {
    const matches = instances.filter(i => i.id === request.instanceId);
    if (new Set(matches.map(i => `${i.botId}\0${i.spaceId}`)).size !== 1) invalid('Ambiguous captured instance');
  }
  const rawCoverage = snapshot?.coverage || {};
  const since = Number.isSafeInteger(rawCoverage.since) ? rawCoverage.since : null;
  const retainedFrom = Number.isSafeInteger(rawCoverage.retainedFrom) ? rawCoverage.retainedFrom : since;
  const coverageStart = since == null ? null : Math.max(since, retainedFrom ?? since);
  const gaps = (rawCoverage.gaps || []).filter(g => g.end >= range.start && g.start < Math.min(range.end, now));
  let status = snapshot?.status || 'not-started';
  if (!['ready', 'degraded', 'unavailable', 'not-started'].includes(status)) status = 'unavailable';
  const coverage = { since, retainedFrom, gaps, truncated: !!rawCoverage.truncated, partialDay: range.end > now, reasons: [...(rawCoverage.reasons || [])], observedLowerBound: false };
  const bins = [];
  for (let i = 0; i < days; i++) {
    const date = shift(range.from, i), start = cal.boundary(date), end = cal.boundary(shift(date, 1));
    const intersects = gaps.some(g => g.start < end && g.end >= start);
    const observed = coverageStart != null && start < now && end > coverageStart;
    const full = observed && start >= coverageStart && end <= now && !intersects && status !== 'unavailable';
    bins.push({ date, start, end, invocations: 0, modelRequests: 0, coverage: full ? 'full' : observed && status !== 'unavailable' ? 'partial' : 'none' });
  }
  coverage.observedLowerBound = bins.some(b => b.coverage !== 'full');
  const normalizedRequest = { range: range.preset, from: range.from, to: range.to, timeZone: range.timeZone, scope };
  if (request.instanceId != null) normalizedRequest.instanceId = request.instanceId;
  if (request.spaceId != null) normalizedRequest.spaceId = request.spaceId;
  const response = { status, request: normalizedRequest, range, coverage, summary: blankSummary(), trend: bins.map(({ start, end, ...b }) => b), bots: [], partners: [], instances };
  if (status === 'unavailable' || status === 'not-started' || since == null) {
    response.trend = response.trend.map(b => ({ ...b, invocations: null, modelRequests: null, coverage: 'none' }));
    return response;
  }
  // A historical gap outside this range does not make fully observed selected
  // days incomplete. Current unavailable reads were handled above.
  response.status = coverage.observedLowerBound || gaps.length ? 'degraded' : 'ready';
  const matchesRange = r => (!spaces || attributable(r) && spaces.has(r.spaceId)) && r.startedAt >= range.start && r.startedAt < Math.min(range.end, now + 1) &&
    (!request.spaceId || attributable(r) && r.spaceId === request.spaceId) &&
    (scope !== 'instance' || attributable(r) && r.workspaceInstanceId === request.instanceId);
  const selected = records.filter(matchesRange);
  if (!selected.length && bins.every(b => b.coverage === 'none')) {
    response.status = 'degraded';
    response.trend = response.trend.map(b => ({ ...b, invocations: null, modelRequests: null, coverage: 'none' }));
    return response;
  }
  const s = { invocations: 0, modelRequests: 0, completed: 0, failed: 0, canceled: 0, interrupted: 0, active: 0, unresolved: 0, activeDays: 0,
    dailyAverage: null, dailyAverageDays: 0, measuredDurationCount: 0, averageDurationMs: null, knownUsageRuns: 0, missingUsageRuns: 0, accounting: emptyAccounting() };
  let measuredDuration = 0;
  const byBot = new Map(), activeDays = new Set();
  const useBisectBins = isAlgorithmSwitchEnabled('slidingWindowRate', context && context.algorithmLab);
  for (const r of selected) {
    let date, bin;
    if (useBisectBins) {
      bin = locateCalendarBinBisect(bins, r.startedAt) || bins.find(b => b.date === cal.date(r.startedAt));
      date = bin ? bin.date : cal.date(r.startedAt);
    } else {
      date = cal.date(r.startedAt);
      bin = bins.find(b => b.date === date);
    }
    const key = r.kind === 'model-request' ? 'modelRequests' : 'invocations';
    s[key]++; if (bin) { bin[key]++; if (bin.coverage === 'none') bin.coverage = 'partial'; }
    if (r.kind === 'invocation') {
      activeDays.add(date); byBot.set(r.botId, (byBot.get(r.botId) || 0) + 1);
      if (!r.status || r.status === 'unknown') s.active++;
      else if (r.status === 'done') s.completed++;
      else if (['failed', 'canceled', 'interrupted'].includes(r.status)) s[r.status]++;
      const d = duration(r); if (d != null) { s.measuredDurationCount++; measuredDuration += d; }
    }
    const accounting = readAccounting(r.accounting);
    if (known(accounting)) s.knownUsageRuns++; else s.missingUsageRuns++;
    if (s.accounting) {
      try { s.accounting = mergeAccounting(s.accounting, accounting || unknownAccounting()); }
      catch (_) { s.accounting = null; response.status = 'degraded'; response.coverage.reasons.push('accounting-capacity-exceeded'); }
    }
  }
  s.unresolved = s.active; s.activeDays = activeDays.size;
  s.averageDurationMs = s.measuredDurationCount ? measuredDuration / s.measuredDurationCount : null;
  const full = bins.filter(b => b.coverage === 'full');
  s.dailyAverageDays = full.length;
  s.dailyAverage = full.length ? full.reduce((n, b) => n + b.invocations, 0) / full.length : null;
  response.summary = s;
  response.trend = bins.map(({ start, end, ...b }) => b.coverage === 'none' ? { ...b, invocations: null, modelRequests: null } : b);
  response.bots = [...byBot].map(([botId, invocations]) => ({ botId, invocations, share: s.invocations ? invocations / s.invocations : 0 })).sort((a, b) => b.invocations - a.invocations || a.botId.localeCompare(b.botId));
  // Selected-bot direction only. Explicit task/pair identity deduplicates
  // retries and result messages; attempts retain their separate counts above.
  const tasks = new Map(), selectedId = context.selectedBotId;
  for (const r of visibleRecords.filter(matchesRange)) {
    if (spaces && (!attributable(r) || !spaces.has(r.spaceId))) continue;
    if (r.kind !== 'invocation' || !r.taskId || !r.delegatorBotId || r.delegatorBotId === r.botId || ![r.botId, r.delegatorBotId].includes(selectedId)) continue;
    const key = `${r.taskId}\0${r.delegatorBotId}\0${r.botId}`;
    if (!tasks.has(key)) tasks.set(key, []); tasks.get(key).push(r);
  }
  const partners = new Map();
  for (const attempts of tasks.values()) {
    attempts.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
    const first = attempts[0], incoming = first.botId === selectedId;
    const botId = incoming ? first.delegatorBotId : first.botId;
    if (!visibleIds.has(botId)) continue;
    if (!partners.has(botId)) partners.set(botId, { botId, incoming: 0, outgoing: 0, taskCount: 0, completed: 0, failed: 0, canceled: 0, interrupted: 0, unknownResults: 0, completionConfirmed: 0, completionUnmet: 0, completionUnknown: 0, latencyCount: 0, averageDurationMs: null, selection: { unknown: 0, autonomous: 0, user: 0, fixed: 0 }, durationSum: 0 });
    const p = partners.get(botId); p[incoming ? 'incoming' : 'outgoing']++; p.taskCount++;
    p.selection[['unknown', 'autonomous', 'user', 'fixed'].includes(first.selection) ? first.selection : 'unknown']++;
    const latest = attempts[attempts.length - 1];
    if (latest?.status === 'done') p.completed++;
    if (latest?.status === 'failed') p.failed++;
    if (latest?.status === 'canceled') p.canceled++;
    if (latest?.status === 'interrupted') p.interrupted++;
    if (!latest?.status || latest.status === 'unknown') p.unknownResults++;
    if (latest?.completionStatus === 'confirmed') p.completionConfirmed++;
    else if (latest?.completionStatus === 'unmet') p.completionUnmet++;
    else p.completionUnknown++;
    const d = latest && duration(latest); if (d != null) { p.latencyCount++; p.durationSum += d; }
  }
  response.partners = [...partners.values()].map(({ durationSum, ...p }) => ({ ...p, averageDurationMs: p.latencyCount ? durationSum / p.latencyCount : null })).sort((a, b) => b.taskCount - a.taskCount || a.botId.localeCompare(b.botId));
  if (context.fleet && scope === 'class') response.fleet = buildFleetOverview(selected, ids);
  return response;
}
module.exports = { buildBotActivity };
