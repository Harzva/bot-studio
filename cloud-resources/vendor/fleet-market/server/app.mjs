// HTTP 应用：路由 + 会话 + CSRF + 表单处理。渲染在 views.mjs，目录在 catalogue.mjs。
//
// 这个文件里每个 POST 都会真的改变状态（建账号、开会话、记账、改口令），
// 每个 GET 都会真的返回一份东西（页面、logo 的 SVG、签名过的 JSON）。
// 「假链接」在这个结构里没有生存空间：<a> 全部指向这里注册过的 GET 路由，
// 而表单 action 全部是 POST 路由 —— 测试会沿着页面上的链接爬一遍来证明这一点。
import { checkPasswordPolicy, createLimiter, describePasswordProblems, describeRetry, digestToken, hashPassword, normalizeEmail, parseCookies, serializeCookie, tokensMatch, verifyPassword, wastePasswordTime } from './auth.mjs';
import { CSS, accountPage, appPage, connectionsPage, errorPage, loginPage, marketPage, registerPage, unavailablePage } from './views.mjs';
import { runProbe } from './connections.mjs';
import { createOAuthTokenCache } from './oauth-tokens.mjs';
import { sanitizeDesktopRecord } from './store.mjs';
import { compare } from '../src/semver.mjs';

const COOKIE = 'obm_session';
const MAX_BODY = 8 * 1024;
// 超过 8KB 就拒；但**不立刻断开连接** —— 断开会让客户端只看到「网络错误」，
// 而这里要说的恰恰是「你的表单太大了」。所以先把剩下的内容读掉再回 413。
// 唯一例外是有人在灌几百 KB：那种情况下继续读等于帮他把带宽花掉，直接断。
const MAX_DRAIN = MAX_BODY * 32;
const FORM_TYPE = 'application/x-www-form-urlencoded';

const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer'
};

function send(res, status, headers, body) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

function html(res, status, body, extra = {}) {
  send(res, status, {
    'content-type': 'text/html; charset=utf-8',
    // 页面里带着 CSRF 令牌与会话状态，任何中间缓存都不许存。
    'cache-control': 'no-store',
    ...extra
  }, body);
}

function json(res, status, value, extra = {}) {
  send(res, status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra }, JSON.stringify(value, null, 2));
}

function redirect(res, location, extra = {}) {
  res.writeHead(303, { ...SECURITY_HEADERS, location, 'cache-control': 'no-store', ...extra });
  res.end();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== FORM_TYPE) {
      reject(Object.assign(new Error('unsupported-media-type'), { status: 415 }));
      req.resume();
      return;
    }
    const chunks = [];
    let size = 0;
    let rejected = false;
    req.on('data', (chunk) => {
      if (rejected) return; // 已经在读了，丢掉就好
      size += chunk.length;
      if (size > MAX_BODY) {
        rejected = true;
        chunks.length = 0;
        reject(Object.assign(new Error('body-too-large'), { status: 413 }));
        // 继续把请求读完（req.resume），这样 413 能真的送到客户端；
        // 灌得太多就不再奉陪，直接断。
        if (size > MAX_DRAIN) req.destroy();
        else req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const params = new URLSearchParams(text);
      const out = Object.create(null);
      for (const [key, value] of params) {
        if (key in out) continue; // 同名只取第一个：多份同名参数是攻击面，不是功能
        out[key] = value;
      }
      resolve(out);
    });
    req.on('error', reject);
  });
}

/** 只允许站内跳转。`//evil.com` 与 `/\evil.com` 都算站外（浏览器会把反斜杠规范成斜杠）。 */
function safeNext(value) {
  if (typeof value !== 'string' || value === '') return '/';
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/';
  return value;
}

function clientIp(req) {
  // 不读 x-forwarded-for：这个服务默认只听回环、前面没有代理，
  // 信一个客户端自己能写的头，限流就等于可以自己解除。
  return req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : 'unknown';
}

export function createApp({
  root, store, sessions, catalogue, now = () => Date.now(),
  secureCookies = false, log = null,
  loginMax = 5, loginWindowMs = 15 * 60 * 1000,
  registerMax = 8, registerWindowMs = 60 * 60 * 1000,
  // 探针要发真实网络请求。测试里注入一个假的 fetch，就不必去连 api.notion.com；
  // 生产里不传，走全局 fetch。
  probeFetch = null,
  // 只有桌面宿主可以注入此适配器。宿主必须另设窗口 capability 闸门；
  // 网页登录与 CSRF 不能把任意本地访客变成桌面资料的拥有者。
  desktop = null
}) {
  if (desktop && ['install', 'upgrade', 'rollback'].some((name) => typeof desktop[name] !== 'function')) {
    throw new TypeError('desktop adapter requires install, upgrade and rollback');
  }
  const desktopMode = Boolean(desktop);
  const oauthTokens = createOAuthTokenCache({ now });
  const loginLimiter = createLimiter({ max: loginMax, windowMs: loginWindowMs, now });
  const ipLimiter = createLimiter({ max: loginMax * 4, windowMs: loginWindowMs, now });
  const registerLimiter = createLimiter({ max: registerMax, windowMs: registerWindowMs, now });
  const stats = { requests: 0, logins: 0, loginFailures: 0, installs: 0, registers: 0, errors: 0 };

  function currentSession(req) {
    const cookies = parseCookies(req.headers.cookie || '');
    const token = cookies[COOKIE];
    if (!token) return null;
    const session = sessions.resolve(token);
    if (!session) return null;
    const account = store.get(session.accountId);
    if (!account) {
      // 账号没了（库被改过）而会话还在：把这条会话作废，别让一个不存在的身份继续访问。
      sessions.revoke(token);
      return null;
    }
    return { account, session, token };
  }

  const viewAccount = (session, account) => ({
    id: account.id, email: account.email, displayName: account.displayName,
    createdAt: account.createdAt, csrf: session.csrf
  });

  function sessionCookie(token, expiresAt) {
    return serializeCookie(COOKIE, token, {
      // 过期时间从会话本身算，不从「现在 + TTL」算：两者在慢请求里会差出一个请求的时长。
      maxAge: Math.max(0, Math.floor((expiresAt - now()) / 1000)),
      httpOnly: true, sameSite: 'Lax', secure: secureCookies
    });
  }

  function clearCookie() {
    return serializeCookie(COOKIE, '', { maxAge: 0, httpOnly: true, sameSite: 'Lax', secure: secureCookies });
  }

  async function guarded(req, res, handler) {
    stats.requests++;
    const started = now();
    try {
      await handler();
    } catch (error) {
      stats.errors++;
      const status = error && error.status ? error.status : 500;
      if (status >= 500 && log) log(`! ${req.method} ${req.url} → ${status} ${error && error.message}`);
      if (!res.headersSent) {
        if (status === 413) html(res, 413, errorPage({ status, title: '请求太大', detail: '表单内容超过 8KB' }));
        else if (status === 415) html(res, 415, errorPage({ status, title: '请求格式不对', detail: '这个服务只接受普通表单提交' }));
        else html(res, status, errorPage({ status, title: '出错了', detail: error && error.message ? String(error.message) : '' }));
      }
    } finally {
      if (log) log(`${req.method} ${String(req.url).split('?')[0]} ${res.statusCode} ${now() - started}ms`);
    }
  }

  /** CSRF：表单里的 _csrf 必须等于这条会话的令牌。没有会话就没有这条路由（先登录）。 */
  function csrfOk(session, body) {
    return tokensMatch(body._csrf || '', session.csrf);
  }

  async function route(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const path = url.pathname;
    const method = String(req.method || 'GET').toUpperCase();
    const who = currentSession(req);

    // ---------- 静态 ----------
    if (method === 'GET' && path === '/static/app.css') {
      return send(res, 200, {
        'content-type': 'text/css; charset=utf-8',
        'cache-control': 'public, max-age=300'
      }, CSS);
    }

    // ---------- 健康检查（机器读的，不需要登录） ----------
    if (method === 'GET' && path === '/healthz') {
      const snap = await catalogue.snapshot();
      return json(res, snap.ok ? 200 : 503, {
        ok: snap.ok,
        uptimeMs: Math.round(process.uptime() * 1000),
        accounts: store.size,
        sessions: sessions.count(),
        catalogue: snap.ok
          ? { entries: snap.entries.length, installable: snap.installable, problems: snap.problems.length, age: now() - snap.at }
          : { error: snap.code, detail: snap.detail },
        stats
      });
    }

    // ---------- logo：目录里的一段 SVG，按条目 id 的后半段取 ----------
    if (method === 'GET' && path.startsWith('/logo/') && path.endsWith('.svg')) {
      const slug = path.slice('/logo/'.length, -'.svg'.length);
      const snap = await catalogue.snapshot();
      if (!snap.ok) return send(res, 503, { 'content-type': 'text/plain; charset=utf-8' }, 'catalogue unavailable');
      const entry = snap.entries.find((item) => item.id.split('/').pop() === slug);
      if (!entry || !entry.logo) return send(res, 404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, 'no logo');
      return send(res, 200, {
        'content-type': 'image/svg+xml; charset=utf-8',
        // logo 是第三方内容。用 img 渲染时脚本本就不执行，但有人会直接打开这个地址 ——
        // `sandbox` 让它在顶层文档里也没有脚本与同源权限。
        'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
        'cache-control': 'public, max-age=60'
      }, entry.logo);
    }

    // ---------- 登录 / 注册 ----------
    if (path === '/login' && method === 'GET') {
      if (who) return redirect(res, '/');
      return html(res, 200, loginPage({ next: url.searchParams.get('next') || '' }));
    }

    if (path === '/login' && method === 'POST') {
      const body = await readBody(req);
      const next = safeNext(url.searchParams.get('next'));
      const emailLower = String(body.email || '').trim().toLowerCase();
      const ip = clientIp(req);
      const gate = loginLimiter.check(emailLower);
      if (!gate.allowed) {
        return html(res, 429, loginPage({ error: `这个邮箱试错次数太多，${describeRetry(gate.retryAfterMs)}再试。`, email: body.email || '', next }), {
          'retry-after': String(Math.ceil(gate.retryAfterMs / 1000))
        });
      }
      const ipGate = ipLimiter.check(ip);
      if (!ipGate.allowed) {
        return html(res, 429, loginPage({ error: `这个地址试错次数太多，${describeRetry(ipGate.retryAfterMs)}再试。`, email: body.email || '', next }), {
          'retry-after': String(Math.ceil(ipGate.retryAfterMs / 1000))
        });
      }
      const account = emailLower ? store.findByEmail(emailLower) : null;
      const password = typeof body.password === 'string' ? body.password : '';
      // 账号不存在时也走一遍同样代价的哈希：否则响应快慢就是「这个邮箱注册过没有」的答案。
      const passOk = account ? verifyPassword(password, account.passwordHash) : wastePasswordTime(password);
      if (!account || !passOk) {
        loginLimiter.fail(emailLower || `ip:${ip}`);
        ipLimiter.fail(ip);
        stats.loginFailures++;
        if (account) await store.noteLogin(account.id, { ok: false });
        return html(res, 401, loginPage({ error: '邮箱或口令不对。', email: body.email || '', next }));
      }
      loginLimiter.clear(emailLower);
      ipLimiter.clear(ip);
      const created = sessions.create({ accountId: account.id, userAgent: req.headers['user-agent'] || '' });
      if (!created.ok) return html(res, 503, loginPage({ error: '会话表满了，稍后再试。', email: body.email || '', next }));
      await store.noteLogin(account.id, { ok: true });
      stats.logins++;
      return redirect(res, next, { 'set-cookie': sessionCookie(created.token, created.expiresAt) });
    }

    if (path === '/register' && method === 'GET') {
      if (who) return redirect(res, '/');
      return html(res, 200, registerPage({}));
    }

    if (path === '/register' && method === 'POST') {
      const body = await readBody(req);
      const ip = clientIp(req);
      const gate = registerLimiter.check(ip);
      if (!gate.allowed) {
        return html(res, 429, registerPage({ error: `注册次数太多，${describeRetry(gate.retryAfterMs)}再试。`, email: body.email || '' }), {
          'retry-after': String(Math.ceil(gate.retryAfterMs / 1000))
        });
      }
      registerLimiter.fail(ip);
      const email = normalizeEmail(body.email);
      const errors = [];
      if (!email.ok) errors.push('邮箱看起来不对，检查一下有没有打错');
      const policy = checkPasswordPolicy(body.password, { email: email.ok ? email.value : '' });
      if (!policy.ok) errors.push(describePasswordProblems(policy.reasons));
      if (body.password !== body.password2) errors.push('两次输入的口令不一样');
      if (errors.length) {
        return html(res, 400, registerPage({ errors, email: body.email || '', displayName: body.displayName || '' }));
      }
      if (store.findByEmail(email.value)) {
        // 注册时无法不暴露「这个邮箱已注册」—— 但可以不在登录路径上暴露，那是更值钱的那条。
        return html(res, 409, registerPage({ error: '这个邮箱已经注册过了，直接登录。', email: body.email || '' }));
      }
      const displayName = String(body.displayName || '').trim().slice(0, 40);
      const created = await store.create({ email: email.value, displayName, passwordHash: hashPassword(body.password) });
      if (!created.ok) return html(res, 409, registerPage({ error: '这个邮箱已经注册过了，直接登录。', email: body.email || '' }));
      stats.registers++;
      return html(res, 200, loginPage({ value: store.size, email: email.value }));
    }

    // ---------- 以下都要登录 ----------
    if (method === 'POST' && path === '/logout') {
      const body = await readBody(req);
      if (!who) return redirect(res, '/login');
      if (!csrfOk(who.session, body)) return html(res, 403, errorPage({ status: 403, title: '这个表单过期了', detail: '刷新页面后重试。', account: viewAccount(who.session, who.account) }));
      sessions.revoke(who.token);
      oauthTokens.clearScope(who.account.id);
      await store.noteLogout(who.account.id);
      return redirect(res, '/login', { 'set-cookie': clearCookie() });
    }

    if (!who) {
      // 接口回 401 JSON：给它一个跳转到登录页的 303，调用方只会看到一份 HTML 当成数据解析。
      if (method === 'GET' && path.startsWith('/api/')) return json(res, 401, { error: 'login-required' });
      if (method === 'GET') return redirect(res, `/login?next=${encodeURIComponent(path + url.search)}`);
      return json(res, 401, { error: 'login-required' });
    }

    const account = viewAccount(who.session, who.account);

    if (method === 'GET' && path === '/') {
      const snap = await catalogue.snapshot();
      if (!snap.ok) return html(res, 503, unavailablePage({ code: snap.code, detail: snap.detail, account }));
      const installs = store.installs(account.id);
      return html(res, 200, marketPage({
        snap,
        q: url.searchParams.get('q') || '',
        kind: ['all', 'template', 'bundle', 'connector'].includes(url.searchParams.get('kind')) ? url.searchParams.get('kind') : 'all',
        account,
        installedIds: new Set(installs.filter((item) => !desktopMode || item.schema === 'openbot.market.installed/1').map((item) => item.id)),
        desktop: desktopMode
      }));
    }

    // ---------- 连接：市场这边唯一会真的把凭据发出去的一条路 ----------
    //
    // 为什么做成 POST 而不是「点一下 GET 就测」：GET 会带上一份可被缓存的 URL，
    // 而且一次「测连接」本来就改变了东西（发了一次真实请求），不该是幂等的 GET。
    // 页面本身（GET /connections）只读，不碰任何凭据。
    if (path === '/connections' && (method === 'GET' || method === 'POST')) {
      const snap = await catalogue.snapshot();
      if (!snap.ok) return html(res, 503, unavailablePage({ code: snap.code, detail: snap.detail, account }));

      // 连接器条目：只认「会装/能下载的那一版」里类型为 connector 的，且要有一份验过的清单。
      const items = snap.entries
        .filter((entry) => entry.kind === 'connector')
        .map((entry) => {
          const usable = entry.versions.find((v) => v.status === 'verified' && v.revoked !== true);
          const version = usable || entry.versions[0] || null;
          const manifest = version ? snap.manifests.get(`${entry.id}@${version.version}`) || null : null;
          return { entry, version, manifest };
        });

      if (method === 'GET') {
        return html(res, 200, connectionsPage({ items, account }));
      }

      const body = await readBody(req);
      if (!csrfOk(who.session, body)) {
        return html(res, 403, errorPage({ status: 403, title: '这个表单过期了', detail: '刷新页面后重试。', account }));
      }
      const id = String(body.id || '').trim();
      const target = items.find((item) => item.entry.id === id);
      if (!target || !target.manifest) {
        return html(res, 404, connectionsPage({ items, account, result: { ok: false, stage: 'manifest', detail: '这份目录里没有这个连接器（或者它的清单当前验不过）' }, submittedId: id }));
      }

      // 凭据只在这里出现一次：从表单读出来 → 拼进请求 → 用完就随这次请求结束。
      // 名字带 cred_ 前缀，免得和 id / _csrf 混在一起。
      const credentials = {};
      for (const field of target.manifest.auth.fields || []) {
        const raw = body[`cred_${field.key}`];
        if (typeof raw === 'string' && raw.length > 0) credentials[field.key] = raw;
      }
      const result = await runProbe(target.manifest, credentials, {
        fetchImpl: probeFetch || globalThis.fetch, oauthTokens, scope: account.id
      });
      stats.probes = (stats.probes || 0) + 1;
      if (!result.ok) stats.probeFailures = (stats.probeFailures || 0) + 1;
      // 日志只记「谁测了哪个、成没成、第几步」—— 凭据与响应体一律不进日志。
      if (log) log(`probe ${id} → ${result.ok ? 'ok' : result.stage}${result.status ? ` ${result.status}` : ''}`);
      // 一律 200：状态码说的是「这个页面渲染出来了没有」，而探针成没成在页面里那一条消息上。
      // 用 4xx/5xx 表示探针失败会让浏览器/代理把它当成页面加载失败，用户看不到那句说明。
      return html(res, 200, connectionsPage({ items, account, result, submittedId: id }));
    }

    if (method === 'GET' && path === '/account') {      const snap = await catalogue.snapshot();
      const entriesById = new Map(snap.ok ? snap.entries.map((entry) => [entry.id, entry]) : []);
      // revoked 是上一步真的撤销掉的会话数。只写不读等于没写 —— 用户会以为「其它设备还开着」。
      const revoked = Number.parseInt(url.searchParams.get('revoked') || '0', 10);
      const notice = url.searchParams.get('ok') === 'password'
        ? `口令已改。${Number.isInteger(revoked) && revoked > 0 ? `其它 ${revoked} 个会话已作废。` : '其它设备上没有活动会话。'}`
        : '';
      return html(res, 200, accountPage({
        account,
        installs: store.installs(account.id),
        events: store.events(account.id, 20),
        entriesById,
        notice,
        sessionCount: sessions.count(account.id),
        desktop: desktopMode
      }));
    }

    if (method === 'POST' && path === '/account/password') {
      const body = await readBody(req);
      if (!csrfOk(who.session, body)) return html(res, 403, errorPage({ status: 403, title: '这个表单过期了', detail: '刷新页面后重试。', account }));
      // 失败时要把「我的应用」整页原样还回去，否则用户改错一次就看见一张空表。
      const snap = await catalogue.snapshot();
      const entriesById = new Map(snap.ok ? snap.entries.map((entry) => [entry.id, entry]) : []);
      const rerender = (status, error) => html(res, status, accountPage({
        account,
        installs: store.installs(account.id),
        events: store.events(account.id, 20),
        entriesById,
        error,
        sessionCount: sessions.count(account.id),
        desktop: desktopMode
      }));
      if (!verifyPassword(String(body.currentPassword || ''), who.account.passwordHash)) {
        return rerender(400, '当前口令不对，没有改动。');
      }
      const policy = checkPasswordPolicy(String(body.newPassword || ''), { email: who.account.email });
      if (!policy.ok) return rerender(400, describePasswordProblems(policy.reasons));
      await store.setPassword(who.account.id, hashPassword(String(body.newPassword)));
      // 别的设备全部作废，当前这台留着 —— 否则用户改完口令就被自己踢出去，会以为出错了。
      const revoked = sessions.revokeAllFor(who.account.id, { exceptDigest: who.session.digest });
      oauthTokens.clearScope(who.account.id);
      return redirect(res, `/account?ok=password&revoked=${revoked}`);
    }

    // GET /app/<id>  与  GET /app/<id>/download/<version>
    if (method === 'GET' && path.startsWith('/app/')) {
      const rest = path.slice('/app/'.length);
      const downloadMatch = /^(.+?)\/download\/([^/]+)$/.exec(rest);
      let id, version = null;
      try {
        if (downloadMatch) {
          id = decodeURIComponent(downloadMatch[1]);
          version = decodeURIComponent(downloadMatch[2]);
        } else {
          id = decodeURIComponent(rest);
        }
      } catch {
        return html(res, 400, errorPage({ status: 400, title: '地址看不懂', detail: '应用 id 里有非法的转义。', account }));
      }

      if (downloadMatch) {
        const artifact = await catalogue.artifact(id, version);
        if (!artifact.ok) {
          const detail = artifact.reason === 'changed-on-disk'
            ? `这份内容在你下载前被改过，所以没有发给你：${artifact.detail}`
            : artifact.reason === 'revoked'
              ? '这一版已被作者撤回，不再提供下载。'
              : `这一版当前不可下载（${artifact.reason}）${artifact.detail ? `：${artifact.detail}` : ''}`;
          return html(res, 409, errorPage({ status: 409, title: '没有发出去', detail, account }));
        }
        return send(res, 200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="${artifact.filename}"`,
          'cache-control': 'no-store',
          // 让下载下来的东西可以自己再验一次：摘要与目录里登记的那个是同一个值。
          'x-content-integrity': artifact.integrity
        }, artifact.text);
      }

      const snap = await catalogue.snapshot();
      if (!snap.ok) return html(res, 503, unavailablePage({ code: snap.code, detail: snap.detail, account }));
      const picked = await catalogue.pick(id, url.searchParams.get('version'));
      if (!picked || !picked.entry) return html(res, 404, errorPage({ status: 404, title: '没有这个应用', detail: `目录里没有 ${id}。`, account }));
      const installs = store.installs(account.id);
      const installed = installs.find((item) => item.id === id) || null;
      return html(res, 200, appPage({
        entry: picked.entry,
        version: picked.version,
        manifest: picked.manifest,
        snap,
        account,
        installed,
        desktop: desktopMode,
        // URL 上的 ok 只是回到详情页的提示，不能凭它捏造安装成功。
        notice: url.searchParams.get('ok') && installed && (!desktopMode || installed.schema === 'openbot.market.installed/1')
          ? (installed.schema === 'openbot.market.installed/1'
              ? `「我的应用」已记录 v${installed.version}、${installed.bots.length} 个桌面实例。安装不授予工具或容器权限。`
              : '已获取配置并记到这个账号；这条记录不表示已创建桌面实例。')
          : '',
        error: url.searchParams.get('err') || ''
      }));
    }

    // ---------- 获取配置，或经桌面宿主完成真实安装 / 升级 / 回退 ----------
    if (method === 'POST' && ['/install', '/upgrade', '/rollback'].includes(path)) {
      const body = await readBody(req);
      if (!csrfOk(who.session, body)) return html(res, 403, errorPage({ status: 403, title: '这个表单过期了', detail: '刷新页面后重试。', account }));
      const action = path.slice(1);
      const id = String(body.id || '');
      const version = String(body.version || '');
      const fail = (message) => redirect(res, `/app/${encodeURIComponent(id)}?err=${encodeURIComponent(message)}`);
      if (!desktopMode && action !== 'install') {
        return html(res, 409, errorPage({ status: 409, title: '这里没有连接桌面端', detail: '请从 OpenBot 的 Bot 市场管理已安装实例。', account }));
      }
      const artifact = await catalogue.artifact(id, version);
      if (!artifact.ok) {
        return fail(artifact.reason === 'changed-on-disk' ? `内容在你点之前被改过，没有记账：${artifact.detail}` : `这一版当前不可下载（${artifact.reason}）`);
      }
      let record = null;
      if (desktopMode) {
        if (!['template', 'bundle'].includes(artifact.kind)) return fail('连接器不安装成机器人，请到「连接」页配置。');
        if (action !== 'install') {
          const current = store.installs(account.id).find((item) => item.id === id && item.schema === 'openbot.market.installed/1');
          if (!current) return fail('这个账号没有对应的桌面安装记录，未更改实例。');
          const direction = compare(version, current.version);
          if ((action === 'upgrade' && direction !== 1) || (action === 'rollback' && direction !== -1)) {
            return fail(action === 'upgrade' ? '升级目标必须高于当前已装版本，未更改实例。' : '回退目标必须低于当前已装版本，未更改实例。');
          }
        }
        let result;
        try {
          result = await desktop[action]({ id, version });
          if (result && result.ok === true) record = sanitizeDesktopRecord(result.record, { id, version });
        } catch {
          return fail('桌面操作未确认完成，账号未记账；请检查桌面实例后重试。');
        }
        if (!result || result.ok !== true) return fail(typeof result?.message === 'string' && result.message ? result.message.slice(0, 500) : '桌面操作未完成，账号未记账。');
        if (!record) return fail('桌面安装回执不完整或版本不符，账号未记账；请检查桌面实例。');
      }
      let saved;
      try {
        saved = await store.recordInstall(account.id, { id, version, integrity: artifact.integrity, record, action });
      } catch {
        return fail(desktopMode ? '桌面操作已完成，但账号记录未保存。请保留现有实例，检查账号库后重试。' : '账号记录未保存，请检查账号库后重试。');
      }
      if (!saved || saved.ok !== true) return fail('账号记录没有写入，请检查账号库。');
      stats.installs++;
      return redirect(res, `/app/${encodeURIComponent(id)}?ok=${action}`);
    }

    // ---------- 机器读的接口（同样是登录后） ----------
    if (method === 'GET' && path === '/api/catalogue') {
      const snap = await catalogue.snapshot();
      if (!snap.ok) return json(res, 503, { error: snap.code, detail: snap.detail });
      return json(res, 200, {
        registry: { name: snap.registry.name, updatedAt: snap.registry.updatedAt, digest: snap.registryDigest, signature: snap.registrySignature },
        lifetime: snap.lifetime,
        entries: snap.entries.map((entry) => ({
          id: entry.id, kind: entry.kind, name: entry.name, summary: entry.summary, tags: entry.tags,
          logo: `/logo/${entry.id.split('/').pop()}.svg`,
          versions: entry.versions.map((v) => ({ version: v.version, status: v.status, integrity: v.integrity, publishedAt: v.publishedAt, revoked: v.revoked === true }))
        })),
        problems: snap.problems
      });
    }

    if (method === 'GET' && path === '/api/me') {
      return json(res, 200, {
        account: { id: account.id, email: account.email, displayName: account.displayName, createdAt: account.createdAt },
        sessions: sessions.count(account.id),
        installs: store.installs(account.id)
      });
    }

    if (['GET', 'POST'].includes(method)) {
      return html(res, 404, errorPage({ status: 404, title: '没有这一页', detail: `${method} ${path}`, account }));
    }
    return send(res, 405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, POST' }, 'method not allowed');
  }

  return {
    stats,
    close() { oauthTokens.close(); },
    limiters: { loginLimiter, ipLimiter, registerLimiter },
    handle(req, res) {
      return guarded(req, res, () => route(req, res));
    }
  };
}

export { COOKIE as SESSION_COOKIE, SECURITY_HEADERS };
