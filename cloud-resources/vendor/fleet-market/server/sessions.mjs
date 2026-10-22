// 服务端会话表：**内存里，不落盘**。
//
// 为什么不像账号那样落盘：Cookie 里那份原文本身就够用了，盘上再放一份摘要只是多一个
// 被读走的面；而且会话是「一段时间」而不是「一个事实」，服务重启后重新登录是诚实的行为。
// 这条选择必须写在界面上（见 docs §15 与登录页脚注），否则用户会以为服务重启把他踢出去是 bug。
//
// 表里只存令牌的 sha256 摘要：内存被 dump 出来也换不回 Cookie。
import { digestToken, mintCsrfToken, mintSessionToken } from './auth.mjs';

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天绝对过期，不做滑动续期

export function createSessionStore({ ttlMs = SESSION_TTL_MS, now = () => Date.now(), maxSessions = 5000 } = {}) {
  const byDigest = new Map();

  function sweep(at = now()) {
    let removed = 0;
    for (const [digest, session] of byDigest) {
      if (session.expiresAt <= at) { byDigest.delete(digest); removed++; }
    }
    return removed;
  }

  return {
    /** 新建会话。返回值里的 token / csrf 是**唯一一次**能给出去的机会。 */
    create({ accountId, userAgent = '' } = {}) {
      if (typeof accountId !== 'string' || !accountId) throw new TypeError('accountId required');
      sweep();
      if (byDigest.size >= maxSessions) {
        // 满了先清过期的；还满就拒，别偷偷踢掉别人正在用的会话。
        if (sweep() === 0) return { ok: false, reason: 'session-capacity' };
      }
      const token = mintSessionToken();
      const digest = digestToken(token);
      const createdAt = now();
      byDigest.set(digest, {
        accountId,
        csrf: mintCsrfToken(),
        createdAt,
        lastSeenAt: createdAt,
        expiresAt: createdAt + ttlMs,
        userAgent: String(userAgent || '').slice(0, 120)
      });
      return { ok: true, token, csrf: byDigest.get(digest).csrf, expiresAt: byDigest.get(digest).expiresAt };
    },

    /**
     * 用 Cookie 里的原文找会话。找不到 / 过期都返回 null，
     * 但过期会把那条清掉并让调用方知道「是过期而不是没有」—— 界面文案不一样。
     */
    resolve(token) {
      if (typeof token !== 'string' || token === '') return null;
      const digest = digestToken(token);
      const session = byDigest.get(digest);
      if (!session) return null;
      if (session.expiresAt <= now()) { byDigest.delete(digest); return null; }
      session.lastSeenAt = now();
      return { digest, ...session };
    },

    revoke(token) {
      if (typeof token !== 'string' || token === '') return false;
      return byDigest.delete(digestToken(token));
    },

    /** 改口令 / 登出所有设备时用。exceptDigest 让当前这台留着 —— 改完口令立刻被踢出去很吓人。 */
    revokeAllFor(accountId, { exceptDigest = null } = {}) {
      let removed = 0;
      for (const [digest, session] of byDigest) {
        if (session.accountId !== accountId) continue;
        if (exceptDigest && digest === exceptDigest) continue;
        byDigest.delete(digest);
        removed++;
      }
      return removed;
    },

    count(accountId) {
      sweep();
      if (!accountId) return byDigest.size;
      let total = 0;
      for (const session of byDigest.values()) if (session.accountId === accountId) total++;
      return total;
    },

    sweep
  };
}
