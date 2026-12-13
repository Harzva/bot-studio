'use strict';
const crypto = require('node:crypto');
const context = require('./context');
const { unifiedContextLocator } = require('./unified-org-context');
const { insertKnowledgeMessage, knowledgeSourceId } = require('./knowledge-context');
const { formatUntrustedBriefMessage } = require('./project-living-brief');
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const sha = value => crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(canonical(value))).digest('hex');
const botAssetToken = (kind, value) => kind + ':' + sha(value);
const ref = (sourceType, storeId, nativeId) => ({ sourceType, storeId, nativeId });

function sessionIdentity({ spaceId, botInstanceId, botId, threadId, adapterId, hostId, rootId, locatorRevision, configIdentity, sessionGeneration = 0 }) {
  const parts = { spaceId, botInstanceId, threadId, adapterId, hostId, rootId: rootId || null,
    locatorRevision: locatorRevision || 0, configIdentity, sessionGeneration };
  if (Object.entries(parts).some(([key, value]) => !['rootId', 'locatorRevision', 'sessionGeneration'].includes(key) && (typeof value !== 'string' || !value))) throw new Error('Incomplete native session identity');
  // Retain the desktop prefix so existing deleted-Bot/reset handling can find
  // this lane. The thread/config/root identity is never the display name.
  return { ...parts, sessionKey: 'desktop:' + botId + ':unified:' + sha(parts), identitySha256: sha(parts) };
}

function projectAgentSessionThreadId(key) {
  return /^desktop:thread_exec_([A-Za-z0-9][A-Za-z0-9_.-]{0,199}):unified:[a-f0-9]{64}$/.exec(key)?.[1] || null;
}

function modelEvidence({ requested, resolved, requestedModel, resolvedModel, adapterId, providerId, result, at = new Date().toISOString() }) {
  const state = result?.adapterState;
  const model = state?.session?.models?.currentModelId || state?.session?.configOptions?.find(option => option.category === 'model')?.currentValue || null;
  const reported = typeof result?.reportedModel === 'string' ? result.reportedModel : typeof model === 'string' ? model : null;
  return { requested: requested ?? requestedModel ?? null, resolved: resolved ?? resolvedModel ?? null, reported,
    providerId: providerId || null, adapterId: adapterId || null, observedAt: at,
    evidence: reported ? { kind: result?.reportedModel ? 'provider-response' : 'acp-session-state', nativeSessionId: result?.sessionId || state?.session?.id || null } : { kind: 'unavailable', reason: 'Executor did not report an actual model identity' } };
}

function capabilityMatrix({ adapterId, transport, spec, result }) {
  const state = result?.adapterState, negotiated = state?.capabilities;
  const created = Boolean(result?.sessionId || typeof result?.text === 'string' && result.text.trim());
  const observed = (supported, evidence) => ({ supported, evidence });
  if (transport === 'appserver') return {
    adapterId, transport,
    create: { declared: Boolean(spec?.appserver), observed: observed(created ? true : null, created ? 'codex-thread-response' : 'not-confirmed') },
    list: { declared: true, observed: observed(null, 'requires-live-query'), available: false },
    inspect: { declared: true, observed: observed(true, 'local-provenance'), available: true },
    resume: { declared: true, observed: observed(result?.resumed === true ? true : null, result?.resumed ? 'codex-thread-resume-response' : 'not-yet-resumed'), available: Boolean(result?.sessionId) },
    cancel: { declared: true, observed: observed(null, 'requires-cancel-test'), available: true },
    modelReport: { declared: null, observed: observed(Boolean(result?.reportedModel), 'actual-model-unavailable; thread-configuration-recorded-separately') },
    contextReport: { declared: null, observed: observed(false, 'native-history-owned-by-codex; current-submission-manifest-only') }
  };
  return {
    adapterId, transport,
    create: { declared: Boolean(transport === 'acp' ? spec?.acp : spec?.cli), observed: observed(created ? true : null, created ? 'native-session-or-completed-output' : 'not-confirmed') },
    list: { declared: null, observed: observed(negotiated?.session?.list ?? null, state ? 'acp-initialize' : 'unavailable'), available: false },
    inspect: { declared: true, observed: observed(true, 'local-provenance'), available: true },
    resume: { declared: transport === 'acp' ? spec?.adapter?.capabilities?.sessions === 'acp-load' ? true : null : false,
      observed: observed(transport === 'cli' ? false : negotiated?.loadSession ?? null, state ? 'acp-initialize' : transport === 'cli' ? 'oneshot-contract' : 'unavailable'),
      available: transport === 'acp' && negotiated?.loadSession === true && Boolean(result?.sessionId) },
    cancel: { declared: true, observed: observed(null, 'requires-cancel-test'), available: true },
    modelReport: { declared: null, observed: observed(Boolean(modelEvidence({ result }).reported), state ? 'acp-session-state' : 'unavailable') },
    contextReport: { declared: null, observed: observed(false, 'submitted-manifest-only; executor-internal-context-unavailable') }
  };
}

// Exact submitted prompt parts are captured by the assembler. A source ref and
// digest describe EACH item, rather than re-labelling an entire current prompt
// as historical context. The reader must re-authorize every source before text.
function assembleManifest({ spaceId, thread, botRef, bot, messages, task, fileItems = [], handoffItems = [], contextOptions = null, marketKnowledge = null, livingBrief = null, delegationSummary = null }) {
  const scopedPersona = spaceId !== 'personal' && !bot.unifiedRoleStyleApplied ? [bot.persona, bot.role ? '本空间角色说明：' + bot.role : '', bot.style ? '本空间表达风格：' + bot.style : ''].filter(Boolean).join('\n') : bot.persona;
  const assembled = context.assemble({ ...bot, persona: scopedPersona, messages, summary: null },
    { ...(contextOptions || {}), returnEvidence: true });
  const storeId = spaceId + ':' + botRef.id;
  const items = assembled.evidence.map(item => {
    const sourceRef = item.messageId ? ref('unified-message', thread.id, item.messageId)
      : item.key === 'persona' && bot.unifiedPersonaEntry ? ref('bot-context-entry', storeId, unifiedContextLocator(bot.unifiedPersonaEntry))
      : item.sourceObject ? ref('bot-context-item', storeId, botAssetToken(item.sourceObject.kind, item.sourceObject.value))
      : item.key === 'digest' ? ref('unified-message-prefix', thread.id, item.sources.length + ':' + sha(item.sources))
      : ref('bot-context', storeId, item.key);
    return { kind: item.key, sourceRef, spaceId, revision: item.revision || sha(item.text), digest: sha(item.text),
      range: item.range || null, truncated: item.truncated === true, text: item.text,
      phase: 'planned', evidence: 'openbot-assembled', capturedAt: new Date().toISOString(),
      ...(item.sources ? { sources: item.sources.map(source => ({ messageId: source.messageId })) } : {}) };
  });
  for (const entry of bot.unifiedContextItems || []) {
    assembled.messages.push({ role: 'system', content: entry.text });
    items.push({ kind: entry.kind, sourceRef: ref('bot-context-entry', storeId, unifiedContextLocator(entry)), spaceId,
      revision: entry.revision || sha(entry.text), digest: sha(entry.text), text: entry.text, truncated: entry.truncated === true,
      phase: 'planned', evidence: 'scoped-host-context', ...(entry.source ? { source: entry.source } : {}), ...(entry.omitted ? { omitted: entry.omitted } : {}) });
  }
  if (!bot.unifiedContextItems && bot.sharedAssets?.version) {
    for (const knowledge of bot.sharedAssets.knowledge || []) {
      const text = JSON.stringify(knowledge);
      assembled.messages.push({ role: 'system', content: text });
      items.push({ kind: 'shared-knowledge', sourceRef: ref('bot-context-item', storeId, botAssetToken('shared-knowledge', { version: bot.sharedAssets.version, digest: bot.sharedAssets.digest || '', knowledge })),
        spaceId, revision: bot.sharedAssets.version, digest: sha(text), text, truncated: false, phase: 'planned', evidence: 'fixed-shared-version' });
    }
  }
  for (const message of messages.filter(message => message.resultRef && message.resultAvailable === true).slice(-12)) {
    const result = message.resultRef, text = message.text.slice(0, 16000);
    assembled.messages.push({ role: 'system', content: text });
    items.push({ kind: 'delegation-result', sourceRef: ref('unified-message', result.threadId, result.messageId), spaceId,
      revision: sha(text), digest: sha(text), text, truncated: message.text.length > 16000, phase: 'planned',
      evidence: 'completed-run-result-reference', returnMessageId: message.id, runId: result.runId, taskId: result.taskId });
  }
  if (delegationSummary) {
    assembled.messages.push({ role: 'system', content: delegationSummary });
    items.push({ kind: 'task-delegation', sourceRef: task ? ref('work-task', spaceId, task.id) : ref('unified-thread', spaceId, thread.id),
      spaceId, revision: task?.revision || thread.revision, digest: sha(delegationSummary), text: delegationSummary,
      truncated: false, phase: 'planned', evidence: 'scoped-host-context' });
  }
  if (task) {
    const text = ['工作目标：' + task.goal, '验收标准：' + String(task.acceptanceCriteria || '用户确认交付结果')].join('\n');
    assembled.messages.push({ role: 'system', content: text });
    items.push({ kind: 'task-criteria', sourceRef: ref('work-task', spaceId, task.id), spaceId, revision: task.revision, digest: sha(text), text, truncated: false, phase: 'planned', evidence: 'explicit-task' });
  }
  for (const item of [...handoffItems, ...fileItems]) {
    assembled.messages.push({ role: 'system', content: item.text });
    items.push({ ...item, spaceId, phase: 'planned', digest: sha(item.text), evidence: item.evidence || 'explicit-context-selection' });
  }
  if (marketKnowledge) {
    const text = marketKnowledge.message.content;
    const sourceId = knowledgeSourceId(marketKnowledge);
    assembled.messages = insertKnowledgeMessage(assembled.messages, marketKnowledge.message);
    items.push({ kind: 'market-knowledge-reference', sourceRef: ref('market-knowledge-reference', storeId, sourceId),
      spaceId, revision: sourceId, digest: sha(text), text,
      truncated: marketKnowledge.documents.some(document => document.truncated === true), phase: 'planned',
      evidence: sourceId.startsWith('local:') ? 'scoped-knowledge-reference' : 'pinned-knowledge-pack' });
  }
  if (livingBrief && typeof livingBrief.content === 'string' && livingBrief.content.trim() && thread?.primaryProjectId) {
    const briefContent = livingBrief.promptText || formatUntrustedBriefMessage(livingBrief);
    const briefMsg = { role: 'user', content: briefContent };
    assembled.messages = insertKnowledgeMessage(assembled.messages, briefMsg);
    items.push({
      kind: 'project-living-brief',
      sourceRef: ref('project-living-brief', spaceId, String(livingBrief.id) + ':rev:' + String(livingBrief.revision || 1)),
      spaceId,
      revision: livingBrief.revision || 1,
      digest: sha(briefContent),
      text: briefContent,
      truncated: false,
      untrusted: true,
      provenance: 'untrusted',
      phase: 'planned',
      evidence: livingBrief.crossEngineSwitch ? 'project-living-brief-cross-engine-mount' : 'project-living-brief-auto-mount',
      briefRevision: livingBrief.revision || 1,
      projectId: thread.primaryProjectId
    });
  }
  return { messages: assembled.messages, items, completeness: 'openbot-submission-only', executorInternalContext: 'unavailable' };
}
module.exports = { sha, botAssetToken, sessionIdentity, projectAgentSessionThreadId, modelEvidence, capabilityMatrix, assembleManifest };
