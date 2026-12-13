'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: nextTurn } = require('node:timers/promises');
const test = require('node:test');
const { createBotPageReview } = require('../src/bot-page-review-service');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function page(id, revision = 1, text = 'Original text') {
  return {
    id, revision, title: 'Plan',
    surface: { createSurface: { components: [
      { id: 'root', component: 'Column', children: ['first', 'second'] },
      { id: 'first', component: 'Text', text },
      { id: 'second', component: 'Text', text },
    ] } },
  };
}

function fixture(t, overrides) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-page-review-'));
  const root = path.join(home, 'a2page-reviews');
  const file = path.join(root, Buffer.from('owner').toString('hex') + '.json');
  const calls = [];
  const pages = new Map([['owner/p1', page('p1')], ['owner/p2', page('p2')], ['other/p1', page('p1')]]);
  const reviewers = new Map(['alpha', 'beta'].map(id => [id, {
    id, name: 'Same name', avatar: id, disambiguator: id,
    identity: id + '-identity', api: { apiKey: id + '-key' }, confirmation: id + '-confirmation',
  }]));
  const options = {
    home, readPage: async (owner, id) => pages.get(owner + '/' + id),
    assertOwner: owner => ['owner', 'other'].includes(owner),
    listReviewers: () => Array.from(reviewers.values(), row => ({ eligible: true, ...row })),
    getReviewer: (_owner, id) => {
      if (!reviewers.has(id)) throw Object.assign(new Error('Unknown reviewer'), { code: 'PAGE_REVIEW_SCOPE' });
      return reviewers.get(id);
    },
    runReviewer: (reviewer, { messages, signal }) => {
      const task = deferred();
      calls.push({ reviewer, messages, signal, ...task });
      return task.promise;
    },
    guard: () => {},
    ...overrides,
  };
  const services = [];
  const open = () => {
    const service = createBotPageReview(options);
    services.push(service);
    return service;
  };
  const api = open();
  t.after(() => {
    services.forEach(service => service.close());
    fs.rmSync(home, { recursive: true, force: true });
  });
  const handle = (action, fields, service = api) => service.handle({ action, ownerBotId: 'owner', pageId: 'p1', ...fields });
  return {
    api, open, handle, calls, pages, reviewers, home, root, file,
    get: fields => handle('get', fields),
    start: fields => handle('start', {
      revision: 1, reviewerId: 'alpha', requestId: 'req1',
      confirmation: (fields?.reviewerId ?? 'alpha') + '-confirmation', ...fields,
    }),
  };
}

const response = (blockKey = 'b1_2') => JSON.stringify([{ blockKey, comment: 'Clarify this.' }]);

test('concurrent duplicate starts persist before one dispatch and use a minimal, frozen reviewer input', async t => {
  const { start, calls, get, root, file } = fixture(t);
  assert.deepEqual((await get()).comments, []);
  assert.equal(fs.existsSync(root), false);
  const [left, right] = await Promise.all([start(), start()]);
  assert.deepEqual(left, right);
  assert.equal(left.request.status, 'running');
  assert.equal(calls.length, 0);
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  await nextTurn();
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].messages[1].content), {
    title: 'Plan',
    blocks: [{ blockKey: 'b1_1', text: 'Original text' }, { blockKey: 'b1_2', text: 'Original text' }],
  });
  assert.equal(calls[0].reviewer.id, 'alpha');
  calls[0].resolve(response());
  await nextTurn();
  assert.equal((await start()).request.status, 'completed');
  const view = await get();
  assert.equal(view.comments.length, 1);
  assert.equal(view.comments[0].blockKey, 'b1_2');
  assert.deepEqual(view.reviewers.map(row => row.confirmation), ['alpha-confirmation', 'beta-confirmation']);
  assert.doesNotMatch(JSON.stringify(view), /alpha-key|alpha-identity|apiKey/);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /alpha-key|alpha-identity|apiKey|confirmation/);
  for (const fields of [{ pageId: 'p2' }, { revision: 2 }, { reviewerId: 'beta' }]) {
    await assert.rejects(start(fields), { code: 'PAGE_REVIEW_REQUEST_CONFLICT' });
  }
});

test('requires the eligible reviewer confirmation and rechecks it just before dispatch', async t => {
  const { start, get, root, calls, reviewers } = fixture(t);
  reviewers.set('beta', { ...reviewers.get('beta'), eligible: false });
  assert.equal(Object.hasOwn((await get()).reviewers[1], 'confirmation'), false);
  for (const confirmation of [undefined, '', 'beta-confirmation']) {
    await assert.rejects(start({ confirmation }), { code: 'PAGE_REVIEW_CHANGED' });
  }
  await assert.rejects(start({ reviewerId: 'beta' }), { code: 'PAGE_REVIEW_CHANGED' });
  assert.equal(fs.existsSync(root), false);
  await start();
  reviewers.set('alpha', { ...reviewers.get('alpha'), confirmation: 'new-confirmation' });
  await nextTurn();
  assert.equal(calls.length, 0);
  assert.equal((await get()).requests[0].errorCode, 'PAGE_REVIEW_CHANGED');
  assert.equal((await start({ confirmation: undefined })).request.status, 'failed');
  reviewers.delete('alpha');
  assert.equal((await start()).request.status, 'failed');
  assert.equal(calls.length, 0);
});

test('freezes distinct same-name reviewer attribution and separate user attribution', async t => {
  const { start, get, handle, reviewers, calls, open } = fixture(t);
  await start();
  await start({ reviewerId: 'beta', requestId: 'req2' });
  await handle('comment', {
    revision: 1, blockKey: 'b1_2', comment: '  My note ', actor: { kind: 'bot', botId: 'beta' },
  });
  await nextTurn();
  reviewers.set('alpha', { id: 'alpha', name: 'Renamed', avatar: 'different' });
  reviewers.delete('beta');
  for (const call of calls) call.resolve(response());
  await nextTurn();
  const { comments } = await handle('get', {}, open());
  assert.deepEqual(comments.map(row => row.actor), [
    { kind: 'user', name: '你' },
    { kind: 'bot', botId: 'alpha', name: 'Same name', avatar: 'alpha', disambiguator: 'alpha' },
    { kind: 'bot', botId: 'beta', name: 'Same name', avatar: 'beta', disambiguator: 'beta' },
  ]);
  assert.ok(comments.every(row => row.blockKey === 'b1_2' && row.quote === 'Original text'));
  assert.equal((await get()).comments[0].comment, 'My note');
});

test('old in-flight results keep the original quote and cannot be adopted on the new revision', async t => {
  const { api, start, get, handle, calls, pages, open } = fixture(t);
  await start();
  await nextTurn();
  pages.set('owner/p1', page('p1', 2, 'New text'));
  calls[0].resolve(response());
  await nextTurn();
  assert.equal((await start()).request.status, 'completed');
  const reopened = await handle('get', {}, open());
  assert.equal(reopened.revision, 2);
  assert.deepEqual(reopened.comments.map(({ revision, quote }) => [revision, quote]), [[1, 'Original text']]);
  const oldIds = [reopened.comments[0].id];
  await assert.rejects(api.adoption('owner', 'p1', 1, oldIds), { code: 'PAGE_CONFLICT' });
  await assert.rejects(api.adoption('owner', 'p1', 2, oldIds), { code: 'PAGE_REVIEW_COMMENTS' });
  await assert.rejects(handle('comment', { revision: 2, blockKey: 'b1_2', comment: 'Stale block' }),
    { code: 'PAGE_REVIEW_COMMENTS' });
  assert.deepEqual((await get()).blocks.map(block => block.text), ['New text', 'New text']);
});

test('adoption returns only the selected validated same-page comments in selection order', async t => {
  const { api, handle } = fixture(t);
  const first = await handle('comment', { revision: 1, blockKey: 'b1_1', comment: 'First note' });
  const second = await handle('comment', { revision: 1, blockKey: 'b1_2', comment: 'Second note' });
  const other = await handle('comment', { revision: 1, pageId: 'p2', blockKey: 'b1_2', comment: 'Other page' });
  const ids = [second.comment.id, first.comment.id];
  const selected = await api.adoption('owner', 'p1', 1, ids);
  assert.deepEqual(selected, { page: page('p1'), comments: [second.comment, first.comment] });
  assert.deepEqual(await handle('adopt', { revision: 1, commentIds: [ids[0]] }),
    { page: page('p1'), comments: [second.comment] });
  for (const commentIds of [[other.comment.id], [ids[0], ids[0]], [], Array(1)]) {
    await assert.rejects(handle('adopt', { revision: 1, commentIds }), { code: 'PAGE_REVIEW_COMMENTS' });
  }
});

test('invalid or guarded output commits no partial batch, and timeout remains unknown', async t => {
  const { start, get, calls, file, handle } = fixture(t, {
    guard: (_owner, value) => {
      if (JSON.stringify(value).includes('blocked-text')) {
        throw Object.assign(new Error('blocked-text'), { code: 'PAGE_OUTPUT_BLOCKED' });
      }
    },
  });
  await start();
  await start({ requestId: 'req2' });
  await start({ requestId: 'req3' });
  await nextTurn();
  calls[0].resolve(JSON.stringify([
    { blockKey: 'b1_1', comment: 'Valid' }, { blockKey: 'does-not-exist', comment: 'Invalid' },
  ]));
  calls[1].resolve(JSON.stringify([{ blockKey: 'b1_2', comment: 'blocked-text' }]));
  calls[2].reject(Object.assign(new Error('provider detail'), { code: 'TIMEOUT' }));
  await nextTurn();
  const view = await get();
  assert.deepEqual(view.comments, []);
  assert.deepEqual(view.requests.map(({ status, errorCode }) => [status, errorCode]), [
    ['failed', 'PAGE_REVIEW_OUTPUT'], ['failed', 'PAGE_OUTPUT_BLOCKED'], ['unknown', 'PAGE_REVIEW_INTERRUPTED'],
  ]);
  await assert.rejects(handle('comment', { revision: 1, blockKey: 'b1_1', comment: 'blocked-text' }),
    { code: 'PAGE_OUTPUT_BLOCKED' });
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /blocked-text|provider detail/);
  assert.equal((await start({ requestId: 'req3' })).request.status, 'unknown');
  assert.equal(calls.length, 3);
});

test('reviewer output guard is applied to Bot text at commit, display, and adoption', async t => {
  const checked = [];
  let blocked = 'Secret note';
  const { api, start, get, handle, calls, file } = fixture(t, {
    assertReviewerOutput: (reviewerId, value) => {
      assert.equal(typeof value, 'string');
      checked.push([reviewerId, value]);
      if (value === blocked) throw Object.assign(new Error('Private text'), { code: 'PAGE_OUTPUT_BLOCKED' });
    },
  });
  const user = await handle('comment', { revision: 1, blockKey: 'b1_1', comment: 'Secret note' });
  assert.deepEqual(checked, []);
  await start();
  await nextTurn();
  calls[0].resolve(JSON.stringify([
    { blockKey: 'b1_1', comment: 'Safe note' }, { blockKey: 'b1_2', comment: 'Secret note' },
  ]));
  await nextTurn();
  assert.deepEqual(checked, [['alpha', 'Safe note'], ['alpha', 'Secret note']]);
  const view = await get();
  assert.deepEqual(view.comments, [user.comment]);
  assert.equal(view.requests[0].errorCode, 'PAGE_OUTPUT_BLOCKED');
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /Safe note|Private text/);
  await start({ requestId: 'req2', reviewerId: 'beta' });
  await nextTurn();
  calls[1].resolve(response());
  await nextTurn();
  const botComment = (await get()).comments.find(row => row.actor.kind === 'bot');
  blocked = botComment.comment;
  await assert.rejects(get(), { code: 'PAGE_OUTPUT_BLOCKED' });
  await assert.rejects(api.adoption('owner', 'p1', 1, [botComment.id]), { code: 'PAGE_OUTPUT_BLOCKED' });
  assert.deepEqual((await api.adoption('owner', 'p1', 1, [user.comment.id])).comments, [user.comment]);
  assert.deepEqual(checked.at(-1), ['beta', 'Clarify this.']);
});

test('cancellation aborts a running reviewer and rejects a provider result that arrives anyway', async t => {
  const { start, handle, get, calls, pages } = fixture(t);
  await start();
  await nextTurn();
  pages.set('owner/p1', page('p1', 2));
  await assert.rejects(handle('cancel', { revision: 2, pageId: 'p2', requestId: 'req1' }),
    { code: 'PAGE_REVIEW_REQUEST_NOT_FOUND' });
  const cancel = () => handle('cancel', { revision: 2, requestId: 'req1' });
  assert.equal((await cancel()).request.status, 'canceled');
  assert.equal(calls[0].signal.aborted, true);
  calls[0].resolve(response());
  await nextTurn();
  assert.deepEqual((await get()).comments, []);
  assert.equal((await cancel()).request.status, 'canceled');
  assert.equal((await start()).request.status, 'canceled');
});

test('cancellation before dispatch and a changed page before dispatch both prevent a model call', async t => {
  const { start, handle, calls, pages, get } = fixture(t);
  await start();
  await handle('cancel', { revision: 1, requestId: 'req1' });
  await start({ requestId: 'req2' });
  pages.set('owner/p1', page('p1', 2));
  await nextTurn();
  assert.equal(calls.length, 0);
  assert.deepEqual((await get()).requests.map(row => row.status), ['canceled', 'failed']);
});

test('get, new reviews and comments enforce owner, page existence and version scope', async t => {
  const { get, start, calls, handle, root } = fixture(t);
  await assert.rejects(get({ ownerBotId: '../owner' }), { code: 'PAGE_REVIEW_SCOPE' });
  await assert.rejects(get({ ownerBotId: 'unauthorized' }), { code: 'PAGE_REVIEW_SCOPE' });
  await assert.rejects(get({ pageId: 'absent' }), { code: 'PAGE_NOT_FOUND' });
  await assert.rejects(get({ revision: 2 }), { code: 'PAGE_CONFLICT' });
  await assert.rejects(start({ revision: 2 }), { code: 'PAGE_CONFLICT' });
  await assert.rejects(start({ reviewerId: 'owner' }), { code: 'PAGE_REVIEW_SCOPE' });
  await assert.rejects(start({ reviewerId: 'unknown' }), { code: 'PAGE_REVIEW_SCOPE' });
  await assert.rejects(handle('comment', { revision: 2, blockKey: 'b1_1', comment: 'Stale' }),
    { code: 'PAGE_CONFLICT' });
  assert.equal(fs.existsSync(root), false);
  assert.equal(calls.length, 0);
});

test('rejects a result if the original page is unavailable after invocation', async t => {
  const { start, calls, pages, get } = fixture(t);
  await start();
  await nextTurn();
  pages.delete('owner/p1');
  calls[0].resolve(response());
  await nextTurn();
  await assert.rejects(get(), { code: 'PAGE_NOT_FOUND' });
  pages.set('owner/p1', page('p1'));
  const view = await get();
  assert.deepEqual(view.comments, []);
  assert.equal(view.requests[0].errorCode, 'PAGE_NOT_FOUND');
});

test('clean close aborts pending work and persists its unknown outcome', async t => {
  const { api, start, get, handle, calls, open } = fixture(t);
  await start();
  await nextTurn();
  api.close();
  assert.equal(calls[0].signal.aborted, true);
  calls[0].resolve(response());
  await nextTurn();
  await assert.rejects(get(), { code: 'PAGE_REVIEW_SCOPE' });
  const reopened = await handle('get', {}, open());
  assert.equal(reopened.requests[0].status, 'unknown');
  assert.deepEqual(reopened.comments, []);
});

test('process exit after the pending write recovers unknown without resending or leaking across Bots', async t => {
  const { start, get, home, calls } = fixture(t);
  const child = spawnSync(process.execPath, ['-e', `
    const { createBotPageReview } = require(${JSON.stringify(require.resolve('../src/bot-page-review-service'))});
    const api = createBotPageReview({
      home: process.argv[1], readPage: async () => (${JSON.stringify(page('p1'))}),
      assertOwner: () => true,
      listReviewers: () => [{ id: 'alpha', eligible: true, confirmation: 'alpha-confirmation' }],
      getReviewer: () => ({ id: 'alpha', name: 'Alpha' }), guard: () => {},
      runReviewer: () => process.exit(42),
    });
    api.handle({ action: 'start', ownerBotId: 'owner', pageId: 'p1', revision: 1,
      reviewerId: 'alpha', requestId: 'req1', confirmation: 'alpha-confirmation' })
      .then(() => process.exit(0), () => process.exit(1));
  `, home], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual((await get({ ownerBotId: 'other' })).requests, []);
  assert.equal((await get()).requests[0].status, 'unknown');
  assert.equal((await start()).request.status, 'unknown');
  assert.equal(calls.length, 0);
  assert.equal((await start({ ownerBotId: 'other' })).request.status, 'running');
});

test('rejects stored component IDs, out-of-range ordinals and anchors from other revisions', async t => {
  const { handle, get, file } = fixture(t);
  await handle('comment', { revision: 1, blockKey: 'b1_1', comment: 'Note' });
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const blockKey of ['b1_first', 'b1_0', 'b1_01', 'b1_161', 'b2_1']) {
    state.comments[0].blockKey = blockKey;
    fs.writeFileSync(file, JSON.stringify(state));
    await assert.rejects(get(), { code: 'PAGE_REVIEW_RECOVERY_REQUIRED' });
  }
});

test('refuses corrupt, missing-with-backup, or symlinked review files without overwriting them', async t => {
  const { handle, get, home, file, root } = fixture(t);
  const comment = () => handle('comment', { revision: 1, blockKey: 'b1_1', comment: 'Note' });
  await comment();
  await comment();
  fs.writeFileSync(file, 'corrupt');
  await assert.rejects(comment(), { code: 'PAGE_REVIEW_RECOVERY_REQUIRED' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'corrupt');
  fs.unlinkSync(file);
  await assert.rejects(get(), { code: 'PAGE_REVIEW_RECOVERY_REQUIRED' });
  const target = path.join(home, 'unrelated.json');
  fs.writeFileSync(target, 'unrelated', { mode: 0o600 });
  fs.symlinkSync(target, file);
  await assert.rejects(comment(), { code: 'PAGE_REVIEW_RECOVERY_REQUIRED' });
  assert.equal(fs.readFileSync(target, 'utf8'), 'unrelated');
  assert.ok(fs.lstatSync(file).isSymbolicLink());
  assert.ok(fs.readdirSync(root).every(name => !name.endsWith('.tmp')));
});
