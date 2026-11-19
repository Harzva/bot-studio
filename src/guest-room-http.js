'use strict';

const { isRoomId, isRoomToken } = require('./guest-room-store');

const BASE = '/v1/rooms';
const LOOPBACK = new Set(['127.0.0.1', '[::1]']);
const ROUTES = new Map([
  [BASE + '/create', { action: 'create', limit: 20, noRoom: true }],
  [BASE + '/owned', { action: 'listOwned', limit: 120, noRoom: true }],
  [BASE + '/details', { action: 'details', browser: true, limit: 360 }],
  [BASE + '/invite', { action: 'invite', limit: 40 }],
  [BASE + '/redeem', { action: 'redeem', browser: true, limit: 45 }],
  [BASE + '/revoke/invite', { action: 'revokeInvite', limit: 60 }],
  [BASE + '/revoke/member', { action: 'revokeMember', limit: 60 }],
  [BASE + '/send', { action: 'send', browser: true, limit: 240, maxBody: 100 * 1024 }],
  [BASE + '/events', { action: 'events', browser: true, limit: 1800 }],
  [BASE + '/bots/list', { part: 'bots', action: 'list', browser: true, limit: 600 }],
  [BASE + '/bots/bind', { part: 'bots', action: 'bind', limit: 30 }],
  [BASE + '/bots/pair', { part: 'bots', action: 'pair', browser: true, limit: 30 }],
  [BASE + '/bots/redeem', { part: 'bots', action: 'redeemPair', limit: 30 }],
  [BASE + '/bots/request', { part: 'bots', action: 'request', browser: true, limit: 120, maxBody: 52 * 1024 }],
  [BASE + '/bots/claim', { part: 'bots', action: 'claim', limit: 1800 }],
  [BASE + '/bots/complete', { part: 'bots', action: 'complete', limit: 120, maxBody: 100 * 1024 }],
  [BASE + '/bots/revoke', { part: 'bots', action: 'revoke', browser: true, limit: 120 }],
  [BASE + '/bots/device', { part: 'bots', action: 'deviceBindings', limit: 120, noRoom: true }],
  [BASE + '/game/create', { part: 'games', action: 'create', limit: 30 }],
  [BASE + '/game/seat', { part: 'games', action: 'seat', browser: true, limit: 120 }],
  [BASE + '/game/start', { part: 'games', action: 'start', limit: 30 }],
  [BASE + '/game/view', { part: 'games', action: 'view', browser: true, limit: 1800 }],
  [BASE + '/game/control', { part: 'games', action: 'control', browser: true, limit: 240 }],
  [BASE + '/game/move', { part: 'games', action: 'move', browser: true, limit: 240 }],
  [BASE + '/game/claim', { part: 'games', action: 'claim', limit: 1800 }],
  [BASE + '/game/complete', { part: 'games', action: 'complete', limit: 240 }],
  [BASE + '/game/replay', { part: 'games', action: 'replay', browser: true, limit: 300 }],
  [BASE + '/game/cancel', { part: 'games', action: 'cancel', limit: 30 }],
]);
const hasRoute = pathname => pathname === BASE || pathname.startsWith(BASE + '/');

function transport(req, publicOrigin) {
  const origin = new URL(publicOrigin);
  if (publicOrigin !== origin.origin || req.headers.host !== origin.host || req.headersDistinct?.host?.length > 1) return null;
  if (origin.protocol === 'https:') return { secure: true };
  if (origin.protocol === 'http:' && LOOPBACK.has(origin.hostname)) return { secure: false };
  return null;
}

function acceptsBrowser(req, pathname, publicOrigin) {
  const { origin, authorization, 'sec-fetch-site': fetchSite } = req.headers;
  return req.method === 'POST' && ROUTES.get(pathname)?.browser === true &&
    authorization === undefined && origin === publicOrigin &&
    (fetchSite === undefined || fetchSite === 'same-origin') && !!transport(req, publicOrigin);
}

function cookieName(roomId, secure) {
  return (secure ? '__Secure-' : '') + 'openbot-room-' + roomId;
}

function roomCookies(headers, name) {
  return (headers.cookie || '').split(';').flatMap(part => {
    const entry = part.trimStart();
    return entry.startsWith(name + '=') ? [entry.slice(name.length + 1).trimEnd()] : [];
  });
}

function createGuestRoomHttp({ store, bots, games, readJson, respond, fail, requireSession, charge, assertOpen = () => {}, now = Date.now }) {
  const parts = { bots, games };
  async function handle(req, res, { pathname, publicOrigin, publicPrefix, address }) {
    const route = ROUTES.get(pathname);
    if (!route) fail(404, 'not_found');
    const service = route.part ? parts[route.part] : store;
    if (!service) fail(404, 'not_found');
    if (req.method !== 'POST') fail(405, 'method_not_allowed');
    const connection = transport(req, publicOrigin);
    if (!connection) fail(403, 'host_not_allowed');
    const browser = acceptsBrowser(req, pathname, publicOrigin);
    if (!browser && (route.action === 'redeem' || req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined)) {
      fail(403, 'origin_not_allowed');
    }
    charge('rooms:' + pathname + ':' + address, route.limit);
    if (!browser) {
      if (req.headersDistinct?.authorization?.length > 1) fail(401, 'unauthorized');
      requireSession(req);
    }
    const body = await readJson(req, route.maxBody || 4096);
    assertOpen();
    if (!body || Object.getPrototypeOf(body) !== Object.prototype ||
        (!route.noRoom && !isRoomId(body.roomId))) fail(400, 'invalid_room_input');

    const name = route.noRoom ? null : cookieName(body.roomId, connection.secure);
    if (!route.part && route.action === 'redeem') {
      if (!isRoomToken(body.sessionToken)) fail(400, 'invalid_room_input');
      const result = store.redeem(body);
      const maxAge = Math.ceil((result.sessionExpiresAt - now()) / 1000);
      if (!Number.isSafeInteger(maxAge) || maxAge <= 0) fail(404, 'room_invite_unavailable');
      const cookie = name + '=' + body.sessionToken + '; Path=' + publicPrefix + BASE +
        '/; Max-Age=' + maxAge + '; HttpOnly; SameSite=Strict' + (connection.secure ? '; Secure' : '');
      res.setHeader('Set-Cookie', cookie);
      return respond(res, 200, result);
    }

    const cookies = name && roomCookies(req.headers, name);
    let actor;
    if (browser) {
      if (cookies.length !== 1 || !isRoomToken(cookies[0])) fail(401, 'unauthorized');
      actor = { guestToken: cookies[0] };
    } else {
      if (cookies?.length) fail(403, 'ambiguous_room_identity');
      // A device session may have been revoked while its JSON body arrived.
      const session = requireSession(req);
      actor = route.part ? { accountId: session.owner, deviceId: session.device_id } : { accountId: session.owner };
      if (!route.part && route.action === 'create' && body.displayName === undefined) {
        body.displayName = String(session.display_name || session.login || 'Bot Studio').replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').trim().slice(0, 60) || 'Bot Studio';
      }
      if (route.action === 'create' || route.action === 'invite') charge('rooms:' + pathname + ':account:' + actor.accountId, route.limit);
    }
    return respond(res, 200, service[route.action](actor, body));
  }

  return { acceptsBrowser, handle };
}

module.exports = { GUEST_ROOM_HTTP_BASE: BASE, hasGuestRoomRoute: hasRoute, createGuestRoomHttp };
