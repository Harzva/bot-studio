'use strict';

// Games that plug into the OpenBot host through the same four-function kernel
// contract. Each module under games/<game-id>/ owns its own rules; the facade
// in ../engine.cjs only dispatches, so adding a game never edits an existing
// one. A module exposes { create, actions, apply, observe, choose }.
module.exports = Object.freeze({
  'sealed-bid': require('./sealed-bid/engine.cjs'),
  rails: require('./rails/engine.cjs'),
  tycoon: require('./tycoon/engine.cjs'),
  caravan: require('./caravan/engine.cjs'),
  'lantern-watch': require('./lantern-watch/engine.cjs')
});
