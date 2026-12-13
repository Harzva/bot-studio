'use strict';

// Codex can ask the client for permission *before* invoking our MCP server.
// This gate covers discovery and presenting an application request only.
// Changing a route and sending text retain their separate owner approvals.
const {createHash, randomUUID} = require('node:crypto');
const {validBotId} = require('./persistence');

const object = x => x && typeof x === 'object' && !Array.isArray(x);
const only = (x, fields) => object(x) && Object.keys(x).every(k => fields.includes(k));
const routeActions = new Set(['claude.route-select', 'claude.route-status']);
const exact = (x, fields) => only(x, fields) && Object.keys(x).length === fields.length;

function group(tool, input, primary) {
  if (tool === 'claude_bot') {
    if (exact(input, ['action']) && input.action === 'list') return 'delegate';
    if (exact(input, ['action','recipient','instruction']) && input.action === 'ask' &&
        typeof input.recipient === 'string' && /^peer_[a-f0-9]{24}$/.test(input.recipient) &&
        typeof input.instruction === 'string' && input.instruction.trim() && input.instruction.length <= 1800)
      return 'delegate';
    return null;
  }
  if (!primary || tool !== 'settings_manage' || !exact(input,['actionId','json']) ||
      typeof input.json !== 'string' || input.json.length > 4096) return null;
  let args;
  try { args = JSON.parse(input.json); } catch { return null; }
  if (input.actionId === 'settings.describe') {
    if (!only(args, ['domain','actionId','query','offset','limit'])) return null;
    if (args.domain === 'targets' || routeActions.has(args.actionId) ||
        (typeof args.query === 'string' && /claude|magpie|openrouter/i.test(args.query))) return 'connect';
  }
  if (input.actionId === 'claude.route-status' && exact(args,['botId']) && validBotId(args.botId)) return 'connect';
  if (input.actionId === 'claude.route-select' && exact(args,['botId','modelId','selection']) && validBotId(args.botId) &&
      typeof args.modelId === 'string' && (args.modelId === 'native' || /^openrouter\/anthropic\/claude-[a-z0-9.-]{1,90}$/.test(args.modelId)) &&
      typeof args.selection === 'string' && /^[a-f0-9]{64}$/.test(args.selection)) return 'connect';
  return null;
}

// Both tools use flat string parameters. Keep only a digest until Codex
// completes the item. Do not retain private instructions in the permission.
function digest(tool, args) {
  return createHash('sha256').update(JSON.stringify([tool,Object.keys(args).sort().map(k=>[k,args[k]])])).digest('hex');
}

function createClaudeConsent({botId, primary, signal, assertCurrent, approve}) {
  const items = new Map(), seen = new Set(), decisions = new Map();
  function observe(method, item) {
    if (!item || item.type !== 'mcpToolCall' || item.server !== 'openbot_settings' ||
        typeof item.id !== 'string' || !item.id || item.id.length > 240) return;
    if (items.has(item.id)) {
      items.get(item.id).stop.abort();
      items.delete(item.id);
    }
    if (method !== 'item/started' || item.status !== 'inProgress' || item.pluginId != null ||
        item.environmentId != null || seen.has(item.id) || seen.size >= 128 || signal.aborted) return;
    seen.add(item.id);
    const scope = group(item.tool, item.arguments, primary);
    if (scope) items.set(item.id, {scope, key:digest(item.tool,item.arguments), stop:new AbortController(), claimed:false});
  }

  function claim(p) {
    // Untrusted servers can supply arbitrary _meta. Require a matching live
    // Codex item on the very same host-bound bridge, thread and turn.
    const meta = p?._meta, schema = p?.requestedSchema;
    if (signal.aborted || p?.serverName !== 'openbot_settings' || p.mode !== 'form' ||
        p.environmentId != null || 'url' in p || 'elicitationId' in p ||
        !exact(schema,['type','properties']) || schema.type !== 'object' || !exact(schema.properties,[]) ||
        meta?.codex_approval_kind !== 'mcp_tool_call' || !group(meta.tool_name,meta.tool_params,primary)) return null;
    const key = digest(meta.tool_name, meta.tool_params);
    const matches = Array.from(items.values()).filter(item => item.key === key);
    if (matches.length !== 1 || matches[0].claimed) return null;
    const item = matches[0];
    item.claimed = true;
    return async () => {
      const {scope} = item;
      const lifetime = AbortSignal.any([signal, item.stop.signal]);
      if (lifetime.aborted) return 'cancel';
      assertCurrent();
      // A decision (including a refusal) is valid for this group in this
      // single runTurn only. Never tell Codex to persist a grant.
      if (!decisions.has(scope)) {
        const question = scope === 'connect'
          ? '允许 Codex 本轮查询 Claude 连接？' : '允许 Codex 本轮查找 Claude Bot？';
        const summary = scope === 'connect'
          ? '本轮可查询 Bot 和空间目录、Claude 连接与可选模型。更换连接需要另行确认。'
          : '本轮可查询已连接的 Claude Bot 名称和模型。发送文字需要另行确认。';
        const request = {name:'codex_claude_access',id:randomUUID(),title:question,summary,desc:summary,
          userConfirmationOnly:true,risk:'confirm',signal:lifetime,args:{scope},
          claudeReview:{kind:'codex-access',scope,fromId:botId}};
        decisions.set(scope,Promise.resolve().then(() => {
          if (lifetime.aborted) return false;
          assertCurrent();
          return approve(request);
        }).then(res => !lifetime.aborted && res?.ok === true && typeof res.approvalId === 'string' && !!res.approvalId,
          () => false));
      }
      const approved = await decisions.get(scope);
      if (lifetime.aborted) return 'cancel';
      assertCurrent();
      return approved ? 'accept' : 'decline';
    };
  }
  return {observe,claim};
}

module.exports = {createClaudeConsent};
