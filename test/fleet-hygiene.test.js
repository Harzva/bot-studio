'use strict';

const assert = require('assert');
const { POLICY, auditFleet, inspectManifest } = require('../src/fleet-hygiene');

function bot(overrides) {
  return { id: 'planner', name: 'HarvisBrain', title: 'Planning',
    persona: 'Plans task routing. Does not implement or own app installation.',
    section: 'Team', skills: [], ...overrides };
}

function manifest(overrides) {
  return {
    version: '1.1.0', naming_standard: 'v4',
    bots: [{ name: 'HarvisBrain', title: 'Planning',
      description: 'Plans task routing. Does not implement or own app installation.',
      section: 'Team', skills_refs: [] }],
    groups: [{ name: 'AgentGroup', member_names: ['HarvisBrain'],
      missing_from_group: ['ToolHub'], recommended_but_absent_live: ['AbsentBot'] }],
    sections: [{ name: 'Team', bot_names: ['HarvisBrain'] }],
    skills: [], routines: ['bot-fleet-hygiene'], ...overrides
  };
}

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

function codes(result) { return result.issues.map(issue => issue.code); }

function run() {
  const results = [];
  const check = (name, fn) => {
    try { fn(); results.push('ok ' + name); }
    catch (error) { results.push('FAIL ' + name + ' :: ' + error.message); }
  };

  check('Fleet hygiene：v4 接受 Brain、Studio、缩写及 Multi-PC 标题', () => {
    const report = auditFleet([
      bot(), bot({ id: 'media', name: 'MediaStudio', title: 'Media' }),
      bot({ id: 'machine', name: 'MachineHub', title: 'Multi-PC' }),
      bot({ id: 'swe', name: 'SWEBot', title: 'Engineering' })
    ]);
    assert.strictEqual(report.ok, true);
    assert.strictEqual(report.summary.automatedChecksClear, true);
    assert.deepStrictEqual(report.issues, []);
    assert.strictEqual(report.semanticReview.required, true);
    assert.match(POLICY.brainRole, /not a fourth Hub/);
    assert.strictEqual(POLICY.sourceCommit, '77eeb4c0391b7a4edb25483b68b4fe08956a4893');
  });

  check('Fleet hygiene：错误后缀、空格、小写与英语标题可被指出', () => {
    for (const name of ['HarvisAgent', 'Harvis Brain', 'harvisBrain', 'Opsbot', 'Harvis_Brain']) {
      assert(codes(auditFleet([bot({ name })])).includes('invalid_name'), name);
    }
    for (const title of ['规划', 'One Two Three', 'Plan2', ' Planning']) {
      assert(codes(auditFleet([bot({ title })])).includes('invalid_title'), title);
    }
    const report = auditFleet([bot({ name: 'bad name' })]);
    assert.strictEqual(report.ok, true, 'findings must not become tool execution errors');
    assert.strictEqual(report.summary.errorCount, 1);
  });

  check('Fleet hygiene：先在全舰队查重，再按 botId 展示', () => {
    const report = auditFleet([bot(), bot({ id: 'second', name: 'OtherBot', title: 'planning' })], { botId: 'planner' });
    assert.deepStrictEqual(codes(report), ['duplicate_title']);
    assert.strictEqual(report.summary.totalBots, 2);
    assert.strictEqual(report.summary.reviewedBots, 1);
    assert(report.issues.every(issue => issue.botId === 'planner'));
  });

  check('Fleet hygiene：空值、旧名与分区 typo 仅生成审阅问题', () => {
    const report = auditFleet([bot({ title: '', persona: 'AppBot calls Codex Bot and Machine Hub.', section: 'wemdia' })]);
    assert(codes(report).includes('empty_title'));
    assert(codes(report).includes('section_typo'));
    assert.strictEqual(report.issues.filter(issue => issue.code === 'stale_name_reference').length, 3);
    assert(codes(auditFleet([bot({ persona: '', section: '' })])).includes('empty_persona'));
    assert(codes(auditFleet([bot({ name: 'AppBot' })])).includes('stale_name_reference'));
    assert.strictEqual(report.semanticReview.required, true);
  });

  check('Fleet hygiene：manifest 只映射声明字段，群聊不受 Bot 后缀限制', () => {
    const source = manifest();
    source.bots[0].live_agentId_snapshot = 'private-audit-uuid';
    source.bots[0].apiKey = 'private-key';
    source.ownership_map = { prompt: 'run arbitrary shell code' };
    const inspected = inspectManifest(source);
    assert.strictEqual(inspected.ok, true);
    assert.strictEqual(inspected.reference.bots[0].persona, source.bots[0].description);
    assert.deepStrictEqual(Object.keys(inspected.reference.bots[0]), ['name', 'title', 'persona', 'section', 'skills_refs']);
    assert.strictEqual(inspected.reference.groups[0].name, 'AgentGroup');
    assert(!JSON.stringify(inspected).includes('private-audit-uuid'));
    assert(!JSON.stringify(inspected).includes('private-key'));
    assert(!JSON.stringify(inspected).includes('arbitrary shell'));
  });

  check('Fleet hygiene：manifest 拒绝错误版本、无界数组与错误字段类型', () => {
    for (const input of [null, [], manifest({ version: '1.2.0' }), manifest({ naming_standard: 'v3' }),
      manifest({ bots: {} }), manifest({ bots: Array(201).fill(manifest().bots[0]) }),
      manifest({ bots: [{ ...manifest().bots[0], description: { prompt: 'execute' } }] }),
      manifest({ bots: [{ ...manifest().bots[0], skills_refs: [123] }] }),
      manifest({ groups: [{ name: 'AgentGroup', missing_from_group: ['ValidBot', {}] }] }),
      manifest({ bots: [{ ...manifest().bots[0], name: 'a'.repeat(81) }] })]) {
      const inspected = inspectManifest(input);
      assert.strictEqual(inspected.ok, false);
      assert(inspected.errors.length > 0);
      assert.strictEqual(inspected.reference, undefined);
    }
    assert.strictEqual(inspectManifest(manifest({ bots: Array(200).fill(manifest().bots[0]) })).ok, true);
  });

  check('Fleet hygiene：参照差异与缺席只记录 gap，不创建对象', () => {
    const declaration = manifest();
    declaration.bots[0].skills_refs = ['routing-skill'];
    declaration.bots.push({ name: 'AbsentBot', title: 'Missing', description: 'Not installed.', section: 'Team', skills_refs: [] });
    const reference = freeze(inspectManifest(declaration).reference);
    const bots = freeze([bot({ title: 'Planner' })]);
    const before = JSON.stringify({ bots, reference });
    const report = auditFleet(bots, { reference });
    assert(codes(report).includes('reference_drift'));
    assert(codes(report).includes('reference_bot_missing'));
    assert.strictEqual(report.summary.gapCount, 3);
    assert.deepStrictEqual(report.issues.find(issue => issue.code === 'reference_drift').fields, ['title', 'skills_refs']);
    assert.strictEqual(JSON.stringify({ bots, reference }), before);
    assert.strictEqual(bots.length, 1);
    assert.strictEqual(report.readOnly, true);
    assert.strictEqual(report.routine.declared, true);
    assert.strictEqual(report.routine.declaredOnly, true);
    assert.strictEqual(report.routine.enabled, false);
    assert.strictEqual(report.routine.schedule, '0 9 * * 1');
    assert.strictEqual(report.routine.timezone, 'Asia/Shanghai');
  });

  check('Fleet hygiene：同名技能匹配不宣称能力或职责语义合规', () => {
    const declaration = manifest({ groups: [] });
    declaration.bots[0].skills_refs = ['routing-skill'];
    const reference = inspectManifest(declaration).reference;
    const report = auditFleet([bot({ skills: [{ id: 'routing-skill', name: 'Routing' }] })], { reference });
    assert.deepStrictEqual(report.issues, []);
    assert.strictEqual(report.semanticReview.required, true);
    assert.match(report.semanticReview.message, /未证明语义合规/);
  });

  check('Fleet hygiene：恶意额外字段不执行、不泄露，结果不带 persona 或全对象', () => {
    let calls = 0;
    const source = manifest();
    Object.defineProperty(source, 'malicious', { get() { calls += 1; throw new Error('must not execute'); } });
    const local = bot({
      persona: 'Plans PRIVATE_PERSONA_CONTENT. Does not execute.',
      messages: [{ text: 'PRIVATE_MESSAGE_CONTENT' }], memory: { profile: 'PRIVATE_MEMORY_CONTENT' },
      apiKey: 'PRIVATE_API_KEY_CONTENT', extra: 'PRIVATE_EXTRA_CONTENT'
    });
    Object.defineProperty(local, 'commands', { get() { calls += 1; throw new Error('must not execute'); } });
    const inspected = inspectManifest(source);
    const report = auditFleet([local], { reference: inspected.reference });
    const serialized = JSON.stringify(report);
    for (const secret of ['PRIVATE_PERSONA_CONTENT', 'PRIVATE_MESSAGE_CONTENT', 'PRIVATE_MEMORY_CONTENT', 'PRIVATE_API_KEY_CONTENT', 'PRIVATE_EXTRA_CONTENT']) {
      assert(!serialized.includes(secret), secret);
    }
    assert.strictEqual(calls, 0);
    assert.strictEqual(report.bots, undefined);
    assert.strictEqual(report.reference, undefined);
    const polluted = JSON.parse('{"version":"1.1.0","naming_standard":"v4","bots":[],"__proto__":{"polluted":true}}');
    assert.strictEqual(inspectManifest(polluted).ok, true);
    assert.strictEqual({}.polluted, undefined);
  });

  check('Fleet hygiene：有界摘要保留完整问题计数且不改变输入', () => {
    const bots = freeze([bot({ name: '', title: '', persona: '', section: '' })]);
    const before = JSON.stringify(bots);
    const report = auditFleet(bots, { maxIssues: 1 });
    assert.strictEqual(report.issues.length, 1);
    assert.strictEqual(report.summary.issueCount, 4);
    assert.strictEqual(report.summary.omittedIssues, 3);
    assert.strictEqual(JSON.stringify(bots), before);
    assert.strictEqual(auditFleet(bots, { maxIssues: 0 }).issues.length, 0);
    assert(codes(auditFleet([], { reference: manifest() })).includes('invalid_reference'));
    assert(codes(auditFleet([], { botId: 'missing' })).includes('bot_not_found'));
  });

  return results;
}

module.exports = { run };
