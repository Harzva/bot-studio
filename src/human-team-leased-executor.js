'use strict';

const protocol = require('./human-team-execution-protocol');

/**
 * Trusted desktop-only execution boundary. A cancelled provider promise still
 * owns this call until it actually settles; AbortSignal alone is never a stop
 * acknowledgement. Neither this helper nor its request callback is a renderer API.
 */
async function runLeasedHumanTeamJob({ job, teamId, deviceId, request, run, signal, assertCurrent, clock = () => performance.now() }) {
  const denied = reason => ({ ok: false, invoked: false, cancelled: true, reason });
  const id = value => typeof value === 'string' && value.length > 0;
  if (!job || job.protocol !== protocol.version) return denied('HT_EXECUTION_UPGRADE_REQUIRED');
  if (!id(teamId) || !id(deviceId) || job.teamId !== teamId || job.deviceId !== deviceId ||
      !id(job.runId) || !id(job.claimNonce) || !Number.isSafeInteger(job.epoch) || job.epoch < 0 ||
      typeof request !== 'function' || typeof run !== 'function' || typeof assertCurrent !== 'function' || typeof clock !== 'function' ||
      signal && (typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
    return denied('HT_AI_CLAIM_INVALID');
  }

  const claim = Object.freeze({ teamId, deviceId, runId: job.runId, claimNonce: job.claimNonce, epoch: job.epoch });
  const execution = new AbortController();
  const requests = new Set();
  let invoked = false, reason, deadline = null, expiryTimer = null, renewTimer = null;
  let renewing = null, finishing = false, previousTime = -Infinity;
  const clearTimers = () => {
    clearTimeout(expiryTimer); clearTimeout(renewTimer);
    expiryTimer = renewTimer = null;
  };
  function revoke(code) {
    if (reason) return;
    reason = code;
    clearTimers();
    execution.abort();
    for (const controller of requests) controller.abort();
    signal?.removeEventListener('abort', outerAbort);
  }
  function now() {
    let value;
    try { value = clock(); } catch (_) { revoke('HT_AI_CLOCK_INVALID'); return NaN; }
    if (!Number.isFinite(value) || value < previousTime) { revoke('HT_AI_CLOCK_INVALID'); return NaN; }
    previousTime = value;
    return value;
  }
  function current() {
    if (reason) return false;
    if (signal?.aborted) { revoke('HT_AI_CANCELLED'); return false; }
    if (job.protocol !== protocol.version || Object.keys(claim).some(key => job[key] !== claim[key])) {
      revoke('HT_AI_CLAIM_CHANGED'); return false;
    }
    try {
      const result = assertCurrent();
      if (result && typeof result.then === 'function') {
        // A promise cannot close the synchronous check-to-invocation boundary.
        Promise.resolve(result).catch(() => {});
        revoke('HT_AI_CONTEXT_CHANGED'); return false;
      }
      if (result === false) { revoke('HT_AI_CONTEXT_CHANGED'); return false; }
    } catch (_) { revoke('HT_AI_CONTEXT_CHANGED'); return false; }
    if (reason || signal?.aborted) { revoke('HT_AI_CANCELLED'); return false; }
    const at = now();
    if (reason) return false;
    if (deadline !== null && at >= deadline) { revoke('HT_AI_LEASE_EXPIRED'); return false; }
    return true;
  }
  function outerAbort() { revoke('HT_AI_CANCELLED'); }
  signal?.addEventListener('abort', outerAbort, { once: true });

  // Requests have their own abort fence even if a faulty transport ignores its
  // signal. This never races or substitutes for the actual run promise.
  function send(action, payload, { until, stopping = false } = {}) {
    const controller = new AbortController();
    return new Promise(resolve => {
      let settled = false, timeout;
      const finish = value => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        controller.signal.removeEventListener('abort', aborted);
        requests.delete(controller);
        resolve(value);
      };
      const aborted = () => finish({ aborted: true });
      controller.signal.addEventListener('abort', aborted, { once: true });
      requests.add(controller);
      if (!stopping && reason) { controller.abort(); return; }
      if (until !== undefined) {
        const remaining = until - now();
        if (reason && !stopping || !(remaining > 0)) {
          if (!stopping) revoke('HT_AI_LEASE_EXPIRED');
          controller.abort(); return;
        }
        timeout = setTimeout(() => {
          if (!stopping) revoke('HT_AI_LEASE_EXPIRED');
          controller.abort();
        }, remaining);
      }
      try {
        Promise.resolve(request(action, payload, { signal: controller.signal })).then(
          value => finish({ value }),
          () => finish({ failed: true })
        );
      } catch (_) { finish({ failed: true }); }
    });
  }
  function armExpiry() {
    clearTimeout(expiryTimer);
    if (!current()) return;
    expiryTimer = setTimeout(() => {
      if (current()) armExpiry(); // Timer rounding must not expire a lease early.
    }, Math.max(1, deadline - now()));
  }
  function acceptLease(response, sentAt, authorization) {
    if (!current()) return false; // The previous deadline remains in force here.
    if (response.aborted) { revoke('HT_AI_CANCELLED'); return false; }
    if (response.failed) { revoke('HT_AI_CONNECTION_FAILED'); return false; }
    const value = response.value;
    if (!value || value.ok !== true) {
      revoke(authorization ? 'HT_AI_AUTHORIZATION_DENIED' : 'HT_AI_LEASE_REVOKED'); return false;
    }
    if (value.protocol !== protocol.version || value.runId !== claim.runId || value.epoch !== claim.epoch ||
        !Number.isFinite(value.leaseMs) || value.leaseMs <= 0 || value.leaseMs > protocol.maxLeaseMs) {
      revoke('HT_AI_LEASE_INVALID'); return false;
    }
    const nextDeadline = sentAt + value.leaseMs;
    if (!Number.isFinite(nextDeadline) || now() >= nextDeadline) { revoke('HT_AI_LEASE_EXPIRED'); return false; }
    if (!current()) return false;
    deadline = nextDeadline;
    armExpiry();
    return !reason;
  }
  function scheduleRenew() {
    clearTimeout(renewTimer);
    if (finishing || !current()) return;
    // Production leases renew every 1000 ms. Shorter valid server leases need a
    // proportionate cadence, including deterministic short-lived test servers.
    const interval = Math.min(protocol.renewIntervalMs, Math.max(1, (deadline - now()) / 3));
    renewTimer = setTimeout(() => { renewTimer = null; void renew(); }, interval);
  }
  function renew() {
    if (renewing) return renewing;
    renewing = (async () => {
      if (!current()) return false;
      const sentAt = now();
      const response = await send('renewAI', { ...claim });
      return acceptLease(response, sentAt, false);
    })().finally(() => {
      renewing = null;
      if (!finishing && !reason) scheduleRenew();
    });
    return renewing;
  }
  async function acknowledgeStopped() {
    // Use a fresh bounded request: the execution signal is intentionally already
    // aborted. The server only records local settlement, never provider shutdown.
    await send('ackAIStopped', { ...claim, reason }, { until: now() + protocol.maxLeaseMs, stopping: true });
  }
  function cancelled() { return { ok: false, invoked, cancelled: true, reason }; }

  try {
    if (current()) {
      const sentAt = now();
      const response = await send('authorizeAI', { ...claim }, { until: sentAt + protocol.maxLeaseMs });
      if (acceptLease(response, sentAt, true) && current()) {
        scheduleRenew();
        let text, failed = false;
        // Do not put an await or a Promise.race between this final synchronous
        // check and run, or between run and observing its actual settlement.
        if (current()) {
          invoked = true;
          try { text = await run({ signal: execution.signal }); if (typeof text !== 'string') failed = true; }
          catch (_) { failed = true; }
        }
        finishing = true;
        clearTimeout(renewTimer); renewTimer = null;
        // A periodic request started before model settlement is not the final
        // confirmation. Drain it, then request a fresh lease for completion.
        if (renewing) await renewing;
        if (current() && await renew() && current()) {
          const response = await send('completeAI', { ...claim, ...(failed ? { error: true } : { text }) });
          if (current()) {
            if (response.failed) revoke('HT_AI_CONNECTION_FAILED');
            else if (response.aborted) revoke('HT_AI_CANCELLED');
            // core.rejectRun records a failed completion as {ok:false,status:
            // 'failed'}. Accept it only for this locally observed model failure;
            // the same shape must never authorize a successful text publication.
            else if (response.value?.ok !== true && !(failed && response.value?.ok === false && response.value.status === 'failed')) revoke('HT_AI_COMPLETE_REJECTED');
            else return { ok: !failed, invoked, cancelled: false, ...(failed ? { reason: 'HT_MODEL_FAILED' } : {}) };
          }
        }
      }
    }
    if (!reason) revoke('HT_AI_CANCELLED');
    await acknowledgeStopped();
    return cancelled();
  } finally {
    clearTimers();
    signal?.removeEventListener('abort', outerAbort);
    for (const controller of requests) controller.abort();
  }
}

module.exports = { runLeasedHumanTeamJob };
