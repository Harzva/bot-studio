'use strict';

// Personal acceptance designs only. Never import results, approvals, sample
// contents or permissions as if the recommended BOT had already been tested.
const { fail } = require('./workspace-plan-files');
const SCHEMA = 'mate.personal-benchmark/0.1';
const UNSAFE_LABEL = /(?:^|\s)(?:\/|~\/|[A-Za-z]:[\\/])|(?:\/Users\/|\/Volumes\/|\/private\/|file:\/\/|\.\.\/|\.\.\\)/;
function invalid() { fail('WORKSPACE_PLAN_INVALID', '个人 Benchmark 格式、引用或未验收状态无效。'); }
function object(value) { if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(); return value; }
function text(value, max = 2000, empty = false) {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f]/.test(value) || UNSAFE_LABEL.test(value) || !empty && !value.trim()) invalid();
  return value.trim();
}
function list(value, max = 64) { if (!Array.isArray(value) || value.length > max) invalid(); return value; }
function strings(value, max = 64) { return list(value, max).map(v => text(v)); }
function id(value) { const v = text(value, 200); if (!/^[A-Za-z0-9_:-]+$/.test(v)) invalid(); return v; }
function unique(values) { if (new Set(values).size !== values.length) invalid(); return values; }
function refs(value, allowed) {
  const result = unique(list(value, 256).map(id));
  if (!result.length || allowed && result.some(v => !allowed.has(v))) invalid();
  return result;
}
function normalizeBenchmark(value, roleIds, allowedRefs) {
  if (value == null) return null;
  object(value);
  if (value.schemaVersion !== SCHEMA || value.scope !== 'personal' || value.status !== 'draft' ||
      !/^[a-f0-9]{64}$/.test(value.profileDigest || '')) invalid();
  const sourceRefs = refs(value.sourceRefs, allowedRefs), sources = new Set(sourceRefs), roles = new Set(roleIds);
  const habits = list(value.habits, 16).map(h => {
    object(h); if (h.status !== 'needs-subject-confirmation') invalid();
    return { id: id(h.id), name: text(h.name, 200), description: text(h.description), sourceRefs: refs(h.sourceRefs, sources),
      confidence: text(h.confidence, 200), status: 'needs-subject-confirmation' };
  });
  unique(habits.map(h => h.id));
  const habitIds = new Set(habits.map(h => h.id));
  const cases = list(value.cases, 32).map(c => {
    object(c); object(c.sample);
    if (!['workflow', 'role-first-result'].includes(c.scenarioKind) || c.status !== 'not-run' || c.approval !== 'pending' ||
        c.result !== null || c.sample.status !== 'not-selected' || list(c.sample.inputRefs).length || list(c.sample.holdoutRefs).length) invalid();
    const participants = refs(c.roleIds, roles), workflowId = text(c.workflowId, 200, true);
    if (c.scenarioKind === 'workflow' ? !workflowId : workflowId !== '') invalid();
    const criteria = list(c.criteria, 32).map(q => {
      object(q); if (q.status !== 'proposed') invalid();
      const evidence = strings(q.evidence); if (!evidence.length) invalid();
      return { id: id(q.id), label: text(q.label, 200), check: text(q.check), evidence,
        sourceRefs: refs(q.sourceRefs, sources), status: 'proposed' };
    });
    if (!criteria.length) invalid(); unique(criteria.map(q => q.id));
    const metrics = list(c.metrics, 16).map(m => {
      object(m); if (m.baseline !== null || m.target !== null || m.status !== 'needs-baseline') invalid();
      return { id: id(m.id), label: text(m.label, 200), unit: text(m.unit, 80), baseline: null, target: null, status: 'needs-baseline' };
    });
    unique(metrics.map(m => m.id));
    const inputs = strings(c.inputs), expectedOutputs = strings(c.expectedOutputs), humanGates = strings(c.humanGates);
    if (!inputs.length || !expectedOutputs.length || !humanGates.length) invalid();
    const habitRefs = unique(list(c.habitRefs || [], 16).map(id));
    if (habitRefs.some(ref => !habitIds.has(ref))) invalid();
    return { id: id(c.id), title: text(c.title, 200), scenarioKind: c.scenarioKind, workflowId, roleIds: participants,
      sourceRefs: refs(c.sourceRefs, sources), confidence: text(c.confidence, 200), task: text(c.task), inputs, expectedOutputs, humanGates,
      habitRefs, criteria, metrics, status: 'not-run', approval: 'pending', sample: { status: 'not-selected', inputRefs: [], holdoutRefs: [] }, result: null };
  });
  if (!cases.length) invalid(); unique(cases.map(c => c.id));
  const policy = object(value.acceptancePolicy);
  if (policy.requiresHumanReview !== true || policy.missingEvidence !== 'not-evaluated' || policy.noImplicitExecution !== true) invalid();
  return { schemaVersion: SCHEMA, scope: 'personal', subject: text(value.subject, 200), profileDigest: value.profileDigest,
    ruleVersion: text(value.ruleVersion, 120), status: 'draft', sourceRefs, habits, cases,
    acceptancePolicy: { requiresHumanReview: true, missingEvidence: 'not-evaluated', noImplicitExecution: true },
    recordFields: strings(value.recordFields, 32) };
}
function benchmarkFromWorkflow(bundle) {
  if (bundle.benchmarkPlan == null) return null;
  const roles = bundle.roles.map(r => r.id), workflows = new Map((bundle.workflows || []).map(w => [w.id, w]));
  const allowed = new Set([...(bundle.evidenceSources || []).map(s => s.id), ...(bundle.profileEvidenceIds || []),
    ...(bundle.workflows || []).flatMap(w => (w.steps || []).map((_, i) => w.id + ':' + (i + 1)))]);
  const plan = normalizeBenchmark(bundle.benchmarkPlan, roles, allowed);
  if (plan.subject !== bundle.subject) invalid();
  const profileSources = (bundle.evidenceSources || []).filter(s => s.kind === 'selected-source-profile');
  if (profileSources.length !== 1 || profileSources[0].sha256 !== plan.profileDigest) invalid();
  for (const c of plan.cases) {
    if (c.scenarioKind !== 'workflow') continue;
    const flow = workflows.get(c.workflowId); if (!flow) invalid();
    const actors = new Set(flow.steps.map(s => s.actor).filter(actor => roles.includes(actor)));
    if (c.roleIds.length !== actors.size || c.roleIds.some(actor => !actors.has(actor))) invalid();
  }
  return plan;
}
module.exports = { normalizeBenchmark, benchmarkFromWorkflow };
