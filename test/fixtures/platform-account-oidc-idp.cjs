'use strict';

const http = require('node:http');
const {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} = require('node:crypto');

const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64url');

async function createPlatformOidcFixture(t, options = {}) {
  const clientId = options.clientId || 'openbot-account';
  const clientSecret = options.clientSecret || 'fixture-secret';
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const wrong = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...keys.publicKey.export({ format: 'jwk' }), kid: 'fixture-key', alg: 'RS256', use: 'sig' };
  const requests = [];
  const codes = new Map();
  let origin;
  const behavior = {
    claims: {},
    signing: 'valid',
    omitClaims: [],
    tokenDelay: 0,
  };
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, origin);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = new URLSearchParams(Buffer.concat(chunks).toString());
      requests.push({ method: req.method, path: url.pathname, query: new URLSearchParams(url.search), body, headers: req.headers });
      if (url.pathname === '/.well-known/openid-configuration') {
        return json(res, 200, {
          issuer: origin,
          authorization_endpoint: origin + '/authorize',
          token_endpoint: origin + '/token',
          jwks_uri: origin + '/jwks',
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
        });
      }
      if (url.pathname === '/jwks') return json(res, 200, { keys: [jwk] });
      if (url.pathname === '/authorize') {
        const query = url.searchParams;
        const callback = new URL(query.get('redirect_uri'));
        if (query.get('response_type') !== 'code' || query.get('client_id') !== clientId ||
            query.get('code_challenge_method') !== 'S256' ||
            !/^[A-Za-z0-9_-]{43}$/.test(query.get('state') || '') ||
            !/^[A-Za-z0-9_-]{43}$/.test(query.get('nonce') || '') ||
            !/^[A-Za-z0-9_-]{43}$/.test(query.get('code_challenge') || '')) {
          return json(res, 400, { error: 'invalid_authorization_request' });
        }
        const code = randomBytes(24).toString('base64url');
        codes.set(code, {
          redirectURI: callback.href,
          challenge: query.get('code_challenge'),
          nonce: query.get('nonce'),
        });
        callback.searchParams.set('code', code);
        callback.searchParams.set('state', query.get('state'));
        res.writeHead(302, { location: callback.href });
        return res.end();
      }
      if (url.pathname === '/token') {
        if (behavior.tokenDelay) await new Promise(resolve => setTimeout(resolve, behavior.tokenDelay));
        const grant = codes.get(body.get('code'));
        codes.delete(body.get('code'));
        const basic = 'Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64');
        const clientOK = req.headers.authorization === basic ||
          body.get('client_id') === clientId && body.get('client_secret') === clientSecret;
        if (req.method !== 'POST' || !grant || !clientOK || body.get('grant_type') !== 'authorization_code' ||
            body.get('redirect_uri') !== grant.redirectURI ||
            createHash('sha256').update(body.get('code_verifier') || '').digest('base64url') !== grant.challenge) {
          return json(res, 400, { error: 'invalid_grant' });
        }
        const now = Math.floor(Date.now() / 1000);
        const claims = {
          iss: origin,
          aud: clientId,
          sub: 'fixture-subject',
          iat: now,
          exp: now + 300,
          nonce: grant.nonce,
          preferred_username: 'fixture-user',
          email: 'fixture@example.test',
          email_verified: true,
          name: 'Fixture User',
          ...behavior.claims,
        };
        for (const key of behavior.omitClaims) delete claims[key];
        const header = { alg: behavior.signing === 'unsigned' ? 'none' : 'RS256', kid: 'fixture-key', typ: 'JWT' };
        const input = encoded(header) + '.' + encoded(claims);
        const signature = behavior.signing === 'unsigned' ? ''
          : sign('RSA-SHA256', Buffer.from(input), behavior.signing === 'wrong-key' ? wrong.privateKey : keys.privateKey).toString('base64url');
        return json(res, 200, {
          access_token: 'fixture-access-token',
          token_type: 'Bearer',
          expires_in: 300,
          id_token: input + '.' + signature,
        });
      }
      return json(res, 404, { error: 'not_found' });
    } catch {
      return json(res, 500, { error: 'fixture_failure' });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { origin, requests, behavior };
}

module.exports = { createPlatformOidcFixture };
