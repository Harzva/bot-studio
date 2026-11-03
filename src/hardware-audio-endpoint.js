'use strict';

// A secondary endpoint, never a wake detector or a speech recognizer.
// PCM stays in fixed-size worker-local buffers and is erased on reset/consume.
class EnergyEndpoint {
  constructor(options = {}) {
    this.rate = 16000; this.frameSamples = 320;
    const value = (name, fallback, min, max) => {
      const result = options[name] ?? fallback;
      if (!Number.isFinite(result) || result < min || result > max) throw new RangeError('AUDIO_ENDPOINT_CONFIG_INVALID');
      return result;
    };
    this.startPowerRatio = 10 ** (value('startDb', 6, 3, 20) / 10);
    this.endPowerRatio = 10 ** (value('endDb', 3, 0, 10) / 10);
    if (this.endPowerRatio >= this.startPowerRatio) throw new RangeError('AUDIO_ENDPOINT_CONFIG_INVALID');
    this.startSamples = Math.ceil(value('startMs', 200, 160, 500) * 16);
    this.startWindowSamples = Math.ceil(value('startWindowMs', 300, 200, 800) * 16);
    this.startGapSamples = Math.ceil(value('startGapMs', 60, 20, 100) * 16);
    this.endSamples = Math.ceil(value('endSilenceMs', 800, 600, 1500) * 16);
    this.preRoll = new Float32Array(Math.ceil(value('preRollMs', 300, 0, 500) * 16));
    this.candidate = new Float32Array(Math.ceil(value('maxMs', 15000, 1000, 15000) * 16));
    this.tailSamples = 3200;
    this.noisePowers = new Float64Array(150); // Three seconds of scalar 20 ms powers.
    // Default 800 ms = 40 scalar frame decisions; no additional PCM history.
    this.releaseQuiet = new Uint8Array(Math.ceil(this.endSamples / this.frameSamples));
    this.releaseHigh = new Uint8Array(this.releaseQuiet.length);
    this.frame = new Float32Array(this.frameSamples);
    this.minNoiseFrames = 15;
    this.reset();
  }

  reset({ preserveNoise = false } = {}) {
    this.armed = false; this.state = 'idle'; this.frameLength = 0;
    this.learningSum = 0; this.learningSquares = 0; this.learningCount = 0;
    this.frame.fill(0); this.discard();
    if (!preserveNoise) {
      this.noisePowers.fill(0); this.noiseCount = 0; this.noiseAt = 0;
      this.noiseFrames = 0; this.noisePower = null;
    }
  }

  get noiseReady() { return this.noiseCount >= this.minNoiseFrames && this.noisePower !== null; }

  _learnPower(power) {
    this.noisePowers[this.noiseAt] = power;
    this.noiseAt = (this.noiseAt + 1) % this.noisePowers.length;
    this.noiseCount = Math.min(this.noiseCount + 1, this.noisePowers.length);
    this.noiseFrames++;
    if (this.noiseCount < this.minNoiseFrames || (this.noisePower !== null && this.noiseFrames % 10)) return;
    const sorted = Array.from(this.noisePowers.subarray(0, this.noiseCount)).sort((a, b) => a - b);
    const target = Math.max(1 / 32768 ** 2, sorted[Math.floor((sorted.length - 1) * 0.2)]);
    // Rise slowly so a short spoken wake name cannot redefine the noise floor.
    if (this.noisePower === null) this.noisePower = target;
    else if (target > this.noisePower) this.noisePower = Math.min(target, this.noisePower * 1.02);
    else this.noisePower += (target - this.noisePower) * 0.2;
  }

  learn(samples) {
    if (this.armed) return;
    for (const sample of samples) {
      if (!Number.isFinite(sample)) throw new RangeError('AUDIO_ENDPOINT_PCM_INVALID');
      this.learningSum += sample; this.learningSquares += sample * sample; this.learningCount++;
      if (this.learningCount === this.frameSamples) {
        const mean = this.learningSum / this.learningCount;
        this._learnPower(Math.max(0, this.learningSquares / this.learningCount - mean * mean));
        this.learningSum = 0; this.learningSquares = 0; this.learningCount = 0;
      }
    }
  }

  arm(preRoll = new Float32Array(0)) {
    this.discard(); this.armed = true; this.frameLength = 0; this.frame.fill(0);
    this.learningSum = 0; this.learningSquares = 0; this.learningCount = 0;
    // Seed leading audio only. A wake-name tail cannot itself satisfy onset persistence.
    this._remember(preRoll.subarray(Math.max(0, preRoll.length - this.preRoll.length)));
  }

  discard() {
    const rearm = this.state === 'rearm';
    this.candidate.fill(0); this.preRoll.fill(0);
    this.length = 0; this.preAt = 0; this.preCount = 0;
    this.onsetSpan = 0; this.onsetHigh = 0; this.onsetGap = 0;
    this.voicedSamples = 0; this.silenceSamples = 0; this.lastVoiceLength = 0;
    this.quietSamples = 0; this.state = rearm ? 'rearm' : 'idle';
    this._clearReleaseWindow();
  }

  _clearReleaseWindow() {
    this.releaseQuiet.fill(0); this.releaseHigh.fill(0);
    this.releaseAt = 0; this.releaseCount = 0; this.releaseQuietCount = 0;
  }

  _rememberRelease(quiet, high) {
    this.releaseQuietCount -= this.releaseQuiet[this.releaseAt];
    this.releaseQuiet[this.releaseAt] = quiet ? 1 : 0;
    this.releaseHigh[this.releaseAt] = high ? 1 : 0;
    this.releaseQuietCount += this.releaseQuiet[this.releaseAt];
    this.releaseAt = (this.releaseAt + 1) % this.releaseQuiet.length;
    this.releaseCount = Math.min(this.releaseCount + 1, this.releaseQuiet.length);
  }

  _longestHighRunMs() {
    let run = 0, longest = 0;
    for (let i = 0; i < this.releaseCount; i++) {
      const at = (this.releaseAt - this.releaseCount + i + this.releaseHigh.length) % this.releaseHigh.length;
      run = this.releaseHigh[at] ? run + 1 : 0; longest = Math.max(longest, run);
    }
    return longest * 20;
  }

  _releaseReady() {
    return this.releaseCount === this.releaseQuiet.length &&
      this.releaseQuietCount / this.releaseCount >= 0.8 && this._longestHighRunMs() < 60;
  }

  _releaseDiagnostics() {
    return { releaseWindowMs: this.releaseCount * 20,
      quietFraction: this.releaseCount ? this.releaseQuietCount / this.releaseCount : null,
      longestHighRunMs: this._longestHighRunMs() };
  }

  _remember(samples) {
    if (!this.preRoll.length) return;
    for (const sample of samples) {
      this.preRoll[this.preAt] = sample;
      this.preAt = (this.preAt + 1) % this.preRoll.length;
      this.preCount = Math.min(this.preCount + 1, this.preRoll.length);
    }
  }

  _begin() {
    this._clearReleaseWindow();
    this.state = 'starting'; this.length = this.preCount;
    for (let i = 0; i < this.preCount; i++) {
      this.candidate[i] = this.preRoll[(this.preAt - this.preCount + i + this.preRoll.length) % this.preRoll.length];
    }
    this.onsetSpan = 0; this.onsetHigh = 0; this.onsetGap = 0;
    this.voicedSamples = 0; this.silenceSamples = 0; this.lastVoiceLength = this.length;
  }

  _finish(reason) {
    const size = reason === 'max-length' ? this.length : Math.min(this.length, this.lastVoiceLength + this.tailSamples);
    const result = { samples: new Float32Array(this.candidate.subarray(0, size)), reason,
      durationMs: size / 16, voicedMs: this.voicedSamples / 16,
      noiseRms: this.noisePower === null ? null : Math.sqrt(this.noisePower), ...this._releaseDiagnostics() };
    this.discard();
    if (reason === 'max-length') this.state = 'rearm';
    return result;
  }

  _acceptFrame(neuralSpeech) {
    let sum = 0, squares = 0;
    for (const sample of this.frame) { sum += sample; squares += sample * sample; }
    const power = Math.max(0, squares / this.frameSamples - (sum / this.frameSamples) ** 2);
    if (!this.noiseReady) { if (!neuralSpeech) this._learnPower(power); this._remember(this.frame); return null; }
    const high = power >= this.noisePower * this.startPowerRatio;
    const quiet = power < this.noisePower * this.endPowerRatio;
    // A delayed/missing neural endpoint must not veto this independent silence clock.
    if (this.state === 'rearm') {
      this.quietSamples = quiet ? this.quietSamples + this.frameSamples : 0;
      this._rememberRelease(quiet, high);
      if (this._releaseReady()) { this.state = 'idle'; this.quietSamples = 0; this._clearReleaseWindow(); }
      return null;
    }
    if (this.state === 'idle') {
      if (high) this._begin();
      else { if (quiet && !neuralSpeech) this._learnPower(power); this._remember(this.frame); return null; }
    }
    const count = Math.min(this.frameSamples, this.candidate.length - this.length);
    this.candidate.set(this.frame.subarray(0, count), this.length); this.length += count;
    if (this.state === 'starting') {
      this.onsetSpan += this.frameSamples;
      if (high) { this.onsetHigh += this.frameSamples; this.onsetGap = 0; }
      else this.onsetGap += this.frameSamples;
      if (this.onsetHigh >= this.startSamples) this.state = 'speech';
      else if (this.onsetSpan >= this.startWindowSamples || this.onsetGap > this.startGapSamples) {
        this.candidate.fill(0); this.length = 0; this.state = 'idle';
        this._remember(this.frame); return null;
      }
    }
    if (!quiet) {
      this.voicedSamples += this.frameSamples; this.silenceSamples = 0; this.lastVoiceLength = this.length;
    } else this.silenceSamples += this.frameSamples;
    this._rememberRelease(quiet, high);
    this._remember(this.frame);
    if (this.state === 'speech' && this.length >= this.candidate.length) return this._finish('max-length');
    if (this.state === 'speech' && this._releaseReady()) return this._finish('silence');
    return null;
  }

  accept(samples, { neuralSpeech = false } = {}) {
    if (!this.armed) return null;
    for (const sample of samples) {
      if (!Number.isFinite(sample)) throw new RangeError('AUDIO_ENDPOINT_PCM_INVALID');
      this.frame[this.frameLength++] = sample;
      if (this.frameLength === this.frameSamples) {
        this.frameLength = 0;
        const result = this._acceptFrame(neuralSpeech);
        if (result) return result;
      }
    }
    return null;
  }

  diagnostics() {
    return { armed: this.armed, state: this.state, noiseReady: this.noiseReady,
      noiseRms: this.noisePower === null ? null : Math.sqrt(this.noisePower),
      quietMs: (this.state === 'rearm' ? this.quietSamples : this.silenceSamples) / 16,
      candidateSamples: this.length, maxSamples: this.candidate.length, ...this._releaseDiagnostics() };
  }
}

module.exports = { EnergyEndpoint };
