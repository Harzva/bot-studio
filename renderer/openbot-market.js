(function (root) {
  'use strict';
  var api, dialog, list, detail, status, search, tabs, opener, callbacks;
  var tab = 'plugins', selected = '', plugins = [], templates = [], inventory = { installed: [], bots: [] };
  var epoch = 0, busy = false, sourceNote = '', loading = false;
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function button(text, action, cls) { var b = el('button', cls || '', text); b.type = 'button'; b.addEventListener('click', action); return b; }
  function message(text, error) { status.textContent = text || ''; status.dataset.error = error ? 'true' : 'false'; }
  async function request(promise) { var r = await promise; if (!r || !r.ok) throw new Error(r && r.message || '请求未完成，请重试'); return r.data; }
  function close() { epoch++; dialog.close(); if (opener && opener.isConnected) opener.focus(); }
  function items() { return tab === 'plugins' ? plugins : templates; }
  function key(item) { return item.packageName || item.id; }
  function installed(item) { return inventory.installed.filter(function (r) { return r.packageName === item.packageName; }); }
  async function load(refresh) {
    var id = ++epoch; loading = true; message('正在连接市场…'); renderList();
    try {
      var results = await Promise.allSettled([request(api.marketStatus()), request(tab === 'plugins' ? api.marketDiscover({ refresh: !!refresh }) : api.marketTemplates())]);
      if (id !== epoch || !dialog.open) return;
      if (results[0].status === 'rejected') throw results[0].reason;
      inventory = results[0].value;
      if (results[1].status === 'rejected') {
        if (tab === 'plugins') plugins = inventory.entries;
        throw results[1].reason;
      }
      var result = [inventory, results[1].value];
      if (tab === 'plugins') {
        plugins = result[1].entries;
        sourceNote = 'DSH Market · 本次开放 ' + plugins.length + ' 款已适配工具插件';
      } else { templates = result[1].entries; sourceNote = 'Awesome Bot · ' + templates.length + ' 份角色模板'; }
      loading = false; message(sourceNote); render();
    } catch (error) { if (id === epoch && dialog.open) { loading = false; message(error.message, true); render(); } }
  }
  async function mutate(action, success) {
    if (busy) return;
    busy = true; var id = epoch; message('正在处理，请稍候…'); renderDetail();
    try {
      var result = await request(action());
      var fresh = await request(api.marketStatus());
      inventory = fresh;
      if (id === epoch && dialog.open) message(result.warning || success);
    } catch (error) { if (id === epoch && dialog.open) message(error.message, true); }
    finally { busy = false; if (dialog.open) render(); }
  }
  function renderList() {
    list.replaceChildren();
    var query = search.value.trim().toLowerCase();
    var rows = items().filter(function (item) { return [item.title || item.name, item.description || item.summary, key(item)].join(' ').toLowerCase().includes(query); });
    if (!rows.some(function (item) { return key(item) === selected; })) selected = rows[0] ? key(rows[0]) : '';
    rows.forEach(function (item) {
      var row = button('', function () { selected = key(item); render(); }); row.className = 'ob-market-row'; row.dataset.marketId = key(item);
      row.setAttribute('aria-current', String(selected === key(item)));
      row.append(el('strong', '', item.title || item.name), el('span', '', tab === 'plugins' ? installed(item).length ? '已安装' : '工具插件' : item.summary));
      list.append(row);
    });
    if (!rows.length) list.append(el('p', 'ob-market-note', loading ? '正在读取目录…' : query ? '没有找到匹配项。试试更短的关键词。' : '目录尚未加载。可点击“刷新”重试。'));
  }
  function renderDetail() {
    detail.replaceChildren();
    var item = items().find(function (item) { return key(item) === selected; });
    if (!item) { detail.append(el('p', 'ob-market-note', '选择一项，查看用途与使用方式。')); return; }
    detail.append(el('h3', '', item.title || item.name), el('p', 'ob-market-description', item.description || item.summary));
    if (tab === 'templates') {
      detail.append(el('p', 'ob-market-note', 'Awesome Bot · ' + item.version + ' · ' + item.license + ' · ' + item.author));
      var requirements = el('ul', 'ob-market-requirements'); item.requirements.forEach(function (r) { requirements.append(el('li', '', r)); }); detail.append(requirements);
      var persona = el('details', 'ob-market-advanced'); persona.append(el('summary', '', '查看完整职责'), el('p', 'ob-market-persona', item.persona)); detail.append(persona);
      var create = button('用此模板新建 Bot', function () { close(); callbacks.createTemplate(item); }, 'ob-market-primary');
      detail.append(create, el('p', 'ob-market-note', '进入新建页后可修改名称和模型。模板不会连接账号、授予工具权限或替换主脑。'));
      return;
    }
    detail.append(el('p', 'ob-market-note', item.packageName + ' · ' + item.license));
    var latest = item.versions[0], records = installed(item), current = records.find(function (r) { return r.version === latest; });
    if (!current && latest) {
      var install = button(records.length ? '安装更新 · ' + latest : '安装 · ' + latest, function () {
        mutate(function () { return api.marketInstall({ packageName: item.packageName, version: latest }); }, '已安装。选择要使用它的 Bot。');
      }, 'ob-market-primary'); install.disabled = busy; detail.append(install);
    }
    if (!latest) detail.append(el('p', 'ob-market-note', '当前市场版本尚未通过兼容审阅；已有版本仍可管理。'));
    detail.append(el('p', 'ob-market-note', '第三方插件将在本机运行。安装后按 Bot 分配；实际调用仍遵循 OpenBot 审批。'));
    records.slice().reverse().forEach(function (record) {
      var section = el('section', 'ob-market-version'); section.dataset.version = record.version;
      var heading = el('div', 'ob-market-version-head'); heading.append(el('h4', '', '已安装 ' + record.version));
      var remove = button('卸载', function () { mutate(function () { return api.marketUninstall({ packageName: item.packageName, version: record.version }); }, '已卸载此版本。'); });
      remove.disabled = busy || record.assigned.length > 0; remove.title = record.assigned.length ? '先取消全部分配，再卸载' : '删除本机插件文件'; heading.append(remove); section.append(heading);
      section.append(el('p', 'ob-market-note', '分配给 Bot' + (records.length > 1 ? ' · 选择新版本会替换该 Bot 的旧版本' : '')));
      var bots = inventory.bots.slice(); record.assigned.forEach(function (a) { if (!bots.some(function (b) { return b.id === a.botId; })) bots.push({ id: a.botId, name: '已移除的 Bot（' + a.botId + '）', eligible: false }); });
      bots.forEach(function (bot) {
        var assigned = record.assigned.some(function (a) { return a.botId === bot.id; });
        var row = el('div', 'ob-market-bot'), label = el('label'); var checkbox = el('input'); checkbox.type = 'checkbox'; checkbox.checked = assigned; checkbox.dataset.botId = bot.id;
        checkbox.disabled = busy || bot.busy || (!assigned && !bot.eligible);
        checkbox.addEventListener('change', function () { var enabled = checkbox.checked; mutate(function () { return api.marketAssign({ packageName: item.packageName, version: record.version, botId: bot.id, enabled: enabled }); }, enabled ? '已分配给 ' + bot.name : '已取消分配。'); });
        label.append(checkbox, el('span', '', bot.name)); row.append(label);
        if (assigned && bot.eligible) { var use = button('试用', function () { close(); callbacks.tryPlugin(bot.id, item.example); }); use.disabled = busy || bot.busy; row.append(use); }
        else if (!bot.eligible) row.append(el('span', 'ob-market-note', '需本机 DSH 与工具权限'));
        else if (bot.busy) row.append(el('span', 'ob-market-note', '执行中'));
        section.append(row);
      });
      detail.append(section);
    });
    var advanced = el('details', 'ob-market-advanced'); advanced.append(el('summary', '', '版本与来源'),
      el('p', 'ob-market-note', '来源：dshmarket.com · 上游版本：' + item.upstreamVersion), el('p', 'ob-market-note', '工具：' + item.tool), el('p', 'ob-market-note', item.repository),
      el('p', 'ob-market-note', '安装需要本机 Node.js 22+ 与 npm。新版本经审阅后开放；DSH 专属网页组件不在 OpenBot 中加载。'));
    detail.append(advanced);
  }
  function render() { renderList(); renderDetail(); }
  function init(options) {
    if (dialog) return; api = options.bridge; callbacks = options;
    dialog = el('dialog', 'ob-market'); dialog.id = 'ob-market'; dialog.setAttribute('aria-labelledby', 'ob-market-title');
    var header = el('header'); var title = el('h2', '', '市场'); title.id = 'ob-market-title'; header.append(title, button('关闭', close));
    tabs = el('nav', 'ob-market-tabs'); tabs.setAttribute('aria-label', '市场类型');
    ['plugins', 'templates'].forEach(function (id) { var b = button(id === 'plugins' ? '工具插件' : 'Bot 模板', function () {
      if (busy || tab === id) return; tab = id; selected = ''; search.value = ''; syncTabs(); render(); load(false);
    }); b.dataset.tab = id; tabs.append(b); });
    search = el('input'); search.type = 'search'; search.placeholder = '搜索市场'; search.setAttribute('aria-label', '搜索市场'); search.addEventListener('input', function () { render(); });
    var refresh = button('刷新', function () { if (!busy) load(true); }); refresh.id = 'ob-market-refresh';
    var toolbar = el('div', 'ob-market-toolbar'); toolbar.append(tabs, search, refresh);
    var body = el('div', 'ob-market-body'); list = el('div', 'ob-market-list'); list.setAttribute('aria-label', '市场条目'); detail = el('article', 'ob-market-detail'); body.append(list, detail);
    status = el('p', 'ob-market-status'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    dialog.append(header, toolbar, body, status); dialog.addEventListener('cancel', function (event) { event.preventDefault(); close(); }); document.body.append(dialog); syncTabs();
  }
  function syncTabs() { tabs.querySelectorAll('button').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.tab === tab)); }); }
  root.OpenBotMarket = { init: init, open: function (options) { opener = options && options.opener || document.activeElement; dialog.showModal(); render(); search.focus(); load(false); } };
})(window);
