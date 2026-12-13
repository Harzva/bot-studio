'use strict';

const path = require('node:path');
const builtin = require('./agents');
const { describeAgentDriver } = require('./agent-driver');
const { codexAppServerBinary } = require('./codex-app-server-runtime');
const { desktopCodexInstallations, resolveCodexCliLaunch } = require('./codex-runtime-resolver');

// Only version-like text crosses the UI bridge. Never project executable paths,
// raw command output, process errors, package URLs, or environment variables.
function safeVersion(version) {
  return typeof version === 'string' && version.length <= 96 &&
    /^\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z]+(?:[.+-][0-9A-Za-z]+)*)?$/.test(version)
    ? version : null;
}

function rowOf(description, source = 'unknown', installed = null, version = null) {
  return { id: description.id, name: description.name, kind: description.kind,
    transport: description.transport || null, version: safeVersion(version), source, installed };
}

// Detection still resolves the selected executable with the host PATH and
// supported overrides. Its --version child receives the minimal environment
// needed by launchers, without host model credentials or startup hooks.
function versionEnvironment(env) {
  const keys = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR',
    'OPENBOT_CODEX_BIN', 'OPENBOT_CODEX_APP_SERVER_BIN', 'OPENBOT_CODEBUDDY_BIN', 'OPENBOT_WORKBUDDY_APP'];
  return { ...Object.fromEntries(keys.filter(key => typeof env[key] === 'string').map(key => [key, env[key]])),
    OPENCODE_DISABLE_AUTOUPDATE: '1' };
}

async function detect(description, spec, source, { runtime, env, signal }) {
  signal?.throwIfAborted();
  try {
    const [found] = await runtime.detectAgents({ catalog: [spec], pathEnv: env.PATH || path.delimiter,
      env: versionEnvironment(env), versionTimeout: 4500 });
    if (found?.id !== spec.id) return rowOf(description, source);
    if (found.installed === false) return rowOf(description, source, false);
    if (found.installed !== true || !path.isAbsolute(found.path || '')) return rowOf(description, source);
    return rowOf(description, source, true, found.version);
  } catch (_) {
    // One broken launcher does not suppress evidence for the whole catalog.
    return rowOf(description, source);
  } finally {
    signal?.throwIfAborted();
  }
}

async function nativeVersion(description, spec, options) {
  const { env, codexOptions } = options;
  if (spec.id === 'codex' && !spec.adapter) {
    const launch = resolveCodexCliLaunch({ ...codexOptions, env, pathEnv: env.PATH || path.delimiter,
      ...(spec.bin !== 'codex' ? { bin: spec.bin } : {}) });
    const source = launch?.source === 'desktop' ? 'desktop'
      : launch?.source === 'explicit' || env.OPENBOT_CODEX_BIN !== undefined || spec.bin !== 'codex' ? 'explicit'
        : launch ? 'system' : 'unknown';
    if (!launch) return rowOf(description, source, false);
    return detect(description, { ...spec, bin: launch.path }, source, options);
  }
  const source = spec.id === 'workbuddy' && !spec.adapter ? 'desktop'
    : (spec.id === 'codebuddy' && !spec.adapter && env.OPENBOT_CODEBUDDY_BIN) || path.isAbsolute(spec.bin || '')
      ? 'explicit' : 'system';
  return detect(description, spec, source, options);
}

async function codexServerVersion(spec, options) {
  const { env, codexOptions } = options;
  const description = { id: 'agent:codex-appserver', name: 'Codex App Server', kind: 'native', transport: 'appserver' };
  const bin = codexAppServerBinary(env, codexOptions);
  const source = env.OPENBOT_CODEX_APP_SERVER_BIN !== undefined ? 'explicit'
    : desktopCodexInstallations(codexOptions).some(install => install.binary === bin) ? 'desktop'
      : bin ? 'system' : 'unknown';
  if (!bin) return rowOf(description, source, false);
  return detect(description, { ...spec, bin }, source, options);
}

async function openCodeVersion({ runtime = builtin, catalog, env = process.env, managed, signal, description } = {}) {
  signal?.throwIfAborted();
  const row = description || catalog?.describe('agent:opencode') ||
    { id: 'agent:opencode', name: 'OpenCode', kind: 'native', transport: 'acp' };
  if (managed) {
    try {
      if (managed.activeExecutable()) return rowOf(row, 'managed', true, managed.status().activeVersion);
    } catch (_) {
      // A corrupt managed selection is not permission to fall back to PATH.
      return rowOf(row, 'managed');
    }
  }
  const spec = runtime.getSpec('opencode');
  return spec ? nativeVersion(row, spec, { runtime, env, signal }) : rowOf(row);
}

async function executorVersionInventory({ runtime = builtin, catalog, env = process.env, managed, signal, codexOptions } = {}) {
  signal?.throwIfAborted();
  const options = { runtime, env, signal, managed, codexOptions };
  const lookups = [];
  for (const row of catalog.describeAll()) {
    if (row.kind === 'api') {
      lookups.push(() => rowOf(row, 'bundled', true, describeAgentDriver(row.id).version));
    } else if (row.kind === 'agui') {
      lookups.push(() => rowOf(row, 'remote'));
    } else if (row.kind === 'native') {
      const spec = runtime.getSpec(row.id.slice(6));
      if (!spec) {
        lookups.push(() => rowOf(row));
        continue;
      }
      const description = spec.id === 'codex' && !spec.adapter ? { ...row, name: 'Codex 运行时', transport: 'appserver' } : row;
      lookups.push(() => spec.id === 'opencode' ? openCodeVersion({ ...options, description })
        : nativeVersion(description, spec, options));
      if (spec.id === 'codex' && !spec.adapter && spec.appserver) lookups.push(() => codexServerVersion(spec, options));
    }
  }
  const rows = Array(lookups.length);
  let next = 0;
  // Opening the pane should not spawn every installed CLI at once.
  await Promise.all(Array.from({ length: Math.min(4, lookups.length) }, async () => {
    while (next < lookups.length) {
      signal?.throwIfAborted();
      const index = next++;
      rows[index] = await lookups[index]();
    }
  }));
  return rows;
}

module.exports = { executorVersionInventory, openCodeVersion };
