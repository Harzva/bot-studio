'use strict';

const LABELS = Object.freeze({
  'claude.route-select': '更换 Claude Code 连接',
  'magpie.install': '安装内置原版Magpie插件', 'magpie.configure': '配置Magpie模型网关',
  'magpie.enable': '启用Magpie同步服务', 'magpie.disable': '停用Magpie同步服务',
  'magpie.sync': '同步Magpie模型路由', 'magpie.use-model': '创建Magpie模型连接',
  'magpie.provider-upsert': '添加/更新模型供应商并同步到 Magpie 路由器',
  'magpie.providers-sync': '同步模型连接与订阅到 Magpie 供应商路由器',
  'permissions.grant': '授予 Bot 能力', 'plugins.install': '安装插件', 'plugins.install.prepare': '安装已核验的插件包',
  'plugins.install.inspect': '在隔离环境检查插件工具',
  'shared.publish': '发布类共享知识与技能', 'shared.withdraw': '撤回类共享版本', 'shared.bind': '更新本实例的共享版本',
  'plugins.configure': '启用或调整插件', 'connections.upsert': '保存模型连接', 'connections.select': '切换模型连接',
  'connections.summary-model': '修改摘要模型', 'node.configure': '修改节点连接', 'node.test': '测试节点连接',
  'cli.configure': '修改智能体执行设置', 'cli.bind': '接入本机智能体', 'channels.bind': '绑定消息渠道',
  'channels.unbind': '解绑消息渠道', 'channels.access': '调整渠道访问名单', 'meta.import': '导入全局配置',
  'primary.change': '更换主脑', 'bot.create': '创建 Bot', 'bot.remove': '删除 Bot', 'bot.hide': '隐藏 Bot',
  'bot.create-with-executor': '使用选定的执行器创建 BOT', 'cli.adapter-import': '打开智能体适配器导入',
  'workspace.execution-apply': '保存下一轮个人会话的只读目录',
  'bot.restore': '恢复 Bot 显示', 'companion.set-enabled': '调整桌面伙伴', 'files.read': '读取 Bot 文件',
  'files.import': '写入 Bot 文件', 'files.remove': '删除 Bot 文件', 'files.share': '共享 Bot 文件',
  'skills.add': '添加技能', 'skills.update': '修改技能', 'skills.remove': '删除技能', 'skills.share': '共享技能',
  'memory.clear': '清除 Bot 全局记忆', 'memory.summarize': '生成 Bot 记忆摘要', 'vault.configure': '选择共享仓库',
  'vault.sync': '同步共享文件', 'cloud.prepare': '准备云端方案'
});
const short = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 180) : '';
function describeSettingsApproval(detail, { botName, spaceName, workspaceDirectory } = {}) {
  const title = detail.action === 'claude.route-select' && detail.arguments?.modelId === 'native'
    ? '恢复 Claude Code 原连接' : LABELS[detail.action] || '更改 Bot 设置';
  const args = detail.arguments || {};
  const bot = short(botName || detail.botId || args.botId);
  const space = short(spaceName || detail.spaceId);
  const destination = detail.target === 'instance' ? '空间“' + space + '”中的 Bot“' + bot + '”' : bot ? 'Bot“' + bot + '”' : '全局设置';
  const parts = [destination + '：' + title];
  if (detail.action === 'permissions.grant') parts.push((detail.changes || []).map(key => ({ toolsEnabled: '浏览器工具', containerEnabled: '容器执行' })[key]).filter(Boolean).join('、'));
  const packageName = detail.packageName || detail.package?.name, version = detail.version || detail.package?.version;
  if (packageName) parts.push(short(packageName) + (version ? '@' + short(version) : ''));
  if (detail.indexUrl) parts.push(short(detail.indexUrl));
  if (detail.action === 'plugins.install.inspect' && /^[a-f0-9]{64}$/.test(detail.bundleSha256 || '')) parts.push(detail.bundleSha256);
  for (const key of ['name', 'modelId', 'profileId', 'planId', 'direction']) if (typeof args[key] === 'string') parts.push(short(args[key]));
  if (detail.action === 'bot.create-with-executor') {
    for (const key of ['executorId', 'model', 'codexHomeId']) if (typeof args[key] === 'string') parts.push(short(args[key]));
  }
  if (detail.action === 'workspace.execution-apply' && typeof workspaceDirectory === 'string') parts.push(short(workspaceDirectory));
  if (typeof args.baseUrl === 'string') {
    let endpoint = '无效连接地址';
    try {
      const u = new URL(args.baseUrl);
      if (['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !u.search && !u.hash) {
        endpoint = short(u.origin + u.pathname);
      }
    } catch (_) {}
    parts.push(endpoint);
  }
  if (detail.action === 'magpie.provider-upsert' && !args.name && typeof args.id === 'string') parts.push(short(args.id));
  if (detail.action === 'connections.upsert' && args.syncToMagpie === true) parts.push('同步到 Magpie 路由池');
  if (typeof args.gatewayUrl === 'string') {
    let origin = '无效网关地址';
    try { const u = new URL(args.gatewayUrl); if (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) origin = u.origin; } catch (_) {}
    parts.push(origin);
  }
  if (Array.isArray(detail.pluginIds) && detail.pluginIds.length) parts.push(detail.pluginIds.slice(0, 10).map(short).join('、'));
  if (detail.action === 'shared.publish') {
    parts.push('知识 ' + (detail.knowledge?.length || 0) + ' 项，技能 ' + (detail.skills?.length || 0) + ' 项');
    parts.push((detail.knowledge || []).slice(0, 5).map(item => short(item.title)).join('、'));
  }
  if (detail.action === 'shared.withdraw') parts.push('v' + detail.version);
  if (detail.action === 'shared.bind') parts.push('v' + detail.previousVersion + ' → v' + detail.version);
  if (detail.audience) parts.push(short(detail.audience));
  let desc = '仅批准本次所示变更。保存前会重新核对实际身份、目标和配置版本。';
  if (detail.action === 'claude.route-select') {
    desc = args.modelId === 'native' ? '下次执行将使用这个 Bot 原来的 Claude 连接。上次任务不会自动重试。'
      : '此 Bot 后续发送的请求和附带上下文将经本机 Magpie 转至 OpenRouter，可能按用量收费。上次任务不会自动重试。';
  }
  if (detail.action === 'plugins.install.inspect') desc = '批准在隔离环境启动该版本插件以读取工具参数声明。检查后的安装仍需通过宿主校验。';
  if (detail.action === 'cli.adapter-import') desc = '批准打开本机文件选择窗口。选中 JSON 后，由你直接核对并确认适配器详情。';
  if (detail.action === 'workspace.execution-apply') {
    desc = '在下一条手动发送的普通个人聊天中，这个 BOT 可以查看工作区信息和按相对路径读取文件。保存前会重新核对目录身份。';
    if (typeof workspaceDirectory === 'string' && workspaceDirectory) desc += '\n' + JSON.stringify(workspaceDirectory);
  }
  return { title, summary: parts.filter(Boolean).join(' · ').slice(0, 1000), desc };
}
module.exports = { describeSettingsApproval };
