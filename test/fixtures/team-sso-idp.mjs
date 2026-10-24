import { createServer } from 'node:http';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

export const sha256 = value => createHash('sha256').update(value).digest('base64url');
export const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64url');

/** Real, deliberately small OIDC server. All endpoints and redirects stay on literal loopback. */
export async function createTestIdP(t) {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const wrongKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...keys.publicKey.export({ format: 'jwk' }), kid: 'fixture-key', alg: 'RS256', use: 'sig' };
  const requests = [], codes = new Map();
  const behavior = { claims: {}, token: {}, signing: 'valid' };
  let origin;
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, origin);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = new URLSearchParams(Buffer.concat(chunks).toString());
      requests.push({ path: url.pathname, query: new URLSearchParams(url.search), body, headers: req.headers });
      if (url.pathname === '/.well-known/openid-configuration') {
        behavior.discoveryStarted?.resolve();
        if (behavior.discoveryGate) await behavior.discoveryGate.promise;
        return json(res, 200, {
          issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
          jwks_uri: `${origin}/jwks`, userinfo_endpoint: `${origin}/userinfo`,
          response_types_supported: ['code'], subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'], code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
          ...behavior.discovery,
        });
      }
      if (url.pathname === '/jwks') return json(res, 200, { keys: [jwk] });
      if (url.pathname === '/authorize') {
        const q = url.searchParams, callback = new URL(q.get('redirect_uri'));
        if (callback.protocol !== 'http:' || callback.hostname !== '127.0.0.1' || callback.pathname !== '/api/auth/callback/company' ||
            q.get('response_type') !== 'code' || q.get('client_id') !== 'openbot-test' ||
            !q.get('state') || !q.get('nonce') || q.get('code_challenge_method') !== 'S256' ||
            !/^[A-Za-z0-9_-]{43}$/.test(q.get('code_challenge') || '')) {
          return json(res, 400, { error: 'invalid_authorization_request' });
        }
        const code = randomBytes(24).toString('base64url');
        codes.set(code, { redirectUri: callback.href, challenge: q.get('code_challenge'), nonce: q.get('nonce') });
        callback.searchParams.set('code', code);
        callback.searchParams.set('state', q.get('state'));
        callback.searchParams.set('iss', origin);
        res.writeHead(302, { location: callback.href });
        return res.end();
      }
      if (url.pathname === '/token') {
        const grant = codes.get(body.get('code'));
        codes.delete(body.get('code')); // Authorization codes are one use, even on failure.
        const basic = `Basic ${Buffer.from('openbot-test:test-secret').toString('base64')}`;
        const clientOK = req.headers.authorization === basic ||
          (body.get('client_id') === 'openbot-test' && body.get('client_secret') === 'test-secret');
        if (req.method !== 'POST' || !grant || !clientOK || body.get('grant_type') !== 'authorization_code' ||
            body.get('redirect_uri') !== grant.redirectUri || sha256(body.get('code_verifier') || '') !== grant.challenge) {
          return json(res, 400, { error: 'invalid_grant' });
        }
        behavior.tokenStarted?.resolve();
        if (behavior.tokenGate) await behavior.tokenGate.promise;
        const now = Math.floor(Date.now() / 1000);
        const claims = { iss: origin, aud: 'openbot-test', sub: 'fixture-alice', iat: now, exp: now + 300,
          nonce: grant.nonce, email: 'alice@example.test', email_verified: true, name: 'Alice Company', ...behavior.claims };
        for (const key of behavior.omitClaims || []) delete claims[key];
        const header = { alg: behavior.signing === 'unsigned' ? 'none' : 'RS256', kid: 'fixture-key', typ: 'JWT' };
        const input = `${encoded(header)}.${encoded(claims)}`;
        const signature = behavior.signing === 'unsigned' ? '' : sign('RSA-SHA256', Buffer.from(input),
          behavior.signing === 'wrong-key' ? wrongKeys.privateKey : keys.privateKey).toString('base64url');
        const tokens = { access_token: 'fixture-access-token-private', token_type: 'Bearer', expires_in: 300,
          id_token: `${input}.${signature}`, ...behavior.token };
        for (const key of behavior.omitTokens || []) delete tokens[key];
        return json(res, 200, tokens);
      }
      if (url.pathname === '/userinfo') return json(res, 200, { sub: 'fixture-alice', email: 'alice@example.test', email_verified: true });
      json(res, 404, { error: 'not_found' });
    } catch {
      json(res, 500, { error: 'fixture_failure' });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    behavior.discoveryGate?.resolve(); behavior.tokenGate?.resolve();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { origin, requests, behavior };
}

/** A browser cookie jar whose values are scoped to the identity origin in the tests. */
export class CookieJar {
  #cookies = new Map();
  absorb(response) {
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';', 1)[0], at = pair.indexOf('=');
      const name = pair.slice(0, at), value = pair.slice(at + 1);
      if (!value || /max-age=0(?:;|$)/i.test(cookie)) this.#cookies.delete(name);
      else this.#cookies.set(name, value);
    }
  }
  get header() { return [...this.#cookies].map(([name, value]) => `${name}=${value}`).join('; '); }
}
