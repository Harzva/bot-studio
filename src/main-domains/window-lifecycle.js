'use strict';

const path = require('node:path');
const planProvider = require('../chatgpt-plan-provider');

function createWindowLifecycleDomain(mainCtx) {
  const APP_ROOT = mainCtx.__dirname || path.resolve(__dirname, '..', '..');
  async function describeScreen(botId, model, prompt) {
    const bot = mainCtx.desktopTools.bot(botId);
    const eff = mainCtx.config.effective(bot.providerId);
    if (!eff.apiKey) return { ok: false, message: '还没有配置模型，看一眼需要视觉模型' };
  
    mainCtx.toolHistory.record({ botId, type: 'share-screen', name: 'screen_describe', decision: 'human' });
    const shot = mainCtx.isNodeBot(botId) ? await mainCtx.remoteExecution.screen(botId, 'capture') : await mainCtx.screens.capture(botId, { actor: 'human' });
    if (!shot.ok) return shot;
  
    const ask = String(prompt || '描述这块屏幕：这是什么页面、关键内容是什么、接下来能做什么。中文，120 字以内，只讲图上真有的东西。');
    try {
      const out = await mainCtx.llm.chatOnce({
        apiKey: eff.apiKey,
        baseUrl: eff.baseUrl,
        model: model || 'grok-4',
        maxTokens: 500,
        messages: mainCtx.botDirectoryContext.prepend([
          {
            role: 'system',
            content:
              '你正在看一块虚拟屏幕（无头浏览器）的截图，这就是你的眼睛。' +
              '只描述截图上真实存在的内容，看不清就说看不清，不要脑补。'
          },
          {
            role: 'user',
            content: [
              { type: 'text', text: ask },
              { type: 'image_url', image_url: { url: shot.dataUrl } }
            ]
          }
        ], bot, mainCtx.desktopContextOptions(bot))
      });
      const guarded = mainCtx.guardBotGeneratedResult(botId, { ...out, text: String(out.text || '').trim() });
      return {
        ok: true,
        text: guarded.text,
        outputGuard: guarded.outputGuard,
        usage: out.usage || null,
        shot: {
          path: shot.path,
          bytes: shot.bytes,
          width: shot.width,
          height: shot.height,
          at: shot.at,
          url: shot.url,
          title: shot.title
        }
      };
    } catch (e) {
      return { ok: false, message: mainCtx.guardBotGeneratedOutput(botId, e.message).text };
    }
  }

  async function smokeChat() {
    const before = await mainCtx.win.webContents.executeJavaScript("document.querySelectorAll('.msg').length");
    const message = process.env.GROKBOT_SMOKE_MESSAGE || '你好，用一句话介绍你自己';
    await mainCtx.win.webContents.executeJavaScript(
      "document.querySelector('#chat-input').value=" + JSON.stringify(message) + ";" +
      "document.querySelector('#chat-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));"
    );
    let reply = '';
    const started = Date.now();
    const deadline = Math.min(Number(process.env.GROKBOT_SMOKE_CHAT_TIMEOUT) || 12000, 120000);
    while (Date.now() - started < deadline) {
      await mainCtx.sleep(300);
      const info = await mainCtx.win.webContents.executeJavaScript(
        "({n:document.querySelectorAll('.msg').length, last:(document.querySelector('.msg.bot:last-child')||{}).textContent||'', streaming:!!document.querySelector('.msg.streaming'), btn:(document.querySelector('#btn-send')||{}).getAttribute ? (document.querySelector('#btn-send').getAttribute('aria-label')||'') : '', err:(document.querySelector('.msg.error')||{}).textContent||''})"
      );
      reply = info.last;
      if (info.err) { reply = info.err; break; }
      if (info.n >= before + 2 && !info.streaming && info.btn === '发送' && reply) break;
    }
    // 等一帧稳定再交回，避免截图拿到流式过程中的旧帧
    await mainCtx.sleep(450);
    return { reply, ms: Date.now() - started };
  }

  async function smokeAgentUI() {
    const js = (code) => mainCtx.win.webContents.executeJavaScript(code);
    const out = { rows: 0, names: [], created: '', botCount: 0, badge: '', reply: '', err: '', transport: '' };
    const botCount = async () => js("document.querySelectorAll('.bot-item').length");
    out.botCountBefore = await botCount();
  
    await js("document.querySelector('#btn-agents').click()");
  
    for (let i = 0; i < 60; i++) {
      await mainCtx.sleep(250);
      out.rows = await js("document.querySelectorAll('#agent-mask .aw-candidate-row').length");
      if (!out.rows) out.rows = await js("document.querySelectorAll('#agent-mask [data-aw-bot]').length");
      if (out.rows) break;
    }
    const inventory = await mainCtx.agentWorkspace.snapshot();
    out.rows = inventory.agents.length;
    out.names = inventory.agents.filter(agent => agent.installed).map(agent => agent.name);
  
    if (process.env.GROKBOT_SMOKE_AGENT_SHOT) {
      const img = await mainCtx.win.webContents.capturePage();
      mainCtx.fs.writeFileSync(process.env.GROKBOT_SMOKE_AGENT_SHOT, img.toPNG());
    }
  
    await js("document.querySelector('#aw-onboard').click()");
    for (let i = 0; i < 120; i++) {
      await mainCtx.sleep(250);
      if (await js("document.querySelectorAll('#agent-mask [data-aw-chat]:not(:disabled)').length")) break;
    }
    const bound = await mainCtx.agentWorkspace.snapshot();
    const pick = process.env.GROKBOT_SMOKE_AGENT_ID || '';
    const bot = bound.bots.find(bot => !bot.needsSetup && bot.workspaceBotId && (!pick || bot.agentId === pick));
    out.hasAction = Boolean(bot);
    if (!bot) { out.err = '没有可用的智能体工作空间 Bot'; return out; }
    await js("document.querySelector(" + JSON.stringify('[data-aw-bot="' + bot.id + '"] [data-aw-chat]') + ").click()");
    await mainCtx.sleep(600);
    out.botCount = await botCount();
    out.created = await js("(document.querySelector('.bot-item.active .bname')||{}).textContent||''");
    out.badge = await js("(document.querySelector('#llm-badge')||{}).textContent||''");
    out.transport = await js("(document.querySelector('#cfg-transport')||{}).value||''");
  
    // 发一句话，等智能体回
    await js(
      "(function(){var i=document.querySelector('#chat-input'); i.value='你好';" +
      "i.dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#btn-send').click(); return 'ok';})()"
    );
    for (let i = 0; i < 60; i++) {
      await mainCtx.sleep(250);
      const r = await js(
        "({reply:(document.querySelector('.msg.bot:last-child')||{}).textContent||'', streaming:!!document.querySelector('.msg.streaming'), err:(document.querySelector('.msg.error')||{}).textContent||'', status:(document.querySelector('.msg.status')||{}).textContent||''})"
      );
      if (r.err) { out.err = r.err; break; }
      if (r.reply && !r.streaming) { out.reply = r.reply; break; }
      if (r.status) out.status = r.status;
    }
    await mainCtx.sleep(300);
    return out;
  }

  async function smokeTaskUI() {
    const js = (code) => mainCtx.win.webContents.executeJavaScript(code);
    const out = {
      dispatched: false, sawRunning: false, stripTitle: '', msg: '', tasks: 0,
      taskStatus: '', statusText: '', errors: 0
    };
  
    await js("document.querySelector('#btn-task').click()");
    await mainCtx.sleep(250);
  
    // 等探测 PATH 完成、下拉里有可选项
    for (let i = 0; i < 50; i++) {
      await mainCtx.sleep(200);
      const n = await js("document.querySelectorAll('#task-agent option').length");
      const disabled = await js("(document.querySelector('#task-start')||{}).disabled");
      if (n > 0 && !disabled) break;
    }
  
    await js(
      "(function(){" +
      "document.querySelector('#task-title').value='整理竞品定价表';" +
      "document.querySelector('#task-instruction').value='把三家竞品的定价整理成表格，写到 price.md，并在结论里写清数据来源。';" +
      "var cb=document.querySelector('#task-files input'); if(cb) cb.click();" +
      "document.querySelector('#task-start').click(); return 'ok';})()"
    );
    out.dispatched = true;
  
    // 先看状态条（执行中 / 排队中），再等结果消息
    for (let i = 0; i < 160; i++) {
      await mainCtx.sleep(250);
      const s = await js(
        "({strip:!!document.querySelector('#task-strip .task-item'), sub:(document.querySelector('#task-strip .ti-sub')||{}).textContent||'', title:(document.querySelector('#task-strip .ti-title')||{}).textContent||''})"
      );
      if (s.strip) {
        out.sawRunning = true;
        out.stripTitle = s.title || out.stripTitle;
        out.statusText = s.sub || out.statusText;
      }
      const done = await js(
        "Array.prototype.some.call(document.querySelectorAll('.msg'), function(m){ return m.textContent.indexOf('派单完成') >= 0; })"
      );
      if (done) {
        out.msg = await js(
          "Array.prototype.filter.call(document.querySelectorAll('.msg'), function(m){ return m.textContent.indexOf('派单完成') >= 0; })[0].textContent"
        );
        break;
      }
    }
  
    const info = await js(
      "(async function(){" +
      "var r = await window.grokbot.listTasks((document.querySelector('.bot-item.active')||{dataset:{}}).dataset.id);" +
      "var t = (r&&r.tasks&&r.tasks[0])||null;" +
      "return {tasks:(r&&r.tasks)?r.tasks.length:0, taskStatus:t?t.status:'', errors:document.querySelectorAll('.msg.error').length};" +
      "})()"
    );
    out.tasks = info.tasks;
    out.taskStatus = info.taskStatus;
    out.errors = info.errors;
    await mainCtx.sleep(300);
    return out;
  }

  async function smokeNodeUI(cfg) {
    const js = (code) => mainCtx.win.webContents.executeJavaScript(code);
    const out = {
      connected: false, statusText: '', saved: false, exported: false, exportPath: '',
      pushed: false, pushText: '', vaultAdded: false, vaultCount: 0, vaultPushed: false, toast: ''
    };
    const text = (sel) => js('(document.querySelector(' + JSON.stringify(sel) + ')||{}).textContent||\'\'');
  
    await js("document.querySelector('#btn-settings').click()");
    await mainCtx.sleep(300);
    await js("document.querySelector('#set-node').click()");
    await mainCtx.sleep(700);
  
    await js(
      "(function(){document.querySelector('#node-url').value=" + JSON.stringify(cfg.url) +
      ";document.querySelector('#node-token').value=" + JSON.stringify(cfg.token) + ";return 'ok';})()"
    );
    await js("document.querySelector('#node-test').click()");
  
    for (let i = 0; i < 60; i++) {
      await mainCtx.sleep(250);
      const st = await text('#node-status');
      if (st.indexOf('已连接') >= 0) { out.connected = true; out.statusText = st; break; }
      if (st.indexOf('❌') >= 0) { out.statusText = st; break; }
    }
  
    if (process.env.GROKBOT_SMOKE_NODE_SHOT) {
      const img = await mainCtx.win.webContents.capturePage();
      mainCtx.fs.writeFileSync(process.env.GROKBOT_SMOKE_NODE_SHOT, img.toPNG());
    }
  
    await js("document.querySelector('#node-save').click()");
    await mainCtx.sleep(500);
    out.saved = /已保存/.test(await text('#node-status'));
  
    await js("document.querySelector('#fleet-export').click()");
    for (let i = 0; i < 40; i++) {
      await mainCtx.sleep(200);
      const t = await text('#fleet-status');
      if (t.indexOf('已导出') >= 0) {
        out.exported = true;
        const parts = t.split('→');
        out.exportPath = String(parts[parts.length - 1] || '').trim();
        out.exportText = t;
        break;
      }
    }
  
    await js("document.querySelector('#fleet-push').click()");
    for (let i = 0; i < 60; i++) {
      await mainCtx.sleep(250);
      const t = await text('#fleet-status');
      if (t.indexOf('已推到节点') >= 0) { out.pushed = true; out.pushText = t; break; }
      if (t.indexOf('失败') >= 0) { out.pushText = t; break; }
    }
  
    await js("(function(){var b=document.querySelector('#vault-bot'); if(!b) return 'no'; b.selectedIndex=0; b.dispatchEvent(new Event('change')); return 'ok';})()");
    await mainCtx.sleep(250);
    await js("document.querySelector('#vault-add').click()");
    for (let i = 0; i < 30; i++) {
      await mainCtx.sleep(200);
      const n = await js("document.querySelectorAll('#vault-list .vault-item').length");
      if (n > 0) { out.vaultAdded = true; out.vaultCount = n; break; }
    }
  
    await js("(function(){var b=document.querySelector('.vault-push'); if(!b) return 'no'; b.click(); return 'ok';})()");
    for (let i = 0; i < 40; i++) {
      await mainCtx.sleep(200);
      const t = await text('#toast');
      if (t.indexOf('已传到节点') >= 0) { out.vaultPushed = true; out.toast = t; break; }
    }
  
    return out;
  }

  async function smokeScreenUI(url) {
    const js = (code) => mainCtx.win.webContents.executeJavaScript(code);
    const out = { url, opened: false, title: '', shots: 0, imgLen: 0, state: '', look: '', shotPath: '', clicked: false };
  
    await js("document.querySelector('.view-tab[data-view=\"space\"]').click()");
    await mainCtx.sleep(350);
    out.botId = await js("(document.querySelector('.bot-item.active')||{dataset:{}}).dataset.id || ''");
  
    await js(
      "(function(){var i=document.querySelector('#scr-url'); if(!i) return 'no-input'; i.value=" +
      JSON.stringify(url) + "; document.querySelector('#scr-open').click(); return 'ok';})()"
    );
  
    for (let i = 0; i < 50; i++) {
      await mainCtx.sleep(300);
      const st = await js("(document.querySelector('#scr-state')||{}).textContent||''");
      if (/运行中/.test(st)) { out.opened = true; out.state = st; break; }
      if (/打不开|失败|不允许|超时/.test(st)) { out.state = st; break; }
    }
  
    await js("(document.querySelector('#scr-shot')||{click:function(){}}).click()");
    for (let i = 0; i < 30; i++) {
      await mainCtx.sleep(250);
      const imgLen = await js(
        "(function(){var i=document.querySelector('#scr-preview img'); return i && i.getAttribute('src') ? i.getAttribute('src').length : 0;})()"
      );
      if (imgLen > 1000) { out.imgLen = imgLen; break; }
    }
  
    out.title = await js("(document.title||'') + '|' + ((document.querySelector('#scr-meta')||{}).textContent||'')");
  
    // 点截图上的按钮 → 页面真的变了（这条最值钱：证明"眼睛"和"手"是同一块屏）
    if (out.opened && out.imgLen && out.botId) {
      try {
        const s0 = mainCtx.screenManager.sessions.get(out.botId);
        const vp = mainCtx.screens.status(out.botId).viewport || { width: 1280, height: 820 };
        const target = await s0.win.webContents.executeJavaScript(
          "(function(){var b=document.getElementById('b'); if(!b) return null; var r=b.getBoundingClientRect(); return {x:r.x+r.width/2, y:r.y+r.height/2};})()"
        );
        if (target) {
          // 在预览图上按「页面坐标 → 显示坐标」的比例派发一次真实点击
          await js(
            "(function(){var img=document.querySelector('#scr-img'); if(!img) return 'no-img';" +
            "var r=img.getBoundingClientRect();" +
            "var cx=r.left+" + target.x + "*(r.width/" + vp.width + ")," +
            "    cy=r.top+" + target.y + "*(r.height/" + vp.height + ");" +
            "img.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:cx,clientY:cy}));" +
            "return 'clicked';})()"
          );
          for (let i = 0; i < 20; i++) {
            await mainCtx.sleep(200);
            const t = await s0.win.webContents.executeJavaScript(
              "(function(){var o=document.getElementById('o'); return o?o.textContent:'';})()"
            );
            if (/点击/.test(t)) { out.clicked = true; break; }
          }
        }
      } catch (e) {
        out.clickError = e.message;
      }
    }
  
    if (process.env.GROKBOT_SMOKE_LOOK && out.imgLen) {
      await js("(document.querySelector('#scr-look')||{click:function(){}}).click()");
      for (let i = 0; i < 40; i++) {
        await mainCtx.sleep(250);
        const t = await js(
          "(function(){var n=document.querySelectorAll('.msg.look'); if(!n.length) return ''; return n[n.length-1].textContent||'';})()"
        );
        if (t) { out.look = t; break; }
      }
      // 「看一眼」的结论落在聊天区，顺手多存一张聊天视图截图（看得见才算数）
      if (out.look) {
        await js("document.querySelector('.view-tab[data-view=\"chat\"]').click()");
        await mainCtx.sleep(450);
        try {
          const img = await mainCtx.win.webContents.capturePage();
          const p = String(process.env.GROKBOT_SMOKE).replace(/\.png$/i, '') + '-look.png';
          mainCtx.fs.writeFileSync(p, img.toPNG());
        } catch (e) {}
        await js("document.querySelector('.view-tab[data-view=\"space\"]').click()");
        await mainCtx.sleep(400);
      }
    }
  
    if (out.botId) {
      const st = mainCtx.screens.status(out.botId);
      out.shots = st.shots || 0;
      out.shotPath = st.lastShot || '';
    }
    return out;
  }

  async function smokeSetKey() {
    const key = process.env.GROKBOT_SMOKE_KEY || 'smoke-key-1234';
    const base = process.env.GROKBOT_SMOKE_BASE || '';
    await mainCtx.win.webContents.executeJavaScript("document.querySelector('#btn-settings').click()");
    await mainCtx.sleep(250);
    await mainCtx.win.webContents.executeJavaScript(
      "(function(){document.querySelector('#set-key').value=" + JSON.stringify(key) + ";" +
      "document.querySelector('#set-base').value=" + JSON.stringify(base) + ";" +
      "document.querySelector('#set-save').click();})()"
    );
    await mainCtx.sleep(700);
  }

  async function smokeMemoryMigration(shotPath) {
    const js = code => mainCtx.win.webContents.executeJavaScript(code);
    const out = { section: false, sources: 0, sessions: 0, preview: '', imported: '', botCountBefore: 0, botCountAfter: 0, status: '', magpie: '' };
    console.log('SMOKE_MEMORY step=start');
    out.botCountBefore = await js("document.querySelectorAll('.bot-item').length");
    await js("document.querySelector('#btn-settings').click()");
    await mainCtx.sleep(350);
    await js("document.querySelector('#set-tab-data').click()");
    await mainCtx.sleep(250);
    out.section = await js("!!document.querySelector('#mem-migrate-root')");
    console.log('SMOKE_MEMORY step=settings section=' + out.section);
    if (!out.section) return out;
    await js("document.querySelector('#mem-migrate-scan').click()");
    for (let index = 0; index < 120; index += 1) {
      await mainCtx.sleep(250);
      out.status = await js("(document.querySelector('#mem-migrate-status')||{}).textContent||''");
      out.sessions = await js("document.querySelectorAll('.mem-session').length");
      if (out.sessions || /失败|没有找到|没有可导入/.test(out.status) && index > 8) break;
    }
    out.sources = await js("document.querySelectorAll('#mem-migrate-source option').length");
    console.log('SMOKE_MEMORY step=scanned sources=' + out.sources + ' sessions=' + out.sessions + ' status=' + out.status);
    out.magpie = await js("(document.querySelector('#mem-migrate-magpie')||{}).textContent||''");
    if (process.env.GROKBOT_SMOKE_MEMORY_MODE === 'existing') {
      await js("(function(){var m=document.querySelector('#mem-migrate-mode');m.value='existing';m.dispatchEvent(new Event('change'));})()");
      await mainCtx.sleep(200);
      out.existingVisible = await js("(function(){var f=document.querySelector('#mem-migrate-existing-field');return !!f && f.offsetParent !== null;})()");
      console.log('SMOKE_MEMORY step=mode-existing visible=' + out.existingVisible);
    }
    const sourcePick = process.env.GROKBOT_SMOKE_MEMORY_SOURCE || '';
    if (sourcePick) {
      await js("(function(){var s=document.querySelector('#mem-migrate-source');var i=[].slice.call(s.options).findIndex(function(o){return o.textContent.indexOf(" + JSON.stringify(sourcePick) + ")>=0;});if(i>=0){s.selectedIndex=i;s.dispatchEvent(new Event('change'));}})()");
      const start = Date.now();
      while (Date.now() - start < 20000) {
        await mainCtx.sleep(250);
        out.status = await js("(document.querySelector('#mem-migrate-status')||{}).textContent||''");
        out.sessions = await js("document.querySelectorAll('.mem-session').length");
        if (out.sessions || /失败|没有可导入/.test(out.status)) break;
      }
      console.log('SMOKE_MEMORY step=source-pick source=' + sourcePick + ' sessions=' + out.sessions + ' status=' + out.status);
    }
    if (process.env.GROKBOT_SMOKE_MEMORY_PREVIEW && out.sessions) {
      await js("document.querySelector('.mem-session-preview').click()");
      for (let index = 0; index < 40; index += 1) {
        await mainCtx.sleep(200);
        out.preview = await js("(document.querySelector('.mem-preview-text')||{}).textContent||''");
        if (out.preview) break;
      }
      console.log('SMOKE_MEMORY step=preview bytes=' + out.preview.length);
    }
    if (process.env.GROKBOT_SMOKE_MEMORY_IMPORT && out.sessions) {
      console.log('SMOKE_MEMORY step=import click');
      await js("window.confirm=function(){return true};document.querySelector('.mem-session input[type=checkbox]').click();document.querySelector('#mem-migrate-apply').click()");
      for (let index = 0; index < 120; index += 1) {
        await mainCtx.sleep(250);
        out.status = await js("(document.querySelector('#mem-migrate-status')||{}).textContent||''");
        out.botCountAfter = await js("document.querySelectorAll('.bot-item').length");
        if (out.botCountAfter > out.botCountBefore || /失败/.test(out.status)) break;
      }
      out.imported = out.status;
      console.log('SMOKE_MEMORY step=import done bots=' + out.botCountAfter + ' status=' + out.status);
    }
    if (shotPath) {
      await js("(document.querySelector('#set-memory-migrate-heading')||document.querySelector('#mem-migrate-root')).scrollIntoView({block:'start'})");
      await mainCtx.sleep(400);
      const img = await mainCtx.win.webContents.capturePage();
      mainCtx.fs.writeFileSync(shotPath, img.toPNG());
    }
    return out;
  }

  function dispatchStartupProgress(payload) {
    if (!mainCtx.startupSplash || mainCtx.startupSplash.isDestroyed() || mainCtx.startupSplash.webContents.isDestroyed()) return;
    mainCtx.startupProgressLastSentAt = Date.now();
    const script = 'window.__openbotStartupProgress && window.__openbotStartupProgress(' + JSON.stringify(payload) + ');';
    mainCtx.startupSplash.webContents.executeJavaScript(script, true).catch(() => {});
  }

  function reportStartupProgress(payload) {
    if (!payload || typeof payload !== 'object') return;
    const copy = mainCtx.STARTUP_PROGRESS_COPY[payload.phase];
    if (copy) payload = { ...copy, ...payload };
    const previousPhase = mainCtx.startupProgress?.phase;
    mainCtx.startupProgress = payload;
    if (!mainCtx.startupSplash || mainCtx.startupSplash.isDestroyed() || mainCtx.startupSplash.webContents.isDestroyed()) return;
    const phaseChanged = previousPhase !== payload.phase;
    const terminalPhase = ['publishing', 'ready'].includes(payload.phase);
    const now = Date.now();
    if (phaseChanged || terminalPhase || now - mainCtx.startupProgressLastSentAt >= mainCtx.STARTUP_PROGRESS_MIN_INTERVAL_MS) {
      if (mainCtx.startupProgressDispatchTimer) {
        clearTimeout(mainCtx.startupProgressDispatchTimer);
        mainCtx.startupProgressDispatchTimer = null;
      }
      dispatchStartupProgress(payload);
      return;
    }
    if (!mainCtx.startupProgressDispatchTimer) {
      mainCtx.startupProgressDispatchTimer = setTimeout(() => {
        mainCtx.startupProgressDispatchTimer = null;
        dispatchStartupProgress(mainCtx.startupProgress);
      }, mainCtx.STARTUP_PROGRESS_MIN_INTERVAL_MS - (now - mainCtx.startupProgressLastSentAt));
      mainCtx.startupProgressDispatchTimer.unref?.();
    }
  }

  function scheduleStartupSplash() {
    if (process.env.OPENBOT_NO_FOREGROUND === '1') return;
    if (mainCtx.startupSplash || mainCtx.startupSplashTimer) return;
    const configuredDelay = Number(process.env.OPENBOT_STARTUP_SPLASH_DELAY_MS);
    const delay = Number.isFinite(configuredDelay) ? Math.max(0, Math.min(5000, configuredDelay)) : 0;
    mainCtx.startupSplashTimer = setTimeout(() => {
      mainCtx.startupSplashTimer = null;
      if (mainCtx.startupSplash) return;
      mainCtx.startupSplash = new mainCtx.BrowserWindow({
        width: 460,
        height: 280,
        frame: false,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        hasShadow: true,
        roundedCorners: true,
        show: false,
        center: true,
        backgroundColor: mainCtx.nativeTheme.shouldUseDarkColors ? '#161719' : '#f5f5f6',
        webPreferences: {
          // The splash can open during profile archival. Its Chromium storage
          // must stay out of the default session's on-disk profile.
          partition: 'openbot-startup-splash',
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          devTools: false
        }
      });
      const splash = mainCtx.startupSplash;
      splash.setMenuBarVisibility(false);
      splash.once('ready-to-show', () => {
        if (mainCtx.startupSplash !== splash || splash.isDestroyed()) return;
        splash.showInactive();
        if (mainCtx.startupProgress) reportStartupProgress(mainCtx.startupProgress);
      });
      splash.webContents.once('did-finish-load', () => {
        if (mainCtx.startupProgress) reportStartupProgress(mainCtx.startupProgress);
      });
      splash.on('closed', () => {
        if (mainCtx.startupSplash === splash) mainCtx.startupSplash = null;
      });
      splash.loadFile(mainCtx.path.join(APP_ROOT, 'renderer', 'startup-recovery.html')).catch(error => {
        console.warn('启动进度窗加载失败：' + (error && error.message || error));
        if (mainCtx.startupSplash === splash) dismissStartupSplash();
      });
    }, delay);
    mainCtx.startupSplashTimer.unref?.();
  }

  function dismissStartupSplash() {
    if (mainCtx.startupSplashTimer) {
      clearTimeout(mainCtx.startupSplashTimer);
      mainCtx.startupSplashTimer = null;
    }
    if (typeof mainCtx.startupProgressDispatchTimer !== 'undefined' && mainCtx.startupProgressDispatchTimer) {
      clearTimeout(mainCtx.startupProgressDispatchTimer);
      mainCtx.startupProgressDispatchTimer = null;
    }
    const splash = mainCtx.startupSplash;
    mainCtx.startupSplash = null;
    if (splash && !splash.isDestroyed()) splash.close();
  }

  function createWindow() {
    const state = mainCtx.ensureOnScreen(mainCtx.loadState());
    const smokeTheme = process.env.GROKBOT_SMOKE_THEME;
    if (process.env.GROKBOT_SMOKE && /^(light|dark)$/.test(smokeTheme || '')) mainCtx.nativeTheme.themeSource = smokeTheme;
    const smokeWidth = Number(process.env.GROKBOT_SMOKE_WIDTH) || 0;
    const smokeHeight = Number(process.env.GROKBOT_SMOKE_HEIGHT) || 0;
  
    mainCtx.win = new mainCtx.BrowserWindow({
      x: state.x,
      y: state.y,
      width: smokeWidth >= 980 ? smokeWidth : state.width,
      height: smokeHeight >= 640 ? smokeHeight : state.height,
      minWidth: 980,
      minHeight: 640,
      title: mainCtx.APP_NAME,
      backgroundColor: mainCtx.nativeTheme.shouldUseDarkColors ? '#181818' : '#ffffff',
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 16, y: 18 },
      show: false,
      webPreferences: {
        preload: mainCtx.path.join(APP_ROOT, 'preload.js'),
        additionalArguments: ['--openbot-ui-language=' + mainCtx.appearance.activeLanguage],
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true
      }
    });
  
    // macOS can hide a BrowserWindow without changing document.visibilityState.
    // Forward native visibility for display-only motion; it grants no actions.
    const workbenchWindow = mainCtx.win;
    workbenchWindow.webContents.on('did-start-navigation', (_event, _url, inPage, mainFrame) => {
      if (mainFrame && !inPage) mainCtx.historyNavigation?.rendererGone();
      if ((_event?.isMainFrame ?? mainFrame) && !(_event?.isInPlace ?? inPage)) mainCtx.desktopPluginRendererAssets.clear();
    });
    workbenchWindow.webContents.on('render-process-gone', mainCtx.desktopPluginRendererAssets.clear);
    workbenchWindow.once('closed', mainCtx.desktopPluginRendererAssets.clear);
    workbenchWindow.once('closed', () => mainCtx.historyNavigation?.rendererGone());
    const dshHubContents = workbenchWindow.webContents;
    const dshHubOwnerId = dshHubContents.id;
    const revokeDshHubViews = () => mainCtx.invalidateDshHubOwner(dshHubContents, dshHubOwnerId);
    dshHubContents.on('did-start-navigation', (details, _url, _inPlace, isMainFrame) => {
      if ((details?.isMainFrame ?? isMainFrame) === true) revokeDshHubViews();
    });
    dshHubContents.on('render-process-gone', revokeDshHubViews);
    dshHubContents.on('destroyed', revokeDshHubViews);
    workbenchWindow.on('close', revokeDshHubViews);
    mainCtx.bindTemporaryBotPageLifecycle(workbenchWindow, () => mainCtx.temporaryBotPages,
      error => console.warn('临时参与退出失败：' + (error.code || 'TEMP_PAGE_CLEANUP_FAILED')));
  
    const notifyWindowVisibility = () => {
      if (!workbenchWindow.isDestroyed() && !workbenchWindow.webContents.isDestroyed()) {
        workbenchWindow.webContents.send('app:window-visibility', workbenchWindow.isVisible() && !workbenchWindow.isMinimized());
      }
    };
    for (const event of ['show', 'hide', 'minimize', 'restore']) workbenchWindow.on(event, notifyWindowVisibility);
    workbenchWindow.webContents.on('did-finish-load', notifyWindowVisibility);
  
    let bgDiscoveryTimer = null;
    let lastBgDiscoveryTriggerAt = 0;
    const triggerBackgroundDiscovery = (reason, force = false) => {
      if (process.env.OPENBOT_DISABLE_BG_DISCOVERY === '1') return;
      if (mainCtx.executionClosing || mainCtx.profileWriteBlocked || !mainCtx.store || workbenchWindow.isDestroyed()) return;
      if (mainCtx.isEmptyStudioVault() || mainCtx.getVaultAgentConnections().managed()) return;
      const now = Date.now();
      if (!force && lastBgDiscoveryTriggerAt && (now - lastBgDiscoveryTriggerAt) < 60000) return;
      lastBgDiscoveryTriggerAt = now;
      Promise.all([mainCtx.getLocalDiscoveryHost(), mainCtx.getUnifiedWorkspaceService()])
        .then(([host, workspace]) => host.backgroundRefresh({ spaceId: 'personal', scopeRevision: 0 }, { workspace, reason, force }))
        .catch(() => {});
    };
    workbenchWindow.webContents.once('did-finish-load', () => {
      if (process.env.OPENBOT_DISABLE_BG_DISCOVERY === '1') return;
      bgDiscoveryTimer = setTimeout(() => {
        bgDiscoveryTimer = null;
        triggerBackgroundDiscovery('startup', true);
      }, 5000);
      bgDiscoveryTimer.unref?.();
    });
    workbenchWindow.on('focus', () => triggerBackgroundDiscovery('focus', false));
    workbenchWindow.once('closed', () => {
      if (bgDiscoveryTimer) { clearTimeout(bgDiscoveryTimer); bgDiscoveryTimer = null; }
    });
  
    mainCtx.win.once('ready-to-show', () => {
      mainCtx.showWindowSafely(mainCtx.win, { focus: false });
      dismissStartupSplash();
    });
    mainCtx.win.webContents.once('did-fail-load', dismissStartupSplash);
    mainCtx.win.webContents.once('render-process-gone', dismissStartupSplash);
    mainCtx.win.on('hide', () => mainCtx.browserWorkbench?.detachAll());
    mainCtx.win.on('minimize', () => mainCtx.browserWorkbench?.detachAll());
    mainCtx.win.on('close', event => {
      mainCtx.browserWorkbench?.detachAll();
      // A paired device's active/ready voice path or opt-in tray keeps this window alive until explicit quit.
      // Explicit App quit keeps its existing bounded shutdown path.
      if (mainCtx.shouldHideWindowOnClose({
        executionClosing: mainCtx.executionClosing,
        shutdownStarted: mainCtx.shutdownStarted,
        isSmoke: Boolean(process.env.GROKBOT_SMOKE),
        hardwareKeepAlive: Boolean(mainCtx.hardwareRuntime?.keepWorkbenchAlive()),
        trayEnabled: mainCtx.getAppTrayEnabled(),
      })) {
        event.preventDefault(); mainCtx.win.hide();
      }
    });
    const invalidateHardwareRenderer = () => {
      mainCtx.hardwareRuntime?.invalidateRenderer();
      if (mainCtx.hardwareInputModes?.snapshot().mode === 'usb-display') mainCtx.hardwareInputModes.invalidate('DISPLAY_RENDERER_INVALIDATED').catch(() => {});
    };
    mainCtx.win.on('close', invalidateHardwareRenderer);
    let hardwareInitialLoadPending = true;
    mainCtx.win.webContents.on('did-start-loading', () => {
      mainCtx.browserWorkbench?.detachAll();
      // The first page has no predecessor binding to revoke. Preserve a saved
      // USB mode restored before window creation; all later navigations revoke.
      if (hardwareInitialLoadPending) { hardwareInitialLoadPending = false; mainCtx.hardwareRuntime?.invalidateRenderer(); }
      else invalidateHardwareRenderer();
    });
    mainCtx.win.webContents.on('render-process-gone', invalidateHardwareRenderer);
    mainCtx.win.webContents.on('destroyed', invalidateHardwareRenderer);
    mainCtx.win.webContents.on('did-finish-load', () => mainCtx.hardwareRuntime?.refresh());
    for (const event of ['hide', 'minimize', 'close']) mainCtx.win.on(event, () => { mainCtx.replySpeechHost?.stop(); });
    for (const event of ['did-start-loading', 'render-process-gone', 'destroyed']) {
      mainCtx.win.webContents.on(event, () => { mainCtx.replySpeechHost?.stop(); });
    }
    mainCtx.win.loadFile(mainCtx.path.join(APP_ROOT, 'renderer', 'index.html'));
  
    mainCtx.win.on('resize', mainCtx.saveState);
    mainCtx.win.on('move', mainCtx.saveState);
    mainCtx.win.on('close', mainCtx.saveState);
  
    // 外部链接交给系统浏览器
    mainCtx.win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) mainCtx.shell.openExternal(url);
      return { action: 'deny' };
    });
    mainCtx.win.webContents.on('will-navigate', (e, url) => {
      if (url !== mainCtx.win.webContents.getURL()) e.preventDefault();
    });
  
    // 冒烟测试模式：渲染完成后截图并退出（仅在设置环境变量时启用）
    if (process.env.GROKBOT_SMOKE) {
      mainCtx.win.webContents.once('did-finish-load', async () => {
        try {
          await mainCtx.sleep(1200);
          if (process.env.GROKBOT_SMOKE_SETTINGS) await smokeSetKey();
          let chat = null;
          if (process.env.GROKBOT_SMOKE_CHAT) chat = await smokeChat();
          let screenInfo = null;
          if (process.env.GROKBOT_SMOKE_SCREEN) screenInfo = await smokeScreenUI(process.env.GROKBOT_SMOKE_SCREEN);
          let agentInfo = null;
          if (process.env.GROKBOT_SMOKE_AGENT) agentInfo = await smokeAgentUI();
          let taskInfo = null;
          if (process.env.GROKBOT_SMOKE_TASK) taskInfo = await smokeTaskUI();
          let nodeInfo = null;
          if (process.env.GROKBOT_SMOKE_NODE) {
            nodeInfo = await smokeNodeUI({
              url: process.env.GROKBOT_NODE_URL || '',
              token: process.env.GROKBOT_NODE_TOKEN || ''
            });
          }
          let memoryInfo = null;
          if (process.env.GROKBOT_SMOKE_MEMORY_MIGRATION) {
            memoryInfo = await smokeMemoryMigration(process.env.GROKBOT_SMOKE_MEMORY_MIGRATION);
          }
          // 需要等异步链路（摘要 / 渠道收发）落地时，多留一会儿再截图
          if (process.env.GROKBOT_SMOKE_HOLD) {
            await mainCtx.sleep(Math.min(Number(process.env.GROKBOT_SMOKE_HOLD) || 1000, 15000));
          }
          const info = await mainCtx.win.webContents.executeJavaScript(
            "({ title: document.title, bots: document.querySelectorAll('.bot-item').length, msgs: document.querySelectorAll('.msg').length, desktop: document.body.classList.contains('desktop'), height: document.querySelector('#app').getBoundingClientRect().height, badge: (document.querySelector('#llm-badge')||{}).textContent||'', tg: (document.querySelector('#tg-badge')||{}).textContent||'', streaming: !!document.querySelector('.msg.streaming'), errors: document.querySelectorAll('.msg.error').length, scr: (document.querySelector('#scr-state')||{}).textContent||'', look: document.querySelectorAll('.msg.look').length })"
          );
          if (process.env.GROKBOT_SMOKE_VIEW === 'space') {
            await mainCtx.win.webContents.executeJavaScript("document.querySelector('.view-tab[data-view=\"space\"]').click()");
            await mainCtx.sleep(400);
          }
          const img = await mainCtx.win.webContents.capturePage();
          mainCtx.fs.writeFileSync(process.env.GROKBOT_SMOKE, img.toPNG());
          console.log('SMOKE_OK ' + JSON.stringify({ ...info, chat, screen: screenInfo, agent: agentInfo, task: taskInfo, node: nodeInfo, memory: memoryInfo }));
        } catch (err) {
          console.log('SMOKE_FAIL ' + (err && err.stack || err && err.message || err));
        }
        setTimeout(() => mainCtx.app.quit(), 120);
      });
    }
  
    mainCtx.win.on('closed', () => {
      invalidateHardwareRenderer();
      mainCtx.win = null;
    });
  }

  function registerAppLifecycle() {
    mainCtx.app.whenReady().then(async () => {
      if (mainCtx.permissionCardSelfTest) {
        if (process.platform === 'darwin' && mainCtx.app.dock) {
          try { mainCtx.app.dock.hide(); } catch (_) {}
        }
        const exitCode = await mainCtx.runPermissionCardSelfTest(mainCtx.permissionCardSelfTest);
        mainCtx.app.exit(exitCode);
        return;
      }
      if (!mainCtx.ownsInstanceLock) return;
      mainCtx.app.on('before-quit', dismissStartupSplash);
      mainCtx.unifiedProfileStartupFence = true;
      try {
        const homeDir = mainCtx.app.getPath('userData');
        const boundary = () => mainCtx.ownsInstanceLock && mainCtx.unifiedProfileStartupFence && !mainCtx.store && !mainCtx.shutdownStarted;
        let preflight;
        try {
          preflight = await mainCtx.preflightUnifiedProfileWhenReady({
            home: homeDir,
            timeoutMs: 120000,
            parentExitGraceMs: 20000,
            onProgress: reportStartupProgress,
            isBoundaryHeld: boundary,
          });
        } catch (preflightErr) {
          // If the previous exit's detached helper hit a transient SOURCE_CHANGED
          // and has now exited (parent & helper both dead), allow clean recovery
          // via prepareUnifiedProfile -> finishPendingProfileArchive while zero
          // BrowserWindows are open.
          if (preflightErr?.code === 'SOURCE_CHANGED' && boundary()) {
            const deadline = Date.now() + 5000;
            while (Date.now() < deadline) {
              try {
                preflight = mainCtx.preflightUnifiedProfile({ home: homeDir });
                break;
              } catch (retryErr) {
                if (retryErr?.code !== 'UW_PROFILE_ARCHIVE_PENDING') throw preflightErr;
                await new Promise(resolve => setTimeout(resolve, 150));
              }
            }
          }
          if (!preflight) throw preflightErr;
        }
        if (preflight.recoveryAllowed) mainCtx.recoverProfileTransaction(homeDir);
      } catch (error) {
        mainCtx.profileWriteBlocked = true;
        mainCtx.unifiedProfileStartupFence = false;
        dismissStartupSplash();
        const detail = (error?.code ? `[${error.code}] ` : '') + (error?.message || '');
        console.error('Bot Studio startup profile preflight failed:', detail);
        mainCtx.dialog.showErrorBox(
          mainCtx.uiText('Bot Studio 配置需要恢复', 'Bot Studio Profile Recovery Required'),
          mainCtx.uiText(
            '配置迁移或退出归档尚未安全恢复，未启动 Bot 或渠道。请保留数据目录并检查详情：',
            'Profile migration or shutdown archive could not be recovered safely. Bots and channels have not started. Keep your data directory and inspect details:'
          ) + (detail ? '\n' + detail : '')
        );
        mainCtx.app.quit();
        return;
      }
      mainCtx.unifiedProfileStartupFence = true;
      try {
        await mainCtx.prepareUnifiedProfile({ home: mainCtx.app.getPath('userData'), upgradeOwnerStores: true,
          onProgress: reportStartupProgress,
          isBoundaryHeld: () => mainCtx.ownsInstanceLock && mainCtx.unifiedProfileStartupFence && !mainCtx.store && !mainCtx.shutdownStarted });
        const { createProfileOwnerStore } = require('../profile-owner-integrity');
        mainCtx.taskOwnerStore = createProfileOwnerStore({ home: mainCtx.app.getPath('userData'), owner: 'taskboard', file: 'tasks.json',
          validate: value => !!value && value.version === 1 && Array.isArray(value.tasks) });
        mainCtx.desktopOwnerStore = createProfileOwnerStore({ home: mainCtx.app.getPath('userData'), owner: 'desktop-steering', file: 'desktop-steering/desktop-steering.json' });
        mainCtx.taskOwnerStore.assertCurrent(); mainCtx.desktopOwnerStore.assertCurrent();
        reportStartupProgress({ phase: 'checking', title: '准备界面', detail: '检查工作空间与版本状态' });
        await mainCtx.prepareWorkspacePlanReset({ home: mainCtx.app.getPath('userData'), requireExternalBackup: true,
          isBoundaryHeld: () => mainCtx.ownsInstanceLock && mainCtx.unifiedProfileStartupFence && !mainCtx.store && !mainCtx.shutdownStarted });
      } catch (error) {
        mainCtx.profileWriteBlocked = true;
        mainCtx.unifiedProfileStartupFence = false;
        dismissStartupSplash();
        mainCtx.dialog.showErrorBox('Bot Studio 资料需要核查 / Profile recovery required',
          '备份、空间重置或版本检查未完成，尚未启动业务写入。请保留原资料目录、备份位置配置和对应恢复归档。\n' + error.message);
        mainCtx.app.quit(); return;
      }
      mainCtx.unifiedProfileStartupFence = false;
      mainCtx.appearance = new mainCtx.Appearance(mainCtx.app.getPath('userData'), mainCtx.nativeTheme, { systemLocale: mainCtx.app.getLocale() });
      mainCtx.settingsCommitContext.protect(mainCtx.appearance, ['save']);
      mainCtx.desktopRuntimeInfo = mainCtx.createRuntimeInfo({ root: mainCtx.app.getAppPath(), kind: 'desktop', packaged: mainCtx.app.isPackaged, appVersion: mainCtx.app.getVersion() });
      // Finder does not inherit the interactive shell's PATH or HTTP proxy vars.
      Object.assign(process.env, mainCtx.desktopEnvironment());
      mainCtx.enrichStartupPath();
      mainCtx.app.setName(mainCtx.APP_NAME);
      if (process.platform === 'darwin' && mainCtx.app.dock) {
        if (mainCtx.noForegroundLaunch()) {
          try { mainCtx.app.dock.hide(); } catch (_) {}
        } else {
          const icon = mainCtx.path.join(APP_ROOT, 'renderer', 'assets', 'openbot-icon.png');
          if (mainCtx.fs.existsSync(icon)) mainCtx.app.dock.setIcon(icon);
        }
      }
      mainCtx.deletedPageReviewerGuard = require('../bot-page-review-memory').createDeletedPageReviewerGuard(mainCtx.app.getPath('userData'));
      mainCtx.store = new mainCtx.Store(mainCtx.app.getPath('userData'), { onRemovedBots: mainCtx.deletedPageReviewerGuard.preserve });
      const saveBotState = mainCtx.store.save.bind(mainCtx.store);
      // All normal UI, model-tool and Fleet writers share this pre-commit gate.
      // Explicit organization identity migration is not supported yet.
      mainCtx.store.save = next => {
        try {
          if (mainCtx.profileWriteBlocked) throw Object.assign(new Error('配置恢复未完成，当前资料只读。'), { code: 'META_PROFILE_RECOVERY_REQUIRED' });
          mainCtx.settingsCommitContext.assertCurrent(); mainCtx.assertOrgWorkspaceCompatibility(mainCtx.app.getPath('userData'), next);
          if (!Object.hasOwn(next, 'marketInstalled')) next.marketInstalled = mainCtx.currentState?.marketInstalled || [];
          next.marketInstalled = mainCtx.pruneMarketInstalled(next.marketInstalled, next.bots);
        }
        catch (error) { return { ok: false, code: error.code, message: error.message }; }
        if (!mainCtx.settingsCommitContext.current()) return saveBotState(next);
        const revision = mainCtx.currentState.ownerSettingsRevision || 0;
        if (!Number.isSafeInteger(revision) || revision < 0 || revision === Number.MAX_SAFE_INTEGER) return { ok: false, code: 'SETTINGS_RECOVERY_REQUIRED', message: '设置状态版本无效。' };
        const result = saveBotState({ ...next, ownerSettingsRevision: revision + 1 });
        if (result.ok) next.ownerSettingsRevision = revision + 1;
        return result;
      };
      mainCtx.agentPluginManager = await mainCtx.openAgentPluginManager({ home: mainCtx.path.join(mainCtx.app.getPath('userData'), 'agent-plugins'),
        profileRoots: [mainCtx.path.join(mainCtx.app.getPath('userData'), 'dsh'), mainCtx.path.join(mainCtx.app.getPath('userData'), 'org-workspaces', 'executors')] });
      mainCtx.dshHost = mainCtx.createDshHost({ rootDir: mainCtx.path.join(mainCtx.app.getPath('userData'), 'dsh'), getPluginCatalog: () => mainCtx.agentPluginManager.getCatalog(),
        ...(process.platform === 'darwin' && process.arch === 'arm64' && !process.env.GROKBOT_SMOKE && process.env.BOTSTUDIO_RC_DSH_READINESS === '1'
          ? { startupWarmupRoot: mainCtx.path.join(mainCtx.app.getPath('userData'), 'dsh-startup-readiness') } : {}) });
      try {
        mainCtx.dshHubService = mainCtx.createDshHubService({ home: mainCtx.app.getPath('userData'), rootDir: mainCtx.dshHost.rootDir, manager: mainCtx.agentPluginManager,
          enableWorkbenchMarket: true,
          assertBot: botId => { mainCtx.assertExecutionOpen(); return mainCtx.dshHubEligible(mainCtx.botById(botId)); },
          onChange: event => {
            if (event && (event.phase === 'workbench-installed' || event.phase === 'workbench-removed')) {
              try {
                mainCtx.toolHistory?.record?.({
                  type: 'approval',
                  name: event.phase === 'workbench-removed' ? 'workbench_remove' : 'workbench_install',
                  title: event.phase === 'workbench-removed' ? mainCtx.uiText('移除可视化工作台', 'Remove workbench') : mainCtx.uiText('安装可视化工作台', 'Install workbench'),
                  risk: mainCtx.toolLib.RISK.safe,
                  botId: event.botId,
                  decision: 'allowed',
                  args: {
                    artifactId: event.artifactId,
                    ...(event.displayName ? { displayName: event.displayName } : {}),
                    ...(event.version ? { version: event.version } : {})
                  }
                });
              } catch (_) {}
            }
            mainCtx.sendWorkbench('dsh-hub:changed', event);
          } });
        mainCtx.dshHubProtocol = mainCtx.createDshHubProtocol({ service: mainCtx.dshHubService, assertOpen: mainCtx.assertExecutionOpen });
      } catch (error) {
        mainCtx.dshHubService = null;
        console.warn('DSH Hub unavailable: ' + (error.code || 'DSH_HUB_UNAVAILABLE'));
      }
      mainCtx.supervisionAuthority=mainCtx.createSupervisionAuthority({getState:()=>mainCtx.currentState,
        commitState:next=>{mainCtx.assertExecutionOpen();const result=mainCtx.store.save(next);if(result.ok)mainCtx.replaceCurrentState(next);return result;},
        onRevoke:id=>{let failure;try{mainCtx.supervisor?.revokeOwner(id);}catch(e){failure=e;}finally{for(const controller of mainCtx.streams.values())if(controller.botId===id)controller.abort();}if(failure)throw failure;},
        changed:()=>mainCtx.sendWorkbench('state:changed',mainCtx.currentState)});
      mainCtx.gameMarket = new mainCtx.GameMarketService({home:mainCtx.path.join(mainCtx.app.getPath('userData'),'game-market')});
      mainCtx.skinMaterialPacks = mainCtx.createSkinMaterialPacks({ home: mainCtx.path.join(mainCtx.app.getPath('userData'), 'skin-material-packs') });
      const skinMaterialResponse = request => mainCtx.skinMaterialPacks.response(request);
      mainCtx.protocol.handle(mainCtx.SKIN_MATERIAL_SCHEME, skinMaterialResponse);
      mainCtx.session.fromPartition('openbot-desktop-companion').protocol.handle(mainCtx.SKIN_MATERIAL_SCHEME, skinMaterialResponse);
      mainCtx.marketSources = new mainCtx.MarketSourceService({ dir: mainCtx.app.getPath('userData'),
        engineRoot: mainCtx.path.join(APP_ROOT, 'vendor', 'awesome-bot-engine'),
        getBots: () => mainCtx.currentState.bots, getSupervisionPermission:id=>mainCtx.supervisionAuthority.get({botId:id}), appVersion: mainCtx.app.getVersion(),
        // GitHub manifest confirmation updates existing same-name Bots only. It
        // never creates/removes a Bot or changes local credentials, models,
        // permissions, chats, memory, files, or native workspace bindings.
        grokBotApply: (payload, context) => {
          mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent();
          if (payload?.kind !== 'manifest' || !payload.manifest || !Array.isArray(payload.manifest.bots)) {
            return { ok: false, code: 'GROKBOT_SYNC_BUNDLE_INVALID', message: 'GrokBot 变更不是受支持的 fleet manifest。' };
          }
          if (!mainCtx.profileIdle({ marketCommit: true })) return { ok: false, code: 'MARKET_BUSY', message: '请先等待或停止正在运行的任务，再应用 GrokBot 变更。' };
          const next = structuredClone(mainCtx.currentState), report = { updated: [], skipped: [], missing: [] };
          for (const declaration of payload.manifest.bots) {
            const bot = next.bots.find(item => item && item.name === declaration.name);
            if (!bot) { report.missing.push(declaration.name); continue; }
            const fields = ['title', 'persona', 'section'];
            const changed = fields.filter(field => String(bot[field] || '') !== String(declaration[field] || ''));
            if (!changed.length) { report.skipped.push({ botId: bot.id, name: bot.name }); continue; }
            for (const field of changed) bot[field] = declaration[field] || '';
            bot.settingsRevision = (bot.settingsRevision || 0) + 1;
            report.updated.push({ botId: bot.id, name: bot.name, fields: changed });
          }
          const applied = mainCtx.applyImportedState(next);
          if (!applied.ok) return applied;
          mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
          return { ok: true, report, source: context?.source || null };
        },
        grokBotOnChange: status => {
          try { mainCtx.sendWorkbench('grokbot-sync:changed', status); } catch (_) {}
          const pendingSources = Array.isArray(status?.sources) ? status.sources.filter(source => source?.state === 'pending_confirmation' && source.pending) : [];
          if (!pendingSources.length) { mainCtx.grokBotSyncNoticeKey = ''; return; }
          const noticeKey = pendingSources.map(source => source.id + ':' + source.pending.id).sort().join('|');
          if (noticeKey !== mainCtx.grokBotSyncNoticeKey && mainCtx.Notification && mainCtx.Notification.isSupported()) {
            mainCtx.grokBotSyncNoticeKey = noticeKey;
            try { new mainCtx.Notification({ title: 'GrokBot 源有待确认变更', body: 'GitHub 配置已更新，打开设置查看并确认。', silent: false }).show(); } catch (_) {}
          }
        },
        // 与 fleet:import 相同的受控导入路径：不绕过确认语义，导入回报用于真实 ID 对账。
        importBundle: bundle => {
          const result = mainCtx.fleetLib.importBundle(bundle, mainCtx.currentState, { strategy: 'merge' });
          if (!result.ok) return { ok: false, message: result.message };
          const applied = mainCtx.applyImportedState(result.state);
          if (!applied.ok) return applied;
          // 渲染层持有自己的状态快照；导入后必须推送，否则它的下一次保存会覆盖新 BOT。
          mainCtx.sendWorkbench('state:changed', mainCtx.currentState);
          return { ok: true, report: result.report };
        } });
      mainCtx.config = mainCtx.settingsCommitContext.protect(new mainCtx.Config(mainCtx.app.getPath('userData')), ['set', 'setNode', 'upsertProfile', 'selectProfile']);
      mainCtx.nativeTheme.on('updated', () => {
        if (mainCtx.win && !mainCtx.win.isDestroyed()) mainCtx.win.setBackgroundColor(mainCtx.nativeTheme.shouldUseDarkColors ? '#181818' : '#ffffff');
        mainCtx.sendWorkbench('appearance:changed', mainCtx.appearance.view());
      });
      mainCtx.secrets = mainCtx.settingsCommitContext.protect(new mainCtx.Secrets(mainCtx.app.getPath('userData')), ['set', 'remove']);
      mainCtx.agentAdapterStore = new mainCtx.AgentAdapterStore({ dir: mainCtx.path.join(mainCtx.app.getPath('userData'), 'agent-adapters'), runtime: mainCtx.agents });
      mainCtx.aguiConnections = new mainCtx.AguiConnections({ directory: mainCtx.path.join(mainCtx.app.getPath('userData'), 'agui-connections'),
        encrypt: text => { if (!mainCtx.safeStorage.isEncryptionAvailable()) throw Object.assign(new Error('安全存储不可用。'), { code: 'AGUI_CONNECTION_STORE_UNAVAILABLE' }); return mainCtx.safeStorage.encryptString(text); },
        decrypt: bytes => { if (!mainCtx.safeStorage.isEncryptionAvailable()) throw Object.assign(new Error('安全存储不可用。'), { code: 'AGUI_CONNECTION_STORE_UNAVAILABLE' }); return mainCtx.safeStorage.decryptString(bytes); },
        assertAllowed: () => { mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent(); },
        onChange: connection => { mainCtx.trackExecution(mainCtx.queueAguiConnectionInvalidation(connection)); mainCtx.sendWorkbench('agui-connections:changed', {}); } });
      try { await mainCtx.aguiConnections.open(); } catch (error) { console.warn('外部 Agent 安全存储未就绪：' + error.code); }
      mainCtx.managedOpenCodeRuntime = new (require('../opencode-managed-runtime').OpenCodeManagedRuntime)({
        dir: mainCtx.path.join(mainCtx.app.getPath('userData'), 'managed-opencode')
      });
      mainCtx.executorCatalog = new mainCtx.ExecutorCatalog({
        codexCreationDefault: () => mainCtx.codexBotHomes?.()?.creationDefaultKey?.(),
        resolveOpenCodeRuntime: mainCtx.openCodeRuntimeSelection, listAguiConnections: () => mainCtx.aguiConnections.ready ? mainCtx.aguiConnections.list() : [],
        resolveAguiConnection: id => mainCtx.aguiConnections.describe(id), resolveCodexHome: id => mainCtx.multiCodexHomes().resolveHome(id), resolveApiBinding: bot => ({
        executorId: mainCtx.agentDriver.describeAgentDriver(bot.harness || undefined).id,
        model: mainCtx.botApiModel(bot, mainCtx.config.effective(bot.providerId), { required: false })
      }), checkApi: async (input, { purpose, bot, signal }) => {
        // Creation may precede account setup. Switching/running must have the
        // target Bot's own API connection, never a native executor credential.
        // An admitted run delegates exclusive acquisition and proven dead-owner
        // recovery to the pinned runtime. Read-only readiness stays conservative;
        // the host never removes a lock or resolves the old run's unknown outcome.
        if (purpose !== 'create' && purpose !== 'run' && input.executorId === 'dsh') mainCtx.dshHost.assertAvailable(bot.id);
        if (planProvider.reserved(bot?.providerId)) {
          if (!planProvider.ENGINES.has(input.executorId) || bot.agent?.id || bot.executionLocation && bot.executionLocation !== 'local') throw planProvider.unsupported();
          const auth = mainCtx.multiCodexHomes().authorization();
          if (!auth) throw planProvider.unsupported();
          const prepared = await auth.prepareDirectSource(bot.providerId, input.model, signal);
          prepared.assertCurrent();
          return { ok:true, modelSource:prepared.modelSource };
        }
        if (purpose === 'create' || !!mainCtx.config.effective(bot?.providerId).apiKey) return true;
        if (String(input.model || '').trim().toLowerCase() === 'auto' || mainCtx.smartRouteEngine.isAutoModel(bot)) {
          return mainCtx.smartRouteEngine.discoverSmartApiRoutes({ bot, config: mainCtx.config, userDataDir: mainCtx.app.getPath('userData') }).length > 0;
        }
        return false;
      } });
      mainCtx.botCreation = new mainCtx.BotCreationService({ executorCatalog: mainCtx.executorCatalog, getState: () => mainCtx.currentState, ensureSpace: id => mainCtx.store.ensureSpace(id),
        verifyKnowledgePack: pack => mainCtx.knowledgeMarket().verify(pack),
        commitState: next => {
          mainCtx.assertExecutionOpen();
          next.ownerSettingsRevision = (mainCtx.currentState.ownerSettingsRevision || 0) + 1;
          const saved = mainCtx.store.save(next);
          if (saved.ok) mainCtx.replaceCurrentState(next);
          return saved;
        } });
      // External BOT discovery is metadata-only. The source adapter never executes
      // a discovered command and only exposes the allowlisted portable profile
      // fields returned by BotSourceDiscovery.
      mainCtx.botSourceDiscovery = new mainCtx.BotSourceDiscovery({ getState: () => mainCtx.currentState });
      mainCtx.agentRuntime = new mainCtx.AgentRuntime({ dir: mainCtx.app.getPath('userData'),
        claudeRepair: require('../claude-gateway-repair').desktopClaudeGateway(mainCtx) });
      mainCtx.antigravityConversationImports = new (require('../antigravity-conversation-imports').AntigravityConversationImports)(
        mainCtx.path.join(mainCtx.app.getPath('userData'), 'antigravity-conversations'));
      // Read-only legacy counters: period analytics never writes or sums this v1 ledger.
      mainCtx.botCallStats = new mainCtx.BotCallStats({ dir: mainCtx.app.getPath('userData') });
      mainCtx.botActivityLedger = new mainCtx.BotActivityClient({ dir: mainCtx.app.getPath('userData') });
      mainCtx.toolHistory = new mainCtx.ToolHistory(mainCtx.app.getPath('userData'));
      mainCtx.botActivityHost = new mainCtx.BotActivityHost({ ledger: mainCtx.botActivityLedger, hostId: () => mainCtx.executionHost.describe().id,
        usageForRun: runId => mainCtx.toolHistory.data.runs.find(run => run.id === runId) || null,
        observer: mainCtx.createHealthTrafficObserver({ describe: mainCtx.botHealthDescribe, captureOwner: mainCtx.botHealthOwnerContext,
          history: { record: sample => mainCtx.botHealthHistory?.record(sample) } }) });
      mainCtx.quietNotifications = new mainCtx.QuietNotifications({ dir: mainCtx.app.getPath('userData'), send: ({ kind, scopeId }) => {
        if (!mainCtx.Notification || !mainCtx.Notification.isSupported()) throw new Error('当前系统不支持通知');
        const copy = { completed: '任务已完成，打开 Bot Studio 查看结果。', failed: '任务未完成，打开 Bot Studio 查看原因。',
          blocked: '任务需要核查或人工处理，打开 Bot Studio 查看。', approval: '有一项操作等待你审批。' };
        const notice = new mainCtx.Notification({ title: 'Bot Studio', body: copy[kind], silent: kind !== 'approval' });
        notice.on('click', () => scopeId.startsWith('project-watch:') ? mainCtx.openProjectWatch(scopeId) : mainCtx.openCompanionBot(scopeId));
        notice.show();
      } });
      mainCtx.personalOwnerServices(); // Rebind durable owner reminder authority before queue recovery.
      mainCtx.localBotServiceHost = require('../bot-service-local-host').createLocalBotServiceHost();
      mainCtx.desktopSteering = new mainCtx.DesktopSteering({ dir: mainCtx.path.join(mainCtx.app.getPath('userData'), 'desktop-steering'), ownerStore: mainCtx.desktopOwnerStore,
        onEvent: receipt => mainCtx.sendWorkbench('desktop:steering', receipt) });
      mainCtx.desktopSteering.ready().then(() => {
        const snapshot = mainCtx.desktopSteering.snapshot();
        if (snapshot.records.some(record => record.status === 'interrupted')) mainCtx.desktopSteeringWarning = '上次未完成的桌面对话已标为中断，没有自动重放；请核查后重新发送。';
        if (snapshot.lanes.some(lane => lane.blocked)) mainCtx.desktopSteeringWarning = '有一轮桌面执行未确认清理，已阻止自动接续；请保留记录并核查。';
      }).catch(() => { mainCtx.desktopSteeringWarning = '桌面对话记录无法安全读取，已停止新桌面对话；请保留数据目录并检查存储。'; });
      mainCtx.actionLedger = new mainCtx.ActionLedger(mainCtx.app.getPath('userData'));
      mainCtx.runtimeHealth = new mainCtx.AgentHealth(mainCtx.app.getPath('userData'));
      mainCtx.agentHealthRegistry = new mainCtx.AgentHealthRegistry(mainCtx.app.getPath('userData'), { writable: () => !mainCtx.profileWriteBlocked && !mainCtx.executionClosing });
      mainCtx.botHealthCenter = new mainCtx.BotHealthCenter(mainCtx.app.getPath('userData'));
      mainCtx.botHealthHistory = new (require('../bot-health-history').openBotHealthHistory)(mainCtx.app.getPath('userData'));
      try {
        const saved = mainCtx.readJson(mainCtx.path.join(mainCtx.app.getPath('userData'), 'bot-health-suggestions.json'),
          { version: 1, cooldowns: {} }, (doc) => Boolean(doc) && doc.version === 1 &&
            doc.cooldowns && typeof doc.cooldowns === 'object' && !Array.isArray(doc.cooldowns));
        const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
        mainCtx.botSuggestionCooldowns = new Map(Object.entries(saved.value.cooldowns || {})
          .filter(([, at]) => Number.isFinite(at) && at >= cutoff));
        mainCtx.botSuggestionActions = new Map(Object.entries(saved.value.actions || {})
          .filter(([, value]) => value && Number.isFinite(value.at) && value.at >= cutoff && typeof value.revision === 'string'));
      } catch (_) { mainCtx.botSuggestionCooldowns = new Map(); mainCtx.botSuggestionActions = new Map(); }
      mainCtx.botHealthScheduler = new mainCtx.BotHealthScheduler({
        dir: mainCtx.app.getPath('userData'),
        listBots: async () => (mainCtx.profileWriteBlocked || mainCtx.executionClosing ? [] : mainCtx.buildBotHealthRows()),
        checkBot: item => {
          if (mainCtx.profileWriteBlocked || mainCtx.executionClosing) {
            throw Object.assign(new Error('应用正在退出或资料只读，自动检测已停止'), { code: 'EXECUTION_CLOSED' });
          }
          return mainCtx.trackExecution(mainCtx.managedBotHealthProbe(item.botId, {
            force: false, source: item.source, triggerReason: item.triggerReason,
            batchId: item.batchId, requestBoundary: item.requestBoundary,
          }));
        },
        endBatch: batchId => mainCtx.botHealthCenter?.endBatch(batchId),
      });
      await mainCtx.botHealthScheduler.ready;
      if (mainCtx.botHealthScheduler.warning) console.warn(mainCtx.botHealthScheduler.warning);
      if (!mainCtx.profileWriteBlocked && mainCtx.fs.existsSync(mainCtx.path.join(mainCtx.app.getPath('userData'), '.bot-studio', 'tx-journal'))) {
        try { await mainCtx.recoverEvolutionJournal(mainCtx.app.getPath('userData')); } catch (err) { console.warn('Evolution WAL recovery:', err?.message || err); }
      }
      let prev;
      try { prev = mainCtx.store.load(); }
      catch (error) {
        if (error.code !== 'MEMORY_RECOVERY_REQUIRED') throw error;
        // Keep the existing read-only recovery UI and its warning. Never inject
        // an older backup's forgotten memory or start a new writable profile.
        mainCtx.profileWriteBlocked = true;
      }
      // A backup can predate a dispatched effect. Permit a read-only recovery
      // view, never resume execution from a silently rolled-back idle receipt.
      if (mainCtx.store.lastError) mainCtx.profileWriteBlocked = true;
      if (!prev && !mainCtx.profileWriteBlocked) mainCtx.config.initializeEmptyStudioVault();
      if (prev && Array.isArray(prev.bots)) {
        const normalized = mainCtx.normalizePrimary(prev);
        const ensured = mainCtx.withStudioPresenter(normalized);
        mainCtx.currentState = ensured.state;
        mainCtx.syncReplySpeechContext();
        if (ensured.changed && !mainCtx.profileWriteBlocked) {
          try { mainCtx.store.save(mainCtx.currentState); } catch (_) {}
        }
      }
      const executorMemory = new mainCtx.ExecutorMemory();
      const executorFiles = mainCtx.createExecutorCheckpoint({ store: mainCtx.store, dir: mainCtx.path.join(mainCtx.app.getPath('userData'), 'executor-checkpoints') });
      const taskOrigin = mainCtx.createTaskOrigin({ getTask: id => mainCtx.board?.get(id),
        readProof: task => mainCtx.supervisor?.readOnlyReviewProof(task) || null,
        readDelegatedExecutor: task => {
          if (!task?.delegatedExecutor) return null;
          const delegated = mainCtx.tasksLib.validateDelegatedExecutor(task.delegatedExecutor);
          return delegated.agentId === task.agentId && delegated.transport === task.transport &&
            delegated.model === (task.model || '') ? delegated : null;
        } });
      mainCtx.executorService = new mainCtx.ExecutorService({ catalog: mainCtx.executorCatalog, projectCompletion: mainCtx.projectAguiCompletion, getState: () => mainCtx.currentState,
        describeDelegatedRun: options => taskOrigin.delegatedExecutor(options),
        prepareApiSource: async request => {
          const assertConnection = planProvider.reserved(request.providerId)
            ? (await mainCtx.multiCodexHomes().authorization().prepareDirectSource(request.providerId, request.model, request.signal)).assertCurrent
            : await require('../executor-model-discovery').prepareExecutorApiSource(request, { config: mainCtx.config, listModels: mainCtx.llm.listModels });
          return () => {
            assertConnection();
            if (mainCtx.board?.list(request.bot.id).some(task => ['queued', 'running'].includes(task.status))) {
              throw Object.assign(new Error('该 Bot 当前仍有运行中或排队中的任务，请等任务结束后再切换模型来源。'), { code: 'EXECUTOR_BUSY' });
            }
          };
        },
        describeReadOnlyRun: options => taskOrigin.describe(options),
        commitState: next => {
          mainCtx.assertExecutionOpen();
          const saved = mainCtx.store.save(next);
          if (saved.ok) mainCtx.replaceCurrentState(next);
          return saved;
        },
        authorize: (_action, { bot }) => {
          mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent();
          if (bot.executionLocation === 'node' || bot.agentWorkspaceNeedsSetup === true) return false;
          return !!mainCtx.botById(bot.id);
        },
        checkpoint: async (bot, options) => {
          const files = await executorFiles(bot, options);
          const memory = executorMemory.forScope({
            scope: { owner: mainCtx.executionHost.describe().id, workspace: 'bot:' + bot.id, bot: bot.id, conversation: 'host:' + bot.id },
            readHost: mainCtx.personalMemorySource({ getBot: mainCtx.botById, botId: bot.id }),
            guard: () => { options.guard(); return true; }, signal: options.signal
          }).checkpoint();
          return { ...files, memory };
        },
        isBusy: id => Array.from(mainCtx.streams.values()).some(stream => stream.botId === id) ||
          mainCtx.toolRuns.has(id) || mainCtx.healthChecks.has(id) || !!mainCtx.board?.list().some(task => task.botId === id &&
            (task.status === 'running' || task.remoteCancelPending || ['sending', 'unknown'].includes(task.remoteSubmission))),
        closeSessions: async (id, { operation } = {}) => {
          const keys = mainCtx.agentRuntime.sessionKeys();
          for (const key of keys) if (mainCtx.sessionBotId(key) === id) await mainCtx.agentRuntime.drainSession(key);
          // This callback only drains execution. Session destruction belongs to
          // the explicit reset/remove paths, never failure or cancel cleanup.
          await mainCtx.codexHomeRuntime?.resetBot(id, { preserveReceipts: true });
          await mainCtx.superterminalManager?.disposeBot(id);
        },
        reviewOutcome: (botId, request) => mainCtx.desktopSteering.reviewInterrupted(botId, request.runId),
        projectBinding: (bot, prepared) => {
          const next = { ...bot, agent: prepared.agent, harness: prepared.harness, model: prepared.model,
            settingsRevision: (bot.settingsRevision || 0) + 1 };
          if (prepared.kind === 'agui') { next.providerId = ''; next.model = ''; }
          if (prepared.kind === 'agui' || prepared.kind === 'native') {
            if (!bot.agent && typeof bot.toolsEnabled === 'boolean') {
              Object.defineProperty(next, '_savedApiToolsEnabled', { value: bot.toolsEnabled, writable: true, configurable: true, enumerable: false });
            }
            next.toolsEnabled = false; next.containerEnabled = false;
            next.permissionRevision = mainCtx.nextPermissionRevision(bot);
          } else if (prepared.kind === 'api' && bot.agent) {
            next.toolsEnabled = typeof bot._savedApiToolsEnabled === 'boolean' ? bot._savedApiToolsEnabled : true;
            next.containerEnabled = false;
            next.permissionRevision = mainCtx.nextPermissionRevision(bot);
          }
          if (mainCtx.hasWorkspaceBinding(bot)) {
            next.executorOrigin = { workspaceBinding: structuredClone(bot.workspaceBinding), agentId: bot.agent.id };
            delete next.workspaceBinding; delete next.agentWorkspaceProfile; delete next.agentWorkspaceNeedsSetup;
          }
          return next;
        }
      });
      if (!mainCtx.profileWriteBlocked) await mainCtx.executorService.recover();
      mainCtx.executorConfiguration = new mainCtx.ExecutorConfiguration({ executor: mainCtx.executorService, runtime: mainCtx.agentRuntime, dispatch: mainCtx.executorDispatch,
        getBot: mainCtx.botById, getSpec: id => mainCtx.agents.getSpec(id), ensureSpace: id => mainCtx.store.ensureSpace(id),
        runtimeOptions: mainCtx.antigravityConversationOptions,
        assertAllowed: bot => {
          mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent();
          mainCtx.executionHost.requireCapability('native-agent', mainCtx.executionTarget(bot));
          mainCtx.assertWorkspaceDispatch(bot);
          if (mainCtx.hasWorkspaceBinding(bot)) throw Object.assign(new Error('工作空间绑定的智能体请使用其工作空间配置入口'), { code: 'ACP_CONFIGURATION_WORKSPACE_REQUIRED' });
        } });
      mainCtx.hub = new mainCtx.ChannelHub({
        dir: mainCtx.app.getPath('userData'),
        config: mainCtx.config,
        secrets: mainCtx.secrets,
        getState: () => mainCtx.currentState,
        chatRunner: async (options, engine) => {
          mainCtx.assertExecutionOpen();
          let effectiveOptions = options;
          if (typeof mainCtx.resolveMainTurnSkills === 'function' && Array.isArray(options?.messages)) {
            const channelBotId = options.botId || options.context?.botId;
            const channelBot = channelBotId ? mainCtx.botById(channelBotId) : null;
            if (channelBot) {
              const channelSkillPlan = await mainCtx.resolveMainTurnSkills({
                bot: channelBot,
                messages: options.messages,
                spaceId: 'personal',
                botHasExecutionTools: Array.isArray(options.allowedTools) ? options.allowedTools.length > 0 : undefined
              });
              if (channelSkillPlan?.promptBlock && typeof mainCtx.applySkillPromptToMessages === 'function') {
                effectiveOptions = { ...options, messages: mainCtx.applySkillPromptToMessages(options.messages, channelSkillPlan.promptBlock) };
              }
            }
          }
          const result = await mainCtx.executionHost.runAgentTask(effectiveOptions, engine);
          return mainCtx.guardBotGeneratedResult(options.botId || options.context?.botId, result);
        },
        getApiSettings: mainCtx.botApiSettings,
        getContextOptions: bot => {
          if (/^agui:/.test(bot.executorBinding?.executorId || bot.harness || '')) throw Object.assign(new Error('外部 Agent 尚不支持渠道聊天入口。'), { code: 'AGUI_ENTRY_UNSUPPORTED' });
          const options = mainCtx.desktopContextOptions(bot);
          options.directory.bots = [bot];
          options.directory.primaryBotId = bot.id === mainCtx.currentState.primaryBotId ? bot.id : null;
          return options;
        },
        agentRunner: async ({ bot, chatId, messages, signal }) => {
          const spec = mainCtx.agents.getSpec(bot.agent && bot.agent.id);
          if (!spec) return Promise.reject(new Error('找不到绑定的本机智能体'));
          mainCtx.executionHost.requireCapability('native-agent');
          const run = { id: 'channel_' + mainCtx.crypto.randomUUID(), botId: bot.id, hostId: mainCtx.executionHost.describe().id,
            engine: spec.id + ':' + (bot.agent.transport || spec.defaultTransport || (spec.cli ? 'cli' : 'acp')) };
          mainCtx.toolHistory.begin({ ...run, model: bot.agent.model });
          try {
            const channelTransport = bot.agent.transport || spec.defaultTransport || (spec.cli ? 'cli' : 'acp');
            const isCodexAppServer = spec.id === 'codex' && channelTransport === 'appserver';
            const channelCwd = mainCtx.store.ensureWork(bot.id);
            const channelSkillPlan = typeof mainCtx.resolveMainTurnSkills === 'function'
              ? await mainCtx.resolveMainTurnSkills({ bot, messages, spaceId: 'personal', cwd: channelCwd, botHasExecutionTools: true })
              : null;
            const codexSkillKey = bot?.executorBinding?.codexHomeId || bot.id;
            const usePromptFallback = !isCodexAppServer ||
              (typeof mainCtx.codexExtraRootsFallbackCache !== 'undefined' && mainCtx.codexExtraRootsFallbackCache.get(codexSkillKey) === true) ||
              !(channelSkillPlan?.extraSkillRoots?.length > 0);
            const channelMessages = usePromptFallback && channelSkillPlan?.promptBlock && typeof mainCtx.applySkillPromptToMessages === 'function'
              ? mainCtx.applySkillPromptToMessages(messages, channelSkillPlan.promptBlock)
              : messages;
            const result = await mainCtx.executionHost.runNativeTask({ botId: bot.id, sessionKey: 'telegram:' + bot.id + ':' + chatId,
              spec, transport: bot.agent.transport, model: bot.agent.model,
              ...(bot.agent?.reasoningEffort ? { reasoningEffort: bot.agent.reasoningEffort } : {}),
              ...(bot.agent?.executionMode ? { executionMode: bot.agent.executionMode } : {}),
              ...(isCodexAppServer && channelSkillPlan?.extraSkillRoots?.length ? { extraSkillRoots: channelSkillPlan.extraSkillRoots } : {}),
              ...(isCodexAppServer && channelSkillPlan?.skillManifestHash ? { skillManifestHash: channelSkillPlan.skillManifestHash } : {}),
              ...(isCodexAppServer && channelSkillPlan?.codexSkillInputs?.length ? { explicitCodexSkills: channelSkillPlan.codexSkillInputs } : {}),
              prompt: mainCtx.agents.composePrompt(channelMessages),
              cwd: channelCwd, signal, timeoutMs: 180000,
              onPermission: (params, operation) => {
                mainCtx.toolHistory.record({ runId: run.id, botId: bot.id, hostId: run.hostId, type: 'native-approval',
                  name: String(params && params.toolCall && params.toolCall.kind || 'native-tool'), approvalId: mainCtx.crypto.randomUUID(),
                  decision: (operation && operation.signal || signal)?.aborted ? 'canceled' : 'denied', code: 'CHANNEL_APPROVAL_UNAVAILABLE' });
                return null;
              }
            }, mainCtx.executionTarget(run));
            if (isCodexAppServer && result?.nativeSkillDelivery?.extraRootsApplied === false && typeof mainCtx.codexExtraRootsFallbackCache !== 'undefined') {
              mainCtx.codexExtraRootsFallbackCache.set(codexSkillKey, true);
            }
            mainCtx.toolHistory.finish(run.id, { status: signal && signal.aborted ? 'canceled' : 'done' });
            return mainCtx.guardBotGeneratedResult(bot.id, result);
          } catch (error) {
            try { mainCtx.toolHistory.finish(run.id, { status: signal && signal.aborted ? 'canceled' : 'failed', stop: error.code || 'AGENT_ERROR' }); } catch (_) {}
            throw error;
          }
        },
        tgApi: mainCtx.config.effective().telegramApiBase,
        log: (m) => console.log('[channel] ' + m)
      });
      mainCtx.screenManager = new mainCtx.ScreenManager({
        dir: mainCtx.app.getPath('userData'),
        ...mainCtx.screenResourceOptions(),
        log: (m) => console.log('[screen] ' + m)
      });
      mainCtx.screens = new mainCtx.BrowserScreenDriver({ manager: mainCtx.screenManager });
      const existingHostIds = Array.from(new Set([
        ...mainCtx.actionLedger.list(), ...mainCtx.toolHistory.data.runs, ...mainCtx.readTasks().filter(task => task.executorKind !== 'remote')
      ].map(record => record?.hostId).filter(value => value !== undefined && value !== null && value !== '')));
      mainCtx.executionHost = new mainCtx.LocalExecutionHost({ dir: mainCtx.app.getPath('userData'), screenDriver: mainCtx.screens,
        existingHostIds,
        runAgentTask: (options, engine) => {
          mainCtx.assertExecutionOpen();
          engine = mainCtx.agentDriver.describeAgentDriver(engine).id;
          const botId = options.botId || options.context?.botId;
          if (!mainCtx.botById(botId) || options.botId && options.context?.botId && options.botId !== options.context.botId) {
            throw Object.assign(new Error('应用执行身份无效'), { code: 'BROKER_DENIED' });
          }
          const execute = () => {
            const lease = mainCtx.executorDispatch.current(botId);
            const preparedOptions = { ...options, botId,
              context: mainCtx.desktopToolContext(botId,options.context,options.signal,options.beforeModel) };
            return planProvider.runLeasedProviderTask({ lease, dispatch: mainCtx.executorDispatch, options: preparedOptions, engine,
              host: planProvider.isPlanBot(lease?.bot) ? mainCtx.multiCodexHomes().authorization() : null,
              runDriver: (opts, id) => mainCtx.dshHost.runAgentTools(opts, id) }).then(result => mainCtx.guardBotGeneratedResult(botId, result));
          };
          if (mainCtx.executorDispatch.current(botId)) return execute();
          if (mainCtx.executorService.binding(botId).executorId !== engine) throw Object.assign(new Error('任务执行器与当前绑定不一致'), { code: 'EXECUTOR_BINDING_CHANGED' });
          return mainCtx.executorService.run({ botId, signal: options.signal, runId: options.context?.runId }, lease =>
            mainCtx.executorDispatch.withLease(lease, async () => mainCtx.validateApiExecutorResult(await execute())));
        },
        runNativeTask: options => {
          mainCtx.assertExecutionOpen();
          // Old channel callers may omit the protocol. Resolve only omissions from
          // the saved binding; explicit mismatches remain errors.
          if (options.transport === undefined) options = { ...options, transport: mainCtx.executorService.binding(options.botId).transport };
          if (!mainCtx.executorDispatch.current(options.botId)) {
            const binding = mainCtx.executorService.binding(options.botId);
            if (binding.executorId !== 'agent:' + options.spec?.id || binding.transport !== options.transport ||
                binding.model !== (options.model || '')) throw Object.assign(new Error('任务执行器与当前绑定不一致'), { code: 'EXECUTOR_BINDING_CHANGED' });
            return mainCtx.executorService.run({ botId: options.botId, signal: options.signal, nativeSessionKey: options.sessionKey }, lease =>
              mainCtx.executorDispatch.withLease(lease, () => mainCtx.executionHost.runNativeTask(options)));
          }
          const desktopCodexRequest = options.transport === 'appserver' &&
            require('./desktop-chat-runner').takeDesktopCodexRequest(options, mainCtx.executorDispatch.current(options.botId));
          options = mainCtx.executorDispatch.native(options);
          const originalGuard = options.beforeExecute;
          const importLease = options.useAntigravityImport ? mainCtx.executorDispatch.current(options.botId) : null;
          let imported;
          let importDispatched = false;
          if (importLease) {
            try {
              imported = mainCtx.antigravityConversationOptions(options.botId, importLease.binding, options.sessionKey);
              if (!imported) throw Object.assign(new Error('Antigravity 会话副本已不可用。'), { code: 'AGY_IMPORT_UNAVAILABLE' });
            } catch (error) {
              require('../antigravity-conversation-imports').recordPromptNotSent(importLease, error);
              throw error;
            }
          }
          const guarded = { ...options, ...imported, beforeExecute: () => {
            mainCtx.assertExecutionOpen();
            mainCtx.executionHost.requireCapability('native-agent', mainCtx.executionTarget(options));
            if (options.botId) {
              mainCtx.assertTaskBot(options);
              mainCtx.assertWorkspaceDispatch(mainCtx.currentState.bots.find(value => value.id === options.botId));
            }
            mainCtx.agents.checkBeforeExecute({ signal: options.signal, beforeExecute: originalGuard });
          } };
          const bot = mainCtx.currentState.bots.find(value => value.id === options.botId);
          mainCtx.assertWorkspaceDispatch(bot);
          const complete = result => Promise.resolve(result).then(value => mainCtx.guardBotGeneratedResult(options.botId, value));
          const attachAccountHome = (promise, homeId, homeLabel) => Promise.resolve(promise).then(value => (
            value && typeof value === 'object' && !Array.isArray(value)
              ? { ...value, ...(homeId ? { accountHomeId: homeId } : {}), ...(homeLabel ? { accountHomeLabel: homeLabel } : {}) }
              : value
          ));
          if (guarded.transport === 'appserver') {
            const lease = mainCtx.executorDispatch.current(options.botId);
            const effort = guarded.effort || bot?.agent?.reasoningEffort || undefined;
            if (mainCtx.hasWorkspaceBinding(bot)) throw Object.assign(new Error('请先在应用连接中为此 BOT 绑定 Codex Home。'), { code: 'CODEX_HOME_REQUIRED' });
            if (lease?.prepared.codexHome) {
              const homeId = lease.prepared.codexHome.id || null;
              const homeLabel = lease.prepared.codexHome.path
                ? (mainCtx.path.basename(lease.prepared.codexHome.path).replace(/-[a-f0-9]{8}$/i, '') || mainCtx.path.basename(lease.prepared.codexHome.path))
                : (homeId ? '#' + String(homeId).slice(0, 6) : '');
              return complete(attachAccountHome(mainCtx.codexHomesRuntime().run({ ...guarded, ...(effort ? { effort } : {}), codexHome: lease.prepared.codexHome,
                codexHomeIdentity: lease.binding.codexHomeIdentity }), homeId, homeLabel));
            }
            if (lease?.binding?.codexHomeMode === 'default' || lease?.effectiveBinding?.codexHomeMode === 'default' || lease?.prepared?.codexHomeMode === 'default') {
              const allowSelection = desktopCodexRequest && !guarded.isolated && !guarded.continuation && !guarded.previousLink &&
                lease.binding.executorId === 'agent:codex' && lease.binding.codexHomeMode === 'default' &&
                lease.binding.model === guarded.model && lease.binding.generation === bot.executorBinding?.generation &&
                lease.binding.revision === bot.executorBinding?.revision;
              return complete(mainCtx.resolveHealthyDefaultCodexEnv(guarded.env, allowSelection ? bot : null).then(({ env: effectiveEnv, accountFallback }) => {
                const turn = {
                  ...guarded,
                  env: effectiveEnv,
                  ...(effort ? { effort } : {}),
                  bin: lease.prepared.executableIdentity?.path || guarded.bin,
                  sessionKey: guarded.isolated ? undefined : guarded.sessionKey
                };
                if (!accountFallback) {
                  return attachAccountHome(require('../codex-workspace-executor').runCodexWorkspaceTurn(turn), 'default', '.codex');
                }
                const { home, label, model, assertCurrent, verifyAccount } = accountFallback;
                if (!allowSelection || model !== turn.model) throw Object.assign(new Error('Codex 备用账号绑定已变化'),
                  { code: 'EXECUTOR_BINDING_CHANGED', outcomeUnknown: false });
                assertCurrent();
                return attachAccountHome(mainCtx.codexHomesRuntime().run({
                  ...turn, codexHome: home, codexHomeIdentity: home.identity,
                  sessionKey: turn.sessionKey ? turn.sessionKey + ':standby:' + home.id + ':' + bot.settingsRevision : undefined,
                  expectedModelProvider: 'openai', verifyFallbackAccount: verifyAccount,
                  beforeExecute: () => { assertCurrent(); guarded.beforeExecute(); }
                }), home.id, label);
              }));
            }
            const homeErr = Object.assign(new Error('请先在应用连接中为此 BOT 绑定 Codex Home。'), { code: 'CODEX_HOME_REQUIRED' });
            mainCtx.executorDispatch.markPreDispatchNotSent(options.botId, homeErr);
            throw homeErr;
          }
          if (mainCtx.hasWorkspaceBinding(bot)) return complete(mainCtx.agentWorkspace.run(guarded));
          if (imported) return complete(mainCtx.agentRuntime.run({ ...guarded, onDispatch: async () => {
            importDispatched = true;
            await guarded.onDispatch();
          } }).catch(error => {
            if (!importDispatched) {
              require('../antigravity-conversation-imports').recordPromptNotSent(importLease, error);
              mainCtx.executorDispatch.markPreDispatchNotSent(options.botId, error);
            }
            throw error;
          }));
          const runWithPreDispatchNotSent = (runner, runOptions) => {
            let dispatched = false;
            const wrappedOnDispatch = typeof runOptions.onDispatch === 'function'
              ? async () => { dispatched = true; await runOptions.onDispatch(); }
              : undefined;
            return Promise.resolve(runner({ ...runOptions, ...(wrappedOnDispatch ? { onDispatch: wrappedOnDispatch } : {}) })).catch(error => {
              if (!dispatched) mainCtx.executorDispatch.markPreDispatchNotSent(options.botId, error);
              throw error;
            });
          };
          return complete(runWithPreDispatchNotSent(
            optsArg => (options.sessionKey ? mainCtx.agentRuntime.run(optsArg) : mainCtx.agentRuntime.runOnce({ ...optsArg, sessionKey: 'oneshot:' + guarded.botId })),
            guarded
          ));
        } });
    
      mainCtx.agentWorkspace = new mainCtx.AgentWorkspaceService({
        dir: mainCtx.path.join(mainCtx.app.getPath('userData'), 'agent-workspace'), runtime: mainCtx.agents, env: process.env, executorCatalog: mainCtx.executorCatalog, managedOpenCode: mainCtx.managedOpenCodeRuntime,
        getState: () => mainCtx.currentState,
        commitState: next => {
          mainCtx.assertExecutionOpen();
          mainCtx.normalizePrimary(next);
          const saved = mainCtx.store.save(next);
          if (!saved.ok) throw Object.assign(new Error(saved.message || '智能体工作空间配置未保存'), { code: 'AGENT_WORKSPACE_SAVE_FAILED' });
          mainCtx.replaceCurrentState(next);
          try { mainCtx.syncChannels(next.bots); mainCtx.sendWorkbench('state:changed', next); } catch (_) {}
          return saved;
        },
        assertAllowed: hostBotId => {
          mainCtx.settingsCommitContext.assertCurrent();
          mainCtx.assertExecutionOpen();
          mainCtx.executionHost.requireCapability('native-agent');
          const bot = mainCtx.currentState.bots.find(value => value.id === hostBotId);
          if (!bot) throw Object.assign(new Error('机器人已删除'), { code: 'BOT_REMOVED' });
          mainCtx.assertWorkspaceDispatch(bot);
          return true;
        },
        executeNative: options => options.isolated ? mainCtx.agentRuntime.runOnce({ ...options, sessionKey: 'oneshot:' + options.botId })
          : options.sessionKey ? mainCtx.agentRuntime.run(options)
          : options.spec?.id === 'claude' && options.botId ? mainCtx.agentRuntime.runOnce({ ...options, sessionKey: 'oneshot:' + options.botId })
          : mainCtx.agents.runAgent(options),
        isBusy: hostBotId => Array.from(mainCtx.streams.values()).some(stream => stream.botId === hostBotId) ||
          mainCtx.toolRuns.has(hostBotId) || mainCtx.healthChecks.has(hostBotId) || !!mainCtx.board?.list().some(task => task.botId === hostBotId && task.status === 'running')
      });
    
      // 派单：执行层跑在 bot 自己的工作目录，结果回写会话
      mainCtx.board = new mainCtx.tasksLib.TaskBoard({
        preserveUnstartedQueued: true,
        canStart: task => {
          const bot = mainCtx.botById(task.botId) || { id: task.botId };
          return !require('../executor-queue-state').needsReview(bot, id => mainCtx.executorService.inspect(id));
        },
        pinnedTaskIds: () => mainCtx.supervisor?.pinnedTaskIds() || new Set(),
        algorithmLab: { isEnabled: key => Boolean((typeof mainCtx.desktopPluginHost !== 'undefined' ? mainCtx.desktopPluginHost : null)?.algorithm?.isEnabled?.(key)) },
        // A Bot has one durable executor binding and outcome at a time.
        concurrencyKey: task => 'bot:' + task.botId,
        persist: (list) => mainCtx.writeTasks(list),
        notify: (task, extra) => {
          const projected = task.status === 'queued' && typeof require === 'function'
            ? require('../executor-queue-state').projectQueueState(task, mainCtx.botById(task.botId), id => mainCtx.executorService.inspect(id)) : task;
          let payload = { task: projected };
          if (!extra?.final && String(task?.id || '').startsWith('ownernative_') && ['queued', 'running'].includes(task.status)) {
            try { mainCtx.cliBridge?.notifyNativeTaskStatus?.(task.id, task.status, task); } catch (_) {}
          }
          if (extra && extra.final) {
            const full = mainCtx.board.get(task.id);
            if (full) {
              payload = mainCtx.deliverTaskResult(full);
              if (!payload.task?.resultPending && full.activeAcceptanceResult?.status === 'unmet' &&
                  !(full.supervisionMissionId && mainCtx.supervisor?.get(full.supervisionMissionId)?.team)) {
                setImmediate(() => mainCtx.repairAcceptedTask(full).catch(error => {
                  console.warn('[acceptance] 自动续作未确认：' + (error.code || 'ACCEPTANCE_REPAIR_FAILED'));
                }));
              }
            }
            const latest = payload.task || full || task;
            mainCtx.settleTaskActivity(latest);
            if (extra?.final && String(task?.id || '').startsWith('ownernative_') && mainCtx.cliBridge && typeof mainCtx.cliBridge.finalizeNativeTaskActivity === 'function') {
              const mappedStatus = (latest.resultPending || latest.completionStatus === 'unknown' || latest.status === 'interrupted')
                ? 'unknown'
                : (latest.status === 'done' ? 'completed' : latest.status);
              try { mainCtx.cliBridge.finalizeNativeTaskActivity(task.id, mappedStatus, latest); } catch (_) {}
            }
            const kind = latest.status === 'canceled' ? null : latest.resultPending || latest.status === 'interrupted' ||
              latest.completionStatus === 'unknown' || latest.completionStatus === 'unmet' || full?.activeAcceptanceResult?.status === 'unverifiable' ? 'blocked' :
              latest.status === 'done' ? 'completed' : latest.status === 'failed' ? 'failed' : null;
            if (kind) mainCtx.notifyAttention(kind, latest.botId, latest.id, {
              summary: latest.summary || latest.error || '',
              reason: latest.error || latest.summary || latest.instruction || '',
            });
          }
          if (extra && extra.final && mainCtx.benchmarkBot) {
            setImmediate(() => {
              try { mainCtx.observeBenchmarkTask(mainCtx.board.get(task.id)); }
              catch (error) { console.warn('[benchmark] 任务验收状态未记录：' + (error.code || error.message)); }
            });
          }
          const continuationSource = extra?.final ? mainCtx.board.get(task.id) : null;
          // An explicit recipient choice is already an owner-committed command.
          // The legacy automatic-routing switch must not strand that accepted turn.
          const explicitNextTurn = continuationSource?.steerCommands?.some(command =>
            command.intent === 'next-turn' && command.state === 'queued-next-turn') &&
            continuationSource.followups?.some(item => item.source === 'superbot-steer');
          if (continuationSource && !continuationSource.summary && (explicitNextTurn || mainCtx.superbotEnabled())) {
            setImmediate(() => mainCtx.continueTaskFollowups(task.id).catch(error => {
              mainCtx.board.lastError = error.message;
              if (mainCtx.win && !mainCtx.win.isDestroyed()) mainCtx.win.webContents.send('task:update', {
                task: mainCtx.tasksLib.publicTask(mainCtx.board.get(task.id) || task),
                continuationError: { code: error.code || 'TASK_CONTINUATION_UNCONFIRMED', message: error.message } });
            }));
          }
          if (extra?.final && mainCtx.supervisor) mainCtx.supervisor.notify(payload.task || task);
          try {
            const full = mainCtx.board.get(task.id);
            if (extra?.final) mainCtx.jevAdvice().observeTask(full);
            else if (task.status === 'queued' && full) mainCtx.jevAdvice().observeMessage(full.botId, full.instruction, 'task:' + full.id);
          } catch (_) {}
          if (mainCtx.win && !mainCtx.win.isDestroyed()) {
            mainCtx.win.webContents.send('task:update', payload);
            if (extra?.final && typeof require === 'function') {
              const queueState = require('../executor-queue-state');
              const bot = mainCtx.botById(task.botId);
              const inspect = id => mainCtx.executorService.inspect(id);
              if (queueState.needsReview(bot, inspect)) {
                for (const queued of mainCtx.board?.list(task.botId) || []) {
                  if (queued.id !== task.id && queueState.isUnstarted(queued)) {
                    mainCtx.win.webContents.send('task:update', {
                      task: queueState.projectQueueState(mainCtx.tasksLib.publicTask(queued), bot, inspect)
                    });
                  }
                }
              }
            }
          }
          if (extra?.final && mainCtx.win && !mainCtx.win.isDestroyed()) mainCtx.schedulePrimaryInbox({ sender: mainCtx.win.webContents });
        },
        runner: async (task, ctx) => {
          mainCtx.assertTaskBot(task);
          await mainCtx.beginTaskActivity(task, ctx);
          if (ctx.signal.aborted) {
            mainCtx.settleTaskActivity({ ...task, status:'canceled' });
            throw Object.assign(new Error('任务已取消'), { code:'ABORTED' });
          }
          if (task.executorKind === 'remote') {
            if (!mainCtx.isNodeBot(task.botId)) throw Object.assign(new Error('Bot 执行位置已变化，未将任务移到本机执行'), { code: 'REMOTE_TARGET_MISMATCH' });
            if (task.remoteExecution?.version === 2) require('../cua-dispatch-receipt').cuaOrigin(task);
            return mainCtx.trackExecution(mainCtx.remoteExecution.run(task, { ...ctx, save: () => mainCtx.board.save() }));
          }
          if (!task.hostId) return Promise.reject(Object.assign(new Error('任务缺少已核实的执行主机，未启动执行器'), { code: 'EXECUTION_TARGET_REQUIRED' }));
          const binding = mainCtx.executorService.binding(task.botId);
          if (task.executorKind === 'agui' || task.transport === 'agui' || task.aguiExecution !== undefined) {
            const descriptor = mainCtx.tasksLib.validateAguiExecution(task.aguiExecution);
            if (task.executorKind !== 'agui' || task.transport !== 'agui' || binding.executorId !== 'agui:' + descriptor.id || binding.connectionId !== descriptor.id || binding.connectionRevision !== descriptor.revision) throw Object.assign(new Error('外部任务绑定已变化。'), { code: 'EXECUTOR_BINDING_CHANGED' });
          } else if (task.executorKind === 'api' || task.transport === 'api') {
            const current = mainCtx.currentApiDispatch(mainCtx.botById(task.botId));
            mainCtx.delegation.resolveApiDispatch(task, mainCtx.botById(task.botId), current.api, current.driver);
            if (binding.executorId !== current.driver.id) throw Object.assign(new Error('任务执行器与当前绑定不一致'), { code: 'EXECUTOR_BINDING_CHANGED' });
          } else if (task.delegatedExecutor !== undefined) {
            const delegated = mainCtx.tasksLib.validateDelegatedExecutor(task.delegatedExecutor);
            const liveAuthority = require('../executor-catalog').localAgentDelegationAuthority(mainCtx.botById(task.botId), binding);
            if (!task.acceptedCommand || delegated.authority !== liveAuthority || task.executorKind !== undefined ||
                delegated.agentId !== task.agentId || delegated.transport !== task.transport ||
                delegated.model !== (task.model || '')) {
              throw Object.assign(new Error('任务执行器与当前绑定不一致'), { code: 'EXECUTOR_BINDING_CHANGED' });
            }
          } else if (binding.executorId !== 'agent:' + task.agentId || binding.transport !== task.transport || binding.model !== (task.model || '')) {
            throw Object.assign(new Error('任务执行器与当前绑定不一致'), { code: 'EXECUTOR_BINDING_CHANGED' });
          }
          try {
            const settled = await mainCtx.trackExecution(mainCtx.executorService.run({ ...taskOrigin.options(task, ctx.signal), ...(task.executionBudget ? { budget: task.executionBudget } : {}) }, lease =>
            mainCtx.executorDispatch.withLease(lease, async () => {
              if (!task.summary && task.acceptedCommand?.scopeRef?.includes(':organization:')) {
                mainCtx.assertTaskBot(task); lease.guard();
                if (task.cwd !== mainCtx.store.workDir(task.botId)) throw Object.assign(new Error('Task workspace changed'), { code: 'WORKSPACE_IDENTITY_CHANGED' });
                mainCtx.store.ensureWork(task.botId);
              }
              mainCtx.stampTaskExecution(task, lease, () => mainCtx.board.save());
              mainCtx.board.notify(mainCtx.tasksLib.publicTask(task));
              const result = await mainCtx.runLocalQueuedTask(task, { ...ctx, signal: lease.signal, trackDependency: lease.trackDependency });
              lease.guard();
              const recorded = require('../task-native-terminal').recordClaudeTaskOutcome(task, lease, result);
              require('../claude-peer').checkPeerResult(task, result, recorded, mainCtx.desktopTools);
              if (task.activeAcceptance && (result.outputGuard?.unavailable || result.outputGuard?.modelReplyBlocked))
                task.activeAcceptanceOutputUnavailable = true;
              return mainCtx.stageExecutorTaskResult(task, result, { save: () => mainCtx.board.save(), maxOutput: mainCtx.board.limits.maxOutput });
            })));
            mainCtx.attachTaskNativeTerminal(task, mainCtx.executorService.inspect(task.botId), settled, { save: () => mainCtx.board.save() });
            return settled;
          } catch (error) {
            if (error.taskTerminalSaveUnknown) { mainCtx.board.acceptanceUncertain = true; mainCtx.board.lastError = error.message; }
            try { mainCtx.attachTaskNativeTerminal(task, mainCtx.executorService.inspect(task.botId), error, { rejected: true, save: () => mainCtx.board.save() }); }
            catch (saveError) { error.completionStatus = 'unknown'; mainCtx.board.acceptanceUncertain = true; mainCtx.board.lastError = saveError.message; }
            throw error;
          }
        }
      });
      mainCtx.board.load(mainCtx.readTasks());
      if (!mainCtx.profileWriteBlocked) mainCtx.recoverExecutorTaskResults(mainCtx.board.tasks, { getBot: mainCtx.botById, save: () => mainCtx.board.save() });
      mainCtx.browserTaskFiles = new mainCtx.BrowserTaskFiles({ store: mainCtx.store, screens: mainCtx.screens, getState: () => mainCtx.currentState,
        saveState: () => mainCtx.store.save(mainCtx.currentState),
        publish: () => mainCtx.sendWorkbench('state:changed', mainCtx.currentState) });
      mainCtx.remoteExecution = new mainCtx.RemoteExecutionPool({ getNodes: () => mainCtx.config.nodeConfigs(), getDefaultNodeId: () => mainCtx.config.nodeView().defaultNodeId, getClient: id => mainCtx.nodeClient(undefined, id), getBotHost:id=>{const bot=mainCtx.currentState.bots.find(b=>b.id===id);return bot?.executionLocation==='node' ? bot.nodeHostId || '' : null;}, getTasks: () => mainCtx.board.list(), saveTasks: () => mainCtx.board.save(),
        prepareAttachments: (task, { signal }) => {
          mainCtx.assertExecutionOpen(); mainCtx.toolLib.checkAbort(signal);
          return mainCtx.readTaskAttachments({ store: mainCtx.store, state: mainCtx.currentState, botId: task.botId, attach: task.attach || [] });
        },
        importArtifacts: async (task, artifacts, context) => {
          for (const artifact of artifacts.slice(0, 40)) {
            context.guard();
            if ((task.browserArtifacts || []).some(item => item.artifactId === artifact.artifactId && item.hostId === context.hostId)) continue;
            const file = await context.download(artifact.artifactId);
            if (file.botId !== task.botId || file.taskId !== context.remoteTaskId || file.hostId !== context.hostId ||
                file.artifactId !== artifact.artifactId || typeof file.data !== 'string' || file.data.length > 1398104) {
              throw Object.assign(new Error('节点任务文件归属或大小无效'), { code: 'BROWSER_ARTIFACT_DENIED' });
            }
            const bytes = Buffer.from(file.data, 'base64');
            if (bytes.length > 1024 * 1024 || file.bytes !== bytes.length || file.sha256 !== artifact.sha256 ||
                mainCtx.crypto.createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
              throw Object.assign(new Error('节点任务文件校验失败'), { code: 'BROWSER_DOWNLOAD_CHANGED' });
            }
            context.guard();
            const delivered = mainCtx.browserTaskFiles.importArtifact({ botId: task.botId, artifactId: file.artifactId,
              hostId: context.hostId, taskId: task.id, runId: task.runId || task.id, name: file.originalName || file.name, bytes, sha256: file.sha256 });
            task.browserArtifacts = [...(task.browserArtifacts || []), delivered];
            mainCtx.board.save();
          }
        },
        onEvent: (channel, payload) => {
          if (channel === 'execution:reset' || channel === 'execution:tasks') {
            mainCtx.updateRemoteTaskProjection(payload);
          } else if (channel === 'execution:identity') {
            const status = mainCtx.remoteExecution.statusForHost(payload.hostId);
            if (status.connected && payload.epoch === status.epoch && payload.hostId === status.host?.id) mainCtx.sendWorkbench('node:execution-status', mainCtx.remoteExecution.status());
          } else if (channel === 'screen:update') {
            const items = Array.isArray(payload.screens) ? payload.screens : [payload.screen || payload];
            mainCtx.sendWorkbench(channel, { screens: mainCtx.workbenchBrowserScreens(items) });
          } else if (mainCtx.isNodeBot(payload.botId)) {
            if (channel === 'tool:event' && payload.type === 'approval-resolved') mainCtx.automatedObservationAttempts.delete(payload.id);
            if (channel !== 'tool:approval') { mainCtx.sendWorkbench(channel, payload); return; }
            const canReview = mainCtx.workstationReviewAvailable(payload.id);
            const review = mainCtx.currentRemoteObservation(payload.id);
            let grant;
            try { if (review) grant = mainCtx.observationStore().current(payload.botId); } catch (_) {}
            if (grant && mainCtx.observationGrantMatches(grant, review.description) && !mainCtx.automatedObservationAttempts.has(payload.id) &&
                mainCtx.automatedObservationAttempts.size < 512) {
              mainCtx.automatedObservationAttempts.add(payload.id);
              const fallback = result => {
                if (mainCtx.remoteExecution?.approvals.has(payload.id))
                  mainCtx.sendWorkbench(channel, { ...payload, harvisReviewAvailable: false, observationModeAvailable: !!mainCtx.currentRemoteObservation(payload.id),
                    harvisStatus: result?.message ||
                    '自动审核未完成，请本人审核。' });
              };
              mainCtx.requestHarvisObservationReview(payload.id, grant).then(result => { if (!result.ok) fallback(result); }, () => fallback());
            } else if (!mainCtx.automatedObservationAttempts.has(payload.id)) {
              mainCtx.sendWorkbench(channel, review ? { ...payload, harvisReviewAvailable: canReview, observationModeAvailable: true } : payload);
            }
          }
        },
        onStatus: status => {
          for (const id of mainCtx.automatedObservationAttempts) if (!mainCtx.remoteExecution?.approvals.has(id)) mainCtx.automatedObservationAttempts.delete(id);
          if (status.changedHostId) mainCtx.remoteTaskProjection.clear(status.changedHostId); mainCtx.sendWorkbench('task:snapshot', { epoch: status.epoch });
          mainCtx.sendWorkbench('node:execution-status', status); mainCtx.workbenchScreenList().then(list => mainCtx.sendWorkbench('screen:update', { screens: list })).catch(() => {}); } });
      mainCtx.cloudOnboarding = new mainCtx.CloudOnboarding({root:mainCtx.app.getAppPath(),dir:mainCtx.app.getPath('userData'),config: mainCtx.config,
        getMaterial:mainCtx.cloudMaterial,getChoices:mainCtx.cloudChoices,onConnect:mainCtx.cloudConnect,
        canReplaceTunnel:()=>!mainCtx.board.list().some(t=>t.executorKind==='remote'&&(['queued','running'].includes(t.status)||t.remoteCancelPending||['sending','unknown'].includes(t.remoteSubmission))),
        onProgress:event=>mainCtx.sendWorkbench('cloud:progress',event)});
      // Transport can be restored; execution authority is always connected explicitly.
      mainCtx.cloudOnboarding.restore().catch(()=>{});
      mainCtx.desktopTools = new mainCtx.DesktopTools({ store: mainCtx.store, screens: mainCtx.screens, executionHost: mainCtx.executionHost, board: mainCtx.board, hub: mainCtx.hub, supervisionAuthority: mainCtx.supervisionAuthority,
        getExecutorBinding: id => mainCtx.executorService.binding(id),
        botServiceAdmission: { host: mainCtx.localBotServiceHost, ownerStore: mainCtx.taskOwnerStore,
          resolveParent: mainCtx.resolveOrganizationParent,
          scopeRef: 'personal:' + mainCtx.crypto.createHash('sha256').update(mainCtx.app.getPath('userData')).digest('hex'),
          authorityRef: 'desktop:' + mainCtx.executionHost.describe().id,
          authorize: () => { mainCtx.assertExecutionOpen(); mainCtx.settingsCommitContext.assertCurrent(); },
          getSnapshot: id => {
            const live = mainCtx.botById(id);
            if (!live) throw Object.assign(new Error('Bot removed'), { code: 'BOT_REMOVED' });
            const binding = mainCtx.executorService.binding(id);
            const configuration = [live.agent, require('../bot-service-organization-admission').executionBindingIdentity(binding), live.workspaceBinding, live.workspaceInstanceId,
              live.workspaceInstanceRevision, live.settingsRevision, live.permissionRevision, live.harness,
              live.model, live.providerId, live.persona, live.skills, live.attachedLocalSkills, live.disabledSkillIds, live.memory, live.toolsEnabled,
              live.containerEnabled, live.desktopEnabled, live.executionLocation, live.nodeHostId,
              ...(binding.executorId==='agent:claude' && mainCtx.agentRuntime.claudeRepair
                ? [mainCtx.agentRuntime.claudeRepair.currentRoute(id)] : []),
              !live.agent && !/^agui:/.test(binding.executorId) ? mainCtx.config.effective(live.providerId) : null];
            return { bot: live, binding, authorityRevision: mainCtx.currentState.ownerSettingsRevision || 0,
              cwdIdentity: mainCtx.crypto.createHash('sha256').update(mainCtx.store.workDir(id)).digest('hex'),
              configurationDigest: mainCtx.crypto.createHash('sha256').update(JSON.stringify(configuration)).digest('hex') };
          } },
        validateSupervisionDispatch:(token,req,ctx,owner)=>mainCtx.supervisionAuthority.consumeDispatch(token,req,ctx,owner), getState: () => mainCtx.currentState,
        assertStateCompatibility: next => mainCtx.assertOrgWorkspaceCompatibility(mainCtx.app.getPath('userData'), next),
        prepareApiDispatch: mainCtx.prepareApiDispatch, beforeBrowserEnqueue: mainCtx.beforeBrowserEnqueue, remoteDispatch: mainCtx.dispatchRemote,
        onTaskDispatched: async () => { if (mainCtx.superbotEnabled()) mainCtx.superbotSubs(); },
        presentFile: (botId, name) => {
          const bot = mainCtx.botById(botId);
          const resolved = mainCtx.fileViewerLib.resolveSpaceFile(mainCtx.store, botId, name);
          mainCtx.sendWorkbench('file:card', { botId, name: resolved.name, kind: resolved.kind });
          return { ok: true, name: resolved.name, kind: resolved.kind, note: '文件卡片已放进对话，是否打开由用户决定' };
        },
        primaryChanged: previous => {
          mainCtx.cancelInvalidToolRuns(previous);
          if (mainCtx.hardwareInputModes?.snapshot().mode === 'usb-display') mainCtx.hardwareInputModes.invalidate('DISPLAY_PRIMARY_CHANGED', { persist: true }).catch(() => {});
        },
        claimScreen: (id, runId) => {
          const owner = mainCtx.screenClaims.get(id);
          if (!runId || (owner && owner !== runId)) throw Object.assign(new Error('这个屏幕正由另一轮任务使用'), { code: 'SCREEN_BUSY' });
          mainCtx.screenClaims.set(id, runId);
          mainCtx.screenRunHolds.touch(runId, id);
        },
        changed: state => { mainCtx.supervisor?.syncAuthority(); mainCtx.cancelInvalidToolRuns(); mainCtx.cancelDeletedBotTasks(); mainCtx.resetDeletedAgentSessions();
          try { mainCtx.syncChannels(state.bots); } catch (_) {} mainCtx.sendWorkbench('state:changed', state); } });
      mainCtx.desktopTools.claudePeers = require('../claude-peer').createClaudePeers({
        desktop:mainCtx.desktopTools, router:mainCtx.agentRuntime.claudeRepair,
        approve:(...args)=>mainCtx.requestToolPermission(...args)
      });
      try {
        mainCtx.supervisor = mainCtx.createSupervisorHost({ authority:mainCtx.supervisionAuthority, home: mainCtx.app.getPath('userData'), board: mainCtx.board, store: mainCtx.store,
          taskIntegrity: () => mainCtx.supervisionTaskIntegrity,
          getState: () => mainCtx.currentState, assertOpen: mainCtx.assertExecutionOpen,
          describeExecution: bot => {
            const { executorId, transport, model, generation } = mainCtx.executorService.binding(bot.id);
            return { execution: bot.agent?.id ? bot.agent : mainCtx.prepareApiDispatch(bot, { mode: 'text' }),
              binding: { executorId, transport, model, generation } };
          },
          canRetryReadOnly: task => mainCtx.executorService.canRetryReadOnly(taskOrigin.options(task)),
          dispatch: (req, ctx, owner) => mainCtx.desktopTools.dispatch(req, ctx, owner),
          changed: mission => {
            mainCtx.sendWorkbench('supervision:update', mission.team ? { id:mission.id, status:mission.status } : mission);
            if (['complete', 'needs_user'].includes(mission.status)) mainCtx.notifyAttention(mission.status === 'complete' ? 'completed' : 'blocked', mission.supervisorBotId, mission.id, {
              summary: mission.summary || mission.goal || '',
              reason: mission.reason || mission.summary || '监督任务需要人工确认',
            });
          } });
        mainCtx.desktopTools.supervisor = mainCtx.supervisor;
      } catch (error) { console.warn('[supervision] 未启动：' + error.message); }
      const startChannelRuntime = mainCtx.hub.start.bind(mainCtx.hub);
      mainCtx.hub.start = (...args) => { mainCtx.settingsCommitContext.assertCurrent(); return mainCtx.settingsCommitContext.detach(() => startChannelRuntime(...args)); };
      let publishedScreenSignature = '';
      const screenStateTimer = setInterval(() => {
        if (mainCtx.win && !mainCtx.win.isDestroyed() && mainCtx.win.isVisible()) mainCtx.workbenchScreenList().then(list => {
          const signature = JSON.stringify(list);
          if (signature === publishedScreenSignature) return;
          publishedScreenSignature = signature;
          mainCtx.sendWorkbench('screen:update', { screens: list });
        }).catch(() => {});
      }, 1500);
      screenStateTimer.unref();
      if (!mainCtx.profileWriteBlocked) mainCtx.board.tasks.filter((task) => ['done', 'failed', 'canceled', 'interrupted'].includes(task.status)).forEach((task) => {
        mainCtx.deliverTaskResult(task);
      });
      mainCtx.supervisor?.recover();
      mainCtx.hub.on('status', (s) => {
        if (mainCtx.win && !mainCtx.win.isDestroyed()) mainCtx.win.webContents.send('channel:status', s);
      });
      mainCtx.hub.on('message', (m) => {
        if (mainCtx.win && !mainCtx.win.isDestroyed()) mainCtx.win.webContents.send('channel:message', m);
      });
    
      const buildCompanionSessionHints = () => {
        const hints = {};
        const bots = Array.isArray(mainCtx.currentState?.bots) ? mainCtx.currentState.bots : [];
        const taskList = Array.isArray(mainCtx.board?.tasks) ? mainCtx.board.tasks : [];
        const cleanLine = (text, max = 26) => {
          const s = String(text || '')
            .replace(/```[\s\S]*?```/g, ' ')
            .replace(/[`#*>\[\]]+/g, '')
            .replace(/\s+/g, ' ')
            .trim();
          if (!s) return '';
          return [...s].length > max ? [...s].slice(0, max).join('') + '…' : s;
        };
        for (const b of bots) {
          if (!b || !b.id) continue;
          const msgs = Array.isArray(b.messages) ? b.messages : [];
          const lastUser = [...msgs].reverse().find(m => m && typeof m === 'object' && m.role === 'user' && typeof m.text === 'string' && m.text.trim());
          const lastBot = [...msgs].reverse().find(m => m && typeof m === 'object' && (m.role === 'bot' || m.role === 'assistant') && typeof m.text === 'string' && m.text.trim());
          const activeTask = taskList.find(t => t && t.botId === b.id && ['running', 'queued'].includes(t.status));
          const userLine = cleanLine(lastUser?.text, 22);
          const botLine = cleanLine(lastBot?.text, 26);
          const taskLine = cleanLine(activeTask?.title || activeTask?.name || '', 22);
          let topic = taskLine || userLine || '';
          if (topic && [...topic].length <= 4 && botLine) {
            topic = `${b.name} · ${cleanLine(botLine, 16)}`;
          } else if (topic) {
            topic = `${b.name} · ${topic}`;
          } else if (botLine) {
            topic = `${b.name} · ${cleanLine(botLine, 16)}`;
          } else {
            topic = `${b.name}`;
          }
          hints[b.id] = {
            topic,
            detail: botLine || (userLine ? `最新提问：${userLine}` : ''),
            messageCount: msgs.length
          };
        }
        return hints;
      };
      const currentCompanionView = () => mainCtx.companionView(mainCtx.currentState, mainCtx.board ? mainCtx.board.tasks : [], mainCtx.streams, mainCtx.approvals, mainCtx.companionOutcomes,
        mainCtx.desktopCompanion ? { ...mainCtx.desktopCompanion.pinnedConfig(), sessionHints: buildCompanionSessionHints() } : null);
      try { mainCtx.mcpActivityHud = require('../mcp-activity-hud').createDesktopMcpHud(mainCtx); }
      catch (_) { console.warn('MCP 悬浮窗不可用，继续在主窗口显示任务进度。'); }
      mainCtx.desktopCompanion = new mainCtx.DesktopCompanion({ BrowserWindow: mainCtx.BrowserWindow, screen: mainCtx.screen, ipcMain: mainCtx.ipcMain, root: APP_ROOT, dir: mainCtx.app.getPath('userData'), language: mainCtx.appearance.activeLanguage,
        getView: currentCompanionView,
        openMain: mainCtx.openCompanionBot,
        openVoiceCall: botId => {
          if (!mainCtx.win || mainCtx.win.isDestroyed() || mainCtx.win.webContents.isDestroyed() || mainCtx.win.webContents.isLoadingMainFrame()) {
            return { ok: false, code: 'VOICE_WINDOW_NOT_READY' };
          }
          const target = mainCtx.botById(botId || mainCtx.currentState?.activeId);
          if (!target || ['node', 'remote'].includes(target.executionLocation) || target.nodeHostId) {
            return { ok: false, code: 'VOICE_BOT_UNAVAILABLE' };
          }
          mainCtx.showWindowSafely(mainCtx.win);
          mainCtx.sendWorkbench('companion:open-voice-call', { botId: target.id });
          return { ok: true };
        },
        onFeedFile: (slot, data) => mainCtx.feedCompanionBot(data && data.botId, data),
        openPermissionGuide: service => mainCtx.getSystemPermissionsService().openGuide({
          service: typeof service === 'string' ? service : 'screen_capture',
          lang: mainCtx.appearance?.activeLanguage || 'zh-CN',
        }),
        meetingManager: mainCtx.getExternalMeetingManager(),
        meetingCloud: request => {
          const allowed = new Set(['status', 'list-meetings', 'create-meeting', 'save-token', 'open-auth-page', 'cli-login', 'open-login-url']);
          const action = typeof request?.action === 'string' ? request.action : 'status';
          if (!allowed.has(action)) return Promise.resolve({ ok: false, code: 'TMEET_ACTION_DENIED', message: '悬浮窗不支持该操作' });
          return mainCtx.handleTencentMeetingAction(request, { allowCopilotOpen: false });
        },
        changed: status => {
          mainCtx.hardwareRuntime?.refresh();
          mainCtx.sendWorkbench('companion:changed', status);
        } });
      mainCtx.hardwareManager = new mainCtx.HardwareManager({ dir: mainCtx.app.getPath('userData'),
        getCompanion: () => ({ ...currentCompanionView(), enabled: mainCtx.desktopCompanion.enabled }),
        changed: snapshot => mainCtx.sendWorkbench('hardware:changed', snapshot) });
      mainCtx.hardwareManager.start();
      const bindHardwareModeReaders = () => {
        // Runtime construction installs legacy readers. Reapply the mode's views
        // after construction and on cold USB startup, without creating any runtime.
        mainCtx.hardwareManager.getGateway = () => mainCtx.hardwareInputModes?.snapshot().mode === 'usb-display'
          ? mainCtx.voiceDisplayControl?.resource?.gateway?.status() || null : mainCtx.hardwareRuntime?.gateway?.status() || null;
        mainCtx.hardwareManager.getDisplay = () => mainCtx.hardwareInputModes?.snapshot().mode === 'usb-display' ? null : mainCtx.hardwareRuntime?.display?.snapshot() || null;
        mainCtx.hardwareManager.getVoice = () => mainCtx.hardwareInputModes?.snapshot().mode === 'usb-display'
          ? { available: false, status: 'unavailable', reason: 'USB_DISPLAY_ONLY' } : mainCtx.hardwareRuntime?.voiceSnapshot() || null;
      };
      const createHardwarePttRuntime = () => {
        const readCompanion = () => typeof currentCompanionView === 'function' ? currentCompanionView() : mainCtx.companionView(mainCtx.currentState, mainCtx.board?.list() || [], mainCtx.streams, mainCtx.approvals, mainCtx.companionOutcomes);
        const owner = new (require('../hardware-runtime').HardwareRuntime)({
        inputArbiter: mainCtx.voiceInputArbiter, speechProvider: mainCtx.getVoiceSpeechProvider(),
        dir: mainCtx.app.getPath('userData'), root: APP_ROOT, BrowserWindow: mainCtx.BrowserWindow, manager: mainCtx.hardwareManager,
        getTarget: () => mainCtx.desktopCompanion.enabled
          ? readCompanion().bot : null,
        send: (channel, payload) => {
          if (!mainCtx.win || mainCtx.win.isDestroyed() || mainCtx.win.webContents.isDestroyed() || mainCtx.win.webContents.isLoadingMainFrame()) return false;
          mainCtx.win.webContents.send(channel, payload); return true;
        },
        getRenderer: () => mainCtx.win && !mainCtx.win.isDestroyed() && !mainCtx.win.webContents.isDestroyed() && !mainCtx.win.webContents.isLoadingMainFrame() ? mainCtx.win.webContents : null,
        stopRun: streamId => mainCtx.stopDesktopStream(streamId, true),
        readTtsProfile: () => (mainCtx.config.data.profiles || []).find(item => {
          try { return new URL(item.baseUrl).hostname === 'token-plan.cn-beijing.maas.aliyuncs.com' && item.apiKey; } catch (_) { return false; }
        }),
        isExecutionOpen: () => !mainCtx.profileWriteBlocked && !mainCtx.executionClosing && !mainCtx.shutdownStarted,
        getCompanion: () => ({ ...readCompanion(), enabled: mainCtx.desktopCompanion.enabled })
        });
        mainCtx.hardwareRuntime = owner;
        bindHardwareModeReaders();
        return owner;
      };
      mainCtx.voiceDisplayControl = new (require('../control-only-runtime').DisplayControlRuntime)({
        readDisplayConfig: () => require('../hardware-config').readHardwareConfig(mainCtx.app.getPath('userData'), { displayConsent: true }),
        createGateway: pairing => new (require('../hardware-gateway').HardwareGateway)(pairing),
        getPrimaryBotId: () => mainCtx.botById(mainCtx.currentState.primaryBotId)?.id || null,
        isExecutionOpen: () => !mainCtx.profileWriteBlocked && !mainCtx.executionClosing && !mainCtx.shutdownStarted,
        isTextScope: id => mainCtx.currentState.primaryBotId === id && mainCtx.currentState.activeId === id && mainCtx.currentState.botMode !== 'space' && mainCtx.currentState.view === 'chat',
        onState: () => { mainCtx.hardwareInputModes?.notify(); mainCtx.hardwareManager.notify(); }
      });
      mainCtx.hardwareInputModes = new (require('../hardware-input-mode').HardwareInputModes)({
        display: mainCtx.voiceDisplayControl,
        store: new (require('../hardware-input-mode-store').HardwareInputModeStore)(mainCtx.app.getPath('userData')),
        createPtt: createHardwarePttRuntime, getPtt: () => mainCtx.hardwareRuntime,
        getPrimaryBotId: () => mainCtx.botById(mainCtx.currentState.primaryBotId)?.id || null,
        isOpen: () => !mainCtx.profileWriteBlocked && !mainCtx.executionClosing && !mainCtx.shutdownStarted,
        isFocused: () => !!mainCtx.win && !mainCtx.win.isDestroyed() && mainCtx.win.isFocused(),
        onState: snapshot => { mainCtx.sendWorkbench('hardware:voice-display-changed', snapshot); mainCtx.hardwareManager.notify(); }
      });
      // USB mode never constructs HardwareRuntime, HardwareAudio or a speech provider.
      // Only an absent mode file preserves the original pairing.enabled startup rule.
      bindHardwareModeReaders();
      mainCtx.hardwareInputModes.start().catch(error => { mainCtx.hardwareInputModes.notify(error.code || 'HARDWARE_MODE_START_FAILED'); });
      await mainCtx.initializeDesktopPlugins();
      mainCtx.registerIpc();
      mainCtx.getHistoryNavigation().start().catch(error => console.warn('本机历史定位入口不可用', error.code || 'VAULT_UNAVAILABLE'));
      if (mainCtx.managedOpenCodeRuntime.status().supported && !mainCtx.profileWriteBlocked) {
        const check = () => mainCtx.trackExecution(mainCtx.checkOpenCodeRelease()).catch(() => {});
        mainCtx.executorVersionTimer = setInterval(check, 60 * 60 * 1000);
        mainCtx.executorVersionTimer.unref?.();
        check();
      }
      const invokeOwnerSetting = (channel, ...args) => {
        mainCtx.assertExecutionOpen();
        const handler = mainCtx.ownerSettingHandlers.get(channel);
        if (!handler) throw Object.assign(new Error('当前宿主没有这项设置入口。'), { code: 'SETTINGS_UNAVAILABLE' });
        return handler({ sender: mainCtx.win?.webContents }, ...args);
      };
      invokeOwnerSetting.supports = channel => mainCtx.ownerSettingHandlers.has(channel);
      invokeOwnerSetting.withContext = (ctx, channel, ...args) => mainCtx.settingsCommitContext.run(ctx, () => invokeOwnerSetting(channel, ...args));
      const ownerAction = mainCtx.createOwnerSettingsActions({ invoke: invokeOwnerSetting, getState: () => mainCtx.currentState,
        commitState: (next, ctx) => mainCtx.settingsCommitContext.run(ctx, () => mainCtx.commitAgentSettingsState(next, ctx)), config: mainCtx.config, store: mainCtx.store, getDesktopDeps: (botId, ctx) => Object.fromEntries(Object.entries(mainCtx.desktopTools.depsFor(botId)).map(([name, method]) => [name,
          typeof method === 'function' ? (...args) => mainCtx.settingsCommitContext.run(ctx, () => method(...args)) : method])),
        getAgentWorkspace: () => mainCtx.agentWorkspace, getCompanion: () => mainCtx.desktopCompanion, getVault: mainCtx.getVault,
        ...(typeof mainCtx.getAgSetWorkspace === 'function' && typeof mainCtx.canSelectAgSetWorkspace === 'function'
          ? { getAgSetWorkspace: mainCtx.getAgSetWorkspace, isAgSetWorkspaceEligible: mainCtx.canSelectAgSetWorkspace } : {}),
        ...(typeof mainCtx.getLocalDiscoveryHost === 'function' ? { getLocalDiscoveryHost: mainCtx.getLocalDiscoveryHost } : {}) });
      const getAgentSettingsOrganization = () => {
        if (mainCtx.orgWorkspaceService) return mainCtx.orgWorkspaceService.organizationSnapshot();
        const result = mainCtx.readExistingDashboardOrganization(mainCtx.app.getPath('userData'), mainCtx.currentState);
        if (result.status === 'unavailable') throw Object.assign(new Error('组织身份暂不可核实。'), { code: 'SETTINGS_SCOPE_DENIED' });
        return result.organization;
      };
      const agentSettingsApprove = async (detail, ctx) => {
        const run = ctx.approveRun || { id: ctx.runId, botId: ctx.actor.botId, hostId: mainCtx.executionHost.describe().id };
        if (detail.action === 'workspace.execution-apply') {
          const workspace = await mainCtx.getAgSetWorkspace();
          const request = { proposalId: detail.arguments?.proposalId };
          const preview = await workspace.preview(request, ctx);
          if (preview.state !== 'awaiting_confirmation') return { approved: true };
          const copy = mainCtx.describeSettingsApproval(detail, {
            botName: mainCtx.botById(ctx.actor.botId)?.name, workspaceDirectory: preview.canonicalPath,
          });
          const answer = await mainCtx.requestToolPermission({
            name: 'settings_action', id: mainCtx.crypto.randomUUID(), risk: mainCtx.toolLib.RISK.confirm, userConfirmationOnly: true,
            ...copy, args: { action: detail.action, proposalId: request.proposalId, rootId: preview.rootId },
          }, run, ctx.signal, () => { mainCtx.assertExecutionOpen(); ctx.assertAuthorized(); });
          if (!answer.ok && !ctx.signal?.aborted) {
            await workspace.decline(request, ctx);
          }
          return { approved: answer.ok === true };
        }
        const selectedSpace = mainCtx.orgWorkspaceService?.organizationSnapshot().spaces.find(space => space.id === detail.spaceId);
        const botName = detail.target === 'instance' && mainCtx.orgWorkspaceService ? mainCtx.orgWorkspaceService.instance({ spaceId: detail.spaceId, botId: detail.botId }).profile.name : mainCtx.botById(detail.botId || detail.arguments?.botId)?.name;
        const copy = mainCtx.describeSettingsApproval(detail, { botName, spaceName: selectedSpace?.name });
        const answer = await mainCtx.requestToolPermission({ name: 'settings_action', id: mainCtx.crypto.randomUUID(), ...copy, risk: mainCtx.toolLib.RISK.confirm, args: detail,
          ...(detail.action === 'claude.route-select' ? { claudeReview:{kind:'route', botId:detail.arguments.botId,
            botName, modelId:detail.arguments.modelId, fromId:run.botId, fromName:mainCtx.botById(run.botId)?.name} } : {}),
          userConfirmationOnly: detail.action === 'bot.create-with-executor' || detail.action === 'cli.adapter-import' || detail.action === 'claude.route-select' }, run, ctx.signal, () => {
            mainCtx.assertExecutionOpen(); ctx.assertAuthorized();
          });
        return { approved: answer.ok === true };
      };
      const agentSettingsAudit = event => mainCtx.toolHistory.record({ type: 'settings', botId: event.actorBotId, name: event.action,
        decision: event.phase, args: { target: event.target, botId: event.botId, spaceId: event.spaceId, fields: event.fields, expectedRevision: event.expectedRevision } });
      mainCtx.agentSettings = mainCtx.createAgentSettingsHost({ home: mainCtx.app.getPath('userData'), getState: () => mainCtx.currentState,
        commitState: mainCtx.commitAgentSettingsState, getWorkspaceService: mainCtx.getOrgWorkspaceService,
        getOrganization: getAgentSettingsOrganization, config: mainCtx.config, pluginManager: mainCtx.agentPluginManager, ownerAction, assertOpen: mainCtx.assertExecutionOpen,
        approve: agentSettingsApprove,
        audit: agentSettingsAudit
      });
      const { createCliBridgeSettings } = require('../cli-bridge-settings');
      mainCtx.cliBridgeSettings = createCliBridgeSettings({
        home: mainCtx.app.getPath('userData'),
        getState: () => mainCtx.currentState,
        commitState: mainCtx.commitAgentSettingsState,
        getWorkspaceService: mainCtx.getOrgWorkspaceService,
        getOrganization: getAgentSettingsOrganization,
        config: mainCtx.config,
        pluginManager: mainCtx.agentPluginManager,
        ownerAction,
        desktopApprove: agentSettingsApprove,
        audit: agentSettingsAudit,
        assertOpen: mainCtx.assertExecutionOpen,
      });
      mainCtx.restoreMeetingSchedules();
      mainCtx.restoreLocalDeliveryWorkflows();
      if (mainCtx.fs.existsSync(mainCtx.path.join(mainCtx.app.getPath('userData'), 'unified-workspace', 'workspace.db'))) {
        mainCtx.getProjectWatchDesktop().restore().catch(error => console.warn('工程关注恢复：' + (error.code || 'WATCH_FAILED')));
      }
      mainCtx.powerMonitor.on('suspend', () => mainCtx.projectWatchDesktop?.invalidate({ kind: 'host_suspend' }));
      mainCtx.powerMonitor.on('resume', () => mainCtx.projectWatchDesktop?.invalidate({ kind: 'host_resume' }));
      mainCtx.buildMenu();
      if (!mainCtx.profileWriteBlocked) {
        try { mainCtx.recoverPrimaryInbox(); }
        catch (error) { console.warn('[primary-inbox] 收件记录待核查：' + (error.code || 'UNCONFIRMED')); }
      }
      reportStartupProgress({ phase: 'ready', title: '正在打开 Bot Studio', detail: '加载会话、Bot 与布局' });
      createWindow();
      mainCtx.historyLinkHostReady = true;
      if (mainCtx.pendingHistoryLink) { mainCtx.openExternalHistory(mainCtx.pendingHistoryLink); mainCtx.pendingHistoryLink = null; }
      // One local readiness check only after the window becomes ready. Never
      // wait for it before accepting a business task or start a provider call.
      mainCtx.win?.once('ready-to-show', () => {
        if (!mainCtx.profileWriteBlocked && !mainCtx.executionClosing && !mainCtx.shutdownStarted &&
            mainCtx.currentState?.bots?.some(bot => !bot.agent?.id && !bot.nodeHostId &&
              !['node', 'remote'].includes(bot.executionLocation) && (!bot.harness || bot.harness === 'dsh'))) {
          mainCtx.dshHost?.startStartupWarmup?.()?.then(receipt => {
            if (receipt) console.info('[DSH startup readiness]', JSON.stringify(receipt));
          }).catch(() => {});
        }
      });
      if (!process.env.GROKBOT_SMOKE && mainCtx.getAppTrayEnabled()) {
        try { mainCtx.syncAppTray(); } catch (_) {}
      }
      mainCtx.botHealthScheduler?.start();
      mainCtx.desktopCompanion.restore();
      // The owner CLI bridge is a convenience entry: desktop stays fully usable
      // if it cannot start, and the reason is logged for diagnosis.
      mainCtx.cliBridgeHost().start().catch(error => console.warn('CLI 桥启动失败：' + (error.code || error.message)));
      if (!mainCtx.profileWriteBlocked) {
        try { mainCtx.mcpActivityHud?.restore(); } catch (_) { console.warn('MCP 悬浮窗未能恢复。'); }
      }
      // Restore an explicitly approved narrow Bot-service listener once. The
      // preference is validated inside the same serialized service queue; any
      // malformed/scope-drifted state stays closed without retries or UI help.
      if (!mainCtx.profileWriteBlocked) {
        mainCtx.botServices().restoreAutoStart().catch(error => console.warn('BOT 服务自动启动未恢复：' + (error.code || error.message)));
      }
      await mainCtx.getMobileWebManager().restore();
      mainCtx.getMobileWebManager().restoreNative().catch(() => {});
      if (!mainCtx.profileWriteBlocked && mainCtx.currentState.bots.length) {
        mainCtx.platformAccount().snapshot().then(status => status.connected ? mainCtx.getGuestRoomDesktop().action('resume') : null).catch(() => {});
      }
    
      // 上次绑定过的渠道：启动即恢复轮询（Token 在 secrets.json）
      if (prev && Array.isArray(prev.bots)) {
        try { mainCtx.syncChannels(mainCtx.currentState.bots); } catch (e) {}
      }
      if (!mainCtx.profileWriteBlocked && !mainCtx.executionClosing) {
        try {
          const wxStatus = mainCtx.weixinClawbot().status();
          if (wxStatus.ok && wxStatus.bound && wxStatus.autoStart && wxStatus.botId) {
            mainCtx.weixinClawbot().connect().catch(error => console.warn('微信 ClawBot 自动连接未完成：' + (error?.code || error?.message)));
          }
        } catch (_) {}
      }
    
      mainCtx.app.on('activate', () => {
        if (!mainCtx.win || mainCtx.win.isDestroyed()) createWindow();
        else mainCtx.showWindowSafely(mainCtx.win);
      });
    });

    mainCtx.app.on('before-quit', (event) => {
      if (mainCtx.shutdownComplete) return;
      // Startup was refused before any Store or business runtime was initialized.
      // Preserve the recovery failure; there are no business writers to archive.
      if ((!mainCtx.ownsInstanceLock && !mainCtx.store) || (mainCtx.profileWriteBlocked && !mainCtx.store && !mainCtx.unifiedProfileStartupFence)) {
        mainCtx.disposeAppTray();
        mainCtx.executionClosing = true; mainCtx.shutdownStarted = true; mainCtx.shutdownComplete = true;
        return;
      }
      event.preventDefault();
      if (mainCtx.shutdownStarted) return;
      mainCtx.shutdownStarted = true;
      mainCtx.executionClosing = true;
      mainCtx.dshHost?.cancelStartupWarmup?.();
      mainCtx.botPageReview?.close();
      mainCtx.historyNavigation?.close();
      if (mainCtx.historySearchWorker) void mainCtx.historySearchWorker.terminate();
      mainCtx.skillCenterScan?.abort();
      clearInterval(mainCtx.executorVersionTimer);
      const openCodeCleanup = Promise.resolve(mainCtx.managedOpenCodeRuntime?.close()).catch(() => {});
      mainCtx.botHealthScheduler?.stopManual();
      mainCtx.botHealthScheduler?.stop();
      mainCtx.dshHubProtocol?.dispose();
      if (mainCtx.win && !mainCtx.win.isDestroyed()) mainCtx.invalidateDshHubOwner(mainCtx.win.webContents, mainCtx.win.webContents.id);
      const replySpeechCleanup = mainCtx.replySpeechHost?.dispose();
      replySpeechCleanup?.catch(() => {});
      mainCtx.stopMeetingScheduleTimer();
      mainCtx.stopLocalDeliveryTimer();
      mainCtx.projectWatchDesktop?.close();
      try { mainCtx.systemPermissionsService?.closeGuide(); } catch (_) {}
      mainCtx.mcpActivityHud?.dispose();
      mainCtx.mcpActivityHud = null;
      if (mainCtx.desktopCompanion) mainCtx.desktopCompanion.dispose();
      const meetingCleanup = Promise.resolve(mainCtx.externalMeetingManager?.close()).catch(() => {});
      const seeduplexVoiceCleanup = Promise.resolve(mainCtx.seeduplexVoiceHost?.close()).catch(() => {});
      const hardwareCleanup = require('../hardware-runtime').settleHardwareCleanup([
        () => mainCtx.hardwareInputModes?.close(), () => mainCtx.hardwareRuntime?.close(), () => mainCtx.hardwareManager?.dispose(), () => mainCtx.mobileWebManager?.close()]).then(() => mainCtx.voiceSpeechProvider?.close());
      hardwareCleanup?.catch(() => {});
      mainCtx.supervisor?.close();
      let gameMarketCleanup;
      mainCtx.marketFleetService?.stopAdmission();
      const marketCleanup = mainCtx.marketDesktopHost?.close();
      marketCleanup?.catch(() => {});
      mainCtx.marketSources?.close();
      if (mainCtx.board) mainCtx.board.close();
      if (mainCtx.hub) mainCtx.hub.stopAll();
      // Managed desktop turns first persist cancellation in close(); other entry
      // points retain their existing shutdown cancellation path.
      mainCtx.streams.forEach((controller) => { if (!controller.isCurrent) controller.abort(); });
      const sidebarSuggestionsClosed = mainCtx.sidebarGroupSuggestions?.close();
      mainCtx.healthChecks.forEach((controller) => controller.abort());
      // 正在跑的执行层任务：进程跟着退出，状态留给下次启动标成「中断」
      (async () => {
        const botServiceCleanup = mainCtx.localBotServiceHost && mainCtx.localBotServiceHost.close();
        botServiceCleanup?.catch(() => {});
        const steeringCleanup = mainCtx.desktopSteering && mainCtx.desktopSteering.close();
        // Capture can take time to drain; retain steering failures for the later
        // aggregate without allowing an early rejection to become unhandled.
        steeringCleanup?.catch(() => {});
        try {
          const admissionClose = await botServiceCleanup;
          if (admissionClose && !admissionClose.ok) throw Object.assign(new Error('BotService受理尚未排空'), { code: 'BOT_SERVICE_DRAIN_FAILED' });
          await sidebarSuggestionsClosed;
          await openCodeCleanup;
          await meetingCleanup;
          await seeduplexVoiceCleanup;
          await hardwareCleanup;
          await mainCtx.appDemoHost?.close();
          await mainCtx.openScreenHost?.close();
          await mainCtx.browserRecordingHost?.close();
          if (mainCtx.gameRoomRecordingHostPromise) await mainCtx.gameRoomRecordingHostPromise.then(host => host.close(), () => undefined);
          await mainCtx.appRecording?.close();
          mainCtx.nasNavigation?.close();
          await mainCtx.appUseManagement?.close();
          await mainCtx.appUseService?.close();
          await mainCtx.mikaMcpHostInstance?.close();
          await mainCtx.antigravityMcpHostInstance?.close();
          await mainCtx.cuaComputerHost?.close();
          if (mainCtx.cuaIpcRoot) { require('node:fs').rmdirSync(mainCtx.cuaIpcRoot); mainCtx.cuaIpcRoot = undefined; }
          try { mainCtx.mcpAppHost?.close?.(); } catch (_) {}
          for (const pending of [...mainCtx.pendingUserInputs.values()]) { try { pending.finish(null, 'cancelled'); } catch (_) {} }
          mainCtx.pendingUserInputs.clear();
          mainCtx.desktopAguiProjectors.clear();
          await mainCtx.optionalRuntimePackManager?.close();
          await mainCtx.closePluginHosts();
          await mainCtx.officeRuntimeHost?.close();
        } catch (error) {
          console.error('Desktop plugin shutdown failed', error);
          mainCtx.shutdownStarted = false;
          await mainCtx.dialog.showMessageBox({ type: 'error', title: 'Bot Studio 暂未退出', message: '语音、录制或电脑操作尚未确认停止。', detail: '原资料保留，请稍后再次退出。\n' + error.message, buttons: ['知道了'] });
          return;
        }
        gameMarketCleanup = mainCtx.gameMarket?.close();
        gameMarketCleanup?.catch(() => {});
        if (mainCtx.gameSpaceServicePromise) await mainCtx.gameSpaceServicePromise.then(service => service.close(), () => undefined);
        if (steeringCleanup) {
          steeringCleanup.catch(() => {});
          await steeringCleanup.accepted;
        }
        // Stop future claims and drain the current scheduled meeting first. Its
        // adapter uses the shared meeting service to stop and await its own run.
        if (mainCtx.teamModeServicePromise) {
          try { await mainCtx.teamModeServicePromise.then(service => service.close(), () => undefined); }
          catch (error) {
            mainCtx.shutdownStarted = false;
            console.warn('团队接班退出清理未完成：' + error.message);
            await mainCtx.dialog.showMessageBox({ type: 'error', title: 'Bot Studio 暂未退出',
              message: '团队任务尚未确认停止。', detail: '请稍后再次退出。\n' + error.message,
              buttons: ['知道了'] });
            return;
          }
        }
        if (mainCtx.humanTeamDesktopPromise) await mainCtx.humanTeamDesktopPromise.then(service => service.close(), () => undefined);
        if (mainCtx.meetingScheduleServicePromise) {
          try { await mainCtx.meetingScheduleServicePromise.then(service => service.close(), () => undefined); }
          catch (error) {
            mainCtx.shutdownStarted = false;
            console.warn('会议预约退出清理未完成：' + error.message);
            await mainCtx.dialog.showMessageBox({ type: 'error', title: 'Bot Studio 暂未退出',
              message: '预约会议尚未确认停止。', detail: '请稍后再次退出。Bot Studio 会继续等待并重试清理。\n' + error.message,
              buttons: ['知道了'] });
            return;
          }
        }
        if (mainCtx.localDiscoveryHost) await mainCtx.localDiscoveryHost.close();
        if (mainCtx.projectWatchDesktop) await mainCtx.projectWatchDesktop.drain();
        if (mainCtx.projectCollaborationHost) await mainCtx.projectCollaborationHost.close();
        if (mainCtx.unifiedWorkspaceServicePromise) {
          try {
            await mainCtx.jarvisDeliveryReview?.close();
            await mainCtx.unifiedWorkspaceServicePromise.then(service => service.close(), () => undefined);
          }
          catch (error) {
            mainCtx.shutdownStarted = false;
            console.warn('统一任务退出清理未完成：' + error.message);
            await mainCtx.dialog.showMessageBox({ type: 'error', title: 'Bot Studio 暂未退出', message: '统一工作空间任务尚未确认停止。',
              detail: '请稍后再次退出。运行记录保持，未确认结果的任务不会自动重发。\n' + error.message, buttons: ['知道了'] });
            return;
          }
        }
        const healthProbeCleanup = mainCtx.botHealthScheduler && (async () => {
          await mainCtx.botHealthScheduler.whenDrained();
          const receipt = mainCtx.botHealthScheduler.stop();
          if (receipt.ok === false) throw Object.assign(new Error('健康检测关闭状态尚未持久保存'), { code: 'HEALTH_PROBE_CLOSE_UNCONFIRMED' });
        })();
        const cleanup = [healthProbeCleanup, replySpeechCleanup, hardwareCleanup, gameMarketCleanup, marketCleanup, mainCtx.marketFleetService && mainCtx.marketFleetService.close(), mainCtx.jevAdvisor && mainCtx.jevAdvisor.close(), mainCtx.hub && mainCtx.hub.close(), mainCtx.superterminalManager && mainCtx.superterminalManager.close(), mainCtx.magpieManager && mainCtx.magpieManager.close(), mainCtx.feishuManager && mainCtx.feishuManager.close(), mainCtx.weixinClawbotManager && mainCtx.weixinClawbotManager.close(), mainCtx.humanEscalationService && mainCtx.humanEscalationService.close(), mainCtx.supervisor && mainCtx.supervisor.flush(), mainCtx.botServiceManager && mainCtx.botServiceManager.close(), mainCtx.cliBridge && mainCtx.cliBridge.close(), mainCtx.feedbackProposalService && mainCtx.feedbackProposalService.close(), (() => { try { mainCtx.sharedDelegationRegistry?.revokeAll?.(); } catch (_) {} })(), mainCtx.screens && (typeof mainCtx.screens.shutdown === 'function' ? mainCtx.screens.shutdown() : mainCtx.screens.closeAll()),
          mainCtx.cloudOnboarding && mainCtx.cloudOnboarding.close(), mainCtx.agentRuntime && mainCtx.agentRuntime.closeAll(),
          mainCtx.closeCodexWarmRuntime(), mainCtx.closeLocalDeliveryWorkflows(), mainCtx.dshHost?.closeStartupWarmup?.(),
          mainCtx.guestRoomDesktop?.close(), mainCtx.platformAccountClient && mainCtx.platformAccountClient.close(), mainCtx.nodeRouteManager && mainCtx.nodeRouteManager.close(),mainCtx.personalOwnerServicesHost && mainCtx.personalOwnerServicesHost.close(), mainCtx.credentialBrokerHost && mainCtx.credentialBrokerHost.close(), mainCtx.credentialBrokerTunnel && mainCtx.credentialBrokerTunnel.close(),
          mainCtx.multiCodexHomeManager ? mainCtx.multiCodexHomeManager.close() : mainCtx.codexHomeRuntime?.closeAll(),
          mainCtx.agents.shutdownAgents && mainCtx.agents.shutdownAgents(), mainCtx.remoteExecution && mainCtx.remoteExecution.disconnectAll(),
          mainCtx.orgWorkspaceServicePromise && mainCtx.orgWorkspaceServicePromise.then(service => service.close(), () => undefined),
          mainCtx.meetingServicePromise && mainCtx.meetingServicePromise.then(service => service.close(), () => undefined), steeringCleanup];
        const results = await Promise.allSettled(cleanup.filter(Boolean));
        const failed = results.find((result) => result.status === 'rejected');
        if (failed) {
          mainCtx.shutdownStarted = false;
          console.warn('执行器退出清理未完成：' + failed.reason.message);
          await mainCtx.dialog.showMessageBox({ type: 'error', title: 'Bot Studio 暂未退出',
            message: '执行器进程尚未确认停止。', detail: '请稍后再次退出。Bot Studio 会继续等待并重试清理。\n' + failed.reason.message,
            buttons: ['知道了'] });
          return;
        }
        if (steeringCleanup) {
          let steeringResults = [];
          try {
            steeringResults = await steeringCleanup;
            if (Array.isArray(steeringResults) && steeringResults.some(result => result.status === 'blocked')) {
              throw Object.assign(new Error('桌面对话执行器尚未确认停止'), { code: 'AGENT_CLEANUP_FAILED' });
            }
          } catch (error) {
            mainCtx.shutdownStarted = false;
            console.warn('桌面对话执行器退出清理未完成：' + error.message);
            await mainCtx.dialog.showMessageBox({ type: 'error', title: 'Bot Studio 暂未退出',
              message: '桌面对话执行器尚未确认停止。', detail: '请稍后再次退出。Bot Studio 会继续等待并重试清理。\n' + error.message,
              buttons: ['知道了'] });
            return;
          }
        }
        // Aborting active work normally rejects its result; cleanup failures above
        // are separate and must never be mistaken for these expected rejections.
        await Promise.allSettled(Array.from(mainCtx.executions));
        if (mainCtx.agentPluginManager) await mainCtx.agentPluginManager.close();
        // Close admission before taking the drain snapshot, including stop IPC.
        // Already admitted handlers retain their tracked promises until settlement.
        mainCtx.unifiedProfileShutdownFence = true;
        let ipcDrainTimer;
        try {
          const drainWorkbenchIpc = async () => {
            while (mainCtx.inFlightWorkbenchIpc.size) await Promise.allSettled([...mainCtx.inFlightWorkbenchIpc]);
          };
          await Promise.race([drainWorkbenchIpc(), new Promise((_, reject) => { ipcDrainTimer = setTimeout(() => reject(Object.assign(new Error('界面操作尚未结束，请关闭待处理对话框后再次退出'), { code: 'UW_IPC_DRAIN_PENDING' })), 10000); })]);
        } catch (error) {
          mainCtx.unifiedProfileShutdownFence = false; mainCtx.shutdownStarted = false;
          await mainCtx.dialog.showMessageBox({ type: 'error', title: 'Bot Studio 暂未退出', message: '界面操作尚未确认结束，资料尚未归档。',
            detail: '请关闭待处理对话框或等待操作结束后再次退出。新的执行与资料修改保持停止。\n' + error.message,
            buttons: ['知道了'] });
          return;
        } finally { clearTimeout(ipcDrainTimer); }
        try {
          // Accepted work and IPC have drained. Persist the final observation queue
          // before archiving the profile, then stop only our statistics worker.
          if (mainCtx.customerPilotHost) { await mainCtx.customerPilotHost.close(); mainCtx.customerPilotHost = null; }
          if (mainCtx.botKnowledgeHost) { mainCtx.botKnowledgeHost.close(); mainCtx.botKnowledgeHost = null; }
          await mainCtx.closeBotActivityForArchive();
          if (mainCtx.aguiConnections) await mainCtx.aguiConnections.close();
          // Chromium retains exclusive database locks until process shutdown.
          // Flush current sessions, then let an owned lease holder archive only
          // after normal app.quit releases all browser writers and their locks.
          const browserSessions = new Set([mainCtx.session.defaultSession, ...mainCtx.BrowserWindow.getAllWindows().map(window => window.webContents.session)]);
          for (const browserSession of browserSessions) {
            browserSession.flushStorageData();
            await browserSession.cookies.flushStore();
            await browserSession.closeAllConnections();
          }
          await mainCtx.botHealthScheduler?.dispose();
          await mainCtx.archiveUnifiedProfileOnClose({ home: mainCtx.app.getPath('userData'),
            afterExit: true,
            isBoundaryHeld: () => mainCtx.ownsInstanceLock && mainCtx.executionClosing && mainCtx.shutdownStarted && mainCtx.unifiedProfileShutdownFence && mainCtx.executions.size === 0 && mainCtx.inFlightWorkbenchIpc.size === 0 });
        } catch (error) {
          mainCtx.unifiedProfileShutdownFence = false; mainCtx.shutdownStarted = false;
          await mainCtx.dialog.showMessageBox({ type: 'error', title: 'Bot Studio 资料归档未完成', message: '任务已停止，新增资料归档尚未确认。',
            detail: '原资料与失败记录已保留；请检查磁盘空间或目录后再次退出。\n' + error.message, buttons: ['知道了'] });
          return;
        }
        mainCtx.disposeAppTray();
        mainCtx.shutdownComplete = true;
        mainCtx.app.quit();
      })().catch((e) => {
        mainCtx.unifiedProfileShutdownFence = false;
        mainCtx.shutdownStarted = false;
        console.warn('退出清理未完成：' + e.message);
      });
    });

    mainCtx.app.on('window-all-closed', () => {
      if (process.platform !== 'darwin' && !mainCtx.getAppTrayEnabled()) mainCtx.app.quit();
    });
  }


  return {
    describeScreen,
    smokeChat,
    smokeAgentUI,
    smokeTaskUI,
    smokeNodeUI,
    smokeScreenUI,
    smokeSetKey,
    smokeMemoryMigration,
    dispatchStartupProgress,
    reportStartupProgress,
    scheduleStartupSplash,
    dismissStartupSplash,
    createWindow,
    registerAppLifecycle,
  };
}

module.exports = { createWindowLifecycleDomain };
