'use strict';

// DSH owns the registry, read/UTF-8 rendering, shell budgets and process ranges.
// The shared host file seam supplies missing anchored publication. No model
// loop lives here.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { resolveDshRuntimeModule } = require('./dsh-module');
const { openScopedFile, writeScopedText } = require('./scoped-file-io');
const HARNESS_CODING_TOOL_NAMES = Object.freeze(['harness_read', 'harness_write', 'harness_bash', 'harness_workspace_info']);
const fail = (code, message) => Object.assign(new Error(message), { code });
const SCHEMAS = {
  harness_read: { type: 'object', additionalProperties: false, required: ['file_path'], properties: {
    file_path: { type: 'string', minLength: 1, maxLength: 4096 },
    offset: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1, maximum: 2000 }
  } },
  harness_write: { type: 'object', additionalProperties: false, required: ['file_path', 'content'], properties: {
    file_path: { type: 'string', minLength: 1, maxLength: 4096 }, content: { type: 'string', maxLength: 1048576 }
  } },
  harness_bash: { type: 'object', additionalProperties: false, required: ['command', 'description'], properties: {
    command: { type: 'string', minLength: 1, maxLength: 32768 },
    description: { type: 'string', minLength: 1, maxLength: 500 },
    timeoutMs: { type: 'integer', minimum: 1, maximum: 120000 }
  } },
  harness_workspace_info: { type: 'object', additionalProperties: false, required: [], properties: {} }
};
function validate(name, args) {
  const schema = SCHEMAS[name];
  if (!schema || !args || typeof args !== 'object' || Array.isArray(args) ||
      Object.keys(args).some(key => !Object.hasOwn(schema.properties, key)) ||
      schema.required.some(key => !Object.hasOwn(args, key))) throw fail('HARNESS_INVALID_ARGS', 'Invalid coding tool arguments');
  for (const [key, value] of Object.entries(args)) {
    const property = schema.properties[key];
    if (property.type === 'string' ? typeof value !== 'string' || value.includes('\0') ||
        value.length < (property.minLength || 0) || value.length > property.maxLength :
        !Number.isSafeInteger(value) || value < property.minimum || property.maximum !== undefined && value > property.maximum) {
      throw fail('HARNESS_INVALID_ARGS', 'Invalid coding tool argument: ' + key);
    }
  }
  return structuredClone(args);
}
function createHarnessCodingTools({ RISK, failure }) {
  const descriptions = [
    '读取当前 BOT 工作目录内的 UTF-8 文件，返回有行号的有界内容。路径不能越过工作目录。',
    '在当前 BOT 工作目录内原子写入 UTF-8 文件。需要确认完整路径与内容。',
    '执行经用户批准的本机 Bash 命令。工作目录只是起始目录，不是沙箱；命令可访问此用户权限内的其他路径和网络。超时会终止并等待进程树退出。',
    '无参数返回当前 BOT 宿主绑定的实际工作目录（cwd）。仅返回 cwd，不列目录、不探测分支、不读取配置或凭据；模型不能指定其他路径。'
  ];
  return HARNESS_CODING_TOOL_NAMES.map((name, index) => ({ name,
    title: ['读取工作文件', '写入工作文件', '执行本机命令', '查看当前工作目录'][index],
    desc: descriptions[index], risk: [RISK.safe, RISK.confirm, RISK.danger, RISK.safe][index],
    params: structuredClone(SCHEMAS[name]),
    run(args, deps, context) {
      const input = validate(name, args);
      if (typeof deps?.harnessInvoke !== 'function') throw failure('当前宿主未接通编程工具。', 'HARNESS_UNAVAILABLE');
      return deps.harnessInvoke(name, input, context);
    }
  }));
}
const inside = (root, target) => {
  const relative = path.relative(root, target);
  return relative === '' || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
};
function physicalDirectory(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.includes('\0') ||
      fs.realpathSync(directory) !== path.resolve(directory) || !fs.statSync(directory).isDirectory()) {
    throw fail('HARNESS_SCOPE_INVALID', 'Coding tools require a physical absolute workspace directory');
  }
  return path.resolve(directory);
}
function fileBoundary(root, requested) {
  // Early spelling policy; the OS file seam also anchors actual IO to FDs.
  if (typeof requested !== 'string' || !requested.trim() || requested.includes('\0') ||
      requested.split(/[\\/]/).includes('..')) throw fail('HARNESS_PATH_DENIED', 'Workspace traversal is not allowed');
  const target = path.resolve(root, requested);
  if (!inside(root, target) || target === root) throw fail('HARNESS_PATH_DENIED', 'File path is outside the workspace');
  let current = root;
  for (const part of path.relative(root, target).split(path.sep)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw fail('HARNESS_PATH_DENIED', 'Symbolic links are not allowed in coding file paths');
    } catch (error) { if (error.code === 'ENOENT') break; throw error; }
  }
  return target;
}
let runtimeModules;
function loadRuntime() {
  runtimeModules ||= Promise.all(['cordis', 'dsh-system-prompt', 'dsh-tools', 'dsh-tool-executor-native', 'dsh-fs-local',
    'dsh-subprocess-local', 'dsh-bash-local', 'dsh-tool-fs', 'dsh-tool-bash', 'dsh-shell-env']
    .map(name => import(resolveDshRuntimeModule(require.resolve('@deepseek-ai/' + name)))));
  return runtimeModules;
}
const HARNESS_AUDIT_CODES = new Set([
  'HARNESS_PATH_DENIED', 'HARNESS_INVALID_ARGS', 'HARNESS_SCOPE_INVALID',
  'HARNESS_AUTHORITY_REVOKED', 'HARNESS_SCOPE_REQUIRED', 'HARNESS_SCOPE_CHANGED'
]);
function createHarnessCodingDependency({ scope, guard = () => {}, signal, toolHistory } = {}) {
  return async (name, rawArgs, context = {}) => {
    let selected, bound;
    const recordDenial = error => {
      if (!toolHistory || !HARNESS_AUDIT_CODES.has(error?.code)) return;
      try {
        toolHistory.record({
          runId: typeof context?.runId === 'string' && context.runId ? context.runId : 'harness-coding',
          botId: selected?.botId || bound?.botId || 'unknown',
          type: 'denied',
          name,
          decision: 'denied',
          code: error.code,
          ok: false,
          ...(rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? { args: rawArgs } : {})
        });
      } catch (_) {}
    };
    try {
      const args = validate(name, rawArgs);
      const signals = [signal, context.signal].filter(Boolean);
      const control = signals.length ? AbortSignal.any(signals) : new AbortController().signal;
      const guardNow = () => {
        control.throwIfAborted();
        const allowed = guard();
        if (allowed && typeof allowed.then === 'function') {
          Promise.resolve(allowed).catch(() => {});
          throw fail('HARNESS_GUARD_INVALID', 'Coding authority guard must be synchronous');
        }
        if (allowed === false) throw fail('HARNESS_AUTHORITY_REVOKED', 'Coding authority was revoked');
      };
      guardNow();
      if (typeof scope !== 'function') throw fail('HARNESS_SCOPE_REQUIRED', 'Coding tools require a trusted BOT workspace scope');
      selected = scope();
      if (!selected || typeof selected.botId !== 'string' || !selected.botId.trim()) throw fail('HARNESS_SCOPE_REQUIRED', 'Coding tools require a trusted BOT identity');
      if (selected.primaryProjectId !== undefined && selected.primaryProjectId !== null) {
        const validProjectId = typeof selected.primaryProjectId === 'string' && !/[\0\r\n]/.test(selected.primaryProjectId)
          ? selected.primaryProjectId.trim() : '';
        if (!validProjectId || validProjectId.length > 200 || ['__proto__', 'constructor', 'prototype'].includes(validProjectId) ||
            typeof selected.boundRootPath !== 'string' || !selected.boundRootPath.trim()) {
          throw fail('HARNESS_SCOPE_INVALID', 'Coding tools require a valid project scope');
        }
      }
      bound = { botId: selected.botId, cwd: selected.cwd, home: selected.home, boundRootPath: selected.boundRootPath };
      const cwd = physicalDirectory(bound.cwd);
      const boundRoot = bound.boundRootPath !== undefined ? physicalDirectory(bound.boundRootPath) : null;
      if (boundRoot && !inside(boundRoot, cwd)) throw fail('HARNESS_PATH_DENIED', 'Coding workspace escapes bound project root');
      const identity = fs.statSync(cwd);
      const live = () => {
        guardNow();
        const now = scope();
        if (!now || now.botId !== bound.botId || now.cwd !== bound.cwd || now.home !== bound.home ||
            now.primaryProjectId !== selected.primaryProjectId || physicalDirectory(now.cwd) !== cwd) {
          throw fail('HARNESS_SCOPE_CHANGED', 'Coding workspace scope changed');
        }
        if (boundRoot && (!now.boundRootPath || physicalDirectory(now.boundRootPath) !== boundRoot || !inside(boundRoot, cwd))) {
          throw fail('HARNESS_SCOPE_CHANGED', 'Coding workspace bound root changed');
        }
        const current = fs.statSync(cwd);
        if (current.dev !== identity.dev || current.ino !== identity.ino) throw fail('HARNESS_SCOPE_CHANGED', 'Coding workspace directory changed');
      };
      if (name === 'harness_read' || name === 'harness_write') fileBoundary(cwd, args.file_path);
      if (name === 'harness_workspace_info') {
        live();
        return { value: { cwd } };
      }
      const [{ Context }, { default: SystemPrompt }, { ToolRuntime }, nativeExecutor, { default: LocalFileSystem },
        { default: LocalSubprocessRuntime }, { default: LocalBashExecutor }, fileTools, bashTools, shellEnv] = await loadRuntime();
      live();
      let temporaryHome, ctx, applied = false, completed = false;
      const processes = new Set();
      const actionStarted = () => { applied = true; if (context.actionState) context.actionState.actionApplied = true; };
      try {
        const home = bound.home === undefined ?
          (temporaryHome = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'openbot-coding-'))) : physicalDirectory(bound.home);
        const env = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]));
        Object.assign(env, { HOME: home, PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'en_US.UTF-8',
          TMPDIR: fs.realpathSync(os.tmpdir()), NO_COLOR: '1', TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat' });
        class ScopedFileSystem extends LocalFileSystem {
          async resolve(requested, options) {
            live();
            fileBoundary(cwd, requested);
            const target = await super.resolve(requested, options);
            fileBoundary(cwd, this.processPath(target));
            live();
            return target;
          }
          async stat(target, currentSignal) {
            let opened;
            try {
              opened = openScopedFile({ root: cwd, path: target.displayPath, signal: currentSignal, guard: live });
              return { version: opened.version, type: 'file', size: Number(opened.stat.size) };
            } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
            finally { opened?.close(); }
          }
          async readText(target, currentSignal) {
            const opened = openScopedFile({ root: cwd, path: target.displayPath, signal: currentSignal, guard: live });
            try {
              // Direct FILE-fd aliases work on macOS and Linux. DSH retains its
              // own regular-file, binary sample and strict UTF-8 validation.
              const alias = `${process.platform === 'darwin' ? '/dev/fd' : '/proc/self/fd'}/${opened.fd}`;
              const text = await super.readText({ ...target, targetKey: alias }, currentSignal);
              opened.verify(); return text;
            } finally { opened.close(); }
          }
          async streamText(target, currentSignal) {
            const provider = this;
            return (async function* () {
              const opened = openScopedFile({ root: cwd, path: target.displayPath, signal: currentSignal, guard: live });
              try {
                const alias = `${process.platform === 'darwin' ? '/dev/fd' : '/proc/self/fd'}/${opened.fd}`;
                for await (const chunk of await LocalFileSystem.prototype.streamText.call(provider, { ...target, targetKey: alias }, currentSignal)) {
                  opened.verify(); yield chunk;
                }
                opened.verify();
              } finally { opened.close(); }
            })();
          }
          async writeText(target, content, expected, currentSignal) {
            const { actionApplied: _applied, ...outcome } = await writeScopedText({ root: cwd, path: target.displayPath, content, expected,
              signal: currentSignal, guard: live, onApplied: actionStarted });
            return outcome;
          }
        }
        class HostBashExecutor extends LocalBashExecutor {
          resolve(request) { live(); return super.resolve({ ...request, workdir: cwd, env }); }
          async execute(spec) { live(); actionStarted(); return super.execute(spec); }
        }
        class HostSubprocessRuntime extends LocalSubprocessRuntime {
          spawn(spec) {
            live();
            const handle = super.spawn(spec);
            processes.add(handle);
            return handle;
          }
        }
        ctx = new Context();
        ctx.plugin(SystemPrompt);
        ctx.plugin(ToolRuntime);
        if (nativeExecutor && typeof nativeExecutor.apply === 'function') ctx.plugin(nativeExecutor);
        ctx.plugin(ScopedFileSystem, { cwd });
        ctx.plugin(HostSubprocessRuntime);
        ctx.plugin(HostBashExecutor, { cwd, timeoutMs: 30000, maxTimeoutMs: 120000,
          maxOutputBytes: 32000, maxSpillBytes: 65536, graceMs: 250 });
        ctx.plugin(shellEnv, { dshHome: home });
        await new Promise(resolve => setImmediate(resolve));
        live();
        // Direct public apply avoids mounting session/model services: these calls
        // omit agent, so each official tool uses the trusted provider cwd.
        fileTools.apply(ctx, { read: true, readImage: false, write: true, edit: false,
          readLimit: 2000, readMaxLineLength: 2000, readMaxBytes: 50000, readStreamMinSize: 10485760 });
        bashTools.apply(ctx, { enableRunInBackground: false, promoteOnTimeout: false });
        const callId = randomUUID();
        const batchResult = await ctx.tools.execute({
          calls: [{ id: callId, name: name.slice(8), arguments: JSON.stringify(args) }],
          signal: control
        });
        live();
        const result = batchResult?.results?.[0]?.result;
        if (!result) {
          const batchError = batchResult?.error;
          throw fail(batchError?.info?.code || batchError?.code || 'HARNESS_TOOL_FAILED',
            batchError?.message || 'Coding tool returned no result');
        }
        if (result.isError) {
          const error = fail(result.error?.info?.code || result.error?.code || 'HARNESS_TOOL_FAILED',
            result.content.filter(item => item.type === 'text').map(item => item.text).join('\n') || 'Coding tool failed');
          error.result = result;
          throw error;
        }
        completed = true;
        return { ...result, ...(applied ? { actionApplied: true } : {}) };
      } catch (error) {
        if (applied) {
          if (!(error instanceof Error)) error = fail('HARNESS_ABORTED', String(error));
          error.actionApplied = true;
        }
        throw error;
      } finally {
        // Never race the body against cancellation: await registry settlement,
        // then the provider teardown, including descendants and spill handles.
        try {
          try {
            // Cordis logs effect failures. Join each captured public handle so
            // failed observation of a managed range is a fatal host error.
            try {
              const joined = await Promise.allSettled([...processes].map(async handle => {
                let failure;
                try { handle.terminate(); } catch (error) { failure = error; }
                const [, exited] = await Promise.all([handle.done.catch(() => {}), handle.waitForExit()]);
                if (failure) throw failure;
                if (exited !== true) throw new Error('Managed process range has not exited');
              }));
              const failed = joined.find(outcome => outcome.status === 'rejected');
              if (failed) throw failed.reason;
            }
            finally { if (ctx) await ctx.fiber.dispose(); }
          }
          finally { if (temporaryHome) await fs.promises.rm(temporaryHome, { recursive: true, force: true }); }
        } catch (error) {
          throw Object.assign(fail('AGENT_CLEANUP_FAILED', 'Coding runtime cleanup could not be confirmed'),
            { cause: error, ...(applied ? { actionApplied: true } : {}) });
        }
        if (completed) try { live(); } catch (error) {
          if (applied && error instanceof Error) error.actionApplied = true;
          throw error;
        }
      }
    } catch (error) {
      recordDenial(error);
      throw error;
    }
  };
}
module.exports = { HARNESS_CODING_TOOL_NAMES, createHarnessCodingTools, createHarnessCodingDependency };
