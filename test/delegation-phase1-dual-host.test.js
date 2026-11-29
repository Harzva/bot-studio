'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { NodeRuntime } = require('../node/runtime');
const { createNodeServer } = require('../node/server');
const { Config } = require('../src/config');
const { TaskBoard } = require('../src/tasks');
const { ToolHistory } = require('../src/tool-history');
const { CliBridge } = require('../src/cli-bridge');
const { operation } = require('../src/device-network-protocol');
const { validateTaskReceiptAnchor } = require('../src/task-receipt');
const {
  createAuthorityOwner,
  createDelegatedReadSourceHost,
  createDelegatedReadTargetHost,
} = require('../src/delegation-phase1');

function requestJson(baseUrl, pathname, { method = 'GET', token, body } = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(pathname, baseUrl);
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      agent: false,
      headers: {
        Connection: 'close',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function makeBoard(file) {
  const requests = new Map();
  let initial = { version: 1, tasks: [], requests: {} };
  if (fs.existsSync(file)) {
    initial = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [k, v] of Object.entries(initial.requests || {})) requests.set(k, v);
  }
  const board = new TaskBoard({
    persist: tasks => fs.writeFileSync(file, JSON.stringify({ version: 1, tasks, requests: Object.fromEntries(requests) }, null, 2)),
    notify: () => {},
    canStart: task => task?.delegationTarget ? task.delegationTarget.effectFence?.committed === true : true,
    preserveUnstartedQueued: true,
    requests,
  });
  board.load(initial.tasks || []);
  return board;
}

test('synthetic dual-host end-to-end: HTTP CliBridge <-> NodeServer, negative gates, lost-receipt reconcile & pilot-off', async t => {
  let bridge = null, targetNode = null, legacyNode = null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-dual-host-'));
  t.after(async () => {
    await bridge?.close?.();
    await targetNode?.close?.();
    await legacyNode?.close?.();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const targetHome = path.join(dir, 'target-home');
  const legacyHome = path.join(dir, 'legacy-home');
  const sourceHome = path.join(dir, 'source-home');
  fs.mkdirSync(targetHome, { recursive: true });
  fs.mkdirSync(legacyHome, { recursive: true });
  fs.mkdirSync(sourceHome, { recursive: true });

  const owner = createAuthorityOwner({
    accountId: 'acct_dual',
    vaultId: 'vault_dual',
    sourceDeviceId: 'host_source',
    sourceOwnerId: 'owner_dual',
  });

  // Target B (NodeServer + NodeExecution with delegatedReadPilot: true + allowedEdges)
  const targetRuntime = new NodeRuntime({ home: targetHome, startChannels: false });
  targetRuntime.replaceState({
    bots: [
      { id: 'readonly_b', name: 'ReadOnlyB', model: 'm', harness: 'legacy', toolsEnabled: false, executionLocation: 'node', providerId: 'p', messages: [], files: [], skills: [], channels: {}, memory: { journal: [] } },
      { id: 'unlisted_b', name: 'UnlistedB', model: 'm', harness: 'legacy', toolsEnabled: false, executionLocation: 'node', providerId: 'p', messages: [], files: [], skills: [], channels: {}, memory: { journal: [] } },
    ],
    shared: { files: [], skills: [] },
    primaryBotId: 'readonly_b',
  });
  let targetExecutions = 0;
  const targetBoard = makeBoard(path.join(targetHome, 'delegated-board.json'));
  const targetHost = createDelegatedReadTargetHost({
    board: targetBoard,
    targetDeviceId: 'host_target_b',
    delegatedReadPilot: true,
    publicKeyResolver: keyId => owner.getPublicKey(keyId),
    allowedEdges: [{
      accountId: 'acct_dual',
      vaultId: 'vault_dual',
      sourceDeviceId: 'host_source',
      targetDeviceId: 'host_target_b',
      targetBotId: 'readonly_b',
    }],
    executor: cap => {
      targetExecutions += 1;
      return { ok: true, status: 'ready', host: 'host_target_b', bot: cap.targetBotId };
    },
  });
  const targetNodeOptions = {
    runtime: targetRuntime,
    rateLimit: 0,
    execution: {
      delegatedReadPilot: true,
      delegatedReadHost: targetHost,
    },
  };
  targetNode = createNodeServer(targetNodeOptions);
  const targetBound = await targetNode.listen(0, '127.0.0.1');
  const targetUrl = `http://127.0.0.1:${targetBound.port}`;

  // Legacy Target C (delegatedReadPilot: false default)
  const legacyRuntime = new NodeRuntime({ home: legacyHome, startChannels: false });
  legacyRuntime.replaceState({ bots: [], shared: { files: [], skills: [] }, primaryBotId: null });
  legacyNode = createNodeServer({ runtime: legacyRuntime, rateLimit: 0, execution: {} });
  const legacyBound = await legacyNode.listen(0, '127.0.0.1');
  const legacyUrl = `http://127.0.0.1:${legacyBound.port}`;

  // Protocol operation allowlist check for new routes and disallowed path
  assert.equal(operation({ method: 'POST', path: '/api/v1/execution/delegated-read' }).method, 'POST');
  assert.equal(operation({ method: 'GET', path: '/api/v1/execution/delegated-read/' + 'a'.repeat(64) }).method, 'GET');
  assert.throws(() => operation({ method: 'POST', path: '/api/v1/admin/reset' }), err => err.code === 'HT_NETWORK_OPERATION_FORBIDDEN');

  // Single-path HTTP transport for sourceHost (never invokes targetHost in-process twice!)
  let dropNextResponse = false;
  const srcBoard = makeBoard(path.join(sourceHome, 'source-board.json'));
  const toolHistory = new ToolHistory(sourceHome);
  const sourceHost = createDelegatedReadSourceHost({
    owner,
    board: srcBoard,
    toolHistory,
    transport: {
      send: async wire => {
        const res = await requestJson(targetUrl, '/api/v1/execution/delegated-read', {
          method: 'POST',
          token: targetRuntime.token,
          body: wire,
        });
        if (dropNextResponse) {
          dropNextResponse = false;
          throw Object.assign(new Error('HTTP_RESPONSE_DROPPED'), { code: 'ECONNRESET', businessBytesWritten: 256 });
        }
        if (res.status !== 200) {
          return { ok: false, notSent: true, code: res.body?.code || 'DELEGATION_TARGET_REJECTED' };
        }
        return res.body;
      },
      query: async (key, scope = {}) => {
        const qs = scope.accountId ? `?accountId=${encodeURIComponent(scope.accountId)}&vaultId=${encodeURIComponent(scope.vaultId || '')}` : '';
        const res = await requestJson(targetUrl, `/api/v1/execution/delegated-read/${key}${qs}`, {
          method: 'GET',
          token: targetRuntime.token,
        });
        if (res.status !== 200) {
          throw Object.assign(new Error(res.body?.message || 'TARGET_QUERY_FAILED'), { status: res.status, code: res.body?.code || 'NOT_FOUND' });
        }
        return res.body;
      },
    },
  });

  const grantToken = 'obsvc_' + 'a'.repeat(40);
  bridge = new CliBridge({
    home: sourceHome,
    config: new Config(path.join(sourceHome, 'config.json')),
    getState: () => ({ bots: [{ id: 'readonly_b', name: 'ReadOnlyB', model: 'm' }], primaryBotId: 'readonly_b' }),
    availabilityForBot: () => '',
    grantAuthorizations: () => [{
      grantId: 'caller_a',
      botId: 'readonly_b',
      scopes: ['bot:read', 'bot:invoke', 'bot:cancel'],
      tokenHash: crypto.createHash('sha256').update(grantToken).digest('hex'),
    }],
    delegatedReadHost: {
      acceptOwnerRequest: async body => sourceHost.acceptOwnerRequest(body),
      queryByRequestId: async reqId => sourceHost.queryByRequestId(reqId),
    },
  });
  const bridgeInfo = await bridge.start();
  const bridgeUrl = `http://127.0.0.1:${bridgeInfo.port}`;
  const ownerToken = fs.readFileSync(path.join(sourceHome, 'cli-bridge', 'token'), 'utf8').trim();

  // 1. Happy path through real CliBridge -> HTTP -> NodeServer -> TaskReceipt anchor
  const wireHappy = owner.issueDelegatedRead({
    targetDeviceId: 'host_target_b',
    targetBotId: 'readonly_b',
    parentRunId: 'run_bridge_happy',
    budget: 2,
  });
  const happyPost = await requestJson(bridgeUrl, '/v1/delegated-read', {
    method: 'POST',
    token: ownerToken,
    body: { wire: wireHappy },
  });
  assert.equal(happyPost.status, 200);
  assert.equal(happyPost.body.ok, true);
  assert.equal(happyPost.body.remoteSummary.describe.host, 'host_target_b');
  validateTaskReceiptAnchor(happyPost.body.receiptAnchor, { spaceId: 'acct_dual:vault_dual' });
  assert.equal(happyPost.body.receiptAnchor.evidence.authorizationRef, null);
  assert.equal(targetExecutions, 1);

  // 2. Published grant token MUST be denied (SCOPE_DENIED)
  const grantDeny = await requestJson(bridgeUrl, '/v1/delegated-read', {
    method: 'POST',
    token: grantToken,
    body: { wire: wireHappy },
  });
  assert.equal(grantDeny.status >= 400, true);
  assert.equal(grantDeny.body.code, 'SCOPE_DENIED');

  // 3. Negative: Missing signature on target NodeServer -> 0 new tasks
  const unsignedWire = { ...wireHappy, signature: undefined };
  const missingSigRes = await requestJson(targetUrl, '/api/v1/execution/delegated-read', {
    method: 'POST',
    token: targetRuntime.token,
    body: unsignedWire,
  });
  assert.equal(missingSigRes.status >= 400, true);
  assert.equal(targetExecutions, 1);

  // 4. Negative: Cross-account mismatch (串号) on POST & GET query -> 0 new tasks
  const wrongAcctWire = owner.issueDelegatedRead({
    accountId: 'acct_foreign',
    targetDeviceId: 'host_target_b',
    targetBotId: 'readonly_b',
    parentRunId: 'run_wrong_acct',
  });
  const wrongAcctPost = await requestJson(targetUrl, '/api/v1/execution/delegated-read', {
    method: 'POST',
    token: targetRuntime.token,
    body: wrongAcctWire,
  });
  assert.equal(wrongAcctPost.status >= 400, true);
  const wrongAcctGet = await requestJson(targetUrl, `/api/v1/execution/delegated-read/${happyPost.body.taskKey}?accountId=acct_foreign`, {
    method: 'GET',
    token: targetRuntime.token,
  });
  assert.equal(wrongAcctGet.status >= 400, true);
  assert.equal(targetExecutions, 1);

  // 5. Negative: Visible node WITHOUT delegation edge (unlisted_b) -> 0 target tasks
  const noEdgeWire = owner.issueDelegatedRead({
    targetDeviceId: 'host_target_b',
    targetBotId: 'unlisted_b',
    parentRunId: 'run_no_edge',
  });
  const noEdgePost = await requestJson(targetUrl, '/api/v1/execution/delegated-read', {
    method: 'POST',
    token: targetRuntime.token,
    body: noEdgeWire,
  });
  assert.equal(noEdgePost.status >= 400, true);
  assert.equal(targetExecutions, 1);

  // 6. Negative: Legacy target with delegatedReadPilot: false -> DELEGATION_VERSION_UNSUPPORTED
  const legacyRes = await requestJson(legacyUrl, '/api/v1/execution/delegated-read', {
    method: 'POST',
    token: legacyRuntime.token,
    body: wireHappy,
  });
  assert.equal(legacyRes.status >= 400, true);
  assert.match(JSON.stringify(legacyRes.body), /DELEGATION_VERSION_UNSUPPORTED/);

  // 7. Lost receipt after target executes + duplicate recovery over CliBridge -> execution stays strictly 1
  const wireDrop = owner.issueDelegatedRead({
    targetDeviceId: 'host_target_b',
    targetBotId: 'readonly_b',
    parentRunId: 'run_drop_reconcile',
  });
  dropNextResponse = true;
  const dropPost = await requestJson(bridgeUrl, '/v1/delegated-read', {
    method: 'POST',
    token: ownerToken,
    body: { wire: wireDrop },
  });
  assert.equal(dropPost.status, 200);
  assert.equal(dropPost.body.state, 'unknown');
  assert.equal(targetExecutions, 2);

  // Re-submitting duplicate request OR polling by-request reconciles cleanly without re-executing target!
  const dupReplay = await requestJson(bridgeUrl, '/v1/delegated-read', {
    method: 'POST',
    token: ownerToken,
    body: { wire: wireDrop },
  });
  assert.equal(dupReplay.status, 200);
  assert.equal(dupReplay.body.ok, true);
  assert.equal(dupReplay.body.reconciled, true);

  const byReq = await requestJson(bridgeUrl, `/v1/delegated-read/by-request/${wireDrop.capability.requestId}`, {
    method: 'GET',
    token: ownerToken,
  });
  assert.equal(byReq.status, 200);
  assert.equal(byReq.body.ok, true);
  assert.equal(targetExecutions, 2);

  const evidenceFile = '/Volumes/SanDisk/OpenBot/delegation-phase1-apply.73sS7hL8/evidence/p1-e2e-synthetic-dual-host.json';
  fs.writeFileSync(evidenceFile, JSON.stringify({
    ok: true,
    scope: 'synthetic dual-host HTTP/CliBridge/NodeServer/NodeExecution/TaskReceipt acceptance; real two-device remote remains PENDING',
    recordedAt: new Date().toISOString(),
    targetExecutions,
    checks: {
      cliBridgeToNodeServerHappyPath: happyPost.status === 200 && happyPost.body.ok === true,
      cliBridgeGrantTokenRejected: grantDeny.status >= 400 && grantDeny.body.code === 'SCOPE_DENIED',
      missingSignatureRejected: missingSigRes.status >= 400,
      crossAccountPostAndQueryRejected: wrongAcctPost.status >= 400 && wrongAcctGet.status >= 400,
      unauthorizedEdgeRejected: noEdgePost.status >= 400,
      legacyTargetPilotOffRefusal: legacyRes.status >= 400,
      lostReceiptReconciledWithoutReplay: dropPost.body.state === 'unknown' && dupReplay.body.reconciled === true && byReq.body.ok === true && targetExecutions === 2,
      receiptAnchorNullAuthorizationRef: happyPost.body.receiptAnchor.evidence.authorizationRef === null,
    },
  }, null, 2) + '\n');
});
