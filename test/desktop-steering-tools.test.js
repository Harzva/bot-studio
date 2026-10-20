'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DesktopSteering } = require('../src/desktop-steering');
const { runToolLoop } = require('../src/tools');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const call = name => ({ content: '', tool_calls: [{ id: 'owned_call', type: 'function', function: { name, arguments: name === 'bots_create' ? '{"name":"Owned"}' : '{}' } }] });

for (const boundary of ['tool', 'beforeModel', 'model', 'approval']) {
  test('steering drains actual non-cooperative ' + boundary + ' promise before the replacement starts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-steer-policy-'));
    const entered = deferred(), released = deferred();
    const coordinator = new DesktopSteering({ dir });
    let newStarts = 0, writes = 0;
    const hold = async () => { entered.resolve(); await released.promise; };
    try {
      await coordinator.ready();
      const first = await coordinator.start({ botId: 'worker', streamId: 'old', sourceMessageId: 'msg_old' }, async turn => {
        let replies = 0;
        return runToolLoop({ messages: [{ role: 'user', content: 'Owned fixture' }], signal: turn.signal,
          trackDependency: turn.trackDependency,
          beforeModel: boundary === 'beforeModel' ? hold : undefined,
          callModel: async () => {
            if (boundary === 'model') { await hold(); return { content: 'Late model result' }; }
            return replies++ === 0 ? call(boundary === 'approval' ? 'bots_create' : 'bots_list') : { content: 'Done' };
          },
          approve: async () => { if (boundary === 'approval') await hold(); return true; },
          deps: { listBots: async () => { if (boundary === 'tool') await hold(); return []; },
            createBot: async () => { writes++; return { id: 'new_bot' }; } }
        });
      });
      await entered.promise;
      const next = await coordinator.steer({ botId: 'worker', streamId: 'new', expectedStreamId: 'old', requestId: 'req_new', sourceMessageId: 'msg_new' }, async () => { newStarts++; });
      await tick();
      assert.equal(newStarts, 0, 'policy abort is not proof that its dependency exited');
      released.resolve();
      await Promise.all([first.completion, next.completion]);
      assert.equal(newStarts, 1);
      assert.equal(writes, 0, 'late approval cannot authorize an old action');
    } finally { released.resolve(); await coordinator.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
}
