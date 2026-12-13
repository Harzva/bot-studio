'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAgentHistoryAdapter } = require('../src/agent-history-adapter');

test('Phase 1: a 1,000-session Claude fixture indexes read-only and returns every ID exactly once', {timeout:60000}, t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'botstudio-phase1-scale-')));
  t.after(() => fs.rmSync(home,{recursive:true,force:true}));
  const project = path.join(home,'projects','owned');
  fs.mkdirSync(project,{recursive:true,mode:0o700});
  const hashes = new Map();
  for (let session = 0; session < 1000; session++) {
    const id = 'benchmark-'+String(session).padStart(4,'0');
    const file = path.join(project,id+'.jsonl');
    const data = Array.from({length:10},(_,i) => {
      const role = i%2 === 0 ? 'user' : 'assistant';
      return JSON.stringify({type:role,uuid:id+'-'+i,parentUuid:i?id+'-'+(i-1):null,sessionId:id,
        cwd:'/fixture/only',timestamp:new Date(1700000000000+session*10000+i*1000).toISOString(),
        message:{role,content:[{type:'text',text:id+' visible '+i}]}});
    }).join('\n')+'\n';
    fs.writeFileSync(file,data,{mode:0o600});
    hashes.set(file,createHash('sha256').update(data).digest('hex'));
  }
  const cold = performance.now();
  const adapter = createAgentHistoryAdapter({homes:[{path:home,runtime:'claude'}]});
  const [source] = adapter.discoverSources();
  const p = adapter.listProjects(source.id).projects;
  assert.equal(p.length,1);
  const discoveredMs = Math.round(performance.now()-cold);
  const drain = () => {
    const began = performance.now(), ids = [], timings = [];
    let cursor, page;
    do {
      const start = performance.now();
      page = adapter.listThreads(source.id,{projectId:p[0].id,limit:100,...(cursor ? {cursor} : {})});
      timings.push(Math.round(performance.now()-start));
      ids.push(...page.items.map(row=>row.id));
      cursor = page.nextCursor;
      assert.ok(timings.length<=12);
    } while(cursor);
    assert.equal(ids.length,1000);
    assert.equal(new Set(ids).size,1000);
    return { ids,timings,totalMs:Math.round(performance.now()-began) };
  };
  const first = drain(), second = drain();
  assert.deepEqual(first.ids,second.ids);
  const sample = adapter.readThread(source.id,first.ids[0],{limit:20});
  assert.equal(sample.items.length,10);
  assert.ok(sample.readOnly);
  for (const [file,expected] of hashes) {
    assert.equal(createHash('sha256').update(fs.readFileSync(file)).digest('hex'),expected);
  }
  const mb = bytes => Math.round(bytes/1024/1024);
  console.log('PHASE1_SCALE',JSON.stringify({machine:os.arch(),node:process.version,sessions:1000,events:10000,discoveredMs,
    firstPagesMs:first.timings,firstTotalMs:first.totalMs,repeatedPagesMs:second.timings,repeatedTotalMs:second.totalMs,
    processPeakRssMiB:Math.round(process.resourceUsage().maxRSS/1024),endRssMiB:mb(process.memoryUsage().rss)}));
});
