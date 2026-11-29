import { setTimeout as delay } from 'node:timers/promises'

const TERMINAL = new Set(['done', 'failed', 'canceled', 'interrupted'])
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

export class GatewayError extends Error {
  constructor(code, message) { super(message); this.name = 'GatewayError'; this.code = code }
}

const error = (code, message) => new GatewayError(code, message)
function identifier(value, label) {
  if (typeof value !== 'string' || !ID.test(value)) throw error('INVALID_ARGUMENT', `${label} must be a bounded identifier`)
  return value
}

/** A dedicated integration credential is the authority; callers cannot select a Bot. */
export function createGatewayClient({ url = 'http://127.0.0.1:4718', token, userId = 'owner', fetchImpl = fetch, requestTimeoutMs = 15000 } = {}) {
  let parsed
  try { parsed = new URL(url) } catch { throw error('INVALID_URL', 'Bot Studio Node URL is invalid') }
  if (parsed.username || parsed.password || parsed.search || parsed.hash ||
      !['http:', 'https:'].includes(parsed.protocol)) throw error('INVALID_URL', 'Use an HTTP(S) Node URL without credentials, query or fragment')
  if (parsed.protocol === 'http:' && !LOOPBACK.has(parsed.hostname)) {
    throw error('INSECURE_URL', 'Remote Bot Studio connections require HTTPS; use a local SSH tunnel for HTTP')
  }
  if (typeof token !== 'string' || !token.trim() || /[\r\n]/.test(token)) throw error('MISSING_TOKEN', 'Set a dedicated BOTSTUDIO_INTEGRATION_TOKEN or OPENBOT_INTEGRATION_TOKEN')
  if (typeof userId !== 'string' || !userId.trim() || userId.length > 256 || /[\r\n]/.test(userId)) throw error('INVALID_USER', 'Set a valid integration user identity')
  if (typeof fetchImpl !== 'function') throw error('INVALID_CLIENT', 'A fetch implementation is required')
  const base = parsed.toString().replace(/\/+$/, '')
  const timeout = Math.min(60000, Math.max(100, Number(requestTimeoutMs) || 15000))

  async function request(route, { method = 'GET', body, signal } = {}) {
    if (signal?.aborted) throw error('ABORTED', 'Bot Studio request canceled')
    const controller = new AbortController()
    let timedOut = false
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeout)
    timer.unref?.()
    try {
      const response = await fetchImpl(base + route, {
        method, redirect: 'error', signal: controller.signal,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
      })
      // Do not expose arbitrary server error bodies, URLs, headers or credentials.
      if (!response.ok) throw error(`HTTP_${response.status}`, response.status === 401 || response.status === 403
        ? 'Bot Studio integration access was denied' : 'Bot Studio Node rejected the request')
      const declared = Number(response.headers.get('content-length') || 0)
      if (declared > 2 * 1024 * 1024) throw error('INVALID_RESPONSE', 'Bot Studio response is too large')
      const chunks = []
      let bytes = 0
      for await (const chunk of response.body || []) {
        bytes += chunk.byteLength
        if (bytes > 2 * 1024 * 1024) { controller.abort(); throw error('INVALID_RESPONSE', 'Bot Studio response is too large') }
        chunks.push(Buffer.from(chunk))
      }
      // Decode chunks together so a UTF-8 code point split across chunks survives.
      const raw = Buffer.concat(chunks).toString('utf8')
      let payload
      try { payload = JSON.parse(raw) } catch { throw error('INVALID_RESPONSE', 'Bot Studio returned an invalid response') }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw error('INVALID_RESPONSE', 'Bot Studio returned an invalid response')
      if (payload.ok !== true) {
        const code = typeof payload.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(payload.code) ? payload.code : 'GATEWAY_REJECTED'
        throw error(code, 'Bot Studio could not accept this operation; check its configuration and task state')
      }
      return payload
    } catch (cause) {
      if (cause instanceof GatewayError) throw cause
      if (timedOut) throw error('REQUEST_TIMEOUT', 'Bot Studio request timed out; query task state before submitting again')
      if (signal?.aborted) throw error('ABORTED', 'Bot Studio request canceled')
      throw error('GATEWAY_UNREACHABLE', 'Bot Studio Node could not be reached')
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
  }

  const client = {
    identity: options => request('/api/v1/integrations/identity', options),
    submit: ({ requestId, conversationId, text }, options = {}) => {
      identifier(requestId, 'requestId'); identifier(conversationId, 'conversationId')
      if (typeof text !== 'string' || !text.trim() || text.length > 6000) throw error('INVALID_ARGUMENT', 'text must contain 1–6000 characters')
      return request('/api/v1/integrations/requests', { ...options, method: 'POST', body: { requestId, conversationId, userId, text } })
    },
    get: (id, options) => request('/api/v1/integrations/requests/' + encodeURIComponent(identifier(id, 'id')), options),
    cancel: (id, options = {}) => request('/api/v1/integrations/requests/' + encodeURIComponent(identifier(id, 'id')) + '/cancel', { ...options, method: 'POST', body: {} }),
    // Leave room for multiple channel workers under the Node's per-IP limit.
    async wait(id, { signal, timeoutMs = 60000, onProgress, pollMs = 1500 } = {}) {
      identifier(id, 'id')
      const deadline = Date.now() + Math.min(900000, Math.max(1, Number(timeoutMs) || 60000))
      while (true) {
        const response = await client.get(id, { signal })
        if (!response.request || typeof response.request.status !== 'string') throw error('INVALID_RESPONSE', 'Bot Studio did not return a task state')
        onProgress?.(response.request)
        if (TERMINAL.has(response.request.status)) return response
        if (Date.now() >= deadline) return { ...response, pending: true }
        try { await delay(Math.min(Math.max(10, Number(pollMs) || 1500), Math.max(1, deadline - Date.now())), undefined, { signal }) }
        catch { throw error('ABORTED', 'Stopped waiting; the Bot Studio task is still available for queries') }
      }
    }
  }
  return client
}
