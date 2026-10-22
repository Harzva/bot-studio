'use strict';

// stdio MCP transport only. Tool execution and authorization live in the host.
// Do not write diagnostics, paths, or environment values to stdout/stderr.
const net = require('node:net');
const MAX_REQUEST = 256 * 1024, MAX_RESPONSE = 8 * 1024 * 1024, MAX_BUFFER = MAX_RESPONSE * 2;
const endpoint = process.env.OPENBOT_COMPUTER_BRIDGE_ENDPOINT;
const key = process.env.OPENBOT_COMPUTER_BRIDGE_KEY;
delete process.env.OPENBOT_COMPUTER_BRIDGE_ENDPOINT;
delete process.env.OPENBOT_COMPUTER_BRIDGE_KEY;
if (!endpoint || !/^[a-f0-9]{64}$/.test(key || '')) process.exit(1);
let stopped = false, ready = false, input = Buffer.alloc(0), output = Buffer.alloc(0), queuedBytes = 0;
const queued = [];
const socket = net.createConnection(endpoint);
function finish(code) {
  if (stopped) return;
  stopped = true;
  socket.destroy(); process.stdin.pause(); process.stdin.destroy();
  process.exitCode = code;
  // Exit naturally after already-written protocol output has flushed.
  process.stdout.end();
}
function send(request) {
  const line = JSON.stringify({ key, request }) + '\n';
  if (!ready) {
    queuedBytes += Buffer.byteLength(line);
    if (queuedBytes > MAX_REQUEST * 2) return finish(1);
    queued.push(line); return;
  }
  if (socket.writableLength + Buffer.byteLength(line) > MAX_REQUEST * 2) return finish(1);
  if (!socket.write(line)) process.stdin.pause();
}
socket.on('connect', () => { ready = true; for (const line of queued) socket.write(line); queued.length = 0; queuedBytes = 0; });
socket.on('drain', () => { if (!stopped) process.stdin.resume(); });
socket.on('error', () => finish(1));
socket.on('end', () => finish(0));
socket.on('close', () => finish(0));
socket.on('data', chunk => {
  output = Buffer.concat([output, chunk]);
  let newline;
  while ((newline = output.indexOf(10)) !== -1) {
    if (newline > MAX_RESPONSE || process.stdout.writableLength + newline > MAX_BUFFER) return finish(1);
    const line = output.subarray(0, newline + 1); output = output.subarray(newline + 1);
    try {
      const message = JSON.parse(line.toString('utf8'));
      if (!message || message.jsonrpc !== '2.0' || !Object.prototype.hasOwnProperty.call(message, 'id')) return finish(1);
    } catch (_) { return finish(1); }
    if (!process.stdout.write(line)) socket.pause();
  }
  if (output.length > MAX_RESPONSE) finish(1);
});
process.stdout.on('drain', () => { if (!stopped) socket.resume(); });
process.stdout.on('error', () => finish(1));
process.stdin.on('error', () => finish(1));
process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk]);
  let newline;
  while ((newline = input.indexOf(10)) !== -1) {
    if (newline > MAX_REQUEST) return finish(1);
    const line = input.subarray(0, newline).toString('utf8'); input = input.subarray(newline + 1);
    if (!line.trim()) continue;
    try { send(JSON.parse(line)); } catch (_) {
      if (process.stdout.writableLength > MAX_BUFFER) return finish(1);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
    }
    if (stopped) return;
  }
  if (input.length > MAX_REQUEST) finish(1);
});
process.stdin.on('end', () => finish(0));
process.on('SIGTERM', () => finish(0));
process.on('SIGINT', () => finish(0));
