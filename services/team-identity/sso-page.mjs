const escapeHTML = (input) => String(input ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}[character]));

const styles = `
  :root { color-scheme: light dark; --page: #f4f4f5; --surface: #fff; --text: #202124; --muted: #5d626b; --border: #d5d7dc; --accent: #0866d5; --danger: #a92c26; }
  @media (prefers-color-scheme: dark) { :root { --page: #14171c; --surface: #1c2027; --text: #e8ebef; --muted: #b4bbc6; --border: #3a414b; --accent: #78a5ff; --danger: #ff8a83; } }
  * { box-sizing: border-box; }
  body { min-height: 100vh; margin: 0; padding: 24px; display: grid; place-items: center; background: var(--page); color: var(--text); font: 16px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; }
  main { width: min(100%, 520px); padding: 26px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); }
  h1 { margin: 0 0 8px; font-size: 21px; line-height: 1.35; }
  p { margin: 0 0 16px; color: var(--muted); }
  dl { display: grid; grid-template-columns: 100px minmax(0, 1fr); gap: 8px 12px; margin: 20px 0; padding: 14px 0; border-block: 1px solid var(--border); }
  dt { color: var(--muted); }
  dd { min-width: 0; margin: 0; overflow-wrap: anywhere; }
  form { display: grid; gap: 12px; }
  label { display: grid; gap: 6px; }
  input { width: 100%; min-height: 42px; padding: 9px 11px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text); font: inherit; font-variant-numeric: tabular-nums; letter-spacing: .08em; }
  input:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  button { min-height: 40px; padding: 8px 12px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--text); font: inherit; cursor: pointer; }
  button[type="submit"] { border-color: var(--accent); background: var(--accent); color: #fff; font-weight: 600; }
  .actions button[type="submit"] { border-color: var(--border); background: var(--surface); color: var(--danger); font-weight: 400; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; }
  .danger, .error { color: var(--danger); }
  @media (max-width: 480px) { body { padding: 12px; } main { padding: 20px; } dl { grid-template-columns: 1fr; gap: 2px; } dd { margin-bottom: 8px; } }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { scroll-behavior: auto !important; } }
`;

function layout({ language, title, body }) {
  const lang = language === 'en' ? 'en' : 'zh-CN';
  return `<!doctype html>
<html lang="${lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>${escapeHTML(title)}</title>
  <style>${styles}</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

export function renderSSOPage({ kind, providerName, email, flowId, csrfToken, action, language, error } = {}) {
  if (kind === 'confirm') {
    const isEnglish = language === 'en';
    const provider = escapeHTML(providerName || (isEnglish ? 'Company sign-in' : '公司登录'));
    const employeeEmail = escapeHTML(email || '');
    const endpoint = escapeHTML(action || '/sso/confirm');
    const errorNotice = typeof error === 'string' && error.trim() ? `<p class="error" role="alert">${escapeHTML(error)}</p>` : '';
    const hidden = `<input type="hidden" name="flowId" value="${escapeHTML(flowId)}"><input type="hidden" name="csrfToken" value="${escapeHTML(csrfToken)}">`;
    const body = `<h1>${isEnglish ? 'Complete company sign-in' : '完成公司登录'}</h1>
<p>${isEnglish ? 'Check that this request belongs to you, then enter the six-digit code shown in the OpenBot app.' : '请确认这是你发起的登录，然后输入 OpenBot 应用中显示的 6 位确认码。'}</p>
<dl><dt>${isEnglish ? 'Employee email' : '员工邮箱'}</dt><dd>${employeeEmail}</dd><dt>${isEnglish ? 'Sign-in method' : '登录方式'}</dt><dd>${provider}</dd></dl>
${errorNotice}
<form method="post" action="${endpoint}">
  ${hidden}<input type="hidden" name="decision" value="approve">
  <label><span>${isEnglish ? 'Six-digit confirmation code' : '6 位确认码'}</span><input name="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" minlength="6" maxlength="6" required aria-describedby="code-help"></label>
  <p id="code-help">${isEnglish ? 'The code is shown only in the OpenBot app.' : '确认码仅显示在 OpenBot 应用中。'}</p>
  <button type="submit">${isEnglish ? 'Approve sign-in' : '批准登录'}</button>
</form>
<form method="post" action="${endpoint}" class="actions">
  ${hidden}<input type="hidden" name="decision" value="deny">
  <button class="danger" type="submit">${isEnglish ? 'Cancel' : '取消登录'}</button>
</form>`;
    return layout({ language, title: isEnglish ? 'Confirm company sign-in' : '确认公司登录', body });
  }

  if (kind === 'complete') {
    return layout({ language, title: language === 'en' ? 'Sign-in complete' : '登录完成', body: `<h1>${language === 'en' ? 'Sign-in complete' : '登录已完成'}</h1><p>${language === 'en' ? 'You can return to the OpenBot app.' : '可以返回 OpenBot 应用。'}</p>` });
  }
  if (kind === 'cancelled') {
    return layout({ language, title: language === 'en' ? 'Sign-in cancelled' : '登录已取消', body: `<h1>${language === 'en' ? 'Sign-in cancelled' : '登录已取消'}</h1><p>${language === 'en' ? 'No sign-in was completed. You can close this page and return to the app.' : '登录未完成。可以关闭此页面并返回应用。'}</p>` });
  }
  return layout({ language, title: language === 'en' ? 'Sign-in could not be completed' : '登录未完成', body: `<h1>${language === 'en' ? 'Sign-in could not be completed' : '登录未完成'}</h1><p>${language === 'en' ? 'Return to the OpenBot app and start a new sign-in request.' : '请返回 OpenBot 应用并重新发起登录。'}</p>` });
}
