'use strict';

// Read the existing execution pool only. Listing devices never opens a control
// lease, probes every peer, enables permissions or creates another poll loop.
function execution(node) {
  if (!node) return { state: 'unconnected', readyBotCount: 0 };
  if (node.connected !== true) return { state: 'unconnected', readyBotCount: 0 };
  if (!node.hostId || node.host?.id !== node.hostId || !Array.isArray(node.bots)) {
    return { state: 'unknown', readyBotCount: 0 };
  }
  const readyBotCount = new Set(node.bots.filter(bot => typeof bot.id === 'string' && bot.id && bot.available === true && bot.toolsEnabled === true).map(bot => bot.id)).size;
  return { state: readyBotCount ? 'ready' : 'unavailable', readyBotCount, hostId: node.hostId };
}

function projectDeviceExecution({ devices = [], localDeviceId, binding, snapshot }) {
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  const validBinding = typeof binding === 'string' && /^[a-f0-9]{64}$/.test(binding);
  return {
    devices: devices.map(device => {
      const matches = validBinding ? nodes.filter(node => node.url === 'https://openbot-device.invalid/d/' + binding + '/' + device.id) : [];
      let state;
      if (device.revoked || device.online === false) state = { state: 'offline', readyBotCount: 0 };
      else if (device.online !== true) state = { state: 'unknown', readyBotCount: 0 };
      else if (device.id === localDeviceId || device.executor === false) state = { state: 'controller', readyBotCount: 0 };
      else if (device.executor !== true) state = { state: 'unknown', readyBotCount: 0 };
      else state = matches.length > 1 ? { state: 'unknown', readyBotCount: 0 } : execution(matches[0]);
      return { ...device, execution: state };
    }),
    // Direct configured hosts are not automatically members of this account.
    // Do not expose transport credentials, account bindings or URL query data.
    hosts: nodes.filter(node => {
      try { const url = new URL(node.url); return ['http:', 'https:'].includes(url.protocol) && url.hostname !== 'openbot-device.invalid'; }
      catch { return false; }
    }).map(node => ({ id: node.id, name: node.name || node.id, isDefault: node.id === snapshot.defaultNodeId,
      connected: node.connected === true, ...execution(node) }))
  };
}

module.exports = { projectDeviceExecution };
