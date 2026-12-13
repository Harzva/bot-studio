'use strict';

const crypto = require('node:crypto');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const WINDOW_DIGEST = 'd'.repeat(64);
const ACCOUNT = 'fixture-passive-account';
const CONVERSATIONS = ['fixture-passive-conversation-a', 'fixture-passive-conversation-b'];
const bounds = (x, y, width, height) => ({ x, y, width, height });
const line = (text, y) => ({ text, confidence: 0.99, bounds: bounds(10, y, 900, 30) });

// Trusted test code for a controlled synthetic OCR layout only. This is not a
// WeChat compatibility profile or identity proof, and never reads active AX or
// calls the send-context extractor.
function passiveWatchObservation({ account = ACCOUNT, conversation = CONVERSATIONS[0], items = [{ id: 'a', text: 'already visible' }] } = {}) {
  const lines = [line(account, 10), line(conversation, 50), ...items.map((item, index) => line('fixture-item:' + item.id + ' ' + item.text, 120 + index * 40))];
  const imageSha256 = hash(JSON.stringify(lines)), observationNonce = 'synthetic-passive-watch-' + imageSha256;
  return { mode: 'passive', inputEligible: false, passiveObservationId: 'passive:' + observationNonce,
    imageSha256, observationNonce, width: 1000, height: 800,
    ocr: { observationNonce, imageSha256, coordinateSpace: 'image-pixels', origin: 'top-left', pixelWidth: 1000, pixelHeight: 800,
      complete: true, truncated: false, lines } };
}

function createPassiveWatchAdapter({ onEvaluate = () => {} } = {}) {
  return { id: 'synthetic-passive-watch',
    describe() { return { id: this.id, capabilities: ['read_visible', 'watch_visible'], messageSemantics: true, watch: { scopeKind: 'conversation' } }; },
    readVisible(observation) { return { mode: observation.mode, fullHistory: false, lines: observation.ocr.lines }; },
    evaluateWatchContext(observation, scope, binding) {
      onEvaluate({ adapterId: this.id, observation, scope, binding });
      const ocr = observation?.ocr;
      if (this.id !== 'synthetic-passive-watch' || binding?.application?.bundleId !== 'synthetic.controlled.app' ||
          observation?.mode !== 'passive' || observation.inputEligible !== false || observation.axNodes !== undefined ||
          scope?.windowIdentityDigest !== WINDOW_DIGEST || scope.imageSha256 !== observation.imageSha256 ||
          scope.width !== observation.width || scope.height !== observation.height ||
          ocr?.imageSha256 !== observation.imageSha256 || ocr.observationNonce !== observation.observationNonce ||
          ocr.coordinateSpace !== 'image-pixels' || ocr.origin !== 'top-left' || ocr.pixelWidth !== 1000 || ocr.pixelHeight !== 800 ||
          !Array.isArray(ocr.lines) || ocr.lines[0]?.text !== ACCOUNT || !CONVERSATIONS.includes(ocr.lines[1]?.text)) return { verified: false };
      const items = [];
      for (const item of ocr.lines.slice(2)) {
        const match = /^fixture-item:([a-z0-9_-]+) (.+)$/u.exec(item.text);
        if (!match || item.bounds?.y < 100 || item.confidence < 0.99) return { verified: false };
        items.push({ id: match[1], text: match[2], complete: true });
      }
      return { verified: true, accountKey: ACCOUNT, conversationKey: ocr.lines[1].text, windowRole: 'synthetic-conversation',
        profileId: 'test-only-passive-ocr-v1', viewportKey: 'fixed-synthetic-viewport', complete: ocr.complete === true && ocr.truncated === false, items };
    } };
}

module.exports = { passiveWatchObservation, createPassiveWatchAdapter };
