'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runToolLoop, summarizeCall } = require('../src/tools');

test('host approval independently carries exact coding targets/commands and denial preserves redacted audit without execution', async () => {
  const file_path = 'a-long-authorized-directory/'.repeat(4) + 'target  with spaces\nand a newline.txt';
  const content = 'PRIVATE-WRITE-CONTENT\n不应进入审计正文🙂\n';
  const command = 'printf  "%s\\n"  "keep double spaces"\n  /bin/cat  "./target  with spaces.txt"\nprintf "%s" "exact end"';
  const description = 'MODEL DESCRIPTION THAT MUST NOT REPLACE THE COMMAND';
  const calls = [
    { id: 'write', type: 'function', function: { name: 'harness_write', arguments: JSON.stringify({ file_path, content }) } },
    { id: 'bash', type: 'function', function: { name: 'harness_bash', arguments: JSON.stringify({ command, description }) } }
  ];
  const approvals = [], events = [];
  let modelCalls = 0, executed = 0;
  // No renderer or showToolDetails setting participates in this host policy.
  const result = await runToolLoop({ allowedTools: ['harness_write', 'harness_bash'],
    messages: [{ role: 'user', content: 'Review the two controlled fixture operations' }],
    deps: { harnessInvoke: () => { executed++; throw new Error('A denied operation must never execute'); } },
    approve: request => { approvals.push(request); return false; },
    onEvent: event => events.push(event),
    callModel: async () => modelCalls++ === 0 ? { tool_calls: calls } : { content: 'Denied operations stopped' }
  });
  assert.equal(approvals.length, 2);
  assert.equal(executed, 0);
  assert.deepEqual(result.calls.map(row => row.code), ['DENIED', 'DENIED']);
  const write = approvals[0], bash = approvals[1];
  assert.equal(write.name, 'harness_write');
  assert.ok(write.summary.includes(file_path), 'The full target, including spaces/newline, must be visible without expanded details');
  assert.ok(write.summary.includes(String(Buffer.byteLength(content, 'utf8'))));
  assert.equal(write.summary.includes(content), false);
  assert.equal(write.args.content, content, 'The exact reviewable request remains intact for approval');
  assert.ok(summarizeCall('harness_read', { file_path }).includes(file_path));
  assert.equal(bash.name, 'harness_bash');
  assert.ok(bash.summary.endsWith(command), 'No whitespace, line or command truncation is allowed in the approval contract');
  assert.equal(bash.args.command, command);
  assert.equal(bash.summary.includes(description), false);
  for (const wording of ['本机', '当前用户', '工作目录不是沙箱', '其他路径和网络']) assert.ok(bash.summary.includes(wording));
  assert.equal(Object.hasOwn(bash, 'showToolDetails'), false);
  const audit = JSON.stringify({ calls: result.calls, events });
  assert.equal(audit.includes('PRIVATE-WRITE-CONTENT'), false);
  assert.equal(audit.includes('不应进入审计正文'), false);
  assert.ok(result.calls[0].args.content.includes('内容未保存'));
  assert.ok(events.find(event => event.type === 'call' && event.name === 'harness_write').args.content.includes('内容未保存'));
});
