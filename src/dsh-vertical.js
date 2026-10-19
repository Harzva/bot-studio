'use strict';

const { runDshAgent, _dshHost } = require('./dsh-agent');
const { checkAbort, failure } = require('./tools');

function requireContracts(runtime) {
  if (typeof runtime.describeSpecialization !== 'function' || typeof runtime.prepareVerticalTask !== 'function'
    || typeof runtime.validateVerticalOutput !== 'function') {
    throw failure('DSH 底座尚未提供垂直任务契约接口', 'DSH_VERTICAL_INTERFACE_REQUIRED');
  }
}

/** Inspect host-reviewed domain contracts for an existing BOT; never boot a plugin. */
async function inspectDshSpecialization(options = {}) {
  const { runtime, profile } = await _dshHost.readDshProfileContext(options);
  requireContracts(runtime);
  return runtime.describeSpecialization(profile);
}

function narrowedLimits(options, task) {
  const result = {};
  for (const key of ['maxSteps', 'maxErrors']) {
    const ceiling = task.limits?.[key];
    if (ceiling === undefined) continue;
    const requested = Number(options[key]);
    result[key] = Number.isFinite(requested) && options[key] !== null
      ? Math.min(ceiling, Math.max(1, Math.floor(requested))) : ceiling;
  }
  return result;
}

function taskPrompt(prepared) {
  return [
    'Execute this host-defined domain task using only the authorized tools. Return one JSON object matching the output schema; do not add Markdown fences or explanatory text.',
    'Tool permission and user approval remain authoritative. Do not claim completion when required tool operations fail or are refused.',
    JSON.stringify({ specialization: prepared.specialization, task: {
      id: prepared.task.id, title: prepared.task.title, instructions: prepared.task.instructions,
      requiredTools: prepared.task.requiredTools, successCriteria: prepared.task.successCriteria,
      outputSchema: prepared.task.outputSchema,
    } }),
  ].join('\n');
}

/**
 * Execute a revision-bound vertical task through the ordinary DSH/OpenBot loop.
 * Contract validation proves structure; semantic success criteria require a
 * separate evaluator or review. Invalid output never rolls back tool effects.
 */
async function runDshVerticalTask(options = {}) {
  checkAbort(options.signal);
  const { runtime, profile } = await _dshHost.readDshProfileContext(options);
  requireContracts(runtime);
  // A vertical contract declares plugin capabilities. It does not implicitly
  // inherit the chat driver's default set of built-in host tools.
  const prepared = runtime.prepareVerticalTask({ profile, taskId: options.taskId, input: options.input,
    allowedTools: _dshHost.normalizedAllowedTools(options.allowedTools) });
  const allowedTools = prepared.harnessPlan.selection.allowedTools;
  if (typeof options.callModel !== 'function') throw failure('垂直任务需要显式的模型调用通道', 'NO_MODEL');
  const view = _dshHost.workbenchSnapshot(prepared.harnessPlan);
  const expected = { botId: prepared.botId, profileRevision: prepared.profileRevision,
    planRevision: prepared.harnessPlan.revision, workbenchRevision: view.revision };
  const result = await runDshAgent({ ...options, ...narrowedLimits(options, prepared.task), allowedTools,
    dshTaskType: prepared.task.taskType, dshCapabilityIds: prepared.task.capabilityIds,
    messages: [{ role: 'system', content: taskPrompt(prepared) }, { role: 'user', content: JSON.stringify(prepared.input) }],
  }, expected);
  checkAbort(options.signal);
  const provenance = { botId: prepared.botId, profileRevision: prepared.profileRevision,
    specializationId: prepared.specializationId, taskId: prepared.taskId, taskRevision: prepared.taskRevision,
    harnessPlanRevision: prepared.harnessPlan.revision, sessionId: result.dsh.sessionId,
    dshVersion: runtime.DSH_VERSION, runtimeVersion: runtime.RUNTIME_VERSION };
  let output, validation;
  try {
    output = JSON.parse(result.text);
    validation = runtime.validateVerticalOutput(prepared, output);
  } catch {
    validation = { ok: false, errors: [{ instancePath: '', keyword: 'json', message: 'Task output must be one valid JSON value.' }] };
  }
  const required = prepared.task.requiredTools || [];
  const missingTools = required.filter(name => !result.calls.some(call => call.name === name && call.ok === true));
  const failedCalls = result.calls.filter(call => call.ok !== true);
  const executionComplete = result.stop === 'done' && !failedCalls.length && !missingTools.length;
  const ok = executionComplete && validation.ok;
  const actionApplied = result.calls.some(call => call.actionApplied === true);
  return { ok, ...(ok ? { output } : { code: executionComplete ? 'VERTICAL_OUTPUT_INVALID' : 'VERTICAL_TASK_INCOMPLETE' }),
    provenance, quality: { schemaValid: validation.ok, successCriteria: 'not independently judged' },
    validationErrors: validation.errors,
    execution: { complete: executionComplete, missingRequiredTools: missingTools,
      failedCalls: failedCalls.map(call => ({ id: call.id, name: call.name, code: call.code })),
      toolEffectsPossible: result.dsh.pluginCalls > 0 || result.calls.some(call => call.ok === true || call.actionApplied === true), actionApplied },
    calls: result.calls, stop: result.stop, actionApplied, dsh: result.dsh };
}

module.exports = { inspectDshSpecialization, runDshVerticalTask };
