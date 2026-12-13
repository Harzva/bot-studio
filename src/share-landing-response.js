'use strict';

const { createHash } = require('node:crypto');

function cspHash(value) {
  return `'sha256-${createHash('sha256').update(value).digest('base64')}'`;
}

function createShareLandingHandler({ markup, script, css, connectSameOrigin = false }) {
  const connectPolicy = connectSameOrigin ? "connect-src 'self'; " : '';
  const contentPolicy = `default-src 'none'; script-src ${cspHash(script)}; style-src ${cspHash(css)}; ${connectPolicy}frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(markup),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': contentPolicy,
    Connection: 'close',
  };
  return function serveShareLanding(req, res) {
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : markup);
  };
}

module.exports = { createShareLandingHandler };
