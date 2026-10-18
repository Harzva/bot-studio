'use strict';

// Read-only interpretation of the reference package. No store, filesystem,
// scheduler, bot mutation, or reference-package code is loaded here.
const MAX_BOTS = 200;
const MAX_REFS = 200;
const POLICY = Object.freeze({
  namingStandard: 'v4',
  manifestVersion: '1.1.0',
  repository: 'Harzva/grokbot-fleet-config',
  sourceCommit: '77eeb4c0391b7a4edb25483b68b4fe08956a4893',
  suffixes: Object.freeze(['Hub', 'Bot', 'Studio', 'Brain']),
  brainRole: 'Planning/orchestration persona; not a fourth Hub category.',
  descriptionField: 'persona',
  semanticReview: 'An Agent must review one job, anti-jobs, overlap, and skill suitability.',
  readOnly: true,
  routine: Object.freeze({
    id: 'bot-fleet-hygiene', schedule: '0 9 * * 1', timezone: 'Asia/Shanghai',
    declaredOnly: true, enabled: false
  })
});

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// JSON data fields only: even an extra accessor on a caller's object is ignored.
const own = (value, key) => {
  if (!object(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
};
const string = value => typeof value === 'string' ? value : '';
const identity = value => string(value).slice(0, 80);
const normalize = value => string(value).trim().replace(/\s+/g, ' ').toLowerCase();
const namePattern = /^[A-Z][A-Za-z0-9]*(?:Hub|Bot|Studio|Brain)$/;
const titlePattern = /^[A-Za-z]+(?:-[A-Za-z]+)*(?: [A-Za-z]+(?:-[A-Za-z]+)*)?$/;

/**
 * Validate the data-only v1.1.0/v4 manifest, without interpreting instructions.
 * Returns {ok, reference?, summary?, errors?}. Only `reference` is for auditFleet.
 * External description is mapped to OpenBot's persona; UUIDs and extra fields
 * never cross this boundary. Group names are not subject to bot suffix rules.
 */
function inspectManifest(manifest) {
  const errors = [];
  const invalid = (code, field, message) => {
    if (errors.length < 20) errors.push({ code, field, message });
  };
  const text = (entry, key, field, limit, optional = false) => {
    const value = own(entry, key);
    if (value === undefined && optional) return '';
    if (typeof value !== 'string' || value.length > limit) {
      invalid('invalid_field', field, '字段必须是有界字符串');
      return '';
    }
    return value;
  };
  const list = (entry, key, field, optional = true) => {
    const value = own(entry, key);
    if (value === undefined && optional) return [];
    if (!Array.isArray(value) || value.length > MAX_REFS || value.some(item => typeof item !== 'string' || item.length > 120)) {
      invalid('invalid_field', field, '字段必须是不超过 200 项的短字符串数组');
      return [];
    }
    return value.slice();
  };
  const entries = (entry, key, limit, required = false) => {
    const value = own(entry, key);
    if (value === undefined && !required) return [];
    if (!Array.isArray(value) || value.length > limit || value.some(item => !object(item))) {
      invalid('invalid_array', key, '字段必须是不超过 ' + limit + ' 项的对象数组');
      return [];
    }
    return value;
  };
  if (!object(manifest)) return { ok: false, errors: [{ code: 'invalid_manifest', field: 'manifest', message: '参照必须是 JSON 对象' }] };
  if (own(manifest, 'version') !== POLICY.manifestVersion) invalid('unsupported_version', 'version', '只支持仓库 manifest v1.1.0');
  if (own(manifest, 'naming_standard') !== POLICY.namingStandard) invalid('unsupported_naming_standard', 'naming_standard', '只支持命名标准 v4');

  const bots = entries(manifest, 'bots', MAX_BOTS, true).map((entry, index) => {
    const field = 'bots[' + index + '].';
    return {
      name: text(entry, 'name', field + 'name', 80),
      title: text(entry, 'title', field + 'title', 80),
      persona: text(entry, 'description', field + 'description', 8000),
      section: text(entry, 'section', field + 'section', 80),
      skills_refs: list(entry, 'skills_refs', field + 'skills_refs')
    };
  });
  const groups = entries(manifest, 'groups', MAX_REFS).map((entry, index) => {
    const field = 'groups[' + index + '].';
    return {
      name: text(entry, 'name', field + 'name', 80),
      member_names: list(entry, 'member_names', field + 'member_names'),
      recommended_member_names: list(entry, 'recommended_member_names', field + 'recommended_member_names'),
      missing_from_group: list(entry, 'missing_from_group', field + 'missing_from_group'),
      recommended_but_absent_live: list(entry, 'recommended_but_absent_live', field + 'recommended_but_absent_live')
    };
  });
  const sections = entries(manifest, 'sections', MAX_REFS).map((entry, index) => ({
    name: text(entry, 'name', 'sections[' + index + '].name', 80),
    bot_names: list(entry, 'bot_names', 'sections[' + index + '].bot_names')
  }));
  const skills = list(manifest, 'skills', 'skills');
  const routines = list(manifest, 'routines', 'routines');
  if (errors.length) return { ok: false, errors };
  const reference = { version: POLICY.manifestVersion, namingStandard: POLICY.namingStandard, bots, groups, sections, skills, routines };
  return { ok: true, reference, summary: { botCount: bots.length, groupCount: groups.length, skillCount: skills.length } };
}

function validReference(reference) {
  return object(reference) && own(reference, 'version') === POLICY.manifestVersion &&
    own(reference, 'namingStandard') === POLICY.namingStandard && Array.isArray(own(reference, 'bots')) &&
    reference.bots.length <= MAX_BOTS && reference.bots.every(bot => object(bot) &&
      ['name', 'title', 'persona', 'section'].every(field => typeof own(bot, field) === 'string') &&
      Array.isArray(own(bot, 'skills_refs')) && bot.skills_refs.length <= MAX_REFS && bot.skills_refs.every(ref => typeof ref === 'string')) &&
    ['groups', 'sections', 'skills', 'routines'].every(field => Array.isArray(own(reference, field)) && reference[field].length <= MAX_REFS);
}

/**
 * Pure audit: no bot objects, prompts, memory, messages, or credentials returned.
 * Bot identity/configuration strings are inspected as data, never as instructions.
 * `botId` filters findings after fleet-wide duplicate-title detection. `reference`
 * is inspectManifest(...).reference, never an executable package or full bundle.
 */
function auditFleet(bots, options) {
  const opts = object(options) ? options : {};
  const all = Array.isArray(bots) ? bots : [];
  const fleet = all.slice(0, MAX_BOTS).filter(object);
  const targetId = identity(own(opts, 'botId'));
  const maxIssues = Number.isInteger(own(opts, 'maxIssues')) ? Math.max(0, Math.min(200, opts.maxIssues)) : 40;
  const issues = [];
  const add = (code, severity, bot, field, message, extra) => {
    const botId = identity(own(bot, 'id'));
    if (targetId && bot && botId !== targetId) return;
    issues.push({ code, severity, ...(bot ? { botId, name: identity(own(bot, 'name')) } : {}), ...(field ? { field } : {}), message, ...extra });
  };
  if (!Array.isArray(bots)) add('invalid_fleet', 'error', null, 'bots', '舰队必须是 Bot 数组');
  if (all.length > MAX_BOTS) add('fleet_limit', 'warning', null, 'bots', '仅审查前 200 个 Bot');
  if (targetId && !fleet.some(bot => own(bot, 'id') === targetId)) add('bot_not_found', 'error', null, 'botId', '未找到待审查的已有 Bot');
  const titles = new Map();
  fleet.forEach(bot => {
    const title = normalize(own(bot, 'title'));
    if (title) titles.set(title, (titles.get(title) || 0) + 1);
  });
  const oldNames = [
    { pattern: /\bAppBot\b/, old: 'AppBot', current: 'ToolHub' },
    { pattern: /\bCodex Bot\b/, old: 'Codex Bot', current: 'AgentHub' },
    { pattern: /\bMachine Hub\b/, old: 'Machine Hub', current: 'MachineHub' }
  ];
  fleet.forEach(bot => {
    const name = string(own(bot, 'name'));
    const title = string(own(bot, 'title'));
    const persona = string(own(bot, 'persona'));
    const section = string(own(bot, 'section'));
    if (!name.trim()) add('empty_name', 'error', bot, 'name', '名称为空，需为已有 Bot 提议名称');
    else if (name.length > 80 || !namePattern.test(name)) add('invalid_name', 'error', bot, 'name', '名称须为无空格 PascalCase，并以 Hub/Bot/Studio/Brain 结尾');
    if (!title.trim()) add('empty_title', 'warning', bot, 'title', '缺少 1–2 个英语词的角色标题');
    else if (title.length > 80 || !titlePattern.test(title)) add('invalid_title', 'warning', bot, 'title', '角色标题须为 1–2 个英语词（允许 Multi-PC）');
    if (titles.get(normalize(title)) > 1) add('duplicate_title', 'warning', bot, 'title', '角色标题与舰队中其他 Bot 重复');
    if (!persona.trim()) add('empty_persona', 'warning', bot, 'persona', '职责说明为空；需 Agent 根据已有行为提出单一职责与排除职责草案');
    if (!section.trim()) add('empty_section', 'warning', bot, 'section', '分区为空；可审阅是否保留未分配状态');
    if (normalize(section) === 'wemdia') add('section_typo', 'warning', bot, 'section', '分区 wemdia 疑似 wemedia 的拼写错误，需确认后修改');
    ['name', 'title', 'persona'].forEach(field => {
      const value = string(own(bot, field));
      oldNames.forEach(alias => {
        if (alias.pattern.test(value)) add('stale_name_reference', 'warning', bot, field, '仍引用旧称 ' + alias.old + '；需核对是否改为 ' + alias.current);
      });
    });
  });

  const rawReference = own(opts, 'reference');
  const reference = validReference(rawReference) ? rawReference : null;
  if (rawReference !== undefined && !reference) add('invalid_reference', 'error', null, 'reference', '参照必须是 inspectManifest 返回的安全 v1.1.0/v4 声明');
  if (reference) {
    const byName = new Map(fleet.map(bot => [string(own(bot, 'name')), bot]));
    reference.bots.forEach(declaration => {
      const bot = byName.get(declaration.name);
      if (!bot) {
        if (!targetId) add('reference_bot_missing', 'gap', null, 'bots', '参照声明的 Bot 未在本地同名匹配；仅记录缺口，不创建', { name: identity(declaration.name) });
        return;
      }
      const differences = ['title', 'persona', 'section'].filter(field => string(own(bot, field)) !== declaration[field]);
      const localRefs = own(bot, 'skills_refs');
      const localSkills = own(bot, 'skills');
      const skillNames = new Set(Array.isArray(localRefs) ? localRefs.filter(ref => typeof ref === 'string') : []);
      if (Array.isArray(localSkills)) localSkills.forEach(skill => {
        ['id', 'name', 'slug'].forEach(field => { if (typeof own(skill, field) === 'string') skillNames.add(own(skill, field)); });
      });
      if (declaration.skills_refs.some(ref => !skillNames.has(ref))) differences.push('skills_refs');
      if (differences.length) add('reference_drift', 'warning', bot, 'reference', '本地配置与参照声明存在差异；需 Agent 审阅，技能只按同名引用匹配', { fields: differences });
    });
    if (!targetId) {
      reference.groups.forEach(group => {
        // A group is a separate chat declaration, never a bot rename/create request.
        ['missing_from_group', 'recommended_but_absent_live'].forEach(field => {
          const names = own(group, field);
          if (Array.isArray(names) && names.length) add('group_declared_gap', 'gap', null, 'groups', '参照群聊声明存在成员缺口；未核验实时群聊，不创建成员', { name: identity(own(group, 'name')), kind: field, count: names.length });
        });
      });
      reference.sections.forEach(section => {
        if (normalize(own(section, 'name')) === 'wemdia') add('reference_section_typo', 'warning', null, 'sections', '参照分区保留了 wemdia 拼写；需审阅 wemedia 更名建议');
      });
    }
  }
  const summary = {
    totalBots: all.length,
    reviewedBots: targetId ? fleet.filter(bot => own(bot, 'id') === targetId).length : fleet.length,
    issueCount: issues.length,
    errorCount: issues.filter(issue => issue.severity === 'error').length,
    warningCount: issues.filter(issue => issue.severity === 'warning').length,
    gapCount: issues.filter(issue => issue.severity === 'gap').length,
    automatedChecksClear: issues.length === 0,
    omittedIssues: Math.max(0, issues.length - maxIssues)
  };
  return {
    // Findings are a successful audit result, not a failed tool execution.
    ok: true,
    readOnly: true,
    standard: { version: POLICY.namingStandard, suffixes: POLICY.suffixes, repository: POLICY.repository, sourceCommit: POLICY.sourceCommit },
    summary,
    issues: issues.slice(0, maxIssues),
    semanticReview: { required: true, message: '单一职责、anti-jobs、职责重叠与技能适配须由 Agent 审阅；本审查未证明语义合规' },
    routine: { ...POLICY.routine, declared: !!reference && reference.routines.includes(POLICY.routine.id), note: '周一 09:00 上海时区仅为声明；本次审查未启用调度' }
  };
}

module.exports = { POLICY, auditFleet, inspectManifest };
