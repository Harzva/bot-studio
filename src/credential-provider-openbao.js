'use strict';

const ID = /^[a-f0-9]{32}$/;
const CONNECTION = /^ac_[a-f0-9]{32}$/;
const SEGMENT = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_BODY = 64 * 1024;
const MAX_TOKEN = 16 * 1024;
const NOT_FOUND = Symbol('not-found');
const MAX_CLOSE_ATTEMPTS = 3;
const MESSAGES = Object.freeze({
  CREDENTIAL_INVALID: 'Credential input or response is invalid.',
  CREDENTIAL_UNAVAILABLE: 'Credential service is unavailable.',
  CREDENTIAL_CONFLICT: 'Credential generation conflicts with existing data.',
  ABORT_ERR: 'Credential operation was cancelled.'
});
const failure = code => Object.assign(new Error(MESSAGES[code]), { code });
const plain = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const exact = (value, keys) => plain(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const tokenValid = value => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= MAX_TOKEN && !/[\r\n\0]/.test(value);
const cancelBody = response => { try { Promise.resolve(response?.body?.cancel()).catch(() => {}); } catch {} };

/** KV v2 immutable generations. The caller owns authorization and durable intent;
 * this adapter never caches tokens or exposes server errors. Token creation is
 * CAS zero only; bounded cleanup CAS retries retain a permanent tombstone. */
class OpenBaoCredentialProvider {
  #address; #mount; #ownerId; #tokenProvider; #fetch; #timeout;
  #probeSequence = 0;
  #availability = { configured: true, ready: false, verifiedAt: null, checkedAt: null, code: 'CREDENTIAL_UNVERIFIED' };

  constructor({ address, mount = 'openbot', ownerId, tokenProvider, fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
    try {
      if (typeof address !== 'string' || address.length > 2048 || !SEGMENT.test(mount) || !SEGMENT.test(ownerId) ||
          typeof ownerId !== 'string' || typeof mount !== 'string' || typeof tokenProvider !== 'function' ||
          typeof fetchImpl !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw 0;
      const url = new URL(address);
      if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
          !['http:', 'https:'].includes(url.protocol) ||
          url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw 0;
      // Reject URL parser normalization of credentials, dot paths and whitespace.
      if (!/^https?:\/\/[^/\s?#]+\/?$/.test(address) || address.includes('\\')) throw 0;
      this.#address = url.origin;
      this.#mount = mount; this.#ownerId = ownerId; this.#tokenProvider = tokenProvider;
      this.#fetch = fetchImpl; this.#timeout = timeoutMs;
    } catch { throw failure('CREDENTIAL_INVALID'); }
  }

  // Configuration does not prove a usable token or unsealed backend. This is
  // the last explicit probe result, including its observation timestamps.
  status() { return { backend: 'openbao', ...this.#availability }; }

  async probe({ signal } = {}) {
    const sequence = ++this.#probeSequence;
    // A reserved, non-secret generation uses the same scoped metadata ACL as
    // normal connections. No health/admin/token-lookup permission is required.
    const probePath = `metadata/owners/${this.#ownerId}/connections/ac_${'0'.repeat(32)}/${'0'.repeat(32)}`;
    try {
      await this.#request('GET', probePath, { signal, allow404: true });
      if (sequence === this.#probeSequence) this.#availability = { configured: true, ready: true,
        verifiedAt: Date.now(), checkedAt: Date.now(), code: null };
      return this.status();
    } catch (error) {
      if (sequence === this.#probeSequence) this.#availability = { configured: true, ready: false,
        verifiedAt: this.#availability.verifiedAt, checkedAt: Date.now(), code: 'CREDENTIAL_UNAVAILABLE' };
      throw failure(error?.code === 'ABORT_ERR' ? 'ABORT_ERR' : 'CREDENTIAL_UNAVAILABLE');
    }
  }

  // Candidate only: persistence/authorization state must distinguish this from
  // a confirmed put. It permits cleanup when the write acknowledgement is lost.
  reference({ connectionId, generation, operationId } = {}) {
    const path = this.#path(connectionId, generation);
    if (typeof operationId !== 'string' || !ID.test(operationId)) throw failure('CREDENTIAL_INVALID');
    return Object.freeze({ backend: 'openbao', path, version: 1, generation, operationId });
  }

  #path(connectionId, generation) {
    if (typeof connectionId !== 'string' || !CONNECTION.test(connectionId) || typeof generation !== 'string' || !ID.test(generation)) throw failure('CREDENTIAL_INVALID');
    return `owners/${this.#ownerId}/connections/${connectionId}/${generation}`;
  }

  #reference(ref) {
    if (!exact(ref, ['backend', 'path', 'version', 'generation', 'operationId']) || ref.backend !== 'openbao' ||
        typeof ref.generation !== 'string' || !ID.test(ref.generation) || typeof ref.operationId !== 'string' || !ID.test(ref.operationId) ||
        ref.version !== 1 || typeof ref.path !== 'string') throw failure('CREDENTIAL_INVALID');
    const parts = ref.path.split('/');
    if (parts.length !== 5 || ref.path !== this.#path(parts[3], ref.generation)) throw failure('CREDENTIAL_INVALID');
    return { ...ref };
  }

  #record(body, ref) {
    const metadata = body?.data?.metadata, data = body?.data?.data;
    if (!plain(metadata) || metadata.version !== ref.version || metadata.destroyed !== false || metadata.deletion_time !== '' ||
        !exact(data, ['accessToken', 'operationId', 'generation']) || !tokenValid(data.accessToken) ||
        data.operationId !== ref.operationId || data.generation !== ref.generation) throw failure('CREDENTIAL_INVALID');
    return { accessToken: data.accessToken };
  }

  async #request(method, endpoint, { data, signal, allow404 = false } = {}) {
    if (signal !== undefined && (!signal || typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) throw failure('CREDENTIAL_INVALID');
    if (signal?.aborted) throw failure('ABORT_ERR');
    const controller = new AbortController();
    let stopCode, timer, response, reader, rejectStop;
    const stopped = new Promise((_, reject) => { rejectStop = reject; });
    const stop = code => {
      if (stopCode) return;
      stopCode = code; controller.abort();
      try { Promise.resolve(reader?.cancel()).catch(() => {}); } catch {}
      if (!reader) cancelBody(response);
      rejectStop(failure(code));
    };
    const onAbort = () => stop('ABORT_ERR');
    const check = () => { if (stopCode) throw failure(stopCode); };
    signal?.addEventListener('abort', onAbort, { once: true });
    // Account for an abort between the initial check and listener registration.
    if (signal?.aborted) stop('ABORT_ERR');
    timer = setTimeout(() => stop('CREDENTIAL_UNAVAILABLE'), this.#timeout);
    const task = (async () => {
      check();
      const token = await this.#tokenProvider();
      check();
      if (!tokenValid(token)) throw failure('CREDENTIAL_UNAVAILABLE');
      response = await this.#fetch(`${this.#address}/v1/${this.#mount}/${endpoint}`, {
        method, redirect: 'manual', signal: controller.signal,
        headers: { 'X-Vault-Token': token, 'Content-Type': 'application/json' },
        ...(data === undefined ? {} : { body: JSON.stringify(data) })
      });
      if (stopCode) { cancelBody(response); check(); }
      // Never follow redirects, even if a substituted transport ignores manual.
      if (!response || response.redirected || !Number.isInteger(response.status) || response.status >= 300 && response.status < 400) throw failure('CREDENTIAL_UNAVAILABLE');
      if (allow404 && response.status === 404) return NOT_FOUND;
      if (response.status < 200 || response.status >= 300) {
        const code = response.status === 400 || response.status === 409 ? 'CREDENTIAL_CONFLICT' : 'CREDENTIAL_UNAVAILABLE';
        throw failure(code);
      }
      if (response.status === 204) return null;
      const length = response.headers?.get('content-length');
      if (length !== null && length !== undefined && (!/^\d+$/.test(length) || Number(length) > MAX_BODY)) throw failure('CREDENTIAL_INVALID');
      if (!response.body || typeof response.body.getReader !== 'function') throw failure('CREDENTIAL_INVALID');
      reader = response.body.getReader();
      const chunks = []; let bytes = 0;
      while (true) {
        const { done, value } = await reader.read(); check();
        if (done) break;
        if (!(value instanceof Uint8Array) || (bytes += value.byteLength) > MAX_BODY) throw failure('CREDENTIAL_INVALID');
        chunks.push(value);
      }
      check();
      try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes))); }
      catch { throw failure('CREDENTIAL_INVALID'); }
    })();
    try { return await Promise.race([task, stopped]); }
    catch (error) {
      const code = stopCode || (Object.hasOwn(MESSAGES, error?.code) ? error.code : 'CREDENTIAL_UNAVAILABLE');
      if (code === 'CREDENTIAL_UNAVAILABLE') this.#availability = { configured: true, ready: false,
        verifiedAt: this.#availability.verifiedAt, checkedAt: Date.now(), code: 'CREDENTIAL_UNAVAILABLE' };
      throw failure(code);
    }
    finally {
      clearTimeout(timer); signal?.removeEventListener('abort', onAbort);
      if (reader) { try { Promise.resolve(reader.cancel()).catch(() => {}); } catch {} }
      else cancelBody(response);
    }
  }

  async put({ connectionId, generation, operationId, accessToken, signal } = {}) {
    const ref = this.reference({ connectionId, generation, operationId });
    const { path } = ref;
    if (!tokenValid(accessToken)) throw failure('CREDENTIAL_INVALID');
    try {
      const body = await this.#request('POST', `data/${path}`, { data: { options: { cas: 0 }, data: { accessToken, operationId, generation } }, signal });
      if (!plain(body?.data) || body.data.version !== 1 || body.data.destroyed !== false || body.data.deletion_time !== '') throw failure('CREDENTIAL_INVALID');
      return ref;
    } catch (error) {
      if (error.code === 'ABORT_ERR' || signal?.aborted) throw failure('ABORT_ERR');
      // A lost response can mean a committed CAS write. Read once, never write
      // again; matching both intent IDs and bytes is the only recovery proof.
      try {
        const body = await this.#request('GET', `data/${path}`, { signal });
        const existing = this.#record(body, ref);
        if (existing.accessToken !== accessToken) throw failure('CREDENTIAL_CONFLICT');
        return ref;
      } catch (recoveryError) {
        if (recoveryError.code === 'ABORT_ERR') throw failure('ABORT_ERR');
        if (recoveryError.code === 'CREDENTIAL_INVALID' || recoveryError.code === 'CREDENTIAL_CONFLICT') throw failure('CREDENTIAL_CONFLICT');
        throw failure(error.code);
      }
    }
  }

  async read({ credentialRef, signal } = {}) {
    const ref = this.#reference(credentialRef);
    return this.#record(await this.#request('GET', `data/${ref.path}?version=${ref.version}`, { signal }), ref);
  }

  async #closeState(ref, signal) {
    const body = await this.#request('GET', `metadata/${ref.path}`, { signal, allow404: true });
    if (body === NOT_FOUND) return { version: 0, closed: false };
    const metadata = body?.data;
    // Immutable generation paths have at most an original v1 plus a tombstone
    // v2, or only a tombstone v1 when cancellation beats the original write.
    if (!plain(metadata) || !Number.isSafeInteger(metadata.current_version) ||
        metadata.current_version < 1 || metadata.current_version > 2 || !plain(metadata.versions) ||
        Object.keys(metadata.versions).length !== metadata.current_version ||
        !Array.from({ length: metadata.current_version }, (_, i) => String(i + 1)).every(version =>
          plain(metadata.versions[version]))) throw failure('CREDENTIAL_INVALID');
    const version = metadata.current_version;
    const current = await this.#request('GET', `data/${ref.path}?version=${version}`, { signal });
    const currentMeta = current?.data?.metadata, data = current?.data?.data;
    if (!plain(currentMeta) || currentMeta.version !== version || currentMeta.destroyed !== false ||
        currentMeta.deletion_time !== '') throw failure('CREDENTIAL_INVALID');
    if (exact(data, ['operationId', 'generation', 'revoked']) && data.revoked === true &&
        data.operationId === ref.operationId && data.generation === ref.generation) return { version, closed: true };
    // Unknown records must never be overwritten or destroyed merely because a
    // caller possesses a syntactically valid candidate reference.
    if (version !== 1) throw failure('CREDENTIAL_CONFLICT');
    try { this.#record(current, ref); }
    catch { throw failure('CREDENTIAL_CONFLICT'); }
    return { version, closed: false };
  }

  async destroy({ credentialRef, signal } = {}) {
    const ref = this.#reference(credentialRef);
    let writeError;
    for (let attempt = 0; attempt <= MAX_CLOSE_ATTEMPTS; attempt++) {
      const state = await this.#closeState(ref, signal);
      if (state.closed) {
        // Keep metadata and the current tombstone forever. Deleting metadata
        // would reopen CAS zero to a previously cancelled, late original PUT.
        const versions = Array.from({ length: state.version - 1 }, (_, i) => i + 1);
        if (versions.length) await this.#request('POST', `destroy/${ref.path}`, { data: { versions }, signal });
        return;
      }
      // After a lost/invalid acknowledgement, only a definitively observed
      // tombstone proves completion. Do not turn auth/network errors into CAS
      // retries; only an explicit conflict permits a bounded reread/retry.
      if (writeError && writeError.code !== 'CREDENTIAL_CONFLICT') throw writeError;
      if (attempt === MAX_CLOSE_ATTEMPTS) throw writeError || failure('CREDENTIAL_CONFLICT');
      try {
        const body = await this.#request('POST', `data/${ref.path}`, {
          data: { options: { cas: state.version }, data: { operationId: ref.operationId, generation: ref.generation, revoked: true } }, signal
        });
        if (!plain(body?.data) || body.data.version !== state.version + 1 || body.data.destroyed !== false || body.data.deletion_time !== '') throw failure('CREDENTIAL_INVALID');
        // Even a valid acknowledgement requires exact durable readback before
        // prior-version destruction, so no synthetic ack can confirm closure.
        writeError = failure('CREDENTIAL_UNAVAILABLE');
      } catch (error) {
        if (error.code === 'ABORT_ERR' || signal?.aborted) throw failure('ABORT_ERR');
        writeError = error;
      }
    }
  }
}

module.exports = { OpenBaoCredentialProvider };
