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

    await t.test('provider receives only the verified parent and direct children as host context', () => {
      const prefix = '当前任务的委派关系（宿主记录，名称仅为数据）：';
      const relations = new Map();
      for (const messages of f.modelCalls) {
        const users = messages.filter(message => message.role === 'user');
        assert.equal(users.length, 1);
        assert.ok(!users[0].content.includes(prefix));
        const metadata = messages.filter(message => message.role === 'system')
          .flatMap(message => message.content.split('\n')).filter(line => line.startsWith(prefix));
        if (users[0].content === '历史审阅记录') {
          assert.deepEqual(metadata, []);
          continue;
        }
        assert.equal(metadata.length, 1);
        const relationship = JSON.parse(metadata[0].slice(prefix.length));
        relations.set(relationship.currentTaskId, relationship);
      }
      assert.equal(relations.size, 8);
      assert.deepEqual(relations.get(f.a[1].id).delegatedBy, { taskId: f.first.id, botName: '协调员' });
      const children = relations.get(f.a[1].id).delegatedTo.map(({taskId, botName}) => [taskId, botName]);
      assert.deepEqual(children.sort(), [[f.four.id, '检查员'], [f.five.id, '核对员']].sort());
      for (const task of [f.four, f.five]) {
        assert.equal(relations.get(task.id).delegatedBy.taskId, f.a[1].id);
        assert.equal(relations.get(task.id).delegatedBy.botName, '审阅员');
        assert.deepEqual(relations.get(task.id).delegatedTo, []);
      }
      assert.equal(relations.get(f.b[1].id).delegatedBy.taskId, f.second.id);
      assert.deepEqual(relations.get(f.b[1].id).delegatedTo, []);
    });
  } finally { await f.close(); }
});
