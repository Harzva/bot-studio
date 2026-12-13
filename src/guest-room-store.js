'use strict';

const { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');

const HOUR = 3_600_000;
const SESSION_HOURS = 168;
const INVITE_HOURS = [1, 24, 168];
const KINDS = ['chat', 'game'];
const GUEST_ROLES = ['member', 'spectator'];
const PERMISSIONS = ['read', 'send', 'manage', 'bindAgent'];
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const CURSOR = /^(0|[1-9][0-9]{0,15})\.([A-Za-z0-9_-]{43})$/;
const digest = value => createHash('sha256').update(value).digest('hex');
const validId = value => typeof value === 'string' && UUID.test(value);
const validToken = value => typeof value === 'string' && TOKEN.test(value)
  && Buffer.from(value, 'base64url').toString('base64url') === value;
const equal = (left, right) => left.length === right.length && timingSafeEqual(Buffer.from(left, 'ascii'), Buffer.from(right, 'ascii'));
const throwError = (status, code) => { throw Object.assign(new Error(code), { status, code }); };

function createGuestRoomStore(db, { now = Date.now, fail = throwError } = {}) {
  const invalid = () => fail(400, 'invalid_room_input');
  const unavailable = () => fail(404, 'room_unavailable');
  const inviteUnavailable = () => fail(404, 'room_invite_unavailable');
  const conflict = () => fail(409, 'room_operation_conflict');

  // These tables are independent of the team login and its transcript store.
  db.exec(`
    CREATE TABLE IF NOT EXISTS guest_room_settings (
      name TEXT PRIMARY KEY, value TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS guest_rooms (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES accounts(id), title TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('chat', 'game')), created_at INTEGER NOT NULL,
      next_seq INTEGER NOT NULL DEFAULT 1, acl_version INTEGER NOT NULL DEFAULT 1
    ) STRICT;
    CREATE INDEX IF NOT EXISTS guest_rooms_owner ON guest_rooms(owner_id);
    CREATE TABLE IF NOT EXISTS guest_room_members (
      id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES guest_rooms(id),
      account_id TEXT REFERENCES accounts(id), name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('owner', 'member', 'spectator')),
      can_bind_agent INTEGER NOT NULL CHECK (can_bind_agent IN (0, 1)),
      joined_seq INTEGER NOT NULL, epoch INTEGER NOT NULL DEFAULT 1,
      expires_at INTEGER, revoked_at INTEGER, UNIQUE(room_id, id)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS guest_room_members_account ON guest_room_members(room_id, account_id)
      WHERE account_id IS NOT NULL AND revoked_at IS NULL;
    CREATE TABLE IF NOT EXISTS guest_room_invites (
      id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES guest_rooms(id),
      token_digest TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('member', 'spectator')),
      can_bind_agent INTEGER NOT NULL CHECK (can_bind_agent IN (0, 1)),
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER,
      UNIQUE(room_id, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS guest_room_redemptions (
      invite_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL, operation_id TEXT NOT NULL, member_id TEXT NOT NULL,
      session_digest TEXT NOT NULL UNIQUE, requested_name TEXT NOT NULL, result TEXT NOT NULL,
      FOREIGN KEY (room_id, member_id) REFERENCES guest_room_members(room_id, id),
      FOREIGN KEY (room_id, invite_id) REFERENCES guest_room_invites(room_id, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS guest_room_operations (
      scope TEXT NOT NULL, operation_id TEXT NOT NULL, intent_digest TEXT NOT NULL, result TEXT NOT NULL,
      PRIMARY KEY(scope, operation_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS guest_room_events (
      room_id TEXT NOT NULL, seq INTEGER NOT NULL, member_id TEXT NOT NULL,
      event TEXT NOT NULL, PRIMARY KEY(room_id, seq),
      FOREIGN KEY (room_id, member_id) REFERENCES guest_room_members(room_id, id)
    ) STRICT;
  `);
  let key = db.prepare("SELECT value FROM guest_room_settings WHERE name = 'cursor_key'").get()?.value;
  if (!key) {
    db.prepare("INSERT OR IGNORE INTO guest_room_settings (name, value) VALUES ('cursor_key', ?)").run(randomBytes(32).toString('base64url'));
    key = db.prepare("SELECT value FROM guest_room_settings WHERE name = 'cursor_key'").get().value;
  }
  if (!validToken(key)) throw new Error('Invalid room cursor key');
  const cursorKey = Buffer.from(key, 'base64url');

  const account = db.prepare('SELECT id FROM accounts WHERE id = ?');
  const findRoom = db.prepare('SELECT * FROM guest_rooms WHERE id = ?');
  const findMember = db.prepare('SELECT * FROM guest_room_members WHERE room_id = ? AND id = ?');
  const findAccountMember = db.prepare('SELECT * FROM guest_room_members WHERE room_id = ? AND account_id = ? AND revoked_at IS NULL');
  const findGuest = db.prepare(`SELECT member_id FROM guest_room_redemptions WHERE room_id = ? AND session_digest = ?`);
  const activeMembers = db.prepare(`SELECT * FROM guest_room_members WHERE room_id = ? AND revoked_at IS NULL
    AND (expires_at IS NULL OR expires_at > ?) ORDER BY joined_seq, role DESC, id`);
  const priorOperation = db.prepare('SELECT intent_digest, result FROM guest_room_operations WHERE scope = ? AND operation_id = ?');
  const saveOperation = db.prepare('INSERT INTO guest_room_operations (scope, operation_id, intent_digest, result) VALUES (?, ?, ?, ?)');
  const insertRoom = db.prepare('INSERT INTO guest_rooms (id, owner_id, title, kind, created_at) VALUES (?, ?, ?, ?, ?)');
  const insertMember = db.prepare(`INSERT INTO guest_room_members
    (id, room_id, account_id, name, role, can_bind_agent, joined_seq, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const inviteCount = db.prepare(`SELECT count(*) AS total FROM guest_room_invites i
    WHERE i.room_id = ? AND i.expires_at > ? AND i.revoked_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM guest_room_redemptions r WHERE r.invite_id = i.id)`);
  const roomCount = db.prepare('SELECT count(*) AS total FROM guest_rooms WHERE owner_id = ?');
  const ownedRooms = db.prepare('SELECT * FROM guest_rooms WHERE owner_id = ? ORDER BY created_at DESC, id LIMIT 100');
  const findInvite = db.prepare('SELECT * FROM guest_room_invites WHERE id = ?');
  const currentInvites = db.prepare(`SELECT i.*, r.invite_id IS NOT NULL AS used FROM guest_room_invites i
    LEFT JOIN guest_room_redemptions r ON r.invite_id = i.id
    WHERE i.room_id = ? AND i.expires_at > ? AND i.revoked_at IS NULL ORDER BY i.created_at DESC, i.id LIMIT 100`);
  const insertInvite = db.prepare(`INSERT INTO guest_room_invites
    (id, room_id, token_digest, role, can_bind_agent, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const findRedemption = db.prepare('SELECT * FROM guest_room_redemptions WHERE invite_id = ?');
  const findSession = db.prepare('SELECT invite_id FROM guest_room_redemptions WHERE session_digest = ?');
  const insertRedemption = db.prepare(`INSERT INTO guest_room_redemptions
    (invite_id, room_id, operation_id, member_id, session_digest, requested_name, result) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const revokeInvitation = db.prepare('UPDATE guest_room_invites SET revoked_at = ? WHERE room_id = ? AND id = ? AND revoked_at IS NULL');
  const revokeMembership = db.prepare(`UPDATE guest_room_members SET revoked_at = ?, epoch = epoch + 1
    WHERE room_id = ? AND id = ? AND revoked_at IS NULL`);
  const changeAcl = db.prepare('UPDATE guest_rooms SET acl_version = acl_version + 1 WHERE id = ?');
  const consumeSequence = db.prepare('UPDATE guest_rooms SET next_seq = next_seq + 1 WHERE id = ?');
  const insertEvent = db.prepare('INSERT INTO guest_room_events (room_id, seq, member_id, event) VALUES (?, ?, ?, ?)');
  const readEvents = db.prepare('SELECT seq, event FROM guest_room_events WHERE room_id = ? AND seq > ? ORDER BY seq LIMIT ?');
  const previousMessages = db.prepare(`SELECT event FROM guest_room_events WHERE room_id = ? AND seq >= ? AND seq < ?
    AND json_extract(event, '$.type') = 'message' ORDER BY seq DESC LIMIT ?`);
  const gameMoves = db.prepare(`SELECT event FROM guest_room_events WHERE room_id = ? AND seq >= ?
    AND json_extract(event, '$.gameId') = ? AND json_extract(event, '$.type') = 'game-move' ORDER BY seq LIMIT ?`);

  function fields(value, keys) {
    if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
        Object.keys(value).some(name => !keys.includes(name))) invalid();
  }

  function checkId(id) {
    if (!validId(id)) invalid();
  }

  function text(value, maxBytes, maxLength = maxBytes) {
    if (typeof value !== 'string' || value.length > maxLength ||
        Buffer.byteLength(value) > maxBytes || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) invalid();
    const cleaned = value.trim();
    if (!cleaned) invalid();
    return cleaned;
  }

  function transaction(write, work) {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function viewRoom(row) {
    return { id: row.id, title: row.title, kind: row.kind, aclVersion: row.acl_version, createdAt: row.created_at };
  }

  function permissions(member) {
    return { read: true, send: member.role !== 'spectator', manage: member.role === 'owner',
      bindAgent: member.can_bind_agent === 1 };
  }

  function viewMember(row) {
    return { id: row.id, displayName: row.name, role: row.role, permissions: permissions(row),
      epoch: row.epoch, joinedSeq: row.joined_seq };
  }

  function memberSummary(row) {
    return { id: row.id, displayName: row.name, role: row.role };
  }

  function viewInvite(row) {
    return { id: row.id, roomId: row.room_id, role: row.role, allowAgent: row.can_bind_agent === 1,
      createdAt: row.created_at, expiresAt: row.expires_at };
  }

  function knownAccount(actor) {
    if (!actor || actor.guestToken !== undefined || !validId(actor.accountId) || !account.get(actor.accountId)) unavailable();
    return actor.accountId;
  }

  function isActive(member, timestamp) {
    return member && member.revoked_at === null && (member.expires_at === null || member.expires_at > timestamp);
  }

  function scope(actor, roomId, permission, timestamp) {
    checkId(roomId);
    if (!PERMISSIONS.includes(permission)) invalid();
    if (!actor || (actor.guestToken !== undefined) === (actor.accountId !== undefined)) unavailable();
    const room = findRoom.get(roomId);
    if (!room) unavailable();
    let member;
    if (actor.accountId !== undefined) {
      member = findAccountMember.get(roomId, knownAccount(actor));
    } else if (validToken(actor.guestToken)) {
      const guest = findGuest.get(roomId, digest(actor.guestToken));
      if (guest) member = findMember.get(roomId, guest.member_id);
    }
    if (!isActive(member, timestamp)) unavailable();
    if (!permissions(member)[permission]) fail(403, 'room_permission_denied');
    return { room, member };
  }

  function operation(scopeKey, operationId, intent, work) {
    checkId(operationId);
    const fingerprint = digest(JSON.stringify(intent));
    const prior = priorOperation.get(scopeKey, operationId);
    if (prior) {
      if (prior.intent_digest !== fingerprint) conflict();
      return JSON.parse(prior.result);
    }
    const result = work();
    saveOperation.run(scopeKey, operationId, fingerprint, JSON.stringify(result));
    return result;
  }

  function cursorFor(room, member, sequence) {
    const proof = createHmac('sha256', cursorKey).update(JSON.stringify([room.id, member.id, member.epoch, sequence])).digest('base64url');
    return sequence + '.' + proof;
  }

  function cursorPosition(value, room, member) {
    if (value === undefined) return member.joined_seq - 1;
    const match = typeof value === 'string' && CURSOR.exec(value);
    const sequence = match ? Number(match[1]) : NaN;
    if (!Number.isSafeInteger(sequence) || sequence < member.joined_seq - 1 || sequence >= room.next_seq ||
        !equal(value, cursorFor(room, member, sequence))) fail(400, 'room_invalid_cursor');
    return sequence;
  }

  function appendMessage(roomId, member, timestamp, message, { bot, promptFor, replyToSeq } = {}) {
    const actor = bot
      ? { id: bot.id, memberId: member.id, displayName: bot.displayName, type: 'bot' }
      : { ...memberSummary(member), type: 'human' };
    return appendEvent(roomId, member.id, timestamp, { type: 'message', actor, text: message,
      ...(promptFor ? { promptFor } : {}),
      ...(replyToSeq !== undefined ? { replyToSeq } : {}) });
  }

  function appendEvent(roomId, memberId, timestamp, value) {
    const event = { ...value, seq: findRoom.get(roomId).next_seq, createdAt: timestamp };
    insertEvent.run(roomId, event.seq, memberId, JSON.stringify(event));
    consumeSequence.run(roomId);
    return event;
  }

  return {
    create(actor, input) {
      fields(input, ['kind', 'title', 'displayName', 'operationId']);
      const { kind, operationId } = input;
      if (!KINDS.includes(kind)) invalid();
      const title = text(input.title, 320, 120);
      const name = text(input.displayName, 240, 80);
      return transaction(true, () => {
        const owner = knownAccount(actor);
        return operation(owner, operationId, ['create', kind, title, name], () => {
          if (roomCount.get(owner).total >= 64) fail(429, 'room_quota');
          const roomId = randomUUID(), memberId = randomUUID();
          insertRoom.run(roomId, owner, title, kind, now());
          insertMember.run(memberId, roomId, owner, name, 'owner', 1, 1, null);
          return { room: viewRoom(findRoom.get(roomId)), member: viewMember(findMember.get(roomId, memberId)) };
        });
      });
    },

    authorize(actor, { roomId, permission }) {
      return transaction(false, () => {
        const { room, member } = scope(actor, roomId, permission, now());
        return { room: viewRoom(room), member: viewMember(member) };
      });
    },

    listOwned(actor, input) {
      fields(input, []);
      return transaction(false, () => ({ rooms: ownedRooms.all(knownAccount(actor)).map(viewRoom) }));
    },

    // Trusted extensions compose with the room authority within one synchronous SQLite transaction.
    withExtension(roomId, write, work) {
      checkId(roomId);
      return transaction(write, () => {
        const room = findRoom.get(roomId);
        if (!room) unavailable();
        const timestamp = now();
        return work({
          room: viewRoom(room), timestamp,
          authorize: (actor, permission) => viewMember(scope(actor, roomId, permission, timestamp).member),
          member(id) {
            const row = findMember.get(roomId, id);
            return isActive(row, timestamp) ? viewMember(row) : null;
          },
          audience: () => activeMembers.all(roomId, timestamp).map(row => row.id).sort(),
          operation(key, id, intent, run) {
            if (!write) throw new Error('Room extension requires a write transaction');
            return operation('extension:' + roomId + ':' + key, id, intent, run);
          },
          message(id, value, options) {
            if (!write) throw new Error('Room extension requires a write transaction');
            const row = findMember.get(roomId, id);
            if (!isActive(row, timestamp)) unavailable();
            if (!permissions(row).send) fail(403, 'room_permission_denied');
            return appendMessage(roomId, row, timestamp, text(value, 16 * 1024), options);
          },
          publish(id, value) {
            if (!write) throw new Error('Room extension requires a write transaction');
            const row = findMember.get(roomId, id);
            if (!isActive(row, timestamp)) unavailable();
            if (!permissions(row).send) fail(403, 'room_permission_denied');
            return appendEvent(roomId, row.id, timestamp, value);
          },
          history: (first, before, limit) => previousMessages.all(roomId, first, before, limit)
            .map(row => JSON.parse(row.event)),
          gameHistory: (gameId, joinedSeq, limit = 500) => gameMoves.all(roomId, joinedSeq, gameId, limit)
            .map(row => JSON.parse(row.event)),
        });
      });
    },

    details(actor, input) {
      fields(input, ['roomId']);
      return transaction(false, () => {
        const timestamp = now();
        const { room, member } = scope(actor, input.roomId, 'read', timestamp);
        return { room: viewRoom(room), member: viewMember(member),
          members: activeMembers.all(room.id, timestamp).map(memberSummary),
          ...(member.role === 'owner' ? { invites: currentInvites.all(room.id, timestamp)
            .map(row => ({ ...viewInvite(row), used: row.used === 1 })) } : {}) };
      });
    },

    invite(actor, input) {
      fields(input, ['roomId', 'operationId', 'inviteId', 'token', 'role', 'allowAgent', 'hours']);
      const { roomId, inviteId, operationId, token, role, allowAgent = false, hours } = input;
      checkId(inviteId);
      if (!validToken(token) || !GUEST_ROLES.includes(role) || !INVITE_HOURS.includes(hours) ||
          typeof allowAgent !== 'boolean' || (allowAgent && role === 'spectator')) invalid();
      const tokenDigest = digest(token);
      return transaction(true, () => {
        const timestamp = now();
        const { room, member } = scope(actor, roomId, 'manage', timestamp);
        return operation(member.id, operationId, ['invite', inviteId, tokenDigest, role, allowAgent, hours], () => {
          if (findInvite.get(inviteId)) conflict();
          if (inviteCount.get(roomId, timestamp).total >= 32) fail(429, 'room_invite_quota');
          insertInvite.run(inviteId, room.id, tokenDigest, role, +allowAgent, timestamp, timestamp + hours * HOUR);
          return { invite: viewInvite(findInvite.get(inviteId)) };
        });
      });
    },

    redeem(input) {
      fields(input, ['roomId', 'inviteId', 'token', 'sessionToken', 'operationId', 'displayName']);
      const { roomId, inviteId, token, sessionToken, operationId } = input;
      checkId(roomId);
      checkId(inviteId);
      checkId(operationId);
      if (!validToken(token) || !validToken(sessionToken) || token === sessionToken) invalid();
      const name = text(input.displayName, 240, 80);
      const sessionDigest = digest(sessionToken);
      return transaction(true, () => {
        const timestamp = now();
        const invite = findInvite.get(inviteId);
        if (!invite || invite.room_id !== roomId || !equal(invite.token_digest, digest(token))) inviteUnavailable();
        const prior = findRedemption.get(inviteId);
        if (prior) {
          if (prior.operation_id !== operationId || !equal(prior.session_digest, sessionDigest)) inviteUnavailable();
          if (prior.requested_name !== name) conflict();
          const member = findMember.get(roomId, prior.member_id);
          if (!isActive(member, timestamp)) inviteUnavailable();
          return JSON.parse(prior.result);
        }
        if (invite.revoked_at !== null || invite.expires_at <= timestamp || findSession.get(sessionDigest)) inviteUnavailable();
        if (activeMembers.all(roomId, timestamp).length >= 32) fail(429, 'room_membership_quota');
        const room = findRoom.get(roomId), memberId = randomUUID(), until = timestamp + SESSION_HOURS * HOUR;
        insertMember.run(memberId, roomId, null, name, invite.role, invite.can_bind_agent, room.next_seq, until);
        changeAcl.run(roomId);
        const result = { room: viewRoom(findRoom.get(roomId)), member: viewMember(findMember.get(roomId, memberId)), sessionExpiresAt: until };
        insertRedemption.run(inviteId, roomId, operationId, memberId, sessionDigest, name, JSON.stringify(result));
        return result;
      });
    },

    revokeInvite(actor, input) {
      fields(input, ['roomId', 'inviteId', 'operationId']);
      const { roomId, inviteId, operationId } = input;
      checkId(inviteId);
      return transaction(true, () => {
        const timestamp = now();
        const { member } = scope(actor, roomId, 'manage', timestamp);
        return operation(member.id, operationId, ['revokeInvite', inviteId], () => {
          if (findInvite.get(inviteId)?.room_id !== roomId) inviteUnavailable();
          revokeInvitation.run(timestamp, roomId, inviteId);
          return { ok: true };
        });
      });
    },

    revokeMember(actor, input) {
      fields(input, ['roomId', 'memberId', 'operationId']);
      const { roomId, memberId, operationId } = input;
      checkId(memberId);
      return transaction(true, () => {
        const timestamp = now();
        const { member } = scope(actor, roomId, 'manage', timestamp);
        return operation(member.id, operationId, ['revokeMember', memberId], () => {
          const target = findMember.get(roomId, memberId);
          if (!target || target.role === 'owner') unavailable();
          if (revokeMembership.run(timestamp, roomId, memberId).changes) changeAcl.run(roomId);
          return { ok: true };
        });
      });
    },

    send(actor, input) {
      fields(input, ['roomId', 'operationId', 'text']);
      const { roomId, operationId } = input;
      const message = text(input.text, 16 * 1024, 16 * 1024);
      return transaction(true, () => {
        const timestamp = now();
        const { room, member } = scope(actor, roomId, 'send', timestamp);
        return operation(member.id, operationId, ['send', message], () => {
          return { event: appendMessage(room.id, member, timestamp, message) };
        });
      });
    },

    events(actor, input) {
      fields(input, ['roomId', 'cursor', 'limit']);
      const { roomId, cursor, limit = 50 } = input;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid();
      return transaction(false, () => {
        const { room, member } = scope(actor, roomId, 'read', now());
        const position = cursorPosition(cursor, room, member);
        const rows = readEvents.all(roomId, position, limit + 1);
        const hasMore = rows.length > limit;
        const page = rows.slice(0, limit);
        return { events: page.map(row => JSON.parse(row.event)), hasMore, cursor: cursorFor(room, member, page.at(-1)?.seq ?? position) };
      });
    }
  };
}

module.exports = { createGuestRoomStore, isRoomId: validId, isRoomToken: validToken };
