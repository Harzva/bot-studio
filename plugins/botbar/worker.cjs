'use strict';
const methods = new Set(['status', 'show', 'hide', 'configure']);
exports.createPlugin = async () => ({
  async invoke(method, input, context) {
    if (!methods.has(method)) throw new Error('Unsupported BotBar command');
    return context.call('botbar.' + method, input);
  },
  async close() {}
});
