'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const {
  MAX_GOAL_WORKFLOW_PACKAGE_BYTES,
  makeGoalWorkflowPackage,
} = require('../src/project-goal-workflow-package');

const cli = path.resolve(__dirname, '../bin/openbot');
const absentProfile = path.join(os.tmpdir(), 'no-openbot-' + randomUUID());

function workflow(args, input) {
  return spawnSync(process.execPath, [cli, 'workflow', ...args], {
    env: { ...process.env, OPENBOT_USER_DATA: absentProfile },
    input,
    encoding: 'utf8',
    timeout: 5000,
  });
}

test('exports and imports the same workflow JSON with the desktop bridge unavailable', () => {
  const exported = workflow(['export', '--json']);
  assert.equal(exported.status, 0, exported.stderr);
  assert.equal(exported.stderr, '');
  assert.deepEqual(JSON.parse(exported.stdout), makeGoalWorkflowPackage());

  const imported = workflow(['import', '--stdin'], exported.stdout);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stderr, '');
  assert.equal(imported.stdout, exported.stdout);
});

test('refuses malformed packages and unsupported options before consulting the bridge', () => {
  for (const [args, input] of [
    [['run'], undefined],
    [['export', '--workspace', '/tmp'], undefined],
    [['import'], '{}'],
    [['import', '--stdin'], Buffer.alloc(MAX_GOAL_WORKFLOW_PACKAGE_BYTES + 1, 0x20)],
    [['import', '--stdin'], Buffer.from([0x22, 0xff, 0x22])],
    [['import', '--stdin'], JSON.stringify({ ...makeGoalWorkflowPackage(), command: 'node' })],
  ]) {
    const run = workflow(args, input);
    assert.equal(run.status, 2, run.stderr);
    assert.equal(run.stdout, '');
    assert.doesNotMatch(run.stderr, /桌面端没有正在运行的 CLI 桥/);
  }
});
