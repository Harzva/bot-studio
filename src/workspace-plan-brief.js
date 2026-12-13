'use strict';

// Planning evidence only. These fields never install skills, attach documents,
// choose a working directory or grant filesystem/tool access.
const { fail } = require('./workspace-plan-files');
function string(value, max = 2000) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) fail('WORKSPACE_PLAN_INVALID', 'BOT 资源说明格式或长度无效。');
  return value.trim();
}
function list(value, max = 64) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > max) fail('WORKSPACE_PLAN_INVALID', 'BOT 资源说明数量无效。');
  return value;
}
function normalizeBrief(value = {}) {
  return {
    firstResult: string(value.firstResult), confirmation: string(value.confirmation),
    steps: list(value.steps).map(s => ({ workflowId: string(s.workflowId, 120), workflowName: string(s.workflowName, 200),
      action: string(s.action), input: string(s.input), output: string(s.output), humanGate: string(s.humanGate) })),
    skills: list(value.skills, 128).map(s => ({ id: string(s.id, 120), name: string(s.name, 200), summary: string(s.summary),
      scope: s.scope === 'role' ? 'role' : 'workflow', workflowId: string(s.workflowId, 120), workflowName: string(s.workflowName, 200),
      coverage: s.coverage === 'partial' ? 'partial' : 'reuse', presence: string(s.presence, 120), sourceLevel: string(s.sourceLevel, 120),
      sourceRefs: list(s.sourceRefs).map(r => string(r, 200)) })),
    materials: list(value.materials, 128).map(m => ({ id: string(m.id, 120), name: string(m.name, 200), description: string(m.description),
      sourceRefs: list(m.sourceRefs).map(r => string(r, 200)), status: 'unreviewed', kind: m.kind === 'required-input' ? 'required-input' : 'material-candidate' })),
    sourceRefs: list(value.sourceRefs).map(r => string(r, 200)),
    fileAccess: { status: 'unconfigured', requestedRoots: [] }
  };
}
function briefFromWorkflow(bundle, role) {
  const steps = [], skills = [], materials = [];
  const evidence = bundle.dependencyEvidence || {};
  const catalog = new Map(list(evidence.skills, 128).map(s => [s.id, s]));
  const generated = new Map(list(evidence.generatedWorkflows).map(w => [w.id, w]));
  for (const workflow of list(bundle.workflows)) {
    const assigned = list(workflow.steps).filter(step => step.actor === role.id);
    if (!assigned.length) continue;
    for (const step of assigned) steps.push({ workflowId: workflow.id, workflowName: workflow.name,
      action: step.action, input: step.input, output: step.output, humanGate: step.humanGate });
    const links = generated.get(workflow.id) || {};
    for (const [field, coverage] of [['reuseSkillRefs', 'reuse'], ['partialSkillRefs', 'partial']]) {
      for (const id of list(links[field])) {
        const skill = catalog.get(id) || { id, name: id, presence: 'missing', sourceLevel: 'unknown' };
        skills.push({ id, name: skill.name, summary: skill.summary, scope: 'workflow', workflowId: workflow.id,
          workflowName: workflow.name, coverage, presence: skill.presence, sourceLevel: skill.sourceLevel });
      }
    }
  }
  // Optional safe projection supplied by the profile exporter. The projection
  // describes capability designs and material candidates, never loaded content.
  const resources = role.resourcePlan || {};
  for (const s of list(resources.skills)) skills.push({ id: s.id, name: s.name, summary: s.summary,
    sourceRefs: s.sourceRefs, scope: 'role', presence: 'needs-design-and-tool-validation', sourceLevel: 'capability-specification' });
  for (const m of list(resources.materials)) materials.push({ id: m.id, name: m.name,
    description: m.description, sourceRefs: m.sourceRefs, kind: m.kind });
  return normalizeBrief({ firstResult: role.firstResult, confirmation: role.confirm, steps, skills, materials, sourceRefs: role.sourceRefs });
}
function legacyIdentity(draft) {
  const { benchmarkPlan, ...identity } = draft;
  return { ...identity, bots: draft.bots.map(({ brief, ...bot }) => bot) };
}
module.exports = { normalizeBrief, briefFromWorkflow, legacyIdentity };
