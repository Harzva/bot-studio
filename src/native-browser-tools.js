'use strict';

const { createToolPolicy } = require('./tools');
const { BROWSER_TOOLS } = require('./delegation');
const { createComputerToolBridge } = require('./computer-tool-bridge');

const fail = (message, code) => { throw Object.assign(new Error(message), { code }); };

// The host owns identity, policy and action history. A provider receives only
// tools for one Bot's browser, never an API for selecting another execution host.
async function createNativeBrowserTools({ botId, policyOptions, guard, signal, nodePath, abortRun } = {}) {
  if (!botId || typeof guard !== 'function') fail('Missing browser execution authority', 'BROWSER_AUTHORITY_REQUIRED');
  const localAbort = new AbortController();
  const policySignal = signal ? AbortSignal.any([signal, localAbort.signal]) : localAbort.signal;
  const allowedTools = [...BROWSER_TOOLS, ...(typeof policyOptions?.deps?.appObserve === 'function' ? ['app_observe'] : [])];
  const policy = createToolPolicy({ ...policyOptions, signal: policySignal, maxSteps: 32,
    allowedTools, callModel: () => fail('The CLI owns its model calls', 'NO_MODEL') });
  const tools = policy.schemas.map(({ function: tool }) => {
    const schema = structuredClone(tool.parameters);
    delete schema.properties.botId;
    schema.required = (schema.required || []).filter(name => name !== 'botId');
    schema.additionalProperties = false;
    return { name: tool.name, description: tool.description, inputSchema: schema };
  });
  let calls = 0;
  const bridge = await createComputerToolBridge({ tools, guard, signal, nodePath,
    call: async (name, args, id, request = {}) => {
      const cancelled = () => { localAbort.abort(); if (typeof abortRun === 'function') abortRun(); };
      if (request.signal?.aborted) cancelled();
      request.signal?.addEventListener('abort', cancelled, { once: true });
      try {
      if (policySignal.aborted) fail('Browser operation cancelled', 'ABORTED');
      guard();
      if (!allowedTools.includes(name) || !args || typeof args !== 'object' || Array.isArray(args) ||
          Object.keys(args).some(key => ['botId', 'hostId', 'screenDriverId', 'scope', 'instanceId', 'spaceId', 'workspaceId'].includes(key))) {
        fail('This tool belongs to the current Bot browser only', 'BROWSER_SCOPE_DENIED');
      }
      if (calls >= 32 || policy.stop !== 'done') fail('Browser tool limit reached; verify the current page before continuing', 'BROWSER_RUN_STOPPED');
      calls++;
      // A CLI has already made this decision. Never run the API before-model
      // hook here: it can refresh a taken-over screen without showing that
      // observation to the CLI, authorizing coordinates from an older frame.
      // Existing browser deps reject stale generations until the CLI observes.
      const batch = policy.acceptReply({ content: '', tool_calls: [{ id, type: 'function',
        function: { name, arguments: JSON.stringify(name === 'app_observe' ? args : { ...args, botId }) } }] });
      const result = await policy.executeCall(batch[0]);
      policy.finishBatch();
      guard();
      // Use policy feedback for text. Images are delivered as separate MCP
      // blocks by the bridge, with the same observation as the API tool path.
      const content = result?.content || '{}';
      let data;
      try { data = JSON.parse(content); } catch (_) { data = { ok: false, error: content }; }
      // Policy text intentionally redacts image URLs. Those placeholders are
      // metadata, not additional image blocks; expose exactly the real capture.
      data = JSON.parse(JSON.stringify(data, (key, value) => key === 'dataUrl' ? undefined : value));
      const image = result?.outcome?.data?.dataUrl || result?.outcome?.data?.shot?.dataUrl;
      // Retain only a small protocol tail: the CLI already owns its history.
      policy.messages.splice(0, Math.max(0, policy.messages.length - 8));
      return { ...data, ...(result?.outcome?.code ? { code: result.outcome.code } : {}),
        ...(image ? { dataUrl: image } : {}) };
      } finally { request.signal?.removeEventListener('abort', cancelled); }
    } });
  return { mcpServers: bridge.mcpServers, close: reason => bridge.close(reason),
    drain: () => bridge.drain(), result: error => policy.finish(error), get calls() { return calls; } };
}

module.exports = { createNativeBrowserTools };
