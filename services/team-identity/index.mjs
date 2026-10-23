import { mkdir, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { betterAuth } from 'better-auth';
import { emailOTP, bearer, username } from 'better-auth/plugins';
import { validateSSOProviders } from './sso-config.mjs';
import { createSSOProviders } from './sso-provider.mjs';
import { createSSOBridge } from './sso-bridge.mjs';
import { createEmployeeAccounts, internalEmail, readEmployeeBody } from './employees.mjs';

/** Identity-only authority. Business data and membership belong to separate services. */
export async function createIdentityService({ dir, baseURL, secret, sendOTP, emailEnabled = true, trustedOrigins = [], ssoProviders = [], ssoOptions = {} }) {
  const url = new URL(baseURL);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !['https:', 'http:'].includes(url.protocol)) throw new Error('Identity baseURL must be an origin');
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Non-loopback identity requires HTTPS');
  }
  if (typeof secret !== 'string' || secret.length < 32) throw new Error('A private secret of at least 32 characters is required');
  if (typeof emailEnabled !== 'boolean' || emailEnabled && typeof sendOTP !== 'function') throw new Error('A configured OTP delivery adapter is required unless email is explicitly disabled');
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
    let employees;
    const auth = betterAuth({
      appName: 'OpenBot Team Identity', baseURL: issuer, basePath: '/api/auth', secret,
      database: db,
      trustedOrigins,
      // No cache can preserve a revoked session or stale verification state.
      session: { cookieCache: { enabled: false }, expiresIn: 60 * 60 * 24 * 7 },
      emailAndPassword: { enabled: true, autoSignIn: false, requireEmailVerification: false, minPasswordLength: 12, maxPasswordLength: 128 },
      user: { additionalFields: {
        accountType: { type: 'string', required: true, defaultValue: 'email', input: false },
        isAccountAdmin: { type: 'boolean', required: true, defaultValue: false, input: false },
        mustChangePassword: { type: 'boolean', required: true, defaultValue: false, input: false },
        passwordResetExpiresAt: { type: 'number', required: true, defaultValue: 0, input: false, returned: false },
      } },
      account: { accountLinking: { enabled: true, requireLocalEmailVerified: true, allowDifferentEmails: false, trustedProviders: [] } },
      // SSO proves identity only; provider API/refresh credentials are unnecessary.
      databaseHooks: { user: { update: { before: async data => employees?.beforeUserUpdate(data) || { data } } }, session: { create: { before: async session => employees?.sessionAllowed(session.userId) ? { data: session } : false } }, account: Object.fromEntries(['create','update'].map(operation => [operation, {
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
          // Reachable only inside the employee wrapper, whose persistent global
          // and per-username buckets also cover successful credential rotation.
          '/sign-in/username': false,
          '/get-session': { window: 60, max: 600 },
          '/email-otp/send-verification-otp': { window: 60, max: 10 },
          '/sign-in/email-otp': { window: 60, max: 20 },
        },
      },
      logger: { disabled: true },
      plugins: [
        username({ minUsernameLength: 1, maxUsernameLength: 64, usernameValidator: value => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value) }),
        emailOTP({
          storeOTP: 'hashed', otpLength: 6, expiresIn: 300, allowedAttempts: 3,
          rateLimit: { window: 60, max: 10 },
          changeEmail: { enabled: true, verifyCurrentEmail: false },
          sendVerificationOTP: async ({ email, otp, type }) => {
            try { if (!emailEnabled || internalEmail(email)) throw new Error('Mail unavailable'); await sendOTP({ email, otp, type }); }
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
    employees = createEmployeeAccounts({ auth, db, issuer, emailEnabled });
    const verify = async headers => {
      const session = await employees.session(headers);
      if (!session) return null;
      return Object.freeze({ issuer, id: session.user.id, email: session.user.email,
        name: session.user.name, sessionId: session.session.id, emailVerified: session.user.emailVerified,
        accountType: session.user.accountType, employeeNumber: session.user.employeeNumber,
        isAccountAdmin: session.user.isAccountAdmin, mustChangePassword: session.user.mustChangePassword });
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
      let response = await sso.handle(request) || await employees.handle(request);
      if (!response) {
        const path = new URL(request.url).pathname;
        const deny = (code, status) => Response.json({ ok: false, code, error: code }, { status, headers: { 'cache-control': 'no-store' } });
        const otpPaths = ['/api/auth/email-otp/send-verification-otp', '/api/auth/sign-in/email-otp'];
        if (path === '/api/auth/get-session' && request.method === 'GET') {
          response = Response.json(await employees.session(request.headers, { allowPending: true }), { headers: { 'cache-control': 'no-store' } });
        } else if (otpPaths.includes(path)) {
          if (!emailEnabled) response = deny('HT_MAIL_UNAVAILABLE', 503);
          else {
            try {
              // The only public self-registration proves a real email before any password is set.
              const input = await readEmployeeBody(request.clone());
              if (typeof input.email !== 'string' || input.email.length > 254 || internalEmail(input.email) ||
                  (path.endsWith('send-verification-otp') && input.type !== 'sign-in') ||
                  Object.keys(input).some(key => !(path.endsWith('send-verification-otp') ? ['email', 'type'] : ['email', 'otp', 'name']).includes(key))) throw Error();
              response = await auth.handler(request);
            } catch { response = deny('HT_EMPLOYEE_INVALID_INPUT', 400); }
          }
        } else if (['/api/auth/sign-out', '/api/auth/revoke-session', '/api/auth/revoke-sessions', '/api/auth/revoke-other-sessions'].includes(path)) response = await employees.runExclusive(() => auth.handler(request));
        else if (path === '/api/auth/list-sessions') response = await auth.handler(request);
        else response = deny('HT_AUTH_ROUTE_DISABLED', 403);
      }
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
      bootstrapAdmin: input => employees.bootstrapAdmin(input),
      // Local server operator only: this helper has no HTTP route.
      recoverAdmin: input => employees.recoverAdmin(input),
      close() { employees.close(); sso.close(); db.close(); },
    };
  } catch (error) { db.close(); throw error; }
}
