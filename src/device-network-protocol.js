'use strict';
const crypto = require('node:crypto');
const MAX_BYTES = 4 * 1024 * 1024;
const fail = (suffix, status = 400) => Object.assign(new Error('HT_NETWORK_' + suffix), {code:'HT_NETWORK_' + suffix, status});
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const account = principal => digest([principal.issuer, principal.id]);
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(value);
function credential(value) {
  if (!identifier(value?.deviceId) || typeof value.secret !== 'string' || !/^[a-f0-9]{64}$/.test(value.secret)) throw fail('DEVICE_REQUIRED',403);
}
function operation(value) {
  if (!value || !['GET','POST'].includes(value.method) || typeof value.path !== 'string' || value.path.length > 1024) throw fail('OPERATION_FORBIDDEN',403);
  // Exact Node execution API only. No arbitrary URL, encoded separator, filesystem,
  // vault, integration credential, or general HTTP forwarding endpoint.
  const u = new URL(value.path, 'http://node.invalid');
  if (u.origin !== 'http://node.invalid' || value.path !== u.pathname + u.search || /[%\\#]/.test(value.path)) throw fail('OPERATION_FORBIDDEN',403);
  const id = '[A-Za-z0-9_-]{1,128}';
  const get = new RegExp('^/api/v1/execution/(?:describe|tasks|events|audit|screens|tasks/' + id + '|delegated-read/[a-f0-9]{64})$');
  const post = new RegExp('^/api/v1/execution/(?:session/(?:open|heartbeat|close)|group-chat/(?:turn|cancel)|delegated-read|tasks|tasks/' + id + '/(?:cancel|artifacts/' + id + ')|approvals|screens/' + id + '/(?:status|capture|control|input|open|close|launch|permission|files|file-read|file-write|browser-state|browser-command|browser-upload|browser-download))$');
  if (!(value.method === 'GET' ? get : post).test(u.pathname)) throw fail('OPERATION_FORBIDDEN',403);
  const allowedQuery = u.pathname.endsWith('/events') ? ['after'] : u.pathname.endsWith('/audit') ? ['botId','limit'] : [];
  if ([...u.searchParams.keys()].some(k => !allowedQuery.includes(k)) || value.method === 'GET' && value.body !== undefined) throw fail('OPERATION_FORBIDDEN',403);
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_BYTES) throw fail('BODY_TOO_LARGE',413);
  return {method:value.method,path:value.path,...(value.body === undefined ? {} : {body:value.body})};
}
module.exports = {MAX_BYTES,fail,digest,account,identifier,credential,operation};
