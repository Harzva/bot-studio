'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { FeedbackProposalService } = require('../src/feedback-proposal-service');
const { CliBridge } = require('../src/cli-bridge');
const { Config } = require('../src/config');
const { HumanEscalationService } = require('../src/human-escalation-service');

function makePrivateTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function makeFakeDom() {
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.className = '';
      this.id = '';
      this.attributes = {};
      this.dataset = {};
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.value = '';
      this.type = '';
      this.placeholder = '';
      this.style = {};
      this._text = '';
    }
    get textContent() {
      return this._text || this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v == null ? '' : v);
      if (this._text) this.children = [];
    }
    setAttribute(k, v) {
      const s = String(v);
      this.attributes[k] = s;
      if (k === 'id') this.id = s;
    }
    getAttribute(k) {
      return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null;
    }
    removeAttribute(k) {
      delete this.attributes[k];
      if (k === 'open') this.open = false;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        n.parentNode = this;
        this.children.push(n);
      }
    }
    appendChild(n) {
      this.append(n);
      return n;
    }
    insertBefore(n, ref) {
      n.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, n);
      else this.children.push(n);
      return n;
    }
    removeChild(n) {
      const idx = this.children.indexOf(n);
      if (idx >= 0) this.children.splice(idx, 1);
      n.parentNode = null;
      return n;
    }
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, []);
      this.listeners.get(ev).push(fn);
    }
    removeEventListener(ev, fn) {
      const list = this.listeners.get(ev) || [];
      this.listeners.set(ev, list.filter((f) => f !== fn));
    }
    dispatchEvent(ev) {
      for (const fn of this.listeners.get(ev.type) || []) fn(ev);
    }
    click() {
      this.dispatchEvent({ type: 'click', preventDefault() {} });
    }
    showModal() {
      this.open = true;
    }
    close() {
      this.open = false;
      this.dispatchEvent({ type: 'close' });
    }
    get isConnected() {
      return Boolean(this.parentNode);
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    querySelectorAll(sel) {
      const out = [];
      const visit = (node) => {
        for (const c of node.children) {
          if (sel.startsWith('#') && c.id === sel.slice(1)) out.push(c);
          else if (sel.startsWith('.') && c.className.split(/\s+/).includes(sel.slice(1))) out.push(c);
          else if (c.tagName.toLowerCase() === sel.toLowerCase()) out.push(c);
          visit(c);
        }
      };
      visit(this);
      return out;
    }
  }

  const doc = new FakeEl('document');
  doc.documentElement = { lang: 'zh-CN' };
  doc.body = new FakeEl('body');
  const rail = new FakeEl('nav');
  rail.id = 'app-rail';
  const attention = new FakeEl('button');
  attention.id = 'btn-jarvis-attention';
  rail.append(attention);
  doc.body.append(rail);
  doc.append(doc.body);
  doc.createElement = (tag) => new FakeEl(tag);
  doc.createElementNS = (_ns, tag) => new FakeEl(tag);
  doc.getElementById = (id) => doc.querySelector(`#${id}`);
  return { doc, rail };
}

test('FeedbackProposalService validates intake, redacts secrets, deduplicates, and fires escalation', async (t) => {
  const home = makePrivateTmp('ob-fp-svc-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const webhookPayloads = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      webhookPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0 }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());

  const esc = new HumanEscalationService({
    home,
    getBot: () => ({ id: 'feedback-inbox', name: '外部提案收件箱' }),
    allowLoopback: true,
  });
  t.after(() => esc.close());
  await esc.savePolicy({ enabled: true, suppressWhenForeground: false, events: { approval: true } });
  await esc.saveFeishuWebhook({
    name: '前端值班群',
    webhookUrl: `http://127.0.0.1:${server.address().port}/open-apis/bot/v2/hook/test123`,
    keyword: '外部待采纳提案',
    enabled: true,
  });

  const svc = new FeedbackProposalService({
    home,
    escalate: (ev) => esc.handleAttentionEvent(ev),
  });
  t.after(() => svc.close());

  const res1 = await svc.intake({
    externalId: 'fb_item_001',
    appId: 'wedding-story-bot',
    channel: 'colleague',
    category: 'ui',
    title: '缩小顶部按钮间距并携带 sk-secret_123456789012',
    description: '请调整按钮间距。token=super_secret_token_999',
    reporterName: '李四',
    allowedPaths: ['public/**'],
  });
  assert.equal(res1.duplicate, false);
  assert.equal(res1.proposal.status, 'pending_review');
  assert.equal(res1.proposal.title.includes('sk-secret_'), false);
  assert.equal(res1.proposal.description.includes('super_secret_token_999'), false);
  assert.equal(res1.proposal.escalationReceipt.ok, true);
  assert.equal(res1.proposal.escalationReceipt.deliveredCount, 1);
  assert.equal(webhookPayloads.length, 1);
  assert.match(JSON.stringify(webhookPayloads[0]), /外部待采纳提案/);

  // Idempotent duplicate replay
  const dup = await svc.intake({
    externalId: 'fb_item_001',
    appId: 'wedding-story-bot',
    channel: 'colleague',
    category: 'ui',
    title: '缩小顶部按钮间距并携带 sk-secret_123456789012',
    description: '请调整按钮间距。token=super_secret_token_999',
    reporterName: '李四',
    allowedPaths: ['public/**'],
  });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.proposal.id, res1.proposal.id);

  // Conflict with same externalId but changed content
  await assert.rejects(() => svc.intake({
    externalId: 'fb_item_001',
    appId: 'wedding-story-bot',
    channel: 'colleague',
    category: 'ui',
    title: '被篡改的标题',
    description: 'different body',
  }), (e) => e.code === 'PROPOSAL_CONFLICT');
});

test('FeedbackProposalService enforces human confirmation, CAS revision, L1 dispatch/accept/reject, and honest restart unknown', async (t) => {
  const home = makePrivateTmp('ob-fp-l1-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const dispatchCalls = [];
  const acceptCalls = [];
  const discardCalls = [];
  let leaseStatus = 'settled';

  const watchDesktop = {
    personalL1Status: async () => ({
      spaceId: 'personal',
      leases: [{ id: 'lease_1', revision: 2, controlEpoch: 1, status: leaseStatus, branch: 'bot/task_1/abc' }],
      deliveries: [{
        lease: { id: 'lease_1', revision: 2, controlEpoch: 1, status: leaseStatus, branch: 'bot/task_1/abc' },
        verifierReceipt: { logSummary: '改动 public/styles.css', diffStats: { changedFiles: ['public/styles.css'] } },
        reviewSummary: { status: 'complete', reason: '视觉样式核验通过' },
      }],
      goalWorkers: [{ id: 'codex-ui', name: 'Codex UI', kind: 'codex' }],
      goalSupervisors: [{ id: 'jarvis', name: '贾维斯' }],
    }),
    personalL1Dispatch: async (input) => {
      dispatchCalls.push(input);
      assert.equal(input.requestedAutonomyLevel, 'L1');
      return {
        ok: true,
        status: 'awaiting_review',
        lease: { id: 'lease_1', status: 'settled', branch: 'bot/task_1/abc', worktreeDisplayPath: 'worktrees/lease_1' },
        run: { id: 'run_1' },
        verifierReceipt: { logSummary: '改动 public/styles.css', diffStats: { changedFiles: ['public/styles.css'] } },
        reviewerReceipt: { status: 'complete', reason: '视觉样式核验通过' },
      };
    },
    personalL1Accept: async (input) => {
      acceptCalls.push(input);
      return { ok: true, commitSha: 'deadbeef1234567890' };
    },
    personalL1Discard: async (input) => {
      discardCalls.push(input);
      leaseStatus = 'released';
      return { ok: true, discarded: true };
    },
  };

  const svc = new FeedbackProposalService({
    home,
    getWatchDesktop: () => watchDesktop,
    getWorkspace: async () => ({
      repository: {
        listEntities: () => [{ id: 'proj_wedding', name: '婚礼模板工作室' }],
      },
    }),
  });

  const { proposal } = await svc.intake({
    externalId: 'fb_2',
    appId: 'wedding-story-bot',
    title: '优化移动版按钮边距',
    description: '把 padding 改成 10px 16px',
    reporterName: '王五',
  });

  await assert.rejects(() => svc.dispatchL1({
    id: proposal.id,
    projectId: 'proj_missing',
    humanConfirmed: true,
  }), (e) => e.code === 'PROPOSAL_PROJECT_NOT_FOUND');

  await assert.rejects(() => svc.dispatchL1({
    id: proposal.id,
    projectId: 'proj_wedding',
    humanConfirmed: false,
  }), (e) => e.code === 'PROPOSAL_CONFIRMATION_REQUIRED');

  const dispatched = await svc.dispatchL1({
    id: proposal.id,
    expectedRevision: proposal.revision,
    projectId: 'proj_wedding',
    workerBotId: 'codex-ui',
    humanConfirmed: true,
  });
  assert.equal(dispatchCalls.length, 1);
  assert.equal(dispatched.proposal.status, 'awaiting_acceptance');
  assert.deepEqual(dispatched.proposal.changedFiles, ['public/styles.css']);

  // Stale revision rejected cleanly
  await assert.rejects(() => svc.accept({
    id: proposal.id,
    expectedRevision: 1,
    humanConfirmed: true,
  }), (e) => e.code === 'PROPOSAL_STALE');

  const accepted = await svc.accept({
    id: proposal.id,
    expectedRevision: dispatched.proposal.revision,
    commitMessage: '确认按隔离分支采纳',
    humanConfirmed: true,
  });
  assert.equal(acceptCalls.length, 1);
  assert.equal(acceptCalls[0].expectedRevision, 2);
  assert.equal(acceptCalls[0].expectedControlEpoch, 1);
  assert.equal(accepted.proposal.status, 'accepted');
  assert.equal(accepted.proposal.commitSha, 'deadbeef1234567890');

  // Second proposal: reject with worktree discard + restart-to-unknown check
  const p2 = (await svc.intake({
    externalId: 'fb_3',
    appId: 'wedding-story-bot',
    title: '需人工驳回测试',
    description: '测试驳回路径',
  })).proposal;
  const rejected = await svc.reject({
    id: p2.id,
    expectedRevision: p2.revision,
    reason: '与当前视觉规范冲突',
    humanConfirmed: true,
  });
  assert.equal(rejected.proposal.status, 'rejected');

  // Persist a synthetic 'dispatching' proposal and reload -> must turn into 'unknown'
  const p3 = (await svc.intake({
    externalId: 'fb_4',
    appId: 'wedding-story-bot',
    title: '模拟中途重启',
    description: '验证 unknown 诚实终态',
  })).proposal;
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'feedback-proposals/proposals.json'), 'utf8'));
  const target = saved.proposals.find((x) => x.id === p3.id);
  target.status = 'dispatching';
  fs.writeFileSync(path.join(home, 'feedback-proposals/proposals.json'), JSON.stringify(saved), { mode: 0o600 });

  svc.close();
  const reloaded = new FeedbackProposalService({ home });
  t.after(() => reloaded.close());
  const got3 = await reloaded.get(p3.id);
  assert.equal(got3.proposal.status, 'unknown');
  assert.equal(got3.proposal.errorCode, 'PROPOSAL_RESTART_UNKNOWN');
  assert.ok(got3.proposal.remediationOptions.length >= 2);
});

test('CliBridge /v1/proposals enforces owner auth and serves intake, query, list, and note routes', async (t) => {
  const home = makePrivateTmp('ob-fp-cli-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const config = new Config(home);
  const svc = new FeedbackProposalService({ home });
  t.after(() => svc.close());

  const grantToken = 'obgr_test_token_0123456789abcdef0123456789';
  const grantHash = require('node:crypto').createHash('sha256').update(grantToken).digest('hex');

  const bridge = new CliBridge({
    home,
    getState: () => ({ version: 6, bots: [] }),
    config,
    feedbackProposals: svc,
    grantAuthorizations: () => [{ grantId: 'g1', botId: 'support', scopes: ['bot:read', 'bot:invoke'], tokenHash: grantHash }],
    appVersion: () => '1.0.35',
  });
  const st = await bridge.start();
  t.after(() => bridge.close());
  const ownerToken = fs.readFileSync(path.join(home, 'cli-bridge/token'), 'utf8').trim();

  const call = async (method, route, body, token = ownerToken) => {
    const res = await fetch(`http://127.0.0.1:${st.port}${route}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  assert.equal((await call('GET', '/v1/proposals', null, '')).status, 401);
  assert.equal((await call('GET', '/v1/proposals', null, grantToken)).status, 403);

  const pushed = await call('POST', '/v1/proposals', {
    externalId: 'fb_cli_99',
    appId: 'pilot-demo',
    title: '通过 CliBridge 推送的提案',
    description: '把页脚间距增加 8px',
    reporterName: '张三',
  });
  assert.equal(pushed.status, 201);
  assert.equal(pushed.body.proposal.externalId, 'fb_cli_99');

  const noted = await call('POST', `/v1/proposals/${pushed.body.proposal.externalId}/note`, {
    note: '同事补充：只调整移动端即可',
    author: '张三',
  });
  assert.equal(noted.status, 200);
  assert.equal(noted.body.proposal.events.length, 2);

  const got = await call('GET', '/v1/proposals/fb_cli_99');
  assert.equal(got.status, 200);
  assert.equal(got.body.proposal.id, pushed.body.proposal.id);

  const list = await call('GET', '/v1/proposals?status=pending');
  assert.equal(list.status, 200);
  assert.equal(list.body.counts.pending, 1);
});

test('OpenBotFeedbackProposals renderer controller mounts rail button, updates badge, and runs L1 actions', async () => {
  const { doc, rail } = makeFakeDom();
  const rootObj = {
    document: doc,
    __OPENBOT_FEEDBACK_PROPOSALS_NO_AUTO__: true,
    OpenBotI18n: { t: (zh) => zh },
  };
  globalThis.window = rootObj;
  const mod = require('../renderer/openbot-feedback-proposals');

  const dispatched = [];
  const accepted = [];
  let proposalStatus = 'pending_review';
  let revision = 1;

  const bridge = {
    feedbackProposalsList: async () => ({
      ok: true,
      proposals: [{
        id: 'prop_ui_1',
        revision,
        externalId: 'fb_ui_1',
        source: 'feedback-pool',
        appId: 'pilot-demo',
        channel: 'colleague',
        category: 'ui',
        title: '标题栏字号略微调大',
        description: '把头部标题字号从 14px 调到 15px',
        reporterName: '李四',
        allowedPaths: ['public/demo/**'],
        status: proposalStatus,
        updatedAt: Date.now(),
        events: [{ ts: Date.now(), actor: '李四', message: '提交外部意见' }],
      }],
      counts: {
        total: 1,
        pending: proposalStatus === 'accepted' ? 0 : 1,
        accepted: proposalStatus === 'accepted' ? 1 : 0,
        rejected: 0,
      },
      projects: [{ id: 'proj_demo', name: 'Pilot Demo' }],
      goalWorkers: [{ id: 'codex-ui', name: 'Codex UI', kind: 'codex' }],
      goalSupervisors: [],
    }),
    feedbackProposalsDispatchL1: async (payload) => {
      dispatched.push(payload);
      proposalStatus = 'awaiting_acceptance';
      revision += 1;
      return { ok: true, proposal: { id: 'prop_ui_1', status: proposalStatus, revision } };
    },
    feedbackProposalsAccept: async (payload) => {
      accepted.push(payload);
      proposalStatus = 'accepted';
      revision += 1;
      return { ok: true, proposal: { id: 'prop_ui_1', status: proposalStatus, revision } };
    },
    feedbackProposalsReject: async () => ({ ok: true }),
    onFeedbackProposalsChanged: () => () => {},
  };

  const ctrl = mod.init({ document: doc, bridge });
  await new Promise((r) => setTimeout(r, 20));

  const btn = rail.querySelector('#btn-rail-feedback-proposals');
  assert.ok(btn, 'Rail button should be mounted');
  assert.equal(btn.getAttribute('aria-keyshortcuts'), 'Alt+Shift+P');
  assert.equal(btn.querySelector('.ob-fp-rail-badge').hidden, false);
  assert.equal(btn.querySelector('.ob-fp-rail-badge').textContent, '1');

  ctrl.open();
  await new Promise((r) => setTimeout(r, 20));
  const dlg = doc.getElementById('feedback-proposals-dialog');
  assert.equal(dlg.open, true);

  const dispatchBtn = dlg.querySelector('.ob-fp-btn-primary');
  dispatchBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].humanConfirmed, true);
  assert.equal(dispatched[0].projectId, 'proj_demo');

  const acceptBtn = dlg.querySelectorAll('button').find((b) => b.textContent === '确认采纳提案');
  acceptBtn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].humanConfirmed, true);
  assert.equal(btn.querySelector('.ob-fp-rail-badge').hidden, true);

  ctrl.destroy();
  delete globalThis.window;
});

test('FeedbackProposalService guards against rejecting an already-accepted lease and concurrent mutations', async (t) => {
  const home = makePrivateTmp('ob-fp-guard-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  let releaseAccept;
  const acceptEntered = new Promise((resolve) => {
    let resolved = false;
    t._markAcceptEntered = () => { if (!resolved) { resolved = true; resolve(); } };
  });

  const watchDesktop = {
    personalL1Status: async () => ({
      spaceId: 'personal',
      leases: [{
        id: 'lease_guard',
        revision: 3,
        controlEpoch: 2,
        status: 'settled',
        branch: 'bot/guard/123',
        resolutionReason: 'accepted:already merged by human',
      }],
      deliveries: [],
      goalWorkers: [],
      goalSupervisors: [],
    }),
    personalL1Dispatch: async () => ({
      ok: true,
      status: 'awaiting_review',
      lease: { id: 'lease_guard', status: 'settled', branch: 'bot/guard/123' },
      run: { id: 'run_guard' },
    }),
    personalL1Accept: async () => {
      t._markAcceptEntered();
      await new Promise((resolve) => { releaseAccept = resolve; });
      return { ok: true, commitSha: 'cafebabe12345678' };
    },
    personalL1Discard: async () => ({ ok: true, discarded: true }),
  };

  const svc = new FeedbackProposalService({
    home,
    getWatchDesktop: () => watchDesktop,
    getWorkspace: async () => ({ repository: { listEntities: () => [{ id: 'proj_1', name: 'Demo' }] } }),
  });
  t.after(() => svc.close());

  const { proposal } = await svc.intake({
    externalId: 'fb_guard_1',
    appId: 'wedding-story-bot',
    title: '防止并发与已采纳误驳回',
    description: '验证 PROPOSAL_ALREADY_ACCEPTED 与 PROPOSAL_BUSY',
  });

  const dispatched = await svc.dispatchL1({
    id: proposal.id,
    expectedRevision: proposal.revision,
    projectId: 'proj_1',
    humanConfirmed: true,
  });

  // 1) Reject must refuse when the live L1 lease was already accepted
  await assert.rejects(() => svc.reject({
    id: proposal.id,
    expectedRevision: dispatched.proposal.revision,
    reason: '误触驳回',
    humanConfirmed: true,
  }), (e) => e.code === 'PROPOSAL_ALREADY_ACCEPTED');

  // 2) Concurrent mutation while accept is in-flight must return PROPOSAL_BUSY
  const inFlightAccept = svc.accept({
    id: proposal.id,
    expectedRevision: dispatched.proposal.revision,
    humanConfirmed: true,
  });
  await acceptEntered;
  await assert.rejects(() => svc.reject({
    id: proposal.id,
    expectedRevision: dispatched.proposal.revision,
    humanConfirmed: true,
  }), (e) => e.code === 'PROPOSAL_BUSY');

  releaseAccept();
  const done = await inFlightAccept;
  assert.equal(done.proposal.status, 'accepted');
  assert.equal(done.proposal.commitSha, 'cafebabe12345678');
});
