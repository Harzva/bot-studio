(() => {
  const $ = id => document.getElementById(id);
  const tr = (zh, en) => window.OpenBotI18n?.t(zh, en) || zh;
  const AUDIO_RESUME_TIMEOUT_MS = 8000;

  function startFailure(error) {
    if (error?.name === 'NotAllowedError') {
      return tr('请在系统设置中允许 Bot Studio 使用麦克风，再试一次。', 'Allow microphone access for Bot Studio in System Settings, then try again.');
    }
    if (error?.name === 'NotFoundError' || error?.name === 'NotReadableError' || error?.code === 'VOICE_MIC_UNAVAILABLE') {
      return tr('无法使用麦克风。请检查连接和占用状态。', 'The microphone is unavailable. Check that it is connected and free to use.');
    }
    if (error?.code === 'VOICE_AUDIO_RESUME_TIMEOUT') {
      return tr('音频启动超时。请检查系统音频设备后重试。', 'Audio startup timed out. Check your system audio devices and try again.');
    }
    if (error?.code === 'VOICE_NOT_CONFIGURED' || error?.message === 'VOICE_NOT_CONFIGURED') {
      return tr('实时语音尚未配置。完成实时语音配置后再试。', 'Set up realtime voice before starting a call.');
    }
    return tr('暂时无法建立语音连接。', 'The voice connection could not be started.');
  }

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
    constructor({ workletPath = 'seeduplex-voice-audio.js', onIdentity, onEnd } = {}) {
      this.workletPath = workletPath;
      this.onIdentity = onIdentity || (() => {});
      this.onEnd = onEnd || (() => {});
      this.nodes = new Set();
      this.active = false;
      this.starting = false;
      this.switching = false;
      this.retryAllowed = false;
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
      if ($('voice-retry')) $('voice-retry').onclick = () => this.retry();
      if ($('voice-bot-select')) {
        $('voice-bot-select').onchange = e => {
          const nextBotId = e.target?.value || '';
          if (!nextBotId) return;
          if (this.active) this.switchBot(nextBotId);
          else this.setIdentity(nextBotId);
        };
      }
      dialog.addEventListener?.('cancel', e => { e.preventDefault?.(); this.hangup(); });
      window.addEventListener?.('pagehide', () => this.hangup());
    }

    status(text, state) {
      const status = $('voice-status');
      if (status && status.textContent !== text) status.textContent = text;
      if (state) {
        this.state = state;
        $('voice-dialog')?.setAttribute?.('data-state', state);
      }
      this.updateControls();
    }

    updateControls() {
      const canTalk = this.connected && !this.closing && !this.failed;
      for (const id of ['voice-mute', 'voice-interrupt']) {
        const button = $(id);
        if (!button) continue;
        button.disabled = !canTalk;
        button.hidden = !canTalk;
      }
      if ($('voice-level')) $('voice-level').hidden = !canTalk;
      if ($('voice-bot-select')) $('voice-bot-select').disabled = this.switching
        || (this.active && (!canTalk || this.transportMode !== 'ipc'));
      const retry = $('voice-retry');
      if (retry) {
        retry.hidden = this.active || this.starting || !this.retryAllowed;
        retry.textContent = this.failed ? tr('重试通话', 'Try again') : tr('再次通话', 'Call again');
      }
      const startBtn = $('voice-start');
      if (startBtn) {
        startBtn.hidden = this.active || this.starting || Boolean(this.retryAllowed);
      }
    }

    setIdentity(botId, name) {
      this.botId = botId;
      const select = $('voice-bot-select');
      if (select && botId) select.value = botId;
      this.onIdentity(botId, name);
    }

    setTranscript(role, text) {
      const line = $(`voice-${role}-line`);
      const content = $(`voice-${role}-text`);
      const transcript = $('voice-transcript');
      if (content) content.textContent = text || '';
      if (line) line.hidden = !text?.trim();
      if (transcript) transcript.hidden = !['user', 'assistant'].some(key => $(`voice-${key}-text`)?.textContent?.trim());
    }

    retry() {
      if (this.active || this.starting || !this.launchOptions || !this.retryAllowed) return;
      const select = $('voice-scene-select');
      $('voice-hangup')?.focus?.();
      return this.start({
        ...this.launchOptions,
        botId: this.botId,
        scene: select?.value || this.launchOptions.scene,
        sceneTitle: select?.selectedOptions?.[0]?.textContent || this.launchOptions.sceneTitle
      });
    }

    updateUpstreamBadge(upstreamMode) {
      const badge = $('voice-upstream-badge');
      if (!badge) return;
      if (upstreamMode === 'real_seeduplex') {
        badge.textContent = tr('豆包实时语音', 'Doubao Realtime Voice');
      } else if (upstreamMode === 'mock_seeduplex') {
        badge.textContent = tr('模拟语音', 'Simulated voice');
      } else {
        badge.textContent = '';
      }
      badge.hidden = !badge.textContent;
      badge.dataset.mode = upstreamMode || '';
    }

    async refreshCapabilities() {
      if (window.grokbot?.seeduplexVoiceAction) {
        try {
          return await window.grokbot.seeduplexVoiceAction({ action: 'capabilities' });
        } catch (_) {
          return null;
        }
      }
      return null;
    }

    async resumeAudio(audio) {
      let cancel;
      let timer;
      const interrupted = new Promise((resolve, reject) => {
        cancel = () => resolve(false);
        timer = setTimeout(() => reject(Object.assign(Error(), { code: 'VOICE_AUDIO_RESUME_TIMEOUT' })), AUDIO_RESUME_TIMEOUT_MS);
      });
      this.cancelAudioResume = cancel;
      try {
        return await Promise.race([audio.resume().then(() => true), interrupted]);
      } finally {
        clearTimeout(timer);
        if (this.cancelAudioResume === cancel) this.cancelAudioResume = null;
      }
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

    async start({ scene = 'general_chat', sceneTitle = '', botId = 'bot_meeting_presenter_anxiaoxin', instructions = '', greeting = '', preview = false } = {}) {
      if (this.active || this.starting) return;
      const dialog = $('voice-dialog');
      const run = ++this.run;
      this.starting = true;
      this.active = !preview;
      this.preview = preview;
      this.scene = scene;
      this.launchOptions = { scene, sceneTitle, instructions, greeting };
      this.retryAllowed = false;
      this.switching = false;
      this.setIdentity(botId);
      this.transcripts = [];
      this.userText = '';
      this.assistantText = '';
      this.setTranscript('user', '');
      this.setTranscript('assistant', '');
      if (dialog && !dialog.open) dialog.showModal();
      if ($('voice-mute')) { $('voice-mute').disabled = true; $('voice-mute').setAttribute('aria-pressed', 'false'); }
      if ($('voice-mute-label')) $('voice-mute-label').textContent = tr('静音', 'Mute');
      if ($('voice-error')) $('voice-error').hidden = true;
      if ($('voice-switch-error')) $('voice-switch-error').hidden = true;
      if ($('voice-hangup-label')) $('voice-hangup-label').textContent = tr('取消', 'Cancel');
      const duration = $('voice-duration');
      if (duration) { duration.textContent = '00:00'; duration.hidden = true; }
      if ($('voice-summary-box')) {
        $('voice-summary-box').hidden = true;
        $('voice-summary-box').innerHTML = '';
      }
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
      this.updateUpstreamBadge();
      this.status(tr('正在准备通话', 'Preparing your call'), 'connecting');
      const useIpc = Boolean(window.grokbot?.seeduplexVoiceAction);

      try {
        const caps = await this.refreshCapabilities();
        if (preview) {
          if (dialog?.open) this.status(tr('语音界面预览', 'Voice preview'), 'ended');
          return;
        }
        if (run !== this.run || !this.active) return;
        if (useIpc && caps?.ok && caps.configured === false) throw Object.assign(Error(), { code: 'VOICE_NOT_CONFIGURED' });
        const AudioCtor = window.AudioContext || window.webkitAudioContext;
        if (!navigator.mediaDevices?.getUserMedia || !AudioCtor) {
          throw Object.assign(Error(), { code: 'VOICE_MIC_UNAVAILABLE' });
        }
        const audio = this.audio = new AudioCtor();
        this.status(tr('正在检查麦克风权限', 'Checking microphone access'), 'connecting');
        if (!(await this.resumeAudio(audio)) || run !== this.run || !this.active) return;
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

        this.status(tr('正在连接实时语音', 'Connecting to realtime voice'), 'connecting');
        if (useIpc) {
          const pendingEvents = [];
          let sessionId;
          const handleSessionEvent = ev => {
            if (run === this.run && this.active && ev.sessionId === sessionId) this.handle(ev);
          };
          if (typeof window.grokbot.onSeeduplexVoiceEvent === 'function') {
            this._offIpc = window.grokbot.onSeeduplexVoiceEvent(ev => {
              if (run !== this.run || !this.active || !ev?.sessionId) return;
              if (sessionId) handleSessionEvent(ev);
              else pendingEvents.push(ev);
            });
          }
          const started = await window.grokbot.seeduplexVoiceAction({ action: 'start', scene, sceneTitle, botId, instructions, greeting });
          if (run !== this.run || !this.active) {
            if (started?.ok) await window.grokbot.seeduplexVoiceAction({ action: 'stop' }).catch(() => {});
            return;
          }
          if (!started?.ok) throw Object.assign(Error(started?.message), { code: started?.code });
          this.transportMode = 'ipc';
          sessionId = started.sessionId;
          if (started.botId) this.setIdentity(started.botId, started.botName);
          this.updateUpstreamBadge(started.upstreamMode);
          // The first events can arrive before the IPC reply. Only replay this session's events.
          for (const event of pendingEvents) handleSessionEvent(event);
          pendingEvents.length = 0;
        } else {
          const resp = await fetch('/api/voice/session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ scene, scene_title: sceneTitle, botId, instructions, greeting })
          });
          const wsSessionInfo = await resp.json();
          if (run !== this.run || !this.active) return;
          if (!resp.ok || !wsSessionInfo.ok) throw Error();
          const wsUrl = new URL(wsSessionInfo.websocket_path, location.origin);
          wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
          this.transportMode = 'ws';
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

        if (this.active && $('voice-hangup-label')) $('voice-hangup-label').textContent = tr('结束通话', 'End call');
      } catch (e) {
        if (run !== this.run || !this.active) return;
        this.error(startFailure(e), e?.code !== 'VOICE_NOT_CONFIGURED' && e?.message !== 'VOICE_NOT_CONFIGURED');
        if (this.transportMode === 'ipc') this.send({ type: 'session.close' });
        await this.finish();
      } finally {
        if (run === this.run) {
          this.starting = false;
          this.updateControls();
        }
      }
    }

    async switchBot(botId) {
      if ($('voice-bot-select')) $('voice-bot-select').value = this.botId;
      if (!botId || this.switching || !this.connected || this.closing || this.transportMode !== 'ipc') return { ok: false };
      const run = this.run;
      const error = $('voice-switch-error');
      if (error) error.hidden = true;
      this.switching = true;
      this.updateControls();
      try {
        const result = await window.grokbot.seeduplexVoiceAction({ action: 'switch-bot', botId });
        if (!result?.ok || result.botId !== botId) throw Error();
        if (run === this.run && this.connected && !this.closing) this.setIdentity(result.botId, result.botName);
        return result;
      } catch (_) {
        if (error && run === this.run && this.connected && !this.closing) {
          error.textContent = tr('无法切换，当前通话仍在继续。请重试。', 'Could not switch. The current call continues. Try again.');
          error.hidden = false;
        }
        return { ok: false };
      } finally {
        if (run === this.run) {
          this.switching = false;
          this.updateControls();
        }
      }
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
      this.status(tr('正在聆听', 'Listening'), 'listening');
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
      this.status(tr('正在聆听', 'Listening'), 'listening');
    }

    error(text, retry = true) {
      this.failed = true;
      this.retryAllowed = retry;
      if ($('voice-error')) { $('voice-error').textContent = text; $('voice-error').hidden = false; }
      this.status(this.connected ? tr('连接中断', 'Disconnected') : tr('未能接通', 'Could not connect'), 'error');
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
      appendList(tr('关键原话', 'Key quotes'), summary.verbatimQuotes);
      appendList(tr('待确认问题', 'Open questions'), summary.openQuestions);
    }

    handle(event) {
      const t = event.type;
      if (t === 'local.connected') {
        this.connected = true;
        this.started = Date.now();
        if (event.upstreamMode) this.updateUpstreamBadge(event.upstreamMode);
        if ($('voice-duration')) $('voice-duration').hidden = false;
        this.status(tr('正在聆听', 'Listening'), 'listening');
        clearInterval(this.clock);
        this.clock = setInterval(() => {
          if ($('voice-duration')) $('voice-duration').textContent = new Date(Date.now() - this.started).toISOString().slice(14, 19);
        }, 1000);
        return;
      }
      if (t === 'local.bot_switched') {
        if (!this.closing && event.botId) this.setIdentity(event.botId, event.botName);
        return;
      }
      if (t === 'local.transcript') {
        const key = `${event.role}:${event.itemId || event.text}`;
        if (!this.transcripts.some(x => x.key === key)) {
          this.transcripts.push({ key, role: event.role, text: event.text, itemId: event.itemId });
        }
        if (event.role === 'user' || event.role === 'assistant') this.setTranscript(event.role, event.text || '');
        return;
      }
      if (t === 'local.error') { this.error(tr('语音连接已中断。', 'The voice connection was interrupted.')); this.finish(); return; }
      if (t === 'local.finished') {
        this.result = event;
        this.receivedFinish = true;
        if (!this.failed) {
          const message = event.summary_pending ? tr('通话已结束，正在整理纪要', 'Call ended. Preparing notes.')
            : event.recapStored ? tr('通话纪要已保存', 'Call notes saved')
              : event.recapMessage ? tr('通话已结束，纪要未能保存', 'Call ended. Notes could not be saved.')
              : tr('通话已结束', 'Call ended');
          this.status(message, 'ended');
        }
        const summary = event.summary || event.interviewSummary;
        if (summary) this.renderSummary(summary);
        this.finish();
        return;
      }
      if (this.closing || this.failed) return;
      if (t === 'conversation.item.input_audio_transcription.started') {
        this.stopPlayback(); this.localInterrupt = true; this.userText = ''; this.assistantText = '';
        this.setTranscript('user', '');
        this.setTranscript('assistant', '');
        this.status(tr('正在聆听', 'Listening'), 'listening');
      }
      if (t === 'conversation.item.input_audio_transcription.delta') {
        this.userText = event.delta || this.userText || '';
        this.setTranscript('user', this.userText);
      }
      if (t === 'conversation.item.input_audio_transcription.completed') {
        this.localInterrupt = false; this.bargeFrames = 0;
        this.userText = event.transcript || event.text || this.userText;
        this.setTranscript('user', this.userText);
        if (!this.nodes.size) this.status(tr('正在思考', 'Thinking'), 'thinking');
      }
      if (t === 'response.output_text.delta') {
        this.assistantText = (this.assistantText || '') + (event.delta || '');
        this.setTranscript('assistant', this.assistantText);
      }
      if (t === 'response.output_text.done') {
        this.setTranscript('assistant', event.text || event.transcript || this.assistantText || '');
      }
      if (t === 'response.output_audio.started') { this.localInterrupt = false; this.stopPlayback(); }
      if (t === 'response.output_audio.delta' && !this.localInterrupt) this.play(event.delta || event.audio);
      if (t === 'response.canceled') { this.stopPlayback(); this.status(tr('正在聆听', 'Listening'), 'listening'); }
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
      this.status(tr('正在回复', 'Speaking'), 'speaking');
      node.onended = () => {
        this.nodes.delete(node);
        if (!this.nodes.size && this.active && !this.closing && !this.failed) {
          this.send({ type: 'playback.idle' });
          this.status(this.muted ? tr('已静音', 'Muted') : tr('正在聆听', 'Listening'), this.muted ? 'muted' : 'listening');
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
      if ($('voice-mute-label')) $('voice-mute-label').textContent = this.muted ? tr('取消静音', 'Unmute') : tr('静音', 'Mute');
      if ($('voice-mute')) $('voice-mute').setAttribute('aria-pressed', String(this.muted));
      if (!this.nodes.size) this.status(this.muted ? tr('已静音', 'Muted') : tr('正在聆听', 'Listening'), this.muted ? 'muted' : 'listening');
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
      this.updateControls();
      $('voice-dialog')?.style?.setProperty?.('--level', '0');
    }

    isMicReleased() {
      return !this.stream && (!this.lastStreamTracks.length || this.lastStreamTracks.every(t => t.readyState === 'ended'));
    }

    hangup() {
      if (!this.active) { this.stopMic(); $('voice-dialog')?.close?.(); return; }
      if (!this.socket && this.transportMode !== 'ipc') { this.finish(); $('voice-dialog')?.close?.(); return; }
      if (this.closing) { $('voice-dialog')?.close?.(); return; }
      this.closing = true;
      this.stopMic();
      if (!this.failed) this.status(tr('正在整理纪要', 'Preparing call notes'), 'saving');
      if ($('voice-hangup-label')) $('voice-hangup-label').textContent = tr('关闭', 'Close');
      this.closeTimer = setTimeout(() => { this.socket?.close(); this.finish(); }, 25000);
      this.send({ type: 'session.close' });
    }

    async finish() {
      const wasActive = this.active;
      this.active = false;
      if (this.cancelAudioResume) {
        // No start request has crossed IPC during audio resume.
        this.cancelAudioResume();
        this.cancelAudioResume = null;
        this.starting = false;
      }
      if (!this.failed && this.receivedFinish) this.retryAllowed = true;
      this.stopMic();
      if (this._offIpc) { try { this._offIpc(); } catch (_) {} this._offIpc = null; }
      clearTimeout(this.closeTimer);
      this.closing = false;
      if ($('voice-hangup-label')) $('voice-hangup-label').textContent = tr('返回对话', 'Back to chat');
      if (!this.failed && !this.receivedFinish) this.status(tr('通话已结束', 'Call ended'), 'ended');
      this.updateControls();
      if (wasActive) await this.onEnd({ ...this.result, botId: this.botId });
    }
  }

  window.BotStudioRealtimeVoice = BotStudioRealtimeVoice;
})();
