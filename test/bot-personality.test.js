'use strict';

// Personality annotation: fail-closed normalization, honest prompt injection,
// and context-layer wiring. Labels are always manual; nothing invents data.

const assert = require('node:assert/strict');
const P = require('../renderer/openbot-personality');
const GrokContext = require('../src/context');

async function run() {
  const results = [];
  async function check(name, fn) {
    try { await fn(); results.push('PASS | ' + name); }
    catch (error) { results.push('FAIL | ' + name + ': ' + error.message); }
  }

  await check('normalize keeps valid annotation and canonicalizes mbti case', () => {
    const clean = P.normalizePersonality({ mbti: 'intj', interactionStyle: 'challenger', note: '  只对结论较真  ', injection: false, updatedAt: 123 });
    assert.deepEqual(clean, { schema: 1, source: 'manual', mbti: 'INTJ', interactionStyle: 'challenger', note: '只对结论较真', injection: false, updatedAt: 123 });
  });

  await check('normalize fails closed on unknown type/style and defaults injection on', () => {
    assert.equal(P.normalizePersonality({ mbti: 'ABCD', interactionStyle: 'troll' }), null);
    const partial = P.normalizePersonality({ mbti: 'ISTJ', interactionStyle: 'wizard', note: 'x'.repeat(200) });
    assert.equal(partial.mbti, 'ISTJ');
    assert.equal(partial.interactionStyle, null);
    assert.equal(partial.note.length, 100);
    assert.equal(partial.injection, true);
    assert.equal(P.normalizePersonality(null), null);
    assert.equal(P.normalizePersonality('INTJ'), null);
    assert.equal(P.normalizePersonality({ note: 42 }), null);
  });

  await check('promptBlock renders manual label, style directive, and note', () => {
    const block = P.promptBlock({ mbti: 'INTJ', interactionStyle: 'challenger', note: '只对运维结论较真' });
    assert.ok(block.includes('[性格 · 人工标注，非测评结果] MBTI INTJ · 反驳型'), block);
    assert.ok(block.includes('主动提出至少一条质疑或风险点'));
    assert.ok(block.includes('补充：只对运维结论较真'));
    assert.equal(P.promptBlock({ mbti: 'INTJ', interactionStyle: 'challenger', injection: false }), '');
    assert.equal(P.promptBlock(null), '');
    assert.equal(P.promptBlock({ mbti: 'nope' }), '');
  });

  await check('note-only annotation still injects its own block', () => {
    const block = P.promptBlock({ note: '谨慎型选手' });
    assert.ok(block.includes('[性格 · 人工标注，非测评结果]'));
    assert.ok(block.includes('补充：谨慎型选手'));
  });

  await check('context assembly injects personality as its own layer after persona', () => {
    const bot = { id: 'b1', persona: '运维助手', personality: { mbti: 'INTJ', interactionStyle: 'challenger' }, messages: [] };
    const parts = GrokContext.assemble(bot).layers || [];
    const keys = parts.map((part) => part.key);
    assert.ok(keys.indexOf('persona') >= 0);
    assert.ok(keys.indexOf('personality') === keys.indexOf('persona') + 1, 'personality follows persona: ' + keys.join(','));
    const personality = parts.find((part) => part.key === 'personality');
    assert.ok(personality.preview.includes('反驳型'));
    assert.ok(personality.preview.includes('主动提出至少一条质疑或风险点'));
  });

  await check('context assembly skips injection when disabled or garbage', () => {
    const off = GrokContext.assemble({ id: 'b2', personality: { mbti: 'INTJ', interactionStyle: 'challenger', injection: false }, messages: [] });
    const offParts = off.layers || [];
    assert.equal(offParts.some((part) => part.key === 'personality'), false);
    const bad = GrokContext.assemble({ id: 'b3', personality: { mbti: 'ZZZZ', interactionStyle: 'ghost' }, messages: [] });
    const badParts = bad.layers || [];
    assert.equal(badParts.some((part) => part.key === 'personality'), false);
  });

  await check('health rows carry normalized personality and drop damaged records', async () => {
    const { BotHealthCenter } = require('../src/bot-health-center');
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-personality-rows-'));
    try {
      const center = new BotHealthCenter(dir);
      const describe = () => ({ identity: null, external: true, detailCode: 'native_executor' });
      const rows = center.rows([
        { id: 'b_ok', name: '标注过的', personality: { mbti: 'entp', interactionStyle: 'builder' } },
        { id: 'b_bad', name: '坏数据', personality: { mbti: 'XXXX' } },
      ], describe, {});
      const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
      assert.deepEqual(byId.b_ok.personality, { mbti: 'ENTP', interactionStyle: 'builder', note: '', updatedAt: null });
      assert.equal(byId.b_bad.personality, null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  return results;
}

module.exports = { run };

if (require.main === module) {
  run().then((results) => {
    for (const line of results) console.log(line);
    if (results.some((line) => line.startsWith('FAIL'))) process.exitCode = 1;
  });
}
