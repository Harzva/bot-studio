import { ENDPOINTS, SSE_TOPIC_LIST, buildEndpointPath } from '/shared/contract.js';

function appendQuery(path, query) {
  if (!query || typeof query !== 'object') return path;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') {
      params.set(k, String(v));
    }
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

export function createTransport() {
  let csrfToken = null;
  let eventSource = null;
  let lastSeq = -1;
  let connected = false;
  const eventListeners = new Set();
  const connectionListeners = new Set();

  function notifyConnection(status) {
    connected = status === 'open';
    for (const fn of connectionListeners) {
      try {
        fn({ status, connected });
      } catch (_) {}
    }
  }

  function dispatchFrame(raw) {
    if (!raw || typeof raw !== 'object') return;
    if (Number.isInteger(raw.seq)) {
      if (raw.seq <= lastSeq && raw.topic !== 'hello' && raw.topic !== 'heartbeat') {
        return;
      }
      if (raw.seq > lastSeq) {
        lastSeq = raw.seq;
      }
    }
    for (const handler of eventListeners) {
      try {
        handler(raw);
      } catch (_) {}
    }
  }

  function handleSseMessage(ev) {
    if (!ev || typeof ev.data !== 'string' || !ev.data.trim()) return;
    try {
      const frame = JSON.parse(ev.data);
      if (!frame.topic && ev.type && ev.type !== 'message') {
        frame.topic = ev.type;
      }
      dispatchFrame(frame);
    } catch (_) {}
  }

  function connectEvents() {
    if (eventSource && eventSource.readyState !== EventSource.CLOSED) {
      return eventSource;
    }
    const url = lastSeq >= 0
      ? appendQuery(ENDPOINTS.EVENTS, { sinceSeq: lastSeq })
      : ENDPOINTS.EVENTS;
    eventSource = new EventSource(url, { withCredentials: true });
    eventSource.onopen = () => notifyConnection('open');
    eventSource.onerror = () => notifyConnection('reconnecting');
    eventSource.onmessage = handleSseMessage;
    for (const topic of SSE_TOPIC_LIST) {
      eventSource.addEventListener(topic, handleSseMessage);
    }
    return eventSource;
  }

  function disconnectEvents() {
    if (!eventSource) return;
    try {
      eventSource.close();
    } catch (_) {}
    eventSource = null;
    notifyConnection('closed');
  }

  function onEvent(handler) {
    if (typeof handler !== 'function') return () => {};
    eventListeners.add(handler);
    return () => eventListeners.delete(handler);
  }

  function onConnectionChange(handler) {
    if (typeof handler !== 'function') return () => {};
    connectionListeners.add(handler);
    return () => connectionListeners.delete(handler);
  }

  async function request(method, path, body, options = {}) {
    const upper = String(method || 'GET').toUpperCase();
    const isMutating = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(upper);
    const headers = { Accept: 'application/json' };

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (isMutating) {
      if (!csrfToken && !options._skipSessionPrime) {
        await getSession({ signal: options.signal }).catch(() => null);
      options.signal?.throwIfAborted();
      }
      if (csrfToken) {
        headers['X-BS-CSRF'] = csrfToken;
      }
    }

    const res = await fetch(path, {
      method: upper,
      credentials: 'same-origin',
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: options.signal,
    });

    let data = null;
    const text = await res.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (_) {
        data = { ok: res.ok, raw: text };
      }
    }

    if (res.status === 403 && isMutating && !options._csrfRetried && data?.code && /CSRF/i.test(data.code)) {
      await getSession({ signal: options.signal }).catch(() => null);
      options.signal?.throwIfAborted();
      return request(method, path, body, { ...options, _csrfRetried: true });
    }

    if (!res.ok) {
      const err = new Error(data?.message || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = data?.code || `HTTP_${res.status}`;
      err.data = data;
      throw err;
    }
    return data ?? { ok: true };
  }

  async function getSession({ signal } = {}) {
    const data = await request('GET', ENDPOINTS.SESSION, undefined, { _skipSessionPrime: true, signal });
    if (data && typeof data.csrfToken === 'string' && data.csrfToken) {
      csrfToken = data.csrfToken;
    }
    return data;
  }

  async function bootstrapWithSecret(secret) {
    if (typeof secret !== 'string' || !/^[a-f0-9]{64}$/i.test(secret.trim())) {
      return null;
    }
    const res = await fetch(ENDPOINTS.AUTH_BOOTSTRAP, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${secret.trim()}`,
      },
    });

    let data = null;
    const text = await res.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (_) {
        data = { ok: res.ok, raw: text };
      }
    }

    if (!res.ok) {
      const err = new Error(data?.message || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = data?.code || `HTTP_${res.status}`;
      err.data = data;
      throw err;
    }
    if (data && typeof data.csrfToken === 'string' && data.csrfToken) {
      csrfToken = data.csrfToken;
    }
    return data ?? { ok: true };
  }

  return {
    getCsrfToken: () => csrfToken,
    isConnected: () => connected,
    connectEvents,
    disconnectEvents,
    onEvent,
    onConnectionChange,

    getSession,
    bootstrapWithSecret,
    nativeHandoff: (payload, options) => request('POST', ENDPOINTS.NATIVE_HANDOFF, payload, options),
    nativeHandoffStatus: () => request('GET', ENDPOINTS.NATIVE_HANDOFF_STATUS),
    listBots: () => request('GET', ENDPOINTS.BOTS),
    getBot: (id) => request('GET', buildEndpointPath(ENDPOINTS.BOT_DETAIL, { id })),
    createBot: (payload) => request('POST', ENDPOINTS.BOTS, payload || {}),
    updateBot: (id, patch) => request('PATCH', buildEndpointPath(ENDPOINTS.BOT_DETAIL, { id }), patch || {}),
    deleteBot: (id) => request('DELETE', buildEndpointPath(ENDPOINTS.BOT_DETAIL, { id })),

    startChat: (id, payload) => request('POST', buildEndpointPath(ENDPOINTS.BOT_CHAT, { id }), payload || {}),
    abortRun: (runId) => request('POST', buildEndpointPath(ENDPOINTS.RUN_ABORT, { runId }), {}),

    listSpaces: () => request('GET', ENDPOINTS.SPACES),
    listSpaceMessages: (id, query) =>
      request('GET', appendQuery(buildEndpointPath(ENDPOINTS.SPACE_MESSAGES, { id }), query)),
    postSpaceMessage: (id, payload) =>
      request('POST', buildEndpointPath(ENDPOINTS.SPACE_MESSAGES, { id }), payload || {}),

    postBotSpaceFile: (id, payload) =>
      request('POST', `${buildEndpointPath(ENDPOINTS.BOT_DETAIL, { id })}/space/files`, payload || {}),
    postBotSpaceSkill: (id, payload) =>
      request('POST', `${buildEndpointPath(ENDPOINTS.BOT_DETAIL, { id })}/space/skills`, payload || {}),
    postBotSpaceMemory: (id, payload) =>
      request('POST', `${buildEndpointPath(ENDPOINTS.BOT_DETAIL, { id })}/space/memory`, payload || {}),

    listTasks: (query) => request('GET', appendQuery(ENDPOINTS.TASKS, query)),
    getTask: (id) => request('GET', buildEndpointPath(ENDPOINTS.TASK_DETAIL, { id })),
    dispatchTask: (payload) => request('POST', ENDPOINTS.TASKS_DISPATCH, payload || {}),
    cancelTask: (id) => request('POST', buildEndpointPath(ENDPOINTS.TASK_CANCEL, { id }), {}),

    getSkills: () => request('GET', ENDPOINTS.SKILLS),
    getHealthOverview: () => request('GET', ENDPOINTS.HEALTH_OVERVIEW),
    listVaults: () => request('GET', ENDPOINTS.VAULTS),
    getConfig: () => request('GET', ENDPOINTS.CONFIG),
    updateConfig: (patch) => request('PATCH', ENDPOINTS.CONFIG, patch || {}),
    listCasPacks: () => request('GET', ENDPOINTS.CAS_PACKS),
    listCasSlots: () => request('GET', ENDPOINTS.CAS_SLOTS),
    getGovernorStatus: () => request('GET', ENDPOINTS.GOVERNOR_STATUS),
    getControlPlaneOverview: (query) =>
      request('GET', appendQuery(ENDPOINTS.CONTROL_PLANE_OVERVIEW, query)),
  };
}

export default createTransport;
