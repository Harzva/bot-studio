'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { createAgSetHost, PROTOCOL_VERSION } = require('../vendor/ag-set');
const { validBotId } = require('./persistence');
const { filesystemIdentity, sameFilesystemIdentity } = require('./fs-identity');
const { atomicWrite } = require('./unified-thread-store');

const settingId = 'workspace.execution-root';
const scopeValue = Object.freeze({ access: 'read-only', appliesTo: 'next-personal-chat' });
const setting = {
  settingId,
  title: '下一轮个人会话的只读目录',
  writable: true,
  confirmation: 'required',
  valueSchema: { anyOf: [{ type: 'null' }, {
    type: 'object',
    required: ['rootId', 'access', 'appliesTo'],
    properties: {
      rootId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' },
      access: { const: scopeValue.access },
      appliesTo: { const: scopeValue.appliesTo }
    },
    additionalProperties: false
  }] }
};
const actions = new Map([
  ['workspace.execution-read', ['read', []]],
  ['workspace.execution-propose', ['propose', ['rootId', 'expectedRevision']]],
  ['workspace.execution-apply', ['apply', ['proposalId']]],
  ['workspace.execution-status', ['status', ['proposalId']]]
]);
const validRootId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const validProposalId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const validRevision = value => typeof value === 'string' && value.length > 0 && value.length <= 128;
const recordObject = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function validateArgs(args, fields) {
  if (!recordObject(args) || Reflect.ownKeys(args).length !== fields.length ||
      fields.some(key => !Object.hasOwn(Object.getOwnPropertyDescriptor(args, key) || {}, 'value')) ||
      (fields.includes('rootId') && (!validRootId(args.rootId) || !validRevision(args.expectedRevision))) ||
      (fields.includes('proposalId') && !validProposalId(args.proposalId))) {
    fail('SETTINGS_INVALID', '工作目录操作参数无效。');
  }
}

function unwrap(response) {
  if (response.ok) return response.result;
  const errors = {
    INVALID_REQUEST: ['SETTINGS_INVALID', '工作目录操作参数无效。'],
    INVALID_VALUE: ['SETTINGS_INVALID', '工作目录选择无效。'],
    REVISION_CONFLICT: ['STALE_REVISION', '工作目录选择已变化，请重新读取。'],
    UNAVAILABLE: ['SETTINGS_UNAVAILABLE', '此工作目录操作或提案不可用。'],
    INVALID_STATE: ['SETTINGS_UNAVAILABLE', '此工作目录提案当前不可确认。']
  };
  fail(...(errors[response.error.code] || ['SETTINGS_UNAVAILABLE', '工作目录设置暂不可用。']));
}

function rootBinding(root) {
  if (!root || !validRootId(root.id) || root.hostId !== 'local' || root.status !== 'online' || root.revokedAt || root.deletedAt ||
      typeof root.canonicalPath !== 'string' || !path.isAbsolute(root.canonicalPath) || root.canonicalPath.includes('\0') ||
      (root.path !== undefined && root.path !== root.canonicalPath) || !Number.isSafeInteger(root.locatorRevision) || root.locatorRevision < 1 ||
      typeof root.filesystemIdentity !== 'string' || !root.filesystemIdentity || !recordObject(root.authorizationRef) ||
      !['sourceType', 'nativeId'].every(key => typeof root.authorizationRef[key] === 'string' && root.authorizationRef[key]) ||
      !['storeId', 'hostId'].some(key => typeof root.authorizationRef[key] === 'string' && root.authorizationRef[key])) return null;
  return {
    rootId: root.id,
    canonicalPath: root.canonicalPath,
    locatorRevision: root.locatorRevision,
    filesystemIdentity: root.filesystemIdentity,
    authorizationRef: structuredClone(root.authorizationRef)
  };
}

function labelFor(root) {
  return (typeof root.name === 'string' ? root.name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 160) : '') || root.id;
}

function createAgSetWorkspace({ stateFile, eligible, listRoots, resolveRoot, submittedChatSourceIds, now = Date.now } = {}) {
  if (typeof stateFile !== 'string' || !path.isAbsolute(stateFile) || stateFile.includes('\0') ||
      [eligible, listRoots, resolveRoot, submittedChatSourceIds, now].some(value => typeof value !== 'function')) {
    fail('SETTINGS_HOST_INVALID', '工作目录服务缺少可信宿主配置。');
  }

  function load() {
    let fd;
    try { fd = fs.openSync(stateFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
    catch (error) {
      if (error.code === 'ENOENT') return { schema: 1, selections: {}, proposals: {}, receipts: {} };
      throw error;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
        fail('SETTINGS_RECOVERY_REQUIRED', '工作目录设置存储需要恢复。');
      }
      const data = JSON.parse(fs.readFileSync(fd, 'utf8'));
      if (data?.schema !== 1 || ![data.selections, data.proposals, data.receipts].every(recordObject)) {
        fail('SETTINGS_RECOVERY_REQUIRED', '工作目录设置存储需要恢复。');
      }
      return data;
    } finally { fs.closeSync(fd); }
  }

  function save(data) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    atomicWrite(stateFile, data);
  }

  function authorized(ctx, botId = ctx?.actor?.botId) {
    if (ctx?.signal?.aborted) fail('ABORTED', '工作目录操作已取消。');
    if (!validBotId(botId) || botId !== ctx?.actor?.botId || ctx.actor.spaceId !== null || ctx.actor.mode !== 'private' ||
        typeof ctx.assertAuthorized !== 'function' || eligible(botId) !== true) {
      fail('SETTINGS_SCOPE_DENIED', '工作目录选择仅适用于当前主 Bot 的个人会话。');
    }
    const verdict = ctx.assertAuthorized();
    if (verdict && typeof verdict.then === 'function') fail('SETTINGS_HOST_INVALID', '工作目录授权检查必须同步完成。');
    if (verdict === false) fail('SETTINGS_SCOPE_DENIED', '工作目录选择授权已失效。');
    return botId;
  }

  function rootCatalog() {
    const roots = new Map();
    for (const root of listRoots()) {
      if (validRootId(root?.id)) roots.set(root.id, roots.has(root.id) ? null : root);
    }
    return roots;
  }

  function resolvedRoot(rootId) {
    try {
      const resolved = resolveRoot(rootId);
      const binding = rootBinding(resolved);
      if (binding?.rootId !== rootId || fs.realpathSync(binding.canonicalPath) !== binding.canonicalPath) return null;
      const stat = fs.lstatSync(binding.canonicalPath, { bigint: true });
      if (!stat.isDirectory() || !sameFilesystemIdentity(binding.filesystemIdentity, filesystemIdentity(stat))) return null;
      return { binding, label: labelFor(resolved) };
    } catch (_) {
      return null;
    }
  }

  function registeredRoot(rootId, catalog = rootCatalog()) {
    const binding = rootBinding(catalog.get(rootId));
    const root = binding && selectedRoot(binding);
    return root ? { binding, label: labelFor(catalog.get(rootId)) } : null;
  }

  function selectedRoot(binding) {
    const root = resolvedRoot(binding.rootId);
    return isDeepStrictEqual(root?.binding, binding) ? root : null;
  }

  function snapshot(data, botId) {
    const selection = data.selections[botId];
    const pending = selection?.pending;
    const available = Array.isArray(pending?.excludedSourceIds) && selectedRoot(pending.binding);
    return {
      value: available ? pending.value : null,
      revision: selection?.revision ?? '0',
      activation: available ? 'pending' : 'effective'
    };
  }

  function session(botId, ctx, proposalBinding) {
    const target = { appId: 'bot-studio', scope: 'workspace', targetId: `personal:${botId}` };
    const requester = `bot:${botId}`;
    const approver = `native-settings-approval:${botId}`;
    const guard = () => authorized(ctx, botId);
    const proposals = {
      insert(proposal) {
        guard();
        if (!proposalBinding || !selectedRoot(proposalBinding)) fail('SETTINGS_UNAVAILABLE', '工作目录已变化，请重新选择。');
        const data = load();
        if (data.proposals[proposal.proposalId]) fail('SETTINGS_UNAVAILABLE', '工作目录提案编号重复。');
        data.proposals[proposal.proposalId] = { ...proposal, botId, binding: proposalBinding };
        save(data);
      },
      get(proposalId) {
        guard();
        const proposal = load().proposals[proposalId];
        return proposal?.botId === botId ? proposal : null;
      },
      transition(proposalId, from, update) {
        guard();
        const data = load();
        const proposal = data.proposals[proposalId];
        if (proposal?.botId !== botId || proposal.state !== from) return false;
        data.proposals[proposalId] = { ...proposal, ...update };
        save(data);
        return true;
      }
    };
    const adapter = {
      read() { guard(); return snapshot(load(), botId); },
      commit({ expectedRevision, proposalId, value, admit }) {
        const data = load();
        if (data.receipts[proposalId]) return;
        const proposal = data.proposals[proposalId];
        const selection = data.selections[botId];
        const rootMatches = proposal?.botId === botId && proposal.state === 'applying' &&
          isDeepStrictEqual(value, { rootId: proposal.binding.rootId, ...scopeValue }) && selectedRoot(proposal.binding);
        const verdict = admit();
        let receipt;
        if (verdict !== 'allowed') receipt = { state: verdict };
        else if (!rootMatches) receipt = { state: 'denied' };
        else if ((selection?.revision ?? '0') !== expectedRevision) receipt = { state: 'conflict' };
        else {
          const revision = randomUUID();
          if (selection?.pending) data.receipts[selection.pending.proposalId].activationStatus = 'superseded';
          const excludedSourceIds = [...new Set(submittedChatSourceIds(botId))];
          data.selections[botId] = { revision, pending: { proposalId, value, binding: proposal.binding, excludedSourceIds } };
          receipt = { state: 'committed', snapshot: { value, revision, activation: 'pending' } };
        }
        // The compare-and-set and original-ID receipt are written in one synchronous turn.
        data.receipts[proposalId] = { receipt, ...(receipt.state === 'committed' ? { activationStatus: 'pending' } : {}) };
        save(data);
      },
      receipt({ proposalId }) { guard(); return load().receipts[proposalId]?.receipt; }
    };
    const sdk = createAgSetHost({
      targets: [{ target, title: 'Bot Studio 个人会话', settings: [setting], adapter }],
      proposals,
      now,
      authorize({ principalId, action, requesterId }) {
        guard();
        return action === 'approve' ? principalId === approver && requesterId === requester : principalId === requester;
      }
    });
    const client = sdk.bind(requester);
    async function checked(call) {
      guard();
      const response = await call();
      guard();
      return response;
    }
    return {
      call: (operation, args) => checked(() => client.call(operation, { protocolVersion: PROTOCOL_VERSION, ...args })),
      review: proposalId => checked(() => sdk.review({ principalId: approver, proposalId })),
      decide: (proposalId, approve) => checked(() => sdk.decide({ principalId: approver, proposalId, approve })),
      proposal: proposals.get,
      address: { target, settingId }
    };
  }

  function withActivation(result, botId) {
    if (result.state !== 'committed') return result;
    const data = load();
    const stored = data.receipts[result.proposalId];
    const pending = data.selections[botId]?.pending;
    const available = stored.activationStatus !== 'pending' ||
      (pending?.proposalId === result.proposalId && Array.isArray(pending.excludedSourceIds) && selectedRoot(pending.binding));
    return { ...result, activationStatus: available ? stored.activationStatus : 'unavailable' };
  }

  async function run(actionId, args, ctx) {
    const action = actions.get(actionId);
    if (!action) fail('SETTINGS_INVALID', '未知的工作目录操作。');
    const [operation, fields] = action;
    validateArgs(args, fields);
    const botId = authorized(ctx);
    const root = operation === 'propose' ? registeredRoot(args.rootId) : null;
    if (operation === 'propose' && !root) fail('SETTINGS_UNAVAILABLE', '只能选择当前 Vault 中已授权的本机工作目录。');
    const bound = session(botId, ctx, root?.binding);
    if (operation === 'read') {
      const result = unwrap(await bound.call('read', bound.address));
      const catalog = rootCatalog();
      const roots = [...catalog.keys()].flatMap(rootId => {
        const root = registeredRoot(rootId, catalog);
        return root ? [{ rootId, label: root.label }] : [];
      });
      authorized(ctx, botId);
      return { ...result, roots };
    }
    if (operation === 'propose') {
      const proposal = unwrap(await bound.call('propose', {
        ...bound.address, expectedRevision: args.expectedRevision, value: { rootId: args.rootId, ...scopeValue }
      }));
      if (proposal.state !== 'awaiting_confirmation') return proposal;
      return { ...proposal,
        nextAction: { actionId: 'workspace.execution-apply', json: JSON.stringify({ proposalId: proposal.proposalId }) },
        message: '提案已生成。现在调用 nextAction 打开宿主确认卡，再等待用户决定。' };
    }
    const status = async () => unwrap(await bound.call('status', args));
    const prior = await status();
    if (operation === 'status' || !['awaiting_confirmation', 'ready'].includes(prior.state)) {
      authorized(ctx, botId);
      return withActivation(prior, botId);
    }
    if (ctx.hostBeforeCommit !== undefined) {
      if (typeof ctx.hostBeforeCommit !== 'function') fail('SETTINGS_HOST_INVALID', '工作目录宿主守卫无效。');
      authorized(ctx, botId);
      if (await ctx.hostBeforeCommit() === false) fail('SETTINGS_SCOPE_DENIED', '工作目录选择授权已失效。');
      authorized(ctx, botId);
    }
    if (prior.state === 'awaiting_confirmation') {
      // This entry point is called only after the native settings action has been approved.
      const decision = await bound.decide(args.proposalId, true);
      if (decision.ok && decision.result.state === 'expired') return decision.result;
      if (!decision.ok && decision.error.code !== 'INVALID_STATE') unwrap(decision);
    }
    const result = unwrap(await bound.call('apply', args));
    authorized(ctx, botId);
    return withActivation(result, botId);
  }

  async function preview(args, ctx) {
    validateArgs(args, ['proposalId']);
    const botId = authorized(ctx);
    const bound = session(botId, ctx);
    let { state } = unwrap(await bound.call('status', args));
    if (state === 'awaiting_confirmation') {
      const reviewed = await bound.review(args.proposalId);
      if (!reviewed.ok && reviewed.error.code === 'INVALID_STATE') {
        ({ state } = unwrap(await bound.call('status', args)));
      } else unwrap(reviewed);
    }
    if (!['awaiting_confirmation', 'ready'].includes(state)) return { state };
    const proposal = bound.proposal(args.proposalId);
    if (!['awaiting_confirmation', 'ready'].includes(proposal?.state) || now() >= proposal.expiresAt) {
      return { state: unwrap(await bound.call('status', args)).state };
    }
    const root = selectedRoot(proposal.binding);
    authorized(ctx, botId);
    if (!root) fail('SETTINGS_UNAVAILABLE', '工作目录已变化，请重新选择。');
    // A persisted SDK decision can outlive an interrupted request. Prompt again before retrying its write.
    return { state: 'awaiting_confirmation', rootId: root.binding.rootId, label: root.label, canonicalPath: root.binding.canonicalPath };
  }

  async function decline(args, ctx) {
    validateArgs(args, ['proposalId']);
    const bound = session(authorized(ctx), ctx);
    const result = await bound.decide(args.proposalId, false);
    return !result.ok && result.error.code === 'INVALID_STATE' ? unwrap(await bound.call('status', args)) : unwrap(result);
  }

  function claim({ botId, runId, sourceMessageId } = {}) {
    if (!validBotId(botId) || typeof runId !== 'string' || !runId ||
        typeof sourceMessageId !== 'string' || !sourceMessageId || eligible(botId) !== true) return null;
    const data = load();
    const pending = data.selections[botId]?.pending;
    // Already queued messages cannot acquire permissions granted after the send.
    if (!Array.isArray(pending?.excludedSourceIds) || pending.excludedSourceIds.includes(sourceMessageId)) return null;
    const root = selectedRoot(pending.binding);
    const stored = data.receipts[pending.proposalId];
    stored.activationStatus = root ? 'claimed' : 'unavailable';
    if (root) stored.runId = runId;
    data.selections[botId] = { revision: randomUUID() };
    save(data);
    if (!root) fail('SETTINGS_SCOPE_DENIED', '已选择的工作目录已撤销或变化，无法用于本轮会话。');

    let withdrawn = false;
    return Object.freeze({
      rootId: root.binding.rootId,
      label: root.label,
      scope() {
        if (!withdrawn && eligible(botId) === true && selectedRoot(pending.binding)) {
          const cwd = root.binding.canonicalPath;
          return { botId, cwd, boundRootPath: cwd };
        }
        if (!withdrawn) {
          withdrawn = true;
          const latest = load();
          latest.receipts[pending.proposalId].activationStatus = 'unavailable';
          save(latest);
        }
        fail('SETTINGS_SCOPE_DENIED', '本轮工作目录已撤销或变化，无法继续读取。');
      }
    });
  }

  return Object.freeze({ run, preview, decline, claim });
}

module.exports = { createAgSetWorkspace };
