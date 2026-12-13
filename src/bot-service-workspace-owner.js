'use strict';

const { classifyDispatchEvidence } = require('./bot-service-contract');
// Read-only projection shared by the TaskBoard adapter. It never creates a
// workspace run or promotes a request to terminal/delivered on inference.
function projectFourAxisOutcome(run = {}) {
  const uncertain = run.outcomeUnknown || run.completionStatus === 'unknown' || run.status === 'interrupted';
  const dispatch = run.dispatchEvidence ? classifyDispatchEvidence(run.dispatchEvidence).state : uncertain ? 'unknown' : 'pending';
  // TaskBoard currently has no trusted native-terminal event port. A status or
  // a field in its stored row cannot prove that a native process has stopped.
  const nativeTerminal = uncertain ? 'unknown' : 'pending';
  const hostDelivery = run.deliveryUnknown || run.outputStatus === 'unknown' || run.returnStatus === 'unknown'
    ? 'unknown' : run.resultPending !== true && run.outputStatus === 'committed' && run.returnStatus === 'delivered' ? 'committed' : 'pending';
  const acceptance = run.acceptanceStatus === 'unknown' ? 'unknown'
    : run.acceptanceStatus === 'unmet' || run.acceptanceStatus === 'failed' ? 'unmet'
      : run.acceptanceStatus === 'passed' && nativeTerminal === 'completed' && hostDelivery === 'committed' ? 'passed' : 'pending';
  return Object.freeze({ dispatch, nativeTerminal, hostDelivery, acceptance,
    acknowledgedUnknown: run.unknownAcknowledged === true });
}

module.exports = { projectFourAxisOutcome };
