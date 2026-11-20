'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { redactSecrets } = require('../src/agent-memory-migration');
const { readOnlyFiles: { safeRead } } = require('../src/codex-history/index.cjs');

const SCHEMA = 'botstudio.local-session-insights/1';
const MAX_SESSIONS = 5000;
const MAX_EDGES = 20000;
const MIB = 1024 * 1024;
const WORKBENCH_PREFIX = 'window.BOT_PROFILE_WORKBENCH = ';
const SHA256 = /^[a-f0-9]{64}$/;
const CODEX_SOURCE = /^codex-source-[a-f0-9]{32}$/;
const sha = text => createHash('sha256').update(text).digest('hex');
const digest = (...parts) => sha(JSON.stringify(parts));

function localDeviceId() {
  const hardware = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
    encoding: 'utf8', maxBuffer: 128 * 1024
  });
  const uuid = hardware.match(/"IOPlatformUUID"\s*=\s*"([a-f0-9-]{36})"/i)?.[1];
  assert(uuid, 'Current Mac hardware identity is unavailable');
  return 'device-' + digest('botstudio/device/v1', uuid.toLowerCase()).slice(0, 24);
}

function json(text) {
  try { return JSON.parse(text); }
  catch { throw new Error('Invalid JSON in historical session metadata'); }
}

function jsonLines(text) {
  return text.trim().split('\n').filter(Boolean).map(json);
}

function uniqueIndex(rows) {
  const items = new Map();
  for (const row of rows) {
    assert(SHA256.test(row.id) && !items.has(row.id), 'Invalid or duplicate frozen record ID');
    items.set(row.id, row);
  }
  return items;
}

function readFrozenSnapshot(graph, analysis) {
  const baseline = json(safeRead(path.join(graph, 'baseline.json'), MIB));
  const handoff = safeRead(path.join(analysis, 'handoff.sha256'), MIB);
  assert(sha(handoff) === baseline.priorHandoffSHA256, 'Analysis handoff does not match the frozen graph');
  function readPinned(name) {
    const pin = baseline.checks.find(item => item.name === name);
    assert(SHA256.test(pin?.sha256), 'Frozen input has no checksum');
    const text = safeRead(path.join(graph, name), 32 * MIB);
    assert.equal(sha(text), pin.sha256, 'Frozen graph checksum mismatch for ' + name);
    return text;
  }
  const index = uniqueIndex(jsonLines(readPinned('session-index.jsonl')));
  const workbench = readPinned('workbench-data.js').trim();
  assert(workbench.startsWith(WORKBENCH_PREFIX) && workbench.endsWith(';'), 'Unexpected frozen workbench format');
  // The prior graph's assignments and edges are stored in a JavaScript data
  // file. Parse its literal payload without evaluating the file.
  const snapshot = json(workbench.slice(WORKBENCH_PREFIX.length, -1)).graph;
  const nodes = uniqueIndex(snapshot.nodes);
  const assignments = uniqueIndex(jsonLines(safeRead(path.join(analysis, 'session-assignments.jsonl'), 16 * MIB)));
  const coverage = json(safeRead(path.join(analysis, 'coverage-report.json'), MIB));
  const end = Date.parse(coverage.algorithm?.completedAt);
  assert(Number.isFinite(end) && end <= Date.parse(baseline.capturedAt), 'Invalid frozen analysis time');
  return { index, nodes, assignments, links: snapshot.links, analyzedAt: new Date(end).toISOString() };
}

function count(value) {
  assert(Number.isSafeInteger(value) && value >= 0, 'Invalid historical turn count');
  return value;
}

function titleFor(node) {
  assert(typeof node.label === 'string', 'Invalid historical session label');
  return redactSecrets(node.label).text
    .replace(/(?:https?|ssh):\/\/[^\s]+/gi, '[链接]')
    .replace(/(?:~|\/(?:Users|Volumes|home|private|tmp))\/[^\s，。；、]+/g, '[路径]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[邮箱]')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .trim().slice(0, 160).toWellFormed() || 'Codex 会话';
}

function selectLocalSessions({ snapshot, captures, deviceId, sourceId }) {
  const agentId = 'agent-' + digest('botstudio/agent-origin/v1', deviceId, 'codex', sourceId).slice(0, 24);
  const byNative = new Map();
  const nativeByGraphId = new Map();
  for (const capture of captures) {
    const intake = json(safeRead(path.join(capture, 'intake.json'), MIB));
    assert(intake.device?.id === deviceId, 'Capture is not from this Mac');
    const locators = jsonLines(safeRead(path.join(capture, 'private-native-locators.jsonl'), 8 * MIB));
    for (const locator of locators) {
      if (locator.deviceId !== deviceId || locator.sourceType !== 'codex' || locator.sourceId !== sourceId) continue;
      const nativeId = locator.nativeSessionId;
      assert(typeof nativeId === 'string' && nativeId.length > 0 && nativeId.length <= 200 &&
        !/[\x00-\x1f\x7f]/.test(nativeId), 'Invalid local native session ID');
      const originId = 'origin-' + digest('botstudio/session-origin/v1', deviceId, agentId, nativeId);
      const nativeIndexId = digest(sourceId, nativeId);
      assert(locator.agentId === agentId && locator.originId === originId && locator.id === nativeIndexId,
        'Invalid local session locator');
      const id = digest(deviceId, agentId, originId);
      const index = snapshot.index.get(id);
      if (!index) continue; // Capture can cover newer sessions than the frozen index.
      const node = snapshot.nodes.get(id);
      const assignment = snapshot.assignments.get(id);
      assert(index.deviceId === deviceId && index.agentId === agentId && index.runtime === 'codex' &&
        index.originId === originId && index.nativeIndexId === nativeIndexId && node?.device === deviceId &&
        node.agent === agentId && node.source === 'codex' && node.originId === originId && node.nativeIndexId === nativeIndexId &&
        assignment?.source === 'codex' && assignment.cluster === node.community &&
        assignment.userTurns === node.userTurns && assignment.assistantTurns === node.assistantTurns,
      'Frozen records do not agree with the local session locator');
      const clusterId = node.community ?? null;
      assert(clusterId === null || /^community-[0-9]+$/.test(clusterId), 'Invalid historical cluster ID');
      const informativeTurns = count(assignment.informativeTurns);
      assert(informativeTurns <= node.userTurns, 'Historical informative turns exceed user turns');
      byNative.set(nativeId, { nativeId, title: titleFor(node), clusterId, userTurns: count(node.userTurns),
        assistantTurns: count(node.assistantTurns), informativeTurns });
      nativeByGraphId.set(id, nativeId);
    }
  }
  const sessions = [...byNative.values()].sort((a, b) => a.nativeId.localeCompare(b.nativeId));
  assert(sessions.length > 0 && sessions.length <= MAX_SESSIONS, 'Selected Codex connection has no bounded frozen session set');
  return { sessions, nativeByGraphId };
}

function selectSimilarityEdges(links, nativeByGraphId) {
  const unique = new Map();
  for (const link of links) {
    if (link.kind !== 'similarity') continue;
    const source = nativeByGraphId.get(link.source);
    const target = nativeByGraphId.get(link.target);
    if (!source || !target || source === target) continue;
    const [from, to] = [source, target].sort();
    const weight = link.weight;
    assert(Number.isFinite(weight) && weight >= 0 && weight <= 1, 'Invalid historical similarity weight');
    const key = JSON.stringify([from, to]);
    if (weight > (unique.get(key)?.weight ?? -1)) unique.set(key, { from, to, weight });
  }
  const edges = [...unique.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  assert(edges.length <= MAX_EDGES, 'Selected similarity graph exceeds the importer limit');
  return edges;
}

function publish(output, body) {
  function verifyExisting() {
    assert((fs.lstatSync(output).mode & 0o777) === 0o600 && body === safeRead(output, 8 * MIB),
      'Output already exists with different or nonprivate contents');
  }
  if (fs.existsSync(output)) return verifyExisting();
  const dir = fs.mkdtempSync(path.join(path.dirname(output), '.session-insights-'));
  const staged = path.join(dir, 'bundle.json');
  try {
    fs.writeFileSync(staged, body, { flag: 'wx', mode: 0o600, flush: true });
    fs.linkSync(staged, output);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    verifyExisting();
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

function exportLocalSessionInsights({ graph, analysis, capture, 'source-id': sourceId, output }) {
  assert([graph, analysis, output].every(value => typeof value === 'string' && path.isAbsolute(value)) &&
    Array.isArray(capture) && capture.length > 0 && capture.length <= 8 && capture.every(value => path.isAbsolute(value)) &&
    CODEX_SOURCE.test(sourceId), 'Pass absolute --graph, --analysis, --capture and --output paths with an exact --source-id');
  const snapshot = readFrozenSnapshot(graph, analysis);
  const { sessions, nativeByGraphId } = selectLocalSessions({
    snapshot, captures: capture, deviceId: localDeviceId(), sourceId
  });
  const edges = selectSimilarityEdges(snapshot.links, nativeByGraphId);
  const body = JSON.stringify({ schema: SCHEMA, sourceId, analyzedAt: snapshot.analyzedAt, sessions, edges }) + '\n';
  publish(output, body);
  return { sessions: sessions.length, clustered: sessions.filter(row => row.clusterId !== null).length,
    clusters: new Set(sessions.map(row => row.clusterId).filter(Boolean)).size, edges: edges.length,
    analyzedAt: snapshot.analyzedAt, sha256: sha(body) };
}

if (require.main === module) {
  const { values } = parseArgs({ options: {
    graph: { type: 'string' }, analysis: { type: 'string' }, capture: { type: 'string', multiple: true },
    'source-id': { type: 'string' }, output: { type: 'string' }
  } });
  console.log(JSON.stringify(exportLocalSessionInsights(values)));
}
module.exports = { exportLocalSessionInsights };
