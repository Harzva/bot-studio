'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { _electron } = require('playwright-core');
const { createIsolatedUiHome } = require('./full-integration-candidate-helper');
const { gracefulClose, until } = require('./org-chart-fixtures');
const { Store } = require('../src/store');
const { createBotPageStore } = require('../src/bot-page-store');
const { prepareUnifiedProfile } = require('../src/unified-workspace-profile');

const root = path.resolve(__dirname, '..');
const taskRoot = path.dirname(root);
const out = process.env.OPENBOT_REVIEW_EVIDENCE;
const appPath = process.env.OPENBOT_REVIEW_APP;
const sourceRun = process.env.OPENBOT_REVIEW_SOURCE === '1';
const owner = 'owner_review_fixture';
const reviewerA = 'reviewer_fixture_a';
const reviewerB = 'reviewer_fixture_b';
const sourceReply = 'reply_fixture_page';
const title = 'Release plan fixture';
const catalogId = 'https://github.com/Harzva/A2Page/catalogs/page-v1';
const selected = 'Canary before full release';
const other = 'Check database rollback';
const userSuggestions = ['Adopt user note one', 'Adopt user note two'];
const checklistLabel = 'Verify existing chat checklist';

function surface(text) {
  return { version: '1.0', createSurface: { surfaceId: 'page', catalogId, components: [
    { id: 'root', component: 'Column', children: ['first', 'second'] },
    { id: 'first', component: 'Text', text },
    { id: 'second', component: 'Text', text: 'Verify restore and restart.' },
  ] } };
}

function responseText(draft) {
  return 'Plan saved.\n\n```a2page\n' + JSON.stringify(draft) + '\n```';
}

function existingChecklist() {
  const snapshot = surface('Checklist kept in the chat.');
  const { createSurface } = snapshot;
  createSurface.components[0].children.push('check');
  createSurface.components.push({ id: 'check', component: 'CheckBox', label: checklistLabel, value: { '@path': '/checked' } });
  createSurface.dataModel = { checked: false };
  return 'Existing checklist\n\n```a2ui\n' + JSON.stringify(snapshot) + '\n```';
}

function modelServer(calls, race) {
  return http.createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    if (!/\/chat\/completions$/.test(request.url)) { response.writeHead(404).end(); return; }
    const input = JSON.parse(raw);
    calls.push(input);
    if (JSON.stringify(input.messages).includes('REVISION_RACE_FIXTURE')) await race;
    let text;
    if (input.model.startsWith('review-fixture-')) {
      const payload = JSON.parse(input.messages.at(-1).content);
      text = JSON.stringify([{ blockKey: payload.blocks[0].blockKey,
        comment: input.model === 'review-fixture-a' ? selected : other }]);
    } else {
      text = responseText({ title, surface: surface('Deploy to 10% first, then verify.') });
    }
    if (input.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const value of [{ delta: { role: 'assistant', content: text }, finish_reason: null },
        { delta: {}, finish_reason: 'stop' }]) {
        response.write('data: ' + JSON.stringify({ id: 'fixture', choices: [{ index: 0, ...value }] }) + '\n\n');
      }
      response.end('data: [DONE]\n\n');
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: 'fixture', model: input.model,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }));
    }
  });
}

function bot(id, name, model, avatar) {
  return { id, name, model, avatar, color: '#2878f2', harness: 'legacy', executionLocation: 'local',
    toolsEnabled: false, agent: null, messages: [], files: [], skills: [], channels: {},
    memory: { profile: 'PRIVATE_HISTORY_FIXTURE', journal: [] } };
}

async function main() {
  assert(/^\/Volumes\/SanDisk\/OpenBot\/(?:a2page-cross-bot-review|formal-unified)-/.test(taskRoot));
  assert(out?.startsWith(taskRoot + '/') && process.env.TMPDIR?.startsWith(taskRoot + '/'));
  if (!sourceRun) {
    assert(appPath?.startsWith('/Volumes/SanDisk/OpenBot/build-runs/') && appPath.endsWith('/Bot Studio.app'));
    assert.equal(await fs.realpath(appPath), appPath);
  }
  const { env, profile } = createIsolatedUiHome('page-review-native-');
  const store = createBotPageStore({ home: profile, assertBot: id => assert.equal(id, owner) });
  const seed = { title, surface: surface('Deploy Friday.') };
  const page = await store.commit(owner, sourceReply, { type: 'create' }, seed);
  const author = bot(owner, 'Release author', 'owner-fixture', 'orbit');
  const first = bot(reviewerA, 'Same name', 'review-fixture-a', 'orbit');
  const second = bot(reviewerB, 'Same name', 'review-fixture-b', 'sprout');
  author.messages.push({ id: sourceReply, role: 'bot', text: responseText(seed), ts: Date.now() });
  author.messages.push({ id: 'reply_fixture_inline', role: 'bot', text: existingChecklist(), ts: Date.now() });
  first.messages.push({ id: 'private_fixture', role: 'user', text: 'REVIEWER_HISTORY_FIXTURE', ts: Date.now() });
  assert.equal(new Store(profile).save({ bots: [author, first, second], activeId: owner, view: 'chat',
    botMode: 'all', shared: { files: [], skills: [] } }).ok, true);
  const calls = [], errors = [];
  let releaseRace;
  const race = new Promise(resolve => { releaseRace = resolve; });
  const server = modelServer(calls, race);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  let app;
  async function launch() {
    app = await _electron.launch({
      executablePath: sourceRun ? require('electron') : path.join(appPath, 'Contents/MacOS/Bot Studio'),
      args: [...(sourceRun ? [root] : []), '--use-mock-keychain'], cwd: root, env, timeout: 45000,
    });
    const identity = await app.evaluate(({ app }) => ({
      asar: app.getAppPath(), profile: app.getPath('userData'), packaged: app.isPackaged,
    }));
    assert.deepEqual(identity, { asar: sourceRun ? root : appPath + '/Contents/Resources/app.asar', profile, packaged: !sourceRun });
    const win = await until(() => app.windows().find(window => window.url().endsWith('/renderer/index.html')), 'workspace window', 30000);
    win.on('pageerror', error => errors.push(error.message));
    await win.locator('#chat-input').waitFor({ timeout: 20000 });
    return { win, identity };
  }
  async function close() {
    const child = app;
    app = null;
    assert.equal((await gracefulClose(child, out, { timeoutMs: 60000 })).graceful, true);
  }
  const request = (win, action, extra = {}) => win.evaluate(input => window.grokbot.reviewBotPage(input),
    { action, ownerBotId: owner, pageId: page.id, revision: 1, ...extra });
  try {
    await fs.writeFile(path.join(profile, 'config.json'), JSON.stringify({ apiKey: 'FIXTURE_NETWORK_KEY',
      baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', model: 'owner-fixture', profiles: [], activeProfileId: '' }));
    await fs.writeFile(path.join(profile, 'ui-appearance.json'), JSON.stringify({ schema: 1, language: 'zh-CN', theme: 'light' }));
    await prepareUnifiedProfile({ home: profile, archiveRoot: profile + '.unified-recovery',
      upgradeOwnerStores: true, isBoundaryHeld: () => true });
    const { win, identity } = await launch();
    const initial = await request(win, 'get');
    assert.deepEqual(initial.comments, []);
    assert.deepEqual(initial.requests, []);
    const checklist = win.getByRole('checkbox', { name: checklistLabel });
    await checklist.waitFor();
    assert.equal(await checklist.isChecked(), false);
    await checklist.check();
    assert.equal(await checklist.isChecked(), true);
    const listed = initial.reviewers.filter(row => [reviewerA, reviewerB].includes(row.id));
    assert.equal(listed.length, 2);
    assert(listed.every(row => row.eligible));
    assert.notEqual(listed[0].disambiguator, listed[1].disambiguator);
    assert.equal(calls.length, 0);
    await assert.rejects(request(win, 'start', { reviewerId: owner, requestId: randomUUID() }));
    await request(win, 'comment', { blockKey: initial.blocks[1].blockKey, comment: 'OWNER_COMMENT_FIXTURE' });
    const confirmation = id => listed.find(entry => entry.id === id).confirmation;
    await assert.rejects(request(win, 'start', { reviewerId: reviewerA, requestId: randomUUID(), confirmation: '0'.repeat(64) }));
    assert.equal(calls.length, 0);
    const dedupe = { reviewerId: reviewerA, requestId: randomUUID(), confirmation: confirmation(reviewerA) };
    await Promise.all([request(win, 'start', dedupe), request(win, 'start', dedupe)]);
    await request(win, 'start', { reviewerId: reviewerB, requestId: randomUUID(), confirmation: confirmation(reviewerB) });
    const saved = await until(async () => {
      const loaded = await request(win, 'get');
      return loaded.comments.length === 3 && loaded;
    }, 'two Bot comments and one user comment', 20000);
    assert.deepEqual(saved.comments.filter(row => row.actor.kind === 'bot').map(row => row.actor.botId).sort(), [reviewerA, reviewerB]);
    assert.equal(saved.comments.filter(row => row.actor.kind === 'user').length, 1);
    for (const comment of userSuggestions) {
      await request(win, 'comment', { blockKey: initial.blocks[0].blockKey, comment });
    }
    const reviewCalls = calls.filter(call => call.model.startsWith('review-fixture-'));
    assert.equal(reviewCalls.length, 2);
    for (const call of reviewCalls) {
      assert.deepEqual(call.messages.map(row => row.role), ['system', 'user']);
      assert.equal(call.tools, undefined);
      assert.doesNotMatch(JSON.stringify(call.messages), /PRIVATE_HISTORY_FIXTURE|REVIEWER_HISTORY_FIXTURE|OWNER_COMMENT_FIXTURE/);
    }
    await win.locator('#messages .ob-page-chat-card button').first().click();
    const panel = win.locator('#bot-pages-panel');
    await panel.getByRole('button', { name: /^审阅$|^Review$/ }).click();
    await panel.getByText(selected, { exact: true }).waitFor();
    await panel.getByText(other, { exact: true }).waitFor();
    await panel.getByText(selected, { exact: true }).scrollIntoViewIfNeeded();
    await win.screenshot({ path: path.join(out, 'page-review.png'), animations: 'disabled' });
    await panel.getByRole('checkbox', { name: /Canary before full release/ }).check();
    for (const comment of userSuggestions) await panel.getByRole('checkbox', { name: new RegExp(comment) }).check();
    const adopt = panel.getByRole('button', { name: /采纳|Apply/ });
    await adopt.scrollIntoViewIfNeeded();
    await win.screenshot({ path: path.join(out, 'page-review-adopt.png'), animations: 'disabled' });
    await adopt.click();
    await until(async () => (await win.evaluate(args => window.grokbot.openBotPage(...args), [owner, page.id])).revision === 2,
      'same page received revision two', 30000);
    const authorCall = calls.find(call => call.model === 'owner-fixture' && JSON.stringify(call.messages).includes(selected));
    assert(authorCall);
    assert.doesNotMatch(JSON.stringify(authorCall.messages), /Check database rollback|OWNER_COMMENT_FIXTURE/);
    for (const comment of userSuggestions) assert(JSON.stringify(authorCall.messages).includes(comment));
    await win.locator(`.bot-item[data-id="${reviewerA}"] .bot-select`).first().click();
    const settings = win.locator('#bot-pane-tab-profile');
    if (!(await settings.isVisible())) await win.locator('#btn-bot-sessions').click();
    await settings.click();
    const advanced = win.locator('#inspector-advanced-toggle');
    if (await advanced.getAttribute('aria-expanded') === 'false') await advanced.click();
    const danger = win.locator('#inspector-danger');
    if (await danger.getAttribute('open') === null) await danger.locator('summary').click();
    await win.locator('#btn-del').click();
    await win.locator('#del-yes').click();
    await until(() => !(new Store(profile).load().bots.some(bot => bot.id === reviewerA)), 'reviewer removed from the isolated profile', 15000);
    await close();
    const restarted = (await launch()).win;
    const prior = await request(restarted, 'get', { revision: 2 });
    assert.equal(prior.comments.length, 5);
    assert(prior.comments.every(row => row.revision === 1));
    const deletedReviewer = prior.comments.find(row => row.actor.botId === reviewerA);
    assert.equal(deletedReviewer.actor.name, 'Same name');
    assert.equal(deletedReviewer.comment, selected);
    assert.equal(prior.reviewers.some(row => row.id === reviewerA), false);
    const callsBeforeConflict = calls.length;
    await assert.rejects(request(restarted, 'adopt', { commentIds: [saved.comments[0].id] }), /页面版本已更新/);
    assert.equal(calls.length, callsBeforeConflict);
    await restarted.locator('#messages .ob-page-chat-card button').first().click();
    const currentPanel = restarted.locator('#bot-pages-panel');
    await currentPanel.getByText('Deploy to 10% first, then verify.', { exact: true }).waitFor();

    await request(restarted, 'comment', { revision: 2, blockKey: prior.blocks[0].blockKey, comment: 'REVISION_RACE_FIXTURE' });
    await currentPanel.getByRole('button', { name: /^审阅$|^Review$/ }).click();
    await currentPanel.getByRole('checkbox', { name: /REVISION_RACE_FIXTURE/ }).check();
    await currentPanel.getByRole('button', { name: /采纳|Apply/ }).click();
    await until(() => calls.some(call => call.model === 'owner-fixture' && JSON.stringify(call.messages).includes('REVISION_RACE_FIXTURE')),
      'owner update reached the model before competing write', 20000);
    // Simulate a competing valid page commit with only fixture data.
    await store.commit(owner, 'reply_concurrent_fixture', { type: 'update', id: page.id, revision: 2 },
      { title, surface: surface('Competing update is the latest.') });
    releaseRace();
    await currentPanel.getByText(/改版未保存|update was not saved/).waitFor({ timeout: 25000 });
    const newest = await store.get(owner, page.id);
    assert.equal(newest.revision, 3);
    assert.equal(newest.surface.createSurface.components[1].text, 'Competing update is the latest.');

    await currentPanel.getByRole('button', { name: /打开最新版|Open latest revision/ }).click();
    await currentPanel.getByText('Competing update is the latest.', { exact: true }).waitFor();
    await currentPanel.getByRole('combobox', { name: /批注段落|Paragraph to comment on/ }).selectOption('b3_1');
    await currentPanel.getByRole('textbox', { name: /你的批注|Your comment/ }).fill('ADMISSION_RACE_FIXTURE');
    await currentPanel.getByRole('button', { name: /保存批注|Save comment/ }).click();
    await currentPanel.getByRole('checkbox', { name: /ADMISSION_RACE_FIXTURE/ }).check();
    await app.evaluate(({ app }) => {
      const fromApp = process.getBuiltinModule('node:module').createRequire(app.getAppPath() + '/main.js');
      const { LocalExecutionHost } = fromApp('./src/execution-hosts');
      const { prototype } = LocalExecutionHost;
      const original = prototype.runAgentTask;
      prototype.runAgentTask = async function(options, ...rest) {
        if (options.messages?.some(row => row.role === 'user' && row.content.includes('ADMISSION_RACE_FIXTURE'))) {
          prototype.runAgentTask = original;
          await new Promise(resolve => { globalThis.releaseReviewAdmissionFixture = resolve; });
        }
        return original.call(this, options, ...rest);
      };
    });
    const callsBeforeAdmission = calls.length;
    await currentPanel.getByRole('button', { name: /采纳|Apply/ }).click();
    await until(() => app.evaluate(() => typeof globalThis.releaseReviewAdmissionFixture === 'function'),
      'adoption passed preflight and reached the execution host before dispatch', 15000);
    await store.commit(owner, 'reply_admission_fixture', { type: 'update', id: page.id, revision: 3 },
      { title, surface: surface('Updated before model admission.') });
    await app.evaluate(() => { globalThis.releaseReviewAdmissionFixture(); delete globalThis.releaseReviewAdmissionFixture; });
    await currentPanel.getByText(/改版未保存|update was not saved/).waitFor({ timeout: 20000 });
    assert.equal(calls.length, callsBeforeAdmission);
    assert.equal(await currentPanel.getByRole('checkbox', { name: /ADMISSION_RACE_FIXTURE/ }).isChecked(), true);
    const latest = await store.get(owner, page.id);
    assert.equal(latest.revision, 4);
    assert.equal(latest.surface.createSurface.components[1].text, 'Updated before model admission.');
    await currentPanel.getByRole('button', { name: /打开最新版|Open latest revision/ }).click();
    await currentPanel.getByText('Updated before model admission.', { exact: true }).waitFor();
    await currentPanel.locator('#ob-page-request').fill('Use the ordinary page update entry.');
    await currentPanel.locator('#ob-page-request-submit').click();
    await until(async () => (await store.get(owner, page.id)).revision === 5,
      'ordinary page update saves the original page after safe rejection', 30000);
    const currentMessages = new Store(profile).load().bots.find(row => row.id === owner).messages;
    assert.doesNotMatch(JSON.stringify(currentMessages.filter(row => row.role === 'user')), /Canary before full release|REVISION_RACE_FIXTURE|ADMISSION_RACE_FIXTURE/);
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(out, 'packaged-review.json'), JSON.stringify({
      identity, scenarios: ['A02', 'A03', 'A04', 'A05', 'A06', 'A09', 'A10', 'A13', 'A14', 'A15', 'A16'], reviewCalls: reviewCalls.length,
      historyAfterRestart: prior.comments.length, pageId: page.id, adoptedRevision: 2, finalRevision: 5,
    }, null, 2) + '\n');
    await close();
  } finally {
    releaseRace();
    if (app) {
      await app.evaluate(() => globalThis.releaseReviewAdmissionFixture?.()).catch(() => {});
      await close();
    }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
