'use strict';
const crypto = require('node:crypto');
const failure = code => Object.assign(new Error(code), { code });
const PREFIX = '/api/auth/team-sso';

// Host-only pending state. Verifiers, flow URLs and session tokens never enter IPC.
class HumanTeamSSOClient {
  #snapshot; #http; #accept; #pending = null; #poll = null; #closed = false;
  constructor({ snapshot, http, accept }) { this.#snapshot = snapshot; this.#http = http; this.#accept = accept; }
  #current(flow) {
    if (this.#closed || this.#pending !== flow) return false;
    try { return this.#snapshot().generation === flow.snapshot.generation; } catch { return false; }
  }
  async providers() {
    const snapshot = this.#snapshot();
    const { data } = await this.#http(snapshot.identityURL + PREFIX + '/providers');
    if (snapshot.generation !== this.#snapshot().generation) throw failure('HT_CLIENT_SESSION_CHANGED');
    if (!Array.isArray(data?.providers) || data.providers.length > 8 || data.providers.some(provider =>
      typeof provider?.id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(provider.id) ||
      typeof provider.name !== 'string' || !provider.name.trim() || provider.name.length > 100) ||
      new Set(data.providers.map(provider => provider.id)).size !== data.providers.length) throw failure('HT_CLIENT_INVALID_RESPONSE');
    return { ok: true, providers: data.providers.map(({ id, name }) => ({ id, name })) };
  }
  async begin({ providerId }) {
    const snapshot = this.#snapshot();
    if (snapshot.token) throw failure('HT_CLIENT_SIGN_OUT_REQUIRED');
    if (this.#closed) throw failure('HT_CLIENT_CLOSED');
    if (this.#pending) throw failure('HT_SSO_PENDING');
    if (typeof providerId !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(providerId)) throw failure('HT_CLIENT_INVALID_INPUT');
    const flow = { snapshot, verifier: crypto.randomBytes(32).toString('base64url'), controller: new AbortController() };
    this.#pending = flow;
    try {
      const { data } = await this.#http(snapshot.identityURL + PREFIX + '/start', { body: {
        providerId, codeChallenge: crypto.createHash('sha256').update(flow.verifier).digest('base64url'),
      }, signal: flow.controller.signal });
      if (typeof data?.flowId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.flowId) ||
          typeof data.authorizationURL !== 'string' || typeof data.confirmationCode !== 'string' || !/^\d{6}$/.test(data.confirmationCode) ||
          !Number.isFinite(Date.parse(data.expiresAt)) || Date.parse(data.expiresAt) <= Date.now() ||
          Date.parse(data.expiresAt) > Date.now() + 600000) throw failure('HT_CLIENT_INVALID_RESPONSE');
      flow.id = data.flowId;
      const target = new URL(data.authorizationURL);
      if (target.origin !== snapshot.identityURL || target.username || target.password || target.hash ||
          target.pathname !== PREFIX + '/launch' || target.searchParams.get('flow') !== flow.id ||
          [...target.searchParams].length !== 1) throw failure('HT_CLIENT_INVALID_RESPONSE');
      if (!this.#current(flow)) throw failure('HT_SSO_CANCELLED');
      flow.expiresAt = Date.parse(data.expiresAt);
      return { ok: true, pending: true, authorizationURL: target.href,
        confirmationCode: data.confirmationCode, expiresAt: data.expiresAt };
    } catch (error) {
      const current = this.#current(flow);
      if (this.#pending === flow) this.#pending = null;
      await this.#revoke(flow);
      if (!current) throw failure('HT_SSO_CANCELLED');
      throw error;
    }
  }
  async #revoke(flow) {
    if (!flow?.id) return;
    try { await this.#http(flow.snapshot.identityURL + PREFIX + '/cancel', {
      body: { flowId: flow.id, codeVerifier: flow.verifier },
    }); } catch { /* Local cancellation is final; pending server credentials expire. */ }
  }
  cancel() {
    const flow = this.#pending;
    this.#pending = null;
    this.#poll = null;
    flow?.controller.abort();
    return this.#revoke(flow).then(() => ({ ok: true }));
  }
  poll() {
    if (this.#poll) return this.#poll;
    const flow = this.#pending;
    if (!flow?.id || !this.#current(flow)) return Promise.reject(failure('HT_SSO_CANCELLED'));
    const task = (async () => {
      try {
        if (flow.expiresAt <= Date.now()) throw failure('HT_SSO_EXPIRED');
        const response = await this.#http(flow.snapshot.identityURL + PREFIX + '/poll', {
          body: { flowId: flow.id, codeVerifier: flow.verifier }, signal: flow.controller.signal,
        });
        if (!this.#current(flow)) throw failure('HT_SSO_CANCELLED');
        if (response.data?.pending === true) return { ok: true, pending: true };
        if (response.data?.pending !== false) throw failure('HT_CLIENT_INVALID_RESPONSE');
        const result = await this.#accept(flow.snapshot, response.headers.get('set-auth-token'), () => this.#current(flow));
        this.#pending = null;
        return result;
      } catch (error) {
        const current = this.#current(flow);
        if (this.#pending === flow) this.#pending = null;
        await this.#revoke(flow);
        if (!current) throw failure('HT_SSO_CANCELLED');
        throw error;
      } finally { if (this.#poll === task) this.#poll = null; }
    })();
    this.#poll = task;
    return task;
  }
  close() { this.#closed = true; void this.cancel(); }
}
module.exports = { HumanTeamSSOClient };
