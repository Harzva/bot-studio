(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.OpenBotAppCatalog = api;
})(typeof window === 'object' ? window : null, function () {
  'use strict';

  // This directory describes integration availability. Only the original three
  // cards own live configuration; a catalog entry cannot grant access or log in.
  var existingIds = Object.freeze(['telegram', 'weixin', 'feishu']);
  function entry(id, name, category, description, guideUrl, supportLevel, options) {
    options = options || {};
    return Object.freeze({
      id: id, name: name, category: category, description: description,
      logo: 'assets/app-logos/' + id + (options.logoExtension || (id === 'feishu' ? '.png' : '.svg')),
      guideUrl: guideUrl, supportLevel: supportLevel || 'planned',
      webUrl: options.webUrl || '', keywords: options.keywords || '',
      connectionNote: options.connectionNote || '', guideLabel: options.guideLabel || '查看官方开发文档',
      status: supportLevel === 'desktop-channel' ? '可配置' : supportLevel === 'node-adapter' ? '自建接入' : '待接入'
    });
  }
  var entries = Object.freeze([
    entry('telegram', 'Telegram', '消息', '在 Telegram 中与主 Bot 对话，接收任务结果。', 'https://core.telegram.org/bots/api', 'desktop-channel'),
    entry('weixin', '微信 ClawBot', '消息', '通过自建节点的微信文字入口交办任务。', 'https://developers.weixin.qq.com/', 'node-adapter'),
    entry('feishu', '飞书', '消息', '使用自建飞书应用机器人接入主 Bot。', 'https://open.feishu.cn/document/home/index', 'node-adapter'),
    entry('dingtalk', '钉钉', '消息', '把钉钉会话接入主 Bot，收取任务进度。', 'https://open.dingtalk.com/document/'),
    entry('qq', 'QQ', '消息', '通过 QQ 机器人交办任务，接收处理结果。', 'https://q.qq.com/wiki/'),
    entry('slack', 'Slack', '消息', '将工作消息转为任务，回到会话查看结果。', 'https://docs.slack.dev/'),
    entry('discord', 'Discord', '消息', '在 Discord 会话中向主 Bot 交办任务。', 'https://discord.com/developers/docs/intro'),
    entry('teams', 'Microsoft Teams', '消息', '在 Teams 中交办事项，查看主 Bot 的回复。', 'https://learn.microsoft.com/en-us/microsoftteams/platform/'),
    entry('notion', 'Notion', '知识与文件', '查找页面和笔记，把整理结果写回知识库。', 'https://developers.notion.com/'),
    entry('obsidian', 'Obsidian', '知识与文件', '按授权使用本地知识库中的笔记与链接。', 'https://docs.obsidian.md/'),
    entry('github', 'GitHub', '开发与协作', '结合代码、Issue 和 Pull Request 处理开发任务。', 'https://docs.github.com/en/rest'),
    entry('gitlab', 'GitLab', '开发与协作', '查阅项目、议题与合并请求，跟进开发工作。', 'https://docs.gitlab.com/api/rest/'),
    entry('google-drive', 'Google Drive', '网盘', '搜索云端文件，使用获授权的文档资料。', 'https://developers.google.com/drive/api/guides/about-sdk'),
    entry('aliyundrive', '阿里云盘', '网盘', '在网页版管理文件；Bot 文件访问待接入。', 'https://www.alipan.com/developer', 'planned', {
      logoExtension: '.png', webUrl: 'https://www.alipan.com/', keywords: '阿里云盘 阿里云 阿里云盘开放平台 阿里盘 alipan aliyundrive cloud drive storage',
      connectionNote: '打开网页版后由你登录。OpenBot 尚未接入网盘文件授权，暂不能搜索、下载或上传文件；后续需通过官方开放平台配置应用并由你授权。'
    }),
    entry('baidu-netdisk', '百度网盘', '网盘', '在网页版管理文件；Bot 文件访问待接入。', 'https://pan.baidu.com/union', 'planned', {
      logoExtension: '.png', webUrl: 'https://pan.baidu.com/', keywords: '百度网盘 百度云 百度云盘 baidu netdisk cloud drive storage',
      connectionNote: '打开网页版后由你登录。OpenBot 尚未接入网盘文件授权，暂不能搜索、下载或上传文件；后续需通过官方开放平台配置应用并由你授权。'
    }),
    entry('quark-drive', '夸克网盘', '网盘', '可使用网页版，或了解官方网盘 Skill。', 'https://www.quark.cn/documents/help/quark-drive-skill', 'planned', {
      logoExtension: '.png', webUrl: 'https://pan.quark.cn/', keywords: '夸克网盘 夸克云盘 quark skill Codex WorkBuddy cloud drive storage', guideLabel: '查看官方 Skill 指南',
      connectionNote: '打开网页版后由你登录。官方另提供网盘 Skill，可按指南为兼容的智能体安装并授权。OpenBot 尚未内置此连接器，暂不能搜索、下载或上传文件；本页不代装 Skill 或读取网站 Cookie。'
    }),
    entry('gmail', 'Gmail', '日程与会议', '按授权整理邮件，起草回复和待处理事项。', 'https://developers.google.com/gmail/api/guides'),
    entry('google-calendar', 'Google Calendar', '日程与会议', '查看日程和空闲时间，准备会议相关事项。', 'https://developers.google.com/calendar/api/guides/overview'),
    entry('outlook', 'Outlook', '日程与会议', '整理邮件与日程，准备回复和会议材料。', 'https://learn.microsoft.com/en-us/graph/outlook-mail-concept-overview'),
    entry('onedrive', 'OneDrive', '网盘', '查找云端文件，整理获授权的工作资料。', 'https://learn.microsoft.com/en-us/graph/onedrive-concept-overview'),
    entry('microsoft-365', 'Microsoft 365', '知识与文件', '把获授权的 Microsoft 365 工作资料用于任务。', 'https://learn.microsoft.com/en-us/graph/overview'),
    entry('todoist', 'Todoist', '开发与协作', '将对话中的待办整理成任务并跟进完成情况。', 'https://developer.todoist.com/'),
    entry('dropbox', 'Dropbox', '网盘', '查找和整理云盘中的文件与共享资料。', 'https://www.dropbox.com/developers'),
    entry('zoom', 'Zoom', '日程与会议', '准备会议资料，整理获授权的会议记录。', 'https://developers.zoom.us/'),
    entry('linear', 'Linear', '开发与协作', '围绕议题和项目交办工作、汇总进度。', 'https://linear.app/developers'),
    entry('jira', 'Jira', '开发与协作', '结合项目与工单信息整理任务和处理结果。', 'https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/'),
    entry('figma', 'Figma', '开发与协作', '查阅获授权的设计文件，整理设计协作事项。', 'https://developers.figma.com/docs/rest-api/')
  ]);

  function element(doc, tag, className, text) {
    var node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function image(doc, item) {
    var img = element(doc, 'img', 'app-connection-logo');
    img.setAttribute('src', item.logo);
    img.setAttribute('alt', item.name + ' 标志');
    img.setAttribute('width', '24');
    img.setAttribute('height', '24');
    img.setAttribute('decoding', 'async');
    return img;
  }
  function applyExistingLogos(grid) {
    if (!grid || !grid.ownerDocument) return 0;
    var updated = 0;
    entries.forEach(function (item) {
      if (existingIds.indexOf(item.id) < 0) return;
      var card = grid.querySelector('[data-app="' + item.id + '"]');
      var icon = card && card.querySelector('.app-connection-icon');
      if (!icon) return;
      var current = icon.querySelector('.app-connection-logo');
      if (current && current.getAttribute('src') === item.logo) return;
      icon.replaceChildren(image(grid.ownerDocument, item));
      updated++;
    });
    return updated;
  }
  function createPlannedCard(doc, item) {
    var card = element(doc, 'article', 'apps-card apps-catalog-card');
    card.setAttribute('data-app', item.id);
    card.setAttribute('data-category', item.category);
    card.setAttribute('data-support-level', item.supportLevel);
    card.setAttribute('data-setting', item.name);
    card.setAttribute('data-setting-control', 'apps-' + item.id + '-open');
    card.setAttribute('data-setting-keywords', 'apps application 应用 连接 ' + item.category + ' ' + item.name + ' ' + item.id + ' ' + item.keywords);
    var header = element(doc, 'header');
    var icon = element(doc, 'span', 'app-connection-icon');
    icon.setAttribute('aria-hidden', 'true');
    icon.appendChild(image(doc, item));
    var heading = element(doc, 'div');
    heading.appendChild(element(doc, 'h3', '', item.name));
    heading.appendChild(element(doc, 'span', 'apps-status', item.status));
    header.appendChild(icon); header.appendChild(heading); card.appendChild(header);
    card.appendChild(element(doc, 'p', 'apps-description', item.description));
    if (item.webUrl) {
      var web = element(doc, 'a', 'btn apps-web-link', '打开网页版');
      web.setAttribute('href', item.webUrl);
      web.setAttribute('target', '_blank');
      web.setAttribute('rel', 'noopener noreferrer');
      web.setAttribute('aria-label', '打开' + item.name + '网页版（外部浏览器）');
      card.appendChild(web);
    }
    var guide = element(doc, 'details', 'apps-guide');
    guide.setAttribute('id', 'apps-' + item.id + '-guide');
    var summary = element(doc, 'summary', '', '了解接入');
    summary.setAttribute('id', 'apps-' + item.id + '-open');
    guide.appendChild(summary);
    guide.appendChild(element(doc, 'p', '', item.connectionNote || 'OpenBot 尚未提供此应用的连接器。当前不会发起授权或读取数据，后续接入进度将在这里显示。'));
    var link = element(doc, 'a', 'apps-developer-link', item.guideLabel);
    link.setAttribute('href', item.guideUrl);
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer');
    guide.appendChild(link); card.appendChild(guide);
    return card;
  }
  function mount(grid) {
    if (!grid || !grid.ownerDocument) return 0;
    var added = 0;
    entries.forEach(function (item) {
      // The existing cards include their working handlers and self-host guides.
      // Missing one is an integration error, not a reason to invent a login UI.
      if (existingIds.indexOf(item.id) >= 0 || grid.querySelector('[data-app="' + item.id + '"]')) return;
      grid.appendChild(createPlannedCard(grid.ownerDocument, item));
      added++;
    });
    return added;
  }
  return Object.freeze({ entries: entries, existingIds: existingIds, mount: mount, applyExistingLogos: applyExistingLogos });
});
