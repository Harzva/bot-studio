'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { HardwareAudio } = require('./hardware-audio');
const { EnergyEndpoint } = require('./hardware-audio-endpoint');
const { clipMiddle, estimateTextTokens } = require('./context-budget');
const { classifyVoiceControl } = require('./voice-control-intent');

const MAX_PRIMER_TOKENS = 1500;
const MAX_TRANSCRIPTS = 16;
const MAX_HISTORY_LOG = 120;
const MAX_LINKS = 12;
const QUESTION_RE = /[?？]|(?:怎么|如何|多少|进度|为什么|哪个|哪里|链接|文档|版本|演示|查一下|看看)/;
const STOP_PHRASE_RE = /^(?:请)?(?:停一下|等一下|暂停|停止演示|停止接管|闭嘴|别说了)[。！!?.？]*$/;

const fail = (code, message = code) => Object.assign(new Error(message), { code });
const abortError = () => Object.assign(new Error('操作已取消'), { name: 'AbortError', code: 'ABORT_ERR' });

function resolveAudioBridgePath() {
  return path.join(__dirname, '..', 'native', 'app-audio-bridge').replace(/\.asar([/\\])/g, '.asar.unpacked$1');
}

function getPinyinSound(word) {
  try {
    const { pinyin } = require('pinyin-pro');
    return pinyin(word, { type: 'array', toneType: 'none' }).join(' ');
  } catch (_) {
    return word;
  }
}

function matchMeetingWakePrefix(rawText, wakeNames = []) {
  let value = String(rawText || '').replace(/<\|[^|]*\|>/g, '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 3000);
  const names = (Array.isArray(wakeNames) ? wakeNames : []).filter(Boolean).slice().sort((a, b) => b.length - a.length);
  const chinese = /^[\u3400-\u9fff]+$/;
  let wakeName = null;
  for (let count = 0; count < 8 && value; count++) {
    const matched = names.find(name => value.startsWith(name) ||
      (chinese.test(name) && chinese.test(value.slice(0, name.length)) && getPinyinSound(name) === getPinyinSound(value.slice(0, name.length))));
    if (!matched) break;
    if (!wakeName) wakeName = matched;
    value = value.slice(matched.length).replace(/^[\s，。！？、,:;.!?]+/, '');
  }
  const cleanText = /[\p{L}\p{N}]/u.test(value) ? value : '';
  return { cleanText, addressed: Boolean(wakeName), wakeName };
}

function extractUrls(text) {
  const found = String(text || '').match(/https?:\/\/[^\s)\]>'"`]+/g) || [];
  return [...new Set(found.map(u => u.replace(/[.,;!?。，；！？]+$/, '')))].filter(u => {
    try { const parsed = new URL(u); return parsed.protocol === 'http:' || parsed.protocol === 'https:'; }
    catch (_) { return false; }
  });
}

function sanitizeWakeNames(bot, extra = []) {
  const candidates = [bot?.name, '小助', ...(Array.isArray(extra) ? extra : [])];
  const valid = [];
  for (const item of candidates) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, 32);
    if (!trimmed || !/^[\u3400-\u9fffA-Za-z '-]+$/.test(trimmed)) continue;
    if (!valid.includes(trimmed)) valid.push(trimmed);
    if (valid.length >= 4) break;
  }
  return valid.length ? valid : ['小助'];
}

function buildMeetingPrimer(bot, agenda = '') {
  const assemble = (pCap, sCap, iCap, aCap) => {
    const parts = [];
    if (bot?.name) parts.push(`参会身份：${String(bot.name).trim()}`);
    if (bot?.persona) parts.push(`职责设定：\n${clipMiddle(String(bot.persona).trim(), pCap)}`);
    const ws = bot?.workspaceBinding?.path || bot?.workspaceBinding?.root || bot?.workspacePath || '';
    if (typeof ws === 'string' && ws.trim()) parts.push(`关联工作区：${ws.trim()}`);
    const skills = Array.isArray(bot?.skills) ? bot.skills.filter(s => s && s.name).slice(0, 6) : [];
    if (skills.length) {
      const skillText = skills.map(s => `- ${s.name}${s.desc ? `：${String(s.desc).slice(0, 80)}` : ''}`).join('\n');
      parts.push(`专长技能：\n${clipMiddle(skillText, sCap)}`);
    }
    const imported = Array.isArray(bot?.importedContexts)
      ? bot.importedContexts.filter(c => c && typeof c.text === 'string' && c.text.trim()).slice(-4)
      : [];
    if (imported.length) {
      const impText = imported.map((c, idx) => `### ${String(c.title || c.sourceLabel || `参考 #${idx + 1}`).trim()}\n${clipMiddle(c.text.trim(), Math.max(80, Math.floor(iCap / imported.length)))}`).join('\n\n');
      parts.push(`导入参考上下文：\n${clipMiddle(impText, iCap)}`);
    }
    if (typeof agenda === 'string' && agenda.trim()) {
      parts.push(`本次会议议程：\n${clipMiddle(agenda.trim(), aCap)}`);
    }
    return parts.join('\n\n');
  };
  let [pCap, sCap, iCap, aCap] = [480, 260, 420, 260];
  let primer = assemble(pCap, sCap, iCap, aCap);
  let tokens = estimateTextTokens(primer);
  while (tokens > MAX_PRIMER_TOKENS && Math.max(pCap, iCap, aCap) > 80) {
    pCap = Math.max(80, Math.floor(pCap * 0.72));
    sCap = Math.max(80, Math.floor(sCap * 0.8));
    iCap = Math.max(80, Math.floor(iCap * 0.72));
    aCap = Math.max(80, Math.floor(aCap * 0.72));
    primer = assemble(pCap, sCap, iCap, aCap);
    tokens = estimateTextTokens(primer);
  }
  if (tokens > MAX_PRIMER_TOKENS) {
    primer = clipMiddle(primer, 1200);
    tokens = estimateTextTokens(primer);
  }
  return { primer, tokens };
}

function formatMeetingRecap(session) {
  const title = session.target?.name || '外部会议';
  const lines = [`📋 参会纪要 · ${title}`, ''];
  if (session.agenda) lines.push(`议程：${session.agenda}`, '');
  if (session.historyLog.length) {
    lines.push('**会议记录要点**');
    for (const row of session.historyLog.slice(-24)) {
      const tag = row.addressed ? '（点名提问）' : '';
      lines.push(`- ${row.text}${tag}`);
    }
    lines.push('');
  } else {
    lines.push('本次会议期间未记录到可整理的对白内容。', '');
  }
  if (session.cuesHistory.length) {
    lines.push('**会议回应与行动参考**');
    for (const cue of session.cuesHistory.slice(-8)) {
      lines.push(`- ${cue.question ? `问：${cue.question} → ` : ''}${cue.answer}`);
    }
    lines.push('');
  }
  if (session.sharedLinks.length) {
    lines.push('**提及或分享的链接**');
    for (const link of session.sharedLinks) {
      lines.push(`- ${link.title ? `${link.title}：` : ''}${link.url}`);
    }
  }
  return lines.join('\n').trim();
}

function createExternalMeetingManager({
  getState,
  saveState,
  prepareMessages,
  acceptChat,
  stopChat,
  inputArbiter,
  speechProvider,
  readTtsProfile,
  clipboard,
  sendFeishuLink,
  runLiveDemo,
  audioFactory = () => new HardwareAudio(),
  spawnBridge = spawn,
  helperPath = resolveAudioBridgePath(),
  onChanged = () => {}
} = {}) {
  const events = new EventEmitter();
  const activeBridgeChildren = new Set();
  let session = null;
  let closed = false;
  let lastError = null;
  let turnSeq = 0;

  function snapshot() {
    return {
      active: Boolean(session),
      phase: session ? session.phase : 'idle',
      botId: session?.botId || null,
      botName: session?.botName || null,
      mode: session?.mode || 'copilot',
      target: session?.target ? { ...session.target } : null,
      outputDeviceUid: session?.outputDeviceUid || null,
      asrBackend: session?.asrBackend || null,
      transcripts: session ? session.transcripts.slice(-MAX_TRANSCRIPTS).map(t => ({ ...t })) : [],
      latestCue: session?.latestCue ? { ...session.latestCue, links: [...(session.latestCue.links || [])] } : null,
      sharedLinks: session ? session.sharedLinks.slice(-MAX_LINKS).map(l => ({ ...l })) : [],
      demoActive: Boolean(session?.demoAbort && !session.demoAbort.signal.aborted),
      primerTokens: session?.primerTokens || 0,
      lastError
    };
  }

  function notify() {
    const snap = snapshot();
    events.emit('changed', snap);
    try { onChanged(snap); } catch (_) {}
  }

  function localBots() {
    const bots = getState?.()?.bots;
    if (!Array.isArray(bots)) return [];
    return bots
      .filter(b => b && typeof b.id === 'string' && !['node', 'remote'].includes(b.executionLocation) && !b.nodeHostId)
      .map(b => ({ id: b.id, name: String(b.name || b.id).slice(0, 60), avatar: b.avatar || 'orbit' }));
  }

  function killBridgeChild(child) {
    if (!child || child.killed) return;
    try { child.kill('SIGTERM'); } catch (_) {}
    const forceTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
    }, 300);
    forceTimer.unref?.();
  }

  function runBridgeOnce(payload, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      let stdout = '', stderr = '', settled = false;
      let child;
      try {
        child = spawnBridge(helperPath, [JSON.stringify(payload)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      } catch (error) {
        reject(fail('MEETING_BRIDGE_UNAVAILABLE', error.message));
        return;
      }
      activeBridgeChildren.add(child);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        activeBridgeChildren.delete(child);
        killBridgeChild(child);
        reject(fail('MEETING_BRIDGE_TIMEOUT', '音频设备枚举超时'));
      }, timeoutMs);
      timer.unref?.();
      child.stdout?.on('data', chunk => { stdout += chunk.toString('utf8'); });
      child.stderr?.on('data', chunk => { stderr += chunk.toString('utf8'); });
      child.once('error', err => {
        activeBridgeChildren.delete(child);
        if (settled) return;
        settled = true; clearTimeout(timer);
        reject(fail('MEETING_BRIDGE_UNAVAILABLE', err.message));
      });
      child.once('close', code => {
        activeBridgeChildren.delete(child);
        if (settled) return;
        settled = true; clearTimeout(timer);
        try {
          const parsed = JSON.parse(stdout.trim() || '{}');
          if (code !== 0 || parsed.ok === false) {
            reject(fail('MEETING_BRIDGE_FAILED', parsed.error || stderr.trim() || '音频桥接组件调用失败'));
          } else resolve(parsed);
        } catch (_) {
          reject(fail('MEETING_BRIDGE_INVALID', '音频桥接组件返回格式无效'));
        }
      });
    });
  }

  async function listTargets() {
    if (closed) throw fail('MEETING_CLOSED', '外部会议服务已关闭');
    const info = await runBridgeOnce({ mode: 'list' });
    return {
      ok: true,
      apps: Array.isArray(info.apps) ? info.apps : [],
      outputDevices: Array.isArray(info.outputDevices) ? info.outputDevices : [],
      screenPermission: info.screenPermission === true,
      speechPermission: info.speechPermission || 'unknown',
      bots: localBots(),
      session: snapshot()
    };
  }

  function triggerBargeIn(reason = 'barge-in') {
    if (!session) return false;
    let interrupted = false;
    if (session.turnAbort && !session.turnAbort.signal.aborted) {
      session.turnAbort.abort(reason);
      interrupted = true;
    }
    if (session.activeStreamId && typeof stopChat === 'function') {
      const sid = session.activeStreamId;
      session.activeStreamId = null;
      Promise.resolve(stopChat(sid)).catch(() => {});
      interrupted = true;
    }
    if (session.demoAbort && !session.demoAbort.signal.aborted) {
      session.demoAbort.abort(reason);
      interrupted = true;
    }
    if (interrupted && session.phase !== 'stopping') {
      session.phase = 'listening';
      notify();
    }
    return interrupted;
  }

  function recordLinksFrom(text) {
    if (!session) return [];
    const urls = extractUrls(text);
    for (const url of urls) {
      if (!session.sharedLinks.some(item => item.url === url)) {
        session.sharedLinks.push({ url, title: session.botName || '参考链接', at: Date.now() });
        if (session.sharedLinks.length > MAX_LINKS) session.sharedLinks.shift();
      }
    }
    return urls;
  }

  async function runMeetingTurn({ prompt, spoken = false }) {
    if (!session || session.phase === 'stopping') return null;
    const currentSession = session;
    if (currentSession.turnAbort && !currentSession.turnAbort.signal.aborted) {
      currentSession.turnAbort.abort('superseded');
    }
    const abort = new AbortController();
    currentSession.turnAbort = abort;
    let arbiterHandle = null;
    if (spoken && inputArbiter && typeof inputArbiter.reserve === 'function') {
      try {
        arbiterHandle = inputArbiter.reserve({
          botId: currentSession.botId,
          endpointId: 'external-meeting:' + currentSession.target.pid,
          ownerId: currentSession.id
        });
      } catch (error) {
        if (currentSession.turnAbort === abort) currentSession.turnAbort = null;
        lastError = error.code || error.message;
        notify();
        return null;
      }
    }
    const state = getState?.();
    const bot = Array.isArray(state?.bots) ? state.bots.find(b => b && b.id === currentSession.botId) : null;
    if (!bot) {
      if (arbiterHandle) { try { inputArbiter.release(arbiterHandle, { executor: 'confirmed', hostQueues: 'confirmed', endpoint: 'host-drained' }); } catch (_) {} }
      throw fail('MEETING_BOT_NOT_FOUND', '所选参会 Bot 已不存在');
    }

    currentSession.phase = 'thinking';
    notify();

    const streamId = `meeting_${currentSession.id}_${++turnSeq}`;
    currentSession.activeStreamId = streamId;
    const recentLines = currentSession.transcripts.slice(-12).map(t => `- ${t.text}`).join('\n') || '（暂无语音记录）';
    const roleGuidance = spoken
      ? '你正在真实会议中语音回答，请用自然口语在45字以内直接给出核心答案；严禁出现工程或AI括号备注词。'
      : '你是参会实时提词助手，请结合项目资料用1-3句给出准确答复；如有可直接分享的链接请完整保留URL。';
    const systemNotice = `[会议背景底稿]\n${currentSession.primer}\n\n[最近会议对话]\n${recentLines}\n\n[现场指令]\n${roleGuidance}`;

    let messages = [{ role: 'system', content: systemNotice }, { role: 'user', content: prompt }];
    if (typeof prepareMessages === 'function') {
      try {
        const prepared = prepareMessages(bot);
        const baseMsgs = Array.isArray(prepared) ? prepared : prepared?.messages;
        if (Array.isArray(baseMsgs) && baseMsgs.length) {
          messages = [...baseMsgs.filter(m => m && m.role === 'system').slice(0, 2), { role: 'system', content: systemNotice }, { role: 'user', content: prompt }];
        }
      } catch (_) {}
    }

    let deltaText = '';
    let receiptCompletion = null;
    const eventSink = {
      sender: {
        isDestroyed: () => closed || abort.signal.aborted || session !== currentSession,
        send(channel, payload) {
          if (payload?.streamId && payload.streamId !== streamId) return;
          if (channel === 'llm:delta' && typeof payload?.text === 'string') deltaText += payload.text;
          if (channel === 'llm:done' && typeof payload?.text === 'string' && !deltaText) deltaText = payload.text;
        }
      }
    };

    try {
      const guard = () => {
        if (closed || abort.signal.aborted || session !== currentSession) throw abortError();
      };
      const accepted = await acceptChat(
        eventSink,
        { botId: currentSession.botId, streamId, requestId: streamId, taskRoute: 'conversation', messages },
        guard,
        receipt => { if (receipt?.completion) receiptCompletion = receipt.completion; }
      );
      if (abort.signal.aborted || session !== currentSession) throw abortError();
      if (accepted?.ok === false) throw fail(accepted.code || 'MEETING_TURN_REJECTED', accepted.message || '会议回答未能启动');

      if (receiptCompletion) await receiptCompletion;
      if (abort.signal.aborted || session !== currentSession) throw abortError();

      let replyText = String(accepted?.text || deltaText || '').trim();
      if (!replyText) {
        const latestBot = getState?.()?.bots?.find(b => b && b.id === currentSession.botId);
        const msg = (latestBot?.messages || []).find(m => m && m.runId === streamId && m.role === 'bot');
        if (msg?.text) replyText = String(msg.text).trim();
      }
      if (!replyText) return null;

      const links = recordLinksFrom(replyText);
      const cue = { question: prompt, answer: replyText, links, at: Date.now() };
      currentSession.latestCue = cue;
      currentSession.cuesHistory.push(cue);
      if (currentSession.cuesHistory.length > 30) currentSession.cuesHistory.shift();

      if (spoken && currentSession.mode === 'participant' && speechProvider && typeof speechProvider.playToDevice === 'function') {
        currentSession.phase = 'speaking';
        notify();
        await speechProvider.playToDevice(replyText, {
          voice: currentSession.voice,
          deviceUid: currentSession.outputDeviceUid,
          signal: abort.signal,
          readTtsProfile
        });
      }
      return cue;
    } catch (error) {
      if (error?.code !== 'ABORT_ERR' && error?.name !== 'AbortError') {
        lastError = error?.code || error?.message || 'MEETING_TURN_FAILED';
      }
      return null;
    } finally {
      if (currentSession.activeStreamId === streamId) currentSession.activeStreamId = null;
      if (currentSession.turnAbort === abort) currentSession.turnAbort = null;
      if (arbiterHandle) {
        try {
          inputArbiter.release(arbiterHandle, { executor: 'confirmed', hostQueues: 'confirmed', endpoint: 'host-drained' });
        } catch (_) {
          try { inputArbiter.markBlocked(arbiterHandle, 'MEETING_ARBITER_RELEASE_FAILED'); } catch (_) {}
        }
      }
      if (session === currentSession && currentSession.phase !== 'stopping') {
        currentSession.phase = currentSession.demoAbort && !currentSession.demoAbort.signal.aborted ? 'demoing' : 'listening';
        notify();
      }
    }
  }

  function handleUtterance({ text, addressed = false, wakeName = null }) {
    if (!session || session.phase === 'stopping') return;
    const raw = String(text || '').trim();
    if (!raw) return;

    const control = classifyVoiceControl({ text: raw, final: true });
    if (STOP_PHRASE_RE.test(raw) || control.kind === 'cancel_switch') {
      if (session.phase === 'speaking' || session.phase === 'demoing' || session.phase === 'thinking') {
        stopTakeover();
        return;
      }
    }

    const matched = addressed ? { cleanText: raw, addressed: true, wakeName } : matchMeetingWakePrefix(raw, session.wakeNames);
    const cleanText = matched.cleanText || (matched.addressed && matched.wakeName ? matched.wakeName : raw);
    const entry = {
      id: 'utt_' + crypto.randomUUID().slice(0, 8),
      ts: Date.now(),
      text: cleanText,
      addressed: matched.addressed
    };
    session.transcripts.push(entry);
    if (session.transcripts.length > MAX_TRANSCRIPTS) session.transcripts.shift();
    session.historyLog.push(entry);
    if (session.historyLog.length > MAX_HISTORY_LOG) session.historyLog.shift();
    notify();

    if (session.mode === 'participant' && matched.addressed) {
      void runMeetingTurn({ prompt: cleanText, spoken: true });
    } else if (session.mode === 'copilot' && QUESTION_RE.test(cleanText) && session.phase === 'listening') {
      void runMeetingTurn({ prompt: cleanText, spoken: false });
    }
  }

  async function start(input = {}) {
    if (closed) throw fail('MEETING_CLOSED', '外部会议服务已关闭');
    if (session) throw fail('MEETING_SESSION_BUSY', '已有进行中的参会会话');
    const { botId, target, mode = 'copilot', outputDeviceUid = null, allowDefaultSpeaker = false, agenda = '', wakeWords = [], voice = 'Vivian' } = input || {};
    if (!['copilot', 'participant'].includes(mode)) throw fail('MEETING_MODE_INVALID', '无效的参会模式');
    const bot = Array.isArray(getState?.()?.bots) ? getState().bots.find(b => b && b.id === botId) : null;
    if (!bot || ['node', 'remote'].includes(bot.executionLocation) || bHasNodeHost(bot)) {
      throw fail('MEETING_BOT_UNAVAILABLE', '请选择有效的本机 Bot 参会');
    }
    if (!target || !Number.isSafeInteger(target.pid) || target.pid <= 0 || typeof target.bundleId !== 'string' || !target.bundleId.trim()) {
      throw fail('MEETING_TARGET_INVALID', '请选择需要监听的会议应用窗口');
    }
    if (mode === 'participant' && !outputDeviceUid && !allowDefaultSpeaker) {
      throw fail('MEETING_OUTPUT_DEVICE_REQUIRED', '点名开麦模式需要选择虚拟麦克风输出设备');
    }

    const { primer, tokens: primerTokens } = buildMeetingPrimer(bot, agenda);
    const wakeNames = sanitizeWakeNames(bot, wakeWords);
    const currentSession = {
      id: 'mtg_' + crypto.randomUUID().slice(0, 12),
      botId: bot.id,
      botName: String(bot.name || bot.id).slice(0, 60),
      mode,
      target: { pid: target.pid, bundleId: target.bundleId, launchDate: Number(target.launchDate || 0), name: String(target.name || target.bundleId).slice(0, 80) },
      outputDeviceUid: outputDeviceUid || null,
      allowDefaultSpeaker: allowDefaultSpeaker === true,
      agenda: String(agenda || '').trim().slice(0, 500),
      voice: ['Vivian', 'Ryan'].includes(voice) ? voice : 'Vivian',
      wakeNames,
      primer,
      primerTokens,
      asrBackend: 'sherpa',
      phase: 'listening',
      transcripts: [],
      historyLog: [],
      cuesHistory: [],
      sharedLinks: [],
      latestCue: null,
      audio: null,
      bridge: null,
      endpoint: null,
      turnAbort: null,
      demoAbort: null,
      activeStreamId: null,
      stoppedByHost: false
    };

    lastError = null;
    let audio = null;
    try {
      audio = audioFactory();
      audio.on('vad', event => {
        if (session === currentSession && event?.speaking && (currentSession.phase === 'speaking' || currentSession.phase === 'demoing')) {
          triggerBargeIn('vad-barge-in');
        }
      });
      audio.on('transcript', event => {
        if (session === currentSession && event?.text) {
          handleUtterance({ text: event.text, addressed: event.addressed === true, wakeName: event.wakeName || null });
        }
      });
      audio.on('error', () => {});
      audio.setSession({
        sessionId: currentSession.id,
        revision: 1,
        wakeNames,
        inputMode: 'meeting-passive',
        sampleRate: 16000,
        frameDurationMs: 60
      });
      await audio.start();
      currentSession.audio = audio;
    } catch (_) {
      try { await audio?.close(); } catch (_) {}
      currentSession.audio = null;
      currentSession.asrBackend = 'apple-speech';
      currentSession.endpoint = new EnergyEndpoint();
      currentSession.endpoint.arm();
    }

    const captureReq = {
      mode: 'capture',
      pid: currentSession.target.pid,
      bundleId: currentSession.target.bundleId,
      launchDate: currentSession.target.launchDate || undefined,
      nativeTranscribe: currentSession.asrBackend === 'apple-speech',
      locale: 'zh-CN'
    };

    let bridgeChild;
    try {
      bridgeChild = spawnBridge(helperPath, [JSON.stringify(captureReq)], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      try { await currentSession.audio?.close(); } catch (_) {}
      throw fail('MEETING_BRIDGE_UNAVAILABLE', error.message);
    }

    currentSession.bridge = bridgeChild;
    session = currentSession;

    let stdoutBuf = '';
    let latestApplePartial = '';
    let appleWasActive = false;
    let loudFrameRun = 0;

    bridgeChild.stdout?.on('data', chunk => {
      if (session !== currentSession || currentSession.stoppedByHost) return;
      stdoutBuf += chunk.toString('utf8');
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let evt;
        try { evt = JSON.parse(line); } catch (_) { continue; }
        if (evt.type === 'pcm' && typeof evt.b64 === 'string') {
          const pcm = Buffer.from(evt.b64, 'base64');
          try {
            if (pcm.length === 1920) {
              const rmsVal = Number(evt.rms) || 0;
              loudFrameRun = rmsVal >= 0.025 ? loudFrameRun + 1 : 0;
              if (loudFrameRun >= 2 && (currentSession.phase === 'speaking' || currentSession.phase === 'demoing')) {
                triggerBargeIn('rms-barge-in');
              }
              if (currentSession.endpoint) {
                const samples = new Float32Array(960);
                for (let i = 0; i < 960; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
                const prevActive = appleWasActive;
                const endpointResult = currentSession.endpoint.accept(samples, { neuralSpeech: false });
                const isSpeakingNow = currentSession.endpoint.state === 'starting' || currentSession.endpoint.state === 'speech';
                appleWasActive = isSpeakingNow;
                if (!prevActive && isSpeakingNow && (currentSession.phase === 'speaking' || currentSession.phase === 'demoing')) {
                  triggerBargeIn('rms-barge-in');
                }
                if (endpointResult && latestApplePartial) {
                  const committed = latestApplePartial;
                  latestApplePartial = '';
                  handleUtterance({ text: committed });
                }
                samples.fill(0);
              }
              if (currentSession.audio) {
                currentSession.audio.streamPcmFrame(pcm);
              }
            }
          } finally {
            pcm.fill(0);
          }
        } else if (evt.type === 'apple-transcript' && typeof evt.text === 'string') {
          if (evt.isFinal) {
            latestApplePartial = '';
            handleUtterance({ text: evt.text });
          } else {
            latestApplePartial = evt.text;
          }
        } else if (evt.type === 'error') {
          lastError = evt.message || evt.code || 'MEETING_CAPTURE_ERROR';
          notify();
        }
      }
    });

    bridgeChild.once('close', () => {
      if (session === currentSession && !currentSession.stoppedByHost) {
        void stop({ writeRecap: true }).catch(() => {});
      }
    });

    notify();
    return snapshot();
  }

  function bHasNodeHost(bot) {
    return Boolean(bot && bot.nodeHostId);
  }

  async function setMode(mode, outputDeviceUid = null) {
    if (!session) throw fail('MEETING_NO_SESSION', '当前没有进行中的参会会话');
    if (!['copilot', 'participant'].includes(mode)) throw fail('MEETING_MODE_INVALID', '无效的参会模式');
    if (mode === 'participant' && !outputDeviceUid && !session.outputDeviceUid && !session.allowDefaultSpeaker) {
      throw fail('MEETING_OUTPUT_DEVICE_REQUIRED', '切换到点名开麦需要选择虚拟麦克风设备');
    }
    session.mode = mode;
    if (outputDeviceUid) session.outputDeviceUid = outputDeviceUid;
    notify();
    return snapshot();
  }

  async function askCue(prompt) {
    if (!session) throw fail('MEETING_NO_SESSION', '当前没有进行中的参会会话');
    const text = typeof prompt === 'string' && prompt.trim()
      ? prompt.trim().slice(0, 1000)
      : (session.transcripts.at(-1)?.text || '请结合项目背景梳理刚才讨论的关键问题并给出回答提词。');
    const cue = await runMeetingTurn({ prompt: text, spoken: false });
    return { ok: true, cue, session: snapshot() };
  }

  function shareLink({ url, title = '', channel = 'clipboard' } = {}) {
    if (typeof url !== 'string') throw fail('MEETING_LINK_INVALID', '链接格式无效');
    let parsed;
    try { parsed = new URL(url.trim()); } catch (_) { throw fail('MEETING_LINK_INVALID', '链接格式无效'); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw fail('MEETING_LINK_INVALID', '仅支持 http/https 链接');
    const cleanUrl = parsed.toString();
    const label = String(title || '').trim().slice(0, 120);
    const formatted = label ? `${label}：${cleanUrl}` : cleanUrl;
    if (session && !session.sharedLinks.some(item => item.url === cleanUrl)) {
      session.sharedLinks.push({ url: cleanUrl, title: label || '已分享链接', at: Date.now() });
      if (session.sharedLinks.length > MAX_LINKS) session.sharedLinks.shift();
      notify();
    }
    if (clipboard && typeof clipboard.writeText === 'function') {
      clipboard.writeText(formatted);
    }
    if (channel === 'feishu' && typeof sendFeishuLink === 'function') {
      return Promise.resolve(sendFeishuLink({ botId: session?.botId || null, title: label, url: cleanUrl, text: formatted }));
    }
    return Promise.resolve({ ok: true, channel: 'clipboard', text: formatted });
  }

  async function narrateLiveStep(text, { signal, voice } = {}) {
    if (!session || session.phase === 'stopping') return { ok: false, skipped: true };
    if (!speechProvider || typeof speechProvider.playToDevice !== 'function') return { ok: false, skipped: true };
    const effectiveSignal = session.demoAbort
      ? (signal ? AbortSignal.any([signal, session.demoAbort.signal]) : session.demoAbort.signal)
      : signal;
    return speechProvider.playToDevice(text, {
      voice: ['Vivian', 'Ryan'].includes(voice) ? voice : session.voice,
      deviceUid: session.outputDeviceUid,
      signal: effectiveSignal,
      readTtsProfile
    });
  }

  async function startLiveDemo(options = {}) {
    if (!session) throw fail('MEETING_NO_SESSION', '当前没有进行中的参会会话');
    if (typeof runLiveDemo !== 'function') throw fail('MEETING_DEMO_UNAVAILABLE', '当前宿主未配置现场演示服务');
    if (session.demoAbort && !session.demoAbort.signal.aborted) throw fail('MEETING_DEMO_BUSY', '已有现场演示正在进行');
    const abort = new AbortController();
    session.demoAbort = abort;
    session.phase = 'demoing';
    notify();
    try {
      return await runLiveDemo({ ...options, botId: session.botId, signal: abort.signal });
    } finally {
      if (session?.demoAbort === abort) session.demoAbort = null;
      if (session && session.phase !== 'stopping') {
        session.phase = 'listening';
        notify();
      }
    }
  }

  function stopTakeover() {
    if (!session) return { ok: true, interrupted: false };
    const interrupted = triggerBargeIn('user-stop-takeover');
    return { ok: true, interrupted, session: snapshot() };
  }

  async function stop({ writeRecap = true } = {}) {
    if (!session) return { ok: true, session: snapshot() };
    const currentSession = session;
    currentSession.stoppedByHost = true;
    currentSession.phase = 'stopping';
    notify();

    triggerBargeIn('session-stop');

    if (currentSession.bridge) {
      const child = currentSession.bridge;
      currentSession.bridge = null;
      await new Promise(resolve => {
        if (child.exitCode !== null) return resolve();
        let killTimer;
        const done = () => { clearTimeout(killTimer); resolve(); };
        child.once('close', done);
        try { child.stdin?.write('stop\n'); child.stdin?.end(); } catch (_) {}
        killTimer = setTimeout(() => {
          try { if (child.exitCode === null) child.kill('SIGTERM'); } catch (_) {}
          setTimeout(() => { try { if (child.exitCode === null) child.kill('SIGKILL'); } catch (_) {} done(); }, 300).unref?.();
        }, 800);
        killTimer.unref?.();
      });
    }
    if (currentSession.audio) {
      try { await currentSession.audio.close(); } catch (_) {}
      currentSession.audio = null;
    }

    let recapSaved = false;
    if (writeRecap && typeof getState === 'function' && typeof saveState === 'function') {
      try {
        const state = getState();
        const recapText = formatMeetingRecap(currentSession);
        if (state && Array.isArray(state.bots) && state.bots.some(b => b && b.id === currentSession.botId)) {
          const msg = {
            id: 'msg_' + crypto.randomUUID(),
            role: 'bot',
            text: recapText,
            ts: Date.now(),
            kind: 'meeting-recap'
          };
          const next = {
            ...state,
            bots: state.bots.map(b => b && b.id === currentSession.botId
              ? { ...b, messages: [...(b.messages || []), msg] }
              : b)
          };
          const saved = await saveState(next);
          recapSaved = saved?.ok !== false;
        }
      } catch (_) {}
    }

    if (session === currentSession) session = null;
    notify();
    return { ok: true, recapSaved, session: snapshot() };
  }

  async function close() {
    closed = true;
    for (const child of activeBridgeChildren) {
      killBridgeChild(child);
    }
    activeBridgeChildren.clear();
    if (session) await stop({ writeRecap: true });
    events.removeAllListeners();
  }

  return Object.assign(events, {
    snapshot,
    listTargets,
    start,
    setMode,
    askCue,
    shareLink,
    startLiveDemo,
    narrateLiveStep,
    stopTakeover,
    stop,
    close,
    handleUtterance
  });
}

module.exports = {
  createExternalMeetingManager,
  buildMeetingPrimer,
  matchMeetingWakePrefix,
  extractUrls,
  sanitizeWakeNames,
  formatMeetingRecap
};
