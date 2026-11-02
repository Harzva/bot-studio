'use strict';
const runtime = require('../agents.js');
// These are editable descriptions, not measured rankings or model availability claims.
const specialties = {
  codex: ['代码实现', '代码审查', '仓库调试'], claude: ['代码实现', '重构', '长任务分析'],
  gemini: ['代码实现', '资料分析'], kimi: ['代码实现', '文档分析'], qwen: ['代码实现'],
  grok: ['代码实现'], agy: ['通用任务'], pi: ['代码实现', '工具执行'],
  opencode: ['代码实现', '多模型开发'], 'cursor-agent': ['代码实现', '仓库编辑'],
  goose: ['工具执行', '开发自动化'], copilot: ['代码实现'], amp: ['代码实现'], aider: ['结对编程', '代码编辑']
};
function describe(spec) {
  return { id: spec.id, name: spec.name, vendor: spec.vendor, site: spec.site,
    specialties: specialties[spec.id] || ['自定义智能体任务'], specialtySource: 'curated:editable',
    features: { cli: !!spec.cli, acp: !!spec.acp, session: (spec.defaultTransport === 'acp' || !spec.cli) && spec.adapter?.capabilities.sessions !== 'oneshot' ? 'acp-negotiated' : 'oneshot',
      permissions: 'native-agent-policy', models: spec.id === 'codex' ? 'live-discovery' : 'native-default',
      reasoning: spec.id === 'codex' ? 'per-model-live-discovery' : 'unknown',
      quota: spec.id === 'codex' ? 'official-readonly' : 'unknown' } };
}
module.exports = { describe, catalog: runtime.CATALOG.map(describe) };
