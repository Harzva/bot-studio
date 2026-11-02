// 账号与口令：只做纯计算（哈希、策略、令牌、Cookie、限流），不读盘、不发网。
//
// 这个文件的每一条都是为了回答同一个问题：**这个登录是不是真的**。
// 判据不是「有个表单、有个密码框」，而是：
//   - 盘上永远没有明文口令，只有 salt + scrypt 摘要；
//   - 摘要比对用 timingSafeEqual，不用 ===；
//   - 「账号不存在」和「口令不对」花的时间一样长，否则登录页就成了账号探测器；
//   - 令牌只把 sha256 摘要存在服务端，Cookie 里那份原文盘上找不到；
//   - 连错太多次会被关在门外，且这条限制要知道自己什么时候放开。
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 200;
export const EMAIL_MAX = 254;
// N=16384 时 scrypt 要 128*N*r = 16MB 内存，在本机约 40ms —— 够慢到不划算，又够快到一个登录页等得起。
export const SCRYPT_PARAMS = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 64 });
const SCHEME = 'scrypt';

/** 口令 → `scrypt$N$r$p$salt$key`。参数写进串里，以后调参不影响老账号验证。 */
export function hashPassword(password, { params = SCRYPT_PARAMS, salt = randomBytes(16) } = {}) {
  if (typeof password !== 'string') throw new TypeError('password must be a string');
  const key = scryptSync(password, salt, params.keylen, { N: params.N, r: params.r, p: params.p });
  return [SCHEME, params.N, params.r, params.p, salt.toString('base64'), key.toString('base64')].join('$');
}

/** 解析摘要串。认不出就返回 null —— 坏数据当「验不过」，不当「免验证」。 */
export function parsePasswordHash(stored) {
  if (typeof stored !== 'string') return null;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== SCHEME) return null;
  const N = Number(parts[1]), r = Number(parts[2]), p = Number(parts[3]);
  if (![N, r, p].every((n) => Number.isInteger(n) && n > 0)) return null;
  let salt, key;
  try {
    salt = Buffer.from(parts[4], 'base64');
    key = Buffer.from(parts[5], 'base64');
  } catch {
    return null;
  }
  if (salt.length === 0 || key.length === 0) return null;
  return { params: { N, r, p, keylen: key.length }, salt, key };
}

export function verifyPassword(password, stored) {
  if (typeof password !== 'string') return false;
  const parsed = parsePasswordHash(stored);
  if (!parsed) return false;
  let candidate;
  try {
    candidate = scryptSync(password, parsed.salt, parsed.params.keylen, {
      N: parsed.params.N, r: parsed.params.r, p: parsed.params.p
    });
  } catch {
    return false;
  }
  if (candidate.length !== parsed.key.length) return false;
  return timingSafeEqual(candidate, parsed.key);
}

// 账号不存在时也要把同样的计算走完：否则响应时间就直接回答了「这个邮箱注册过没有」。
// 摘要只在第一次用的时候生成（约 40ms，别拖慢进程启动），之后复用。
let decoy = null;
export function wastePasswordTime(password) {
  if (!decoy) decoy = hashPassword(randomBytes(24).toString('hex'));
  verifyPassword(typeof password === 'string' ? password : '', decoy);
  return false;
}

export function normalizeEmail(value) {
  if (typeof value !== 'string') return { ok: false, reason: 'email-type' };
  const email = value.trim().toLowerCase();
  if (email === '') return { ok: false, reason: 'email-empty' };
  if (email.length > EMAIL_MAX) return { ok: false, reason: 'email-too-long' };
  // 刻意宽松：这里只拦「显然不是邮箱」的输入，邮箱能不能收信由发信验证回答，
  // 而一个过分严格的正则会把合法地址挡在注册之外，且用户无法自救。
  if (!/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email)) return { ok: false, reason: 'email-shape' };
  return { ok: true, value: email };
}

// 只挡最没救的那几个。真正的强度靠长度，不靠符号组合规则 ——
// 后者会把人逼到 `Password1!`，那比 12 个字的普通词组还弱。
const COMMON = new Set([
  '1234567890', '12345678910', 'password12', 'password123', 'qwertyuiop', 'qwerty1234',
  'iloveyou12', 'admin12345', 'welcome123', 'letmein123', 'abcd123456', '1qaz2wsx3e'
]);

export function checkPasswordPolicy(password, { email } = {}) {
  const reasons = [];
  if (typeof password !== 'string') return { ok: false, reasons: ['password-type'] };
  if (password.length < PASSWORD_MIN) reasons.push('password-too-short');
  if (password.length > PASSWORD_MAX) reasons.push('password-too-long');
  // 首尾有空格时，用户以为自己的口令含空格，实际登录时浏览器/输入法可能吃掉它。
  // 与其让他在「明明输对了」里循环，不如注册时就说清楚。
  if (password !== password.trim()) reasons.push('password-edge-space');
  if (COMMON.has(password.toLowerCase())) reasons.push('password-common');
  if (email) {
    const local = String(email).split('@')[0].toLowerCase();
    if (local.length >= 4 && password.toLowerCase().includes(local)) reasons.push('password-contains-email');
  }
  return { ok: reasons.length === 0, reasons };
}

export const PASSWORD_HINTS = Object.freeze({
  'password-type': '口令必须是字符串',
  'password-too-short': `至少 ${PASSWORD_MIN} 个字符（一串记住的短句比一堆符号更难猜）`,
  'password-too-long': `最多 ${PASSWORD_MAX} 个字符`,
  'password-edge-space': '首尾不要有空格',
  'password-common': '这个口令在常见口令表里，换一个',
  'password-contains-email': '口令里不要包含你的邮箱名'
});

export function describePasswordProblems(reasons = []) {
  return reasons.map((reason) => PASSWORD_HINTS[reason] || reason).join('；');
}

/** 32 字节随机令牌，URL 安全。Cookie 里放的就是它。 */
export function mintSessionToken() {
  return randomBytes(32).toString('base64url');
}

/** 服务端只存摘要：盘上那份就算被读到，也换不回一个能用的 Cookie。 */
export function digestToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

export function mintCsrfToken() {
  return randomBytes(24).toString('base64url');
}

/** 常数时间比较两段文本；长度不同直接 false（长度本身不是秘密）。 */
export function tokensMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a), right = Buffer.from(b);
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

/**
 * 解析 Cookie 头。同名取第一个，值做一次 URL 解码但不做二次解码
 * —— 二次解码会把 `%2520` 变成空格，那是另一条攻击面。
 */
export function parseCookies(header) {
  const out = Object.create(null);
  if (typeof header !== 'string' || header === '') return out;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    if (name === '' || name in out) continue;
    const raw = part.slice(index + 1).trim();
    try {
      out[name] = decodeURIComponent(raw);
    } catch {
      out[name] = raw;
    }
  }
  return out;
}

export function serializeCookie(name, value, {
  maxAge, path = '/', httpOnly = true, sameSite = 'Lax', secure = false
} = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`];
  if (Number.isInteger(maxAge)) parts.push(`Max-Age=${maxAge}`);
  if (httpOnly) parts.push('HttpOnly');
  if (sameSite) parts.push(`SameSite=${sameAt(sameSite)}`);
  // secure 只能由调用方按「这次是不是 https」决定。本地 http 上加了 Secure，
  // 浏览器会静默不存这个 Cookie —— 表现是「登录成功但立刻又回到登录页」。
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function sameAt(value) {
  const text = String(value);
  return text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
}

/**
 * 尝试计数器：按 key（邮箱、IP）分别记。
 *
 * 「关多久」是这里唯一容易做错的地方：只在次数超限时给 retryAfterMs，
 * 平时一律 0 —— 界面上永远显示「还差 3 次」等于在教人怎么撞库。
 */
export function createLimiter({ max, windowMs, now = () => Date.now() } = {}) {
  if (!Number.isInteger(max) || max <= 0) throw new TypeError('max must be a positive integer');
  if (!Number.isInteger(windowMs) || windowMs <= 0) throw new TypeError('windowMs must be a positive integer');
  const entries = new Map();

  function live(key) {
    const entry = entries.get(key);
    if (!entry) return null;
    if (entry.resetAt <= now()) { entries.delete(key); return null; }
    return entry;
  }

  return {
    /** 现在还能不能试。不记次数 —— 试用一次才记，见 fail()。 */
    check(key) {
      const entry = live(key);
      if (!entry) return { allowed: true, remaining: max, retryAfterMs: 0 };
      const remaining = Math.max(0, max - entry.count);
      return { allowed: remaining > 0, remaining, retryAfterMs: remaining > 0 ? 0 : entry.resetAt - now() };
    },
    /** 记一次失败。返回记完之后的判断，省得调用方再 check 一遍。 */
    fail(key) {
      const entry = live(key) || { count: 0, resetAt: now() + windowMs };
      entry.count += 1;
      entries.set(key, entry);
      const remaining = Math.max(0, max - entry.count);
      return { allowed: remaining > 0, remaining, retryAfterMs: remaining > 0 ? 0 : entry.resetAt - now() };
    },
    /** 成功后清掉这个 key 的账：不然一个正常用户白天登录五次就被锁。 */
    clear(key) { entries.delete(key); },
    sweep() {
      const at = now();
      let removed = 0;
      for (const [key, entry] of entries) if (entry.resetAt <= at) { entries.delete(key); removed++; }
      return removed;
    },
    get size() { return entries.size; }
  };
}

export function describeRetry(retryAfterMs) {
  const seconds = Math.ceil(Math.max(0, retryAfterMs) / 1000);
  if (seconds <= 60) return `${seconds} 秒后`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} 分钟后`;
}
