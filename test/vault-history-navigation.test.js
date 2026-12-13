'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {VaultHistoryNavigation, parseVaultLink} = require('../src/vault-history-navigation');

const ids = {threadId:'thread_' + '1'.repeat(40), messageId:'vault-history-' + '2'.repeat(40)};
function pair(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vault-routing-')));
  const entries = ['a','b'].map(vaultId => {
    const dataDir = path.join(root, vaultId, 'data');
    fs.mkdirSync(dataDir, {recursive:true, mode:0o700});
    return {vaultId, dataDir, botRef:{type:'BotInstanceRef',id:vaultId+'-bot'}};
  });
  const windows = [], navs = [], launched = [];
  entries.forEach((entry, index) => {
    const library = {list:() => entries.map(other => ({...other,current:other === entry})), resolve:input => {
      const target = entries.find(other => other.vaultId === input.vaultId);
      if (!target || input.threadId !== ids.threadId || input.messageId !== ids.messageId) throw new Error('missing');
      return target;
    }};
    navs[index] = new VaultHistoryNavigation({library, dataDir:entry.dataDir, timeout:2000,
      launch:async target => {
        launched.push(target.vaultId);
        const receiver = navs[entries.indexOf(target)];
        await receiver.start(); receiver.rendererReady();
      },
      show:payload => { windows.push({index,payload}); setImmediate(() => navs[index].finish({...payload, ok:true})); }
    });
  });
  t.after(() => { navs.forEach(nav => nav.close()); fs.rmSync(root,{recursive:true,force:true}); });
  return {navs, launched, windows};
}

test('identical synthetic hits in two vault windows dispatch to the addressed Bot and wait for its renderer', async t => {
  const {navs, windows, launched} = pair(t);
  await Promise.all(navs.map(nav => nav.start()));
  const opening = navs[0].open({...ids,vaultId:'b',query:'重复原句'});
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(windows, []);
  navs[1].rendererReady();
  assert.deepEqual(await opening, {ok:true,vaultId:'b',...ids});
  assert.equal(windows.length, 1);
  assert.equal(windows[0].index,1);
  assert.equal(windows[0].payload.botRef.id, 'b-bot');
  assert.deepEqual(launched, []);
});

test('a closed target is started once; stale IDs cannot be sent to another vault', async t => {
  const {navs, windows, launched} = pair(t);
  assert.equal((await navs[0].open({...ids,vaultId:'b'})).vaultId,'b');
  assert.deepEqual(launched, ['b']);
  await assert.rejects(navs[0].open({...ids,vaultId:'b',threadId:'thread_'+'f'.repeat(40)}));
  await assert.rejects(navs[0].open({...ids,vaultId:'../a'}));
  assert.equal(windows.length,1);
});

test('new choice supersedes a pending display and a stale renderer cannot acknowledge the new target', async t => {
  const {navs, windows} = pair(t);
  const first = navs[0].open({...ids,vaultId:'a'});
  const firstFailed = assert.rejects(first, {code:'VAULT_TARGET_CANCELLED'});
  const second = navs[0].open({...ids,vaultId:'a'});
  assert.equal(navs[0].finish({ok:true,requestId:'stale',...ids}).ok,false);
  navs[0].rendererReady();
  await firstFailed;
  assert.equal((await second).vaultId, 'a');
  assert.equal(windows.length, 1);
});

test('graph links carry only registered navigation identifiers', () => {
  const link = 'botstudio://vault/a/thread/' + ids.threadId;
  assert.deepEqual(parseVaultLink(link), {vaultId:'a',threadId:ids.threadId,messageId:null});
  assert.deepEqual(parseVaultLink(link+'?msg='+ids.messageId), {vaultId:'a', ...ids});
  for (const unsafe of [link+'?msg=missing', link+'?path=/Users/a', link+'?send=1', link+'\n', link+'#fragment']) {
    assert.equal(parseVaultLink(unsafe), null);
  }
});

test('returning from another window activates only the original search owner', async t => {
  const {navs, windows} = pair(t);
  let focused = 0;
  navs[0].focusSearch = () => { focused++; };
  await navs[1].start();
  navs[1].rendererReady();
  await navs[0].open({...ids,vaultId:'b'});
  assert.equal(windows[0].payload.canReturn,true);
  await assert.rejects(navs[1].returnToSearch('wrong-id'));
  assert.equal((await navs[1].returnToSearch(windows[0].payload.requestId)).ok,true);
  assert.equal(focused,1);
});

test('a transient Vault snapshot change revalidates the target before a single display', async t => {
  const {navs, windows} = pair(t);
  const nav = navs[0];
  const authoritative = nav.library.resolve;
  let reads = 0;
  nav.library.resolve = input => {
    if (++reads === 1) throw Object.assign(new Error('checkpoint'), {code:'UW_HISTORY_VAULT_UNAVAILABLE'});
    return authoritative(input);
  };
  nav.rendererReady();
  assert.equal((await nav.open({...ids, vaultId:'a'})).ok,true);
  assert.equal(reads,2);
  assert.equal(windows.length,1);
});
