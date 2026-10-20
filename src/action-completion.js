'use strict';

// A model's final sentence is not evidence that a business operation finished.
// Only host-selected, bounded, read-only checks may confirm explicit conditions.
const { bounded, checkAbort } = require('./tools');

async function checkActionCompletion({ task, screens, observations, assertScope, signal, trackDependency }) {
  checkAbort(signal);
  const conditions = task.contract.postconditions || [];
  const checks = [];
  for (const condition of conditions) {
    const id = condition.screenBotId;
    try {
      assertScope(id);
      const previous = observations.get(id);
      const result = await bounded(childSignal => screens.checkCondition(id, condition, {
        actor: 'agent', signal: childSignal, trackDependency,
        generation: previous && previous.generation, inputRevision: previous && previous.inputRevision
      }), signal, 3000, '核查任务完成条件', trackDependency);
      assertScope(id); checkAbort(signal);
      checks.push(result && result.ok && ['confirmed', 'unmet', 'unknown'].includes(result.status)
        ? result : { screenBotId: id, status: 'unknown', source: 'browser-dom', code: result && result.code || 'CONDITION_UNAVAILABLE' });
    } catch (error) {
      checkAbort(signal);
      checks.push({ screenBotId: id, status: 'unknown', source: 'browser-dom', code: error.code || 'CONDITION_UNAVAILABLE' });
    }
  }
  const uncertain = (task.reservations || []).some(r => ['reserved', 'unknown'].includes(r.state));
  const hasEffects = (task.reservations || []).some(r => r.state !== 'not-applied');
  let status;
  if (uncertain) status = 'unknown';
  else if (checks.some(c => c.status === 'unmet')) status = 'unmet';
  else if (checks.some(c => c.status === 'unknown')) status = 'unknown';
  else if (checks.length) status = 'confirmed';
  else status = hasEffects || (task.contract.rules || []).length ? 'unknown' : 'not-required';
  return { status, source: checks.length ? 'host-declared-browser-checks' : 'no-business-condition', checkedAt: Date.now(), checks };
}

module.exports = { checkActionCompletion };
