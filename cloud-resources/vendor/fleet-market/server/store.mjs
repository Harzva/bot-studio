// 账号库：这是这个服务里唯一「必须落盘」的东西 —— 账号和「这个人装过什么」是事实，
// 不是可以每次重算的派生结论（对比 market/src/cache.mjs：缓存只存原文，结论每次现算）。
//
// 落盘的三条硬规矩：
//   1. 文件名固定、权限 0600、目录 0700 —— 盘上这份就是全部身份，不能让同机其它用户读；
//   2. 先写临时文件再 rename，中途断电不会留下半份 JSON（半份 JSON = 所有账号一起丢掉）；
//   3. **读回来的时候要拒绝任何明文字段**：`password` / `secret` / `token` 这些键一旦出现，
//      说明某处写错了，这时候继续跑等于把一个错误当成常态。
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

export const STORE_VERSION = 1;
export const MAX_EVENTS = 300;

// 账号记录允许出现的键。名单之外的字段在读取时被丢掉并计入 droppedKeys ——
// 「认不得就忽略」在这里是对的（多一个字段不该让人登不进来），但必须报出来。
const ACCOUNT_KEYS = new Set(['id', 'email', 'emailLower', 'displayName', 'passwordHash', 'createdAt', 'installs']);
const INSTALL_KEYS = new Set(['id', 'version', 'integrity', 'firstAt', 'updatedAt', 'times', 'schema', 'kind', 'installedAt', 'bots', 'declaredPermissions']);
// 明文凭据的键名。passwordHash 是摘要，单独放行。
const PLAINTEXT_KEYS = /^(password|passwd|pass|pwd|secret|token|authorization|cookie|api[-_]?key|salt)$/i;

const EVENT_TYPES = new Set(['register', 'login', 'login-failed', 'logout', 'install', 'desktop-install', 'desktop-upgrade', 'desktop-rollback', 'password-change']);
const INSTALLED_SCHEMA = 'openbot.market.installed/1';
const BOT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const ENTRY_ID = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
const BOT_KEYS = new Set(['botId', 'templateId', 'templateVersion', 'role']);
const PERMISSION_KEYS = new Set(['tools', 'container', 'screen']);

export function newAccountId() {
  return `acct-${randomBytes(8).toString('hex')}`;
}

function checkNoPlaintext(record, label) {
  for (const key of Object.keys(record || {})) {
    if (key === 'passwordHash') continue;
    if (PLAINTEXT_KEYS.test(key)) {
      throw new Error(`${label} 里有明文字段「${key}」：账号库只允许存 passwordHash，拒绝启动`);
    }
  }
}

/**
 * 桌面回执不是任意可落库对象。只保存模板来源与真实实例 id，绝不保存 bot 内容、
 * 凭据或权限授予状态。旧的「获取配置」记录没有 schema，仍按原格式读取。
 */
export function sanitizeDesktopRecord(raw, { id, version } = {}, dropped = []) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  checkNoPlaintext(raw, '桌面安装记录');
  if (raw.schema !== INSTALLED_SCHEMA || !['template', 'bundle'].includes(raw.kind)) return null;
  if (typeof raw.id !== 'string' || !ENTRY_ID.test(raw.id) || (id !== undefined && raw.id !== id)) return null;
  if (typeof raw.version !== 'string' || !raw.version || raw.version.length > 80 || (version !== undefined && raw.version !== version)) return null;
  if (typeof raw.installedAt !== 'string' || !Number.isFinite(Date.parse(raw.installedAt))) return null;
  if (!Array.isArray(raw.bots) || raw.bots.length === 0 || raw.bots.length > 200) return null;
  const seen = new Set();
  const bots = [];
  for (const bot of raw.bots) {
    if (!bot || typeof bot !== 'object' || Array.isArray(bot)) return null;
    checkNoPlaintext(bot, '桌面实例来源');
    for (const key of Object.keys(bot)) if (!BOT_KEYS.has(key)) dropped.push(`install.bots.${key}`);
    if (typeof bot.botId !== 'string' || !BOT_ID.test(bot.botId) || ['__proto__', 'prototype', 'constructor'].includes(bot.botId) || seen.has(bot.botId)) return null;
    if (typeof bot.templateId !== 'string' || !ENTRY_ID.test(bot.templateId)) return null;
    if (typeof bot.templateVersion !== 'string' || !bot.templateVersion || bot.templateVersion.length > 80) return null;
    if (bot.role !== undefined && (typeof bot.role !== 'string' || bot.role.length > 200)) return null;
    seen.add(bot.botId);
    bots.push({ botId: bot.botId, templateId: bot.templateId, templateVersion: bot.templateVersion, role: bot.role || '' });
  }
  const requested = raw.declaredPermissions;
  if (!requested || typeof requested !== 'object' || Array.isArray(requested)) return null;
  checkNoPlaintext(requested, '模板权限声明');
  for (const key of Object.keys(requested)) if (!PERMISSION_KEYS.has(key)) dropped.push(`install.declaredPermissions.${key}`);
  const declaredPermissions = {};
  for (const key of PERMISSION_KEYS) {
    if (requested[key] !== undefined && typeof requested[key] !== 'boolean') return null;
    declaredPermissions[key] = requested[key] === true;
  }
  return { schema: INSTALLED_SCHEMA, id: raw.id, kind: raw.kind, version: raw.version, installedAt: raw.installedAt, bots, declaredPermissions };
}

function sanitizeInstall(raw, dropped) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { dropped.push('install'); return null; }
  checkNoPlaintext(raw, '安装记录');
  for (const key of Object.keys(raw)) if (!INSTALL_KEYS.has(key)) dropped.push(`install.${key}`);
  if (typeof raw.id !== 'string' || !raw.id) return null;
  if (typeof raw.version !== 'string' || !raw.version) return null;
  let desktopRecord = null;
  if (raw.schema !== undefined) {
    desktopRecord = sanitizeDesktopRecord(raw, { id: raw.id, version: raw.version }, dropped);
    if (!desktopRecord) { dropped.push('install.desktop-invalid'); return null; }
  }
  return {
    ...(desktopRecord || {}),
    id: raw.id,
    version: raw.version,
    integrity: typeof raw.integrity === 'string' ? raw.integrity : '',
    firstAt: typeof raw.firstAt === 'string' ? raw.firstAt : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    times: Number.isInteger(raw.times) && raw.times > 0 ? raw.times : 1
  };
}

/** 把盘上的原始对象读成账号表。坏记录不抛给别人，交回 dropped 计数与原因。 */
export function parseStore(raw) {
  const dropped = [];
  if (raw === null || raw === undefined || raw === '') return { ok: true, accounts: [], events: [], dropped, version: STORE_VERSION, fresh: true };
  let data;
  try {
    data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return { ok: false, reason: 'bad-json', accounts: [], events: [], dropped };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, reason: 'bad-shape', accounts: [], events: [], dropped };
  if (data.version !== STORE_VERSION) return { ok: false, reason: 'bad-version', version: data.version, accounts: [], events: [], dropped };

  const accounts = [];
  const seen = new Set();
  for (const record of Array.isArray(data.accounts) ? data.accounts : []) {
    checkNoPlaintext(record, '账号');
    if (!record || typeof record.id !== 'string' || !record.id) { dropped.push('account.id'); continue; }
    if (seen.has(record.id)) { dropped.push(`account.duplicate:${record.id}`); continue; }
    if (typeof record.emailLower !== 'string' || !record.emailLower) { dropped.push(`account.email:${record.id}`); continue; }
    for (const key of Object.keys(record)) if (!ACCOUNT_KEYS.has(key)) dropped.push(`account.${key}`);
    const installs = [];
    const installIds = new Set();
    for (const item of Array.isArray(record.installs) ? record.installs : []) {
      const clean = sanitizeInstall(item, dropped);
      if (!clean || installIds.has(clean.id)) continue;
      installIds.add(clean.id);
      installs.push(clean);
    }
    seen.add(record.id);
    accounts.push({
      id: record.id,
      email: typeof record.email === 'string' ? record.email : record.emailLower,
      emailLower: record.emailLower,
      displayName: typeof record.displayName === 'string' && record.displayName ? record.displayName : record.emailLower.split('@')[0],
      passwordHash: typeof record.passwordHash === 'string' ? record.passwordHash : '',
      createdAt: typeof record.createdAt === 'string' ? record.createdAt : null,
      installs
    });
  }

  const events = [];
  for (const event of Array.isArray(data.events) ? data.events : []) {
    if (!event || typeof event !== 'object') continue;
    if (!EVENT_TYPES.has(event.type)) { dropped.push(`event.type:${event.type}`); continue; }
    // 事件里只留「谁、什么时候、做了什么」，不留任何可执行的细节：
    // 审计表的用途是回答「这个账号被人动过没有」，不是重放请求。
    events.push({
      at: typeof event.at === 'string' ? event.at : null,
      type: event.type,
      accountId: typeof event.accountId === 'string' ? event.accountId : null,
      detail: typeof event.detail === 'string' ? event.detail.slice(0, 200) : ''
    });
  }

  return { ok: true, accounts, events: events.slice(-MAX_EVENTS), dropped, version: STORE_VERSION, fresh: false };
}

export function serializeStore({ accounts, events }) {
  return JSON.stringify({
    version: STORE_VERSION,
    accounts: accounts.map((account) => ({
      id: account.id,
      email: account.email,
      emailLower: account.emailLower,
      displayName: account.displayName,
      passwordHash: account.passwordHash,
      createdAt: account.createdAt,
      installs: account.installs.map((item) => sanitizeInstall(item, [])).filter(Boolean)
    })),
    events: events.slice(-MAX_EVENTS)
  }, null, 2);
}

/**
 * 打开账号库。file 不存在 = 空库（第一次运行是正常情况，不是错误）。
 * write 串行化：两个请求同时注册时，后一个不能拿着前一个的旧快照覆盖回去。
 */
export async function openStore({ file, now = () => new Date() } = {}) {
  if (typeof file !== 'string' || !file) throw new TypeError('store file required');
  let accounts = [];
  let events = [];
  let loadState = { ok: true, dropped: [], fresh: true };

  try {
    const raw = await readFile(file, 'utf8');
    const parsed = parseStore(raw);
    if (!parsed.ok) {
      // 坏档不静默重建：那会把「所有账号都不见了」伪装成「第一次运行」。
      throw new Error(`账号库读不出来（${parsed.reason}）：${file}。修复或移走它再启动，绝不自动覆盖`);
    }
    accounts = parsed.accounts;
    events = parsed.events;
    loadState = { ok: true, dropped: parsed.dropped, fresh: parsed.fresh };
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      loadState = { ok: true, dropped: [], fresh: true };
    } else {
      throw error;
    }
  }

  let queue = Promise.resolve();
  const persist = () => {
    queue = queue.then(async () => {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
      await writeFile(tmp, serializeStore({ accounts, events }), { mode: 0o600 });
      await rename(tmp, file);
      // rename 保留临时文件的 0600；再 chmod 一次是为了对付「文件早就存在且权限更宽」的旧档。
      await chmod(file, 0o600);
    });
    return queue;
  };

  const stamp = () => now().toISOString();
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const byEmail = new Map(accounts.map((account) => [account.emailLower, account]));

  function addEvent(type, accountId, detail = '') {
    events.push({ at: stamp(), type, accountId: accountId || null, detail });
    if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  }

  return {
    file,
    loadState,
    get size() { return accounts.length; },
    findByEmail(emailLower) {
      return byEmail.get(typeof emailLower === 'string' ? emailLower.toLowerCase() : '') || null;
    },
    get(id) { return byId.get(id) || null; },
    async create({ email, displayName, passwordHash }) {
      const emailLower = String(email).toLowerCase();
      if (byEmail.has(emailLower)) return { ok: false, reason: 'email-taken' };
      const account = {
        id: newAccountId(),
        email: String(email),
        emailLower,
        displayName: displayName || emailLower.split('@')[0],
        passwordHash,
        createdAt: stamp(),
        installs: []
      };
      accounts.push(account);
      byId.set(account.id, account);
      byEmail.set(account.emailLower, account);
      addEvent('register', account.id);
      await persist();
      return { ok: true, account };
    },
    async setPassword(id, passwordHash) {
      const account = byId.get(id);
      if (!account) return { ok: false, reason: 'no-account' };
      account.passwordHash = passwordHash;
      addEvent('password-change', id);
      await persist();
      return { ok: true, account };
    },
    /** 装一次记一次：同一个 id 再装一次是把版本顶上去，不是多一条记录。 */
    async recordInstall(accountId, { id, version, integrity, record = null, action = 'install' }) {
      const account = byId.get(accountId);
      if (!account) return { ok: false, reason: 'no-account' };
      const desktopRecord = record === null ? null : sanitizeDesktopRecord(record, { id, version });
      if (record !== null && !desktopRecord) return { ok: false, reason: 'invalid-desktop-record' };
      const at = stamp();
      const existing = account.installs.find((item) => item.id === id);
      if (existing) {
        // 从桌面模式切到独立下载模式时，获取配置不能冒充已安装版本更新。
        // 保留真实桌面记录；下载本身仍有审计事件。
        if (existing.schema !== INSTALLED_SCHEMA || desktopRecord) {
          Object.assign(existing, desktopRecord || {}, { version, integrity, updatedAt: at, times: existing.times + 1 });
        }
      } else {
        account.installs.push({ ...(desktopRecord || {}), id, version, integrity, firstAt: at, updatedAt: at, times: 1 });
      }
      const event = desktopRecord && ['install', 'upgrade', 'rollback'].includes(action) ? `desktop-${action}` : 'install';
      addEvent(event, accountId, `${id}@${version}`);
      await persist();
      return { ok: true, install: account.installs.find((item) => item.id === id) };
    },
    installs(accountId) {
      const account = byId.get(accountId);
      return account ? account.installs.map((item) => sanitizeInstall(item, [])).filter(Boolean) : [];
    },
    async noteLogin(accountId, { ok }) {
      addEvent(ok ? 'login' : 'login-failed', accountId);
      await persist();
    },
    async noteLogout(accountId) {
      addEvent('logout', accountId);
      await persist();
    },
    events(accountId, limit = 20) {
      const list = events.filter((event) => !accountId || event.accountId === accountId);
      return list.slice(-Math.max(1, limit)).reverse();
    },
    async flush() { await queue; }
  };
}
