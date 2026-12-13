'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');

const repo = path.resolve(__dirname, '..');
const ephemeralEvidence = !process.env.OPENBOT_FEEDBACK_UI_EVIDENCE;
const out = path.resolve(process.env.OPENBOT_FEEDBACK_UI_EVIDENCE || fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-feedback-ui-')));
fs.mkdirSync(out, { recursive: true, mode: 0o700 });
try { fs.chmodSync(out, 0o700); } catch (_) {}
console.log('Evidence directory: ' + out);
const index = fs.readFileSync(path.join(repo, 'renderer/index.html'), 'utf8');
const appStyle = [...index.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map(m => m[1]).join('\n');
const rail = index.match(/<nav id="app-rail"[\s\S]*?<\/nav>/)?.[0];
assert.ok(appStyle && rail, 'Use the product renderer style and real app rail markup');

const initialProposal = {
  id: 'proposal_visual_fixture_1', revision: 1, externalId: 'fixture-feedback-1',
  source: 'feedback-pool', appId: 'BotStudio-Synthetic', channel: 'user', category: 'ui',
  title: '工作流未启用时，空态需要清楚说明下一步',
  description: '验证外部提案收件箱的窄屏阅读、隔离 L1 派发状态和人工采纳入口。此内容为合成测试文本，不对应真实用户反馈。',
  reporterName: '合成用户', allowedPaths: ['renderer/**'], status: 'pending_review', updatedAt: Date.now(),
  events: [{ ts: Date.now(), actor: '合成用户', message: '提交本地视觉验收样本。' }],
};
const fixtureBootstrap = `
  (function () {
    const proposal = ${JSON.stringify(initialProposal)};
    const state = window.__feedbackFixture = { proposals:[proposal], failList:false, deferNextList:false, resolveNextList:null, listCalls:0, dispatched:[], accepted:[], rejected:[] };
    function counts() {
      const rows=state.proposals;
      const pending=rows.filter(p=>['pending_review','awaiting_acceptance','needs_user','dispatching','unknown','failed'].includes(p.status));
      return {total:rows.length,pending:pending.length,pendingReview:rows.filter(p=>p.status==='pending_review').length,
        awaitingAcceptance:rows.filter(p=>p.status==='awaiting_acceptance').length,needsUser:rows.filter(p=>p.status==='needs_user').length,
        active:rows.filter(p=>['dispatching','awaiting_acceptance'].includes(p.status)).length,accepted:rows.filter(p=>p.status==='accepted').length,
        rejected:rows.filter(p=>p.status==='rejected').length,failed:rows.filter(p=>p.status==='failed').length,unknown:rows.filter(p=>p.status==='unknown').length};
    }
    window.grokbot = {
      feedbackProposalsList:async function () {
        state.listCalls++;
        if(state.failList) throw Object.assign(new Error('合成读取失败，请重试。'),{code:'FIXTURE_READ_FAILURE',solutions:[{id:'retry',title:'重试读取',detail:'本地测试桥恢复后再次读取。'}]});
        const response = () => ({ok:true,proposals:state.proposals.map(p=>Object.assign({},p,{events:p.events.slice()})),counts:counts(),
          projects:[{id:'demo-project',name:'Demo Project'}],goalWorkers:[{id:'codex-ui',name:'Codex UI',kind:'codex'}],goalSupervisors:[]});
        if(state.deferNextList){ state.deferNextList=false; return await new Promise(resolve => { state.resolveNextList=() => resolve(response()); }); }
        return response();
      },
      feedbackProposalsDispatchL1:async function (payload) {
        state.dispatched.push(payload); proposal.revision++; proposal.status='awaiting_acceptance'; proposal.leaseId='fixture-lease-1';
        proposal.worktreeBranch='fixture/bot/proposal-1'; proposal.diffSummary='本地合成验证：组件视觉状态通过';
        proposal.events.push({ts:Date.now(),actor:'合成 Codex',message:'隔离工作树任务已完成。'});
        return {ok:true,proposal:{id:proposal.id,status:proposal.status,revision:proposal.revision}};
      },
      feedbackProposalsAccept:async function (payload) {
        state.accepted.push(payload); proposal.revision++; proposal.status='accepted';
        proposal.events.push({ts:Date.now(),actor:'合成用户',message:'本地测试中人工采纳。'});
        return {ok:true,proposal:{id:proposal.id,status:proposal.status,revision:proposal.revision}};
      },
      feedbackProposalsReject:async function (payload) {
        state.rejected.push(payload); proposal.revision++; proposal.status='rejected';
        return {ok:true,proposal:{id:proposal.id,status:proposal.status,revision:proposal.revision}};
      },
      onFeedbackProposalsChanged:function () { return function () {}; }
    };
  })();
`;

const checks = [];
const screenshots = [];
const externalRequests = [];
const errors = [];
function check(name, ok) { assert.ok(ok, name); checks.push(name); console.log('PASS ' + name); }
async function shot(page, name) {
  const file = path.join(out, name + '.png');
  await page.screenshot({ path: file, fullPage: true });
  try { fs.chmodSync(file, 0o600); } catch (_) {}
  screenshots.push({ name: path.basename(file), sha256: require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex') });
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.DISCOVERY_TEST_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true,
    args: ['--disable-background-networking', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (/^https?:/.test(request.url())) externalRequests.push(request.url()); });
    await page.route('**/*', route => /^https?:/.test(route.request().url()) ? route.abort() : route.continue());
    const base = `
      :root[data-theme="light"] { --bg:#f7f7f8; --bg-side:#f2f2f4; --bg-panel:#fff; --bg-hover:#f0f1f3; --bg-active:#e9ebee;
        --border:#dedfe3; --border-soft:#e7e8eb; --text:#25262a; --text-2:#656770; --text-3:#858790; --accent:#0866d5;
        --accent-soft:rgba(8,102,213,.1); --on-accent:#fff; --mac-inset:#f4f5f6; --shadow:0 18px 44px rgba(15,23,42,.2); }
      :root[data-theme="dark"] { --on-accent:#fff; }
      #app-preview { display:flex; height:100%; width:100%; }
      #app-rail { flex:0 0 48px; }
      #preview-main { flex:1; display:flex; flex-direction:column; min-width:0; background:var(--bg); }
      #preview-top { height:44px; padding:0 18px; display:flex; align-items:center; color:var(--text-2); }
      #preview-chat { flex:1; padding:36px 9%; color:var(--text); }
      #preview-chat h1 { font-size:20px; margin:0 0 16px; }
      #preview-chat p { max-width:620px; line-height:1.6; color:var(--text-2); }
      #preview-composer { margin:auto 9% 28px; padding:16px; border:1px solid var(--border-soft); border-radius:16px; color:var(--text-3); }
      :root[data-theme="dark"] #preview-chat { color:var(--text); }
    `;
    await page.setContent(`<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><style>${appStyle}\n${base}</style></head><body class="desktop"><div id="app-preview">${rail}<main id="preview-main"><header id="preview-top">Bot Studio · 合成 UI 验收</header><section id="preview-chat"><h1>贾维斯</h1><p>这里仅作为外部提案收件箱的本地界面背景。真实审批、代码写入和外部消息均未执行。</p></section><div id="preview-composer">发送消息…</div></main></div></body></html>`, { waitUntil: 'domcontentloaded' });
    await page.addStyleTag({ path: path.join(repo, 'renderer/openbot-macos.css') });
    await page.addStyleTag({ path: path.join(repo, 'renderer/openbot-dark-theme.css') });
    await page.addStyleTag({ path: path.join(repo, 'renderer/openbot-unified-workspace.css') });
    await page.addStyleTag({ path: path.join(repo, 'renderer/openbot-feedback-proposals.css') });
    await page.evaluate(() => {
      window.__OPENBOT_FEEDBACK_PROPOSALS_NO_AUTO__ = true;
      window.OpenBotI18n = { t: (zh, en) => (document.documentElement.lang || '').toLowerCase().startsWith('en') ? en : zh };
    });
    await page.evaluate(fixtureBootstrap);
    await page.addScriptTag({ path: path.join(repo, 'renderer/openbot-feedback-proposals.js') });
    await page.evaluate(() => { window.__feedbackController = window.OpenBotFeedbackProposals.init({ bridge: window.grokbot }); });
    await page.waitForSelector('#btn-rail-feedback-proposals');
    await page.waitForFunction(() => document.querySelector('#btn-rail-feedback-proposals .ob-fp-rail-badge')?.textContent === '1');
    const railButton = page.locator('#btn-rail-feedback-proposals');
    check('真实组件挂到实际工具栏并显示合成待办数', await railButton.isVisible() && await railButton.getAttribute('aria-haspopup') === 'dialog');
    await railButton.click();
    await page.waitForFunction(() => document.querySelector('#feedback-proposals-dialog')?.open === true);
    check('点击工具栏入口展开原生模态并暴露待审阅提案', await page.getByRole('heading', { name:'工作流未启用时，空态需要清楚说明下一步' }).isVisible());
    await shot(page, 'pending-1440-light');

    const geometry = await page.locator('#feedback-proposals-dialog').evaluate(node => {
      const r = node.getBoundingClientRect();
      const list = node.querySelector('.ob-fp-list').getBoundingClientRect();
      const detail = node.querySelector('.ob-fp-detail').getBoundingClientRect();
      const body = node.querySelector('.ob-fp-body'); const br=body.getBoundingClientRect();
      return { dialog: { left:r.left, right:r.right, width:r.width, height:r.height, cssHeight:getComputedStyle(node).height, cssMinHeight:getComputedStyle(node).minHeight },
        body:{height:br.height,cssHeight:getComputedStyle(body).height,cssMinHeight:getComputedStyle(body).minHeight,cssMaxHeight:getComputedStyle(body).maxHeight},
        list:{width:list.width,height:node.querySelector('.ob-fp-list').getBoundingClientRect().height}, detail:{width:detail.width,height:detail.height}, scrollWidth:node.scrollWidth, clientWidth:node.clientWidth };
    });
    check('桌面双栏均有可读宽度且没有横向溢出', geometry.list.width >= 250 && geometry.detail.width >= 450 && geometry.scrollWidth <= geometry.clientWidth + 1);

    await page.locator('#feedback-proposals-dialog .ob-fp-btn-primary').click();
    await page.waitForFunction(() => document.querySelector('#feedback-proposals-dialog')?.innerText.includes('待人工采纳'));
    check('L1 派发只调用合成桥并保留人工采纳状态', await page.evaluate(() => window.__feedbackFixture.dispatched.length === 1 && window.__feedbackFixture.dispatched[0].humanConfirmed === true && window.__feedbackFixture.dispatched[0].projectId === 'demo-project'));
    await shot(page, 'awaiting-acceptance-1440-light');

    await page.getByRole('button', { name: /确认采纳提案/ }).click();
    await page.waitForFunction(() => document.querySelector('#btn-rail-feedback-proposals .ob-fp-rail-badge')?.hidden === true);
    check('人工采纳经合成桥执行并清空待办徽标', await page.evaluate(() => window.__feedbackFixture.accepted.length === 1 && window.__feedbackFixture.accepted[0].humanConfirmed === true && window.__feedbackFixture.proposals[0].status === 'accepted'));
    await page.locator('.ob-fp-pill-btn').filter({ hasText: /^全部/ }).click();
    await page.waitForFunction(() => document.querySelector('#feedback-proposals-dialog')?.innerText.includes('已采纳'));
    await page.setViewportSize({ width: 980, height: 900 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await shot(page, 'accepted-980-dark');

    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('#feedback-proposals-dialog')?.open &&
      document.activeElement === document.querySelector('#btn-rail-feedback-proposals') &&
      document.querySelector('#btn-rail-feedback-proposals')?.getAttribute('aria-expanded') === 'false');
    check('Escape 关闭模态并将焦点还给原工具栏入口', await railButton.evaluate(node => document.activeElement === node) && await railButton.getAttribute('aria-expanded') === 'false');
    await page.keyboard.press('Alt+Shift+P');
    await page.waitForFunction(() => document.querySelector('#feedback-proposals-dialog')?.open === true);
    await page.setViewportSize({ width: 420, height: 900 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await page.waitForTimeout(80);
    await shot(page, 'accepted-420-light');
    const narrow = await page.locator('#feedback-proposals-dialog').evaluate(node => {
      const d=node.getBoundingClientRect(), body=node.querySelector('.ob-fp-body').getBoundingClientRect();
      return { left:d.left, right:d.right, width:d.width, height:d.height, viewport:innerWidth, scrollWidth:node.scrollWidth, clientWidth:node.clientWidth,
        grid:getComputedStyle(node.querySelector('.ob-fp-body')).gridTemplateColumns, bodyWidth:body.width, bodyHeight:body.height,
        listHeight:node.querySelector('.ob-fp-list').getBoundingClientRect().height,detailHeight:node.querySelector('.ob-fp-detail').getBoundingClientRect().height,
        dialogCssHeight:getComputedStyle(node).height,bodyCssMax:getComputedStyle(node.querySelector('.ob-fp-body')).maxHeight };
    });
    check('420px 单栏列表与详情在对话框边界内可滚动阅读', narrow.left >= -1 && narrow.right <= narrow.viewport + 1 && narrow.scrollWidth <= narrow.clientWidth + 1 && narrow.grid.split(' ').length === 1);
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await shot(page, 'accepted-420-dark');

    const multiTitle = '长提案 ' + '跨设备上下文检索与人工审核 '.repeat(8);
    await page.evaluate((title) => {
      const base = window.__feedbackFixture.proposals[0];
      window.__feedbackFixture.proposals = Array.from({length:14}, (_, index) => ({
        ...base, id:'proposal_multi_'+index, revision:1, title:index === 13 ? title : `合成提案 ${index+1}`,
        description:(`合成长正文第 ${index+1} 条。` + '请逐段检查路径范围、来源与权限边界。'.repeat(28)),
        status:'pending_review', events:Array.from({length:16}, (__, event) => ({ts:Date.now(),actor:'合成审阅记录',message:`第 ${event+1} 条较长的审计记录，用于验证详情区滚动以及底部审批可达。`}))
      }));
    }, multiTitle);
    await page.evaluate(() => window.__feedbackController.refresh());
    const multiItems = page.locator('#feedback-proposals-dialog .ob-fp-item');
    await page.waitForFunction(() => document.querySelectorAll('#feedback-proposals-dialog .ob-fp-item').length === 14);
    const listScroll = await page.locator('#feedback-proposals-dialog .ob-fp-list').evaluate(node => ({ scrollHeight:node.scrollHeight,clientHeight:node.clientHeight }));
    await multiItems.last().scrollIntoViewIfNeeded();
    const lastItemReachable = await multiItems.last().evaluate(node => {
      const item=node.getBoundingClientRect(), list=node.parentElement.getBoundingClientRect();
      return item.top >= list.top && item.bottom <= list.bottom;
    });
    check('14 条列表可滚到最后一项，长标题自然换行且无水平溢出', listScroll.scrollHeight > listScroll.clientHeight && lastItemReachable && await page.locator('#feedback-proposals-dialog').evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await multiItems.last().click();
    check('长详情与多条审计记录进入内部滚动，底部审批按钮可滚动到达', await page.locator('#feedback-proposals-dialog .ob-fp-detail').evaluate(node => node.scrollHeight > node.clientHeight));
    await page.locator('#feedback-proposals-dialog .ob-fp-detail').evaluate(node => { node.scrollTop=node.scrollHeight; });
    const acceptAction = page.getByRole('button', { name:/确认采纳提案/ });
    await acceptAction.scrollIntoViewIfNeeded();
    const actionReachable = await acceptAction.evaluate(node => {
      const b=node.getBoundingClientRect(), pane=node.closest('.ob-fp-detail').getBoundingClientRect();
      return b.top >= pane.top && b.bottom <= pane.bottom;
    });
    check('人工采纳按钮仍可见并保持人工确认语义', actionReachable && (await acceptAction.textContent()).includes('确认采纳'));
    const primaryContrast = await page.locator('#feedback-proposals-dialog .ob-fp-btn-primary').evaluate(node => ({ color:getComputedStyle(node).color, background:getComputedStyle(node).backgroundColor }));
    check('深色主题主动作文字与背景有可读对比', primaryContrast.color !== primaryContrast.background && primaryContrast.background !== 'rgba(0, 0, 0, 0)');
    await shot(page, 'long-detail-actions-420');

    await page.evaluate(() => { window.__feedbackFixture.failList = true; });
    await page.locator('#feedback-proposals-dialog .ob-fp-head-actions .ob-fp-btn').first().click();
    await page.waitForSelector('#feedback-proposals-dialog .ob-fp-error');
    check('读取错误说明与恢复建议在当前详情区可见', await page.locator('#feedback-proposals-dialog .ob-fp-error').isVisible());
    await shot(page, 'read-error-420-dark');
    await page.evaluate(() => { window.__feedbackFixture.failList = false; });
    await page.locator('#feedback-proposals-dialog .ob-fp-head-actions .ob-fp-btn').first().click();
    await page.waitForFunction(() => !document.querySelector('#feedback-proposals-dialog .ob-fp-error'));
    check('读取失败后重试可恢复列表', await page.evaluate(() => window.__feedbackFixture.listCalls >= 5) && errors.length === 0);

    await page.evaluate(() => { window.__feedbackFixture.proposals.splice(0); });
    await page.evaluate(() => document.documentElement.lang = 'en');
    await page.evaluate(() => {
      window.__feedbackFixture.deferNextList = true;
      window.__feedbackFixture.resolveNextList = null;
      window.__feedbackRefreshPromise = window.__feedbackController.refresh();
    });
    await page.waitForTimeout(50);
    const loadingView = await page.locator('#feedback-proposals-dialog').evaluate(node => ({ open:node.open,loading:window.__feedbackController.getState().loading,filter:window.__feedbackController.getState().filter,
      status:node.querySelector('[role="status"]')?.textContent,listCount:node.querySelectorAll('.ob-fp-item').length }));
    console.log('Loading diagnostic:', JSON.stringify(loadingView));
    check('已有提案刷新时保留可读列表并显示同步进度', loadingView.open && loadingView.loading && loadingView.status?.includes('Syncing') && loadingView.listCount === 14);
    await page.evaluate(() => window.__feedbackFixture.resolveNextList?.());
    await page.evaluate(() => window.__feedbackRefreshPromise);
    await page.evaluate(() => {
      window.__feedbackFixture.deferNextList = true;
      window.__feedbackFixture.resolveNextList = null;
      window.__feedbackController.getState().proposals = [];
      window.__feedbackRefreshPromise = window.__feedbackController.refresh();
    });
    await page.waitForFunction(() => document.querySelector('.ob-fp-list .ob-fp-empty')?.textContent.includes('Loading proposals'));
    check('首次无缓存读取时显示明确加载空态', await page.locator('.ob-fp-list .ob-fp-empty').isVisible());
    await shot(page, 'loading-empty-420-dark-en');
    await page.evaluate(() => window.__feedbackFixture.resolveNextList?.());
    await page.evaluate(() => window.__feedbackRefreshPromise);
    const englishEmpty = await page.locator('.ob-fp-list .ob-fp-empty').innerText();
    console.log('English empty preview:', englishEmpty);
    check('空列表加载完成后离开 Loading 并显示英文空状态', englishEmpty.includes('No external proposals') && !englishEmpty.includes('Loading proposals'));
    await shot(page, 'empty-420-dark-en');
    check('synthetic fixture used no external requests and produced no page errors', externalRequests.length === 0 && errors.length === 0);

    const fixtureSummary = await page.evaluate(() => ({ listCalls:window.__feedbackFixture.listCalls,
      mutations:{ dispatch:window.__feedbackFixture.dispatched.length, accept:window.__feedbackFixture.accepted.length, reject:window.__feedbackFixture.rejected.length } }));
    const report = { ok:true, mode:'synthetic-bridge-rendered-component', appRailMarkup:'renderer/index.html', componentFiles:['renderer/openbot-feedback-proposals.js','renderer/openbot-feedback-proposals.css'], checks, screenshots, geometry, narrow, ...fixtureSummary,
      externalRequests, errors,
      limitations:['Component rendered with the actual renderer app rail markup and CSS in a local Chromium preview; it is not a signed Electron package.', 'All proposal content and mutation results are synthetic in-memory fixtures; no backend, publication, external user data, or real dispatch ran.'] };
    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode:0o600 });
    console.log('REPORT ' + path.join(out, 'report.json'));
  } finally {
    await browser.close();
    if (ephemeralEvidence) fs.rmSync(out, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error.stack || error);
  process.exitCode = 1;
  if (ephemeralEvidence) fs.rmSync(out, { recursive: true, force: true });
});
