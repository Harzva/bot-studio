import { mkdir, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { betterAuth } from 'better-auth';
import { emailOTP, bearer } from 'better-auth/plugins';
import { validateSSOProviders } from './sso-config.mjs';
import { createSSOProviders } from './sso-provider.mjs';
import { createSSOBridge } from './sso-bridge.mjs';

/** Identity-only authority. Business data and membership belong to separate services. */
export async function createIdentityService({ dir, baseURL, secret, sendOTP, trustedOrigins = [], ssoProviders = [], ssoOptions = {} }) {
  const url = new URL(baseURL);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !['https:', 'http:'].includes(url.protocol)) throw new Error('Identity baseURL must be an origin');
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Non-loopback identity requires HTTPS');
  }
  if (typeof secret !== 'string' || secret.length < 32) throw new Error('A private secret of at least 32 characters is required');
  if (typeof sendOTP !== 'function') throw new Error('A configured OTP delivery adapter is required');
  if (typeof dir !== 'string' || !dir) throw new Error('An identity-only data directory is required');
  const configs = validateSSOProviders(ssoProviders);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const dbPath = join(dir, 'identity.sqlite');
  const db = new DatabaseSync(dbPath);
  await chmod(dbPath, 0o600);
  db.exec('PRAGMA journal_mode = DELETE; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  try {
    const issuer = url.origin;
    const deliveryRequests = new AsyncLocalStorage();
    const auth = betterAuth({
      appName: 'OpenBot Team Identity', baseURL: issuer, basePath: '/api/auth', secret,
      database: db,
      trustedOrigins,
      // No cache can preserve a revoked session or stale verification state.
      session: { cookieCache: { enabled: false }, expiresIn: 60 * 60 * 24 * 7 },
      emailAndPassword: { enabled: false },
      account: { accountLinking: { enabled: true, requireLocalEmailVerified: true, allowDifferentEmails: false, trustedProviders: [] } },
      // SSO proves identity only; provider API/refresh credentials are unnecessary.
      databaseHooks: { account: Object.fromEntries(['create','update'].map(operation => [operation, {
        before: async data => ({ data: { ...data, accessToken: null, refreshToken: null, idToken: null,
          accessTokenExpiresAt: null, refreshTokenExpiresAt: null } }),
      }])) },
      verification: { storeInDatabase: true },
      advanced: { ipAddress: { ipAddressHeaders: [] }, database: { transaction: true } },
      // No forwarded headers are trusted. Until an authenticated proxy adapter exists,
      // Better Auth uses a persistent shared per-path bucket (small-team service).
      rateLimit: {
        enabled: true, storage: 'database', window: 60, max: 120,
        customRules: {
          '/get-session': { window: 60, max: 600 },
          '/email-otp/send-verification-otp': { window: 60, max: 10 },
          '/sign-in/email-otp': { window: 60, max: 20 },
        },
      },
      logger: { disabled: true },
      plugins: [
        emailOTP({
          storeOTP: 'hashed', otpLength: 6, expiresIn: 300, allowedAttempts: 3,
          rateLimit: { window: 60, max: 10 },
          sendVerificationOTP: async ({ email, otp, type }) => {
            try { await sendOTP({ email, otp, type }); }
            catch {
              const request = deliveryRequests.getStore();
              if (request) request.failed = true;
              // Better Auth 1.7.12 swallows this rejection in runInBackgroundOrAwait.
              // The checked HTTP boundary below independently observes the failure.
              throw Object.assign(new Error('OTP delivery unavailable'), { code: 'HT_MAIL_UNAVAILABLE' });
            }
          },
        }),
        bearer({ requireSignature: true }),
      ],
    });
    // Public context API delegates to the installed version's getMigrations(options).
    await (await auth.$context).runMigrations();
    const verify = async headers => {
      const session = await auth.api.getSession({ headers: new Headers(headers), query: { disableCookieCache: true } });
      if (session?.user?.emailVerified !== true || !session.session?.id) return null;
      return Object.freeze({ issuer, id: session.user.id, email: session.user.email,
        name: session.user.name, sessionId: session.session.id, emailVerified: true });
    };
    const sso = createSSOBridge({ issuer, configs, auth, verify,
      providers: createSSOProviders(configs, ssoOptions),
      // No secondary storage or cookie cache is configured. These synchronous
      // updates are atomic with one-use flow consumption and close/revocation.
      revokeSession: id => db.prepare('DELETE FROM session WHERE id = ?').run(id),
      stageSession: (id, expiresAt) => db.prepare('UPDATE session SET expiresAt = ? WHERE id = ?').run(new Date(expiresAt).toISOString(), id),
      activateSession: id => db.prepare('UPDATE session SET expiresAt = ? WHERE id = ?').run(new Date(Date.now() + 7 * 86400000).toISOString(), id),
      now: ssoOptions.now, ttlMs: ssoOptions.ttlMs,
    });
    const checkedHandler = request => deliveryRequests.run({ failed: false }, async () => {
      const state = deliveryRequests.getStore();
      const response = await sso.handle(request) || await auth.handler(request);
      if (!state.failed) return response;
      // Never forward success/cookies/provider output after a failed send.
      return Response.json({ ok: false, code: 'HT_MAIL_UNAVAILABLE', error: 'HT_MAIL_UNAVAILABLE' }, {
        status: 503, headers: { 'cache-control': 'no-store' },
      });
    });
    return {
      auth: { ...auth, handler: checkedHandler },
      handler: checkedHandler,
      verify,
      close() { sso.close(); db.close(); },
    };
  } catch (error) { db.close(); throw error; }
}
