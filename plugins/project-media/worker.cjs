'use strict';
const services = new Map([
  ['inventory', 'project-media.snapshot'],
  ['browse', 'project-media.browse'],
  ['preview', 'project-media.preview'],
  ['projects', 'project-media.projects'],
  ['export', 'project-media.export'],
  ['workbench', 'project-media.workbench']
]);
exports.createPlugin = () => ({
  async invoke(method, input, ctx) {
    if (!services.has(method)) throw Error('Unknown Project Media method');
    ctx.signal?.throwIfAborted();
    const snapshot = JSON.parse((await ctx.call(services.get(method), input)).json);
    ctx.signal?.throwIfAborted();
    if (method !== 'browse' && method !== 'inventory') return snapshot;
    return { ...snapshot, readOnly: true, previewAvailable: method === 'browse' };
  }
});
