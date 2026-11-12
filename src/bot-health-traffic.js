'use strict';

// Business-traffic observer for BotActivityHost. Passive only: it records
// retained health events from terminal business executions into the existing
// BotHealthHistory (source:'traffic'). It never calls a model, never probes,
// and never changes the ledger or the executor outcome. Errors are contained
// here and by the host.
const { identityOf } = require('./bot-health-center');
const { validBotId } = require('./persistence');

const HEX64 = /^[0-9a-f]{64}$/;
const SAFE_RUN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const LAYERS = ['binding', 'harness', 'model'];
const HARNESS_STATUS = Object.freeze({ done: 'ok', failed: 'unknown', canceled: 'unknown', interrupted: 'unknown', unknown: 'unknown' });

// Only a complete API configuration is a supported model identity. Native
// (harness-only) bots return no identity and therefore never yield a model sample.
function supportedIdentity(identity) {
  return Boolean(identity && typeof identity === 'object' &&
    ['model', 'baseUrl', 'apiKey'].every(key => typeof identity[key] === 'string' && identity[key].trim()));
}

function latencyOf(startedAt, endedAt) {
  const value = endedAt - startedAt;
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

function createHealthTrafficObserver({ describe, captureOwner, history, now = Date.now } = {}) {
  if (typeof describe !== 'function' || typeof captureOwner !== 'function' || !history || typeof history.record !== 'function') {
    throw new TypeError('health traffic observer requires describe, captureOwner and history.record');
  }
  const clock = () => { const value = Number(now()); return Number.isFinite(value) ? Math.trunc(value) : Date.now(); };

  // Synchronous snapshot taken before the first ledger await. Persists no
  // raw describe/config, prompt, result text, error message or credential.
  function capture(input, meta) {
    const bot = input?.bot;
    if (!bot || typeof bot !== 'object' || !validBotId(bot.id) || meta?.botId !== bot.id) return null;
    // These entries share the saved local personal Bot binding. Other owners
    // need their own captured identity; do not attribute their work to it.
    if ((bot.executionLocation && bot.executionLocation !== 'local') || bot.orgSpaceId || bot.workspaceInstanceId ||
        input.spaceId || input.threadId || !['chat', 'task', 'external-service', 'game-model'].includes(input.source)) return null;
    if (!SAFE_RUN.test(String(input.runId || ''))) return null;
    if (!Number.isSafeInteger(meta.startedAt) || meta.startedAt <= 0) return null;
    const info = describe(bot);
    const owner = captureOwner(bot);
    const keys = owner?.layerIdentityKeys && typeof owner.layerIdentityKeys === 'object' ? owner.layerIdentityKeys : {};
    const layerIdentityKeys = {};
    for (const layer of LAYERS) {
      if (typeof keys[layer] === 'string' && HEX64.test(keys[layer])) layerIdentityKeys[layer] = keys[layer];
    }
    // The harness layer is the required anchor for business traffic.
    if (!layerIdentityKeys.harness) return null;
    const identity = info?.identity;
    const modelIdentityKey = supportedIdentity(identity) ? identityOf(identity) : '';
    return Object.freeze({
      botId: bot.id,
      layerIdentityKeys: Object.freeze(layerIdentityKeys),
      modelIdentityKey,
      runId: input.runId,
      kind: meta.kind,
      startedAt: meta.startedAt,
      capturedAt: clock(),
    });
  }

  // Terminal settlement. Called once by the host after a durable ledger finish.
  // Each record is independent: one failing write cannot suppress the other.
  function settled(captured, { id, input, patch, error } = {}) {
    if (!captured || !patch || !HEX64.test(captured.layerIdentityKeys?.harness || '')) return [];
    const receipts = [];
    const record = (sample) => { try { receipts.push(history.record(sample)); } catch (_) { receipts.push({ recorded: false, reason: 'record_failed' }); } };
    const base = { botId: captured.botId, source: 'traffic', runId: captured.runId, at: patch.endedAt,
      triggerReason: 'business-execution', latencyMs: null };
    record({ ...base, layer: 'harness', phase: 'execution', status: HARNESS_STATUS[patch.status] || 'unknown',
      ...(patch.status === 'failed' ? { errorClass: 'execution_failed' } : {}),
      modelIdentityKey: captured.layerIdentityKeys.harness, observationId: id + ':harness' });
    if (captured.kind === 'model-request' && HEX64.test(captured.modelIdentityKey)) {
      const sample = { ...base, layer: 'model', phase: 'model_request', modelIdentityKey: captured.modelIdentityKey,
        observationId: id + ':model', status: 'unknown', errorClass: null, httpStatus: null, latencyMs: null };
      if (patch.status === 'done') {
        sample.status = 'ok';
        sample.latencyMs = latencyOf(captured.startedAt, patch.endedAt);
      } else if (patch.status === 'failed' && error?.code === 'API_ERROR' && Number.isInteger(error.status) &&
          error.status >= 400 && error.status <= 599) {
        sample.status = 'down';
        sample.httpStatus = error.status;
        sample.errorClass = 'http_' + error.status;
      }
      record(sample);
    }
    return receipts;
  }

  return { capture, settled };
}

module.exports = { createHealthTrafficObserver, supportedIdentity };
