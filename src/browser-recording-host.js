'use strict';
const crypto = require('node:crypto');
const failure = (code, message) => Object.assign(new Error(message), { code });

// A browser presentation owns one exact AppRecording session. Pixels and audio
// still come from the optional native plugin, never from a second recorder.
class BrowserRecordingHost {
  constructor({ screens, recording, appearance = () => ({}) }) {
    this.screens = screens; this.recording = recording; this.appearance = appearance; this.active = null;
  }
  get busy() { return !!this.active; }
  owns(botId, recordingId) {
    return !!this.active && this.active.botId === botId && this.active.cleanup?.recordingId === recordingId;
  }
  _releaseClosed(run) {
    if (!run.cleanup || run.cleanup.statusExact().state !== 'closed') return false;
    run.cleanup.release(); run.lease.release();
    if (this.active === run) this.active = null;
    return true;
  }
  async _requestVisibleStop(run) {
    if (this.active !== run || run.visibleStopPending) return;
    run.visibleStopPending = true;
    await run.lease?.setControlPhase?.('stopping');
    try {
      if (run.started) return await this.stop(run.botId, run.cleanup.recordingId);
      return await this.close();
    } catch (error) {
      run.visibleStopPending = false;
      if (this.active === run) await run.lease?.setControlPhase?.('error');
      throw error;
    }
  }
  async start(botId, { actor = 'human', audioMode = 'system', maxDurationSeconds = 180, signal, startSignal, guard = () => {} } = {}) {
    if (this.active) throw failure('APP_RECORDING_BUSY', '浏览器录制尚未结束');
    if (!['human', 'agent'].includes(actor) || !['system', 'system-and-microphone'].includes(audioMode) ||
        !Number.isInteger(maxDurationSeconds) || maxDurationSeconds < 1 || maxDurationSeconds > 180)
      throw failure('APP_RECORDING_INVALID', '录制模式或时长无效（1–180 秒）');
    const controller = new AbortController();
    const turnSignal = actor === 'agent' ? signal : null;
    const cancelStart = () => controller.abort();
    startSignal?.addEventListener('abort', cancelStart, { once: true });
    if (startSignal?.aborted) cancelStart();
    signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let settled;
    const run = { botId, controller, turnSignal, targetId: crypto.randomBytes(16).toString('hex'), lease: null, cleanup: null,
      startSettled: new Promise(resolve => { settled = resolve; }) };
    this.active = run;
    try {
      const status = this.recording.status(botId);
      if (status.active) throw failure('APP_RECORDING_BUSY', '已有录制正在进行');
      await guard();
      const lease = await this.screens.acquireRecordingLease(botId, { actor, signal, guard,
        appearance: this.appearance(), audioMode, onStop: () => this._requestVisibleStop(run) });
      if (!lease.ok) throw failure(lease.code || 'BROWSER_RECORDING_UNAVAILABLE', lease.message);
      run.lease = lease;
      const controlled = await this.recording.startControlled(botId, { source: 'application', targetId: run.targetId,
        audioMode, maxDurationSeconds, signal, guard: lease.guard, cleanupGuard: guard });
      run.cleanup = controlled.cleanup;
      const started = await controlled.ready;
      run.started = true;
      await lease.setControlPhase?.('recording');
      // Keep the resource through media validation, including time/size limits.
      this.recording.getCompletion(botId, started.recordingId).then(
        () => this._releaseClosed(run), () => this._releaseClosed(run)
      ).catch(() => { /* retain exact Stop/cleanup authority on an unconfirmed close */ });
      return { ...started, kind: 'browser-playback', audioMode, systemAudioScope: 'system-wide',
        maxDurationSeconds, pageId: lease.pageId, message: '录制已开始；现在播放视频，完成后停止。达到时长上限时只保存已录片段。' };
    } catch (error) {
      if (run.cleanup) {
        try { await run.cleanup.cancel(); this._releaseClosed(run); }
        catch (cleanupError) { error.cleanupUnconfirmed = true; error.cleanupCode = cleanupError.code; }
      } else {
        run.lease?.release(); if (this.active === run) this.active = null;
      }
      throw error;
    } finally { startSignal?.removeEventListener('abort', cancelStart); settled(); }
  }
  startBackend(backend, args) {
    const run = this.active;
    if (!run || args.targetId !== run.targetId) return backend.start(args);
    if (args.source !== 'application' || !run.lease || typeof backend.startOwnedWindow !== 'function')
      throw failure('BROWSER_RECORDING_UNAVAILABLE', '已安装的采集插件不支持浏览器窗口录制，请更新插件');
    const { source, targetId, ...options } = args;
    return backend.startOwnedWindow(run.lease.window, options);
  }
  async stop(botId, recordingId) {
    if (!this.owns(botId, recordingId)) return this.recording.stop(botId, recordingId);
    const run = this.active;
    try { return await this.recording.stop(botId, recordingId); }
    finally { this._releaseClosed(run); }
  }
  async cancel(botId, recordingId) {
    if (!this.owns(botId, recordingId)) return this.recording.cancel(botId, recordingId);
    const run = this.active;
    try { return await run.cleanup.cancel(); }
    finally { this._releaseClosed(run); }
  }
  async close() {
    const run = this.active;
    if (!run) return;
    run.controller.abort();
    await run.startSettled;
    if (this.active !== run) return;
    if (!run.cleanup) throw failure('APP_RECORDING_CLOSE_FAILED', '浏览器录制启动清理尚未确认');
    await run.cleanup.cancel();
    if (!this._releaseClosed(run)) throw failure('APP_RECORDING_CLOSE_FAILED', '浏览器录制尚未确认物理关闭');
  }
  assertTurnFinished(signal) {
    if (signal && this.active?.turnSignal === signal)
      throw failure('BROWSER_RECORDING_INCOMPLETE', '本轮浏览器录像尚未停止并验证，不能声明录制完成');
  }
  async closeTurn(signal) {
    if (signal && this.active?.turnSignal === signal) await this.close();
  }
}
module.exports = { BrowserRecordingHost };
