'use strict';

const fail = (code, message) => Object.assign(new Error(message), { code });

// Desktop controls share the firmware's manual capture. An RPC acknowledgement
// only queues a key edge: listen.stop, after the uplink tail, is the end boundary.
class HardwarePttControl {
  constructor({ voice, gateway, stopTimeoutMs = 2500 }) {
    Object.assign(this, { voice, gateway, stopTimeoutMs });
    this.capture = null; this.commandQueue = Promise.resolve(); this.closed = false;
    this.onVoiceChanged = () => {
      // A reconnect/target change already invalidated local PCM. Retire this UI
      // token so it cannot block a fresh press or send a late pressed:true edge.
      if (this.capture && !this.voice.matchesControl(this.capture)) {
        const capture = this.capture; this.capture = null;
        // A Bot switch can invalidate local audio while the same device still
        // holds its uplink open. Release only that old capture_id, in FIFO order.
        capture.reason = 'cancel'; this.release(capture).catch(() => {});
      }
    };
    this.voice.on('changed', this.onVoiceChanged);
    this.onStopRequested = value => {
      if (this.closed || !this.voice.matchesControl(value)) return;
      // A physical GPIO press can reach its limit without a desktop start().
      if (!this.capture) this.capture = { ...value, starting: false };
      if (this.capture.turnEpoch !== value.turnEpoch || this.capture.captureId !== value.captureId || this.capture.handlingStop) return;
      this.stop(value).catch(() => {});
    };
    this.voice.on('ptt-stop-requested', this.onStopRequested);
  }
  command(capture, pressed) {
    const operation = this.commandQueue.catch(() => {}).then(() => {
      if (this.closed && pressed) throw fail('HARDWARE_PTT_UNAVAILABLE', '按住说话已关闭');
      if (!this.voice.matchesDevice(capture) || pressed && (!this.voice.matchesControl(capture) || ['cancel', 'limit_cancel'].includes(this.voice.snapshot().ptt?.terminalReason)))
        throw fail('HARDWARE_PTT_STALE', '设备连接或本次按压已变化，请重新按住说话');
      return this.gateway.call(capture.deviceId, 'self.openbot.set_ptt', { pressed, capture_id: capture.captureId, ...(!pressed ? { reason: capture.reason || 'user_release' } : {}) });
    });
    this.commandQueue = operation; return operation;
  }
  release(capture) {
    // A failed start, a release and a concurrent cancel all share one false edge.
    if (!capture.releaseCommand) capture.releaseCommand = this.command(capture, false);
    return capture.releaseCommand;
  }
  async start() {
    const snapshot = this.voice.snapshot();
    if (this.closed || !snapshot.ptt?.supported)
      throw fail('HARDWARE_PTT_UNSUPPORTED', '设备固件尚不支持按住说话');
    // Firmware may have ended a maximum-duration capture before its UI keyup.
    if (this.capture && !this.capture.ending && !this.capture.starting && !snapshot.ptt.recording) this.capture = null;
    if (snapshot.ptt.stopPending) throw fail('HARDWARE_PTT_STOP_UNCONFIRMED', '设备停止收音尚未确认，请检查连接');
    if (this.capture || snapshot.ptt.recording) throw fail('HARDWARE_PTT_BUSY', '上一按压尚未结束，请松开后重试');
    const result = this.voice.startPtt();
    if (!result.ok) throw fail(result.code || 'HARDWARE_PTT_UNAVAILABLE', '暂时无法开始收音');
    const capture = this.capture = { ...result, starting: true };
    try {
      await this.command(capture, true);
      if (this.closed || !this.voice.matchesControl(capture) || this.voice.snapshot().ptt?.terminalReason && this.voice.snapshot().ptt.terminalReason !== 'user_release') throw fail('HARDWARE_PTT_STALE', '本次按压已取消');
      // Internal ending/release promises are never returned through Electron IPC.
      return { ...result };
    } catch (error) {
      capture.reason = 'cancel';
      this.voice.cancelPtt({ turnEpoch: capture.turnEpoch, captureId: capture.captureId, reason: 'device-start-failed' });
      await this.release(capture).catch(() => {});
      if (this.capture === capture) this.capture = null;
      throw error;
    } finally { capture.starting = false; }
  }
  current(value) {
    if (!Number.isSafeInteger(value?.turnEpoch) || !this.capture || value.turnEpoch !== this.capture.turnEpoch ||
        value.captureId !== undefined && value.captureId !== this.capture.captureId || !this.voice.matchesControl(this.capture))
      throw fail('HARDWARE_PTT_STALE', '本次按压已经结束');
    return this.capture;
  }
  waitForStop(capture) {
    let dispose;
    const promise = new Promise((resolve, reject) => {
      let timer, finished = false;
      const finish = (error, proof) => {
        if (finished) return;
        finished = true; clearTimeout(timer); this.voice.removeListener('changed', changed); error ? reject(error) : resolve(proof);
      };
      const changed = () => {
        const ptt = this.voice.snapshot().ptt;
        if (!this.voice.matchesDevice(capture) || ptt?.turnEpoch !== capture.turnEpoch || ptt?.captureId !== capture.captureId)
          return finish(fail('HARDWARE_PTT_STALE', '本次按压已被新一轮替代或设备已断开'));
        if (ptt.deviceStopConfirmed) {
          // Capture the matching terminal boundary now. A new physical press
          // may replace Voice state before this promise's continuation runs.
          finish(null, Object.freeze({ turnEpoch: capture.turnEpoch, captureId: capture.captureId, reason: ptt.terminalReason }));
        }
      };
      dispose = () => finish(fail('HARDWARE_PTT_CANCELLED', '本次按压已取消'));
      this.voice.on('changed', changed);
      timer = setTimeout(() => finish(fail('HARDWARE_PTT_STOP_TIMEOUT', '设备尚未确认停止收音，本轮录音已取消')), this.stopTimeoutMs);
      changed();
    });
    // A rejected boundary may precede the queued RPC reply. Keep it observed.
    promise.catch(() => {});
    return { promise, dispose };
  }
  async stop(value) {
    const completed = this.completed;
    if (!this.capture && completed && value?.turnEpoch === completed.turnEpoch &&
        (value.captureId === undefined || value.captureId === completed.captureId) &&
        this.voice.matchesControl(completed) && this.voice.snapshot().ptt?.deviceStopConfirmed)
      return { ok: true, duplicate: true, turnEpoch: completed.turnEpoch, reason: completed.reason, cancelled: completed.reason !== 'user_release' };
    const capture = this.current(value);
    if (capture.ending) return capture.ending;
    capture.handlingStop = true;
    const decision = this.voice.stopPtt(capture, value?.reason || 'user_release');
    capture.handlingStop = false;
    if (decision?.ok === false) throw fail(decision.code, '本次按压已失效');
    capture.reason = this.voice.snapshot().ptt?.terminalReason || value?.reason || 'user_release';
    if (this.voice.snapshot().ptt?.deviceStopConfirmed) {
      this.completed = capture; this.capture = null;
      return { ok: true, duplicate: true, turnEpoch: capture.turnEpoch, reason: capture.reason, cancelled: capture.reason !== 'user_release' };
    }
    const stopped = this.waitForStop(capture);
    capture.ending = (async () => {
      try {
        // The matching device boundary is authoritative even if its RPC reply
        // is delayed. An ACK alone still waits for that boundary / deadline.
        const proof = await Promise.race([stopped.promise, this.release(capture).then(() => stopped.promise)]);
        capture.reason = proof.reason; this.completed = capture;
        return { ok: true, turnEpoch: capture.turnEpoch, reason: capture.reason, cancelled: capture.reason !== 'user_release' };
      } catch (error) {
        this.voice.cancelPtt({ turnEpoch: capture.turnEpoch, captureId: capture.captureId, reason: 'device-stop-unconfirmed', errorCode: error.code });
        throw error;
      } finally {
        stopped.dispose();
        if (this.capture === capture) this.capture = null;
      }
    })();
    return capture.ending;
  }
  async cancel(value = {}) {
    const completed = this.completed;
    if (!this.capture && completed && value?.turnEpoch === completed.turnEpoch && (value.captureId === undefined || value.captureId === completed.captureId) && this.voice.matchesControl(completed)) return { ok: true, duplicate: true, cancelled: completed.reason !== 'user_release', turnEpoch: completed.turnEpoch, reason: completed.reason };
    const capture = this.current(value);
    return this.stop({ ...capture, reason: 'cancel' });
  }
  async close() {
    this.closed = true; this.voice.removeListener('changed', this.onVoiceChanged); this.voice.removeListener('ptt-stop-requested', this.onStopRequested);
    if (this.capture) await this.cancel({ turnEpoch: this.capture.turnEpoch, reason: 'page-closed' }).catch(() => {});
    await this.commandQueue.catch(() => {});
  }
}
module.exports = { HardwarePttControl };
