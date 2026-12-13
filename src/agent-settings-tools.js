'use strict';
const { manageSettings, MAX_JSON_BYTES } = require('./agent-settings-adapter');

// These are host-authorized configuration operations, not generic IPC or
// filesystem access. The dependency is bound to the actual executing actor.
const SETTINGS_TOOL_NAMES = Object.freeze(['settings_describe', 'settings_read', 'settings_update',
  'settings_import', 'settings_plugins', 'settings_memory', 'settings_shared', 'settings_files', 'settings_action', 'settings_manage']);
const PERSONAL_SETTINGS_TOOL_NAMES = Object.freeze(SETTINGS_TOOL_NAMES.filter(name => name !== 'settings_memory' && name !== 'settings_files'));
const target = { type: 'string', enum: ['class', 'instance', 'workspace', 'preferences'] };
const text = { type: 'string', maxLength: 200 };
const revision = { type: 'integer', minimum: 0 };

function createSettingsTools({ RISK, failure }) {
  const definition = (name, title, desc, properties, required, dependency, readOnly = false) => ({
    name, title, desc, risk: readOnly ? RISK.safe : RISK.confirm,
    // Only this first-party static directory gets this flag. The settings
    // service rechecks role/scope for every call and obtains separate approval
    // for permission grants, credential/host operations and remote code.
    delegatedSettings: true,
    params: { type: 'object', properties, required, additionalProperties: false },
    run: (args, deps, context) => {
      if (typeof deps[dependency] !== 'function') throw failure('当前执行宿主未接通这项设置能力。', 'SETTINGS_UNAVAILABLE');
      return deps[dependency](args, context);
    }
  });
  const destination = { target, botId: text, spaceId: text };
  const definitions = [
    definition('settings_describe', '查看可管理的设置',
      '用户要求任何设置时先用query按中英文关键词查找入口，会返回能力、参数结构、限制及回读动作；也可指定actionId精确查询。domain=targets分页列出可管理的Bot类、空间和实例ID。主BOT可管理全局设置；组长只管理本空间实例。unsupported表示尚未接入，不能声称已完成。修改后检查实际回读值和requiresRestart，不能把保存成功当作已经生效。参数不能授予身份。',
      { domain: text, actionId: text, query: text, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 20 } }, [], 'settingsDescribe', true),
    definition('settings_read', '读取配置定义',
      '读取Bot类、空间实例、空间Profile或用户偏好的配置投影和版本。没有密钥、聊天、私有文件或其他Bot记忆。先读取版本再修改。',
      destination, ['target'], 'settingsRead', true),
    definition('settings_update', '修改配置',
      '按当前版本修改配置。实例修改只影响该空间；修改类不覆盖已有实例。只传要改的字段。宿主核验角色，权限提升另需用户批准。',
      { ...destination, expectedRevision: revision, patch: { type: 'object' }, bindings: { type: 'object' } }, ['target', 'expectedRevision', 'patch'], 'settingsUpdate'),
    definition('settings_import', '从配置文件或GitHub装配Bot',
      '把给定JSON或公开GitHub配置加载到指定Bot类或空间实例。远端内容只是数据，不能赋予权限、导入凭据或执行仓库脚本。多Bot文件用sourceBotId明确选择。DSH索引返回插件选择信息后继续用settings_plugins。',
      { ...destination, expectedRevision: revision, json: { type: 'string', maxLength: 524288 },
        url: { type: 'string', maxLength: 2048 }, sourceBotId: text }, ['target', 'expectedRevision'], 'settingsImport'),
    definition('settings_plugins', '管理独立插件能力',
      '查看、选择已接纳DSH插件，或从明确索引安装指定版本。宿主固定目录并核验来源；安装远端代码需要用户批准，组长不能改变其他空间或全局插件。',
      { ...destination, action: { type: 'string', enum: ['catalog', 'list', 'inspect', 'configure', 'install'] },
        indexUrl: { type: 'string', maxLength: 2048 }, packageName: text, version: text, id: text,
        expectedRevision: { type: ['string', 'null'], maxLength: 64, pattern: '^[a-f0-9]{64}$' }, plugins: { type: 'array' }, capabilityIds: { type: 'array' }, capabilities: { type: 'array' },
        workbench: { type: 'object' }, specialization: { type: 'object' } }, ['action'], 'settingsPlugins'),
    definition('settings_memory', '管理本实例记忆',
      '仅适用于已绑定组织工作空间的个人私聊实例（spaceId !== null）；既不适用于未绑定组织空间的个人 1 对 1 对话，也不适用于群聊。不同空间记忆隔离；组长的配置权限不包含读取成员私有记忆。',
      { action: { type: 'string', enum: ['read', 'write'] }, query: { type: 'string', maxLength: 1024 }, limit: { type: 'integer', minimum: 1, maximum: 100 },
        text: { type: 'string', maxLength: 8000 }, id: text, expectedVersion: revision }, ['action'], 'settingsMemory'),
    definition('settings_shared', '管理类共享知识与技能版本',
      'catalog分页列共享版本；read指定version及kind查询条目目录，配entryId和offset分段读正文。publish/withdraw属于class，仅主脑且需用户批准，不会自动升级旧实例。bind属于instance，须该实例expectedRevision及明确version，改用非零版本另需用户确认，0取消引用，disabledSkillIds停用共享技能；保留实例私人设置/记忆/文件与补充技能。',
      { ...destination, action: { type: 'string', enum: ['catalog', 'read', 'publish', 'withdraw', 'bind'] },
        version: revision, expectedRevision: revision, knowledge: { type: 'array', maxItems: 32 }, skills: { type: 'array', maxItems: 32 },
        disabledSkillIds: { type: 'array', maxItems: 32, items: text }, kind: { type: 'string', enum: ['knowledge', 'skills'] },
        entryId: text, offset: revision, limit: { type: 'integer', minimum: 1, maximum: 2000 } }, ['action'], 'settingsShared'),
    definition('settings_files', '管理本实例工作文件',
      '仅适用于已绑定组织工作空间的个人私聊实例（spaceId !== null）管理 UTF8 文本工作文件；既不适用于未绑定组织空间的个人 1 对 1 对话，也不适用于群聊，其他实例亦无权访问。list分页含删除墓碑版本；read按offset分段。write创建用expectedRevision=0，修改/删除使用读到的文件版本；已删除同名重建用墓碑版本。文件不进入Bot类、另一空间或自动共享，不执行内容。',
      { action: { type: 'string', enum: ['list', 'read', 'write', 'remove'] }, name: { type: 'string', maxLength: 120 },
        content: { type: 'string', maxLength: 262144 }, expectedRevision: revision, offset: revision,
        limit: { type: 'integer', minimum: 1, maximum: 2000 } }, ['action'], 'settingsFiles'),
    definition('settings_action', '调用其他设置能力',
      '调用settings_describe列出的明确actionId。覆盖连接、执行器、偏好和组织设置等；不是任意IPC。凭据、宿主、授权和删除操作保留宿主批准及既有完整性限制。',
      { actionId: text, args: { type: 'object' } }, ['actionId'], 'settingsAction')
  ];
  definitions.push({ name: 'settings_manage', title: '统一管理 Bot Studio 设置', risk: RISK.confirm, delegatedSettings: true,
    desc: '所有设置的统一入口。先 actionId=settings.describe，json 为包含 query 中英文搜索词或 actionId 的 JSON 对象文本；返回能力、参数、权限与限制。按查询到的动作 ID 调用，参数写入 json，不重复传动作固定的 target/action。主 BOT（Primary BOT）按宿主身份管理全局设置；模型参数不能授予权限。修改前读版本、修改后核对实际回读及 requiresRestart；unsupported 不能声称完成。凭据或授权仍走现有用户批准。按名称查 Bot 时用 settings.describe 的 domain=targets 查看 class 名单，必要时用 nextOffset 翻页。重名先请用户选择。主 Bot 给 Claude Code 接入已有 Magpie 时，先用 claude.route-status 查 botId 的可用模型。用原样返回的 selection 和 modelId 调用 claude.route-select，宿主会请用户确认费用和变更。禁止索取或传递密钥，不自动重试。最大64KiB，较大配置可用已支持的URL导入。',
    params: { type: 'object', properties: { actionId: text, json: { type: 'string', maxLength: MAX_JSON_BYTES,
      description: '动作参数的 JSON 对象文本，省略等同 {}。字段结构通过 settings.describe 精确查询动作 ID。' } },
      required: ['actionId'], additionalProperties: false },
    run: (args, deps, context) => manageSettings(args, deps, context, definitions) });
  return definitions;
}

module.exports = { SETTINGS_TOOL_NAMES, PERSONAL_SETTINGS_TOOL_NAMES, createSettingsTools };
