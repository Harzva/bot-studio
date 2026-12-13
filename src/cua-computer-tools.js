'use strict';
const fail = () => { throw Object.assign(new Error('Invalid Cua computer arguments'), { code: 'CUA_INVALID_ARGS' }); };
const OPS = ['status', 'list', 'observe', 'activate', 'click', 'type', 'key', 'scroll', 'release'];
const ID = /^[a-f0-9]{32}$/;
const INPUT = ['click', 'type', 'key', 'scroll'];
function validateCuaComputerArgs(args) {
  if (!args || ![Object.prototype, null].includes(Object.getPrototypeOf(args)) || Reflect.ownKeys(args).some(k => typeof k !== 'string') || Object.values(Object.getOwnPropertyDescriptors(args)).some(d => !Object.hasOwn(d, 'value'))) fail();
  args = Object.assign(Object.create(null), args);
  if (!Object.hasOwn(args, 'operation')) fail();
  const op = args.operation;
  if (!OPS.includes(op)) fail();
  const fields = ['operation', ...(op === 'list' ? ['query'] : []), ...(['observe', 'activate', ...INPUT].includes(op) ? ['targetId'] : []), ...(INPUT.includes(op) ? ['observationId'] : []), ...(INPUT.includes(op) ? ['x', 'y'] : []), ...(['type', 'key'].includes(op) ? ['deliveryMode'] : []), ...(['type', 'key', 'scroll', 'click'].includes(op) ? ['elementToken'] : []), ...(op === 'type' ? ['text'] : []), ...(op === 'key' ? ['key', 'modifiers'] : []), ...(op === 'scroll' ? ['direction', 'amount'] : [])];
  if (Object.keys(args).some(k => !fields.includes(k))) fail();
  for (const k of ['targetId', 'observationId']) if (fields.includes(k) && (typeof args[k] !== 'string' || !ID.test(args[k]))) fail();
  const validText = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\0') && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(v);
  for (const [k, max] of [['query', 256], ['text', 4096], ['key', 100]]) if ((k === 'text' && op === 'type' || k === 'key' && op === 'key' || Object.hasOwn(args, k)) && !validText(args[k], max)) fail();
  if (Object.hasOwn(args, 'modifiers')) {
    const m = args.modifiers;
    if (!Array.isArray(m) || Object.getPrototypeOf(m) !== Array.prototype || m.length > 4 ||
        Reflect.ownKeys(m).some(k => typeof k !== 'string' || k !== 'length' && !/^(0|[1-3])$/.test(k)) ||
        Object.values(Object.getOwnPropertyDescriptors(m)).some(d => !Object.hasOwn(d, 'value'))) fail();
    for (let i = 0; i < m.length; i++) if (!Object.hasOwn(m, i) || !['cmd', 'ctrl', 'alt', 'shift'].includes(m[i])) fail();
    if (new Set(m).size !== m.length) fail();
    args.modifiers = Object.freeze([...m]);
  }
  if (Object.hasOwn(args, 'elementToken') && (typeof args.elementToken !== 'string' || !/^s[0-9a-f]{8}:[0-9]+$/.test(args.elementToken))) fail();
  if (Object.hasOwn(args, 'deliveryMode') && (args.elementToken || !['background', 'foreground'].includes(args.deliveryMode))) fail();
  if (INPUT.includes(op)) {
    if (args.elementToken && (Object.hasOwn(args, 'x') || Object.hasOwn(args, 'y'))) fail();
    if (!args.elementToken) for (const k of ['x', 'y']) if (typeof args[k] !== 'number' || !Number.isFinite(args[k]) || args[k] < 0 || args[k] > 32768) fail();
  }
  if (op === 'scroll' && (!['up', 'down', 'left', 'right'].includes(args.direction) || Object.hasOwn(args, 'amount') && (!Number.isInteger(args.amount) || args.amount < 1 || args.amount > 10))) fail();
  return Object.freeze({ ...args });
}
const CUA_COMPUTER_PARAMS = { type: 'object', additionalProperties: false, required: ['operation'], properties: {
  operation: { type: 'string', enum: OPS }, targetId: { type: 'string', minLength: 32, maxLength: 32 }, observationId: { type: 'string', minLength: 32, maxLength: 32 }, query: { type: 'string', maxLength: 256 },
  elementToken: { type: 'string', description: 'Exact official element token from the latest observation; use this OR screenshot x/y, never both.' }, deliveryMode: { type: 'string', enum: ['background', 'foreground'], description: 'Pixel type/key only. Default background; foreground explicitly allows native window activation and pixel focus. Never automatically escalated.' }, x: { type: 'number', minimum: 0 }, y: { type: 'number', minimum: 0 }, text: { type: 'string', maxLength: 4096 }, key: { type: 'string', maxLength: 100 }, modifiers: { type: 'array', maxItems: 4, items: { type: 'string', enum: ['cmd', 'ctrl', 'alt', 'shift'] }, description: 'Key operation only; unique modifiers. Example: key:"a", modifiers:["cmd"].' }, direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, amount: { type: 'integer', minimum: 1, maximum: 10 }
} };
function createCuaComputerTool() {
  return { name: 'cua_computer', title: '操作 Cua 应用窗口', desc: 'Official Cua OS windows. List to obtain a host targetId; observe before each action. Input consumes a one-use observationId and needs approval. Prefer actual AX tokens when available; no-AX type/key use x/y from a fresh screenshot. Pixel keyboard performs native focus+input as one call, with host screenshot recheck; its capture ID is not atomically consumed by native keyboard. Key example: key:"a", modifiers:["cmd"]. Coordinates are exact returned screenshot pixels. No desktop, browser CDP, clipboard, arbitrary PID or session access. Results require observation; never automatically retry uncertain actions.', params: CUA_COMPUTER_PARAMS, risk: 'confirm', delegatedSettings: true,
    run(args, deps, context) { const clean = validateCuaComputerArgs(args); if (typeof deps.cuaComputerInvoke !== 'function') throw Object.assign(new Error('Cua unavailable'), { code: 'CUA_UNAVAILABLE' }); return deps.cuaComputerInvoke(clean, context); } };
}
module.exports = { createCuaComputerTool, validateCuaComputerArgs, CUA_COMPUTER_PARAMS };
