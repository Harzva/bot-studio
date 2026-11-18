'use strict';

const { WebSocketServer } = require('ws');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { VOICE_MODEL, DEFAULT_VOICE, ARK_ENDPOINT, ARK_CHAT_MODEL, readArkKey, callConfiguredLlm } = require('./seeduplex-voice');

function synthesizeToneSpeechPcm24k(text) {
  const charCount = Math.max(4, Math.min(40, [...String(text || '').replace(/\s+/g, '')].length));
  const ms = Math.min(2600, Math.max(480, charCount * 95));
  const totalSamples = Math.round((24000 * ms) / 1000);
  const buf = Buffer.alloc(totalSamples * 2);
  const segSamples = Math.max(1800, Math.round(totalSamples / Math.min(charCount, 10)));
  for (let i = 0; i < totalSamples; i++) {
    const segIdx = Math.floor(i / segSamples);
    const localPos = (i % segSamples) / segSamples;
    const baseFreq = 220 + ((segIdx * 37) % 130);
    const env = Math.sin(Math.PI * Math.min(1, localPos)) * 0.28;
    const wave = 0.65 * Math.sin(2 * Math.PI * baseFreq * (i / 24000))
      + 0.35 * Math.sin(2 * Math.PI * (baseFreq * 2) * (i / 24000));
    const sample = Math.max(-32767, Math.min(32767, Math.round(wave * env * 32767)));
    buf.writeInt16LE(sample, i * 2);
  }
  return buf;
}

async function synthesizeAudiblePcm24k(text) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3200);
    const res = await fetch('http://127.0.0.1:18794/v1/audio/speech', {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'mlx-community/Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit',
        voice: 'Vivian',
        input: String(text || ''),
        response_format: 'pcm'
      })
    });
    clearTimeout(timer);
    if (res.ok) {
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      if (buf.length >= 2400) return buf;
    }
  } catch (_) {}
  return synthesizeToneSpeechPcm24k(text);
}

async function generateInterviewReplyWithArk({ instructions, history, userText, arkKeyFile, userDataDir }) {
  const messages = [
    { role: 'system', content: instructions || '你是一个实时语音访谈助手，每次只追问一个具体问题，30~70字，自然口语。' },
    ...history.slice(-10),
    { role: 'user', content: userText }
  ];
  const secret = await readArkKey({ keyFile: arkKeyFile, userDataDir });
  if (secret) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(ARK_ENDPOINT, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + secret
        },
        body: JSON.stringify({
          model: ARK_CHAT_MODEL,
          messages,
          temperature: 0.35,
          max_tokens: 180
        })
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        const text = data?.choices?.[0]?.message?.content?.trim();
        if (text) return text;
      }
    } catch (_) {}
  }
  const llmRes = await callConfiguredLlm(messages, {
    userDataDir: userDataDir || undefined,
    maxTokens: 180,
    temperature: 0.35,
    timeoutMs: 6000
  });
  if (llmRes?.text) return llmRes.text;
  return `明白，你刚才提到的「${String(userText || '').slice(0, 22)}」，具体是在哪一步最耽误事呀？`;
}

function pcm16Rms(buf) {
  if (!buf || buf.length < 2) return 0;
  const count = Math.floor(buf.length / 2);
  let sumSq = 0;
  for (let i = 0; i < count; i++) {
    const v = buf.readInt16LE(i * 2) / 32768;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / Math.max(1, count));
}

async function startSeeduplexMockUpstream({
  host = '127.0.0.1',
  port = 0,
  transcriber = null,
  replyGenerator = null,
  arkKeyFile = '',
  userDataDir = '',
  synthesizePcm = null
} = {}) {
  const wss = new WebSocketServer({ host, port });
  await once(wss, 'listening');

  wss.on('connection', (ws, req) => {
    const apiKey = String(req.headers['x-api-key'] || '').trim();
    if (!apiKey) {
      ws.close(1008, 'Missing X-Api-Key');
      return;
    }

    let instructions = '';
    let muted = false;
    let closed = false;
    let activeStream = null;
    let voicedCount = 0;
    let quietCount = 0;
    let capturedChunks = [];
    let turnSeq = 0;
    const history = [];

    const sendEv = ev => {
      if (!closed && ws.readyState === 1) {
        ws.send(JSON.stringify({ event_id: randomUUID(), ...ev }));
      }
    };

    const cancelActive = () => {
      if (activeStream && !activeStream.canceled) {
        activeStream.canceled = true;
        clearInterval(activeStream.timer);
        activeStream = null;
        sendEv({ type: 'response.canceled' });
      }
    };

    const streamAssistantTurn = async text => {
      cancelActive();
      const itemId = `mock-a-${++turnSeq}`;
      const streamState = { canceled: false, timer: null };
      activeStream = streamState;

      const chars = [...String(text || '')];
      for (let i = 0; i < chars.length; i += 6) {
        if (streamState.canceled || closed) return;
        sendEv({ type: 'response.output_text.delta', item_id: itemId, delta: chars.slice(i, i + 6).join('') });
      }
      sendEv({ type: 'response.output_text.done', item_id: itemId, text });
      sendEv({ type: 'response.output_audio.started', item_id: itemId });

      const pcmBuf = typeof synthesizePcm === 'function'
        ? await synthesizePcm(text)
        : await synthesizeAudiblePcm24k(text);
      if (streamState.canceled || closed) return;

      let offset = 0;
      const chunkBytes = 1920;
      await new Promise(resolve => {
        streamState.timer = setInterval(() => {
          if (streamState.canceled || closed) {
            clearInterval(streamState.timer);
            resolve();
            return;
          }
          if (offset >= pcmBuf.length) {
            clearInterval(streamState.timer);
            activeStream = null;
            sendEv({ type: 'response.output_audio.done', item_id: itemId });
            sendEv({ type: 'response.done', usage: { input_tokens: 18, output_tokens: chars.length } });
            resolve();
            return;
          }
          const slice = pcmBuf.subarray(offset, Math.min(pcmBuf.length, offset + chunkBytes));
          offset += chunkBytes;
          sendEv({ type: 'response.output_audio.delta', item_id: itemId, delta: slice.toString('base64') });
        }, 35);
      });
    };

    const finishUserUtterance = async pcmBuffer => {
      const itemId = `mock-u-${++turnSeq}`;
      sendEv({ type: 'conversation.item.input_audio_transcription.started', item_id: itemId });

      let userText = '';
      if (typeof transcriber === 'function') {
        try {
          userText = String(await transcriber(pcmBuffer, { turnSeq }) || '').trim();
        } catch (_) {}
      }
      if (!userText) {
        userText = turnSeq <= 2
          ? '我们每周要和客户开需求对齐会，整理纪要经常漏掉客户原话和待确认项。'
          : '最希望挂断之后自动整理好纪要，原话和待确认问题分栏列出来。';
      }

      const half = Math.max(1, Math.floor([...userText].length / 2));
      sendEv({ type: 'conversation.item.input_audio_transcription.delta', item_id: itemId, delta: [...userText].slice(0, half).join('') });
      sendEv({ type: 'conversation.item.input_audio_transcription.delta', item_id: itemId, delta: userText });
      sendEv({ type: 'conversation.item.input_audio_transcription.completed', item_id: itemId, transcript: userText });

      history.push({ role: 'user', content: userText });
      const reply = typeof replyGenerator === 'function'
        ? await replyGenerator({ instructions, history: history.slice(), userText })
        : await generateInterviewReplyWithArk({ instructions, history: history.slice(0, -1), userText, arkKeyFile, userDataDir });
      history.push({ role: 'assistant', content: reply });
      await streamAssistantTurn(reply);
    };

    ws.on('message', async raw => {
      let ev;
      try {
        ev = JSON.parse(raw.toString());
      } catch (_) {
        return;
      }

      if (ev.type === 'session.create') {
        const sess = ev.session || {};
        if (sess.model !== VOICE_MODEL) {
          sendEv({ type: 'error', event_id: ev.event_id, error: { code: 'INVALID_MODEL', message: 'Expected model ' + VOICE_MODEL } });
          return;
        }
        if (sess.audio?.output?.voice !== DEFAULT_VOICE) {
          sendEv({ type: 'error', event_id: ev.event_id, error: { code: 'INVALID_VOICE', message: 'Expected voice ' + DEFAULT_VOICE } });
          return;
        }
        instructions = String(sess.instructions || '');
        sendEv({ type: 'session.created', session: { id: 'mock-seeduplex-' + randomUUID() } });
        return;
      }

      if (ev.type === 'session.update') {
        if (ev.session?.instructions) instructions = String(ev.session.instructions);
        sendEv({ type: 'session.updated' });
        return;
      }

      if (ev.type === 'speech_text_buffer.commit') {
        const text = String(ev.text || '').trim();
        if (text) {
          history.push({ role: 'assistant', content: text });
          await streamAssistantTurn(text);
        }
        return;
      }

      if (ev.type === 'response.cancel') {
        cancelActive();
        return;
      }

      if (ev.type === 'input_audio_mute.commit') {
        muted = true;
        voicedCount = 0;
        quietCount = 0;
        capturedChunks = [];
        return;
      }

      if (ev.type === 'input_audio_unmute.commit') {
        muted = false;
        return;
      }

      if (ev.type === 'input_audio_buffer.append') {
        if (muted) return;
        const pcm = Buffer.from(String(ev.audio || ''), 'base64');
        const rms = pcm16Rms(pcm);
        if (rms >= 0.025) {
          voicedCount += 1;
          quietCount = 0;
          capturedChunks.push(pcm);
          if (voicedCount === 3 && activeStream) {
            cancelActive();
          }
        } else if (voicedCount >= 6) {
          quietCount += 1;
          capturedChunks.push(pcm);
          if (quietCount >= 14) {
            const merged = Buffer.concat(capturedChunks);
            voicedCount = 0;
            quietCount = 0;
            capturedChunks = [];
            finishUserUtterance(merged).catch(() => {});
          }
        }
        return;
      }

      if (ev.type === 'session.close') {
        cancelActive();
        closed = true;
        sendEv({ type: 'session.closed' });
        setTimeout(() => { try { ws.close(1000); } catch (_) {} }, 50);
      }
    });

    ws.on('close', () => {
      closed = true;
      if (activeStream) clearInterval(activeStream.timer);
    });
  });

  const addr = wss.address();
  return {
    url: `ws://${host}:${addr.port}`,
    port: addr.port,
    close: async () => {
      for (const client of wss.clients) {
        try { client.terminate(); } catch (_) {}
      }
      await new Promise(resolve => wss.close(resolve));
    }
  };
}

module.exports = {
  synthesizeToneSpeechPcm24k,
  synthesizeAudiblePcm24k,
  startSeeduplexMockUpstream
};
