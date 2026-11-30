(function (root) {
  'use strict';
  var timers = new WeakMap();

  function format(account, tr, now = Date.now()) {
    if (!account || account.authState === 'unknown') return [tr('订阅额度暂不可用', 'Subscription quota unavailable')];
    if (account.authState === 'missing' || account.available === false) return [tr('Codex 账号不可用', 'Codex account unavailable')];
    if (account.authState === 'unverified') return [tr('此执行器的账号额度待核对', 'Account quota unverified for this executor')];
    if (account.authState === 'unauthenticated') return [tr('Codex 账号未登录', 'Codex account not signed in')];
    if (account.authState === 'expired') return [tr('Codex 账号登录已失效', 'Codex sign-in expired')];

    var quota = account.subscriptionQuota;
    var observed = Date.parse(quota?.observedAt);
    if (!Number.isFinite(observed) || !Number.isFinite(quota.freshUntil)) {
      return [tr('订阅额度暂不可用', 'Subscription quota unavailable')];
    }
    var locale = tr('zh-CN', 'en');
    var date = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    var percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
    var recent = now >= observed && now <= quota.freshUntil;
    var rows = [];
    for (var bucket of quota.buckets || []) {
      var minutes = bucket.windowMinutes;
      var primary = bucket.id === 'codex:primary';
      var windowLabel = minutes >= 1440 && minutes % 1440 === 0
        ? (minutes / 1440) + tr(' 天', 'd')
        : minutes >= 60 && minutes % 60 === 0
          ? (minutes / 60) + tr(' 小时', 'h')
          : minutes > 0 ? minutes + tr(' 分钟', 'm')
            : primary ? tr('主窗口', 'Primary window') : tr('次窗口', 'Secondary window');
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
      rows.unshift(tr('Codex 报告额度受限', 'Codex reports a quota restriction'));
    }
    if (!rows.length) rows.push(tr('订阅额度暂不可用', 'Subscription quota unavailable'));
    rows.push((recent ? tr('核对于 ', 'Checked ') : tr('上次核对 ', 'Last checked ')) + date.format(observed) +
      (recent ? '' : ' · ' + tr('数据已过期', 'Stale data')));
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
    if (showAccount && account?.label) {
      rows.unshift([account.mode === 'default' ? tr('Codex 默认账号', 'Codex default account') : account.label,
        account.planLabel].filter(Boolean).join(' · '));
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

  root.OpenBotCodexQuota = { clear, format, render };
})(typeof window === 'undefined' ? module.exports : window);
