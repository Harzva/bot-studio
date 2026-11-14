'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');
const { validBotId } = require('./persistence');
const { HUB, artifactId, identity, entryArtifact, createDshHubClient } = require('./dsh-hub-client');

const fail = (code, message) => Object.assign(new Error(message), { code });
const HASH = /^[a-f0-9]{64}$/;
const combine = (...values) => {
  const signals = values.filter(Boolean);
  return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
};
const check = signal => { if (signal?.aborted) throw fail('ABORTED', '插件操作已取消。'); };
const text = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';
const integer = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
const hash = value => createHash('sha256').update(value).digest('hex');

function argsFor(raw, allowed) {
  if (!raw || Object.getPrototypeOf(raw) !== Object.prototype || Reflect.ownKeys(raw).some(key =>
      typeof key !== 'string' || !allowed.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(raw, key), 'value'))) {
    throw fail('DSH_HUB_INVALID', '插件请求包含无效字段。');
  }
  return raw;
}

function localStore(home) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || home === path.parse(home).root) throw fail('DSH_HUB_HOST', '插件偏好需要独立目录。');
  const dir = path.join(home, 'dsh-hub');
  const file = path.join(dir, 'state.json');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  function assertDir() {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.mode & 0o077 || process.getuid && stat.uid !== process.getuid()) {
      throw fail('DSH_HUB_RECOVERY_REQUIRED', '插件偏好目录权限无效。');
    }
    return stat;
  }
  const initial = assertDir();
  function read() {
    const actual = assertDir();
    if (actual.dev !== initial.dev || actual.ino !== initial.ino) throw fail('DSH_HUB_RECOVERY_REQUIRED', '插件偏好目录已变更。');
    let fd;
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
    catch (error) { if (error.code === 'ENOENT') return { bots: [], raw: null }; throw error; }
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.mode & 0o077 || process.getuid && st.uid !== process.getuid() || st.size > 512 * 1024) {
        throw fail('DSH_HUB_RECOVERY_REQUIRED', '插件偏好文件权限或大小无效。');
      }
      const buffer = Buffer.alloc(st.size + 1);
      const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (length !== st.size) throw fail('DSH_HUB_RECOVERY_REQUIRED', '插件偏好读取期间已变化。');
      const raw = buffer.subarray(0, length).toString('utf8');
      let state;
      try { state = JSON.parse(raw); } catch (_) {}
      if (state?.schema !== 1 || !Array.isArray(state.bots) || state.bots.length > 1024 ||
          new Set(state.bots.map(row => row?.botId)).size !== state.bots.length || state.bots.some(row =>
            !validBotId(row?.botId) || typeof row.autoInstall !== 'boolean' || !Number.isSafeInteger(row.revision) || row.revision < 0 ||
            !Array.isArray(row.artifacts) || row.artifacts.length > 64 || row.artifacts.some(item =>
              !HASH.test(item?.sourceSha || '') || typeof item.installedAt !== 'string' || !Number.isFinite(Date.parse(item.installedAt)) ||
              typeof item.id !== 'string' || !/^hub-[a-f0-9]{40}$/.test(item.id)))) {
        throw fail('DSH_HUB_RECOVERY_REQUIRED', '插件偏好文件损坏，未重新初始化。');
      }
      return { bots: state.bots, raw };
    } finally { fs.closeSync(fd); }
  }
  return {
    read,
    write(bots, expected) {
      if (read().raw !== expected) throw fail('STALE_REVISION', '插件偏好已变化，请重新读取。');
      const data = JSON.stringify({ schema: 1, bots }) + '\n';
      if (Buffer.byteLength(data) > 512 * 1024 || bots.length > 1024) throw fail('DSH_HUB_LIMIT', '插件偏好已达容量上限。');
      const temporary = path.join(dir, 'state-' + randomUUID() + '.tmp');
      let fd, renamed = false;
      try {
        fd = fs.openSync(temporary, 'wx', 0o600);
        fs.writeFileSync(fd, data); fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
        if (read().raw !== expected) throw fail('STALE_REVISION', '插件偏好已变化，请重新读取。');
        fs.renameSync(temporary, file); renamed = true;
        const dirFd = fs.openSync(dir, 'r'); try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
        if (read().raw !== data) throw fail('DSH_HUB_RECOVERY_REQUIRED', '插件偏好写入未确认。');
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
        if (!renamed) { try { fs.unlinkSync(temporary); } catch (_) {} }
      }
    }
  };
}

function projection(item) {
  let id; try { id = artifactId(item?.id); } catch (_) { return null; }
  const url = value => {
    try { const u = new URL(value); return u.protocol === 'https:' && !u.username && !u.password ? u.href.slice(0, 2048) : ''; }
    catch (_) { return ''; }
  };
  return { id, kind: text(item.kind, 32), displayName: text(item.displayName, 200) || id, summary: text(item.summary, 500),
    verified: item.verified === true, deprecated: item.deprecated === true, installs: integer(item.stats?.installs),
    sourceUrl: url(item.sourceUrl), license: text(item.license, 100),
    ...(item.author?.name ? { author: { name: text(item.author.name, 120), url: url(item.author.url) } } : {}) };
}

function createDshHubService({ home, rootDir, manager, fetchImpl, assertBot, approve, onChange = () => {}, client: injectedClient } = {}) {
  if (typeof rootDir !== 'string' || !path.isAbsolute(rootDir) || typeof assertBot !== 'function' || !manager ||
      ['catalogView', 'getCatalog', 'inspect', 'getConfiguration', 'configure', 'installResolved'].some(key => typeof manager[key] !== 'function')) {
    throw fail('DSH_HUB_HOST', '插件宿主未接入。');
  }
  const client = injectedClient || createDshHubClient({ fetchImpl });
  const store = localStore(home);
  const active = new Map();
  const botRow = (rows, botId) => rows.find(row => row.botId === botId) || { botId, autoInstall: false, revision: 0, artifacts: [] };
  function valid(botId) {
    if (!validBotId(botId)) throw fail('DSH_HUB_SCOPE', '仅当前本机个人 DSH Bot 可管理插件。');
    const result = assertBot(botId);
    if (result && typeof result.then === 'function') {
      Promise.resolve(result).catch(() => {});
      throw fail('DSH_HUB_HOST', '插件 Bot 身份必须同步核对。');
    }
    if (result === false) throw fail('DSH_HUB_SCOPE', '仅当前本机个人 DSH Bot 可管理插件。');
  }
  function notify(ctx, phase, data = {}) {
    try { onChange({ botId: ctx.botId, ...(ctx.runId ? { runId: ctx.runId } : {}), phase, ...data }); } catch (_) {}
  }
  async function guard(ctx, requireActive = false) {
    check(ctx.signal); valid(ctx.botId);
    if (requireActive && active.get(ctx.botId) !== ctx.owner) throw fail('DSH_HUB_BUSY', '插件操作已失去当前 Bot 执行权。');
    if (ctx.guard && await ctx.guard() === false) throw fail('DSH_HUB_SCOPE', '当前 Bot 的插件操作权限已变化。');
    check(ctx.signal); valid(ctx.botId);
    if (requireActive && active.get(ctx.botId) !== ctx.owner) throw fail('DSH_HUB_BUSY', '插件操作已失去当前 Bot 执行权。');
  }
  async function approveExact(ctx, detail, auto) {
    await guard(ctx, true);
    if (auto && botRow(store.read().bots, ctx.botId).autoInstall !== true) throw fail('DSH_HUB_SCOPE', '该 Bot 的插件自动安装授权已变化。');
    if (!auto) {
      const callback = ctx.approve || approve;
      if (typeof callback !== 'function') throw fail('DSH_HUB_APPROVAL_REQUIRED', '插件安装需要用户确认。');
      const decision = await callback({ ...detail, botId: ctx.botId, runId: ctx.runId, callId: ctx.callId, signal: ctx.signal },
        { botId: ctx.botId, runId: ctx.runId, callId: ctx.callId, signal: ctx.signal });
      await guard(ctx, true);
      if (decision !== true && decision?.ok !== true && decision?.approved !== true) throw fail('DSH_HUB_APPROVAL_DENIED', '用户未批准插件操作。');
    }
    return true;
  }
  function catalogEntry(id) {
    const expected = identity(id);
    const entry = manager.catalogView().plugins.find(row => row.id === expected.id);
    if (entry && entryArtifact(entry) !== id) throw fail('DSH_HUB_SOURCE_CHANGED', '此插件标识已有不同来源，不会自动替换。');
    return entry;
  }
  const profileOf = ctx => manager.inspect({ rootDir, botId: ctx.botId, signal: ctx.signal });
  function stillExact(id, entry) {
    const current = catalogEntry(id);
    if (!current || !same(current, entry)) throw fail('DSH_HUB_SOURCE_CHANGED', '已审核插件来源或能力已变化。');
  }
  function catalogForBinding(entry) {
    const catalog = manager.getCatalog();
    const exact = catalog.find(row => row.id === entry.id && row.version === entry.version);
    if (!Array.isArray(entry.toolSchemas) || !entry.toolSchemas.length || !exact || !same(exact.toolSchemas, entry.toolSchemas)) {
      throw fail('DSH_HUB_RECOVERY_REQUIRED', '已审核工具清单未能与运行目录核对，未启用插件。');
    }
    return catalog;
  }
  function remember(ctx, entry) {
    try {
      const old = store.read(), row = botRow(old.bots, ctx.botId);
      const sourceSha = hash(JSON.stringify(entry.source));
      if (row.artifacts.some(item => item.id === entry.id && item.sourceSha === sourceSha)) return;
      const artifacts = [...row.artifacts.filter(item => item.id !== entry.id).slice(-63),
        { id: entry.id, sourceSha, installedAt: new Date().toISOString() }];
      store.write([...old.bots.filter(item => item.botId !== ctx.botId), { ...row, artifacts }], old.raw);
    } catch (_) { notify(ctx, 'metadata-warning'); }
  }
  async function state(ctx) {
    await guard(ctx);
    const profile = await profileOf(ctx);
    const { plugins } = manager.catalogView(), pref = botRow(store.read().bots, ctx.botId);
    await guard(ctx);
    const boundVersions = new Map(profile.plugins.map(plugin => [plugin.id, plugin.version]));
    const selected = new Set((profile.configuration?.plugins || []).map(plugin => plugin.id));
    const installed = [], admitted = [], bound = [];
    for (const entry of plugins) {
      const id = entryArtifact(entry);
      const enabled = boundVersions.get(entry.id) === entry.version;
      if (!id && !enabled && !selected.has(entry.id)) continue;
      const record = pref.artifacts.find(item => item.id === entry.id && item.sourceSha === hash(JSON.stringify(entry.source)));
      const capabilityIds = new Set(profile.capabilities.filter(capability => capability.pluginId === entry.id).map(capability => capability.id));
      const projected = { ...(id ? { artifactId: id } : {}), id: entry.id, pluginId: entry.id, kind: 'bundle',
        title: entry.capabilities[0]?.title || entry.source.packageName, version: entry.version, source: entry.source,
        status: enabled ? 'enabled' : selected.has(entry.id) ? 'disabled' : 'admitted', enabled, packages: [entry.source.packageName], files: [],
        ...(Array.isArray(entry.toolSchemas) ? { inspection: { bundleSha256: entry.source.bundleSha256,
          tools: entry.toolSchemas.map(tool => tool.name) } } : {}),
        capabilities: entry.capabilities.map(capability => ({ id: capability.id, title: capability.title,
          tools: capability.tools, enabled: enabled && capabilityIds.has(capability.id),
          allowedTools: enabled && capabilityIds.has(capability.id) ? capability.tools.filter(name => profile.allowedTools.includes(name)) : [] })) };
      if (enabled || selected.has(entry.id)) bound.push(projected);
      if (id && enabled) installed.push({ ...projected, ...(record ? { installedAt: record.installedAt } : {}) });
      else if (id && record && !selected.has(entry.id)) admitted.push(projected);
    }
    return { profile: ctx.botId, baseUrl: HUB, account: { signedIn: false, error: 'Bot Studio 当前仅使用匿名插件目录。' },
      installed, admitted, boundPlugins: bound, pendingActivation: structuredClone(active.get(ctx.botId)?.pending || null),
      preference: { autoInstall: pref.autoInstall, revision: pref.revision }, profileRevision: profile.revision };
  }
  async function add(ctx, pending, revision) {
    await guard(ctx, true);
    const { id, entry } = pending;
    stillExact(id, entry);
    catalogForBinding(entry);
    if (pending.profileRevision !== revision || (await profileOf(ctx)).revision !== revision) {
      throw fail('STALE_REVISION', '插件启用前 Bot 能力已变化。');
    }
    const before = await manager.getConfiguration({ rootDir, botId: ctx.botId, signal: ctx.signal }) || { plugins: [] };
    const capabilityIds = before.capabilityIds;
    const plugins = before.plugins.some(item => item.id === entry.id)
      ? before.plugins.map(item => item.id === entry.id ? { ...item, enabled: true } : item)
      : [...before.plugins, { id: entry.id, enabled: true }];
    const next = { ...before, plugins, ...(Array.isArray(capabilityIds) ?
      { capabilityIds: [...new Set([...capabilityIds, ...entry.capabilities.map(capability => capability.id)])] } : {}) };
    const saved = await manager.configure({ ...next, rootDir, botId: ctx.botId, expectedRevision: revision, signal: ctx.signal },
      { assertCurrent: async () => { await guard(ctx, true); stillExact(id, entry); catalogForBinding(entry); return true; } });
    if (saved?.ok !== true || !HASH.test(saved.revision || '') || !Array.isArray(saved.allowedTools)) {
      throw fail('DSH_HUB_RECOVERY_REQUIRED', '插件启用结果未确认，请回读。');
    }
    remember(ctx, entry);
    notify(ctx, 'enabled', { artifactId: id, profileRevision: saved.revision, cancelledAfterCommit: saved.cancelledAfterCommit === true });
    await guard(ctx, true);
    return { catalog: manager.getCatalog(), allowedTools: saved.allowedTools, profileRevision: saved.revision };
  }
  async function stage(ctx, id, { auto, ensureNoPending } = {}) {
    await guard(ctx, true);
    ensureNoPending?.();
    const profile = await profileOf(ctx);
    await guard(ctx, true);
    let entry = catalogEntry(id);
    if (entry && profile.plugins.some(plugin => plugin.id === entry.id && plugin.version === entry.version)) {
      return { entry, id, alreadyEnabled: true, profileRevision: profile.revision };
    }
    if (!entry) {
      notify(ctx, 'resolving', { artifactId: id });
      const plan = await client.plan(id, ctx.signal);
      const resolved = await client.resolve(id, plan, ctx.signal);
      await guard(ctx, true);
      const { source, integrity, ...request } = resolved;
      const prepared = await manager.installResolved({ ...request, signal: ctx.signal }, { authorize: async detail => {
        await guard(ctx, true);
        if (detail.id !== request.id || detail.indexUrl !== request.indexUrl || detail.packageName !== request.packageName ||
            detail.version !== request.version || detail.lifecycleScripts !== 'blocked' ||
            (source.type === 'git' ? detail.sourceType !== 'git' || !same(detail.git, source) : detail.sourceType !== 'npm' ||
              detail.phase !== 'prepare' && detail.integrity !== integrity)) {
          throw fail('DSH_HUB_SOURCE_CHANGED', '准备中的插件与审核来源不一致。');
        }
        // Manager authorizes inside its serial queue. Do not queue another
        // manager read here; the activation CAS rechecks the profile revision.
        notify(ctx, detail.phase, { artifactId: id, version: detail.version });
        return approveExact(ctx, { ...detail, artifactId: id, operation: 'install' }, auto);
      } });
      entry = catalogEntry(id);
      if (!entry || prepared?.ok !== true || prepared.source.bundleSha256 !== entry.source.bundleSha256) {
        throw fail('DSH_HUB_RECOVERY_REQUIRED', '插件接纳结果未确认，请回读。');
      }
    } else {
      await approveExact(ctx, { phase: 'enable', operation: 'install', artifactId: id, id: entry.id, ...entry.source,
        capabilities: entry.capabilities, toolSchemas: entry.toolSchemas, lifecycleScripts: 'blocked' }, auto);
    }
    await guard(ctx, true);
    stillExact(id, entry);
    if ((await profileOf(ctx)).revision !== profile.revision) throw fail('STALE_REVISION', '安装期间 Bot 能力已变化，未启用插件。');
    remember(ctx, entry);
    notify(ctx, 'admitted', { artifactId: id, version: entry.version });
    return { entry, id, profileRevision: profile.revision };
  }
  function installedResult(pending, deferred) {
    return { artifactId: pending.id, kind: 'bundle', version: pending.entry.version, source: pending.entry.source,
      capabilities: pending.entry.capabilities, admitted: true, enabled: !deferred, alreadyEnabled: pending.alreadyEnabled === true,
      activationPending: deferred, restartRequired: deferred,
      steps: [{ summary: deferred ? '插件已接纳，等待本轮工具批次结束后启用。' : '此 Bot 已启用插件。', applied: !deferred }] };
  }
  async function read(ctx, method, args, model = false) {
    await guard(ctx);
    if (method === 'state' || method === 'list') {
      argsFor(args, []);
      const status = await state(ctx);
      if (!model) return status;
      return { profileRevision: status.profileRevision, pendingActivation: status.pendingActivation,
        total: status.boundPlugins.length, bound: status.boundPlugins.slice(0, 12).map(entry => ({
          pluginId: entry.pluginId, ...(entry.artifactId ? { artifactId: entry.artifactId } : {}), version: entry.version,
          status: entry.status, capabilities: entry.capabilities.map(({ id, enabled, allowedTools }) => ({ id, enabled, allowedTools })) })) };
    }
    if (method === 'catalog' || method === 'search') {
      const { query, q, kind, limit, locale } = argsFor(args, ['query', 'q', 'kind', 'limit', 'locale']);
      const input = query ?? q;
      if (query !== undefined && q !== undefined || input !== undefined && (typeof input !== 'string' || input.length > 200) ||
          kind !== undefined && (typeof kind !== 'string' || kind.length > 40) ||
          locale !== undefined && (typeof locale !== 'string' || locale.length > 24) ||
          limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50)) throw fail('DSH_HUB_INVALID', '插件查询参数无效。');
      const max = Math.min(model ? 8 : 50, limit ?? (model ? 6 : 50));
      const result = await client.search({ query: input, kind: kind || (model ? 'bundle' : undefined), locale, limit: max }, ctx.signal);
      await guard(ctx);
      if (!Array.isArray(result?.items)) throw fail('DSH_HUB_RESPONSE', '插件目录返回格式无效。');
      return { total: integer(result.total), items: result.items.slice(0, max).map(projection).filter(Boolean) };
    }
    if (method === 'detail' || method === 'show' || method === 'plan') {
      const { artifactId: raw, locale } = argsFor(args, ['artifactId', 'locale']);
      const id = artifactId(raw);
      if (locale !== undefined && (typeof locale !== 'string' || locale.length > 24)) throw fail('DSH_HUB_INVALID', '插件目录语言无效。');
      if (method === 'plan') {
        const plan = await client.plan(id, ctx.signal);
        await guard(ctx);
        return { artifactId: id, profile: ctx.botId, commands: [], warnings: (plan.warningKeys || []).slice(0, 10).map(value => text(value, 100)),
          requiresBuildAllowance: plan.steps.some(step => step?.requiresBuildAllowance === true) };
      }
      const detail = await client.detail(id, locale, ctx.signal);
      const item = projection(detail);
      if (!item || item.id !== id) throw fail('DSH_HUB_RESPONSE', '插件资料与目标不一致。');
      await guard(ctx);
      return { ...item, readmeMarkdown: text(detail.readmeMarkdown, model ? 2000 : 80000),
        readmeLocale: text(detail.readmeLocale, 24), readmeMachineTranslated: detail.readmeMachineTranslated === true,
        ...(model ? { installableKind: item.kind === 'bundle' } : { availableLocales: Array.isArray(detail.availableLocales) ?
          detail.availableLocales.slice(0, 20).map(value => text(value, 24)) : [] }) };
    }
    throw fail('DSH_HUB_UNAVAILABLE', '此插件操作在 Bot Studio 不可用。');
  }

  function openRun({ botId, runId, signal, guard: hostGuard, approve: hostApprove } = {}) {
    valid(botId); check(signal);
    if (typeof runId !== 'string' || !runId || active.has(botId)) throw fail('DSH_HUB_BUSY', '此 Bot 已有插件操作或执行回合。');
    const owner = {}, controller = new AbortController();
    const base = { botId, runId, signal: combine(signal, controller.signal), guard: hostGuard, approve: hostApprove, owner };
    let pending, activationCount = 0, inFlight = false;
    active.set(botId, owner);
    return Object.freeze({
      async invoke(action, args = {}, toolContext = {}) {
        const ctx = { ...base, callId: toolContext.callId, signal: combine(base.signal, toolContext.signal) };
        await guard(ctx, true);
        if (action !== 'install') return read(ctx, action, args, true);
        const id = artifactId(argsFor(args, ['artifactId']).artifactId);
        if (inFlight || pending) throw fail('DSH_HUB_BUSY', '先完成当前待装配插件再安装下一项。');
        if (activationCount >= 3) throw fail('DSH_HUB_LIMIT', '已达本轮插件启用次数上限。');
        inFlight = true;
        try {
          const next = await stage(ctx, id, { auto: botRow(store.read().bots, botId).autoInstall });
          await guard(ctx, true);
          if (!next.alreadyEnabled) {
            pending = next; owner.pending = { artifactId: id, version: next.entry.version };
            notify(ctx, 'activation-pending', owner.pending);
          }
          return installedResult(next, !next.alreadyEnabled);
        } finally { inFlight = false; }
      },
      flow: Object.freeze({
        hasPendingActivation: () => !!pending && !base.signal.aborted && active.get(botId) === owner,
        async activate({ profileRevision, signal: epochSignal }) {
          const ctx = { ...base, signal: combine(base.signal, epochSignal) };
          await guard(ctx, true);
          if (!pending || inFlight || activationCount >= 3) throw fail('DSH_HUB_BUSY', '没有可装配的本轮插件。');
          const next = pending; pending = undefined; inFlight = true; activationCount++;
          try { return await add(ctx, next, profileRevision); }
          catch (error) {
            notify(ctx, 'activation-stopped', { artifactId: next.id, version: next.entry.version });
            throw error;
          } finally { inFlight = false; delete owner.pending; }
        }
      }),
      close() {
        const skipped = pending;
        controller.abort(); pending = undefined; delete owner.pending;
        if (active.get(botId) === owner) active.delete(botId);
        if (skipped) notify(base, 'activation-stopped', { artifactId: skipped.id, version: skipped.entry.version });
      }
    });
  }
  return Object.freeze({
    openRun,
    async request(botId, method, args = {}, options = {}) {
      valid(botId);
      if (method !== 'install' && method !== 'remove') return read({ ...options, botId }, method, args);
      if (active.has(botId)) throw fail('DSH_HUB_BUSY', '请等当前 Bot 执行结束再修改其插件。');
      const fields = argsFor(args, method === 'install' ? ['artifactId', 'allowBuildScripts'] : ['artifactId']);
      if (fields.allowBuildScripts !== undefined && fields.allowBuildScripts !== false) throw fail('DSH_HUB_UNSUPPORTED_PLAN', 'Bot Studio 不执行插件构建脚本。');
      const id = artifactId(fields.artifactId), owner = {};
      const ctx = { ...options, botId, owner };
      active.set(botId, owner);
      try {
        if (method === 'install') {
          const staged = await stage(ctx, id);
          if (!staged.alreadyEnabled) await add(ctx, staged, staged.profileRevision);
          return installedResult(staged, false);
        }
        await guard(ctx, true);
        const entry = catalogEntry(id), profile = await profileOf(ctx);
        if (!entry || !profile.plugins.some(plugin => plugin.id === entry.id && plugin.version === entry.version)) {
          throw fail('DSH_HUB_NOT_INSTALLED', '这个 Bot 未启用该插件。');
        }
        await approveExact(ctx, { phase: 'disable', operation: 'remove', artifactId: id, id: entry.id, ...entry.source,
          capabilities: entry.capabilities }, false);
        const config = await manager.getConfiguration({ rootDir, botId, signal: ctx.signal });
        if (!config) throw fail('STALE_REVISION', 'Bot 插件配置已变化。');
        const ids = new Set(entry.capabilities.map(capability => capability.id));
        const result = await manager.configure({ ...config, plugins: config.plugins.filter(item => item.id !== entry.id),
          ...(Array.isArray(config.capabilityIds) ? { capabilityIds: config.capabilityIds.filter(value => !ids.has(value)) } : {}),
          rootDir, botId, expectedRevision: profile.revision, signal: ctx.signal },
        { assertCurrent: async () => { await guard(ctx, true); stillExact(id, entry); return true; } });
        if (result?.ok !== true || result.plugins?.some(item => item.id === entry.id)) throw fail('DSH_HUB_RECOVERY_REQUIRED', '插件停用结果未确认。');
        notify(ctx, 'disabled', { artifactId: id, profileRevision: result.revision });
        return { artifactId: id, enabled: false, admitted: true, restartRequired: false, steps: [{ summary: '已移除该 Bot 的插件绑定。', applied: true }] };
      } finally { if (active.get(botId) === owner) active.delete(botId); }
    },
    getPreference(botId) {
      valid(botId);
      const { autoInstall, revision } = botRow(store.read().bots, botId);
      return { autoInstall, revision };
    },
    setAutoInstall(botId, enabled, expectedRevision) {
      valid(botId);
      if (typeof enabled !== 'boolean' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw fail('DSH_HUB_INVALID', '插件自动安装偏好无效。');
      }
      if (active.has(botId)) throw fail('DSH_HUB_BUSY', '请等当前 Bot 执行结束再修改插件安装偏好。');
      const old = store.read(), row = botRow(old.bots, botId);
      if (row.revision !== expectedRevision || row.revision >= Number.MAX_SAFE_INTEGER) throw fail('STALE_REVISION', '插件偏好已变化，请重新读取。');
      if (row.autoInstall === enabled) return { autoInstall: enabled, revision: row.revision };
      const revision = row.revision + 1;
      store.write([...old.bots.filter(item => item.botId !== botId), { ...row, autoInstall: enabled, revision }], old.raw);
      notify({ botId }, 'preference', { autoInstall: enabled, revision });
      return { autoInstall: enabled, revision };
    }
  });
}

module.exports = { createDshHubService };
