(() => {
  const $ = id => document.getElementById(id);

  function arrayBufferToBase64(buf) {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode(...bytes.subarray(i, i + step));
    }
    return btoa(binary);
  }

  function base64ToArrayBuffer(b64) {
    const raw = atob(b64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes.buffer;
  }

  class BotStudioRealtimeVoice {
    constructor({ workletPath = 'seeduplex-voice-audio.js', onEnd } = {}) {
      this.workletPath = workletPath;
      this.onEnd = onEnd || (() => {});
      this.nodes = new Set();
      this.active = false;
      this.muted = false;
      this.run = 0;
      this.bargeFrames = 0;
      this.localInterrupt = false;
      this.lastStreamTracks = [];
      this.transportMode = null;
      this.transcripts = [];
      this._offIpc = null;
      this._scriptProc = null;
      this.bindUi();
    }

    bindUi() {
      const dialog = $('voice-dialog');
      if (!dialog) return;
      if ($('voice-hangup')) $('voice-hangup').onclick = () => { if (this.active) this.hangup(); else dialog.close?.(); };
      if ($('voice-mute')) $('voice-mute').onclick = () => this.toggleMute();
      if ($('voice-interrupt')) $('voice-interrupt').onclick = () => this.simulateBargeIn();
      if ($('voice-bot-select')) {
        $('voice-bot-select').onchange = async e => {
          const nextBotId = e.target?.value || '';
          if (!nextBotId) return;
          if (this.active && this.connected) {
            await this.switchBot(nextBotId);
          } else {
            this.botId = nextBotId;
          }
        };
      }
      dialog.addEventListener?.('cancel', e => { e.preventDefault?.(); this.hangup(); });
      window.addEventListener?.('pagehide', () => this.hangup());
    }

    status(text, state) {
      if ($('voice-status')) $('voice-status').textContent = text;
      if (state) {
        this.state = state;
        $('voice-dialog')?.setAttribute?.('data-state', state);
      }
      const titles = {
        connecting: '正在接通',
        listening: '我在听',
        thinking: '想一想',
        speaking: '说给你听',
        muted: '已静音',
        saving: '正在整理纪要',
        ended: '通话已结束',
        error: this.connected ? '通话已中断' : '暂时没接通'
      };
      if (titles[state] && $('voice-title')) $('voice-title').textContent = titles[state];
    }

    updateUpstreamBadge(upstreamMode, customNotice = '') {
      const badge = $('voice-upstream-badge');
      if (!badge) return;
      if (customNotice) {
        badge.textContent = customNotice;
        badge.dataset.mode = upstreamMode || '';
        return;
      }
      if (upstreamMode === 'real_seeduplex') {
        badge.textContent = '已接入真实豆包实时语音 3.0（Seeduplex）上游';
      } else if (upstreamMode === 'mock_seeduplex') {
        badge.textContent = '当前使用内置模拟 Seeduplex 上游（真实豆包语音上游待配专用 Key 后实测）';
      } else {
        badge.textContent = '未检测到 seeduplex-voice.key，等待配置后实测';
      }
      badge.dataset.mode = upstreamMode || '';
    }

    async refreshCapabilities() {
      if (window.grokbot?.seeduplexVoiceAction) {
        try {
          const caps = await window.grokbot.seeduplexVoiceAction({ action: 'capabilities' });
          if (caps?.ok) this.updateUpstreamBadge(caps.upstreamMode, caps.upstreamNotice);
          return caps;
        } catch (_) {
          return null;
        }
      }
      return null;
    }

    setupAudioPipeline(audio, stream, onPcm16Frame) {
      this.source = audio.createMediaStreamSource(stream);
      this.silent = audio.createGain();
      this.silent.gain.value = 0;
      this.inputMeter = audio.createAnalyser();
      this.outputMeter = audio.createAnalyser();
      this.inputMeter.fftSize = 256;
      this.outputMeter.fftSize = 256;
      this.source.connect(this.inputMeter);
      this.outputMeter.connect(audio.destination);
      this.silent.connect(audio.destination);
      this.meter = setInterval(() => this.showLevel(), 80);

      const workletSetup = async () => {
        if (!window.AudioWorkletNode || !audio.audioWorklet) {
          throw Error('WORKLET_UNAVAILABLE');
        }
        await audio.audioWorklet.addModule(new URL(this.workletPath, location.href));
        if (!this.active) return;
        this.capture = new AudioWorkletNode(audio, 'botstudio-voice-capture');
        this.capture.port.onmessage = ({ data }) => onPcm16Frame(data);
        this.source.connect(this.capture);
        this.capture.connect(this.silent);
      };

      const scriptFallbackSetup = () => {
        const proc = audio.createScriptProcessor(1024, 1, 1);
        this._scriptProc = proc;
        let carry = [];
        let phase = 0;
        const step = audio.sampleRate / 16000;
        proc.onaudioprocess = ev => {
          const input = ev.inputBuffer?.getChannelData(0);
          if (!input || !input.length) return;
          while (phase < input.length) {
            const idx = Math.floor(phase);
            const frac = phase - idx;
            const s = (input[idx] || 0) * (1 - frac) + (input[idx + 1] ?? input[idx] ?? 0) * frac;
            carry.push(Math.max(-32768, Math.min(32767, Math.round(s * 32767))));
            phase += step;
          }
          phase -= input.length;
          while (carry.length >= 320) {
            const chunk = new Int16Array(carry.splice(0, 320));
            onPcm16Frame(chunk.buffer);
          }
        };
        this.source.connect(proc);
        proc.connect(this.silent);
      };

      return workletSetup().catch(() => {
        if (!this.active) return;
        scriptFallbackSetup();
      });
    }

    async start({ scene = 'product_interview', sceneTitle = '产品需求访谈', botId = 'bot_meeting_presenter_anxiaoxin', instructions = '', greeting = '', preview = false } = {}) {
      if (this.active) return;
      this.preview = preview;
      this.botId = botId;
      this.scene = scene;
      this.transcripts = [];
      $('voice-dialog')?.showModal?.();
      if ($('voice-user-text')) $('voice-user-text').textContent = '';
      if ($('voice-assistant-text')) $('voice-assistant-text').textContent = '';
      if ($('voice-mute')) { $('voice-mute').disabled = true; $('voice-mute').setAttribute('aria-pressed', 'false'); }
      if ($('voice-mute-label')) $('voice-mute-label').textContent = '静音';
      if ($('voice-error')) $('voice-error').hidden = true;
      if ($('voice-hangup-label')) $('voice-hangup-label').textContent = '关闭';
      if ($('voice-duration')) $('voice-duration').textContent = '00:00';
      if ($('voice-summary-box')) {
        $('voice-summary-box').hidden = true;
        $('voice-summary-box').innerHTML = '';
      }
      if ($('voice-bot-select') && botId) $('voice-bot-select').value = botId;
      if ($('voice-scene-select') && scene) $('voice-scene-select').value = scene;

      this.failed = false;
      this.muted = false;
      this.connected = false;
      this.receivedFinish = false;
      this.socket = null;
      this.transportMode = null;
      this.result = null;
      this.bargeFrames = 0;
      this.localInterrupt = false;
      await this.refreshCapabilities();
      if (preview) { this.status('界面预览 · 没有连接麦克风或模型', 'ended'); return; }

      const run = ++this.run;
      this.active = true;
      this.status('正在连接，请稍候', 'connecting');
      const useIpc = Boolean(window.grokbot?.seeduplexVoiceAction);
      this.transportMode = useIpc ? 'ipc' : 'ws';

      try {
        const AudioCtor = window.AudioContext || window.webkitAudioContext;
        if (!navigator.mediaDevices?.getUserMedia || !AudioCtor) {
          throw Error('当前环境不支持语音采集或播放。');
        }
        const audio = this.audio = new AudioCtor();
        const audioReady = audio.resume();

        let wsSessionInfo = null;
        if (useIpc) {
          if (this._offIpc) { try { this._offIpc(); } catch (_) {} this._offIpc = null; }
          if (typeof window.grokbot.onSeeduplexVoiceEvent === 'function') {
            this._offIpc = window.grokbot.onSeeduplexVoiceEvent(ev => {
              if (run !== this.run || !ev) return;
              this.handle(ev);
            });
          }
          const started = await window.grokbot.seeduplexVoiceAction({
            action: 'start',
            scene,
            sceneTitle,
            botId,
            instructions,
            greeting
          });
          if (!started?.ok) throw Error(started?.error || '语音会话启动失败');
          this.updateUpstreamBadge(started.upstreamMode, started.upstreamNotice);
        } else {
          const resp = await fetch('/api/voice/session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ scene, scene_title: sceneTitle, botId, instructions, greeting })
          });
          const info = await resp.json();
          if (!resp.ok || !info.ok) throw Error(info.error || '语音会话不可用');
          wsSessionInfo = info;
        }
        if (run !== this.run || !this.active) return;

        this.status('请允许使用麦克风，就可以开始讲了', 'connecting');
        await audioReady;
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        });
        if (run !== this.run || !this.active) { stream.getTracks().forEach(t => t.stop()); return; }
        this.stream = stream;
        this.lastStreamTracks = stream.getTracks();

        const handleCapturedFrame = data => {
          if (!this.active || !this.connected || this.muted) return;
          if (!useIpc && this.socket?.readyState !== WebSocket.OPEN) return;
          if (!useIpc && this.socket && this.socket.bufferedAmount > 512 * 1024) {
            this.error('网络持续拥堵，本次通话已暂停。请稍后重试。');
            this.hangup();
            return;
          }
          this.observeInput(data);
          this.send({ type: 'input_audio_buffer.append', audio: arrayBufferToBase64(data) });
        };

        await this.setupAudioPipeline(audio, stream, handleCapturedFrame);
        if (run !== this.run || !this.active) return;

        if (!useIpc && wsSessionInfo) {
          const wsUrl = new URL(wsSessionInfo.websocket_path, location.origin);
          wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
          this.socket = new WebSocket(wsUrl, ['botstudio-voice', wsSessionInfo.ticket]);
          this.socket.onmessage = e => {
            if (run !== this.run) return;
            try { this.handle(JSON.parse(e.data)); } catch (_) { this.error('语音数据暂时无法处理。'); this.hangup(); }
          };
          this.socket.onerror = () => { if (run === this.run) { this.error('语音连接中断，已保存的转写仍然保留。'); this.hangup(); } };
          this.socket.onclose = () => {
            if (run !== this.run) return;
            if (!this.receivedFinish && !this.closing && !this.failed) this.error('通话连接已断开。');
            this.finish();
          };
        }

        if ($('voice-hangup-label')) $('voice-hangup-label').textContent = '结束通话';
      } catch (e) {
        if (run !== this.run) return;
        this.error(e.name === 'NotAllowedError' ? '没有获得麦克风权限。允许后可重新连接。' : e.message);
        await this.finish();
      }
    }

    async switchBot(botId) {
      if (!botId) return { ok: false };
      this.botId = botId;
      if ($('voice-bot-select')) $('voice-bot-select').value = botId;
      if (this.transportMode === 'ipc' && window.grokbot?.seeduplexVoiceAction) {
        return window.grokbot.seeduplexVoiceAction({ action: 'switch-bot', botId });
      }
      return { ok: true, botId };
    }

    injectTestAudioPcm16(base64Audio) {
      if (!this.active || !this.connected || !base64Audio) return false;
      const buf = base64ToArrayBuffer(base64Audio);
      this.observeInput(buf);
      this.send({ type: 'input_audio_buffer.append', audio: base64Audio });
      return true;
    }

    simulateBargeIn() {
      if (!this.active || !this.connected) return false;
      this.localInterrupt = true;
      this.stopPlayback();
      this.send({ type: 'response.cancel' });
      this.status('你接着说，我在听', 'listening');
      return true;
    }

    showLevel() {
      const analyser = this.state === 'speaking' ? this.outputMeter : (!this.muted && this.state === 'listening' ? this.inputMeter : null);
      let level = 0;
      if (analyser) {
        const data = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(data);
        level = Math.min(1, Math.sqrt(data.reduce((sum, x) => sum + x * x, 0) / data.length) * 6);
      }
      $('voice-dialog')?.style?.setProperty?.('--level', level.toFixed(3));
    }

    observeInput(data) {
      if (!this.nodes.size || this.localInterrupt) { this.bargeFrames = 0; return; }
      const samples = new Int16Array(data);
      const rms = Math.sqrt(samples.reduce((sum, x) => sum + (x / 32768) ** 2, 0) / samples.length);
      this.bargeFrames = rms > 0.04 ? this.bargeFrames + 1 : 0;
      if (this.bargeFrames < 3) return;
      this.localInterrupt = true;
      this.stopPlayback();
      this.send({ type: 'response.cancel' });
      this.status('你接着说，我在听', 'listening');
    }

    error(text) {
      this.failed = true;
      if ($('voice-error')) { $('voice-error').textContent = text; $('voice-error').hidden = false; }
      this.status('可以关闭后重试', 'error');
    }

    send(event) {
      if (this.transportMode === 'ipc' && window.grokbot?.seeduplexVoiceAction) {
        if (event?.type === 'session.close') {
          window.grokbot.seeduplexVoiceAction({ action: 'stop' }).catch(() => {});
        } else {
          window.grokbot.seeduplexVoiceAction({ action: 'event', event }).catch(() => {});
        }
        return;
      }
      if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(event));
    }

    renderSummary(summary) {
      const box = $('voice-summary-box');
      if (!box || !summary) return;
      box.hidden = false;
      box.innerHTML = '';
      const appendList = (title, items) => {
        if (!Array.isArray(items) || !items.length) return;
        const h = document.createElement('div');
        h.style.fontWeight = '600';
        h.style.marginTop = '8px';
        h.textContent = title;
        box.appendChild(h);
        const ul = document.createElement('ul');
        ul.style.margin = '4px 0 0 18px';
        ul.style.padding = '0';
        for (const item of items) {
          const li = document.createElement('li');
          li.textContent = String(item);
          ul.appendChild(li);
        }
        box.appendChild(ul);
      };
      if (summary.summary) {
        const p = document.createElement('div');
        p.textContent = String(summary.summary);
        box.appendChild(p);
      }
      appendList('用户关键原话（逐字保留）', summary.verbatimQuotes);
      appendList('待确认问题', summary.openQuestions);
    }

    handle(event) {
      const t = event.type;
      if (t === 'local.connected') {
        this.connected = true;
        this.started = Date.now();
        this.updateUpstreamBadge(event.upstreamMode);
        if ($('voice-mute')) $('voice-mute').disabled = false;
        this.status('已接通，可以直接开口聊（支持随时打断）', 'listening');
        clearInterval(this.clock);
        this.clock = setInterval(() => {
          if ($('voice-duration')) $('voice-duration').textContent = new Date(Date.now() - this.started).toISOString().slice(14, 19);
        }, 1000);
        return;
      }
      if (t === 'local.bot_switched') {
        this.botId = event.botId || this.botId;
        if ($('voice-bot-select') && event.botId) $('voice-bot-select').value = event.botId;
        this.status(`已切换为「${event.botName || '新伙伴'}」继续对话`, this.state || 'listening');
        return;
      }
      if (t === 'local.transcript') {
        const key = `${event.role}:${event.itemId || event.text}`;
        if (!this.transcripts.some(x => x.key === key)) {
          this.transcripts.push({ key, role: event.role, text: event.text, itemId: event.itemId });
        }
        if (event.role === 'user' && $('voice-user-text')) $('voice-user-text').textContent = event.text || '';
        if (event.role === 'assistant' && $('voice-assistant-text')) $('voice-assistant-text').textContent = event.text || '';
        return;
      }
      if (t === 'local.error') { this.error(event.message); this.finish(); return; }
      if (t === 'local.finished') {
        this.result = event;
        this.receivedFinish = true;
        if (!this.failed) this.status(event.summary_pending ? '转写已保存，纪要整理中' : '通话已保存，纪要已写入会话', 'ended');
        const summary = event.summary || event.interviewSummary;
        if (summary) this.renderSummary(summary);
        this.finish();
        return;
      }
      if (this.closing || this.failed) return;
      if (t === 'conversation.item.input_audio_transcription.started') {
        this.stopPlayback(); this.localInterrupt = true; this.userText = ''; this.assistantText = '';
        if ($('voice-user-text')) $('voice-user-text').textContent = '';
        this.status('不着急，我在听', 'listening');
      }
      if (t === 'conversation.item.input_audio_transcription.delta') {
        this.userText = event.delta || this.userText || '';
        if ($('voice-user-text')) $('voice-user-text').textContent = this.userText;
      }
      if (t === 'conversation.item.input_audio_transcription.completed') {
        this.localInterrupt = false; this.bargeFrames = 0;
        this.userText = event.transcript || event.text || this.userText;
        if ($('voice-user-text')) $('voice-user-text').textContent = this.userText;
        if (!this.nodes.size) this.status('正在想怎么回复你', 'thinking');
      }
      if (t === 'response.output_text.delta') {
        this.assistantText = (this.assistantText || '') + (event.delta || '');
        if ($('voice-assistant-text')) $('voice-assistant-text').textContent = this.assistantText;
      }
      if (t === 'response.output_text.done') {
        if ($('voice-assistant-text')) $('voice-assistant-text').textContent = event.text || event.transcript || this.assistantText || '';
      }
      if (t === 'response.output_audio.started') { this.localInterrupt = false; this.stopPlayback(); }
      if (t === 'response.output_audio.delta' && !this.localInterrupt) this.play(event.delta || event.audio);
      if (t === 'response.canceled') { this.stopPlayback(); this.status('你接着说，我在听', 'listening'); }
    }

    play(base64) {
      if (!base64 || !this.audio || !this.active || this.closing) return;
      const raw = atob(base64);
      if (raw.length % 2) return;
      const bytes = Uint8Array.from(raw, x => x.charCodeAt(0));
      const view = new DataView(bytes.buffer);
      const buffer = this.audio.createBuffer(1, raw.length / 2, 24000);
      const samples = buffer.getChannelData(0);
      for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
      const node = this.audio.createBufferSource();
      node.buffer = buffer;
      node.connect(this.outputMeter);
      const when = Math.max(this.audio.currentTime + 0.12, this.nextAt || 0);
      this.nextAt = when + buffer.duration;
      this.nodes.add(node);
      this.status('正在说给你听，可随时打断我', 'speaking');
      node.onended = () => {
        this.nodes.delete(node);
        if (!this.nodes.size && this.active && !this.closing && !this.failed) {
          this.send({ type: 'playback.idle' });
          this.status(this.muted ? '已静音，打开麦克风继续' : '我在听，你可以继续说', this.muted ? 'muted' : 'listening');
        }
      };
      node.start(when);
    }

    stopPlayback() {
      for (const n of this.nodes) { n.onended = null; try { n.stop(); } catch (_) {} }
      this.nodes.clear();
      this.nextAt = 0;
    }

    toggleMute() {
      if ((!this.active && !this.preview) || this.closing) return;
      this.muted = !this.muted;
      this.stream?.getAudioTracks().forEach(t => { t.enabled = !this.muted; });
      this.send({ type: this.muted ? 'input_audio_mute.commit' : 'input_audio_unmute.commit' });
      if ($('voice-mute-label')) $('voice-mute-label').textContent = this.muted ? '取消静音' : '静音';
      if ($('voice-mute')) $('voice-mute').setAttribute('aria-pressed', String(this.muted));
      if (!this.nodes.size) this.status(this.muted ? '已静音' : '我在听，你可以继续说', this.muted ? 'muted' : 'listening');
    }

    stopMic() {
      this.connected = false;
      clearInterval(this.clock);
      clearInterval(this.meter);
      this.stream?.getTracks().forEach(t => t.stop());
      this.stream = null;
      this.capture?.disconnect();
      this.capture = null;
      this._scriptProc?.disconnect();
      this._scriptProc = null;
      this.source?.disconnect();
      this.silent?.disconnect();
      this.inputMeter?.disconnect();
      this.outputMeter?.disconnect();
      this.stopPlayback();
      this.audio?.close().catch(() => {});
      this.audio = null;
      if ($('voice-mute')) $('voice-mute').disabled = true;
      $('voice-dialog')?.style?.setProperty?.('--level', '0');
    }

    isMicReleased() {
      return !this.stream && (!this.lastStreamTracks.length || this.lastStreamTracks.every(t => t.readyState === 'ended'));
    }

    hangup() {
      if (!this.active) { this.stopMic(); $('voice-dialog')?.close?.(); return; }
      if (!this.socket && this.transportMode !== 'ipc') { this.finish(); return; }
      this.stopMic();
      this.send({ type: 'session.close' });
      if (!this.failed) this.status('麦克风已关闭，正在整理纪要', 'saving');
      if ($('voice-hangup-label')) $('voice-hangup-label').textContent = '关闭';
      if (this.closing) {
        if (this.socket) this.socket.close();
        else this.finish();
        return;
      }
      this.closing = true;
      this.closeTimer = setTimeout(() => { this.socket?.close(); this.finish(); }, 25000);
    }

    async finish() {
      const wasActive = this.active;
      this.active = false;
      this.stopMic();
      if (this._offIpc) { try { this._offIpc(); } catch (_) {} this._offIpc = null; }
      clearTimeout(this.closeTimer);
      this.closing = false;
      if ($('voice-hangup-label')) $('voice-hangup-label').textContent = '返回Bot';
      if (!this.failed && !this.receivedFinish) this.status('麦克风已关闭，通话已结束', 'ended');
      if (wasActive) await this.onEnd({ ...this.result, botId: this.botId });
    }
  }

  window.BotStudioRealtimeVoice = BotStudioRealtimeVoice;
})();
