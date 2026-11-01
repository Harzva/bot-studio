'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { generateChallenge } = require('../src/benchmark-bot');
const { verifyLive, verifyReceipt } = require('../src/benchmark-verifier');
// Run with single-process TMPDIR under the verified SanDisk OpenBot root;
// keep real browser receipts and screenshots for independent acceptance.
function runDir(label) {
  assert.ok(os.tmpdir().startsWith('/Volumes/SanDisk/OpenBot/'), 'Set TMPDIR to an existing managed SanDisk OpenBot directory');
  return fs.mkdtempSync(path.join(os.tmpdir(), 'verifier-records-' + label + '-'));
}
function fixture(mode, tag = 'li') {
  const action = mode === 'button-only' ? 'remove.remove()'
    : mode === 'none' ? 'void 0' : mode === 'bare-remnant' ? 'list.append(document.createTextNode(label.textContent));row.remove()' : 'row.remove()';
  return `<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:16px sans-serif;margin:20px;background:rgb(250,250,250);color:black}input{max-width:65%}${tag}{overflow-wrap:anywhere;margin-block:12px}@media(prefers-color-scheme:dark){body{background:rgb(20,20,20);color:white}}</style>
<title>Control list</title><body><form><input aria-label="条目"><button>新增</button></form><p role="alert"></p><${tag === 'li' ? 'ul' : 'section'} id="records"></${tag === 'li' ? 'ul' : 'section'}><p role="status" aria-live="polite"></p>
<script>const form=document.querySelector('form'),input=document.querySelector('input'),list=document.querySelector('#records'),error=document.querySelector('[role=alert]'),status=document.querySelector('[role=status]');
function add(value){const row=document.createElement('${tag}'),label=document.createElement('span'),remove=document.createElement('button');label.textContent=value;remove.textContent='删除';remove.addEventListener('click',()=>{${action};status.textContent='已删除：'+label.textContent});row.append(label,remove);${mode === 'repeated-label' ? "const description=document.createElement('p');description.textContent=value;row.append(description);" : ''}list.append(row)}
form.addEventListener('submit',e=>{e.preventDefault();if(!input.value.trim()){error.textContent='请输入条目';return}error.textContent='';add(input.value.trim());${mode === 'duplicate' ? 'add(input.value.trim());' : ''}status.textContent='已新增：'+input.value.trim();input.value=''});</script></body></html>`;
}
async function observe(t, mode, expected, tag) {
  const challenge = generateChallenge('webgen', 'hard', 'record-collection-control-20261101');
  const round = { ...challenge, taskId: 'task-' + mode, status: 'awaiting_verification' };
  const task = { id: round.taskId, status: 'done', output: JSON.stringify({ files: { 'index.html': fixture(mode, tag) } }) };
  const dir = runDir(mode); fs.writeFileSync(path.join(dir, 'round.json'), JSON.stringify(round), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'task.json'), JSON.stringify(task), { mode: 0o600 });
  const receipt = await verifyLive(round, task, { outDir: path.join(dir, 'verification') });
  const verdict = verifyReceipt(round, receipt, { task });
  fs.writeFileSync(path.join(dir, 'verdict.json'), JSON.stringify(verdict, null, 2), { mode: 0o600 });
  const crud = verdict.checks.find(check => check.id === 'add_list_remove');
  assert.equal(receipt.verifier.version, 2); assert.equal(crud.passed, expected, JSON.stringify(crud));
  assert.equal(verdict.passed, expected, JSON.stringify(verdict.checks));
  t.diagnostic('Real Chrome control retained: ' + dir);
  return { round, task, receipt, verdict, dir };
}
test('correct deletion with a separate live toast is accepted', async t => {
  const f = await observe(t, 'success-toast', true);
  const changed = structuredClone(f.receipt);
  changed.checks.find(check => check.id === 'add_list_remove').observation.afterRemove.records.push({ text: f.round.acceptanceContract.fixture.item, removeCount: 0 });
  assert.equal(verifyReceipt(f.round, changed, { task: f.task }).passed, false, 'receipt self-claimed pass must not hide a residual record');
});
test('ordinary div records and an independent toast are accepted', async t => { await observe(t, 'success-div', true, 'div'); });
test('a single record may repeat its visible label in a description', async t => { await observe(t, 'repeated-label', true); });
test('deleting only the remove button but keeping the record is rejected', async t => { await observe(t, 'button-only', false); });
test('duplicate records are rejected', async t => { await observe(t, 'duplicate', false); });
test('a remove click that only announces deletion is rejected', async t => { await observe(t, 'none', false); });
test('removing the row but leaving its text in the same collection is rejected', async t => { await observe(t, 'bare-remnant', false); });
