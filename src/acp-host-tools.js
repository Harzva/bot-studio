'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { resolveDshRuntimeModule } = require('./dsh-module');
const fail = (message, code = 'ACP_HOST_DENIED') => Object.assign(new Error(message), { code });
const METHODS = new Set(['fs/write_text_file', 'terminal/create', 'terminal/output', 'terminal/wait_for_exit', 'terminal/kill', 'terminal/release']);
const SAFE_ENV = new Set(['LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'NO_COLOR', 'PAGER', 'GIT_PAGER', 'SHELL', 'GIT_TERMINAL_PROMPT']);
function appendTerminalOutput(entry, text) {
  const bytes = Buffer.from(entry.output + text, 'utf8');
  if (bytes.length <= entry.limit) { entry.output = bytes.toString('utf8'); return; }
  entry.truncated = true;
  let start = bytes.length - entry.limit;
  // Tail windows must start at a UTF-8 code point boundary, not inside a
  // continuation byte. Each pipe's decoder also preserves split chunks.
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  entry.output = bytes.subarray(start).toString('utf8');
}

let modules;
function load() {
  modules ||= Promise.all(['cordis', 'dsh-subprocess-local'].map(name =>
    import(resolveDshRuntimeModule(require.resolve('@deepseek-ai/' + name)))));
  return modules;
}
function fields(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw fail('Invalid ACP host parameters', 'ACP_HOST_INVALID');
}
function text(value, max) { return typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0'); }
function scopedPath(root, requested) {
  if (!text(requested, 4096) || !path.isAbsolute(requested) || requested.split(/[\\/]/).includes('..')) throw fail('Invalid workspace path');
  const target = path.resolve(requested), relative = path.relative(root, target);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw fail('File is outside the bound workspace');
  let current = root;
  const parts = relative.split(path.sep);
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) throw fail('Only physical workspace files are supported');
    } catch (error) { if (error.code !== 'ENOENT' || index < parts.length - 1) throw error; }
  }
  return target;
}

/** ACP protocol adapter only. Official DSH owns managed process ranges; the
 * shared anchored writer and host own file publication, approval and lifetime. */
async function createAcpHostTools({ cwd, signal, guard = () => {}, approve, getSessionId, permissionTimeoutMs = 60000, maxFileBytes = 1048576, env = {} }) {
  if (typeof approve !== 'function') return null;
  const root = fs.realpathSync(cwd);
  if (root !== path.resolve(cwd) || !fs.statSync(root).isDirectory()) throw fail('ACP tools require a physical workspace');
  const [{ Context }, { LocalSubprocessRuntime }] = await load();
  const controller = new AbortController(), control = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const ctx = new Context(), terminals = new Map(), active = new Map();
  let closing = false, closingPromise, effectsPossible = false;
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'openbot-acp-home-'));
  function check(sessionId) {
    control.throwIfAborted();
    if (closing) throw fail('ACP host tools are closing');
    const result = guard();
    if (result === false) throw fail('Host revoked ACP tool authority');
    if (result && typeof result.then === 'function') { Promise.resolve(result).catch(() => {}); throw fail('ACP tool guard must be synchronous'); }
    if (fs.realpathSync(cwd) !== root) throw fail('ACP workspace changed');
    if (sessionId !== undefined && getSessionId && getSessionId() !== sessionId) throw fail('ACP session changed');
  }
  try {
    ctx.plugin(LocalSubprocessRuntime);
    await new Promise(resolve => setImmediate(resolve));
    check();
    if (!ctx.subprocess) throw fail('ACP host services did not initialize');
  } catch (error) { await ctx.fiber.dispose(); fs.rmSync(home, { recursive: true, force: true }); throw error; }

  async function permission(sessionId, title, kind, rawInput, locations, id) {
    check(sessionId);
    const allowed = 'allow-' + randomUUID(), rejected = 'reject-' + randomUUID();
    const deadline = new AbortController(), approvalSignal = AbortSignal.any([control, deadline.signal]);
    let timer, abort;
    const cancelled = new Promise((resolve, reject) => {
      abort = () => reject(approvalSignal.reason || fail('ACP approval cancelled', 'ABORTED'));
      approvalSignal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => deadline.abort(fail('ACP approval timed out', 'ACP_APPROVAL_TIMEOUT')), permissionTimeoutMs);
    });
    try {
      const choice = await Promise.race([Promise.resolve().then(() => { check(sessionId); return approve({ sessionId,
        toolCall: { toolCallId: String(id), title, kind, status: 'pending', rawInput, locations },
        options: [{ optionId: allowed, name: 'Allow once', kind: 'allow_once' }, { optionId: rejected, name: 'Reject once', kind: 'reject_once' }]
      }, { signal: approvalSignal }); }), cancelled]);
      check(sessionId);
      if (choice !== allowed && !(choice?.optionId === allowed && (!choice.kind || choice.kind === 'allow_once'))) throw fail('ACP host operation was not approved');
    } finally { clearTimeout(timer); approvalSignal.removeEventListener('abort', abort); }
  }
  async function join(entry) {
    try {
      entry.handle.terminate();
      await Promise.all([entry.handle.done.catch(() => {}), entry.handle.waitForExit().then(empty => { if (!empty) throw fail('ACP process cleanup incomplete'); })]);
      await entry.streamDone;
    } catch (cause) {
      throw Object.assign(fail('ACP process cleanup could not be confirmed', 'AGENT_CLEANUP_FAILED'), { cause, actionApplied: true });
    }
  }
  function terminal(params) {
    const entry = terminals.get(params.terminalId);
    if (!entry || entry.sessionId !== params.sessionId) throw fail('Unknown terminal for this ACP session');
    return entry;
  }
  async function operation(method, params, id) {
    const live = () => check(params.sessionId);
    live();
    if (!text(params.sessionId, 1024)) throw fail('ACP session is required');
    if (method === 'fs/write_text_file') {
      fields(params, ['sessionId', 'path', 'content', '_meta']);
      if (typeof params.content !== 'string' || params.content.includes('\0') || Buffer.byteLength(params.content) > maxFileBytes) throw fail('Invalid or oversized text content');
      const { prepareScopedWrite, writeScopedText, openScopedFile } = require('./scoped-file-io');
      const targetPath = scopedPath(root, params.path);
      const preparation = await prepareScopedWrite({ root, path: targetPath, signal: control, guard: live });
      live();
      if (preparation.size !== null && preparation.size > maxFileBytes) throw fail('Only bounded text files can be replaced');
      if (preparation.version !== null) {
        const existing = await openScopedFile({ root, path: targetPath, signal: control, guard: live });
        try {
          if (existing.version !== preparation.version) throw fail('File changed before approval');
          const bytes = Buffer.alloc(maxFileBytes + 1); let count = 0;
          while (count < bytes.length) { const got = fs.readSync(existing.fd, bytes, count, bytes.length - count, null); if (!got) break; count += got; }
          if (count > maxFileBytes || bytes.subarray(0, count).includes(0)) throw fail('Only bounded text files can be replaced');
          new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count));
          await existing.verify(); live();
        } finally { await existing.close(); }
      }
      const hash = createHash('sha256').update(params.content).digest('hex');
      await permission(params.sessionId, 'Write ' + targetPath + ' · SHA256 ' + hash, 'edit',
        { path: targetPath, contentSha256: hash, bytes: Buffer.byteLength(params.content), cwd: root }, [{ path: targetPath }], id);
      live(); scopedPath(root, params.path);
      let applied = false;
      try {
        await writeScopedText({ root, path: targetPath, content: params.content, signal: control, guard: live, preparation,
          expected: preparation.version === null ? { kind: 'createIfAbsent' } : { kind: 'replaceIfVersion', version: preparation.version },
          onApplied: () => { applied = true; effectsPossible = true; } });
        live(); return {};
      } catch (error) { if (applied) error.actionApplied = true; throw error; }
    }
    if (method === 'terminal/create') {
      fields(params, ['sessionId', 'command', 'args', 'cwd', 'env', 'outputByteLimit', '_meta']);
      if (!text(params.command, 4096) || params.args !== undefined && (!Array.isArray(params.args) || params.args.length > 128 || !params.args.every(arg => typeof arg === 'string' && arg.length <= 32768 && !arg.includes('\0'))) ||
          params.cwd !== undefined && params.cwd !== root) throw fail('Invalid command or unbound working directory');
      if (terminals.size >= 16) throw fail('ACP terminal limit reached');
      const requestedLimit = params.outputByteLimit ?? 65536;
      if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) throw fail('Invalid terminal output byte limit');
      // The provider requests a retention budget; the host may retain less.
      // Kimi requests 4 MiB, while this host keeps its existing 1 MiB cap and
      // reports actual truncation instead of refusing otherwise valid commands.
      const limit = Math.min(requestedLimit, 1048576);
      const childEnv = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]));
      Object.assign(childEnv, { HOME: home, PATH: env.PATH || '/usr/bin:/bin', TMPDIR: fs.realpathSync(os.tmpdir()), LANG: 'en_US.UTF-8', TERM: 'dumb', NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat' });
      const keys = new Set();
      if (params.env !== undefined && (!Array.isArray(params.env) || params.env.length > SAFE_ENV.size)) throw fail('Invalid terminal environment');
      for (const item of params.env || []) {
        fields(item, ['name', 'value']);
        if (!SAFE_ENV.has(item.name) || keys.has(item.name) || typeof item.value !== 'string' || item.value.length > 1024 || item.value.includes('\0')) throw fail('Terminal environment override denied');
        // Kimi's native terminal adapter supplies these two non-secret facts.
        // SHELL must name the exact approved executable, and Git prompting can
        // only be disabled; shell hooks and arbitrary ambient overrides stay out.
        if (item.name === 'SHELL' && (!path.isAbsolute(item.value) || item.value !== params.command) ||
            item.name === 'GIT_TERMINAL_PROMPT' && item.value !== '0') throw fail('Terminal environment override denied');
        keys.add(item.name); childEnv[item.name] = item.value;
      }
      const argv = [params.command, ...(params.args || [])];
      await permission(params.sessionId, 'Run ' + JSON.stringify(argv) + ' in ' + root + ' (cwd is not a sandbox)', 'execute', { argv, cwd: root, env: params.env || [] }, [], id);
      const executable = await ctx.subprocess.resolveExecutable(params.command, childEnv, control); live();
      if (terminals.size >= 16) throw fail('ACP terminal limit reached');
      const handle = ctx.subprocess.spawn({ argv: [executable, ...argv.slice(1)], cwd: root, env: childEnv, signal: control,
        graceMs: 250, stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' } });
      effectsPossible = true;
      const terminalId = randomUUID(), entry = { handle, sessionId: params.sessionId, limit, output: '', truncated: false };
      entry.streamDone = Promise.all([handle.stdout, handle.stderr].map(stream => new Promise(resolve => {
        stream.setEncoding('utf8');
        stream.on('data', text => appendTerminalOutput(entry, text));
        stream.once('error', error => { entry.error = error; resolve(); });
        stream.once('end', resolve); stream.once('close', resolve);
      })));
      handle.done.then(outcome => { entry.outcome = outcome; }, error => { entry.error = error; });
      terminals.set(terminalId, entry);
      try { live(); } catch (error) { await join(entry); throw error; }
      return { terminalId };
    }
    fields(params, ['sessionId', 'terminalId', '_meta']);
    const entry = terminal(params);
    if (method === 'terminal/output') {
      live();
      if (entry.error) throw entry.error;
      return { output: entry.output, truncated: entry.truncated, ...(entry.outcome ? { exitStatus: entry.outcome } : {}) };
    }
    if (method === 'terminal/wait_for_exit') { const outcome = await entry.handle.done; await entry.streamDone; live(); return outcome; }
    if (method === 'terminal/kill' || method === 'terminal/release') {
      await join(entry);
      if (method === 'terminal/release') terminals.delete(params.terminalId);
      live(); return {};
    }
    throw fail('Unsupported ACP host method');
  }
  return {
    async invoke(method, params, id) {
      if (!METHODS.has(method) || active.has(id) || active.size >= 32) throw fail('Invalid or duplicate ACP host request');
      const work = Promise.resolve().then(() => operation(method, params, id)); active.set(id, work);
      try { return await work; } finally { active.delete(id); }
    },
    cancel() { controller.abort(fail('ACP host turn cancelled', 'ABORTED')); },
    close() {
      if (closingPromise) return closingPromise;
      closing = true; controller.abort(fail('ACP host turn ended', 'ABORTED'));
      closingPromise = (async () => {
        await Promise.allSettled([...active.values()]);
        // Cordis disposal logs some provider failures instead of propagating
        // them. Verify the captured public handles ourselves before disposal.
        const settled = await Promise.allSettled([...terminals.values()].map(join));
        let disposalError;
        try { await ctx.fiber.dispose(); } catch (error) { disposalError = error; }
        const rejected = settled.find(result => result.status === 'rejected');
        if (rejected || disposalError) throw Object.assign(fail('ACP host cleanup could not be confirmed', 'AGENT_CLEANUP_FAILED'),
          { cause: rejected?.reason || disposalError, ...(effectsPossible ? { actionApplied: true } : {}) });
        terminals.clear(); fs.rmSync(home, { recursive: true, force: true });
      })();
      return closingPromise;
    }
  };
}
module.exports = { createAcpHostTools, ACP_HOST_METHODS: METHODS };
