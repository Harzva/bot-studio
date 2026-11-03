'use strict';
// No native executables, paths, screenshots, approvals or app handles cross the
// worker boundary. The trusted host consumes one exact, turn-bound operation.
exports.createPlugin = async () => ({
  async invoke(method, input, context) {
    if (method !== 'execute') throw new Error('Unknown Mac computer operation');
    return context.call('computer.execute', input);
  },
  async close() {}
});
