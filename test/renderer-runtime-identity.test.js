'use strict';
const { tr } = require('./helpers/ui-copy');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Run the actual source renderer helpers to control response ordering. The
// separate Electron acceptance exercises IPC, HTTP and real DOM rendering.
function fixture() {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');
  const start = source.indexOf('\nfunction runtimePrimaryText(');
  const end = source.indexOf('\nfunction loadNodeExecution(', start);
  assert(start > 0 && end > start);
  const element = () => ({ textContent: '', children: [], hidden: false,
    classList: { add() {}, remove() {} }, appendChild(child) { this.children.push(child); } });
  const nodes = Object.fromEntries(['node-execution-status', 'node-execution-connect',
    'node-execution-disconnect', 'node-runtime-info'].map(id => [id, element()]));
  // A DOM textContent assignment removes the previous child nodes.
  Object.defineProperty(nodes['node-runtime-info'], 'textContent', {
    set() { this.children.length = 0; }, get() { return this.children.map(child => child.textContent).join('\n'); }
  });
  const nodeInfo = { local: { appVersion: '0.9.2' }, execution: null };
  const api = vm.runInNewContext(source.slice(start, end) + '\n({ renderNodeExecutionStatus });', {
    window: { OpenBotNodeExecutionState: require('../renderer/openbot-node-execution-state') },
    acceptSidebarSignalSnapshot() {}, renderHeader() {},
    refreshSidebarRoutes() { assert.ok(nodeInfo.execution, 'the sidebar reads the merged node state'); },
    tr, nodeInfo, renderNodeHostSelector() {}, $: selector => nodes[selector.slice(1)], document: { createElement: element }
  });
  const render = value => api.renderNodeExecutionStatus(value);
  const status = () => nodes['node-execution-status'].textContent;
  const details = () => nodes['node-runtime-info'].textContent;
  return { render, status, details, nodeInfo };
}

const connected = (epoch, identityRevision, id = 'current_brain') => ({
  available: true, connected: true, epoch, identityRevision, appVersion: '0.9.2',
  host: { id: 'owned_host' }, primaryStatus: 'ready', primaryBotId: id, primaryBot: { id, name: id }
});

test('late status from an older connection cannot restore disconnected runtime details', () => {
  const f = fixture();
  f.render(connected(4, 2));
  f.render({ available: true, connected: false, epoch: 5, message: '已断开' });
  f.render(connected(4, 99, 'old_brain'));
  assert.equal(f.status(), '已断开'); assert.match(f.details(), /所选主机：未连接/);
  assert.doesNotMatch(f.details(), /old_brain/);
});

test('late status in the same connection cannot regress a newer primary identity', () => {
  const f = fixture();
  f.render(connected(4, 3, 'new_brain')); f.render(connected(4, 2, 'old_brain'));
  assert.match(f.details(), /new_brain/); assert.doesNotMatch(f.details(), /old_brain/);
  f.render(connected(5, 1, 'next_connection_brain'));
  assert.match(f.details(), /next_connection_brain/, 'a new connection can start with a lower revision');
});

test('legacy numeric version is never substituted for unreported application version or primary identity', () => {
  const f = fixture();
  f.render({ available: true, connected: true, epoch: 1, version: 1, host: { id: 'legacy' } });
  assert.match(f.status(), /本机 v0\.9\.2 \/ 节点 版本未报告/);
  assert.match(f.details(), /节点主 Bot：未报告/); assert.doesNotMatch(f.details(), /节点：v1/);
});


test('multi-host epochs are compared within each host and a default switch can select a lower epoch', () => {
  const f=fixture();
  const a=(epoch,revision,name)=>({...connected(epoch,revision,name),id:'a',nodeId:'a',hostId:'host_a',host:{id:'host_a'}});
  const b=(epoch,revision,name)=>({...connected(epoch,revision,name),id:'b',nodeId:'b',hostId:'host_b',host:{id:'host_b'}});
  f.render({defaultNodeId:'a',defaultHostId:'host_a',nodes:[a(8,3,'A_current'),b(2,1,'B_old')]});
  f.render({defaultNodeId:'a',defaultHostId:'host_a',nodes:[a(7,9,'A_stale'),b(3,1,'B_current')]});
  assert.match(f.details(),/A_current/);assert.doesNotMatch(f.details(),/A_stale/);
  assert.equal(f.nodeInfo.execution.nodes.find(n=>n.id==='b').primaryBotId,'B_current');
  f.render({defaultNodeId:'b',defaultHostId:'host_b',nodes:[a(8,3,'A_current'),b(3,1,'B_current')]});
  assert.match(f.details(),/B_current/);
});

test('late aggregate status cannot revert the default host or remove a newly saved host', () => {
  const f=fixture();
  const a={...connected(8,3,'A'),id:'a',nodeId:'a',hostId:'host_a'};
  const b={...connected(3,1,'B'),id:'b',nodeId:'b',hostId:'host_b'};
  f.render({statusRevision:12,defaultNodeId:'b',defaultHostId:'host_b',nodes:[a,b]});
  f.render({statusRevision:11,defaultNodeId:'a',defaultHostId:'host_a',nodes:[a]});
  assert.equal(f.nodeInfo.execution.defaultNodeId,'b');
  assert.equal(f.nodeInfo.execution.defaultHostId,'host_b');
  assert.equal(f.nodeInfo.execution.nodes.length,2);
  assert.match(f.details(),/B/);
  f.render({statusRevision:13,defaultNodeId:'a',defaultHostId:'host_a',nodes:[a,b]});
  assert.equal(f.nodeInfo.execution.defaultNodeId,'a');
});

test('scoped status rebuilds default header and aggregate connection state from the accepted rows', () => {
  const f=fixture();
  f.render({statusRevision:12,defaultNodeId:'a',defaultHostId:'host_a',nodes:[{...connected(8,3,'A'),id:'a',nodeId:'a',hostId:'host_a'}]});
  f.render({selectedNodeId:'a',selectedStatus:{connected:false,available:false,epoch:9,identityRevision:0}});
  assert.equal(f.nodeInfo.execution.connected,false);
  assert.equal(f.nodeInfo.execution.anyConnected,false);
  assert.equal(f.nodeInfo.execution.available,false);
  assert.equal(f.nodeInfo.execution.statusRevision,12);
  f.render({selectedNodeId:'a',selectedStatus:{...connected(8,4,'old_A')}});
  assert.equal(f.nodeInfo.execution.connected,false);
  assert.equal(f.nodeInfo.execution.selectedStatus.connected,false);
});
