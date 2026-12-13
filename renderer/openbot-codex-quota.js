(function (root) {
  'use strict';
  var timers = new WeakMap();
  var NATIVE_QUOTA_EXECUTORS = {
    'agent:kimi': {
      providerLabel: 'Kimi Code',
      tagZh: 'Kimi Code 订阅',
      tagEn: 'Kimi Code Plan'
    },
    'agent:agy': {
      providerLabel: 'Antigravity',
      tagZh: 'Antigravity 订阅',
      tagEn: 'Antigravity Plan'
    }
  };

  function supportsNativeSubscription(id) {
    return typeof id === 'string' && Object.prototype.hasOwnProperty.call(NATIVE_QUOTA_EXECUTORS, id);
  }

  function supportsDirectChoice(choice) {
    return typeof choice === 'string' && (/^codex-(?:appserver$|home:)/.test(choice) || supportsNativeSubscription(choice));
  }

  function defaultNativeAccount(id, tr) {
    var meta = NATIVE_QUOTA_EXECUTORS[id];
    var label = meta ? meta.providerLabel : 'Native';
    var tag = meta ? tr(meta.tagZh, meta.tagEn) : '';
    return {
      providerId: id,
      providerLabel: label,
      subscriptionTag: tag,
      authState: 'unknown',
      modelSource: 'unknown'
    };
  }

  function format(account, tr, now = Date.now()) {
    var provider = account?.providerLabel || 'Codex';
    if (!account || account.authState === 'unknown') return [tr('订阅额度暂不可用', 'Subscription quota unavailable')];
    if (account.authState === 'missing' || account.available === false) {
      return [provider === 'Codex' ? tr('Codex 账号不可用', 'Codex account unavailable') : (provider + ' ' + tr('账号不可用', 'account unavailable'))];
    }
    if (account.authState === 'unverified') return [tr('此执行器的账号额度待核对', 'Account quota unverified for this executor')];
    if (account.authState === 'unauthenticated') {
      return [provider === 'Codex' ? tr('Codex 账号未登录', 'Codex account not signed in') : (provider + ' ' + tr('账号未登录', 'account not signed in'))];
    }
    if (account.authState === 'expired') {
      return [provider === 'Codex' ? tr('Codex 账号登录已失效', 'Codex sign-in expired') : (provider + ' ' + tr('账号登录已失效', 'sign-in expired'))];
    }

    var locale = tr('zh-CN', 'en');
    var date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    var dayDate = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric' });
    var percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
    var quota = account.subscriptionQuota;
    var observed = Date.parse(quota?.observedAt);
    var hasQuota = Number.isFinite(observed) && Number.isFinite(quota?.freshUntil);
    var rows = [];

    if (account.modelSource === 'custom-provider') {
      rows.push(tr('自定义模型来源（不消耗默认订阅）', 'Custom provider model (not using default subscription)'));
    }

    if (hasQuota) {
      var recent = now >= observed && now <= quota.freshUntil;
      for (var bucket of quota.buckets || []) {
        var minutes = bucket.windowMinutes;
        var primary = bucket.id === 'codex:primary';
        var baseLabel = minutes >= 1440 && minutes % 1440 === 0
          ? (minutes / 1440) + tr(' 天', 'd')
          : minutes >= 60 && minutes % 60 === 0
            ? (minutes / 60) + tr(' 小时', 'h')
            : minutes > 0 ? minutes + tr(' 分钟', 'm')
              : bucket.label || (primary ? tr('主窗口', 'Primary window') : tr('次窗口', 'Secondary window'));
        var windowLabel = bucket.groupLabel ? (bucket.groupLabel + ' · ' + baseLabel) : baseLabel;
        if (bucket.disabled) {
          rows.push(windowLabel + ' · ' + tr('暂不可用', 'Unavailable'));
          continue;
        }
        var reset = Date.parse(bucket.resetAt);
        var remaining = bucket.remainingPercent;
        if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) continue;
        var value = remaining > 0 && remaining < 0.1 ? '<0.1%' : percent.format(remaining / 100);
        if (Number.isFinite(reset) && reset <= now) {
          rows.push(windowLabel + ' · ' + tr('重置时间已到，额度待核对', 'Reset time reached · quota unverified'));
        } else {
          rows.push(windowLabel + ' · ' + (recent ? tr('剩余 ', 'Left ') : tr('上次剩余 ', 'Last observed ')) + value +
            (Number.isFinite(reset) ? ' · ' + (recent ? tr('重置于 ', 'Resets ') : tr('当时报告重置于 ', 'Reported reset ')) + date.format(reset) :
              ' · ' + tr('重置时间未提供', 'Reset time unavailable')));
        }
      }
      if (quota.restricted && recent && !(quota.buckets || []).some(bucket => Date.parse(bucket.resetAt) <= now)) {
        rows.unshift(provider === 'Codex'
          ? tr('Codex 报告额度受限', 'Codex reports a quota restriction')
          : (provider + ' ' + tr('报告额度受限', 'reports a quota restriction')));
      }
      if (!rows.length) rows.push(tr('订阅额度暂不可用', 'Subscription quota unavailable'));
      rows.push((recent ? tr('核对于 ', 'Checked ') : tr('上次核对 ', 'Last checked ')) + date.format(observed) +
        (recent ? '' : ' · ' + tr('数据已过期', 'Stale data')));
    } else if (account.error) {
      rows.push(String(account.error));
    } else {
      rows.push(tr('订阅额度暂不可用', 'Subscription quota unavailable'));
    }

    if (Number.isFinite(account.creditsBalance)) {
      rows.push('Credits · ' + account.creditsBalance.toLocaleString());
    }

    var expires = Date.parse(account.expiresAt);
    if (Number.isFinite(expires)) {
      var diffDays = Math.ceil((expires - now) / 86400000);
      var manualSuffix = account.expiresAtSource === 'manual' ? tr('（手动）', ' (manual)') : '';
      if (expires <= now) {
        rows.push(tr('订阅已到期 · ', 'Expired ') + dayDate.format(expires) + manualSuffix);
      } else {
        rows.push(tr('订阅到期 · ', 'Expires ') + dayDate.format(expires) +
          tr('（', ' (') + Math.max(1, diffDays) + tr(' 天后）', 'd left)') + manualSuffix);
      }
    }

    return rows;
  }

  function clear(node) {
    clearTimeout(timers.get(node));
    timers.delete(node);
    node.replaceChildren();
  }

  function render(node, account, tr, { showAccount = false } = {}) {
    clear(node);
    var now = Date.now();
    var rows = format(account, tr, now);
    if (showAccount && (account?.label || account?.subscriptionTag || account?.planLabel)) {
      var provider = account?.providerLabel || 'Codex';
      var accountTitle = account.mode === 'default'
        ? (provider + ' ' + tr('默认账号', 'default account'))
        : account.label;
      var tag = account.subscriptionTag || account.planLabel;
      var header = [accountTitle, tag && tag !== accountTitle ? tag : ''].filter(Boolean).join(' · ');
      if (header) rows.unshift(header);
    }
    node.replaceChildren(...rows.map(text => {
      var row = node.ownerDocument.createElement('div');
      row.textContent = text;
      return row;
    }));
    var quota = account?.subscriptionQuota;
    if (Date.parse(quota?.observedAt) <= now && quota.freshUntil >= now) {
      var deadlines = [quota.freshUntil + 1, ...(quota.buckets || []).map(bucket => Date.parse(bucket.resetAt))];
      var next = Math.min(...deadlines.filter(time => time > now));
      var timer = setTimeout(function () {
        if (timers.get(node) !== timer) return;
        timers.delete(node);
        if (node.isConnected && !node.closest('[hidden]')) render(node, account, tr, { showAccount: showAccount });
      }, next - now);
      timers.set(node, timer);
    }
  }

  root.OpenBotCodexQuota = {
    clear,
    format,
    render,
    supportsNativeSubscription,
    supportsDirectChoice,
    defaultNativeAccount
  };
})(typeof window === 'undefined' ? module.exports : window);
