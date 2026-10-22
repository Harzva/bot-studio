'use strict';

const crypto = require('node:crypto');
const SCHEMA_VERSION = 'openbot.discovery-recommendations/1';
const TOP_KEYS = ['schemaVersion', 'workspaces', 'bots', 'skills', 'continuity'];
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** Model recommendations are inert data; only this allowlisted graph may reach apply planning. */
function validateRecommendations(input, { inventory, existingBots = [] } = {}) {
  const errors = [];
  if (typeof input === 'string') {
    if (Buffer.byteLength(input) > 1024 * 1024) return { valid: false, value: null, errors: ['Recommendation exceeds 1 MiB'] };
    try { input = JSON.parse(input); } catch { return { valid: false, value: null, errors: ['Recommendation must be strict JSON'] }; }
  }
  if (typeof input === 'object' && input !== null) {
    try { if (Buffer.byteLength(JSON.stringify(input)) > 1024 * 1024) return { valid: false, value: null, errors: ['Recommendation exceeds 1 MiB'] }; }
    catch { return { valid: false, value: null, errors: ['Recommendation must be serializable JSON'] }; }
  }
  const fail = message => { if (errors.length < 100) errors.push(message); };
  const fields = (obj, allowed, at) => {
    if (!plain(obj)) { fail(`${at}: expected object`); return false; }
    for (const key of Object.keys(obj)) if (!allowed.includes(key)) fail(`${at}: unknown field ${key}`);
    return true;
  };
  const text = (value, at, max = 500) => {
    if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value)) { fail(`${at}: expected nonempty text (max ${max})`); return false; }
    return true;
  };
  const validId = (value, at) => {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)) { fail(`${at}: invalid id`); return false; }
    return true;
  };
  const array = (value, at) => {
    if (!Array.isArray(value) || value.length > 1000) { fail(`${at}: expected array (max 1000)`); return []; }
    return value;
  };
  if (!fields(input, TOP_KEYS, 'recommendation')) return { valid: false, value: null, errors };
  if (input.schemaVersion !== SCHEMA_VERSION) fail(`schemaVersion must be ${SCHEMA_VERSION}`);
  const groups = {};
  for (const key of TOP_KEYS.slice(1)) groups[key] = array(input[key], key);
  if (!groups.workspaces.length) fail('workspaces must not be empty');
  const projectIds = new Set((inventory?.projects || []).map(p => p.id));
  const skillIds = new Set((inventory?.skills || []).map(p => p.id));
  const sourceIds = new Set((inventory?.memorySources || []).map(p => p.id));
  const evidenceIds = new Set((inventory?.evidence || []).map(p => p.id));
  const existingIds = new Set(existingBots.map(bot => typeof bot === 'string' ? bot : bot.id));
  const botIds = new Set(existingIds);
  const uniqueIds = new Set();
  for (const [group, items] of Object.entries(groups)) {
    for (const [index, obj] of items.entries()) {
      if (!plain(obj)) { fail(`${group}[${index}]: expected object`); continue; }
      if (!validId(obj.id, `${group}[${index}].id`)) continue;
      const key = obj.id;
      if (uniqueIds.has(key)) fail(`${group}: duplicate id ${obj.id}`);
      uniqueIds.add(key);
      if (group === 'bots') {
        if (obj.action === 'create') {
          if (existingIds.has(obj.id)) fail(`bots: draft id collides with existing bot ${obj.id}`);
        } else if (obj.action === 'reuse' && obj.id !== obj.existingBotId) fail(`bots: reuse id must equal existingBotId ${obj.id}`);
        botIds.add(obj.id);
      }
    }
  }
  const refs = (values, allowed, at) => {
    const items = array(values, at), seen = new Set();
    for (const ref of items) {
      if (!validId(ref, at)) continue;
      if (!allowed.has(ref)) fail(`${at}: unknown reference ${ref}`);
      if (seen.has(ref)) fail(`${at}: duplicate reference ${ref}`);
      seen.add(ref);
    }
  };
  const common = (obj, at) => {
    text(obj.reason, `${at}.reason`);
    refs(obj.evidenceRefs, evidenceIds, `${at}.evidenceRefs`);
    if (!Array.isArray(obj.evidenceRefs) || !obj.evidenceRefs.length) fail(`${at}: evidenceRefs must not be empty`);
  };
  for (const obj of groups.workspaces) {
    if (!fields(obj, ['id', 'name', 'projectIds', 'botIds', 'evidenceRefs', 'reason'], 'workspace')) continue;
    if (!Array.isArray(obj.projectIds) || !obj.projectIds.length) fail('workspace.projectIds must not be empty');
    if (!Array.isArray(obj.botIds) || !obj.botIds.length) fail('workspace.botIds must not be empty');
    text(obj.name, 'workspace.name', 120); refs(obj.projectIds, projectIds, 'workspace.projectIds'); refs(obj.botIds, botIds, 'workspace.botIds'); common(obj, 'workspace');
  }
  for (const obj of groups.bots) {
    if (!fields(obj, ['id', 'name', 'role', 'action', 'existingBotId', 'projectIds', 'skillIds', 'evidenceRefs', 'reason'], 'bot')) continue;
    text(obj.name, 'bot.name', obj.action === 'create' ? 40 : 120); text(obj.role, 'bot.role', 1000);
    if (!['create', 'reuse'].includes(obj.action)) fail('bot.action must be create or reuse');
    if (obj.action === 'reuse' && !existingIds.has(obj.existingBotId)) fail(`bot.existingBotId: unknown reference ${obj.existingBotId}`);
    if (obj.action === 'create' && Object.hasOwn(obj, 'existingBotId')) fail('bot.create cannot specify existingBotId');
    refs(obj.projectIds, projectIds, 'bot.projectIds'); refs(obj.skillIds, skillIds, 'bot.skillIds'); common(obj, 'bot');
  }
  for (const obj of groups.skills) {
    if (!fields(obj, ['id', 'botIds', 'projectIds', 'evidenceRefs', 'reason'], 'skill')) continue;
    if (!skillIds.has(obj.id)) fail(`skill.id: unknown reference ${obj.id}`);
    refs(obj.botIds, botIds, 'skill.botIds'); refs(obj.projectIds, projectIds, 'skill.projectIds'); common(obj, 'skill');
  }
  for (const obj of groups.continuity) {
    if (!fields(obj, ['id', 'projectId', 'sourceId', 'mode', 'botId', 'evidenceRefs', 'reason'], 'continuity')) continue;
    if (!projectIds.has(obj.projectId)) fail(`continuity.projectId: unknown reference ${obj.projectId}`);
    if (!sourceIds.has(obj.sourceId)) fail(`continuity.sourceId: unknown reference ${obj.sourceId}`);
    if (!['reference', 'handoff'].includes(obj.mode)) fail('continuity.mode must be reference or handoff');
    if (Object.hasOwn(obj, 'botId') && !botIds.has(obj.botId)) fail(`continuity.botId: unknown reference ${obj.botId}`);
    common(obj, 'continuity');
  }
  if (!inventory || !Array.isArray(inventory.projects)) fail('Validated scan inventory is required');
  return { valid: errors.length === 0, value: errors.length ? null : JSON.parse(JSON.stringify(input)), errors };
}

function createDiscoveryProfile({ inventory, recommendation, existingBots = [] } = {}) {
  if (!inventory || !Array.isArray(inventory.projects)) throw new TypeError('inventory is required');
  const validation = recommendation == null ? { valid: false, value: null, errors: [] } : validateRecommendations(recommendation, { inventory, existingBots });
  const canApply = validation.valid && inventory.status !== 'aborted';
  const value = { schemaVersion: 'openbot.discovery-profile/1', id: `profile_${hash([inventory.id, validation.value]).slice(0, 20)}`, generatedAt: new Date().toISOString(), status: recommendation == null ? 'pending_model' : validation.valid ? (canApply ? 'proposal' : 'scan_aborted') : 'invalid_recommendation', inventory, recommendations: validation.value, errors: validation.errors, canApply };
  value.counts = { projects: inventory.projects.length, workspaces: validation.value?.workspaces.length || 0, bots: validation.value?.bots.length || 0, skills: validation.value?.skills.length || 0, continuity: validation.value?.continuity.length || 0 };
  return value;
}

/** No raw rules, source bodies, agent home databases or credentials enter the model context. */
function buildAnalysisBatches(inventory, { maxProjects = 30, maxBytes = 100000 } = {}) {
  if (!Number.isInteger(maxProjects) || maxProjects < 1 || !Number.isInteger(maxBytes) || maxBytes < 1024) throw new TypeError('Invalid batch limits');
  const batches = [];
  let batch = { schemaVersion: inventory.schemaVersion, scanId: inventory.id, projects: [], evidence: [], skills: [], memorySources: [] };
  const flush = () => { if (batch.projects.length) { batches.push(batch); batch = { schemaVersion: inventory.schemaVersion, scanId: inventory.id, projects: [], evidence: [], skills: [], memorySources: [] }; } };
  for (const project of inventory.projects) {
    // Paths remain exclusively in the trusted host inventory. The model can bind only opaque IDs.
    const item = { id: project.id, name: project.name, type: project.type, confidence: project.confidence, manifests: project.manifests, agentMarkers: project.agentMarkers, evidenceRefs: project.evidenceRefs, ownership: project.ownership,
      components: (project.components || []).map(component => ({ id: component.id, name: component.name, type: component.type, manifests: component.manifests, agentMarkers: component.agentMarkers, evidenceRefs: component.evidenceRefs })) };
    const evidence = inventory.evidence.filter(e => project.evidenceRefs.includes(e.id)).map(e => ({ id: e.id, kind: e.kind, confidence: e.confidence, title: e.title, format: e.format, marker: e.marker }));
    const sources = (inventory.memorySources || []).filter(s => project.checkoutPaths.some(root => s.path === root || s.path.startsWith(root + require('node:path').sep))).map(s => ({ id: s.id, kind: s.kind, evidenceRefs: s.evidenceRefs }));
    const skills = (inventory.skills || []).filter(s => project.checkoutPaths.some(root => s.path.startsWith(root + require('node:path').sep))).map(s => ({ id: s.id, name: s.name, evidenceRefs: s.evidenceRefs }));
    const allRefs = new Set([...evidence.map(e => e.id), ...sources.flatMap(s => s.evidenceRefs), ...skills.flatMap(s => s.evidenceRefs)]);
    for (const e of inventory.evidence) if (allRefs.has(e.id) && !evidence.some(v => v.id === e.id)) evidence.push({ id: e.id, kind: e.kind, confidence: e.confidence });
    const candidate = () => ({ ...batch, projects: [...batch.projects, item], evidence: [...new Map([...batch.evidence, ...evidence].map(e => [e.id, e])).values()], memorySources: [...new Map([...batch.memorySources, ...sources].map(e => [e.id, e])).values()], skills: [...new Map([...batch.skills, ...skills].map(e => [e.id, e])).values()] });
    if (batch.projects.length && (batch.projects.length >= maxProjects || Buffer.byteLength(JSON.stringify(candidate())) > maxBytes)) flush();
    batch = candidate();
    if (Buffer.byteLength(JSON.stringify(batch)) > maxBytes) throw new RangeError(`Project ${project.id} exceeds analysis batch byte limit`);
  }
  flush();
  // Explicit agent-home sources can be global to the authorized inventory, without a project path relationship.
  const emittedSkills = new Set(batches.flatMap(b => b.skills.map(s => s.id)));
  const emittedSources = new Set(batches.flatMap(b => b.memorySources.map(s => s.id)));
  let metadata = { schemaVersion: inventory.schemaVersion, scanId: inventory.id, projects: [], evidence: [], skills: [], memorySources: [], agentSources: [] };
  const pushMetadata = () => { if (metadata.skills.length || metadata.memorySources.length || metadata.agentSources.length) batches.push(metadata); metadata = { schemaVersion: inventory.schemaVersion, scanId: inventory.id, projects: [], evidence: [], skills: [], memorySources: [], agentSources: [] }; };
  const append = (group, item) => {
    const evidence = inventory.evidence.filter(e => (item.evidenceRefs || []).includes(e.id)).map(e => ({ id: e.id, kind: e.kind, confidence: e.confidence }));
    const candidate = () => ({ ...metadata, [group]: [...metadata[group], item], evidence: [...new Map([...metadata.evidence, ...evidence].map(e => [e.id, e])).values()] });
    if (Buffer.byteLength(JSON.stringify(candidate())) > maxBytes) pushMetadata();
    metadata = candidate();
    if (Buffer.byteLength(JSON.stringify(metadata)) > maxBytes) throw new RangeError('Source metadata exceeds analysis batch byte limit');
  };
  for (const source of inventory.memorySources || []) if (!emittedSources.has(source.id)) append('memorySources', { id: source.id, kind: source.kind, evidenceRefs: source.evidenceRefs });
  for (const skill of inventory.skills || []) if (!emittedSkills.has(skill.id)) append('skills', { id: skill.id, name: skill.name, evidenceRefs: skill.evidenceRefs });
  for (const source of inventory.agentSources || []) append('agentSources', { id: source.id, runtime: source.runtime, historyCapabilities: source.historyCapabilities, metadata: source.metadata, ownership: source.ownership });
  pushMetadata();
  return batches;
}

module.exports = { SCHEMA_VERSION, validateRecommendations, createDiscoveryProfile, buildAnalysisBatches };
