'use strict';
const { ATTRIBUTES } = require('../../src/mac-computer-structured-evidence');
module.exports = function rawEvidence({ appHandle = 'app-1', snapshotId = 'native-1', pid = 44, windowId = 7, processBirth = { seconds: '1000', microseconds: '25' }, authorizationId = 'b'.repeat(64), bounds = { x: 20, y: 40, width: 2, height: 1 } } = {}) {
  const attributes = Object.fromEntries(ATTRIBUTES.map(name => [name, { status: 'unsupported' }]));
  Object.assign(attributes, { AXRole: { status: 'value', type: 'string', value: 'AXWindow' }, AXChildren: { status: 'value', type: 'element_array', value: [] } });
  return { schema: 1, snapshotId, target: { appHandle, pid, processBirth: { ...processBirth }, windowId }, sessionId: appHandle,
    windowEvidence: { source: 'cg-window-space-authorization', status: 'verified', frontPid: pid, pid, windowId, bounds: { ...bounds }, currentSpaceId: '4', currentSpaceType: 0, onScreen: true, onCurrentSpace: true, authorizationId, unoccluded: true, occlusionCheck: 'conservative-cg-rectangles' },
    rootId: 'scope:node:0', nodes: [{ id: 'scope:node:0', parentId: null, children: [], attributes }],
    traversal: { status: 'complete', nodeCount: 1, maxNodes: 400, maxDepth: 30, readCalls: 3, maxReadCalls: 64, reasons: [] } };
};
