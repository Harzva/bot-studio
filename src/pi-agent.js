'use strict';

const { createToolPolicy, bounded, checkAbort, failure, normalizeReply } = require('./tools');

// The desktop remains CommonJS; Pi is ESM. Resolve the pinned SDK lazily so
// ordinary chat and the legacy driver do not initialize another model stack.
let sdkPromise;
function loadSdk() {
  if (!sdkPromise) sdkPromise = Promise.all([
    import('@earendil-works/pi-agent-core'),
    import('@earendil-works/pi-ai')
  ]).then(([core, ai]) => ({ ...core, ...ai }));
  return sdkPromise;
}

/**
 * Pi owns model/tool turn scheduling. OpenBot's shared policy owns all effects
 * and the ephemeral gateway protocol (including reasoning_content and images).
 * The custom stream bridge never makes a provider request through Pi itself.
 */
async function runPiAgent(opts = {}) {
  const policy = createToolPolicy(opts);
  try {
    const sdk = await loadSdk();
    checkAbort(opts.signal);
    return await runWithPi(sdk, policy, opts);
  } catch (error) {
    policy.finish(error);
    throw error;
  }
}

async function runWithPi(sdk, policy, opts) {
  const model = {
    id: 'openbot-gateway', name: 'Bot Studio configured gateway',
    api: 'openai-completions', provider: 'openbot', baseUrl: '',
    reasoning: false, input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000, maxTokens: 2048
  };
  const tools = [];
  const rawCalls = new Map();
  let fatalError = null;
  let hasBatch = false;

  // SDK validation is intentionally transport-only. The shared OpenBot policy
  // validates the original JSON without SDK coercion and audits even unknown,
  // malformed, aliased or unavailable calls. No raw arguments enter Pi's
  // scheduling transcript; each unique internal ID resolves to exactly one
  // original call, even when the provider repeats its own call IDs.
  const parameters = sdk.Type.Object({}, { additionalProperties: false });
  const registerCall = (raw, index) => {
    const id = 'pi_' + policy.steps + '_' + index;
    const name = raw.function.name;
    rawCalls.set(id, raw);
    if (!tools.some((tool) => tool.name === name)) tools.push({
      name, label: name, description: 'Execute through Bot Studio authorization and policy.',
      parameters, executionMode: 'sequential', replay: 'never',
      async execute(toolCallId) {
        if (fatalError || policy.stop !== 'done') return skippedResult();
        try {
          const original = rawCalls.get(toolCallId);
          if (!original) throw failure('Pi 工具调用上下文已失效', 'PI_DRIVER_ERROR');
          const result = await policy.executeCall(original);
          if (!result) return skippedResult();
          return {
            content: [{ type: 'text', text: result.content }],
            isError: !result.outcome.ok
          };
        } catch (error) {
          // Pi turns tool exceptions into tool results. Keep the original
          // cancellation/runtime error so the public driver still rejects and
          // the rest of a queued batch can never execute after this boundary.
          fatalError = error;
          return skippedResult();
        }
      }
    });
    return { type: 'toolCall', id, name, arguments: {} };
  };

  const streamFn = async () => {
    const stream = sdk.createAssistantMessageEventStream();
    const message = {
      role: 'assistant', content: [], api: model.api, provider: model.provider,
      model: model.id, timestamp: Date.now(), usage: emptyUsage(), stopReason: 'stop'
    };
    try {
      const response = await bounded((signal) => opts.callModel({
        messages: policy.messages.slice(), tools: policy.schemas, signal
      }), opts.signal, policy.modelTimeoutMs, '模型调用', opts.trackDependency);
      const reply = normalizeReply(response);
      const batch = policy.acceptReply(response);
      rawCalls.clear();
      tools.length = 0;
      hasBatch = batch.length > 0;
      const text = policy.stop === 'done' ? policy.replyContent : policy.text;
      if (text) message.content.push({ type: 'text', text });
      message.content.push(...batch.map(registerCall));
      message.stopReason = hasBatch ? 'toolUse' : 'stop';
      // Public usage remains the provider's original shape, accumulated and
      // emitted by policy. This private Pi message needs Pi's normalized shape.
      message.usage = piUsage(reply.usage);
      stream.push({ type: 'done', reason: message.stopReason, message });
    } catch (error) {
      fatalError = error;
      message.stopReason = error.code === 'ABORTED' ? 'aborted' : 'error';
      message.errorMessage = policy.publicText(error.message || String(error));
      stream.push({ type: 'error', reason: message.stopReason, error: message });
    }
    stream.end(message);
    return stream;
  };

  // Pi's transient transcript drives scheduling only. The gateway bridge uses
  // policy.messages, whose provider-native reasoning and multimodal ordering
  // must remain exact and must never be persisted or exposed as SDK events.
  const latestUser = [...policy.messages].reverse().find((message) => message.role === 'user');
  const prompt = typeof latestUser?.content === 'string' ? latestUser.content : '执行当前 Bot Studio 用户任务。';
  await sdk.runAgentLoop([{ role: 'user', content: prompt, timestamp: Date.now() }],
    { messages: [], tools }, {
      model,
      convertToLlm: (messages) => messages,
      toolExecution: 'sequential',
      prepareRequest: async () => { await policy.beforeModel(); },
      finishTurn: () => {
        checkAbort(opts.signal);
        if (fatalError) return { action: 'end' };
        if (hasBatch) {
          policy.finishBatch();
          hasBatch = false;
        }
        if (policy.stop !== 'done') return { action: 'end' };
      }
    }, () => {}, opts.signal, streamFn);
  if (fatalError) throw policy.publicError(fatalError);
  checkAbort(opts.signal);
  return policy.finish();
}

function skippedResult() {
  return { content: [{ type: 'text', text: '本轮执行已停止，未执行后续操作。' }], isError: true, terminate: true };
}

function emptyUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function piUsage(usage) {
  const result = emptyUsage();
  if (!usage || typeof usage !== 'object') return result;
  for (const [key, source] of [['input', 'prompt_tokens'], ['output', 'completion_tokens'], ['totalTokens', 'total_tokens']]) {
    const value = usage[key] ?? usage[source];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) result[key] = value;
  }
  return result;
}

module.exports = { runPiAgent };
