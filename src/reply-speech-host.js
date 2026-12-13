'use strict';

const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { ReplySpeech, MAX_TEXT_LENGTH } = require('./reply-speech');

const digest = text => createHash('sha256').update(text).digest('hex');
const failure = code => Object.assign(new Error(code), { code });
const SAFE_CODES = new Set(['speech-invalid-request', 'speech-context-unavailable', 'speech-stale-message',
  'speech-invalid-message', 'speech-invalid-text', 'speech-text-too-long', 'speech-empty-text',
  'speech-unavailable', 'speech-disposed', 'speech-cancelled', 'speech-stop-timeout', 'speech-spawn-failed',
  'speech-input-failed', 'speech-start-timeout', 'speech-duration-limit', 'speech-playback-failed']);

/** Resolves explicit message selections against the already committed main-process state. */
class ReplySpeechHost extends EventEmitter {
  constructor({ getState, canSpeak = () => true, speech = new ReplySpeech() }) {
    super();
    this.getState = getState;
    this.canSpeak = canSpeak;
    this.speech = speech;
    this._intent = null;
    this._disposed = false;
    this._changed = status => this.emit('change', status);
    speech.on('change', this._changed);
  }

  _reply(ok, code) {
    return { ok, status: this.speech.getStatus(), ...(!ok ? { code: SAFE_CODES.has(code) ? code : 'speech-unavailable' } : {}) };
  }

  _message(selection) {
    const state = this.getState();
    if (!this.canSpeak() || !state || state.view !== 'chat' || state.botMode === 'space' || state.activeId !== selection.botId) {
      throw failure('speech-context-unavailable');
    }
    const bot = Array.isArray(state.bots) && state.bots.find(item => item && item.id === selection.botId);
    const message = bot && Array.isArray(bot.messages) && bot.messages[selection.index];
    if (!message || String(message.id || '') !== selection.messageId) throw failure('speech-stale-message');
    if (message.role !== 'bot' || message.error || message.streaming || message.stopped ||
      ['task', 'error', 'tool'].includes(message.kind) ||
      typeof message.text !== 'string' || !message.text.trim()) throw failure('speech-invalid-message');
    if (message.text.length > MAX_TEXT_LENGTH) throw failure('speech-text-too-long');
    return message;
  }

  _current(intent) {
    try { return digest(this._message(intent).text) === intent.textDigest; }
    catch { return false; }
  }

  status() {
    // Invalidation happens synchronously; the returned state may truthfully be stopping.
    this.syncContext();
    return this._reply(true);
  }

  async speak(input) {
    try {
      if (this._disposed) throw failure('speech-disposed');
      if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => !['botId', 'index', 'messageId', 'expectedText'].includes(key)) ||
        typeof input.botId !== 'string' || !input.botId || input.botId.length > 256 ||
        !Number.isSafeInteger(input.index) || input.index < 0 ||
        typeof input.messageId !== 'string' || input.messageId.length > 512 ||
        typeof input.expectedText !== 'string') throw failure('speech-invalid-request');
      if (input.expectedText.length > MAX_TEXT_LENGTH) throw failure('speech-text-too-long');
      const message = this._message(input);
      if (message.text !== input.expectedText) throw failure('speech-stale-message');
      const intent = { botId: input.botId, index: input.index, messageId: input.messageId, textDigest: digest(message.text) };
      this._intent = intent;
      await this.speech.speak({ text: message.text, ownerId: intent.botId,
        messageKey: `${intent.botId}:${intent.index}:${intent.messageId}` });
      if (this._intent !== intent) return this._reply(false, 'speech-cancelled');
      if (!this._current(intent)) {
        await this.stop();
        return this._reply(false, 'speech-cancelled');
      }
      return this._reply(true);
    } catch (error) { return this._reply(false, error.code); }
  }

  async stop() {
    this._intent = null;
    try { await this.speech.stop(); return this._reply(true); }
    catch (error) { return this._reply(false, error.code); }
  }

  syncContext() {
    if (this._intent && !this._current(this._intent)) return this.stop();
    return Promise.resolve(this._reply(true));
  }

  async dispose() {
    this._disposed = true;
    this._intent = null;
    await this.speech.dispose();
    this.speech.removeListener('change', this._changed);
  }
}

module.exports = { ReplySpeechHost };
