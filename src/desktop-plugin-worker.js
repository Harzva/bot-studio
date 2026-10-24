'use strict';

// Trusted launcher in the host distribution; downloaded code runs only here.
// This is a crash boundary, not an OS sandbox for malicious JavaScript.
const { pathToFileURL } = require('node:url');
const crypto = require('node:crypto');
const { canonical, fields, plain, HOST_API_VERSION } = require('./desktop-plugin-contract');
let session, epoch, plugin, initialized = false, closing = false;
const calls = new Map(), brokers = new Map();
function send(type, body = {}) {
  const value = { v: 1, session, epoch, type, ...body }; canonical(value);
  if (process.connected) process.send(value, error => { if (error) process.exit(1); });
}
function errorData(error) { return { code: String(error?.code || 'DESKTOP_PLUGIN_FAILED').slice(0,100), message: String(error?.message || error).slice(0,500) }; }
async function receive(raw) {
  canonical(raw); const m = plain(raw);
  if (!initialized) {
    fields(m, ['v', 'type', 'session', 'epoch', 'entry']);
    if (m.v !== 1 || m.type !== 'init' || typeof m.entry !== 'string' || typeof m.session !== 'string' || !Number.isSafeInteger(m.epoch)) throw new Error('Invalid worker initialization');
    initialized = true; session = m.session; epoch = m.epoch;
    const imported = await import(pathToFileURL(m.entry).href), create = imported.createPlugin || imported.default?.createPlugin;
    if (typeof create !== 'function') throw new Error('Plugin must export createPlugin');
    // Preparation/health cannot call the privileged host broker.
    plugin = await create(Object.freeze({ apiVersion: HOST_API_VERSION }));
    if (!plugin || typeof plugin.invoke !== 'function') throw new Error('Plugin must provide invoke');
    if (plugin.health) await plugin.health();
    send('ready'); return;
  }
  if (m.v !== 1 || m.session !== session || m.epoch !== epoch) throw new Error('Worker session mismatch');
  if (m.type === 'broker-result') {
    fields(m, ['v', 'session', 'epoch', 'type', 'id', 'ok', 'value'], ['v', 'session', 'epoch', 'type', 'id', 'ok', 'value']);
    const p = brokers.get(m.id); if (!p) return; brokers.delete(m.id);
    m.ok ? p.resolve(m.value) : p.reject(Object.assign(new Error(m.value.message), { code: m.value.code })); return;
  }
  if (m.type === 'cancel') {
    fields(m, ['v', 'session', 'epoch', 'type', 'id']); calls.get(m.id)?.abort(); return;
  }
  if (m.type === 'close') {
    fields(m, ['v', 'session', 'epoch', 'type']); closing = true;
    for (const c of calls.values()) c.abort();
    if (plugin?.close) await plugin.close();
    send('closed'); process.disconnect(); return;
  }
  fields(m, ['v', 'session', 'epoch', 'type', 'id', 'method', 'input']);
  if (m.type !== 'invoke' || closing || !plugin || typeof m.id !== 'string' || calls.has(m.id) || calls.size >= 8) throw new Error('Invalid plugin invocation');
  const abort = new AbortController(); calls.set(m.id, abort);
  const context = Object.freeze({ signal: abort.signal, call(service, input) {
    if (closing || abort.signal.aborted || !calls.has(m.id)) return Promise.reject(Object.assign(new Error('Invocation is closed'), { code: 'DESKTOP_PLUGIN_CANCELLED' }));
    if (brokers.size >= 32) return Promise.reject(new Error('Plugin broker request limit reached'));
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      brokers.set(id, { resolve, reject });
      try { send('broker', { id, call: m.id, service, input }); } catch (e) { brokers.delete(id); reject(e); }
    });
  } });
  try { send('result', { id: m.id, ok: true, value: plain(await plugin.invoke(m.method, m.input, context)) }); }
  catch (e) { send('result', { id: m.id, ok: false, value: errorData(e) }); }
  finally { calls.delete(m.id); }
}
process.on('message', message => { receive(message).catch(error => { try { send('fatal', { error: errorData(error) }); } finally { process.exitCode = 1; if (process.connected) process.disconnect(); } }); });
process.on('disconnect', () => process.exit(closing ? 0 : 1));
