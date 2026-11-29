/**
 * Fleet 配置包测试。
 * 重点：凭据绝不进包、config/full 两种粒度、导入不毁本机数据。
 */
'use strict';

const assert = require('assert');

const { exportBundle, importBundle, validateBundle, SCHEMA } = require('../src/fleet');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push('ok ' + name); } catch (e) { results.push('FAIL ' + name + ' :: ' + e.message); }
}

function bot(extra) {
  return Object.assign({
    id: 'bot_a',
    name: '调研员',
    color: '#6b7280',
    model: 'grok-4',
    temperature: 0.6,
    persona: '你是调研助手。',
    skills: [{ id: 's1', name: '竞品调研', desc: '按价格对比' }],
    files: [{ id: 'f1', name: '竞品.md', content: 'A 199', size: 5, ts: 1 }],
    messages: [{ role: 'user', text: '帮我看看竞品', ts: 1 }, { role: 'bot', text: '好', ts: 2 }],
    memory: { profile: '用户在筹备景区项目', journal: [{ ts: 1, text: '定了三家对标' }] },
    summary: { upTo: 2, text: '正在做竞品调研' },
    agent: { id: 'kimi', name: 'Kimi Code', transport: 'cli' },
    channels: {
      telegram: { connected: true, token: '123456:SUPER-SECRET-TOKEN' },
      discord: { connected: false, token: '' }
    },
    createdAt: 1
  }, extra || {});
}

function state(extra) {
  return Object.assign({ bots: [bot()], shared: { files: [], skills: [] } }, extra || {});
}

async function run() {
  await check('导出：结构带 schema / 版本 / 设备，机器人有 id 与人设', async () => {
    const bundle = exportBundle(state(), { mode: 'config', device: 'macbook', appVersion: '1.1.0' });
    assert.strictEqual(bundle.schema, SCHEMA);
    assert.strictEqual(bundle.device, 'macbook');
    assert.strictEqual(bundle.appVersion, '1.1.0');
    assert.strictEqual(bundle.bots.length, 1);
    assert.strictEqual(bundle.bots[0].persona, '你是调研助手。');
    assert.strictEqual(bundle.bots[0].mode, undefined);
  });

  await check('凭据绝不进包：Telegram Token / API Key 都找不到', async () => {
    const st = state();
    st.bots[0].apiKey = 'xai-SECRET-KEY';
    st.bots[0].channels.telegram.token = '123456:SUPER-SECRET-TOKEN';
    const text = JSON.stringify(exportBundle(st, { mode: 'full' }));
    assert.ok(text.indexOf('SUPER-SECRET-TOKEN') === -1, 'Token 泄露进配置包了');
    assert.ok(text.indexOf('SECRET-KEY') === -1, 'API Key 泄露进配置包了');
    assert.ok(text.indexOf('"connected":true') > -1, '连通状态应该保留');
  });

  await check('API配置只导出Bot引用，不携带密钥，旧配置包保留本地绑定', async () => {
    const st = state({ bots: [bot({ providerId: 'deepseek' })] });
    st.profiles = [{ id: 'deepseek', apiKey: 'PRIVATE-PROVIDER-CREDENTIAL' }];
    const bundle = exportBundle(st, { mode: 'full' });
    assert.strictEqual(bundle.bots[0].providerId, 'deepseek');
    assert(!JSON.stringify(bundle).includes('PRIVATE-PROVIDER-CREDENTIAL'));
    assert.strictEqual(importBundle(bundle, { bots: [] }, { strategy: 'merge' }).state.bots[0].providerId, 'deepseek');
    const local = state({ bots: [bot({ providerId: 'aliyun-token-plan' })] });
    assert.strictEqual(importBundle(bundle, local, { strategy: 'replace' }).state.bots[0].providerId, 'deepseek');
    const legacy = exportBundle(state(), { mode: 'config' });
    assert.strictEqual(importBundle(legacy, local, { strategy: 'replace' }).state.bots[0].providerId, 'aliyun-token-plan');
  });

  await check('config 粒度：不带对话与文件内容', async () => {
    const bundle = exportBundle(state(), { mode: 'config' });
    const b = bundle.bots[0];
    assert.deepStrictEqual(b.messages, []);
    assert.strictEqual(b.files.length, 1);
    assert.strictEqual(b.files[0].content, undefined);
    assert.strictEqual(b.memory.profile, '用户在筹备景区项目');
    assert.strictEqual(b.summary.text, '正在做竞品调研');
  });

  await check('full 粒度：对话与文件内容都在', async () => {
    const b = exportBundle(state(), { mode: 'full' }).bots[0];
    assert.strictEqual(b.messages.length, 2);
    assert.strictEqual(b.files[0].content, 'A 199');
  });

  await check('侧栏默认仅隐藏新导入且未使用的 Claude Code 和 Pi，保留手动选择', async () => {
    const native = (id, agentId, extra) => bot({ id, name: id, agent: { id: agentId, transport: 'cli' },
      messages: [], summary: null, ...extra });
    const source = state({ bots: [
      native('codex', 'codex', { harness: 'pi' }), native('claude', 'claude'), native('pi', 'pi'),
      native('used-claude', 'claude-code', { messages: [{ role: 'user', text: 'PRIVATE-USED-CHAT' }] }),
      bot({ id: 'harness-only', name: 'Claude Code / Pi', agent: null, harness: 'pi', messages: [] })
    ] });
    const local = state({ bots: [bot(), native('claude', 'claude'), native('hidden-local', 'codex')], hiddenBotIds: ['hidden-local'] });
    const archive = exportBundle(source, { mode: 'config' });
    assert.deepStrictEqual(archive.hiddenBotIds, ['claude', 'pi']);
    assert(!JSON.stringify(archive).includes('PRIVATE-USED-CHAT'));
    const merged = importBundle(archive, local);
    assert.deepStrictEqual(merged.report.importedHiddenBotIds, ['claude-2', 'pi']);
    assert.deepStrictEqual(merged.state.hiddenBotIds, ['hidden-local', 'claude-2', 'pi']);
    const replaced = importBundle(archive, local, { strategy: 'replace' });
    assert.deepStrictEqual(replaced.state.hiddenBotIds, ['hidden-local', 'pi']);
    assert.deepStrictEqual(importBundle({ ...archive, hiddenBotIds: [] }, local).state.hiddenBotIds, ['hidden-local']);
    assert.deepStrictEqual(importBundle({ ...archive, hiddenBotIds: ['codex'] }, local).state.hiddenBotIds, ['hidden-local', 'codex']);
    const legacy = exportBundle(source, { mode: 'full' });
    delete legacy.hiddenBotIds;
    assert.deepStrictEqual(importBundle(legacy, local).state.hiddenBotIds, merged.state.hiddenBotIds);
  });

  await check('机器人角色：config/full 导出和导入保留选择，旧配置包不清除本地角色', async () => {
    for (const mode of ['config', 'full']) {
      const bundle = exportBundle(state({ bots: [bot({ avatar: 'orbit' })] }), { mode });
      assert.strictEqual(bundle.bots[0].avatar, 'orbit');
      const added = importBundle(bundle, { bots: [] }, { strategy: 'merge' });
      assert.strictEqual(added.state.bots[0].avatar, 'orbit');
      const local = state({ bots: [bot({ avatar: 'sprout' })] });
      assert.strictEqual(importBundle(bundle, local, { strategy: 'replace' }).state.bots[0].avatar, 'orbit');
      const legacy = exportBundle(state(), { mode });
      assert.strictEqual(importBundle(legacy, local, { strategy: 'replace' }).state.bots[0].avatar, 'sprout');
    }
  });

  await check('机器人角色：丢弃路径、标记与超长 ID，未知安全角色可向后兼容', async () => {
    for (const avatar of ['../orbit', '<svg onload=alert(1)>', 'a'.repeat(33), '', null, {}]) {
      const bundle = exportBundle(state({ bots: [bot({ avatar })] }), { mode: 'config' });
      assert.strictEqual(bundle.bots[0].avatar, undefined);
    }
    const bundle = exportBundle(state({ bots: [bot({ avatar: 'future-pal_2' })] }), { mode: 'config' });
    assert.strictEqual(bundle.bots[0].avatar, 'future-pal_2');
  });

  await check('身份metadata：config/full白名单保留可选文字并限制80字，旧包不新增字段', async () => {
    for (const mode of ['config', 'full']) {
      const bundle = exportBundle(state({ bots: [bot({ title: '首席调研员', section: '市场部', description: '不增加平行职责字段' })] }), { mode });
      assert.strictEqual(bundle.bots[0].title, '首席调研员');
      assert.strictEqual(bundle.bots[0].section, '市场部');
      assert.strictEqual(bundle.bots[0].description, undefined);
      assert.strictEqual(bundle.bots[0].persona, '你是调研助手。');
      assert.strictEqual(importBundle(bundle, { bots: [] }).state.bots[0].title, '首席调研员');
      assert.strictEqual(importBundle(bundle, { bots: [] }).state.bots[0].section, '市场部');
      const legacy = exportBundle(state(), { mode }).bots[0];
      assert.strictEqual(Object.hasOwn(legacy, 'title'), false);
      assert.strictEqual(Object.hasOwn(legacy, 'section'), false);
      const limited = exportBundle(state({ bots: [bot({ title: '职'.repeat(100), section: '部'.repeat(100) })] }), { mode }).bots[0];
      assert.strictEqual(limited.title.length, 80);
      assert.strictEqual(limited.section.length, 80);
      for (const invalid of [null, 42, {}, []]) {
        const clean = exportBundle(state({ bots: [bot({ title: invalid, section: invalid })] }), { mode }).bots[0];
        assert.strictEqual(Object.hasOwn(clean, 'title'), false);
        assert.strictEqual(Object.hasOwn(clean, 'section'), false);
      }
    }
  });

  await check('身份metadata：replace仅更新明确文字，旧包保留本地值且可明确清空', async () => {
    for (const mode of ['config', 'full']) {
      const local = state({ bots: [bot({ title: '本机职衔', section: '本机部门' })] });
      const legacy = exportBundle(state(), { mode });
      const kept = importBundle(legacy, local, { strategy: 'replace' }).state.bots[0];
      assert.strictEqual(kept.title, '本机职衔');
      assert.strictEqual(kept.section, '本机部门');
      legacy.bots[0].title = '新职衔';
      const updated = importBundle(legacy, local, { strategy: 'replace' }).state.bots[0];
      assert.strictEqual(updated.title, '新职衔');
      assert.strictEqual(updated.section, '本机部门');
      legacy.bots[0].title = '';
      legacy.bots[0].section = '';
      const cleared = importBundle(legacy, local, { strategy: 'replace' }).state.bots[0];
      assert.strictEqual(cleared.title, '');
      assert.strictEqual(cleared.section, '');
      legacy.bots[0].title = null;
      legacy.bots[0].section = 1;
      const invalid = importBundle(legacy, local, { strategy: 'replace' }).state.bots[0];
      assert.strictEqual(invalid.title, '本机职衔');
      assert.strictEqual(invalid.section, '本机部门');
      assert.strictEqual(local.bots[0].title, '本机职衔', '不改调用方数据');
    }
  });

  await check('身份metadata：merge保留原Bot并生成独立副本，skip不改本机配置', async () => {
    const local = state({ bots: [bot({ title: '本机职衔', section: '本机部门' })] });
    const bundle = exportBundle(state({ bots: [bot({ title: '新职衔', section: '新部门' })] }), { mode: 'config' });
    const merged = importBundle(bundle, local, { strategy: 'merge' }).state.bots;
    assert.deepStrictEqual(merged.map(b => [b.id, b.title, b.section]), [
      ['bot_a', '本机职衔', '本机部门'], ['bot_a-2', '新职衔', '新部门']
    ]);
    assert.deepStrictEqual(importBundle(bundle, local, { strategy: 'skip' }).state.bots, local.bots);
    assert.strictEqual(merged[1].channels.telegram.token, undefined, '副本不能继承凭据');
  });

  await check('非法 id 与原型污染字段被丢弃', async () => {
    const st = state({ bots: [bot({ id: '__proto__' }), bot({ id: 'ok_2', name: '正常' })] });
    const bundle = exportBundle(st, { mode: 'config' });
    assert.strictEqual(bundle.bots.length, 1);
    assert.strictEqual(bundle.bots[0].id, 'ok_2');
    assert.strictEqual(({}).polluted, undefined);
  });

  await check('导入：新机器人直接加进来', async () => {
    const incoming = exportBundle(state({ bots: [bot({ id: 'bot_new', name: '新同事' })] }), { mode: 'config' });
    const r = importBundle(incoming, { bots: [] }, { strategy: 'merge' });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.state.bots.length, 1);
    assert.strictEqual(r.state.bots[0].name, '新同事');
    assert.deepStrictEqual(r.report.added, ['新同事']);
  });

  await check('导入 merge：同名 id 冲突时生成副本，本机原有数据不被改', async () => {
    const local = state();
    const incoming = exportBundle(state({ bots: [bot({ persona: '另一台电脑上改过的人设' })] }), { mode: 'config' });
    const r = importBundle(incoming, local, { strategy: 'merge' });
    assert.strictEqual(r.state.bots.length, 2);
    const ids = r.state.bots.map((b) => b.id).sort();
    assert.deepStrictEqual(ids, ['bot_a', 'bot_a-2']);
    const original = r.state.bots.find((b) => b.id === 'bot_a');
    assert.strictEqual(original.persona, '你是调研助手。', '本机原有的人设被改了');
    assert.strictEqual(original.messages.length, 2, '本机的对话被清了');
    assert.strictEqual(r.report.renamed.length, 1);
  });

  await check('导入 replace：换人设/模型，但保留本机对话与记忆', async () => {
    const local = state();
    const incoming = exportBundle(state({
      bots: [bot({ persona: '新的人设', model: 'gpt-5', temperature: 0.2, memory: { profile: '新画像', journal: [] } })]
    }), { mode: 'config' });
    const r = importBundle(incoming, local, { strategy: 'replace' });
    const b = r.state.bots[0];
    assert.strictEqual(b.persona, '新的人设');
    assert.strictEqual(b.model, 'gpt-5');
    assert.strictEqual(b.temperature, 0.2);
    assert.strictEqual(b.memory.profile, '新画像');
    assert.strictEqual(b.messages.length, 2, '本机对话应当保留');
    assert.strictEqual(r.report.replaced.length, 1);
  });

  await check('导入 skip：同名一律不动', async () => {
    const local = state();
    const incoming = exportBundle(state({ bots: [bot({ persona: '别动我' })] }), { mode: 'config' });
    const r = importBundle(incoming, local, { strategy: 'skip' });
    assert.strictEqual(r.state.bots.length, 1);
    assert.strictEqual(r.state.bots[0].persona, '你是调研助手。');
    assert.deepStrictEqual(r.report.skipped, ['调研员']);
  });

  await check('导入：拒绝不是 Bot Studio 配置包的文件', async () => {
    assert.ok(validateBundle({ hello: 1 }));
    assert.strictEqual(importBundle({ hello: 1 }, { bots: [] }).ok, false);
    assert.strictEqual(importBundle({ schema: 'other/1', bots: [] }, { bots: [] }).ok, false);
    assert.strictEqual(importBundle(null, { bots: [] }).ok, false);
  });

  await check('共享技能按名字去重合并', async () => {
    const st = state({ shared: { files: [], skills: [{ name: '竞品调研', desc: '本机版本' }] } });
    const incoming = exportBundle(state({ shared: { files: [], skills: [{ name: '竞品调研', desc: '别的版本' }, { name: '写周报' }] } }), { mode: 'config' });
    const r = importBundle(incoming, st, { strategy: 'merge' });
    const names = r.state.shared.skills.map((s) => s.name);
    assert.deepStrictEqual(names.sort(), ['写周报', '竞品调研']);
    assert.strictEqual(r.state.shared.skills.find((s) => s.name === '竞品调研').desc, '本机版本');
  });

  await check('导入后的状态是副本，不改调用方对象', async () => {
    const local = state();
    const snapshot = JSON.stringify(local);
    importBundle(exportBundle(state({ bots: [bot({ id: 'x_1' })] }), { mode: 'config' }), local, { strategy: 'merge' });
    assert.strictEqual(JSON.stringify(local), snapshot);
  });

  await check('config replace 往返保留同名本地文件内容、独有文件及渠道私有字段', async () => {
    const local = state();
    local.bots[0].files.push({ id: 'local-only', name: '私有.txt', content: 'local bytes', size: 11, ts: 3, localPath: '/private/local' });
    local.bots[0].channels.telegram.allowedChatIds = ['123'];
    const bundle = exportBundle(state({ bots: [bot({ files: [{ id: 'other-id', name: '竞品.md', content: 'remote bytes', size: 999, ts: 99 }] })] }), { mode: 'config' });
    const snapshot = JSON.stringify(local);
    const result = importBundle(bundle, local, { strategy: 'replace', overwriteFiles: true });
    assert.strictEqual(result.state.bots[0].files.find((f) => f.name === '竞品.md').content, 'A 199');
    assert.deepStrictEqual(result.state.bots[0].files.find((f) => f.name === '私有.txt'), local.bots[0].files[1]);
    assert.deepStrictEqual(result.state.bots[0].channels.telegram, local.bots[0].channels.telegram);
    assert.strictEqual(result.report.filePolicy, 'preserve-local'); assert.deepStrictEqual(result.report.filesOverwritten, []);
    assert.strictEqual(JSON.stringify(local), snapshot);
  });

  await check('full replace 默认保留本地内容，单独显式 overwriteFiles 才覆盖包内内容', async () => {
    const local = state();
    const bundle = exportBundle(state({ bots: [bot({ files: [{ id: 'f1', name: '竞品.md', content: 'remote bytes', size: 12, ts: 8 }] })] }), { mode: 'full' });
    const preserved = importBundle(bundle, local, { strategy: 'replace' });
    assert.strictEqual(preserved.state.bots[0].files[0].content, 'A 199');
    const replaced = importBundle(bundle, local, { strategy: 'replace', overwriteFiles: true });
    assert.strictEqual(replaced.state.bots[0].files[0].content, 'remote bytes');
    assert.strictEqual(replaced.report.filePolicy, 'overwrite-from-full');
    assert.deepStrictEqual(replaced.report.filesOverwritten, ['竞品.md']);
    assert.deepStrictEqual(replaced.state.bots[0].messages, local.bots[0].messages);
    assert.deepStrictEqual(replaced.state.bots[0].memory.journal, local.bots[0].memory.journal);
  });

  await check('full 包缺失 content 不会冒充空内容覆盖；明确空字符串可覆盖', async () => {
    const bundle = exportBundle(state(), { mode: 'full' }); delete bundle.bots[0].files[0].content;
    assert.strictEqual(importBundle(bundle, state(), { strategy: 'replace', overwriteFiles: true }).state.bots[0].files[0].content, 'A 199');
    bundle.bots[0].files[0].content = '';
    assert.strictEqual(importBundle(bundle, state(), { strategy: 'replace', overwriteFiles: true }).state.bots[0].files[0].content, '');
  });

  await check('Agent 可选模型配置安全往返，ACP 探测结果不跨设备信任', async () => {
    for (const model of ['provider/gpt-5.6-sol', 'a'.repeat(120), '--unsafe', 'bad;command', 'a'.repeat(121), '', 123]) {
      const valid = typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(model);
      const original = state({ bots: [bot({ agent: { id: 'codex', name: 'Codex', transport: 'cli', model, acpSupported: true } })] });
      const bundle = exportBundle(original, { mode: 'config' });
      assert.strictEqual(bundle.bots[0].agent.model, valid ? model : undefined);
      assert.strictEqual(bundle.bots[0].agent.acpSupported, undefined);
      const imported = importBundle(bundle, { bots: [] }, { strategy: 'merge' });
      assert.strictEqual(imported.state.bots[0].agent.model, valid ? model : undefined);
      assert.strictEqual(imported.state.bots[0].agent.acpSupported, undefined);
    }
  });

  await check('不同Bot的模型与Harness独立往返，旧配置包不清除现有Harness', async () => {
    const original = state({ bots: [bot({ id: 'pi_bot', model: 'deepseek-fixture', providerId: 'ds', harness: 'pi' }), bot({ id: 'legacy_bot', model: 'qwen-fixture', providerId: 'ali', harness: 'legacy' })] });
    const bundle = exportBundle(original, { mode: 'config' });
    const restored = importBundle(bundle, { bots: [] }, { strategy: 'merge' });
    assert.deepStrictEqual(restored.state.bots.map(b => [b.id,b.model,b.providerId,b.harness]), original.bots.map(b => [b.id,b.model,b.providerId,b.harness]));
    const old = exportBundle(state({ bots: [bot({ id: 'pi_bot' })] }), { mode: 'config' });
    delete old.bots[0].harness;
    const replaced = importBundle(old, original, { strategy: 'replace' });
    assert.strictEqual(replaced.state.bots[0].harness, 'pi');
    const future = exportBundle(state({ bots: [bot({ harness: 'future-driver' })] }), { mode: 'config' });
    assert.strictEqual(importBundle(future, { bots: [] }).state.bots[0].harness, 'future-driver');
  });

  return results;
}

module.exports = { run };
