'use strict';
const {BotBarWindow} = require('./botbar-window');
const protocol = require('./desktop-plugin-botbar-protocol');
const failure = message => Object.assign(new Error(message), {code: 'DESKTOP_PLUGIN_BOTBAR_SCOPE'});
function createDesktopBotBarHost({getService, resolveBot, nativeOptions}) {
  if (!nativeOptions) return {broker: {}, sync() {}, close() {}};
  let epoch = null;
  const leases = new Map();
  const native = new BotBarWindow({...nativeOptions, assertAvailable() {
    const binding = getService().binding('botbar');
    if (epoch === null || binding.epoch !== epoch) throw failure('BotBar window belongs to an inactive plugin version');
  }});
  function checked(ctx) {
    ctx.assertCurrent();
    if (ctx.pluginId !== 'botbar' || !resolveBot(ctx.scope?.botId)) throw failure('BotBar requires an existing local BOT and the BotBar plugin identity');
  }
  const broker = Object.fromEntries(Object.keys(protocol.inputs).map(operation => ['botbar.' + operation, {
    capability: protocol.capabilities[operation], input: protocol.inputs[operation], output: protocol.outputs[operation],
    async invoke(input, ctx) {
      checked(ctx);
      if (operation === 'show') {
        if (!leases.has(ctx.epoch)) {
          const owner = ctx.epoch;
          const close = ctx.own(() => {
            if (epoch === owner) { native.hide(); epoch = null; }
            leases.delete(owner);
          }, {busy: () => !!native.drag});
          leases.set(owner, close);
        }
        epoch = ctx.epoch; native.show();
      } else if (operation === 'hide') native.hide();
      else if (operation === 'configure') native.configure(input);
      checked(ctx); return native.status();
    }
  }]));
  return {broker, native,
    sync() { if (native.window) try { native.assertAvailable(); } catch { native.hide(); } },
    close() { native.dispose(); }
  };
}
module.exports = {createDesktopBotBarHost};
