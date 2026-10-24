'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Config } = require('../../src/config');
const { BotServiceManager } = require('../../src/bot-service-manager');

// The desktop files are read only. All external conversations and authority
// live under a separate home, using the existing published-Bot policy.
function createHost({ sourceHome, stateHome }) {
  if (!path.isAbsolute(sourceHome) || !path.isAbsolute(stateHome) || !path.relative(sourceHome, stateHome).startsWith('..' + path.sep)) throw Error('SEPARATE_HOME_REQUIRED');
  const getState = () => {
    const state = JSON.parse(fs.readFileSync(path.join(sourceHome, 'bots.json'), 'utf8'));
    if (!Array.isArray(state.bots)) throw Error('BOTS_UNAVAILABLE');
    return state;
  };
  const config = { effective: id => new Config(sourceHome).effective(id) };
  const manager = new BotServiceManager({ home: stateHome, getState, config });
  return {
    bots: () => manager.bots(),
    primaryId: () => getState().primaryBotId,
    async connect(botId) {
      const bot = manager.requireBot(botId);
      const gateway = await manager.ensureGateway();
      const id = 'voice_' + crypto.randomUUID();
      const grant = gateway.createBinding({ id, name: '网页语音', channel: 'feishu', botId,
        allowedUsers: [id], allowTextDelegation: false, allowBrowserDelegation: false });
      const binding = gateway.authenticate(grant.token);
      let closed = false;
      const guard = () => { if (closed) throw Error('CALL_ENDED'); manager.requireBot(botId); };
      return {
        botName: bot.name,
        submit({ requestId, text }) { guard(); return gateway.submit(binding, { requestId, text, conversationId: id, userId: id }).request; },
        result(jobId) { guard(); return gateway.get(binding, jobId, { userId: id }).request; },
        stop(jobId) { guard(); return gateway.cancel(binding, jobId, { userId: id }).request; },
        close() { if (!closed) { closed = true; gateway.revoke(id); } }
      };
    },
    close: () => manager.close()
  };
}
module.exports = { createHost };
