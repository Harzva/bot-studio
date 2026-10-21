'use strict';
const https = require('node:https');

// Fixed public sources only. No redirects, cookies or inherited authorization.
function publicFetch(url, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.username || target.password || target.search || target.hash ||
        !['dshmarket.com', 'registry.npmjs.org', 'harzva.github.io'].includes(target.hostname)) {
      reject(new Error('市场地址不在已配置的来源内')); return;
    }
    const request = https.get(target, { signal, family: 4, headers: { accept: 'application/json, application/octet-stream' } }, response => {
      const chunks = []; let length = 0;
      response.on('data', data => {
        length += data.length;
        if (length > 64 * 1024 * 1024) { response.destroy(new Error('市场响应过大')); return; }
        chunks.push(data);
      });
      response.on('error', reject);
      response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: response.headers })));
    });
    request.setTimeout(30000, () => request.destroy(new Error('市场连接超时，请稍后重试')));
    request.on('error', reject);
  });
}
module.exports = { publicFetch };
