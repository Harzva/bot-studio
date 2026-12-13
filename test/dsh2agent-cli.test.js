'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CliBridge } = require('../src/cli-bridge');

const executable = path.resolve(__dirname, '../bin/openbot');
const botId = 'fixture_dsh';
const ref = 'a'.repeat(64);

function cli(args, input) {
  return new Promise(resolve => {
    const child = execFile(process.execPath, [executable, ...args], { timeout: 5000 }, (error, stdout, stderr) => {
      resolve({ code: error?.code ?? 0, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

test('isolated CLI reads the owner workbench, submits once, and queries the original ID', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh2agent-cli-'));
  const calls = [];
  const options = ['--home', directory, '--json'];
  const request = { requestId: randomUUID(), botId, workbenchRevision: ref,
    panelId: 'fixture/notes', actionId: 'record', arguments: { text: 'fixture' } };
  const service = new CliBridge({ home: directory, getState: () => ({ bots: [] }), config: {},
    workbench: {
      providers: () => [{ botId, name: 'Fixture DSH' }],
      list: id => ({ botId: id, revision: ref, panels: [] }),
      invoke: payload => { calls.push(payload); return { ...payload, status: 'accepted' }; },
      status: id => ({ requestId: id, status: 'completed', result: { text: 'fixture' } }),
    } });
  t.after(async () => { await service.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await service.start();
  const doctor = await cli([...options, 'workbench', 'doctor']);
  assert.equal(doctor.code, 0, doctor.stderr);
  assert.deepEqual(JSON.parse(doctor.stdout), { ok: true, home: directory, providers: [{ botId, name: 'Fixture DSH' }] });
  const catalog = await cli(['workbench', 'list', botId, ...options]);
  assert.equal(catalog.code, 0, catalog.stderr);
  assert.equal(JSON.parse(catalog.stdout).workbench.revision, ref);
  const invocation = await cli([...options, 'workbench', 'invoke', '--stdin'], JSON.stringify(request));
  assert.equal(invocation.code, 0, invocation.stderr);
  assert.equal(JSON.parse(invocation.stdout).receipt.status, 'accepted');
  const final = await cli([...options, 'workbench', 'status', request.requestId]);
  assert.equal(final.code, 0, final.stderr);
  assert.equal(JSON.parse(final.stdout).receipt.requestId, request.requestId);
  assert.equal(JSON.parse(final.stdout).receipt.status, 'completed');
  assert.deepEqual(calls, [request]);
  for (const args of [
    ['workbench', 'invoke'], ['workbench', 'doctor', '--stdin'], ['workbench', 'list', '../escape'],
  ]) assert.equal((await cli([...options, ...args])).code, 2);
  const invalid = await cli([...options, 'workbench', 'invoke', '--stdin'], JSON.stringify({ ...request, approved: true }));
  assert.equal(invalid.code, 2);
  assert.deepEqual(calls, [request]);
});

test('offline doctor reports bridge unavailability without a successful catalog', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh2agent-offline-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const result = await cli(['workbench', 'doctor', '--json', '--home', directory]);
  assert.equal(result.code, 4);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /CLI 桥/);
});
