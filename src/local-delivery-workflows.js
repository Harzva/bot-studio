'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// The production lock implementation is kept as the default. Hosts that must
// use another owner boundary can inject an async acquire(home)->{release()}
// face without changing the workflow persistence semantics.
const defaultAcquireNodeInstanceLock = require('./node-instance-lock').acquireNodeInstanceLock;
const { validBotId } = require('./persistence');

const LIMITS = Object.freeze({
  workflows: 1000,
  titleBytes: 200,
  publicDraftBytes: 1024 * 1024,
  internalBytes: 64 * 1024,
  reviewsPerWorkflow: 100,
  storeBytes: 16 * 1024 * 1024,
  maxScheduleAheadMs: 365 * 24 * 60 * 60 * 1000,
  maxDeadlineAfterMs: 365 * 24 * 60 * 60 * 1000
});

const STORE_SCHEMA = 1;
const STATE_DIR = '.openbot';
const WORKFLOW_DIR = 'local-delivery-workflows';
const STORE_NAME = 'state.json';
const ARTIFACT_DIR = 'artifacts';

const validWorkflowId = value => validBotId(value) && value.length <= 64 && !Object.hasOwn(Object.prototype, value);
const safeInteger = value => Number.isSafeInteger(value);
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const clone = value => JSON.parse(JSON.stringify(value));
const fail = code => Object.assign(new Error(code), { code });

function shape(value, allowed, required = allowed) {
  if (!value || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(descriptors).every(key => typeof key === 'string' && allowed.includes(key) && 'value' in descriptors[key]) &&
    required.every(key => Object.hasOwn(descriptors, key));
}

function plainObject(value) {
  return !!value && Object.getPrototypeOf(value) === Object.prototype;
}

function validText(value, maximum) {
  return typeof value === 'string' && !value.includes('\0') && Buffer.byteLength(value, 'utf8') <= maximum;
}

function validState(state) {
  if (!shape(state, ['schema', 'workflows'], ['schema', 'workflows']) || state.schema !== STORE_SCHEMA ||
      !plainObject(state.workflows) || Object.keys(state.workflows).length > LIMITS.workflows) return false;
  for (const [id, workflow] of Object.entries(state.workflows)) {
    if (!validWorkflowId(id)) return false;
    if (!shape(workflow, ['workflowId', 'title', 'ownerBotId', 'revision', 'publicDraft', 'internalNote', 'rule', 'status', 'createdAt', 'updatedAt', 'schedule', 'receipt', 'reviews'], ['workflowId', 'title', 'ownerBotId', 'revision', 'publicDraft', 'internalNote', 'rule', 'status', 'createdAt', 'updatedAt']) || id !== workflow.workflowId) return false;
    if (!validText(workflow.title, LIMITS.titleBytes) || !workflow.title || !validBotId(workflow.ownerBotId) ||
        !safeInteger(workflow.revision) || workflow.revision < 1 || workflow.revision > Number.MAX_SAFE_INTEGER ||
        !validText(workflow.publicDraft, LIMITS.publicDraftBytes) || !workflow.publicDraft ||
        !validText(workflow.internalNote, LIMITS.internalBytes) || !validText(workflow.rule, LIMITS.internalBytes) ||
        !['draft', 'scheduled', 'delivered', 'expired', 'unknown'].includes(workflow.status) ||
        !safeInteger(workflow.createdAt) || !safeInteger(workflow.updatedAt)) return false;
    if (workflow.schedule !== undefined) {
      const schedule = workflow.schedule;
      if (!shape(schedule, ['revision', 'runAt', 'expiresAt', 'reviewerBotId', 'state', 'createdAt'], ['revision', 'runAt', 'expiresAt', 'reviewerBotId', 'state', 'createdAt'])) return false;
      if (!safeInteger(schedule.revision) || schedule.revision < 1 || !safeInteger(schedule.runAt) || !safeInteger(schedule.expiresAt) ||
          schedule.expiresAt <= schedule.runAt || !validBotId(schedule.reviewerBotId) || schedule.reviewerBotId === workflow.ownerBotId ||
          !['pending', 'delivered', 'expired', 'unknown'].includes(schedule.state) || !safeInteger(schedule.createdAt)) return false;
    }
    if (workflow.receipt !== undefined && !validReceipt(workflow.receipt)) return false;
    if (!Array.isArray(workflow.reviews || []) || workflow.reviews.length > LIMITS.reviewsPerWorkflow ||
        (workflow.reviews || []).some(review => !validReview(review))) return false;
    if (workflow.status === 'delivered' && (!workflow.schedule || workflow.schedule.state !== 'delivered' || !workflow.receipt)) return false;
    if (workflow.status === 'scheduled' && (!workflow.schedule || workflow.schedule.state !== 'pending')) return false;
  }
  return true;
}

function validReceipt(receipt) {
  return shape(receipt, ['revision', 'artifactHash', 'scheduledAt', 'actualAt', 'artifactName'], ['revision', 'artifactHash', 'scheduledAt', 'actualAt', 'artifactName']) &&
    safeInteger(receipt.revision) && receipt.revision >= 1 && /^[a-f0-9]{64}$/.test(receipt.artifactHash) &&
    safeInteger(receipt.scheduledAt) && safeInteger(receipt.actualAt) && receipt.actualAt >= receipt.scheduledAt &&
    typeof receipt.artifactName === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.md$/.test(receipt.artifactName);
}

function validReview(review) {
  return shape(review, ['id', 'at', 'verdict', 'reason', 'revision', 'reviewerBotId'], ['id', 'at', 'verdict', 'reason', 'revision', 'reviewerBotId']) &&
    typeof review.id === 'string' && /^lr_[a-f0-9]{32}$/.test(review.id) && safeInteger(review.at) &&
    validBotId(review.reviewerBotId) && ['passed', 'failed'].includes(review.verdict) && typeof review.reason === 'string' && review.reason.length <= 80 &&
    safeInteger(review.revision) && review.revision >= 1;
}

function assertSafeDirectory(dir, mode = 0o700) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(dir) !== dir ||
      (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o777) !== mode) {
    throw fail('LOCAL_DELIVERY_UNSAFE_HOME');
  }
}

function readOwnedFile(file, maximum, mode = 0o600) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid()) ||
        (stat.mode & 0o777) !== mode || stat.size > maximum) throw fail('LOCAL_DELIVERY_RECOVERY_REQUIRED');
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink() || before.dev !== stat.dev || before.ino !== stat.ino) throw fail('LOCAL_DELIVERY_RECOVERY_REQUIRED');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) throw fail('LOCAL_DELIVERY_RECOVERY_REQUIRED');
      offset += n;
    }
    const after = fs.fstatSync(fd), named = fs.lstatSync(file);
    if (!['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(key => stat[key] === after[key] && after[key] === named[key])) {
      throw fail('LOCAL_DELIVERY_RECOVERY_REQUIRED');
    }
    return bytes;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writeStateAtomic(stateDir, storeFile, state) {
  const temp = path.join(stateDir, '.state-' + crypto.randomBytes(12).toString('hex') + '.tmp');
  let fd;
  try {
    fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, JSON.stringify(state) + '\n');
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  try {
    const existing = fs.lstatSync(storeFile, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1 ||
        (process.getuid && existing.uid !== process.getuid()) || (existing.mode & 0o777) !== 0o600)) throw fail('LOCAL_DELIVERY_RECOVERY_REQUIRED');
    fs.renameSync(temp, storeFile);
    const directory = fs.openSync(stateDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function publicSchedule(schedule) {
  if (!schedule) return null;
  return { revision: schedule.revision, runAt: schedule.runAt, expiresAt: schedule.expiresAt,
    reviewerBotId: schedule.reviewerBotId, state: schedule.state };
}

function publicReceipt(receipt) {
  if (!receipt) return null;
  return { ...receipt };
}

function workflowView(workflow) {
  return {
    workflowId: workflow.workflowId,
    title: workflow.title,
    ownerBotId: workflow.ownerBotId,
    revision: workflow.revision,
    status: workflow.status,
    publicDraft: workflow.publicDraft,
    internalNote: workflow.internalNote,
    rule: workflow.rule,
    createdAt: workflow.createdAt,
    updatedAt: workflow.updatedAt,
    schedule: publicSchedule(workflow.schedule),
    receipt: publicReceipt(workflow.receipt),
    review: clone(workflow.reviews)
  };
}

function privateLeak(publicDraft, internalNote, rule) {
  return [internalNote, rule].some(privateValue => privateValue && publicDraft.includes(privateValue));
}

function artifactName(workflowId) {
  return workflowId + '.md';
}

function readArtifact(artifactDir, name) {
  return readOwnedFile(path.join(artifactDir, name), LIMITS.publicDraftBytes + 1024);
}

/**
 * A local, single-writer Markdown delivery workflow owner. There is no network
 * transport or publisher here: delivery means one host-owned exclusive file and
 * a durable host-measured receipt under the supplied isolated home.
 */
async function openLocalDeliveryWorkflows({ home, now = Date.now, acquireLock = defaultAcquireNodeInstanceLock } = {}) {
  if (typeof home !== 'string' || !path.isAbsolute(home) || typeof now !== 'function' || typeof acquireLock !== 'function') {
    throw fail('LOCAL_DELIVERY_INVALID_OPTIONS');
  }
  if (fs.realpathSync(path.dirname(home)) !== path.dirname(home)) throw fail('LOCAL_DELIVERY_UNSAFE_HOME');
  function ownedDirectory(dir) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    assertSafeDirectory(dir);
  }
  ownedDirectory(home);
  const lock = await acquireLock(home);
  let state, closing = false, closed = false, fault = false;
  let workflowDir, stateDir, artifactDir, storeFile, storeHash, directories;
  try {
    workflowDir = path.join(home, STATE_DIR, WORKFLOW_DIR);
    stateDir = workflowDir;
    artifactDir = path.join(workflowDir, ARTIFACT_DIR);
    storeFile = path.join(stateDir, STORE_NAME);
    directories = [home, path.join(home, STATE_DIR), workflowDir, artifactDir].map(dir => {
      ownedDirectory(dir);
      const stat = fs.lstatSync(dir);
      return { dir, dev: stat.dev, ino: stat.ino };
    });

    const exists = fs.lstatSync(storeFile, { throwIfNoEntry: false });
    if (exists) {
      const bytes = readOwnedFile(storeFile, LIMITS.storeBytes);
      let parsed;
      try { parsed = JSON.parse(bytes.toString('utf8')); } catch (_) { throw fail('LOCAL_DELIVERY_RECOVERY_REQUIRED'); }
      if (!validState(parsed)) throw fail('LOCAL_DELIVERY_RECOVERY_REQUIRED');
      state = parsed;
    } else {
      if (fs.readdirSync(artifactDir).length || fs.readdirSync(workflowDir).some(name => name !== ARTIFACT_DIR)) {
        throw fail('LOCAL_DELIVERY_RECOVERY_REQUIRED');
      }
      state = { schema: STORE_SCHEMA, workflows: {} };
      writeStateAtomic(stateDir, storeFile, state);
    }
    storeHash = sha256(readOwnedFile(storeFile, LIMITS.storeBytes));
  } catch (error) {
    await lock.release();
    throw error;
  }

  const check = () => {
    if (closing || closed) throw fail('LOCAL_DELIVERY_CLOSED');
    if (fault) throw fail('LOCAL_DELIVERY_RECOVERY_REQUIRED');
    try {
      for (const { dir, dev, ino } of directories) {
        assertSafeDirectory(dir);
        const stat = fs.lstatSync(dir);
        if (stat.dev !== dev || stat.ino !== ino) throw new Error('Directory changed');
      }
      if (sha256(readOwnedFile(storeFile, LIMITS.storeBytes)) !== storeHash) throw new Error('Store changed');
    } catch (_) { fault = true; throw fail('LOCAL_DELIVERY_RECOVERY_REQUIRED'); }
  };

  const save = next => {
    try {
      check();
      const serialized = JSON.stringify(next) + '\n';
      if (Buffer.byteLength(serialized) > LIMITS.storeBytes || !validState(JSON.parse(serialized))) throw new Error('Invalid workflow state');
      writeStateAtomic(stateDir, storeFile, next);
      const expectedHash = sha256(serialized);
      if (sha256(readOwnedFile(storeFile, LIMITS.storeBytes)) !== expectedHash) throw new Error('Store commit unconfirmed');
      storeHash = expectedHash; state = JSON.parse(serialized);
    } catch (_) {
      fault = true;
      throw fail('LOCAL_DELIVERY_RECOVERY_REQUIRED');
    }
  };

  const getWorkflow = workflowId => {
    if (!validWorkflowId(workflowId)) throw fail('LOCAL_DELIVERY_INVALID_WORKFLOW_ID');
    const workflow = state.workflows[workflowId];
    if (!workflow) throw fail('LOCAL_DELIVERY_NOT_FOUND');
    return workflow;
  };

  const requireOwner = (workflow, botId) => {
    if (!validBotId(botId) || botId !== workflow.ownerBotId) throw fail('LOCAL_DELIVERY_OWNER_DENIED');
  };

  const writeArtifactExclusively = workflow => {
    const name = artifactName(workflow.workflowId);
    const finalPath = path.join(artifactDir, name);
    const tempPath = path.join(artifactDir, '.' + workflow.workflowId + '-' + crypto.randomBytes(12).toString('hex') + '.tmp');
    if (fs.lstatSync(finalPath, { throwIfNoEntry: false })) throw fail('LOCAL_DELIVERY_OUTPUT_EXISTS');
    const bytes = Buffer.from(workflow.publicDraft, 'utf8');
    let fd;
    try {
      fd = fs.openSync(tempPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    try {
      // link() is an atomic no-overwrite operation on the same filesystem.
      fs.linkSync(tempPath, finalPath);
      const directory = fs.openSync(artifactDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    } finally {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    }
    const actual = readArtifact(artifactDir, name);
    return { name, bytes: actual, hash: sha256(actual) };
  };

  const markUnknown = (workflow, reason) => {
    const next = clone(state);
    const row = next.workflows[workflow.workflowId];
    row.status = 'unknown';
    if (row.schedule) row.schedule.state = 'unknown';
    row.updatedAt = now();
    save(next);
    return { workflowId: workflow.workflowId, status: 'unknown', reason };
  };

  const invoke = async (botId, args = {}) => {
    check();
    if (!validBotId(botId) || !shape(args, ['action', 'workflowId', 'title', 'publicDraft', 'internalNote', 'rule', 'revision', 'runAt', 'expiresAt', 'reviewerBotId'], ['action', 'workflowId'])) {
      throw fail('LOCAL_DELIVERY_INVALID_ARGUMENT');
    }
    const action = args.action;
    const at = now();
    if (!safeInteger(at)) throw fail('LOCAL_DELIVERY_INVALID_CLOCK');

    if (action === 'create') {
      if (!shape(args, ['action', 'workflowId', 'title', 'publicDraft', 'internalNote', 'rule'], ['action', 'workflowId', 'title', 'publicDraft'])) {
        throw fail('LOCAL_DELIVERY_INVALID_ARGUMENT');
      }
      if (!validWorkflowId(args.workflowId) || !validText(args.title, LIMITS.titleBytes) || !args.title ||
          !validText(args.publicDraft, LIMITS.publicDraftBytes) || !args.publicDraft ||
          (args.internalNote !== undefined && !validText(args.internalNote, LIMITS.internalBytes)) ||
          (args.rule !== undefined && !validText(args.rule, LIMITS.internalBytes))) throw fail('LOCAL_DELIVERY_INVALID_ARGUMENT');
      const internalNote = args.internalNote || '';
      const rule = args.rule || '';
      if (privateLeak(args.publicDraft, internalNote, rule)) throw fail('LOCAL_DELIVERY_PRIVATE_LEAK');
      if (state.workflows[args.workflowId]) throw fail('LOCAL_DELIVERY_ALREADY_EXISTS');
      if (Object.keys(state.workflows).length >= LIMITS.workflows) throw fail('LOCAL_DELIVERY_CAPACITY');
      const workflow = { workflowId: args.workflowId, title: args.title, ownerBotId: botId, revision: 1,
        publicDraft: args.publicDraft, internalNote, rule, status: 'draft', createdAt: at, updatedAt: at, reviews: [] };
      const next = clone(state);
      next.workflows[workflow.workflowId] = workflow;
      save(next);
      return { workflowId: workflow.workflowId, revision: workflow.revision, status: workflow.status };
    }

    const workflow = getWorkflow(args.workflowId);

    if (action === 'update') {
      requireOwner(workflow, botId);
      if (!shape(args, ['action', 'workflowId', 'revision', 'publicDraft', 'internalNote', 'rule'], ['action', 'workflowId', 'revision'])) throw fail('LOCAL_DELIVERY_INVALID_ARGUMENT');
      if (!safeInteger(args.revision) || args.revision !== workflow.revision) throw fail('LOCAL_DELIVERY_STALE_REVISION');
      if (['delivered', 'unknown'].includes(workflow.status)) throw fail('LOCAL_DELIVERY_ALREADY_DELIVERED');
      const publicDraft = args.publicDraft === undefined ? workflow.publicDraft : args.publicDraft;
      const internalNote = args.internalNote === undefined ? workflow.internalNote : args.internalNote;
      const rule = args.rule === undefined ? workflow.rule : args.rule;
      if (!validText(publicDraft, LIMITS.publicDraftBytes) || !publicDraft ||
          !validText(internalNote, LIMITS.internalBytes) || !validText(rule, LIMITS.internalBytes)) throw fail('LOCAL_DELIVERY_INVALID_ARGUMENT');
      if (privateLeak(publicDraft, internalNote, rule)) throw fail('LOCAL_DELIVERY_PRIVATE_LEAK');
      const next = clone(state);
      const row = next.workflows[workflow.workflowId];
      row.publicDraft = publicDraft;
      row.internalNote = internalNote;
      row.rule = rule;
      row.revision = workflow.revision + 1;
      row.updatedAt = at;
      // Any material workflow edit conservatively invalidates a pending plan
      // and prior review evidence. Delivered history remains immutable.
      row.schedule = undefined;
      row.receipt = undefined;
      row.reviews = [];
      if (row.status === 'scheduled' || row.status === 'expired') row.status = 'draft';
      save(next);
      return { workflowId: row.workflowId, revision: row.revision, status: row.status };
    }

    if (action === 'inspect') {
      requireOwner(workflow, botId);
      if (!shape(args, ['action', 'workflowId'])) throw fail('LOCAL_DELIVERY_INVALID_ARGUMENT');
      return workflowView(workflow);
    }

    if (action === 'preview') {
      requireOwner(workflow, botId);
      if (!shape(args, ['action', 'workflowId'])) throw fail('LOCAL_DELIVERY_INVALID_ARGUMENT');
      if (privateLeak(workflow.publicDraft, workflow.internalNote, workflow.rule)) throw fail('LOCAL_DELIVERY_PRIVATE_LEAK');
      return { publicDraft: workflow.publicDraft };
    }

    if (action === 'schedule') {
      requireOwner(workflow, botId);
      if (!shape(args, ['action', 'workflowId', 'revision', 'runAt', 'expiresAt', 'reviewerBotId'])) throw fail('LOCAL_DELIVERY_INVALID_ARGUMENT');
      if (!safeInteger(args.revision) || args.revision !== workflow.revision) throw fail('LOCAL_DELIVERY_STALE_REVISION');
      if (!safeInteger(args.runAt) || !safeInteger(args.expiresAt) || args.runAt <= at ||
          args.expiresAt <= args.runAt || args.runAt - at > LIMITS.maxScheduleAheadMs ||
          args.expiresAt - args.runAt > LIMITS.maxDeadlineAfterMs) throw fail('LOCAL_DELIVERY_INVALID_SCHEDULE');
      if (!validBotId(args.reviewerBotId) || args.reviewerBotId === workflow.ownerBotId) throw fail('LOCAL_DELIVERY_INVALID_REVIEWER');
      if (workflow.status === 'delivered' || workflow.status === 'unknown') throw fail('LOCAL_DELIVERY_ALREADY_DELIVERED');
      const next = clone(state);
      const row = next.workflows[workflow.workflowId];
      row.schedule = { revision: args.revision, runAt: args.runAt, expiresAt: args.expiresAt,
        reviewerBotId: args.reviewerBotId, state: 'pending', createdAt: at };
      row.status = 'scheduled';
      row.updatedAt = at;
      save(next);
      return { workflowId: row.workflowId, revision: row.revision, status: row.status, schedule: publicSchedule(row.schedule) };
    }

    if (action === 'review') {
      if (!shape(args, ['action', 'workflowId'])) throw fail('LOCAL_DELIVERY_INVALID_ARGUMENT');
      const schedule = workflow.schedule;
      if (!schedule) throw fail('LOCAL_DELIVERY_NO_ASSIGNED_REVIEWER');
      if (!validBotId(botId) || botId !== schedule.reviewerBotId) throw fail('LOCAL_DELIVERY_REVIEWER_DENIED');

      let verdict = 'failed';
      let reason = 'REVIEW_NO_RECEIPT';
      const receipt = workflow.receipt;
      if (receipt) {
        reason = 'REVIEW_ARTIFACT_MISMATCH';
        try {
          if (receipt.artifactName !== artifactName(workflow.workflowId)) throw fail('LOCAL_DELIVERY_RECOVERY_REQUIRED');
          const bytes = readArtifact(artifactDir, receipt.artifactName);
          const privateLeaked = privateLeak(bytes.toString('utf8'), workflow.internalNote, workflow.rule);
          if (receipt.artifactName === artifactName(workflow.workflowId) && receipt.revision === workflow.revision &&
              receipt.scheduledAt === schedule.runAt && schedule.state === 'delivered' &&
              receipt.actualAt < schedule.expiresAt && !privateLeaked &&
              bytes.equals(Buffer.from(workflow.publicDraft, 'utf8')) && sha256(bytes) === receipt.artifactHash) {
            verdict = 'passed';
            reason = 'REVIEW_ARTIFACT_MATCHED';
          }
        } catch (_) {
          verdict = 'failed';
          reason = 'REVIEW_ARTIFACT_UNAVAILABLE';
        }
      } else if (schedule.state === 'pending') {
        reason = 'REVIEW_PENDING';
      } else if (schedule.state === 'expired') {
        reason = 'REVIEW_EXPIRED';
      } else if (schedule.state === 'unknown') {
        reason = 'REVIEW_UNKNOWN';
      }

      const review = { id: 'lr_' + crypto.randomBytes(16).toString('hex'), at, verdict, reason, revision: workflow.revision, reviewerBotId: botId };
      const next = clone(state);
      const row = next.workflows[workflow.workflowId];
      if (row.reviews.length >= LIMITS.reviewsPerWorkflow) throw fail('LOCAL_DELIVERY_CAPACITY');
      row.reviews.push(review);
      save(next);
      return { workflowId: workflow.workflowId, revision: workflow.revision, verdict, reason, review,
        receipt: publicReceipt(workflow.receipt), schedule: publicSchedule(workflow.schedule) };
    }

    throw fail('LOCAL_DELIVERY_INVALID_ACTION');
  };

  const tick = async () => {
    check();
    const at = now();
    if (!safeInteger(at)) throw fail('LOCAL_DELIVERY_INVALID_CLOCK');
    const results = [];
    const pending = Object.values(state.workflows)
      .filter(workflow => workflow.schedule?.state === 'pending' && at >= workflow.schedule.runAt)
      .sort((a, b) => a.schedule.runAt - b.schedule.runAt || a.workflowId.localeCompare(b.workflowId));
    for (const workflow of pending) {
      if (at >= workflow.schedule.expiresAt) {
        const next = clone(state);
        const row = next.workflows[workflow.workflowId];
        row.schedule.state = 'expired';
        row.status = 'expired';
        row.updatedAt = at;
        save(next);
        results.push({ workflowId: workflow.workflowId, status: 'expired', reason: 'LOCAL_DELIVERY_EXPIRED' });
        continue;
      }
      if (privateLeak(workflow.publicDraft, workflow.internalNote, workflow.rule)) {
        results.push(markUnknown(workflow, 'LOCAL_DELIVERY_PRIVATE_LEAK'));
        continue;
      }
      const finalPath = path.join(artifactDir, artifactName(workflow.workflowId));
      if (fs.lstatSync(finalPath, { throwIfNoEntry: false })) {
        // A crash may have linked the output before its receipt was committed.
        // There is deliberately no backup/fallback guess: fail closed.
        results.push(markUnknown(workflow, 'LOCAL_DELIVERY_OUTPUT_WITHOUT_RECEIPT'));
        continue;
      }
      let artifact;
      try { artifact = writeArtifactExclusively(workflow); }
      catch (_) { results.push(markUnknown(workflow, 'LOCAL_DELIVERY_OUTPUT_FAILED')); continue; }
      const receipt = { revision: workflow.revision, artifactHash: artifact.hash,
        scheduledAt: workflow.schedule.runAt, actualAt: at, artifactName: artifact.name };
      try {
        const next = clone(state);
        const row = next.workflows[workflow.workflowId];
        row.receipt = receipt;
        row.schedule.state = 'delivered';
        row.status = 'delivered';
        row.updatedAt = at;
        save(next);
      } catch (_) {
        results.push({ workflowId: workflow.workflowId, status: 'unknown', reason: 'LOCAL_DELIVERY_RECEIPT_UNKNOWN' });
        continue;
      }
      results.push({ workflowId: workflow.workflowId, status: 'delivered', receipt: publicReceipt(receipt) });
    }
    return results;
  };

  const pending = () => {
    check();
    return Object.values(state.workflows)
      .filter(workflow => workflow.schedule?.state === 'pending')
      .map(workflow => ({ workflowId: workflow.workflowId, ...publicSchedule(workflow.schedule) }))
      .sort((a, b) => a.runAt - b.runAt || a.workflowId.localeCompare(b.workflowId));
  };

  const draftsFor = botId => {
    check();
    if (!validBotId(botId)) throw fail('LOCAL_DELIVERY_OWNER_DENIED');
    return Object.values(state.workflows).filter(row => row.ownerBotId === botId && row.workflowId.startsWith('from_task_'))
      .sort((a,b) => b.updatedAt - a.updatedAt || a.workflowId.localeCompare(b.workflowId))
      .slice(0, 30).map(row => ({ workflowId:row.workflowId, title:row.title, revision:row.revision, status:row.status }));
  };

  let closePromise;
  const close = () => {
    if (!closePromise) closePromise = (async () => {
      closing = true;
      closed = true;
      await lock.release();
    })();
    return closePromise;
  };

  return Object.freeze({ invoke, tick, pending, draftsFor, close });
}

module.exports = { openLocalDeliveryWorkflows, LIMITS };
