#!/usr/bin/env node
/**
 * 本地假模型服务器（OpenAI 兼容），用于端到端验证：
 *   node test/fake-server.js 8799
 *
 * 只做三件事：/v1/models 返回模型列表、/v1/chat/completions 返回 SSE 流、
 * 把收到的请求体打到 stdout（REQ 行），方便断言"四层上下文真的发出去了"。
 *
 * 也可以当模块用（单元测试）：const { start } = require('./fake-server')
 */
'use strict';

const http = require('http');

const STREAM_PIECES = ['这是本地', '假服务器返回', '的流式回复', '：人设、记忆、摘要都收到了。'];
const ONCE_REPLY = '（摘要）用户在推进 GROK BOT 的模型接入。';
const CHAT_REPLY = '假模型回复：这条来自渠道的对话我也收到了，人设与记忆都在。';
const EYES_REPLY = '（看一眼）屏幕上是一个演示页面，标题写着「虚拟屏幕演示页」，中间有一个按钮写着「我是页面上的按钮」。';

// 虚拟屏幕用的演示页：够简单，好断言（标题、按钮点击后改字）
const DEMO_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>虚拟屏幕演示页</title>
<style>body{font-family:-apple-system,sans-serif;margin:0;padding:48px;background:#f6f7f9;color:#111}
h1{font-size:30px;margin:0 0 12px}p{color:#555;line-height:1.7}
button{margin-top:18px;font-size:17px;padding:12px 22px;border-radius:8px;border:1px solid #ccc;background:#fff;cursor:pointer}
#o{margin-top:16px;font-size:16px;color:#1a73e8}</style></head>
<body><h1>虚拟屏幕演示页</h1>
<p>这个页面由本地假服务器提供，用来验证 bot 能不能开网页、点按钮、截图。</p>
<button id="b" onclick="document.getElementById('o').textContent='按钮已被点击'">我是页面上的按钮</button>
<div id="o">还没点</div></body></html>`;

function create(body, opts) {
  const o = opts || {};
  const requests = [];

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      // 虚拟屏幕的演示页（顺带给"点按钮"留了个可断言的状态变化）
      if (req.url.indexOf('/demo') === 0) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(DEMO_HTML);
        return;
      }
      if (req.url.indexOf('/models') >= 0) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'grok-4' }, { id: 'grok-3-mini' }] }));
        return;
      }
      if (req.url.indexOf('/chat/completions') >= 0) {
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch (e) {}
        requests.push(parsed);
        if (o.log) console.log('REQ ' + JSON.stringify(parsed));

        if (parsed && parsed.stream === false) {
          // 非流式：摘要 / 渠道一轮回复 / 看一眼（带图像）
          const isSummary = (parsed.messages || []).some(
            (m) => m.role === 'system' && /压缩/.test(String(m.content || ''))
          );
          const hasImage = JSON.stringify(parsed.messages || []).indexOf('image_url') >= 0;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            model: parsed.model,
            choices: [{ message: { content: hasImage ? EYES_REPLY : (isSummary ? ONCE_REPLY : CHAT_REPLY) } }],
            usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 }
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        let i = 0;
        const timer = setInterval(() => {
          if (i < STREAM_PIECES.length) {
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: STREAM_PIECES[i] } }] }) + '\n\n');
            i++;
          } else {
            res.write('data: ' + JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 200, completion_tokens: 121, total_tokens: 321 } }) + '\n\n');
            res.write('data: [DONE]\n\n');
            res.end();
            clearInterval(timer);
          }
        }, 40);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"error":"not found"}');
    });
  });

  return new Promise((resolve) => {
    server.listen(body || 0, '127.0.0.1', () => {
      const p = server.address().port;
      resolve({
        port: p,
        url: 'http://127.0.0.1:' + p,
        requests,
        close() { return new Promise((r) => server.close(() => r())); }
      });
    });
  });
}

module.exports = { create, STREAM_PIECES, ONCE_REPLY, CHAT_REPLY, EYES_REPLY };

if (require.main === module) {
  const port = Number(process.argv[2] || 8799);
  create(port, { log: true }).then((s) => {
    console.log('READY ' + s.port + ' ' + STREAM_PIECES.join('').length);
  });
}
