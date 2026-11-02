// 服务端渲染的页面。没有一行 JavaScript：表单提交、302 跳转、服务端会话，
// 这样「点了有没有反应」不需要靠前端代码来证明 —— 每个按钮都对应一条真实路由。
//
// 所有第三方文本（人设、摘要、条目名）一律经过 esc()：市场里的条目是别人写的，
// 和主工程「模型结果不当 HTML 信任」是同一条规则。
//
// 连接页的「能不能测」由 connections.mjs 判定，这里只负责渲染 —— 同一件事写在两处，
// 迟早会分叉成「页面给了一个按钮，服务端不认这个请求」。
import { probeCapability } from './connections.mjs';
// 「能不能连」的完整说法只有一份（src/connector.mjs），详情页与连接页都从那里取。
import { describeAvailability } from '../src/connector.mjs';
import { compare } from '../src/semver.mjs';

const esc = (value) => String(value === undefined || value === null ? '' : value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

export { esc };

// 时间一律按本机时区显示。存的是 ISO（UTC），直接摆出来会差 8 小时 ——
// 「11:02 装的」显示成 03:02，用户会以为记错了人。认不出的原样给，不编一个像样的时间。
export function when(value) {
  if (typeof value !== 'string' || value === '') return '';
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return value;
  const pad = (n) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

const KIND_LABEL = { template: 'APP', bundle: '组合包', connector: '连接器' };

// 「现在能不能连」的四档，界面上用同一套标签与颜色。
// 措辞与 src/connector.mjs 的 AVAILABILITY 是两件事：那边是完整说明，这边是三五个字的标签，
// 但 label 必须能对上 availability 的键 —— 测试会逐条比对，漏一档就会静默显示成原始英文。
const AVAILABILITY_LABEL = {
  api: { text: '能连', tone: 'ok' },
  'oauth-app': { text: '要登记应用', tone: 'warn' },
  protocol: { text: '标准协议', tone: 'warn' },
  'no-public-api': { text: '连不上', tone: 'bad' }
};

const STATUS_LABEL = {
  verified: '签名已验证',
  unsigned: '未签名',
  'unverified-key': '签名用的钥匙不在目录里',
  'digest-mismatch': '内容与目录登记的摘要不符',
  invalid: '内容格式不合格',
  failed: '签名验证失败'
};

export const CSS = `
:root{--bg:#f6f7f9;--card:#fff;--ink:#14181d;--muted:#5d6773;--line:#e3e6eb;--brand:#0b63ce;--warn:#a4551a;--bad:#b3261e;--ok:#1a7f45}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
a{color:var(--brand);text-decoration:none}a:hover{text-decoration:underline}
header.top{background:var(--card);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:5}
.bar{max-width:1000px;margin:0 auto;padding:12px 20px;display:flex;align-items:center;gap:18px;flex-wrap:wrap}
.brand{font-weight:700;font-size:17px;color:var(--ink)}
.bar nav{display:flex;gap:16px;margin-left:auto;align-items:center}
.bar nav a{padding:4px 2px;border-bottom:2px solid transparent}
.bar nav a.on{border-color:var(--brand);color:var(--ink);font-weight:600}
.who{color:var(--muted);font-size:13px}
main{max-width:1000px;margin:0 auto;padding:26px 20px 60px}
h1{font-size:24px;margin:0 0 6px}
h2{font-size:18px;margin:28px 0 10px}
h3{font-size:15px;margin:0 0 4px}
p.lede{color:var(--muted);margin:0 0 18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:14px}
.app{display:flex;gap:14px;align-items:flex-start}
.app .logo{flex:0 0 52px;height:52px;border-radius:12px;background:#eef1f5;display:flex;align-items:center;justify-content:center;overflow:hidden}
.app .logo img{width:44px;height:44px;display:block}
.app .logo.empty{border:1px dashed var(--line);background:transparent}
.app .body{min-width:0;flex:1}
.app h3{font-size:16px}
.app h3 a{color:var(--ink)}
.sum{color:var(--muted);font-size:13.5px;margin:4px 0 8px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.meta{color:var(--muted);font-size:12.5px;display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.tag{background:#eef1f5;border-radius:999px;padding:1px 8px;font-size:12px;color:#41505f}
.badge{font-size:12px;padding:1px 7px;border-radius:6px;background:#e7f1fd;color:var(--brand)}
.badge.bundle{background:#f0eafd;color:#5b34c4}
.badge.ok{background:#e6f4ec;color:var(--ok)}
.badge.warn{background:#fdf0e2;color:var(--warn)}
.badge.bad{background:#fbe9e7;color:var(--bad)}
form.search{display:flex;gap:8px;margin:0 0 18px;flex-wrap:wrap}
input[type=search],input[type=email],input[type=password],input[type=text]{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:9px;font:inherit;background:var(--card);color:var(--ink)}
form.search input[type=search]{max-width:320px}
label{display:block;font-size:13px;color:var(--muted);margin:12px 0 6px}
button{font:inherit;padding:9px 16px;border-radius:9px;border:1px solid var(--brand);background:var(--brand);color:#fff;cursor:pointer}
button.ghost{background:transparent;color:var(--brand)}
button.link{border:0;background:transparent;color:var(--brand);padding:0;cursor:pointer;font-size:13px}
.narrow{max-width:420px;margin:40px auto}
.msg{border-radius:9px;padding:10px 12px;font-size:13.5px;margin:0 0 14px}
.msg.err{background:#fbe9e7;color:var(--bad)}
.msg.ok{background:#e6f4ec;color:var(--ok)}
.msg.info{background:#eef1f5;color:var(--muted)}
.note{color:var(--muted);font-size:12.5px;margin-top:10px}
.kv{display:grid;grid-template-columns:120px 1fr;gap:6px 14px;font-size:13.5px}
.kv dt{color:var(--muted)}
.kv dd{margin:0}
pre.persona{white-space:pre-wrap;word-break:break-word;background:#fafbfc;border:1px solid var(--line);border-radius:10px;padding:14px;font:13.5px/1.7 ui-monospace,SFMono-Regular,Menlo,monospace;margin:0;max-height:420px;overflow:auto}
ul.skills{list-style:none;padding:0;margin:0;display:grid;gap:8px}
ul.skills li{border:1px solid var(--line);border-radius:9px;padding:10px 12px;background:#fcfcfd}
ul.skills .d{color:var(--muted);font-size:13px}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600;font-size:12.5px}
.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
.spacer{flex:1}
footer.foot{max-width:1000px;margin:0 auto;padding:0 20px 40px;color:var(--muted);font-size:12.5px}
code{font:12.5px ui-monospace,SFMono-Regular,Menlo,monospace;background:#eef1f5;padding:1px 5px;border-radius:5px}
`;

function layout({ title, account, active, body, notice }) {
  const nav = account
    ? `<nav><a href="/" class="${active === 'market' ? 'on' : ''}">市场</a>
<a href="/connections" class="${active === 'connections' ? 'on' : ''}">连接</a>
<a href="/account" class="${active === 'account' ? 'on' : ''}">我的应用</a>
<span class="who">${esc(account.displayName)} · ${esc(account.email)}</span>
<form method="post" action="/logout" style="display:inline"><input type="hidden" name="_csrf" value="${esc(account.csrf)}"><button class="link" type="submit">退出</button></form></nav>`
    : `<nav><a href="/login">登录</a><a href="/register">注册</a></nav>`;
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · OpenBot 市场</title>
<link rel="stylesheet" href="/static/app.css">
</head><body>
<header class="top"><div class="bar"><span class="brand">OpenBot 市场</span>${nav}</div></header>
<main>${notice || ''}${body}</main>
<footer class="foot">目录与条目在每次请求上重新验签；登录状态只存在这台机器上，口令只以 scrypt 摘要落盘。</footer>
</body></html>`;
}

export function loginPage({ account = null, error = '', email = '', value = 0, next = '' }) {
  const action = next ? `/login?next=${encodeURIComponent(next)}` : '/login';
  const body = `<div class="narrow">
<h1>登录</h1>
<p class="lede">用这台机器上的账号登录，才能下载与查看已装应用。</p>
${error ? `<div class="msg err">${esc(error)}</div>` : ''}
${value ? `<div class="msg info">账号已创建（这台机器上的第 ${esc(value)} 个）。用刚才那个邮箱和口令登录。</div>` : ''}
<div class="card">
<form method="post" action="${esc(action)}">
<label for="email">邮箱</label>
<input id="email" type="email" name="email" value="${esc(email)}" autocomplete="username" required>
<label for="password">口令</label>
<input id="password" type="password" name="password" autocomplete="current-password" required>
<div class="row" style="margin-top:16px"><button type="submit">登录</button><span class="spacer"></span><a href="/register">还没有账号？注册</a></div>
</form>
</div>
<p class="note">连续输错会被暂时锁住；锁定是按邮箱记的，换一台设备也要等。服务重启后需要重新登录 —— 会话只存在内存里，不落盘。</p>
</div>`;
  return layout({ title: '登录', account, active: '', body });
}

export function registerPage({ account = null, error = '', errors = [], email = '', displayName = '' }) {
  const list = errors.length
    ? `<div class="msg err">${errors.map((item) => esc(item)).join('<br>')}</div>`
    : (error ? `<div class="msg err">${esc(error)}</div>` : '');
  const body = `<div class="narrow">
<h1>注册</h1>
<p class="lede">账号保存在运行此市场的设备上，口令只保存加盐摘要。</p>
${list}
<div class="card">
<form method="post" action="/register">
<label for="email">邮箱</label>
<input id="email" type="email" name="email" value="${esc(email)}" autocomplete="username" required>
<label for="displayName">显示名（可不填）</label>
<input id="displayName" type="text" name="displayName" value="${esc(displayName)}" maxlength="40">
<label for="password">口令</label>
<input id="password" type="password" name="password" autocomplete="new-password" required>
<label for="password2">再输一次</label>
<input id="password2" type="password" name="password2" autocomplete="new-password" required>
<div class="row" style="margin-top:16px"><button type="submit">创建账号</button><span class="spacer"></span><a href="/login">已有账号，去登录</a></div>
</form>
</div>
<p class="note">口令至少 10 个字符。服务器只保存加盐的 scrypt 摘要 —— 明文不落盘、不进日志。</p>
</div>`;
  return layout({ title: '注册', account, active: '', body });
}

function logoNode(id, size = 52) {
  const slug = String(id).split('/').pop();
  if (!/^[a-z0-9-]+$/.test(slug)) return `<span class="logo empty" aria-hidden="true" style="width:${size}px;height:${size}px"></span>`;
  return `<span class="logo"><img src="/logo/${esc(slug)}.svg" alt="" width="${size - 8}" height="${size - 8}" loading="lazy"></span>`;
}

function versionLine(entry) {
  const usable = entry.versions.filter((v) => v.status === 'verified' && v.revoked !== true);
  if (usable.length === 0) return `<span class="badge bad">暂不可用</span>`;
  const latest = usable[usable.length - 1];
  return `v${esc(latest.version)}${entry.versions.length > 1 ? ` · ${entry.versions.length} 个版本` : ''}`;
}

export function marketPage({ snap, q = '', kind = 'all', account, installedIds = new Set(), desktop = false }) {
  const entries = snap.entries.filter((entry) => {
    if (kind !== 'all' && entry.kind !== kind) return false;
    if (!q) return true;
    const hay = `${entry.name} ${entry.id} ${entry.summary} ${(entry.tags || []).join(' ')}`.toLowerCase();
    return hay.includes(q.toLowerCase());
  });
  const cards = entries.map((entry) => `<article class="card app">
${logoNode(entry.id)}
<div class="body">
<h3><a href="/app/${encodeURIComponent(entry.id)}">${esc(entry.name)}</a></h3>
<div class="sum">${esc(entry.summary)}</div>
<div class="meta">
<span class="badge ${entry.kind === 'bundle' ? 'bundle' : ''}">${esc(KIND_LABEL[entry.kind] || entry.kind)}</span>
<span>${versionLine(entry)}</span>
${(entry.tags || []).slice(0, 3).map((tag) => `<span class="tag">${esc(tag)}</span>`).join('')}
${installedIds.has(entry.id) ? `<span class="badge ok">${desktop ? '已安装' : '已获取配置'}</span>` : ''}
</div></div></article>`).join('');

  const body = `<h1>市场</h1>
<p class="lede">${snap.entries.length} 个条目（${snap.entries.filter((e) => e.kind === 'template').length} 个 APP、${snap.entries.filter((e) => e.kind === 'bundle').length} 个组合包、${snap.entries.filter((e) => e.kind === 'connector').length} 个连接器），${snap.installable} 个可下载版本。目录签名：<strong>${esc(snap.registrySignature.keyId)}</strong>，${esc(snap.lifetime.line)}。</p>
${snap.lifetime.state !== 'valid' ? `<div class="msg err">这份目录的签名${esc(snap.lifetime.state === 'expired' ? '已经过期' : '还不能当依据')}：${esc(snap.lifetime.line)}。过期不等于内容有假，但这期间作者的撤回可能还没生效。</div>` : ''}
${snap.problems.length ? `<div class="msg info">有 ${snap.problems.length} 个版本当前不可下载：${snap.problems.map((p) => `${esc(p.at)}（${esc(STATUS_LABEL[p.status] || p.status)}）`).join('、')}。</div>` : ''}
<form class="search" method="get" action="/">
<input type="search" name="q" value="${esc(q)}" placeholder="搜名字、id、标签" aria-label="搜索">
<select name="kind" style="font:inherit;padding:9px 10px;border-radius:9px;border:1px solid var(--line);background:#fff">
<option value="all"${kind === 'all' ? ' selected' : ''}>全部</option>
<option value="template"${kind === 'template' ? ' selected' : ''}>APP</option>
<option value="bundle"${kind === 'bundle' ? ' selected' : ''}>组合包</option>
<option value="connector"${kind === 'connector' ? ' selected' : ''}>连接器</option>
</select>
<button type="submit">筛选</button>
</form>
${cards ? `<div class="grid">${cards}</div>` : '<div class="card">没有匹配的条目。</div>'}
<p class="note">${desktop ? '安装会在当前 OpenBot 创建实例，并把实际版本记到「我的应用」。工具和容器权限仍需单独开启。' : '这里提供配置获取与下载记录。下载不会创建桌面实例；从 OpenBot 的 Bot 市场可以直接安装。'}</p>`;
  return layout({ title: '市场', account, active: 'market', body });
}

function desktopActionForm(entry, version, account, installed = null, primary = false) {
  if (!account || !version || version.status !== 'verified' || version.revoked === true || entry.kind === 'connector') return '';
  const actual = installed?.schema === 'openbot.market.installed/1' ? installed : null;
  const direction = actual ? compare(version.version, actual.version) : null;
  const action = direction === 1 ? 'upgrade' : direction === -1 ? 'rollback' : 'install';
  const label = action === 'upgrade' ? `升级到 v${version.version}`
    : action === 'rollback' ? `回退到 v${version.version}`
      : actual ? '再次安装' : primary ? '安装到 OpenBot' : `安装 v${version.version}`;
  return `<form method="post" action="/${action}"><input type="hidden" name="_csrf" value="${esc(account.csrf)}"><input type="hidden" name="id" value="${esc(entry.id)}"><input type="hidden" name="version" value="${esc(version.version)}"><button type="submit">${esc(label)}</button></form>`;
}

function desktopVersionActions(entry, account, installed) {
  if (!entry || installed?.schema !== 'openbot.market.installed/1') return '';
  const available = entry.versions.filter((version) => version.status === 'verified' && version.revoked !== true)
    .slice().sort((a, b) => -(compare(a.version, b.version) || 0));
  const newer = available.find((version) => compare(version.version, installed.version) === 1);
  const older = available.find((version) => compare(version.version, installed.version) === -1);
  return [newer, older].filter(Boolean).map((version) => desktopActionForm(entry, version, account, installed)).join('');
}

export function appPage({ entry, version, manifest, snap, account, installed = null, error = '', notice = '', desktop = false }) {
  const slug = entry.id.split('/').pop();
  const persona = manifest && manifest.bot && manifest.bot.persona ? manifest.bot.persona : '';
  const skills = manifest && manifest.bot && Array.isArray(manifest.bot.skills) ? manifest.bot.skills : [];
  const shared = manifest && Array.isArray(manifest.sharedSkills) ? manifest.sharedSkills : [];
  const guidance = manifest && manifest.guidance ? manifest.guidance : null;
  const members = manifest && Array.isArray(manifest.templates) ? manifest.templates : [];
  const workflow = manifest && Array.isArray(manifest.workflow) ? manifest.workflow : [];
  const downloadable = version && version.status === 'verified' && version.revoked !== true;
  // 连接器不是机器人：它的详情页不摆「下载到这个账号」与权限表 —— 那两处说的是
  // 「装进实例」这件事，而连接器根本不进实例。换成它自己的四项事实。
  const isConnector = entry.kind === 'connector';
  const connectorBlock = isConnector && manifest ? (() => {
    const badge = AVAILABILITY_LABEL[manifest.availability] || { text: manifest.availability, tone: 'warn' };
    const fields = Array.isArray(manifest.auth && manifest.auth.fields) ? manifest.auth.fields : [];
    const actions = Array.isArray(manifest.actions) ? manifest.actions : [];
    const steps = Array.isArray(manifest.manualSteps) ? manifest.manualSteps : [];
    const limits = Array.isArray(manifest.limitations) ? manifest.limitations : [];
    return `<div class="card" style="margin-top:14px">
<div class="row"><div><strong>能连吗：</strong><span class="badge ${badge.tone}">${esc(badge.text)}</span>
<span class="meta">· ${esc(describeAvailability(manifest.availability))}</span></div><span class="spacer"></span>
<a href="/connections#${esc(slug)}">去「连接」页</a></div>
<p class="note" style="margin:10px 0 0">连接器不装进实例，也没有「下载后生效」这回事。凭据在「连接」页填，读完由 bot 通过宿主调用它。</p>
</div>
<h2>要什么凭据</h2>
<div class="card"><dl class="kv">${fields.map((f) => `<dt>${esc(f.label)}</dt><dd>${f.sensitive ? '按口令处理，界面打码、不回填' : '可明文显示'}${f.hint ? `<div class="meta">${esc(f.hint)}</div>` : ''}</dd>`).join('') || '<dt>凭据</dt><dd>这条不需要凭据</dd>'}</dl>
${manifest.auth && manifest.auth.note ? `<p class="note" style="margin:10px 0 0">${esc(manifest.auth.note)}</p>` : ''}</div>
${actions.length ? `<h2>能做什么</h2><div class="card"><ul class="skills">${actions.map((a) => `<li><h3>${esc(a.name)} <span class="meta">${a.verb === 'write' ? '会改东西' : '只读'}</span></h3><div class="d">${esc(a.summary || '')}</div></li>`).join('')}</ul></div>` : ''}
${steps.length ? `<h2>手动怎么走</h2><div class="card"><ol style="margin:0;padding-left:20px">${steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol></div>` : ''}
${limits.length ? `<h2>连上之后也做不到什么</h2><div class="card"><ul style="margin:0;padding-left:20px">${limits.map((l) => `<li class="meta">${esc(l)}</li>`).join('')}</ul></div>` : ''}`;
  })() : '';

  const versionRows = entry.versions.slice().reverse().map((item) => `<tr>
<td><code>${esc(item.version)}</code></td>
<td>${item.status === 'verified' ? `<span class="badge ok">${esc(STATUS_LABEL.verified)}</span>` : `<span class="badge bad">${esc(STATUS_LABEL[item.status] || item.status)}</span>`}</td>
<td>${item.revoked === true ? '<span class="badge warn">已撤回</span>' : ''}</td>
<td>${esc(item.publishedAt || '')}</td>
<td>${item.status === 'verified' && item.revoked !== true ? `<a href="/app/${encodeURIComponent(entry.id)}/download/${encodeURIComponent(item.version)}">下载配置</a>${desktop ? desktopActionForm(entry, item, account, installed) : ''}` : `<span class="meta">${esc(item.reason || '')}</span>`}</td>
</tr>`).join('');

  const body = `<p><a href="/">← 回市场</a></p>
<div class="card app">
${logoNode(entry.id, 72)}
<div class="body">
<h1 style="font-size:22px;margin-bottom:2px">${esc(entry.name)}</h1>
<div class="meta">
<span class="badge ${entry.kind === 'bundle' ? 'bundle' : ''}">${esc(KIND_LABEL[entry.kind] || entry.kind)}</span>
<code>${esc(entry.id)}</code>
<span>作者 ${esc(entry.publisher && entry.publisher.name || '')}</span>
<span class="badge ok">签名 ${esc(entry.publisher && entry.publisher.keyId || '')}</span>
</div>
<p class="sum" style="margin-top:10px;-webkit-line-clamp:unset">${esc(entry.summary)}</p>
</div></div>
${error ? `<div class="msg err" style="margin-top:14px">${esc(error)}</div>` : ''}
${notice ? `<div class="msg ok" style="margin-top:14px">${esc(notice)}</div>` : ''}
${version && downloadable && !isConnector ? `<div class="card" style="margin-top:14px">
<div class="row"><div>
<strong>这一版：</strong> <code>${esc(version.version)}</code>
<span class="meta">· ${esc(version.integrity)}</span>
</div><span class="spacer"></span>
${account
    ? desktop ? desktopActionForm(entry, version, account, installed, true)
      : `<form method="post" action="/install"><input type="hidden" name="_csrf" value="${esc(account.csrf)}"><input type="hidden" name="id" value="${esc(entry.id)}"><input type="hidden" name="version" value="${esc(version.version)}"><button type="submit">${installed ? '重新获取配置' : '获取配置并记账'}</button></form>`
    : `<a href="/login">登录后下载</a>`}
<a class="meta" href="/app/${encodeURIComponent(entry.id)}/download/${encodeURIComponent(version.version)}">直接下载这一份</a>
</div>
${installed ? `<p class="note">${installed.schema === 'openbot.market.installed/1' ? `已安装到 OpenBot：v${esc(installed.version)}，${installed.bots.length} 个实例` : `已获取配置：v${esc(installed.version)}，尚无桌面安装回执`}（${esc(when(installed.updatedAt || installed.firstAt))}，第 ${esc(installed.times)} 次）。</p>` : ''}
</div>` : ''}
${manifest && manifest.description ? `<h2>说明</h2><div class="card"><p style="margin:0">${esc(manifest.description)}</p></div>` : ''}
${persona && !isConnector ? `<h2>人设（装进去的就是这段）</h2><pre class="persona">${esc(persona)}</pre>` : ''}
${connectorBlock}
${guidance && guidance.welcome ? `<h2>装完的第一句话</h2><div class="card"><p style="margin:0 0 10px">${esc(guidance.welcome)}</p>
${Array.isArray(guidance.quickPrompts) && guidance.quickPrompts.length ? `<div class="meta">${guidance.quickPrompts.map((p) => `<span class="tag">${esc(p)}</span>`).join('')}</div>` : ''}
${Array.isArray(guidance.taskExamples) && guidance.taskExamples.length ? `<ul class="skills" style="margin-top:12px">${guidance.taskExamples.map((ex) => `<li><h3>${esc(ex.title || '')}</h3><div class="d">${esc(ex.prompt || '')}</div></li>`).join('')}</ul>` : ''}
</div>` : ''}
${skills.length || shared.length ? `<h2>技能卡</h2><ul class="skills">${[...skills, ...shared].map((skill) => `<li><h3>${esc(skill.name)}</h3><div class="d">${esc(skill.desc)}</div></li>`).join('')}</ul>` : ''}
${members.length ? `<h2>这个组合包装了谁</h2><div class="card"><table><thead><tr><th>成员</th><th>范围</th><th>角色</th></tr></thead><tbody>
${members.map((m) => `<tr><td><a href="/app/${encodeURIComponent(m.id)}">${esc(m.instanceName || m.id)}</a><div class="meta"><code>${esc(m.id)}</code></div></td><td><code>${esc(m.range)}</code></td><td>${esc(m.role || '')}</td></tr>`).join('')}
</tbody></table></div>` : ''}
${workflow.length ? `<h2>怎么用</h2><div class="card"><ol style="margin:0;padding-left:20px">${workflow.map((step) => `<li>${esc(step)}</li>`).join('')}</ol></div>` : ''}
${isConnector ? '' : `<h2>权限与状态</h2>
<div class="card"><dl class="kv">
<dt>工具</dt><dd>${manifest && manifest.permissions && manifest.permissions.tools ? '声明要用' : '不需要'}（安装本身不授予任何权限）</dd>
<dt>容器</dt><dd>${manifest && manifest.permissions && manifest.permissions.container ? '需要' : '不需要'}</dd>
<dt>屏幕</dt><dd>${manifest && manifest.permissions && manifest.permissions.screen ? '需要' : '不需要'}</dd>
<dt>兼容</dt><dd><code>OpenBot ${esc(manifest && manifest.openbot || '')}</code></dd>
<dt>状态格式</dt><dd>${manifest && manifest.state ? `v${esc(manifest.state.version)} · ${esc(manifest.state.note || '')}` : '没声明（回退时无法判断旧版读不读得懂）'}</dd>
<dt>许可</dt><dd>${esc(manifest && manifest.license || '')}</dd>
</dl></div>`}
<h2>所有版本</h2>
<div class="card"><table><thead><tr><th>版本</th><th>校验</th><th>状态</th><th>发布</th><th></th></tr></thead><tbody>${versionRows}</tbody></table></div>
<p class="note">下载的内容是 <code>${esc(slug)}</code> 这一版的原始 JSON，随目录里登记的摘要一起校验；每次下载都会重算一遍摘要。</p>`;
  return layout({ title: entry.name, account, active: 'market', body });
}

/**
 * 连接页：市场里唯一一处「真的会发请求」的地方。
 *
 * 只有声明了 `probe` 的条目才给表单 —— 剩下三档（标准协议、要登记应用、没有公开接口）
 * 一律只给说明与手动步骤。这条规矩不是设计偏好：给一个必然失败的按钮，
 * 用户会以为是自己的凭据填错了，然后一遍遍换令牌。
 *
 * 凭据值在这里一律不回填（`value` 永远空）。能看见的只有「还差哪个字段没填」，
 * 那不是凭据，是字段名。
 */
export function connectionsPage({ items = [], account, result = null, submittedId = '' }) {
  const tone = (availability) => AVAILABILITY_LABEL[availability] || { text: availability || '未知', tone: 'warn' };

  const card = ({ entry, manifest, version }) => {
    const availability = (manifest && manifest.availability) || entry.availability;
    const badge = tone(availability);
    const capability = probeCapability(manifest || {});
    const fields = manifest && manifest.auth && Array.isArray(manifest.auth.fields) ? manifest.auth.fields : [];
    const actions = manifest && Array.isArray(manifest.actions) ? manifest.actions : [];
    const steps = manifest && Array.isArray(manifest.manualSteps) ? manifest.manualSteps : [];
    const limits = manifest && Array.isArray(manifest.limitations) ? manifest.limitations : [];
    const justTried = result && submittedId === entry.id;

    const form = capability.testable && account
      ? `<form method="post" action="/connections" style="margin-top:12px">
<input type="hidden" name="_csrf" value="${esc(account.csrf)}">
<input type="hidden" name="id" value="${esc(entry.id)}">
${fields.map((field) => `<label for="f_${esc(entry.id)}_${esc(field.key)}">${esc(field.label)}</label>
<input id="f_${esc(entry.id)}_${esc(field.key)}" name="cred_${esc(field.key)}" type="${field.sensitive ? 'password' : 'text'}" autocomplete="off" spellcheck="false" placeholder="${esc(field.placeholder || '')}">
${field.hint ? `<p class="note" style="margin:4px 0 0">${esc(field.hint)}</p>` : ''}`).join('')}
<div class="row" style="margin-top:12px"><button type="submit">测一下</button><span class="spacer"></span><span class="meta">${manifest?.auth?.type === 'oauth2' ? 'App Secret 仅用于本次请求；访问令牌在服务内存短期缓存，不落盘' : '凭据只在这一个请求里用一次，不落盘'}</span></div>
</form>`
      : capability.testable
        ? '<p class="note" style="margin-top:12px"><a href="/login">登录后可以在这里当场测</a>。</p>'
        : `<p class="note" style="margin-top:12px">${esc(capability.why)}。</p>`;

    const resultBox = justTried
      ? `<div class="msg ${result.ok ? 'ok' : 'err'}">${esc(result.detail)}${result.status ? ` <span class="meta">（HTTP ${esc(result.status)}）</span>` : ''}</div>`
      : '';

    return `<section class="card" id="${esc(entry.id.split('/').pop())}" style="margin-bottom:14px">
<div class="app">${logoNode(entry.id, 52)}<div class="body">
<h3><a href="/app/${encodeURIComponent(entry.id)}">${esc(entry.name)}</a></h3>
<div class="sum">${esc(entry.summary)}</div>
<div class="meta">
<span class="badge ${badge.tone}">${esc(badge.text)}</span>
<code>${esc((manifest && manifest.service) || '')}</code>
${version ? `<span>v${esc(version.version)}</span>` : ''}
</div></div></div>
${resultBox}
${availability === 'no-public-api' ? '<p class="note" style="margin-top:10px">这条连不上，下面是可以手动走的路。</p>' : ''}
${form}
${steps.length ? `<details style="margin-top:10px"><summary>手动怎么走（${steps.length} 步）</summary><ol style="margin:8px 0 0;padding-left:20px">${steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol></details>` : ''}
${actions.length ? `<details style="margin-top:6px"><summary>能做什么（${actions.length} 项）</summary><ul class="skills" style="margin-top:8px">${actions.map((a) => `<li><h3>${esc(a.name)} <span class="meta">${a.verb === 'write' ? '会改东西' : '只读'}</span></h3><div class="d">${esc(a.summary || '')}</div></li>`).join('')}</ul></details>` : ''}
${limits.length ? `<details style="margin-top:6px"><summary>连上之后也做不到什么（${limits.length} 条）</summary><ul style="margin:8px 0 0;padding-left:20px">${limits.map((l) => `<li class="meta">${esc(l)}</li>`).join('')}</ul></details>` : ''}
</section>`;
  };

  const groups = [
    { key: 'api', title: '有公开接口：填凭据就能连' },
    { key: 'oauth-app', title: '要先在对方平台登记应用' },
    { key: 'protocol', title: '标准协议（IMAP / SMTP 这类）' },
    { key: 'no-public-api', title: '连不上：只能手动导出或剪贴' }
  ];
  const grouped = groups.map((group) => ({
    ...group,
    rows: items.filter((item) => ((item.manifest && item.manifest.availability) || item.entry.availability) === group.key)
  })).filter((group) => group.rows.length > 0);
  // 认得不了的 availability 不能从页面上消失：那正是一个「该修清单」的信号
  const known = new Set(groups.map((g) => g.key));
  const stragglers = items.filter((item) => !known.has((item.manifest && item.manifest.availability) || item.entry.availability));

  const body = `<h1>连接</h1>
<p class="lede">${items.length} 个连接器。这里如实分开四档：有接口的当场能测，要登记应用的先说去哪登记，标准协议的这里测不了，没有接口的直接说连不上、给手动办法。连接器不装进实例 —— 它描述的是「要什么凭据、连哪个域名、能做什么」，真正拿凭据去调的那一步在桌面端那一侧。</p>
${result && result.stage === 'done' && result.ok ? `<div class="msg ok">${esc(result.detail)}</div>` : ''}
${grouped.map((group) => `<h2>${esc(group.title)}</h2>${group.rows.map(card).join('')}`).join('')}
${stragglers.length ? `<h2>认不出的类别</h2>${stragglers.map(card).join('')}` : ''}
${items.length === 0 ? '<div class="card">这份目录里还没有连接器。</div>' : ''}
<p class="note">凭据不写库、不进日志、不回填到表单。App Secret 仅用于本次请求；换取的访问令牌在服务内存短期缓存，退出账号或服务关闭后清除。</p>`;
  return layout({ title: '连接', account, active: 'connections', body });
}

export function accountPage({ account, installs = [], events = [], entriesById = new Map(), notice = '', error = '', sessionCount = 1, desktop = false }) {
  const actualCount = installs.filter((item) => item.schema === 'openbot.market.installed/1').length;
  const rows = installs.map((item) => {
    const entry = entriesById.get(item.id);
    const downloadable = entry?.versions.some((version) => version.version === item.version && version.status === 'verified' && version.revoked !== true);
    return `<tr>
<td>${entry ? `<a href="/app/${encodeURIComponent(item.id)}">${esc(entry.name)}</a>` : esc(item.id)}<div class="meta"><code>${esc(item.id)}</code></div></td>
<td><code>${esc(item.version)}</code></td>
<td>${item.schema === 'openbot.market.installed/1' ? `${item.bots.length} 个实例` : '配置记录'}</td>
<td>${esc(item.times)} 次</td>
<td>${esc(when(item.updatedAt || item.firstAt))}</td>
<td>${downloadable ? `<a href="/app/${encodeURIComponent(item.id)}/download/${encodeURIComponent(item.version)}">下载配置</a>` : '<span class="meta">此版本暂不可下载</span>'}${desktop ? desktopVersionActions(entry, account, item) : ''}</td>
</tr>`;
  }).join('');

  const eventRows = events.map((event) => `<tr><td>${esc(when(event.at))}</td><td>${esc(EVENT_LABEL[event.type] || event.type)}</td><td class="meta">${esc(event.detail || '')}</td></tr>`).join('');

  const body = `<h1>我的应用</h1>
<p class="lede">${esc(account.displayName)} · ${esc(account.email)} · 注册于 ${esc(when(account.createdAt))}</p>
${notice ? `<div class="msg ok">${esc(notice)}</div>` : ''}
${error ? `<div class="msg err">${esc(error)}</div>` : ''}
<h2>${actualCount ? `桌面已安装 ${actualCount} 个${installs.length > actualCount ? ` · 已获取配置 ${installs.length - actualCount} 个` : ''}` : `已获取配置 ${installs.length} 个`}</h2>
${installs.length ? `<div class="card"><table><thead><tr><th>应用</th><th>版本</th><th>实例</th><th>次数</th><th>最近</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`
    : '<div class="card">还没有下载过任何应用。<a href="/">去市场看看</a>。</div>'}
<h2>这台账号的会话</h2>
<div class="card"><p style="margin:0">当前共 ${esc(sessionCount)} 个有效会话。改口令会把其它设备的会话全部作废，只留当前这台。</p></div>
<h2>改口令</h2>
<div class="card"><form method="post" action="/account/password">
<input type="hidden" name="_csrf" value="${esc(account.csrf)}">
<label for="currentPassword">当前口令</label>
<input id="currentPassword" type="password" name="currentPassword" autocomplete="current-password" required>
<label for="newPassword">新口令</label>
<input id="newPassword" type="password" name="newPassword" autocomplete="new-password" required>
<div class="row" style="margin-top:16px"><button type="submit">改口令</button></div>
</form></div>
<h2>最近发生了什么</h2>
<div class="card">${eventRows ? `<table><thead><tr><th>时间</th><th>动作</th><th>说明</th></tr></thead><tbody>${eventRows}</tbody></table>` : '<p style="margin:0">还没有记录。</p>'}</div>`;
  return layout({ title: '我的应用', account, active: 'account', body });
}

const EVENT_LABEL = {
  register: '注册',
  login: '登录',
  'login-failed': '登录失败',
  logout: '退出',
  install: '获取配置',
  'desktop-install': '桌面安装',
  'desktop-upgrade': '桌面升级',
  'desktop-rollback': '桌面回退',
  'password-change': '改口令'
};

export function errorPage({ status, title, detail = '', account = null }) {
  const body = `<div class="narrow"><h1>${esc(title)}</h1>${detail ? `<div class="msg err">${esc(detail)}</div>` : ''}
<p>${account ? '<a href="/">回市场</a>' : '<a href="/login">去登录</a>'}</p></div>`;
  return layout({ title, account, active: '', body });
}

/** 目录验不过时的页面。这里**不列条目**：说不清来源的东西不该出现在市场上。 */
export function unavailablePage({ code, detail, account = null }) {
  const body = `<div class="narrow"><h1>市场暂时不提供内容</h1>
<div class="msg err">目录没有通过校验：${esc(detail)}</div>
<p class="lede">这一页不列任何条目。目录签名不过时列出「看起来正常」的应用，等于让人下载来历不明的东西。</p>
<p><code>${esc(code)}</code></p>
<p>修好目录后刷新即可（服务每 5 秒重新读一次盘）。检查命令：<code>node market/scripts/market.mjs verify</code></p>
<p>${account ? '<a href="/account">我的应用</a>' : '<a href="/login">登录</a>'}</p></div>`;
  return layout({ title: '目录未通过校验', account, active: '', body });
}

export function describeStatus(status) {
  return STATUS_LABEL[status] || status;
}
