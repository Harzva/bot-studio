'use strict';

const { createHash, randomUUID, timingSafeEqual } = require('node:crypto');
const { isRoomId, isRoomToken } = require('./guest-room-store');
const { validBotId } = require('./persistence');

const MINUTE = 60_000;
const PAIR_MS = 10 * MINUTE;
const JOB_MS = 15 * MINUTE;
const LEASE_MS = 90_000;
const MAX_QUEUE = 16;
const MAX_CONTEXT_MESSAGES = 12;
const MAX_CONTEXT_BYTES = 8 * 1024;
const digest = value => createHash('sha256').update(value).digest('hex');
const equalDigest = (left, right) => timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
const throwError = (status, code) => { throw Object.assign(new Error(code), { status, code }); };

function createGuestRoomBotStore(db, { rooms, now = Date.now, fail = throwError } = {}) {
  const invalid = () => fail(400, 'invalid_room_bot_input');
  const unavailable = () => fail(404, 'room_bot_unavailable');
  const pairingUnavailable = () => fail(404, 'room_bot_pairing_unavailable');
  const staleLease = () => fail(409, 'room_bot_lease_stale');
  const conflict = () => fail(409, 'room_operation_conflict');

  db.exec(`
    CREATE TABLE IF NOT EXISTS guest_room_bot_runtime (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), generation TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS guest_room_bot_bindings (
      id TEXT PRIMARY KEY, room_id TEXT NOT NULL, member_id TEXT NOT NULL,
      owner_id TEXT NOT NULL REFERENCES accounts(id), device_id TEXT NOT NULL REFERENCES devices(id),
      device_bot_id TEXT NOT NULL, display_name TEXT NOT NULL,
      epoch INTEGER NOT NULL DEFAULT 1, revoked_at INTEGER,
      UNIQUE(room_id, id), UNIQUE(room_id, member_id),
      FOREIGN KEY (room_id, member_id) REFERENCES guest_room_members(room_id, id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS guest_room_bot_bindings_device ON guest_room_bot_bindings(owner_id, device_id);
    CREATE TABLE IF NOT EXISTS guest_room_bot_pairings (
      id TEXT PRIMARY KEY, room_id TEXT NOT NULL, member_id TEXT NOT NULL, token_digest TEXT NOT NULL,
      expires_at INTEGER NOT NULL, member_epoch INTEGER NOT NULL, acl_version INTEGER NOT NULL,
      audience_digest TEXT NOT NULL, consumed_at INTEGER,
      FOREIGN KEY (room_id, member_id) REFERENCES guest_room_members(room_id, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS guest_room_bot_jobs (
      id TEXT PRIMARY KEY, room_id TEXT NOT NULL, requester_id TEXT NOT NULL, binding_id TEXT NOT NULL,
      requester_epoch INTEGER NOT NULL, member_epoch INTEGER NOT NULL, binding_epoch INTEGER NOT NULL,
      acl_version INTEGER NOT NULL, audience_digest TEXT NOT NULL, input_seq INTEGER NOT NULL,
      prompt TEXT NOT NULL, expires_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'completed', 'canceled')),
      generation TEXT, lease_id TEXT, lease_expires_at INTEGER,
      FOREIGN KEY (room_id, requester_id) REFERENCES guest_room_members(room_id, id),
      FOREIGN KEY (room_id, binding_id) REFERENCES guest_room_bot_bindings(room_id, id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS guest_room_bot_jobs_queue ON guest_room_bot_jobs(room_id, binding_id, state, input_seq);
    CREATE TABLE IF NOT EXISTS guest_room_bot_claims (
      binding_id TEXT NOT NULL REFERENCES guest_room_bot_bindings(id), operation_id TEXT NOT NULL,
      job_id TEXT NOT NULL REFERENCES guest_room_bot_jobs(id), lease_id TEXT NOT NULL,
      PRIMARY KEY(binding_id, operation_id)
    ) STRICT;
  `);
  const generation = randomUUID();
  db.prepare(`INSERT INTO guest_room_bot_runtime (singleton, generation) VALUES (1, ?)
    ON CONFLICT(singleton) DO UPDATE SET generation = excluded.generation`).run(generation);
  const readGeneration = db.prepare('SELECT generation FROM guest_room_bot_runtime WHERE singleton = 1');
  const registeredDevice = db.prepare('SELECT id FROM devices WHERE id = ? AND owner = ? AND revoked_at IS NULL');
  const bindings = db.prepare('SELECT * FROM guest_room_bot_bindings WHERE room_id = ? AND revoked_at IS NULL ORDER BY display_name, id');
  const deviceRows = db.prepare(`SELECT b.*, r.title AS room_title FROM guest_room_bot_bindings b
    JOIN guest_room_members m ON m.room_id = b.room_id AND m.id = b.member_id JOIN guest_rooms r ON r.id = b.room_id
    WHERE b.owner_id = ? AND b.device_id = ? AND b.revoked_at IS NULL AND m.revoked_at IS NULL
      AND m.can_bind_agent = 1 AND (m.expires_at IS NULL OR m.expires_at > ?) ORDER BY b.room_id`);
  const findBinding = db.prepare('SELECT * FROM guest_room_bot_bindings WHERE room_id = ? AND id = ?');
  const findForMember = db.prepare('SELECT * FROM guest_room_bot_bindings WHERE room_id = ? AND member_id = ?');
  const saveBinding = db.prepare(`INSERT INTO guest_room_bot_bindings
    (id, room_id, member_id, owner_id, device_id, device_bot_id, display_name) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (room_id, member_id) DO UPDATE SET owner_id = excluded.owner_id, device_id = excluded.device_id,
      device_bot_id = excluded.device_bot_id, display_name = excluded.display_name,
      epoch = guest_room_bot_bindings.epoch + 1, revoked_at = NULL`);
  const retireBinding = db.prepare('UPDATE guest_room_bot_bindings SET revoked_at = ?, epoch = epoch + 1 WHERE id = ? AND revoked_at IS NULL');
  const readPairing = db.prepare('SELECT * FROM guest_room_bot_pairings WHERE id = ?');
  const countPairings = db.prepare(`SELECT count(*) AS n FROM guest_room_bot_pairings WHERE room_id = ? AND member_id = ?
    AND expires_at > ? AND consumed_at IS NULL`);
  const createPairing = db.prepare(`INSERT INTO guest_room_bot_pairings
    (id, room_id, member_id, token_digest, expires_at, member_epoch, acl_version, audience_digest)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const consumePairings = db.prepare('UPDATE guest_room_bot_pairings SET consumed_at = ? WHERE room_id = ? AND member_id = ? AND consumed_at IS NULL');
  const queue = db.prepare(`SELECT * FROM guest_room_bot_jobs WHERE room_id = ? AND binding_id = ? AND state IN ('pending', 'claimed') ORDER BY input_seq`);
  const readJob = db.prepare('SELECT * FROM guest_room_bot_jobs WHERE room_id = ? AND id = ?');
  const readClaim = db.prepare('SELECT job_id, lease_id FROM guest_room_bot_claims WHERE binding_id = ? AND operation_id = ?');
  const saveClaim = db.prepare('INSERT INTO guest_room_bot_claims (binding_id, operation_id, job_id, lease_id) VALUES (?, ?, ?, ?)');
  const writeJob = db.prepare(`INSERT INTO guest_room_bot_jobs
    (id, room_id, requester_id, binding_id, requester_epoch, member_epoch, binding_epoch,
      acl_version, audience_digest, input_seq, prompt, expires_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`);
  const updateClaim = db.prepare(`UPDATE guest_room_bot_jobs SET state = 'claimed', generation = ?,
    lease_id = ?, lease_expires_at = ? WHERE id = ?`);
  const completeJob = db.prepare("UPDATE guest_room_bot_jobs SET state = 'completed' WHERE id = ?");
  const cancelJob = db.prepare("UPDATE guest_room_bot_jobs SET state = 'canceled', prompt = '' WHERE id = ?");

  function fields(input, allowed) {
    if (!input || Object.getPrototypeOf(input) !== Object.prototype || Object.keys(input).some(key => !allowed.includes(key))) invalid();
  }

  function id(value) { if (!isRoomId(value)) invalid(); }

  function text(value, maxBytes) {
    if (typeof value !== 'string' || Buffer.byteLength(value) > maxBytes ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value) || !value.trim()) invalid();
    return value.trim();
  }

  function isCurrentDevice(actor) {
    return actor?.guestToken === undefined && isRoomId(actor?.accountId) && isRoomId(actor?.deviceId) &&
      !!registeredDevice.get(actor.deviceId, actor.accountId);
  }

  function checkDevice(actor) {
    if (!isCurrentDevice(actor)) unavailable();
  }

  function published(row) { return { id: row.id, memberId: row.member_id, displayName: row.display_name }; }
  function audienceDigest(ctx) { return digest(JSON.stringify(ctx.audience())); }

  function liveBinding(ctx, row) {
    const member = row && ctx.member(row.member_id);
    return row?.revoked_at === null && member?.permissions.bindAgent &&
      !!registeredDevice.get(row.device_id, row.owner_id) ? { row, member } : null;
  }

  function currentBinding(ctx, id) {
    const binding = liveBinding(ctx, findBinding.get(ctx.room.id, id));
    if (!binding) unavailable();
    return binding;
  }

  function ownsBinding(actor, row) {
    return actor?.accountId === row.owner_id && actor?.deviceId === row.device_id && isCurrentDevice(actor);
  }

  function bind(room, member, actor, localId, name) {
    const existing = findForMember.get(room.id, member.id);
    saveBinding.run(existing?.id || randomUUID(), room.id, member.id, actor.accountId, actor.deviceId, localId, name);
    return { binding: published(findForMember.get(room.id, member.id)) };
  }

  function ensureGeneration() {
    if (readGeneration.get().generation !== generation) staleLease();
  }

  function permissionsStillMatch(ctx, job, { row, member }, audience) {
    const requester = ctx.member(job.requester_id);
    return requester?.permissions.send && requester.epoch === job.requester_epoch &&
      row.epoch === job.binding_epoch && member.epoch === job.member_epoch &&
      ctx.room.aclVersion === job.acl_version && audience === job.audience_digest;
  }

  function isCurrentLease(job, timestamp) {
    return job.state === 'claimed' && job.generation === generation && job.lease_expires_at > timestamp;
  }

  function queueFor(ctx, binding, audience) {
    return queue.all(ctx.room.id, binding.row.id).filter(job => {
      if ((isCurrentLease(job, ctx.timestamp) || job.expires_at - ctx.timestamp >= 30_000) &&
          permissionsStillMatch(ctx, job, binding, audience)) return true;
      cancelJob.run(job.id);
      return false;
    });
  }

  function claimView(ctx, job, binding) {
    const first = Math.max(ctx.member(job.requester_id).joinedSeq, binding.member.joinedSeq);
    const context = [];
    let bytes = 0;
    for (const event of ctx.history(first, job.input_seq, MAX_CONTEXT_MESSAGES)) {
      const size = Buffer.byteLength(event.text) + Buffer.byteLength(event.actor.displayName);
      if (bytes + size > MAX_CONTEXT_BYTES) break;
      context.push({ speaker: event.actor.displayName, text: event.text });
      bytes += size;
    }
    return { job: { id: job.id, bindingId: binding.row.id, leaseId: job.lease_id, expiresAt: job.lease_expires_at,
      deviceBotId: binding.row.device_bot_id, prompt: job.prompt, context: context.reverse() } };
  }

  return {
    gameBinding(ctx, memberId) {
      const binding = liveBinding(ctx, findForMember.get(ctx.room.id, memberId));
      if (!binding) return null;
      const row = binding.row;
      return { ...published(row), accountId: row.owner_id, deviceId: row.device_id, deviceBotId: row.device_bot_id, epoch: row.epoch };
    },

    ownsGameBinding(actor, binding) {
      return !!binding && actor?.accountId === binding.accountId && actor?.deviceId === binding.deviceId && isCurrentDevice(actor);
    },

    list(actor, input) {
      fields(input, ['roomId']);
      return rooms.withExtension(input.roomId, false, ctx => {
        ctx.authorize(actor, 'read');
        return { bindings: bindings.all(ctx.room.id).filter(row => liveBinding(ctx, row)).map(published) };
      });
    },

    deviceBindings(actor, input) {
      fields(input, []);
      checkDevice(actor);
      return { bindings: deviceRows.all(actor.accountId, actor.deviceId, now()).map(row => ({
        roomId: row.room_id, roomTitle: row.room_title, deviceBotId: row.device_bot_id, ...published(row)
      })) };
    },

    bind(actor, input) {
      fields(input, ['roomId', 'operationId', 'deviceBotId', 'displayName']);
      if (!validBotId(input.deviceBotId)) invalid();
      const name = text(input.displayName, 240);
      return rooms.withExtension(input.roomId, true, ctx => {
        checkDevice(actor);
        const member = ctx.authorize(actor, 'bindAgent');
        return ctx.operation('bots:member:' + member.id, input.operationId,
          ['bind', actor.deviceId, input.deviceBotId, name], () => bind(ctx.room, member, actor, input.deviceBotId, name));
      });
    },

    pair(actor, input) {
      fields(input, ['roomId', 'operationId', 'pairingId', 'token']);
      id(input.pairingId);
      if (!isRoomToken(input.token)) invalid();
      if (!actor?.guestToken || actor.accountId !== undefined) pairingUnavailable();
      const tokenDigest = digest(input.token);
      return rooms.withExtension(input.roomId, true, ctx => {
        const member = ctx.authorize(actor, 'bindAgent');
        return ctx.operation('bots:member:' + member.id, input.operationId, ['pair', input.pairingId, tokenDigest], () => {
          if (readPairing.get(input.pairingId)) conflict();
          if (countPairings.get(ctx.room.id, member.id, ctx.timestamp).n >= 8) fail(429, 'room_bot_pairing_quota');
          const expiresAt = ctx.timestamp + PAIR_MS;
          createPairing.run(input.pairingId, ctx.room.id, member.id, tokenDigest, expiresAt,
            member.epoch, ctx.room.aclVersion, audienceDigest(ctx));
          return { pairing: { id: input.pairingId, expiresAt } };
        });
      });
    },

    redeemPair(actor, input) {
      fields(input, ['roomId', 'operationId', 'pairingId', 'token', 'deviceBotId', 'displayName']);
      id(input.pairingId);
      if (!isRoomToken(input.token) || !validBotId(input.deviceBotId)) invalid();
      const name = text(input.displayName, 240), tokenDigest = digest(input.token);
      return rooms.withExtension(input.roomId, true, ctx => {
        checkDevice(actor);
        const row = readPairing.get(input.pairingId);
        if (!row || row.room_id !== ctx.room.id || !equalDigest(row.token_digest, tokenDigest) ||
            row.expires_at <= ctx.timestamp || row.acl_version !== ctx.room.aclVersion ||
            row.audience_digest !== audienceDigest(ctx)) pairingUnavailable();
        const member = ctx.member(row.member_id);
        if (!member?.permissions.bindAgent || member.epoch !== row.member_epoch) pairingUnavailable();
        return ctx.operation('bots:device:' + actor.deviceId, input.operationId,
          ['redeemPair', input.pairingId, tokenDigest, input.deviceBotId, name], () => {
            if (row.consumed_at !== null) pairingUnavailable();
            const result = bind(ctx.room, member, actor, input.deviceBotId, name);
            consumePairings.run(ctx.timestamp, ctx.room.id, member.id);
            return result;
          });
      });
    },

    request(actor, input) {
      fields(input, ['roomId', 'operationId', 'bindingId', 'prompt']);
      id(input.bindingId);
      const prompt = text(input.prompt, 8 * 1024);
      return rooms.withExtension(input.roomId, true, ctx => {
        const requester = ctx.authorize(actor, 'send');
        const binding = currentBinding(ctx, input.bindingId);
        return ctx.operation('bots:member:' + requester.id, input.operationId,
          ['request', input.bindingId, prompt], () => {
            const audience = audienceDigest(ctx);
            if (queueFor(ctx, binding, audience).length >= MAX_QUEUE) fail(429, 'room_bot_queue_full');
            const jobId = randomUUID();
            const event = ctx.message(requester.id, prompt, { promptFor: published(binding.row) });
            writeJob.run(jobId, ctx.room.id, requester.id, binding.row.id, requester.epoch, binding.member.epoch,
              binding.row.epoch, ctx.room.aclVersion, audience, event.seq, prompt, ctx.timestamp + JOB_MS);
            return { job: { id: jobId, bindingId: binding.row.id }, event };
          });
      });
    },

    claim(actor, input) {
      fields(input, ['roomId', 'operationId', 'bindingId']);
      id(input.operationId);
      id(input.bindingId);
      return rooms.withExtension(input.roomId, true, ctx => {
        ensureGeneration();
        const binding = currentBinding(ctx, input.bindingId);
        if (!ownsBinding(actor, binding.row)) unavailable();
        const eligible = queueFor(ctx, binding, audienceDigest(ctx));
        const previous = readClaim.get(binding.row.id, input.operationId);
        if (previous) {
          const job = eligible.find(candidate => candidate.id === previous.job_id);
          if (!job || job.lease_id !== previous.lease_id || !isCurrentLease(job, ctx.timestamp)) staleLease();
          return claimView(ctx, job, binding);
        }
        const current = eligible.find(job => isCurrentLease(job, ctx.timestamp));
        if (current) return { job: null };
        const candidate = eligible[0];
        if (!candidate) return { job: null };
        const leaseId = randomUUID();
        updateClaim.run(generation, leaseId, Math.min(ctx.timestamp + LEASE_MS, candidate.expires_at), candidate.id);
        saveClaim.run(binding.row.id, input.operationId, candidate.id, leaseId);
        return claimView(ctx, readJob.get(ctx.room.id, candidate.id), binding);
      });
    },

    complete(actor, input) {
      fields(input, ['roomId', 'jobId', 'leaseId', 'operationId', 'text']);
      id(input.jobId);
      id(input.leaseId);
      const response = text(input.text, 16 * 1024);
      return rooms.withExtension(input.roomId, true, ctx => {
        ensureGeneration();
        const job = readJob.get(ctx.room.id, input.jobId);
        if (!job) unavailable();
        const binding = currentBinding(ctx, job.binding_id);
        if (!ownsBinding(actor, binding.row)) unavailable();
        if (job.lease_id !== input.leaseId || !permissionsStillMatch(ctx, job, binding, audienceDigest(ctx))) staleLease();
        return ctx.operation('bots:device:' + actor.deviceId, input.operationId,
          ['complete', input.jobId, input.leaseId, response], () => {
            if (!isCurrentLease(job, ctx.timestamp)) staleLease();
            const event = ctx.message(binding.member.id, response, { bot: published(binding.row), replyToSeq: job.input_seq });
            completeJob.run(job.id);
            return { event };
          });
      });
    },

    revoke(actor, input) {
      fields(input, ['roomId', 'bindingId', 'operationId']);
      id(input.bindingId);
      return rooms.withExtension(input.roomId, true, ctx => {
        const row = findBinding.get(ctx.room.id, input.bindingId);
        if (!row) unavailable();
        let source = 'bots:device:' + actor?.deviceId;
        if (!ownsBinding(actor, row)) {
          const member = ctx.authorize(actor, 'bindAgent');
          if (member.id !== row.member_id && !member.permissions.manage) fail(403, 'room_permission_denied');
          source = 'bots:member:' + member.id;
        }
        return ctx.operation(source, input.operationId, ['revoke', input.bindingId], () => {
          retireBinding.run(ctx.timestamp, row.id);
          return { ok: true };
        });
      });
    }
  };
}

module.exports = { createGuestRoomBotStore };
