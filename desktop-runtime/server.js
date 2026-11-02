'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { DesktopRuntime } = require('./runtime');
const { LinuxDesktop } = require('./linux-desktop');
const { fail } = require('./protocol');
const MAX_BODY = 1500000;

function readBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('桌面请求过大'), { code: 'DESKTOP_REQUEST_TOO_LARGE' }));
        request.resume();
      } else chunks.push(chunk);
    });
    request.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (_) { reject(Object.assign(new Error('桌面请求必须为 JSON'), { code: 'BAD_DESKTOP_REQUEST' })); }
    });
    request.on('error', reject);
    request.on('aborted', () => reject(Object.assign(new Error('桌面请求已断开'), { code: 'ABORTED' })));
  });
}
function createDesktopServer({ runtime, socketPath }) {
  if (!runtime || typeof socketPath !== 'string' || !path.isAbsolute(socketPath) ||
      Buffer.byteLength(socketPath) > 100) fail('桌面必须使用绝对 Unix socket 路径');
  const handlers = new Set();
  let stopping = false;
  let stopPromise;
  const server = http.createServer((request, response) => {
    const handler = (async () => {
      try {
        if (stopping) fail('桌面运行时正在关闭', 'DESKTOP_CLOSING');
        if (request.method === 'GET' && request.url === '/health') return runtime.health();
        if (request.method !== 'POST') fail('桌面接口不存在', 'NOT_FOUND');
        const routes = {
          '/open': body => runtime.open(body),
          '/capture': body => runtime.capture(body),
          '/act': body => runtime.mutate(body, 'act'),
          '/launch': body => runtime.mutate(body, 'launch'),
          '/reset-input': body => runtime.reset(body),
          '/invalidate': body => runtime.reset(body),
          '/close': body => runtime.close(body),
          '/files': body => runtime.files(body),
          '/file/read': body => runtime.read(body),
          '/file/write': body => runtime.mutate(body, 'write')
        };
        if (!Object.hasOwn(routes, request.url)) fail('桌面接口不存在', 'NOT_FOUND');
        const body = await readBody(request);
        if (stopping) fail('桌面运行时正在关闭', 'DESKTOP_CLOSING');
        return await routes[request.url](body);
      } catch (error) {
        return { ...runtime.health(), ok: false, code: error.code || 'DESKTOP_OPERATION_FAILED',
          message: error.message || '桌面操作失败', actionOutcome: 'not-applied', actionApplied: false };
      }
    })();
    handlers.add(handler);
    handler.then(value => {
      if (!response.destroyed) {
        response.writeHead(value.ok === false ? value.code === 'NOT_FOUND' ? 404 : 409 : 200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store', 'x-content-type-options': 'nosniff'
        });
        response.end(JSON.stringify(value));
      }
    }).finally(() => handlers.delete(handler));
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 1000;
  return {
    runtime, server, socketPath,
    async listen() {
      const dir = path.dirname(socketPath);
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== dir ||
          (stat.mode & 0o007) !== 0) fail('桌面 socket 目录必须为私有真实目录', 'BAD_DESKTOP_SOCKET');
      // Do not unlink an existing endpoint, even when it appears stale. The
      // operator must first establish that its previous owner has stopped.
      if (fs.existsSync(socketPath)) fail('桌面 socket 已存在，不能替换在用运行时', 'DESKTOP_SOCKET_EXISTS');
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, () => {
          server.removeListener('error', reject);
          fs.chmodSync(socketPath, 0o600);
          resolve();
        });
      });
      return runtime.health();
    },
    stop() {
      if (stopPromise) return stopPromise;
      stopping = true;
      stopPromise = (async () => {
        const closing = new Promise(resolve => server.close(resolve));
        try { await runtime.shutdown(); }
        finally {
          server.closeAllConnections();
          await Promise.allSettled([...handlers]);
          server.closeIdleConnections();
          await closing;
        }
      })();
      return stopPromise;
    }
  };
}

if (require.main === module) {
  const botId = process.env.OPENBOT_DESKTOP_BOT_ID;
  const socketPath = process.env.OPENBOT_DESKTOP_SOCKET || '/run/openbot-desktop/control.sock';
  const runtime = new DesktopRuntime({ botId, backend: new LinuxDesktop() });
  const app = createDesktopServer({ runtime, socketPath });
  app.listen().then(() => {
    process.stdout.write(JSON.stringify({ event: 'desktop-runtime-listening', protocol: 1, botId, runtimeId: runtime.runtimeId }) + '\n');
  }).catch(error => {
    process.stderr.write(JSON.stringify({ event: 'desktop-runtime-failed', code: error.code || 'START_FAILED', message: error.message }) + '\n');
    process.exitCode = 1;
  });
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    app.stop().then(() => { process.exitCode = 0; }).catch(() => { process.exitCode = 1; });
  });
}
module.exports = { createDesktopServer, readBody };
