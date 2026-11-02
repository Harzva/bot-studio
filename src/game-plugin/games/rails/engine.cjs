'use strict';
// Adapt the preserved standalone kernel to the host's fixed game contract.
const engine = require('../../../game-rails/engine.cjs');
module.exports = Object.freeze({
  create: (botIds, seed, dealer) => engine.start('rails', botIds, seed, dealer),
  actions: engine.legalActions,
  apply: (state, action) => engine.apply(state, action.id),
  observe: engine.observe,
  choose: engine.choose
});
