'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createCliTreeFixture } = require('./cli-delegation-tree-fixture');

test('durable owner dispatches preserve each task parent, per-thread scope, nested counts, and idempotency', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-cli-tree-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const f = await createCliTreeFixture(home);
  try {
    const read = (thread, task, tree) => f.service.readTaskDelegation({
      ...f.scope, threadId: thread.id, ...(task && { taskId: task.id }), ...(tree && { tree: true })
    });
    const ids = rows => rows.map(r => r.id).sort();
    const branch = await read(f.first);
    assert.equal(branch.directCount, 3);
    assert.equal(branch.descendantCount, 5);
    assert.deepEqual(ids(branch.directChildren), ids(f.a));
    assert.equal(branch.tree, undefined);
    const flat = await read(f.second);
    assert.equal(flat.directCount, 3);
    assert.equal(flat.descendantCount, 3);
    assert.deepEqual(ids(flat.directChildren), ids(f.b));

    const tree = (await read(f.first, null, true)).tree;
    assert.deepEqual(ids(tree), ids([f.first, ...f.a, f.four, f.five]));
    assert.equal(tree.find(x => x.id === f.four.id).parentId, f.a[1].id);
    assert.equal(tree.find(x => x.id === f.five.id).parentId, f.a[1].id);
    assert.equal(tree.find(x => x.id === f.a[1].id).parentId, f.first.id);
    const sameBotOtherTask = await read(f.first, f.a[0]);
    assert.equal(sameBotOtherTask.directCount, 0);
    const middle = await read(f.first, f.a[1]);
    assert.equal(middle.parent.id, f.first.id);
    assert.deepEqual(ids(middle.directChildren), ids([f.four, f.five]));
    const leaf = await read(f.first, f.four);
    assert.equal(leaf.parent.id, middle.current.id);
    assert.equal(leaf.descendantCount, 0);
    await assert.rejects(async () => read(f.second, f.four));
    const historical = await f.legacy();
    assert.equal((await read(f.first)).directCount, 3);
    assert.ok(!(await read(f.first, f.a[1])).directChildren.some(node => node.id === historical.id));
  } finally { await f.close(); }
});
