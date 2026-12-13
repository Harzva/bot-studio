'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { runImmediateTransaction, validBotId } = require('./persistence');
const { scanPayloadForLeaks } = require('./evolution-core');

const FILE_NAME = 'bot-task-reflection.sqlite';
const POLICY = Object.freeze({ version: 1, reviewWindowDays: 30, repeatThreshold: 2 });
const MAX_LINES = 6;
const SOURCES = new Set(['taskboard', 'workspace', 'organization', 'team', 'cli', 'cli-worker', 'benchmark']);
const DIGEST = /^[a-f0-9]{64}$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9_:-]{0,199}$/;
const OUTCOMES = new Set(['completed', 'failed']);
const REVIEWS = new Set(['passed', 'unmet']);
const REVIEW_KINDS = new Set(['independent', 'host-check', 'owner-confirmation']);
const PLAN_HEADING = /^(?:#{1,6}\s*)?(?:\*\*)?(?:plan|execution plan|implementation plan|approach|执行计划|执行步骤|实施计划|实施步骤|任务规划|处理步骤|计划|规划)(?:\*\*)?\s*[:：]?\s*$/i;
const LIST_ITEM = /^(?:[-*+]\s+|\d{1,2}[.)、．]\s*)(.*)$/;

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function safeLine(value, max = 240) {
  if (typeof value !== 'string' || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) return '';
  const line = value.replace(/\s+/g, ' ').trim();
  if (!line || line.length > max || !scanPayloadForLeaks(line, { maxFindings: 1 }).ok) return '';
  return line;
}

function evidenceLines(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.slice(0, 20).map(value => safeLine(value)).filter(Boolean))].slice(0, MAX_LINES);
}

function planFromText(value) {
  if (typeof value !== 'string') return [];
  const lines = value.slice(0, 24_000).split(/\r?\n/);
  let inPlan = false;
  let fenced = false;
  const plan = [];
  for (const source of lines) {
    const line = source.trim();
    if (/^(?:```|~~~)/.test(line)) {
      if (inPlan && plan.length) break;
      fenced = !fenced;
      continue;
    }
    if (fenced || !line) continue;
    if (PLAN_HEADING.test(line)) {
      inPlan = true;
      continue;
    }
    if (!inPlan) continue;
    const item = LIST_ITEM.exec(line);
    if (!item) break;
    plan.push(item[1]);
    if (plan.length >= MAX_LINES) break;
  }
  return evidenceLines(plan);
}

function materialFor(event, review) {
  const plan = evidenceLines(event.plan);
  const executedPlan = plan.length ? plan : planFromText(event.planText);
  const observedPlan = executedPlan.length ? executedPlan : planFromText(event.requestPlan);
  const criteria = evidenceLines(event.criteria);
  if (observedPlan.length < 2 && !(observedPlan.length && criteria.length) && !(review && criteria.length >= 2)) return null;
  return {
    title: safeLine(event.title, 120),
    plan: observedPlan,
    criteria,
    reason: event.outcome === 'failed' || review?.status === 'unmet' ? 'repair' : review ? 'checked' : 'plan',
    review: review?.status || null,
  };
}

function methodKey(material) {
  const lines = material.plan.length ? material.plan : material.criteria.toSorted();
  return digest(lines.map(line => line.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]+/gu, ' ').trim()));
}

function classRecommendation(material, botId, baseline = {}, review) {
  const normalize = value => value.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]+/gu, ' ').trim();
  const title = normalize(material.title);
  const comparable = (Array.isArray(baseline.skills) ? baseline.skills : []).filter(skill => validBotId(skill?.id));
  const comparableSteps = [...material.plan, ...material.criteria].map(normalize).filter(line => line.length >= 8);
  const sameTitle = comparable.filter(skill => title && title === normalize(safeLine(skill.name, 120)));
  const matching = comparable.filter(skill => {
    const description = typeof skill.desc === 'string' ? skill.desc : '';
    const steps = planFromText(description);
    return Boolean(steps.length && material.plan.length && methodKey({ plan: steps }) === methodKey(material)) ||
      (sameTitle.includes(skill) && comparableSteps.some(line => normalize(description).includes(line)));
  });
  const skill = matching.length === 1 ? matching[0] : null;
  const existing = skill ? normalize(typeof skill.desc === 'string' ? skill.desc : '') : '';
  const extendsSkill = skill && (review === 'unmet' || [...material.plan, ...material.criteria].some(line =>
    !existing.includes(normalize(line))));
  return {
    kind: baseline.unverified || matching.length > 1 || (!skill && sameTitle.length) ? 'needs-review'
      : !skill ? 'new-skill' : extendsSkill ? 'update-skill' : 'covered',
    classBotId: botId,
    classVersion: Number.isSafeInteger(baseline.version) && baseline.version >= 0 ? baseline.version : null,
    classRevision: Number.isSafeInteger(baseline.revision) && baseline.revision >= 0 ? baseline.revision : null,
    ...(typeof baseline.digest === 'string' && DIGEST.test(baseline.digest) ? { classDigest: baseline.digest } : {}),
    ...(skill ? { skillId: skill.id, beforeSkillDigest: digest(skill) } : {}),
  };
}

function validRef(value) {
  return typeof value === 'string' && REF.test(value);
}

function normalizeReview(event) {
  const value = event.review;
  if (!value || !REVIEWS.has(value.status) || !REVIEW_KINDS.has(value.kind) ||
      !validRef(value.reviewerId) || !validRef(value.receiptId) || value.receiptId !== event.eventId ||
      value.taskId !== event.taskId || value.sourceRunId !== event.runId ||
      typeof value.outputDigest !== 'string' || !DIGEST.test(value.outputDigest) ||
      (value.kind === 'independent' && value.reviewerId === event.botId)) return null;
  return { status: value.status, kind: value.kind, reviewerId: value.reviewerId, receiptId: value.receiptId,
    taskId: value.taskId, sourceRunId: value.sourceRunId, outputDigest: value.outputDigest };
}

function openDatabase(home) {
  const { DatabaseSync } = require('node:sqlite');
  const directory = path.join(home, 'bot-task-reflection');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const owner = fs.lstatSync(directory);
  if (!owner.isDirectory() || owner.uid !== process.getuid() || (owner.mode & 0o077) !== 0) {
    throw Object.assign(new Error('Task reflection storage must be private.'), { code: 'TASK_REFLECTION_STORAGE' });
  }
  const file = path.join(directory, FILE_NAME);
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const stat = fs.lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== owner.uid)) {
      throw Object.assign(new Error('Task reflection storage has an invalid file.'), { code: 'TASK_REFLECTION_STORAGE' });
    }
  }
  const db = new DatabaseSync(file);
  try {
    fs.chmodSync(file, 0o600);
    db.exec(`
      PRAGMA busy_timeout = 2000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS methods (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        method_key TEXT NOT NULL,
        material TEXT NOT NULL,
        draft INTEGER NOT NULL,
        UNIQUE(space_id, bot_id, instance_id, method_key)
      );
      CREATE INDEX IF NOT EXISTS methods_scope ON methods(space_id, bot_id, instance_id, draft);
      CREATE TABLE IF NOT EXISTS feedback (
        id TEXT PRIMARY KEY,
        method_id TEXT NOT NULL REFERENCES methods(id),
        task_key TEXT NOT NULL,
        canonical_task_key TEXT NOT NULL,
        space_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        source TEXT NOT NULL,
        run_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        evidence_digest TEXT NOT NULL,
        review TEXT,
        review_kind TEXT,
        binding TEXT NOT NULL,
        at INTEGER NOT NULL,
        policy_version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS instance_policy (
        space_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        revision INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (space_id, bot_id, instance_id)
      );
      CREATE INDEX IF NOT EXISTS feedback_method ON feedback(method_id, at);
      CREATE INDEX IF NOT EXISTS feedback_task ON feedback(space_id, bot_id, instance_id, task_key);
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function feedbackCounts(db, methodId, since) {
  return db.prepare(`
    SELECT count(DISTINCT task_key) AS occurrences,
           count(DISTINCT CASE WHEN at >= ? THEN task_key END) AS recentOccurrences,
           min(at) AS firstSeenAt, max(at) AS at
    FROM feedback WHERE method_id = ?
  `).get(since, methodId);
}

function createBotTaskReflection({ home, getBot, getClassBaseline = (_event, bot) => ({ skills: bot.skills, revision: bot.settingsRevision }),
  getKnowledgeBinding = () => null, appendKnowledgeEvidence, now = Date.now, changed = () => {} }) {
  const file = path.join(home, 'bot-task-reflection', FILE_NAME);
  const since = () => now() - POLICY.reviewWindowDays * 86400_000;
  function withDatabase(operation, empty = null) {
    if (empty !== null && !fs.existsSync(file)) return empty;
    const db = openDatabase(home);
    try { return operation(db); } finally { db.close(); }
  }

  function policyRow(db, { spaceId, botId, instanceId }) {
    return db.prepare('SELECT enabled, revision, updated_at AS updatedAt FROM instance_policy WHERE space_id = ? AND bot_id = ? AND instance_id = ?')
      .get(spaceId, botId, instanceId);
  }

  function validInstance(scope) {
    return validBotId(scope?.spaceId) && scope.spaceId !== 'personal' && validBotId(scope.botId) && validRef(scope.instanceId);
  }

  function readInstancePolicy(scope) {
    if (!validInstance(scope)) throw Object.assign(new Error('Invalid Bot instance.'), { code: 'TASK_REFLECTION_SCOPE' });
    const row = withDatabase(db => policyRow(db, scope), {});
    return { enabled: row?.enabled !== 0, revision: row?.revision || 0 };
  }

  function setInstancePolicy(scope, { enabled, expectedRevision }) {
    if (!validInstance(scope) || typeof enabled !== 'boolean' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw Object.assign(new Error('Invalid reflection setting.'), { code: 'TASK_REFLECTION_INVALID' });
    }
    const result = withDatabase(db => runImmediateTransaction(db, () => {
      const previous = policyRow(db, scope);
      const revision = previous?.revision || 0;
      if (revision !== expectedRevision) throw Object.assign(new Error('Reflection preference has changed.'), { code: 'STALE_REVISION' });
      if ((previous?.enabled !== 0) === enabled) return { enabled, revision };
      db.prepare(`
        INSERT INTO instance_policy VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(space_id, bot_id, instance_id) DO UPDATE SET
        enabled = excluded.enabled, revision = excluded.revision, updated_at = excluded.updated_at
      `).run(scope.spaceId, scope.botId, scope.instanceId, Number(enabled), revision + 1, now());
      return { enabled, revision: revision + 1 };
    }));
    try { changed({ spaceId: scope.spaceId, botId: scope.botId }); } catch (_) { /* Setting already committed. */ }
    return result;
  }

  function record(event) {
    if (!event || !validBotId(event.botId) || !validBotId(event.spaceId) ||
        !SOURCES.has(event.source) || !validRef(event.eventId) || !validRef(event.runId) ||
        !OUTCOMES.has(event.outcome) || typeof event.evidenceDigest !== 'string' || !DIGEST.test(event.evidenceDigest) ||
        (event.instanceId != null && !validRef(event.instanceId)) ||
        (event.taskId != null && !validRef(event.taskId)) ||
        (event.canonicalTaskId != null && !validRef(event.canonicalTaskId)) ||
        (event.spaceId !== 'personal' && !validInstance(event))) return { status: 'unconfirmed' };
    const bot = getBot(event.botId);
    if (!bot || (event.spaceId === 'personal' && bot.taskReflectionEnabled === false)) return { status: 'disabled' };
    const observedAt = Number.isSafeInteger(event.settledAt) && event.settledAt > 0 ? Math.min(event.settledAt, now()) : now();
    if (event.spaceId === 'personal' && bot.taskReflectionChangedAt > observedAt) return { status: 'disabled' };

    const review = normalizeReview(event);
    if (event.review && !review) return { status: 'unconfirmed-review' };
    const material = materialFor(event, review);
    if (!material && !review) return { status: 'no-candidate' };

    const { botId, spaceId, source, eventId, runId, outcome, evidenceDigest } = event;
    const instanceId = event.instanceId ?? '';
    const taskKey = digest(event.taskId ?? [source, runId]);
    const canonicalTaskKey = digest(event.canonicalTaskId ?? [botId, instanceId, event.taskId ?? [source, runId]]);
    const id = 'reflection_' + digest([spaceId, botId, instanceId, source, eventId]);
    if (!material && !fs.existsSync(file)) return { status: 'no-candidate' };
    let knowledgeEvidence;
    const result = withDatabase(db => runImmediateTransaction(db, () => {
      if (spaceId !== 'personal') {
        const policy = policyRow(db, { spaceId, botId, instanceId });
        if (policy?.enabled === 0 || policy?.updatedAt > observedAt) return { status: 'disabled' };
      }
      const prior = db.prepare(`SELECT evidence_digest AS evidenceDigest, method_id AS methodId, run_id AS runId,
        outcome, at AS settledAt, policy_version AS ruleVersion, binding FROM feedback WHERE id = ?`).get(id);
      if (prior) {
        if (prior.evidenceDigest !== evidenceDigest) return { status: 'conflict' };
        const { binding, ...receipt } = prior;
        knowledgeEvidence = { ...receipt, binding: JSON.parse(binding).knowledge, feedbackId: id };
        return { status: 'duplicate' };
      }

      // A verification augments the source task when its receipt arrives later.
      const original = review && db.prepare(`
        SELECT method_id, binding FROM feedback
        WHERE space_id = ? AND bot_id = ? AND instance_id = ? AND task_key = ? AND run_id = ?
          AND review IS NULL AND outcome = 'completed' AND evidence_digest = ?
        ORDER BY at, id LIMIT 1
      `).get(spaceId, botId, instanceId, taskKey, runId, review.outputDigest);
      if (review && !original) return { status: 'unconfirmed-review' };
      if (!original && !material) return { status: 'no-candidate' };
      const fingerprint = original ? null : methodKey(material);
      const methodId = original?.method_id || 'method_' + digest([spaceId, botId, instanceId, fingerprint]);
      let method = db.prepare('SELECT draft, material FROM methods WHERE id = ?').get(methodId);
      const existed = Boolean(method);
      if (!method) {
        const serialized = JSON.stringify(material);
        db.prepare('INSERT INTO methods VALUES (?, ?, ?, ?, ?, ?, 0)')
          .run(methodId, spaceId, botId, instanceId, fingerprint, serialized);
        method = { draft: 0, material: serialized };
      }
      const previous = JSON.parse(method.material);
      const priorIndependent = review && previous.verification?.kind === 'independent' && db.prepare(
        "SELECT max(at) AS at FROM feedback WHERE method_id = ? AND review_kind = 'independent'"
      ).get(methodId);
      const keepIndependent = priorIndependent && (review?.kind !== 'independent' || priorIndependent.at > observedAt);
      const originalMaterial = original ? JSON.parse(original.binding).sourceMaterial || previous : material;
      const reviewedCriteria = review ? evidenceLines(event.criteria) : [];
      const selected = !review || keepIndependent ? previous : { ...originalMaterial,
        criteria: reviewedCriteria.length ? reviewedCriteria : originalMaterial.criteria,
        review: review.status,
        verification: review, reason: review.status === 'unmet' ? 'repair' : 'checked' };
      selected.knowledgeBinding = getKnowledgeBinding(event, selected) || null;
      const binding = JSON.stringify({ taskId: event.taskId ?? runId, instanceRevision: event.instanceRevision ?? null,
        review, ...(review ? {} : { sourceMaterial: material }), knowledge: selected.knowledgeBinding });
      db.prepare('INSERT INTO feedback VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, methodId, taskKey, canonicalTaskKey, spaceId, botId, instanceId, source, runId, outcome, evidenceDigest,
          review?.status ?? null, review?.kind ?? null, binding, observedAt, POLICY.version);
      const frequency = feedbackCounts(db, methodId, since());
      selected.classRecommendation = classRecommendation(selected, botId, getClassBaseline(event, bot), selected.verification?.status);
      const strongEvidence = review?.kind === 'independent' || (review?.kind === 'host-check' && review.status === 'unmet');
      const draft = selected.classRecommendation.kind !== 'covered' &&
        Boolean(method.draft || strongEvidence || frequency.recentOccurrences >= POLICY.repeatThreshold);
      db.prepare('UPDATE methods SET draft = ?, material = ? WHERE id = ?')
        .run(Number(draft), JSON.stringify(selected), methodId);
      knowledgeEvidence = { binding: selected.knowledgeBinding, feedbackId: id, methodId, runId, evidenceDigest,
        outcome, settledAt: observedAt, ruleVersion: POLICY.version };
      return { status: draft ? (method.draft ? 'updated' : 'draft') : 'observed', methodId,
        known: existed, ...frequency };
    }));
    if (knowledgeEvidence?.binding?.library === 'bot' && typeof appendKnowledgeEvidence === 'function') {
      // The observation and its page binding are already committed. A replay
      // can finish the scoped append if the Wiki write failed independently.
      try { Promise.resolve(appendKnowledgeEvidence({ spaceId, botId, instanceId: instanceId || null }, knowledgeEvidence)).catch(() => {}); }
      catch (_) {}
    }
    if (['observed', 'draft', 'updated'].includes(result.status)) {
      try { changed({ spaceId, botId }); } catch (_) { /* The observation is already committed. */ }
    }
    return result;
  }

  function verifiedDraft({ spaceId, botId, instanceId, reflectionId }) {
    if (!validInstance({ spaceId, botId, instanceId }) || !validRef(reflectionId)) return null;
    return withDatabase(db => {
      const method = db.prepare('SELECT material FROM methods WHERE id = ? AND space_id = ? AND bot_id = ? AND instance_id = ? AND draft = 1')
        .get(reflectionId, spaceId, botId, instanceId);
      if (!method) return null;
      const material = JSON.parse(method.material);
      const evidence = db.prepare(`
        SELECT run_id AS runId, evidence_digest AS evidenceDigest, binding
        FROM feedback WHERE method_id = ? AND review_kind = 'independent' AND review = 'passed'
        ORDER BY at DESC, rowid DESC
      `).all(reflectionId).map(row => ({ ...row, ...JSON.parse(row.binding) }))
        .find(row => row.review?.receiptId === material.verification?.receiptId);
      if (!evidence || !Number.isSafeInteger(evidence.instanceRevision)) return null;
      return { ...material, reflectionId, spaceId, botId, instanceId, runId: evidence.runId,
        taskId: evidence.taskId, instanceRevision: evidence.instanceRevision,
        outputDigest: evidence.review.outputDigest,
        verification: { ...evidence.review, reflectionId, evidenceDigest: evidence.evidenceDigest },
      };
    });
  }

  function unverifiedSource({ spaceId, botId, instanceId, reflectionId }) {
    if (!validInstance({ spaceId, botId, instanceId }) || !validRef(reflectionId)) return null;
    return withDatabase(db => {
      const row = db.prepare(`
        SELECT f.run_id AS runId, f.evidence_digest AS outputDigest, f.binding
        FROM methods m JOIN feedback f ON f.method_id = m.id
        WHERE m.id = ? AND m.space_id = ? AND m.bot_id = ? AND m.instance_id = ? AND f.source = 'workspace'
          AND f.outcome = 'completed' AND f.review IS NULL
        ORDER BY f.at DESC, f.rowid DESC LIMIT 1
      `).get(reflectionId, spaceId, botId, instanceId);
      if (!row) return null;
      const { taskId, instanceRevision } = JSON.parse(row.binding);
      return Number.isSafeInteger(instanceRevision) ? { runId: row.runId, outputDigest: row.outputDigest, taskId } : null;
    }, null);
  }

  function list({ spaceId, botId, instanceId = null, includeObserved = false, includeConfirmedGaps = false }) {
    return withDatabase(db => {
      const methods = db.prepare(`
        SELECT m.id, m.material, m.draft, f.outcome, f.run_id AS runId, f.source, f.at,
          EXISTS (SELECT 1 FROM feedback source WHERE source.method_id = m.id AND source.source = 'workspace'
            AND source.outcome = 'completed' AND source.review IS NULL) AS hasWorkspaceSource
        FROM methods m JOIN feedback f ON f.rowid = (
          SELECT rowid FROM feedback WHERE method_id = m.id ORDER BY at DESC, rowid DESC LIMIT 1
        )
        WHERE m.space_id = ? AND m.bot_id = ? AND m.instance_id = ? AND (m.draft = 1 OR ?)
        ORDER BY f.at DESC, f.rowid DESC LIMIT 10
      `).all(spaceId, botId, instanceId ?? '', Number(includeObserved));
      return methods.map(({ material, draft, hasWorkspaceSource, ...candidate }) => {
        const display = JSON.parse(material);
        const recommendsChange = ['update-skill', 'new-skill'].includes(display.classRecommendation?.kind);
        const canReviewClass = Boolean(instanceId && draft && recommendsChange &&
          display.verification?.kind === 'independent' && display.verification.status === 'passed');
        const gaps = includeConfirmedGaps ? db.prepare(`
          SELECT count(DISTINCT task_key) AS count FROM feedback
          WHERE method_id = ? AND review = 'unmet' AND review_kind IN ('independent', 'host-check')
        `).get(candidate.id).count : null;
        return { ...display, ...candidate, draft: Boolean(draft), ...feedbackCounts(db, candidate.id, since()), canReviewClass,
          ...(includeConfirmedGaps ? { confirmedGaps: gaps } : {}),
          canVerifySource: Boolean(instanceId && hasWorkspaceSource && recommendsChange) };
      });
    }, []);
  }

  // This read-only projection is restricted to the owner's personal Bot by
  // the caller. Never project plans, private criteria, bindings or output text.
  function personalTrace({ botId, id }) {
    if (!validBotId(botId) || !getBot(botId) || !validRef(id)) return null;
    const isMethod = /^method_[0-9a-f]{64}$/.test(id);
    return withDatabase(db => {
      db.exec('BEGIN');
      try {
        const ids = isMethod ? [id] : db.prepare(`
          SELECT DISTINCT method_id AS id FROM feedback
          WHERE space_id = 'personal' AND bot_id = ? AND instance_id = ''
            AND json_extract(binding, '$.taskId') = ? LIMIT 2
        `).all(botId, id).map(row => row.id);
        // Do not substitute a nearby method when a task is ambiguous.
        if (ids.length !== 1) return null;
        const method = db.prepare(`
          SELECT id, material, draft FROM methods
          WHERE space_id = 'personal' AND bot_id = ? AND instance_id = '' AND id = ?
        `).get(botId, ids[0]);
        if (!method) return null;
        const values = db.prepare(`
          SELECT id, source, run_id AS runId, task_key AS taskKey, outcome, at,
                 evidence_digest AS digest, review, review_kind AS kind, binding, policy_version AS policy
          FROM feedback WHERE method_id = ? AND bot_id = ? AND space_id = 'personal' AND instance_id = ''
            AND (? IS NULL OR json_extract(binding, '$.taskId') = ?)
          ORDER BY at DESC, rowid DESC LIMIT 41
        `).all(method.id, botId, isMethod ? null : id, isMethod ? null : id);
        if (!values.length) return null;
        const original = db.prepare(`
          SELECT 1 FROM feedback WHERE method_id = ? AND bot_id = ? AND space_id = 'personal' AND instance_id = ''
            AND task_key = ? AND run_id = ? AND review IS NULL AND outcome = 'completed'
            AND evidence_digest = ? AND json_extract(binding, '$.taskId') = ? LIMIT 1
        `);
        const events = values.slice(0, 40).map(row => {
          const { taskId, review } = JSON.parse(row.binding);
          if (!validRef(taskId) || !validRef(row.runId) || !SOURCES.has(row.source) || !OUTCOMES.has(row.outcome) ||
              !DIGEST.test(row.digest) || !Number.isSafeInteger(row.at)) throw new Error('无法核对复盘回执');
          const checked = review && normalizeReview({ review, taskId, eventId: review.receiptId, botId, runId: row.runId });
          const verified = Boolean(checked && row.kind === checked.kind && row.review === checked.status &&
            row.id === 'reflection_' + digest(['personal', botId, '', row.source, checked.receiptId]) &&
            original.get(method.id, botId, row.taskKey, row.runId, checked.outputDigest, taskId));
          return { taskId, runId: row.runId, source: row.source, at: row.at, outcome: row.outcome, policy: row.policy,
            review: verified ? checked.status : row.review ? 'unknown' : null,
            verification: verified ? checked.kind : null, verified, receiptId: verified ? checked.receiptId : null };
        });
        const latest = events[0], material = JSON.parse(method.material);
        const gaps = db.prepare(`
          SELECT count(DISTINCT task_key) AS n FROM feedback WHERE method_id = ?
          AND review = 'unmet' AND review_kind IN ('independent', 'host-check')
        `).get(method.id).n;
        // A historic positive verdict for a different run cannot authorize this one.
        const record = { id: method.id, title: material.title, draft: Boolean(method.draft),
          classRecommendation: { kind: material.classRecommendation?.kind },
          outcome: latest.outcome, ...feedbackCounts(db, method.id, since()), at: latest.at,
          confirmedGaps: gaps, verification: { status: latest.review, kind: latest.verification } };
        return { record, events, truncated: values.length > 40 };
      } finally {
        db.exec('ROLLBACK');
      }
    }, false) || null;
  }

  // The steward gets scoped aggregate evidence, not another Bot's plan text.
  function summarize({ spaceId, botIds, instances = null }) {
    const visible = new Set(botIds);
    const instanceByBot = new Map((instances || []).map(item => [item.botId, item.instanceId]));
    const empty = { candidateCount: 0, repeatCount: 0, latest: [] };
    return withDatabase(db => {
      const methods = db.prepare(`
        SELECT m.id, m.bot_id AS botId, m.instance_id AS instanceId, m.method_key AS methodKey, m.draft, m.material,
               f.run_id AS runId, f.source, f.outcome, f.at
        FROM methods m JOIN feedback f ON f.rowid = (
          SELECT rowid FROM feedback WHERE method_id = m.id ORDER BY at DESC, rowid DESC LIMIT 1
        )
        WHERE m.space_id = ? ORDER BY f.at DESC, f.rowid DESC
      `).all(spaceId).filter(method => visible.has(method.botId) &&
        (spaceId === 'personal' ? !method.instanceId : method.instanceId === instanceByBot.get(method.botId)));
      const rows = methods.map(({ material, ...method }) => {
        const { reason, review, plan, criteria, classRecommendation, verification } = JSON.parse(material);
        return { ...method, ...feedbackCounts(db, method.id, since()), reason, review,
          reviewKind: verification?.kind ?? null, classRecommendation,
          planSteps: plan.length, criteriaCount: criteria.length };
      });
      const groups = new Map();
      for (const row of rows) {
        const group = groups.get(row.methodKey) ?? { methodKey: row.methodKey, tasks: new Set(), recent: new Set(), entries: [] };
        for (const event of db.prepare('SELECT canonical_task_key AS key, at FROM feedback WHERE method_id = ?').all(row.id)) {
          group.tasks.add(event.key);
          if (event.at >= since()) group.recent.add(event.key);
        }
        group.entries.push(row);
        groups.set(row.methodKey, group);
      }
      const rank = [...groups.values()].map(({ methodKey, tasks, recent, entries }) => ({
        methodKey, occurrences: tasks.size, recentOccurrences: recent.size,
        entries: entries.toSorted((a, b) => Number(b.draft) - Number(a.draft) || b.at - a.at).slice(0, 8),
      }));
      return {
        candidateCount: rows.filter(row => row.draft).length,
        repeatCount: rank.filter(row => row.recentOccurrences >= POLICY.repeatThreshold).length,
        latest: rank.toSorted((a, b) => Number(b.entries[0]?.draft) - Number(a.entries[0]?.draft) ||
          b.recentOccurrences - a.recentOccurrences || b.entries[0].at - a.entries[0].at).slice(0, 12),
      };
    }, empty);
  }

  return { record, list, personalTrace, summarize, readInstancePolicy, setInstancePolicy, verifiedDraft, unverifiedSource };
}

module.exports = { createBotTaskReflection, digest, FILE_NAME, POLICY };
