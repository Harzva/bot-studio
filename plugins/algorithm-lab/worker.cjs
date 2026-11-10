'use strict';
const methods = new Set([
  'status',
  'configure',
  'toggle',
  'benchmark',
  'analyze-dag',
  'locate-history',
  'evaluate-context',
  'analyze-provinces'
]);
exports.createPlugin = async () => ({
  async invoke(method, input, context) {
    if (!methods.has(method)) throw new Error('Unsupported Algorithm Lab command');
    return context.call('algorithm.' + method, input);
  },
  async close() {}
});
