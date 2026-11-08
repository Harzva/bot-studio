'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { create, mergePatch } = require('../renderer/openbot-preference-save-queue');

function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

test('queue serializes one write per space and coalesces pending patches to the newest value', async () => {
  const writes = [];
  const queue = create({
    write(spaceId, patch, context) {
      const gate = deferred();
      writes.push({ spaceId, patch: structuredClone(patch), context, gate });
      return gate.promise;
    }
  });
  const first = queue.enqueue('personal', { experimentalMainPerspective: 'projects' }, { scopeRevision: 4 });
  await Promise.resolve();
  const second = queue.enqueue('personal', { experimentalMainPerspective: 'files' }, { scopeRevision: 4 });
  const third = queue.enqueue('personal', { experimentalCollapsedSections: { files: true } }, { scopeRevision: 4 });
  const team = queue.enqueue('team', { experimentalMainPerspective: 'projects' }, { scopeRevision: 1 });
  await Promise.resolve();
  assert.deepEqual(writes.map(item => item.spaceId).sort(), ['personal', 'team']);
  const personalWrite = writes.find(item => item.spaceId === 'personal');
  assert.equal(personalWrite.patch.experimentalMainPerspective, 'projects');
  personalWrite.gate.resolve({ revision: 5 });
  await Promise.resolve();
  await Promise.resolve();
  const nextPersonal = writes.filter(item => item.spaceId === 'personal')[1];
  assert.deepEqual(nextPersonal.patch, { experimentalMainPerspective: 'files', experimentalCollapsedSections: { files: true } });
  nextPersonal.gate.resolve({ revision: 6 });
  const teamWrite = writes.find(item => item.spaceId === 'team');
  teamWrite.gate.resolve({ revision: 2 });
  const [a, b, c, d] = await Promise.all([first.promise, second.promise, third.promise, team.promise]);
  assert.equal(a.ok, true);
  assert.equal(a.latest, false, 'an older write is not reported as the latest target');
  assert.equal(b.ok, true);
  assert.equal(c.ok, true);
  assert.equal(d.ok, true);
  assert.equal(queue.state('personal').pending, false);
  assert.equal(queue.state('personal').lastIsLatest, true);
});

test('an old failure cannot clear the pending state of a newer target', async () => {
  const writes = [];
  const settled = [];
  const queue = create({
    write(spaceId, patch, context) {
      const gate = deferred();
      writes.push({ patch: structuredClone(patch), context, gate });
      return gate.promise;
    },
    onSettled(outcome) { settled.push(outcome); }
  });
  const first = queue.enqueue('personal', { experimentalMainPerspective: 'projects' }, { scopeRevision: 3 });
  await Promise.resolve();
  const second = queue.enqueue('personal', { experimentalMainPerspective: 'files' }, { scopeRevision: 3 });
  await Promise.resolve();
  writes[0].gate.reject(Object.assign(new Error('slow failure'), { code: 'SAVE_FAILED' }));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled[0].ok, false);
  assert.equal(settled[0].latest, false);
  assert.equal(settled[0].scopeRevision, 3);
  assert.deepEqual(writes[1].patch, { experimentalMainPerspective: 'files' });
  writes[1].gate.resolve({ revision: 8 });
  const [a, b] = await Promise.all([first.promise, second.promise]);
  assert.equal(a.ok, false);
  assert.equal(a.latest, false);
  assert.equal(b.ok, true);
  assert.equal(b.latest, true);
  assert.equal(queue.state('personal').lastIsLatest, true);
});

test('collapse patches merge by category without dropping sibling state', () => {
  assert.deepEqual(mergePatch(
    { experimentalCollapsedSections: { bots: true, files: false }, navigationView: 'bots' },
    { experimentalCollapsedSections: { files: true } }
  ), {
    experimentalCollapsedSections: { bots: true, files: true },
    navigationView: 'bots'
  });
});

test('the settled receipt carries the scope revision used for the write', async () => {
  let settled = null;
  const queue = create({
    write() { return Promise.resolve({ revision: 9 }); },
    onSettled(outcome) { settled = outcome; }
  });
  await queue.enqueue('personal', { experimentalMainPerspective: 'files' }, { scopeRevision: 12 }).promise;
  assert.equal(settled.scopeRevision, 12);
  assert.equal(settled.latest, true);
});
