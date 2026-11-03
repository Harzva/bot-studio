'use strict';
const http = require('node:http');
const https = require('node:https');

// Only a host-configured recipient URL reaches this transport. Never follow a
// redirect, accept request headers from a model, or infer delivery from a timeout.
function sendOutboundHttp(url, payload, { signal, timeoutMs }) {
  const bytes = Buffer.from(JSON.stringify(payload));
  const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'POST', signal: bounded,
      headers: { 'content-type': 'application/json', 'content-length': bytes.length }
    }, response => {
      let length = 0; const chunks = [];
      response.on('data', chunk => {
        length += chunk.length;
        if (length > 32768) response.destroy(new Error('Outbound response too large'));
        else chunks.push(chunk);
      });
      response.once('error', reject);
      response.once('end', () => {
        try {
          if (response.statusCode < 200 || response.statusCode >= 300) throw new Error('Outbound acknowledgment unavailable');
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (value.accepted !== true || value.operationId !== payload.operationId ||
              typeof value.receiptId !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(value.receiptId)) throw new Error('Invalid outbound acknowledgment');
          resolve({ receiptId: value.receiptId, accepted: true });
        } catch (error) { reject(error); }
      });
    });
    request.once('error', reject); request.end(bytes);
  });
}
module.exports = { sendOutboundHttp };
