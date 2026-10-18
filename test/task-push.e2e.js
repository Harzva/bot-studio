#!/usr/bin/env node
'use strict';
/**
 * 派单推送的真 Electron 端到端：派单跑完 → 群里收到一条。
 *
 * 验的是整条链，而不是某一段：
 *   界面点「派单」→ 主进程跑本机执行器 → 结果回写会话 → 自动推群 → 真实 HTTP 到达「群」
 *
 * 三个最容易错、也最容易「测不出来」的点：
 *   1. 冷启动会把上次的终态任务补写进会话 —— 但**不能**再推一遍（群里不该出现旧结论）；
 *   2. 关掉开关后不再推，但手动「发测试消息」仍然可用；
 *   3. 群里那条消息要短，且不能带 webhook 地址里的 key。
 *
 * 不用真实企业微信/钉钉/飞书租户（需要管理员权限），用本机 HTTP 当「群」。
 *
 *   env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS NODE_PATH=<playwright> node test/task-push.e2e.js
 */
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { _electron } = require('playwright-core');

const root = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-taskpush-user-'));
const SECRET = 'PUSH-HOOK-KEY-MUST-STAY-LOCAL-3d81';
const results = [];
const record = (name, ok) => { assert(ok, name); results.push(name); console.log('PASS | ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, timeout = 20000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn()) return; await sleep(100); }
  throw new Error('Timeout: ' + label);
}

async function hookServer() {
  const received = [];
  const state = { fail: false };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      received.push({ body: JSON.parse(raw || '{}') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state.fail ? { errcode: 93000, errmsg: 'invalid webhook url' } : { errcode: 0, errmsg: 'ok' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/cgi-bin/webhook/send?key=' + SECRET,
    received,
    text: (i) => ((received[i] || {}).body || {}).text || {},
    set: (patch) => Object.assign(state, patch),
    close: () => new Promise((r) => server.close(r))
  };
}

/** 本机执行器替身：读 stdin，写一个产物文件，最后给「## 结论」 */
function writeFixtureAgent() {
  const file = path.join(dir, 'fixture-worker');
  fs.writeFileSync(file, [
    '#!/usr/bin/env node',
    'if (process.argv.includes("--version")) { console.log("fixture 1.0"); process.exit(0); }',
    'let raw = "";',
    'process.stdin.on("data", (c) => { raw += c; });',
    'process.stdin.on("end", () => {',
    '  // 700ms：让「一次交办三件」时后两件真的排在队里（否则第一件在派第二件前就跑完了，',
    '  // 攒批就永远等不到队列非空 —— 那是测试不可观察，不是功能不生效）',
    '  setTimeout(() => {',
    '    try { require("fs").writeFileSync("fixture-result.txt", "FIXTURE"); } catch (e) {}',
    '    console.log("## 结论");',
    '    console.log("FIXTURE_TASK_FINISHED，任务书长度 " + String(raw).length + " 字");',
    '  }, 700);',
    '});',
    ''
  ].join('\n'), { mode: 0o700 });
  return file;
}

(async () => {
  const hook = await hookServer();
  const fake = writeFixtureAgent();
  const env = { ...process.env, OPENBOT_USERDATA: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const executable = process.env.OPENBOT_APP_BIN || '';
  const launch = () => _electron.launch({
    executablePath: executable || require('electron'),
    args: executable ? [] : [root],
    cwd: root, env, timeout: 20000
  });

  let app;
  try {
    app = await launch();
    const page = await app.firstWindow();
    await page.waitForSelector('.bot-item');
    const botId = await page.evaluate(async () => (await window.grokbot.loadState()).bots[0].id);

    // 注入一个只存在这个测试进程里的执行器：不调模型、不碰真实账号
    await app.evaluate(({ app: electronApp }, bin) => {
      const load = process.mainModule ? process.mainModule.require.bind(process.mainModule)
        : process.getBuiltinModule('module').createRequire(electronApp.getAppPath() + '/package.json');
      load(electronApp.getAppPath() + '/src/agents').CATALOG.push({ id: 'fixture-worker', name: '本机测试执行器', bin, cli: { args: [], stdin: true } });
    }, fake);
    record('真实 App 启动，并注入本机测试执行器', typeof botId === 'string' && botId.length > 0);

    // 绑群、开关、手动发送都走 IPC：这个 e2e 验的是「派单结束 → 真的推到群」这条链，
    // 不是某个面板长什么样。渲染层正在被反复改造（面板折叠、改名），拿选择器当断言的
    // 测试会天天红，红久了就没人看了。
    const bind = await page.evaluate(({ id, url }) => window.grokbot.bindWebhook(id, { platform: 'wecom', url }),
      { id: botId, url: hook.url });
    record('绑定群机器人成功，且默认就开「派单结束推送到群」', bind.ok === true && bind.pushTasks === true);

    // 派一件活：这一步必须把结论推出去
    const dispatchOn = (pg) => async (title, instruction) => {
      const r = await pg.evaluate(({ id, title, instruction }) => window.grokbot.dispatchTask({
        botId: id, agentId: 'fixture-worker', title, instruction
      }), { id: botId, title, instruction });
      if (!r || !r.ok) throw new Error('派单失败：' + ((r && r.message) || '未知原因'));
      return r;
    };
    const dispatch = dispatchOn(page);
    await dispatch('整理本周纪要', '把本周的会议要点整理成三条结论');
    await until(() => hook.received.length === 1, '群收到派单结论');
    const pushed = hook.text(0).content || '';
    record('派单跑完自动推了一条到群（真实 HTTP）', hook.received.length === 1);
    record('推文说清谁、成没成、哪件任务', /【OpenBot · .+】派单完成：整理本周纪要/.test(pushed));
    record('推文带执行者给的结论，而不是整段过程', /FIXTURE_TASK_FINISHED/.test(pushed));
    record('推文里没有 webhook 地址的 key', !pushed.includes(SECRET) && !JSON.stringify(hook.received[0]).includes('key='));

    // 落盘证据：任务上留了 push 印记，渠道里记了推送计数
    const tasksRaw = () => JSON.parse(fs.readFileSync(path.join(dir, 'tasks.json'), 'utf8')).tasks;
    // 请求到达 ≠ 印记已落盘（推送成功后主进程才写 tasks.json），要等结果而不是等运气
    await until(() => {
      const m = tasksRaw().find((t) => t.title === '整理本周纪要');
      return !!(m && m.push && m.push.ok === true);
    }, '任务上留下「已推」印记');
    const pushMark = tasksRaw().find((t) => t.title === '整理本周纪要');
    record('任务记录里留下「已推」印记（冷启动判重靠它）', !!(pushMark && pushMark.push && pushMark.push.ok === true));
    const channelsRaw = fs.readFileSync(path.join(dir, 'channels.json'), 'utf8');
    const channels = JSON.parse(channelsRaw);
    record('渠道状态记下推送计数，且没有明文地址',
      channels.bots[botId].webhook.pushCount === 1 && !channelsRaw.includes(SECRET));
    const botsRaw = fs.readFileSync(path.join(dir, 'bots.json'), 'utf8');
    record('bots.json（渲染层整体回存）不含明文地址', !botsRaw.includes(SECRET));

    // 关掉开关：第二次派单只回写会话，不再推
    const off = await page.evaluate((id) => window.grokbot.setWebhookPush(id, false), botId);
    record('关掉开关后推送状态如实变成「关」', off.ok === true && off.pushTasks === false);
    await dispatch('关掉推送后的任务', '这一件只回写会话，不该推到群里');
    await until(async () => tasksRaw().some((t) => t.title === '关掉推送后的任务' && t.status === 'done'), '第二个任务完成');
    await sleep(1200);   // 留出「如果推了就会到」的窗口
    record('关掉开关后不再自动推（群里没有第二条）', hook.received.length === 1);
    record('关掉推送不影响任务本身：结论照样回写会话',
      await page.evaluate(async () => {
        const s = await window.grokbot.loadState();
        return s.bots[0].messages.some((m) => m && m.kind === 'task' && /FIXTURE_TASK_FINISHED/.test(m.text || ''));
      }));

    // 手动发送仍然可用（关的是「自动推」，不是通道）
    const beforeManual = hook.received.length;
    const manual = await page.evaluate((id) => window.grokbot.sendWebhook(id, '手动发一条还是可以的'), botId);
    await until(() => hook.received.length > beforeManual, '手动测试消息仍然发得出去');
    record('开关只关自动推送，手动发测试消息仍然可用', manual.ok === true && hook.received.length === beforeManual + 1);

    // 重新打开开关再冷启动：旧任务不能被重推一遍
    await page.evaluate((id) => window.grokbot.setWebhookPush(id, true), botId);
    const beforeRestart = hook.received.length;
    await app.close();
    app = await launch();
    const page2 = await app.firstWindow();
    await page2.waitForSelector('.bot-item');
    // 重启后是新进程：执行器替身要重新注入一次（上一次注入只活在那个进程里）
    await app.evaluate(({ app: electronApp }, bin) => {
      const load = process.mainModule ? process.mainModule.require.bind(process.mainModule)
        : process.getBuiltinModule('module').createRequire(electronApp.getAppPath() + '/package.json');
      load(electronApp.getAppPath() + '/src/agents').CATALOG.push({ id: 'fixture-worker', name: '本机测试执行器', bin, cli: { args: [], stdin: true } });
    }, fake);
    await sleep(3000);
    record('冷启动补写会话时不会把旧结论再推一遍', hook.received.length === beforeRestart);
    const reloaded = JSON.parse(fs.readFileSync(path.join(dir, 'channels.json'), 'utf8'));
    record('冷启动后推送开关与计数都还在',
      reloaded.bots[botId].webhook.pushTasks === true && reloaded.bots[botId].webhook.pushCount === 1);
    await page2.locator('.bot-item[data-id="' + botId + '"]').click();
    const st2 = await page2.evaluate((id) => window.grokbot.pushStatus(id), botId);
    record('重启后推送状态还在：开关开着、按消息计数「已推 1 条」，手动测试不算推送',
      st2.push.channel === 'webhook' && st2.push.webhook.count === 1 && st2.push.webhook.enabled === true);

    /* 推送重投：群里挂掉时结论不能「就这么没了」 */
    const channelsNow = () => JSON.parse(fs.readFileSync(path.join(dir, 'channels.json'), 'utf8'));
    const outboxOf = () => (channelsNow().bots[botId].pushOutbox || []);
    hook.set({ fail: true });
    await dispatchOn(page2)('群里挂掉的那一件', '这一件跑完时群是坏的，结论要自己补发');
    await until(() => tasksRaw().some((t) => t.title === '群里挂掉的那一件' && t.status === 'done'), '任务本身跑完', 30000);
    await until(() => outboxOf().length === 1, '推不出去的结论进了重投队列', 15000);
    const queued = outboxOf()[0];
    record('群推失败：结论进重投队列，而不是消失',
      queued.channel === 'webhook' && /群里挂掉的那一件/.test(queued.text || ''));
    record('重投队列里不带 webhook 的 key（channels.json 会被界面读）',
      !JSON.stringify(queued).includes(SECRET));
    const early = await page2.evaluate(() => window.grokbot.retryPush());
    record('退避期内不重投（同一拍不连撞坏掉的群）', early.ok && early.tried === 0);
    hook.set({ fail: false });
    await sleep(5600);   // 等过首轮 5 秒退避
    const again = await page2.evaluate(() => window.grokbot.retryPush());
    record('网络恢复后重投成功：这一条真的补到了群里',
      again.ok && again.tried === 1 && again.sent === 1 && outboxOf().length === 0);
    record('补发之后推送计数与任务印记都跟着更新',
      channelsNow().bots[botId].webhook.pushCount === 2 &&
      !!(tasksRaw().find((t) => t.title === '群里挂掉的那一件') || {}).push?.ok);

    /* 攒批：一次交办三件 → 群里只该有一条摘要，而不是三条 */
    const beforeBatch = hook.received.length;
    const batchTitles = ['批量甲', '批量乙', '批量丙'];
    await page2.evaluate(async ({ botId: id, titles }) => {
      for (const title of titles) {
        const r = await window.grokbot.dispatchTask({ botId: id, agentId: 'fixture-worker', title, instruction: '批量场景：' + title });
        if (!r || !r.ok) throw new Error('派单失败：' + ((r && r.message) || '未知原因'));
      }
    }, { botId, titles: batchTitles });
    record('三件活真的排在同一个机器人的队列里（不是并发跑完的）',
      tasksRaw().filter((t) => batchTitles.includes(t.title) && (t.status === 'queued' || t.status === 'running')).length >= 2);

    // 第一件跑完时队列还满着：这时候不该发 —— 否则又回到「一件一条」
    await sleep(1100);
    record('队列还没空就先攒着，不急着发第一条', hook.received.length === beforeBatch);

    await until(() => tasksRaw().filter((t) => batchTitles.includes(t.title) && t.status === 'done').length === 3, '三件都跑完', 30000);
    await until(() => hook.received.length > beforeBatch, '群里收到这批的摘要', 15000);
    const digest = (hook.text(hook.received.length - 1) || {}).content || '';
    record('三件活合成一条推文（群里只多了一条）', hook.received.length === beforeBatch + 1);
    record('摘要说清几件、几成几败', /3 件派单结束：3 完成/.test(digest));
    record('摘要逐件点名，每件只占一行（不倒整篇正文）',
      batchTitles.every((t) => digest.includes(t)) &&
      /1\. 批量甲 — /.test(digest) && /3\. 批量丙 — /.test(digest) &&
      digest.split('\n').length <= 10);
    record('一条摘要只计一次推送（界面「已推 N 条」按消息算）',
      channelsNow().bots[botId].webhook.pushCount === 3);
    record('三件任务都留下「已推」印记，且标明这一批有几件',
      tasksRaw().filter((t) => batchTitles.includes(t.title)).every((t) => t.push && t.push.ok === true && t.push.batch === 3));

    console.log('\n' + results.length + '/' + results.length + ' passed');
    console.log('evidence: ' + dir);
    await app.close();
    await hook.close();
  } catch (e) {
    console.error('FAIL | ' + e.message);
    try { await app.close(); } catch (_) {}
    try { await hook.close(); } catch (_) {}
    process.exit(1);
  }
})();
