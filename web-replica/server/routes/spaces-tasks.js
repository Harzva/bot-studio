'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const {
  validBotId,
  makeErr,
  redactText,
  parseAndRelabelMentions,
  sanitizeSpaceTask,
  tasksMod,
  safeName,
  applyPersonalMemory,
} = require('../runtime-facade');
const { looksLikeSecretValue } = require('../../../src/protocol-sanitizer');
const { sendRouteError } = require('./bots');

const SPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
function localTaskView(task) {
  const view = tasksMod.publicTask(task);
  return task?.id?.startsWith('webdraft_') ? {...view, deliveryMode:'preview-only'} : view;
}
const TERMINAL_TASK_STATES = new Set(['done', 'failed', 'canceled', 'interrupted']);

function parseAtMentions(rawText, members) {
  const memberMap = new Map(members.map((m) => [m.id, m]));
  const parsed = parseAndRelabelMentions(rawText, memberMap);
  const mentions = [...parsed.mentions];
  const seen = new Set(mentions.map((m) => `${m.kind}:${m.id}`));

  // Also detect plain @BotName or @here tokens outside structured links
  const plainAtRe = /(?:^|[\s(])@([^\s@()[\],，。！!？?:：;；]{1,40})/g;
  for (const m of String(rawText || '').matchAll(plainAtRe)) {
    const token = m[1];
    if (token.toLowerCase() === 'here' && !seen.has('here:here')) {
      seen.add('here:here');
      mentions.push({ kind: 'here', id: 'here', label: 'here' });
      continue;
    }
    const matched = members.find(
      (mem) => mem.id === token || mem.name === token || mem.name.toLowerCase() === token.toLowerCase()
    );
    if (matched && !seen.has(`member:${matched.id}`)) {
      seen.add(`member:${matched.id}`);
      mentions.push({ kind: 'member', id: matched.id, label: matched.name });
    }
  }
  return { text: parsed.text, mentions };
}

function buildMembersForSpace(space, botsState) {
  const bots = Array.isArray(botsState?.bots) ? botsState.bots : [];
  const primaryId = botsState?.primaryBotId || bots[0]?.id || null;
  if (space.kind === 'personal') {
    return bots.map((b) => ({
      id: b.id,
      name: String(b.name || b.id),
      avatar: String(b.avatar || ''),
      color: String(b.color || '#5b8cff'),
      role: b.id === primaryId ? 'primary' : 'member',
    }));
  }
  const botMap = new Map(bots.map((b) => [b.id, b]));
  return (Array.isArray(space.memberBotIds) ? space.memberBotIds : []).map((id) => {
    const b = botMap.get(id);
    return {
      id,
      name: String(b?.name || id),
      avatar: String(b?.avatar || ''),
      color: String(b?.color || '#5b8cff'),
      role: id === space.leaderBotId ? 'leader' : (id === primaryId ? 'primary' : 'member'),
    };
  });
}

function registerSpacesTasksRoutes({ router, facade, governor, sseHub, security, contract }) {
  const ENDPOINTS = contract.ENDPOINTS;
  const TOPICS = contract.SSE_TOPICS;

  function loadOrgSpaceMessages(space) {
    const file = path.join(facade.dataDir, 'cli-bridge', `org-space-messages-${space.id}.json`);
    const disk = governor.readFileWithHash(file);
    const localMsgs = disk.exists && Array.isArray(disk.data?.messages) ? disk.data.messages : [];
    const convDoc = facade._readOrgConversations();
    const convId = `group:${space.id}`;
    const conv = convDoc?.conversations?.find((c) => c.id === convId || c.spaceId === space.id);
    const convMsgs = Array.isArray(conv?.messages)
      ? conv.messages.map((m, idx) => ({
          seq: idx + 1,
          id: m.id || `orgmsg_${space.id}_${idx}`,
          authorType: m.role === 'assistant' ? 'bot' : 'owner',
          authorId: m.speakerBotId || (m.role === 'assistant' ? 'bot' : 'owner'),
          authorName: m.speakerBotId || (m.role === 'assistant' ? 'Bot' : 'Owner'),
          text: String(m.text || m.content || ''),
          createdAt: Number.isFinite(m.at) ? m.at : (Number.isFinite(m.ts) ? m.ts : 0),
        }))
      : [];
    const baseSeq = convMsgs.length;
    const normalizedLocal = localMsgs.map((m, idx) => ({
      ...m,
      seq: Number.isInteger(m.seq) && m.seq > baseSeq ? m.seq : baseSeq + idx + 1,
    }));
    const merged = [...convMsgs, ...normalizedLocal];
    const headSeq = merged.reduce((acc, m) => Math.max(acc, m.seq || 0), 0);
    return {
      file,
      sha256: disk.exists ? disk.sha256 : null,
      rawLocal: disk.data && typeof disk.data === 'object' ? disk.data : { version: 1, nextSeq: headSeq + 1, messages: [] },
      messages: merged,
      headSeq,
    };
  }

  router.on('GET', ENDPOINTS.SPACES, async ({ res }) => {
    try {
      if (facade.isBridgeProxy()) {
        const remote = await facade.getBridgeClient().call('GET', '/v1/spaces');
        const spaces = Array.isArray(remote?.spaces) ? remote.spaces : [];
        return security.sendJson(res, 200, { ok: true, spaces, total: spaces.length });
      }
      const spaces = facade.listLocalSpaces();
      return security.sendJson(res, 200, { ok: true, spaces, total: spaces.length });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('GET', ENDPOINTS.SPACE_MESSAGES, async ({ res, params, query }) => {
    try {
      const spaceId = String(params?.id || '').trim();
      if (!SPACE_ID_RE.test(spaceId)) throw makeErr(400, 'INVALID_ARGUMENT', 'spaceId 格式无效');

      if (facade.isBridgeProxy()) {
        const qs = new URLSearchParams();
        if (query?.sinceSeq !== undefined) qs.set('sinceSeq', String(query.sinceSeq));
        if (query?.limit !== undefined) qs.set('limit', String(query.limit));
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        const remote = await facade.getBridgeClient().call('GET', `/v1/spaces/${encodeURIComponent(spaceId)}/messages${suffix}`);
        return security.sendJson(res, 200, remote);
      }

      const spaces = facade.listLocalSpaces();
      const space = spaces.find((s) => s.id === spaceId);
      if (!space) throw makeErr(404, 'SPACE_NOT_FOUND', `空间 “${spaceId}” 不存在`);

      const { state: botsState } = facade.readBotsDocWithHash();
      const members = buildMembersForSpace(space, botsState);
      const limit = Math.min(100, Math.max(1, Number.parseInt(query?.limit || '50', 10) || 50));
      const sinceSeq = query?.sinceSeq !== undefined && query.sinceSeq !== ''
        ? Number.parseInt(String(query.sinceSeq), 10)
        : null;

      let rawMessages = [];
      let headSeq = 0;
      if (spaceId === 'personal') {
        const personal = facade._readPersonalSpaceMessages();
        rawMessages = personal.messages;
        headSeq = rawMessages.length ? (rawMessages[rawMessages.length - 1].seq || rawMessages.length) : 0;
      } else {
        const orgData = loadOrgSpaceMessages(space);
        rawMessages = orgData.messages;
        headSeq = orgData.headSeq;
      }

      let sliced;
      let hasMore = false;
      if (sinceSeq !== null && Number.isInteger(sinceSeq) && sinceSeq >= 0) {
        const newer = rawMessages.filter((m) => (m.seq || 0) > sinceSeq);
        sliced = newer.slice(0, limit);
        hasMore = newer.length > limit;
      } else {
        hasMore = rawMessages.length > limit;
        sliced = rawMessages.slice(-limit);
      }

      const messages = sliced.map((raw) => {
        const { text, mentions } = parseAtMentions(raw.text, members);
        const member = raw.authorId ? members.find((m) => m.id === raw.authorId) : null;
        return {
          seq: raw.seq,
          id: raw.id,
          authorType: raw.authorType || 'owner',
          authorId: raw.authorId || 'owner',
          authorName: member?.name || raw.authorName || 'Owner',
          text: redactText(text),
          mentions,
          createdAt: raw.createdAt || 0,
          ...(raw.requestId ? { requestId: raw.requestId } : {}),
        };
      });

      return security.sendJson(res, 200, {
        ok: true,
        space,
        members,
        messages,
        nextSeq: headSeq,
        hasMore,
      });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('POST', ENDPOINTS.SPACE_MESSAGES, async ({ res, params, body }) => {
    try {
      governor.assertWritable({ allowBridgeProxy: true });
      const spaceId = String(params?.id || '').trim();
      if (!SPACE_ID_RE.test(spaceId)) throw makeErr(400, 'INVALID_ARGUMENT', 'spaceId 格式无效');
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw makeErr(400, 'INVALID_ARGUMENT', '请求体必须是对象');
      }
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text || text.length > 8000 || text.includes('\0')) {
        throw makeErr(400, 'INVALID_ARGUMENT', '消息内容需为 1 到 8000 个字符');
      }
      if (looksLikeSecretValue(text, { includeXApiKey: true })) {
        throw makeErr(400, 'INVALID_ARGUMENT', '消息内容包含敏感凭据，已拒绝写入');
      }

      const requestId = typeof body.requestId === 'string' && body.requestId.trim()
        ? body.requestId.trim()
        : crypto.randomUUID();

      if (facade.isBridgeProxy()) {
        const remote = await facade.getBridgeClient().call(
          'POST',
          `/v1/spaces/${encodeURIComponent(spaceId)}/messages`,
          {
            text,
            requestId,
            ...(body.targetBot ? { targetBot: String(body.targetBot).trim() } : {}),
          }
        );
        const posted = remote?.posted || remote?.message || null;
        if (posted) {
          sseHub?.publish({
            topic: TOPICS.SPACE_MESSAGE,
            spaceId,
            payload: { spaceId, message: posted },
          });
        }
        return security.sendJson(res, 200, { ok: true, message: posted, ...remote });
      }

      const spaces = facade.listLocalSpaces();
      const space = spaces.find((s) => s.id === spaceId);
      if (!space) throw makeErr(404, 'SPACE_NOT_FOUND', `空间 “${spaceId}” 不存在`);

      const { state: botsState } = facade.readBotsDocWithHash();
      const members = buildMembersForSpace(space, botsState);
      const { text: relabeledText, mentions } = parseAtMentions(text, members);

      let posted;
      let allFormatted;
      let headSeq;

      await facade.runWithSpaceLock(async () => {
        if (spaceId === 'personal') {
          const store = facade._readPersonalSpaceMessages();
          const seq = store.nextSeq;
          const record = {
            seq,
            id: 'spacemsg_' + crypto.randomUUID(),
            authorType: 'owner',
            authorId: 'owner',
            authorName: 'Owner',
            text: relabeledText,
            createdAt: Date.now(),
            requestId,
          };
          const nextDoc = {
            version: 1,
            nextSeq: seq + 1,
            messages: [...store.messages, record].slice(-500),
            requests: {
              ...store.requests,
              [requestId]: { messageId: record.id, seq },
            },
          };
          await governor.writeJsonAtomic(store.file, nextDoc, {
            expectedSha256: store.sha256,
            mode: 0o600,
          });
          headSeq = seq;
          posted = { ...record, mentions };
          allFormatted = nextDoc.messages.slice(-50).map((m) => ({
            ...m,
            mentions: parseAtMentions(m.text, members).mentions,
          }));
        } else {
          const orgData = loadOrgSpaceMessages(space);
          const seq = orgData.headSeq + 1;
          const record = {
            seq,
            id: 'spacemsg_' + crypto.randomUUID(),
            authorType: 'owner',
            authorId: 'owner',
            authorName: 'Owner',
            text: relabeledText,
            createdAt: Date.now(),
            requestId,
          };
          const nextLocal = {
            version: 1,
            nextSeq: seq + 1,
            messages: [...(orgData.rawLocal.messages || []), record].slice(-500),
          };
          await governor.writeJsonAtomic(orgData.file, nextLocal, {
            expectedSha256: orgData.sha256,
            mode: 0o600,
          });
          headSeq = seq;
          posted = { ...record, mentions };
          allFormatted = [...orgData.messages, record].slice(-50).map((m) => ({
            ...m,
            mentions: parseAtMentions(m.text, members).mentions,
          }));
        }
      });

      sseHub?.publish({
        topic: TOPICS.SPACE_MESSAGE,
        spaceId,
        payload: { spaceId, message: posted },
      });

      return security.sendJson(res, 200, {
        ok: true,
        space,
        members,
        message: posted,
        posted,
        messages: allFormatted,
        nextSeq: headSeq,
      });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  // Bot private space mutations: files / skills / memory
  router.on('POST', `${ENDPOINTS.BOT_DETAIL}/space/files`, async ({ res, params, body }) => {
    try {
      governor.assertWritable();
      const botId = String(params?.id || '').trim();
      if (!validBotId(botId)) throw makeErr(400, 'INVALID_BOT_ID', '机器人 ID 无效');
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw makeErr(400, 'INVALID_ARGUMENT', '请求体必须是对象');
      }
      const fileName = safeName(body.name || 'note.md');
      const content = String(body.content ?? '');
      if (Buffer.byteLength(content, 'utf8') > 512 * 1024) {
        throw makeErr(400, 'FILE_TOO_LARGE', '私有文件最大 512 KiB');
      }

      const targetPath = path.join(facade.store.spaceDir(botId), fileName);
      governor.assertSafeWritePath(targetPath);

      const writeRes = facade.store.writeFile(botId, fileName, content);
      if (!writeRes.ok) throw makeErr(500, 'FILE_WRITE_FAILED', writeRes.message || '写入私有文件失败');

      const nextState = await facade.mutateBotsState((draft) => {
        const bot = draft.bots.find((b) => b.id === botId);
        if (!bot) throw makeErr(404, 'BOT_NOT_FOUND', '找不到该机器人');
        const files = Array.isArray(bot.files) ? bot.files.filter((f) => f?.name !== fileName) : [];
        files.push({ name: fileName, size: writeRes.bytes, updatedAt: Date.now() });
        bot.files = files;
        return draft;
      });

      const updated = nextState.bots.find((b) => b.id === botId);
      const summary = facade.projectBotSummary(updated, nextState);
      sseHub?.publish({ topic: TOPICS.BOT_UPDATED, botId, payload: { action: 'updated', bot: summary } });
      return security.sendJson(res, 200, { ok: true, file: { name: fileName, size: writeRes.bytes }, bot: facade.sanitizeBotDetail(updated, nextState) });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('POST', `${ENDPOINTS.BOT_DETAIL}/space/skills`, async ({ res, params, body }) => {
    try {
      governor.assertWritable();
      const botId = String(params?.id || '').trim();
      if (!validBotId(botId)) throw makeErr(400, 'INVALID_BOT_ID', '机器人 ID 无效');
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw makeErr(400, 'INVALID_ARGUMENT', '请求体必须是对象');
      }
      const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
      if (!name) throw makeErr(400, 'INVALID_SKILL', '技能名称不能为空');
      const slug = typeof body.slug === 'string' && body.slug.trim()
        ? body.slug.trim().slice(0, 80)
        : name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'skill';
      const desc = typeof body.desc === 'string' ? body.desc.trim().slice(0, 600) : '';
      const enabled = body.enabled !== false;

      const nextState = await facade.mutateBotsState((draft) => {
        const bot = draft.bots.find((b) => b.id === botId);
        if (!bot) throw makeErr(404, 'BOT_NOT_FOUND', '找不到该机器人');
        const skills = Array.isArray(bot.skills) ? [...bot.skills] : [];
        const idx = skills.findIndex((s) => s?.slug === slug || s?.name === name);
        const entry = { id: slug, slug, name, desc, enabled };
        if (idx >= 0) skills[idx] = { ...skills[idx], ...entry };
        else skills.push(entry);
        bot.skills = skills;
        return draft;
      });

      const updated = nextState.bots.find((b) => b.id === botId);
      const summary = facade.projectBotSummary(updated, nextState);
      sseHub?.publish({ topic: TOPICS.BOT_UPDATED, botId, payload: { action: 'updated', bot: summary } });
      return security.sendJson(res, 200, { ok: true, bot: facade.sanitizeBotDetail(updated, nextState) });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('POST', `${ENDPOINTS.BOT_DETAIL}/space/memory`, async ({ res, params, body }) => {
    try {
      governor.assertWritable();
      const botId = String(params?.id || '').trim();
      if (!validBotId(botId)) throw makeErr(400, 'INVALID_BOT_ID', '机器人 ID 无效');
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw makeErr(400, 'INVALID_ARGUMENT', '请求体必须是对象');
      }

      const nextState = await facade.mutateBotsState((draft) => {
        const bot = draft.bots.find((b) => b.id === botId);
        if (!bot) throw makeErr(404, 'BOT_NOT_FOUND', '找不到该机器人');
        if (bot.memory?._personal) {
          const rev = bot.memory._personal.revision;
          const cmd = { expectedRevision: rev };
          if (typeof body.profile === 'string') cmd.profile = body.profile;
          if (typeof body.journal === 'string' && body.journal.trim()) cmd.journal = body.journal.trim();
          bot.memory = applyPersonalMemory(bot.memory, botId, cmd);
        } else {
          const mem = bot.memory && typeof bot.memory === 'object' ? { ...bot.memory } : { profile: '', journal: [] };
          if (typeof body.profile === 'string') mem.profile = body.profile.slice(0, 12000);
          if (typeof body.journal === 'string' && body.journal.trim()) {
            mem.journal = [...(Array.isArray(mem.journal) ? mem.journal : []), { text: body.journal.trim().slice(0, 2000), ts: Date.now() }];
          }
          bot.memory = mem;
        }
        return draft;
      });

      const updated = nextState.bots.find((b) => b.id === botId);
      const summary = facade.projectBotSummary(updated, nextState);
      sseHub?.publish({ topic: TOPICS.BOT_UPDATED, botId, payload: { action: 'updated', bot: summary } });
      return security.sendJson(res, 200, { ok: true, bot: facade.sanitizeBotDetail(updated, nextState) });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  // Tasks routes
  router.on('GET', ENDPOINTS.TASKS, async ({ res, query }) => {
    try {
      if (facade.isBridgeProxy()) {
        const qs = new URLSearchParams();
        if (query?.botId) qs.set('bot', String(query.botId));
        if (query?.status) qs.set('status', String(query.status));
        if (query?.limit) qs.set('limit', String(query.limit));
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        const remote = await facade.getBridgeClient().call('GET', `/v1/tasks${suffix}`);
        const list = Array.isArray(remote?.tasks) ? remote.tasks.map(sanitizeSpaceTask) : [];
        return security.sendJson(res, 200, { ok: true, tasks: list, total: list.length });
      }

      const { tasks } = facade.readTasksWithHash();
      const limit = Math.min(200, Math.max(1, Number.parseInt(query?.limit || '100', 10) || 100));
      let filtered = tasks.map(localTaskView);
      if (query?.botId) filtered = filtered.filter((t) => t.botId === query.botId);
      if (query?.status) filtered = filtered.filter((t) => t.status === query.status);
      filtered.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      return security.sendJson(res, 200, {
        ok: true,
        tasks: filtered.slice(0, limit),
        total: filtered.length,
      });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('GET', ENDPOINTS.NATIVE_HANDOFF_STATUS, async ({ res, req }) => {
    if (req?.headers?.['x-openbot-delegation-token'] !== undefined || req?.headers?.['x-openbot-codex-thread-id'] !== undefined) {
      return security.sendError(res,403,'CLI_SCOPE_DENIED','原生接续仅允许所有者操作');
    }
    if (!facade.isBridgeProxy()) {
      if(governor.mode==='ISOLATED_PROFILE'&&facade.standaloneNativeHandoff){
        let ready=false;
        try{ready=(await facade.standaloneNativeReadiness?.())===true;}catch{}
        return security.sendJson(res,200,{ok:true,enabled:ready,reason:ready?null:'APPROVAL_REQUIRED',...(ready?{receiptLookup:true}:{})});
      }
      return security.sendJson(res,200,{ok:true,enabled:false,reason:'HOST_REQUIRED'});
    }
    try {
      const health=await facade.getBridgeClient().call('GET','/v1/workspace/native-handoff/status');
      const enabled=health?.ok===true&&health.enabled===true;
      return security.sendJson(res,200,{ok:true,enabled,reason:enabled?null:'HOST_NOT_ENABLED'});
    } catch {
      return security.sendJson(res,200,{ok:true,enabled:false,reason:'HOST_UNAVAILABLE'});
    }
  });
  router.on('POST', ENDPOINTS.NATIVE_HANDOFF, async ({ res, req, body }) => {
    try {
      governor.assertWritable({allowBridgeProxy:true});
      if (req?.headers?.['x-openbot-delegation-token'] !== undefined || req?.headers?.['x-openbot-codex-thread-id'] !== undefined) {
        throw makeErr(403,'CLI_SCOPE_DENIED','原生交接仅允许所有者操作');
      }
      if (!facade.isBridgeProxy()) {
        if(governor.mode!=='ISOLATED_PROFILE'||!facade.standaloneNativeHandoff)
          throw makeErr(409,'UW_NATIVE_HANDOFF_UNAVAILABLE','当前 Web 尚未接入原生接续宿主，未执行交接');
        const {validNativeHandoffInput}=require('../../../src/native-handoff-host');
        if(!validNativeHandoffInput(body,{enableReceiptStatus:true}))throw makeErr(400,'INVALID_ARGUMENT','无效的原生接续请求');
        try{
          return security.sendJson(res,200,await facade.standaloneNativeHandoff(body));
        }catch(err){
          const code=/^(UW_|BRIDGE_)[A-Z_]{1,72}$/.test(err?.code||'')?err.code:'UW_NATIVE_HANDOFF_FAILED';
          throw makeErr(code==='UW_NATIVE_HANDOFF_NOT_AUTHORIZED'?403:409,code,'宿主未确认本次原生接续。');
        }
      }
      const payload = await facade.getBridgeClient().call('POST','/v1/workspace/native-handoff',body);
      return security.sendJson(res,200,payload);
    } catch(error) { return sendRouteError(security,res,error); }
  });

  router.on('GET', ENDPOINTS.TASK_DETAIL, async ({ res, params }) => {
    try {
      const taskId = String(params?.id || '');
      if (!REQUEST_ID_RE.test(taskId)) throw makeErr(400,'INVALID_TASK_ID','任务 ID 无效');
      if (facade.isBridgeProxy()) {
        const remote = await facade.getBridgeClient().call('GET','/v1/tasks/'+encodeURIComponent(taskId));
        return security.sendJson(res,200,{ok:true,task:sanitizeSpaceTask(remote.task),deliveryMode:'host-accepted'});
      }
      const local = facade.readTasksWithHash().tasks.find(t => t.id === taskId);
      if (!local) throw makeErr(404,'TASK_NOT_FOUND','找不到该任务');
      return security.sendJson(res,200,{ok:true,task:localTaskView(local)});
    } catch (err) {
      return sendRouteError(security,res,err);
    }
  });

  router.on('POST', ENDPOINTS.TASKS_DISPATCH, async ({ res, body }) => {
    try {
      governor.assertWritable({ allowBridgeProxy: true });
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw makeErr(400, 'INVALID_ARGUMENT', '请求体必须是对象');
      }
      const botRef = String(body.bot || body.botId || '').trim();
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!botRef) throw makeErr(400, 'INVALID_ARGUMENT', '请指定目标机器人');
      if (!text || text.length > 24000 || text.includes('\0')) throw makeErr(400, 'INVALID_ARGUMENT', '任务指令需为 1 到 24000 个字符');
      const workspace = typeof body.workspace === 'string' ? body.workspace.trim() : '';
      if (workspace.length > 4096 || workspace.includes('\0')) throw makeErr(400, 'INVALID_ARGUMENT', '工作目录格式无效');
      const requestId = body.requestId === undefined ? crypto.randomUUID() : body.requestId;
      if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) throw makeErr(400, 'INVALID_ARGUMENT', '请求 ID 格式无效');

      if (facade.isBridgeProxy()) {
        const remote = await facade.getBridgeClient().call('POST', '/v1/tasks', {
          bot: botRef, text, ...(workspace ? { workspace } : {}),
          ...(body.accessMode ? { accessMode: String(body.accessMode) } : {}), requestId,
        });
        const task = sanitizeSpaceTask(remote?.task || remote);
        sseHub?.publish({ topic: TOPICS.TASK_UPDATED, botId: task?.botId || null, payload: { task } });
        return security.sendJson(res, 200, { ok: true, task, deliveryMode:'host-accepted' });
      }

      // Standalone Web has no TaskBoard runner. Never plant a queued task in a
      // shared Desktop data dir or present an isolated draft as running.
      if (governor.mode !== 'ISOLATED_PROFILE') throw makeErr(409,'TASK_HOST_REQUIRED','没有可执行任务的宿主，请连接桌面桥接');
      if (looksLikeSecretValue(text, { includeXApiKey:true })) throw makeErr(400,'INVALID_ARGUMENT','任务内容包含敏感凭据，已拒绝保存');
      const { state } = facade.readBotsDocWithHash();
      const bot = state.bots.find((b) => b.id === botRef || b.name === botRef);
      if (!bot) throw makeErr(404, 'BOT_NOT_FOUND', '找不到该机器人');

      let task;
      let duplicate = false;
      await facade.mutateTasksWithGovernor((tasks) => {
        const prior = tasks.find(t => t.id?.startsWith('webdraft_') && t.requestId === requestId);
        if (prior) {
          if (prior.botId !== bot.id || prior.instruction !== text || prior.cwd !== workspace) {
            throw makeErr(409,'TASK_REQUEST_CONFLICT','同一请求 ID 不能改任务、目标 Bot 或工作目录');
          }
          task = prior;
          duplicate = true;
          return null;
        }
        task = tasksMod.newTask({
          id: 'webdraft_'+crypto.randomUUID(), botId:bot.id, botName:bot.name,
          title:'Web 任务预览', instruction:text, cwd:workspace, requestId, dispatchSource:'user',
        });
        return [task,...tasks];
      });
      const publicT = localTaskView(task);
      if (!duplicate) sseHub?.publish({ topic: TOPICS.TASK_UPDATED, botId:bot.id, payload:{task:publicT} });
      return security.sendJson(res, 200, { ok:true, task:publicT, duplicate, deliveryMode:'preview-only' });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });

  router.on('POST', ENDPOINTS.TASK_CANCEL, async ({ res, params }) => {
    try {
      governor.assertWritable({ allowBridgeProxy: true });
      const taskId = String(params?.id || '').trim();
      if (!taskId) throw makeErr(400, 'INVALID_TASK_ID', '任务 ID 无效');

      if (facade.isBridgeProxy()) {
        const remote = await facade.getBridgeClient().call('POST', `/v1/tasks/${encodeURIComponent(taskId)}/cancel`, {});
        const task = sanitizeSpaceTask(remote?.task || remote);
        sseHub?.publish({ topic: TOPICS.TASK_UPDATED, botId: task?.botId || null, payload: { task } });
        return security.sendJson(res, 200, { ok: true, task });
      }

      let canceledTask = null;
      await facade.mutateTasksWithGovernor((tasks) => {
        const idx = tasks.findIndex((t) => t && t.id === taskId);
        if (idx < 0) throw makeErr(404, 'TASK_NOT_FOUND', '找不到该任务');
        const target = { ...tasks[idx] };
        if (TERMINAL_TASK_STATES.has(target.status)) {
          throw makeErr(409, 'TASK_ALREADY_TERMINAL', '这个任务已经结束了');
        }
        target.status = 'canceled';
        target.endedAt = Date.now();
        const nextTasks = tasks.slice();
        nextTasks[idx] = target;
        canceledTask = target;
        return nextTasks;
      });

      const publicT = localTaskView(canceledTask);
      sseHub?.publish({ topic: TOPICS.TASK_UPDATED, botId: canceledTask.botId, payload: { task: publicT } });
      return security.sendJson(res, 200, { ok: true, task: publicT });
    } catch (err) {
      return sendRouteError(security, res, err);
    }
  });
}

module.exports = { registerSpacesTasksRoutes };
