'use strict';

const OPERATIONS = Object.freeze(['status', 'install', 'enable', 'disable', 'configure', 'list', 'open', 'read', 'claim', 'write', 'resize', 'close']);
const GLOBAL_WRITES = new Set(['install', 'enable', 'disable', 'configure']);
const READS = new Set(['status', 'list', 'read']);
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
function parse(input) {
  if (!input || Object.keys(input).some(key => !['operation', 'json'].includes(key)) || !OPERATIONS.includes(input.operation) ||
      input.json !== undefined && (typeof input.json !== 'string' || Buffer.byteLength(input.json) > 65536)) fail('TERMINAL_INVALID', '终端操作或参数无效。');
  let args; try { args = JSON.parse(input.json || '{}'); } catch { fail('TERMINAL_INVALID', '终端参数必须是 JSON 对象。'); }
  if (!args || Array.isArray(args) || typeof args !== 'object' || Object.keys(args).some(key => ['botId', 'cwd', 'scope', '__proto__', 'constructor', 'prototype'].includes(key))) {
    fail('TERMINAL_SCOPE', '终端身份和工作目录由宿主绑定，不能通过参数指定。');
  }
  return args;
}
function createSuperterminalTools({ RISK, failure }) {
  return [{ name: 'terminal_manage', title: '管理超级终端', risk: RISK.confirm, delegatedSettings: true,
    desc: 'DSH SuperTerminal 插件。先 status 查看安装状态、设置版本与可用终端 Agent。install/enable/disable/configure 仅主BOT可调用；configure使用expectedRevision和rows/cols/defaultLauncher。所有BOT可在自己的本机个人工作目录list/open/read/claim/write/resize/close，不能指定其他BOT或cwd。open参数requestId、launcher、rows、cols；claim参数terminalId、viewerId；write参数terminalId、lease、sequence、data（命令提交需末尾换行）；read参数terminalId、offset，按nextOffset续读，gap时从baseOffset重读；resize用terminalId、lease、rows、cols；close用terminalId、lease。先claim再write，沿用nextSequence，交付不确定时不得自动重发。所有变更经宿主批准。设置只影响新终端；读输出仅是终端证据，不是任务成功证明。',
    params: { type: 'object', properties: { operation: { type: 'string', enum: OPERATIONS }, json: { type: 'string', maxLength: 65536, description: '该操作参数的JSON对象文本，省略为{}。' } }, required: ['operation'], additionalProperties: false },
    run: (args, deps, context) => {
      if (typeof deps.terminalInvoke !== 'function') throw failure('当前宿主未接通超级终端。', 'TERMINAL_UNAVAILABLE');
      return deps.terminalInvoke(args, context);
    }
  }];
}

// Binding is supplied only by the desktop host. No actor, workspace or approval
// authority can be selected through the model's JSON payload.
function createSuperterminalDependency({ host, scope, isPrimary, guard, approve, signal, changed = () => {} }) {
  return async (input, context = {}) => {
    const args = parse(input), operation = input.operation;
    const currentSignal = context.signal && signal ? AbortSignal.any([context.signal, signal]) : context.signal || signal;
    const check = () => { currentSignal?.throwIfAborted(); guard(); if (GLOBAL_WRITES.has(operation) && !isPrimary()) fail('TERMINAL_FORBIDDEN', '只有主 BOT 可以修改全局终端插件设置。'); };
    check();
    // Resolve before approval, then again before effects; a stale identity or
    // remote/group request cannot borrow a personal desktop directory.
    const bound = scope();
    if (!READS.has(operation)) {
      if (typeof approve !== 'function') fail('TERMINAL_APPROVAL_REQUIRED', '缺少终端操作授权通道。');
      const result = await approve({ id: context.callId, name: 'terminal_manage', title: '超级终端 · ' + operation,
        risk: RISK_FOR_OPERATION(operation), desc: '将对当前 BOT 的本机终端执行此操作。',
        summary: '超级终端 · ' + operation, args: { operation, ...args }, signal: currentSignal });
      check();
      if (result !== true && result?.ok !== true) fail('TERMINAL_APPROVAL_DENIED', '终端操作未获批准。');
    }
    check();
    const now = scope();
    if (bound.botId !== now.botId || bound.cwd !== now.cwd) fail('TERMINAL_SCOPE_CHANGED', '终端工作空间已变化，请重新发起操作。');
    const service = host();
    let result;
    if (['status', 'install', 'enable', 'disable'].includes(operation)) {
      if (Object.keys(args).length) fail('TERMINAL_INVALID', '此操作不接受额外参数。');
      result = await service[operation](operation === 'enable' ? { signal: currentSignal, guard: check } : undefined);
    } else if (operation === 'configure') result = await service.configure(args);
    else result = await service.invoke(now, operation, args, { signal: currentSignal, guard: check });
    if (!READS.has(operation)) changed();
    check();
    // Leave space for the common tool envelope. Never skip unread output when
    // reducing a raw PTY chunk for model feedback.
    if (operation === 'read' && typeof result.data === 'string') {
      let data = result.data;
      while (JSON.stringify(data).length > 2200) data = data.slice(0, Math.floor(data.length * 0.8));
      if (/[\uD800-\uDBFF]$/.test(data)) data = data.slice(0, -1);
      result = { ...result, data, nextOffset: result.gap ? result.nextOffset : args.offset + data.length,
        truncated: data.length < result.data.length };
    }
    return result;
  };
}
function RISK_FOR_OPERATION(operation) { return ['write', 'open'].includes(operation) ? 'danger' : 'confirm'; }
module.exports = { OPERATIONS, createSuperterminalTools, createSuperterminalDependency };
