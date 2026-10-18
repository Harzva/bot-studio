#!/usr/bin/env node
/**
 * 本地假 Telegram Bot API，用于验证长轮询链路（不联网、不打扰真实 bot）
 *
 * 模块用法：
 *   const { start } = require('./fake-telegram');
 *   const tg = await start(0);           // 随机端口
 *   tg.push({ update_id:1, message:{...} })
 *   tg.sent                              // 收到的 sendMessage 记录
 *   await tg.close();
 *
 * 命令行用法（给 smoke-app 用）：
 *   node test/fake-telegram.js 8798 [--auto "第一条消息"]
 */
'use strict';

const http = require('http');

function start(port, opts) {
  const o = opts || {};
  const state = {
    updates: [],
    calls: [],
    sent: [],
    actions: [],
    invalidTokens: o.invalidTokens || ['bad', '0:bad']
  };

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const m = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(req.url || '');
      if (!m) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{"ok":false,"description":"Not Found"}');
        return;
      }
      const token = m[1];
      const method = m[2];
      let params = {};
      try { params = body ? JSON.parse(body) : {}; } catch (e) {}
      state.calls.push({ method, token, params });

      if (state.invalidTokens.indexOf(token) >= 0) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }));
        return;
      }

      const ok = (result) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      };

      if (method === 'getMe') {
        ok({ id: 777000111, is_bot: true, first_name: 'Grok Test', username: 'grok_test_bot' });
        return;
      }
      if (method === 'getUpdates') {
        const offset = Number(params.offset || 0);
        const limit = Number(params.limit || 100);
        const out = state.updates.filter((u) => u.update_id >= offset).slice(0, limit);
        state.updates = state.updates.filter((u) => u.update_id >= offset + out.length);
        // 模拟长轮询的节奏，避免客户端空转打满 CPU
        setTimeout(() => ok(out), o.pollDelay == null ? 25 : o.pollDelay);
        return;
      }
      if (method === 'sendMessage') {
        const rec = { chatId: params.chat_id, text: params.text };
        state.sent.push(rec);
        if (o.log) console.log('SEND ' + params.chat_id + ' ' + String(params.text || '').replace(/\n/g, '\\n'));
        ok({ message_id: state.sent.length, chat: { id: params.chat_id }, text: params.text });
        return;
      }
      if (method === 'sendChatAction') {
        state.actions.push(params);
        ok(true);
        return;
      }
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: unknown method ' + method }));
    });
  });

  return new Promise((resolve) => {
    server.listen(port || 0, '127.0.0.1', () => {
      const p = server.address().port;
      resolve({
        port: p,
        url: 'http://127.0.0.1:' + p,
        push(update) { state.updates.push(update); },
        get calls() { return state.calls; },
        get sent() { return state.sent; },
        get actions() { return state.actions; },
        countOf(method) { return state.calls.filter((c) => c.method === method).length; },
        close() { return new Promise((r) => server.close(() => r())); }
      });
    });
  });
}

module.exports = { start };

/* ---------------- CLI：给 smoke-app.sh 用 ---------------- */
if (require.main === module) {
  const port = Number(process.argv[2] || 8798);
  const idx = process.argv.indexOf('--auto');
  const text = idx > 0 ? process.argv[idx + 1] : '在 Telegram 里发来的第一条消息';
  start(port, { log: true }).then((tg) => {
    console.log('READY ' + tg.port);
    // 客户端第一次来拿更新时投递一条，模拟「有人给 bot 发了消息」
    let served = false;
    const timer = setInterval(() => {
      if (served) return;
      if (tg.countOf('getUpdates') > 0) {
        served = true;
        tg.push({
          update_id: 1,
          message: {
            message_id: 1,
            from: { id: 4242, is_bot: false, first_name: 'Smoke', username: 'smoke_user' },
            chat: { id: 4242, type: 'private', first_name: 'Smoke', username: 'smoke_user' },
            date: Math.floor(Date.now() / 1000),
            text
          }
        });
      }
    }, 40);
    process.on('SIGTERM', () => { clearInterval(timer); process.exit(0); });
  });
}
