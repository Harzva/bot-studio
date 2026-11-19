'use strict';

const { createHash } = require('node:crypto');
const { MARKET_DRAFT_SCHEMA } = require('./profile-package');

const DRAFT_PUBLISHER = 'profile-draft';
const DRAFT_VERSION = '0.1.0';

function manifestHeader(schema, kind, sourceId, name, summary) {
  const id = createHash('sha256').update(sourceId).digest('hex').slice(0, 20);
  return {
    schema,
    kind,
    id: DRAFT_PUBLISHER + '/' + kind + '-' + id,
    version: DRAFT_VERSION,
    name,
    summary,
    author: { name: '待填写' },
    license: 'UNLICENSED',
  };
}

function templateBot(bot, provider) {
  const { name, persona, avatar, color, temperature } = bot;
  const model = bot.model || provider?.model;
  return {
    name,
    persona,
    ...(avatar ? { avatar } : {}),
    ...(color ? { color } : {}),
    ...(model ? { model } : {}),
    temperature,
    skills: bot.skills.map(({ name, desc }) => ({ name, desc })),
  };
}

async function createMarketDraft(profilePackage) {
  // This adapter receives the already validated export. The exact package
  // remains the importable part of the draft, alongside market projections.
  const { SCHEMA, validateManifest } = await import('../vendor/awesome-bot-engine/src/manifest.mjs');
  const { profile, workspaces, requirements } = profilePackage;
  const draft = {
    schema: MARKET_DRAFT_SCHEMA,
    profilePackage,
    templates: [],
    bundles: [],
    notices: [{
      code: 'MARKET_DRAFT_METADATA_REQUIRED',
      message: '发布前请填写发布者、作者、版本和许可证，并更新模板引用。',
    }],
  };
  const { templates, bundles, notices } = draft;
  const templateByBot = new Map();
  const providerById = new Map(profile.profiles.map(provider => [provider.id, provider]));

  if (requirements.length) notices.push({
    code: 'MARKET_DRAFT_REQUIREMENTS_REVIEW',
    message: '请核对随 Profile 保存的本机依赖，并在发布清单中注明接收者需要的插件与执行器。',
  });
  if (profile.shared.skills.length) notices.push({
    code: 'MARKET_DRAFT_SHARED_SKILLS_REVIEW',
    message: '公共技能随 Profile 保留。发布空间组合前，请确认需要在清单中提供哪些公共技能。',
  });

  for (const bot of profile.bots) {
    const header = manifestHeader(SCHEMA, 'template', bot.id, bot.name, bot.name + ' 的 Bot 模板');
    const candidate = { ...header, bot: templateBot(bot, providerById.get(bot.providerId)) };
    const checked = validateManifest(candidate);
    if (!checked.ok) {
      notices.push({
        code: 'MARKET_DRAFT_BOT_NEEDS_EDIT',
        botId: bot.id,
        message: '请根据校验说明补齐「' + bot.name + '」的市场模板。此 Bot 配置已保存在 Profile 中。',
        details: checked.errors,
      });
      continue;
    }
    templateByBot.set(bot.id, checked.value);
    templates.push({ botId: bot.id, manifest: checked.value });
  }

  for (const workspace of workspaces) {
    const { id: workspaceId, name, members, leaderBotId } = workspace;
    notices.push({
      code: 'MARKET_DRAFT_WORKSPACE_PROFILE',
      workspaceId,
      message: '「' + name + '」的空间规则、角色绑定和成员专用配置随 Profile 保留。接收者可在 Studio 导入草稿恢复这些设置。',
    });
    if (!members.some(member => member.botId === leaderBotId)) {
      notices.push({
        code: 'MARKET_DRAFT_WORKSPACE_LEADER_REQUIRED',
        workspaceId,
        message: '请为「' + name + '」选定一个已包含在草稿中的负责人，再生成组合清单。',
      });
      continue;
    }
    const unresolved = members.filter(member => !templateByBot.has(member.botId));
    if (unresolved.length) {
      notices.push({
        code: 'MARKET_DRAFT_WORKSPACE_TEMPLATES_REQUIRED',
        workspaceId,
        message: '「' + name + '」的组合清单需要先补齐成员的市场模板。',
        details: unresolved.map(member => member.botId),
      });
      continue;
    }
    const memberTemplates = members.map(member => {
      const template = templateByBot.get(member.botId);
      return {
        id: template.id,
        range: template.version,
        role: member.botId === leaderBotId ? 'lead' : 'member',
        instanceName: member.patch?.name || template.bot.name,
      };
    });
    const header = manifestHeader(SCHEMA, 'bundle', workspaceId, name, name + ' 的工作空间组合');
    const checked = validateManifest({ ...header, templates: memberTemplates });
    if (!checked.ok) {
      notices.push({
        code: 'MARKET_DRAFT_WORKSPACE_NEEDS_EDIT',
        workspaceId,
        message: '请根据校验说明调整「' + name + '」的市场组合。此空间配置已保存在 Profile 中。',
        details: checked.errors,
      });
      continue;
    }
    bundles.push({ workspaceId, manifest: checked.value });
  }
  return draft;
}

module.exports = { MARKET_DRAFT_SCHEMA, createMarketDraft };
