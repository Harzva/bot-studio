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

function observedAtOf(value) {
  const observedAt = value?.observedAt ?? value?.lastObservedAt ?? value?.lastSeen;
  return Number.isSafeInteger(observedAt) && observedAt > 0 ? observedAt : null;
}

function projectDeviceDirectory({
  devices = [],
  localDeviceId,
  binding,
  snapshot,
  allowedDeviceIds,
  now = Date.now(),
  maxAgeMs = 60_000,
}) {
  const allowed = Array.isArray(allowedDeviceIds) ? new Set(allowedDeviceIds) : null;
  // The controller is always part of the local view. Remote rows need an
  // explicit connection fact before they can cross the directory boundary.
  if (allowed && typeof localDeviceId === 'string' && localDeviceId) allowed.add(localDeviceId);
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  const safeBinding = typeof binding === 'string' && /^[a-f0-9]{64}$/.test(binding) ? binding : null;
  const projected = [];
  for (const device of devices) {
    if (!device || typeof device.id !== 'string' || !device.id || allowed && !allowed.has(device.id)) continue;
    if (device.revoked === true) continue;
    const nodeUrl = safeBinding ? 'https://openbot-device.invalid/d/' + safeBinding + '/' + device.id : null;
    const node = nodeUrl ? nodes.find(candidate => candidate?.url === nodeUrl) : null;
    const deviceObservedAt = observedAtOf(device);
    const nodeObservedAt = observedAtOf(node);
    const observedAt = deviceObservedAt ?? nodeObservedAt;
    const age = observedAt === null ? null : Math.max(0, now - observedAt);
    const fresh = age !== null && age <= maxAgeMs;
    const directoryState = observedAt === null ? 'unknown' : fresh ? 'fresh' : 'stale';
    const evidenceSource = deviceObservedAt !== null ? 'device' : (nodeObservedAt !== null ? 'node' : 'unverified');
    const execution = projectDeviceExecution({
      devices: [device],
      localDeviceId,
      binding: safeBinding,
      snapshot: { ...snapshot, nodes: fresh ? (node ? [node] : []) : [] },
    }).devices[0]?.execution || { state: 'unknown', readyBotCount: 0 };
    const safeDevice = {
      id: device.id,
      ...(typeof device.name === 'string' ? { name: device.name } : {}),
      ...(typeof device.platform === 'string' ? { platform: device.platform } : {}),
      ...(typeof device.executor === 'boolean' ? { executor: device.executor } : {}),
      ...(Number.isSafeInteger(device.createdAt) ? { createdAt: device.createdAt } : {}),
      ...(Number.isSafeInteger(device.lastSeen) ? { lastSeen: device.lastSeen } : {}),
      ...(typeof device.online === 'boolean' ? { online: device.online } : {}),
    };
    projected.push({
      ...safeDevice,
      ...(observedAt === null ? {} : { observedAt }),
      directoryState,
      evidenceSource,
      ...(age === null ? {} : { observationAgeMs: age }),
      execution: directoryState === 'fresh' ? execution : { state: 'unknown', readyBotCount: 0 },
      // A directory observation is descriptive only. It never grants a
      // delegation edge or makes the device callable by itself.
      dispatchable: false,
      canDelegate: false,
    });
  }
  return { devices: projected, hosts: [], readOnly: true, observedAt: observedAtOf(snapshot) };
}

module.exports = { projectDeviceExecution, projectDeviceDirectory };
