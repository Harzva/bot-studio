'use strict';
// macOS source Electron, entirely synthetic. Run from the repository with
// Node 24. Use OPENBOT_UI_EVIDENCE for artifacts and OPENBOT_CHROME_PATH
// for the separate browser used to review the local import report.
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os'),
  crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const req = require('node:module').createRequire(path.join(root, 'main.js'));
const { _electron } = req('playwright-core');
const outputRoot = path.resolve(process.env.OPENBOT_UI_EVIDENCE || os.tmpdir());
fs.mkdirSync(outputRoot, { recursive: true, mode: 0o700 });
async function scenario(mode) {
  const scratch = fs.mkdtempSync(path.join(fs.realpathSync(outputRoot), 'botstudio-first-'));
  const dir = (n) => {
    const d = path.join(scratch, n);
    fs.mkdirSync(d, { mode: 0o700 });
    return d;
  };
  let home, vaultId, browser;
  const isolated = dir('empty-home'),
    codex = dir('empty-codex'),
    db = dir('empty-db'),
    tmp = dir('temp');
  console.log('OUTPUT', path.basename(scratch));
  const events = [],
    errors = [];
  let desktop, page;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const output = () =>
    fs.writeFileSync(
      path.join(scratch, 'report.json'),
      JSON.stringify(
        {
          mode,
          events,
          errors,
          source: root,
          fixture:
            'isolated Electron, no account or credentials, two synthetic SQLite projects, test-only folder and permission answers, one selected',
          time: new Date(),
        },
        null,
        2
      )
    );
  const log = (check, info) => {
    events.push({ check, info });
    console.log(check, JSON.stringify(info)?.slice(0, 188) || '');
    output();
  };
  async function launch() {
    const env = {
      HOME: os.homedir(),
      OPENBOT_TEST_FIRST_START: scratch,
      OPENBOT_TEST_ROOT: path.dirname(scratch),
      TMPDIR: tmp,
      PATH: path.dirname(process.execPath) + ':/usr/bin:/bin:/usr/sbin:/sbin',
      LANG: 'en_US.UTF-8',
      OPENBOT_USERDATA: home,
      ...(vaultId ? { OPENBOT_STUDIO_VAULT_ID: vaultId } : {}),
      OPENBOT_DISABLE_BG_DISCOVERY: '1',
      OPENBOT_NO_FOREGROUND: '1',
      CODEX_HOME: codex,
      CODEX_SQLITE_HOME: db,
      OPENBOT_ACCOUNT_URL: '',
      OPENBOT_DISCOVERY_AGENT_HOMES_JSON: '[]',
      OPENBOT_CODEX_HISTORY_SOURCES: '[]',
      OPENBOT_AGENT_HISTORY_SOURCES: '[]',
    };
    desktop = await _electron.launch({
      executablePath: req('electron'),
      env,
      args: [
        path.join(__dirname, 'fixtures', 'release39-first-start.cjs'),
        '--disable-background-networking',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
      ],
      cwd: root,
      timeout: 45000,
    });
    page = null;
    for (let i = 0; i < 175 && !page; i++) {
      page = desktop.windows().find((w) => w.url().includes('/renderer/index.html'));
      if (!page) await sleep(160);
    }
    assert(page);
    await page.waitForLoadState('domcontentloaded');
    assert.equal(await desktop.evaluate(({ app }) => app.getPath('userData')), home);
    page.setDefaultTimeout(8500);
    page.on('pageerror', (e) => {
      errors.push({ type: e.name, detail: e.message.slice(0, 142) });
      output();
    });
    await page.evaluate(() => window.grokbot.loadState());
    await desktop.evaluate(({ session }) => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, done) =>
        done({ cancel: true })
      );
    });
  }
  async function close() {
    if (!desktop) return;
    const d = desktop,
      proc = d.process();
    await d
      .evaluate(({ app }) => {
        setImmediate(() => app.exit(0));
      })
      .catch(() => {});
    for (let i = 0; i < 100 && proc.exitCode === null && proc.signalCode === null; i++) await sleep(100);
    assert.equal(proc.exitCode, 0);
    desktop = null;
  }
  const workspace = () =>
    page.evaluate(() => window.grokbot.unifiedWorkspaceState({ spaceId: 'personal', scopeRevision: 0 }));
  const roster = () =>
    page.evaluate(async () => (await window.grokbot.loadState()).bots.map(({ name, id }) => ({ name, id })));
  const loc = (selector) => page.locator(selector);
  const click = (selector) => loc(selector).click();
  const focus = (selector) => loc(selector).evaluate((n) => n === document.activeElement);
  async function until(fn) {
    for (let i = 0; i < 80; i++) {
      const v = await fn();
      if (v) return v;
      await sleep(90);
    }
    throw Error('condition timeout');
  }
  const { execFileSync } = require('node:child_process'),
    { DatabaseSync } = require('node:sqlite'),
    { createHash } = crypto;
  const projectNames = ['fixture-alpha-api', 'fixture-beta-api'],
    owned = scratch;
  const hashFile = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const write = (f, v) => fs.writeFileSync(f, JSON.stringify(v), { mode: 0o600 });
  const mkdir = (p, n) => {
    const folder = path.join(p, n);
    fs.mkdirSync(folder, { mode: 0o700 });
    return folder;
  };
  function seedHistory() {
    const sessions = mkdir(codex, 'sessions');
    const projects = mkdir(owned, 'projects');
    const stateFile = path.join(codex, 'state_5.sqlite');
    const historyFile = path.join(codex, 'thread_history_1.sqlite');
    const stateDb = new DatabaseSync(stateFile);
    const historyDb = new DatabaseSync(historyFile);
    stateDb.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(61,1);
    CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT,position INTEGER);
    CREATE TABLE project_roots(project_id TEXT,position INTEGER,path TEXT);
    CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,project_id TEXT,title TEXT,name TEXT,created_at INTEGER,updated_at INTEGER,model TEXT,model_provider TEXT,cwd TEXT,source TEXT,history_mode TEXT,archived INTEGER,tokens_used INTEGER);`);
    historyDb.exec(`CREATE TABLE _sqlx_migrations(version INTEGER,success INTEGER); INSERT INTO _sqlx_migrations VALUES(8,1);
    CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,rollout_ordinal INTEGER,created_at_ms INTEGER,item_json TEXT,item_type TEXT,updated_at_ordinal INTEGER DEFAULT 0);
    CREATE TABLE thread_history_projection_state(thread_id TEXT,next_rollout_byte_offset INTEGER,next_rollout_ordinal INTEGER);`);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const files = [stateFile, historyFile];
    projectNames.forEach((name, index) => {
      const cwd = mkdir(projects, name);
      write(path.join(cwd, 'package.json'), { name, scripts: { test: 'MUST_NOT_EXECUTE' } });
      fs.writeFileSync(path.join(cwd, 'README.md'), '# Fixture README\nPRIVATE_FIXTURE_README_BODY\n', {
        mode: 0o600,
      });
      fs.writeFileSync(path.join(cwd, name + '.ts'), 'export const fixture = true;\n', { mode: 0o600 });
      execFileSync('/usr/bin/git', ['-C', cwd, 'init', '-q'], {
        env: { PATH: '/usr/bin:/bin', HOME: isolated, GIT_CONFIG_NOSYSTEM: '1' },
      });
      const projectId = 'fixture-project-' + index;
      stateDb.prepare('INSERT INTO projects VALUES(?,?,?)').run(projectId, name, index);
      stateDb.prepare('INSERT INTO project_roots VALUES(?,?,?)').run(projectId, 0, cwd);
      for (let n = 0; n <= index; n++) {
        const id = 'fixture-session-' + index + '-' + n;
        const sessionTitle = name + ' chat ' + (n + 1);
        const rollout = path.join(sessions, 'rollout-2026-11-26T00-00-00-' + id + '.jsonl');
        const tokens = {
          input_tokens: 30,
          output_tokens: 12,
          cached_input_tokens: 5,
          reasoning_output_tokens: 3,
          total_tokens: 42,
        };
        const lines = [
          { type: 'session_meta', payload: { id, cwd, model_provider: 'fixture' } },
          { type: 'event_msg', payload: { type: 'user_message', message: 'PRIVATE_FIXTURE_SESSION_BODY' } },
          {
            type: 'event_msg',
            payload: { type: 'token_count', info: { total_token_usage: tokens, last_token_usage: tokens } },
          },
        ];
        fs.writeFileSync(rollout, lines.map((row) => JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
        stateDb
          .prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(
            id,
            rollout,
            projectId,
            sessionTitle,
            sessionTitle,
            nowSeconds - 60,
            nowSeconds - index - n,
            'fixture-model',
            'fixture',
            cwd,
            'cli',
            'paginated',
            0,
            42
          );
        historyDb
          .prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?,?)')
          .run(
            id,
            'turn_1',
            id + '-user',
            1,
            nowSeconds * 1000,
            JSON.stringify({
              type: 'userMessage',
              content: [{ type: 'text', text: 'PRIVATE_FIXTURE_SESSION_BODY' }],
            }),
            'userMessage',
            1
          );
        historyDb
          .prepare('INSERT INTO thread_history_projection_state VALUES(?,?,?)')
          .run(id, fs.statSync(rollout).size, lines.length);
        files.push(rollout);
      }
    });
    stateDb.close();
    historyDb.close();
    return files.map((file) => [file, hashFile(file)]);
  }

  const signals = () =>
    desktop.evaluate(() => {
      const { allow, picked, confirmations, rejected } = global.__fixture;
      return { allow, picked, confirmations, rejected };
    });
  const prefs = async () => (await workspace()).preferences;
  async function importOneProject() {
    const depot = dir('depot'),
      source = mkdir(depot, 'prior');
    mkdir(source, 'home');
    const old = mkdir(source, 'data');
    write(path.join(source, 'vault.json'), { schema: 'botstudio.vault/1', vaultId: 'prior', name: 'Prior' });
    const vaults = new (req('./src/studio-vaults').StudioVaults)({ dataDir: old });
    const created = await vaults.createEmpty('Test import');
    vaultId = created.vaultId;
    home = path.join(depot, vaultId, 'data');
    const inputs = seedHistory();
    const connections = new (req('./src/vault-agent-connections').VaultAgentConnections)({
      userData: home,
      depot,
    });
    const checkSource = () => assert(inputs.every(([file, hash]) => hashFile(file) === hash));
    assert.equal(connections.snapshot().connections.length, 0);
    await launch();
    await loc('#first-start-choice').waitFor();
    assert.equal((await roster()).length, 0);
    assert.equal((await workspace()).projects.length, 0);
    log('new separate Vault with no inherited grants');
    await click('#first-start-import');
    await click('#first-start-history');
    await until(() => focus('#set-imported-history summary'));
    const history = loc('#set-imported-history-mount');
    await history.locator('.ouw-codex-connect').click();
    const connect = history.locator('[data-ouw-connect-history-source="true"]');
    await connect.click();
    await until(async () => (await signals()).confirmations === 1);
    assert.equal(connections.snapshot().connections.length, 0);
    await desktop.evaluate(() => {
      global.__fixture.allow = true;
    });
    await connect.click();
    await history.locator('[data-ouw-codex-source]').first().waitFor();
    await history.locator('.ouw-codex-project-open').nth(1).waitFor();
    assert.equal(connections.snapshot().connections.length, 1);
    assert.equal((await prefs()).showNativeHistoryInSessionList, false);
    assert.equal((await workspace()).projects.length, 0);
    assert.equal(await loc('.ouw-experiment-native-task-row').count(), 0);
    log('decline stored no grant, connect to fixture only, browse two without importing', await signals());
    const toggle = history.locator('[data-ouw-history-list-visibility="true"]');
    await toggle.click();
    await until(async () => (await prefs()).showNativeHistoryInSessionList === true);
    await toggle.click();
    await until(async () => (await prefs()).showNativeHistoryInSessionList === false);
    await click('#set-close');
    await click('#empty-discover-projects');
    const review = loc('[data-owld-action="onboarding-open-report"]');
    await review.waitFor({ timeout: 30000 });
    const discovery = JSON.parse(fs.readFileSync(path.join(home, 'local-discovery', 'discovery.json')));
    assert.equal(discovery.inventory.projects.length, 2);
    assert.equal(discovery.overviewReport.status, 'saved');
    const report = path.join(
      home,
      'local-discovery',
      'reports',
      'discovery-overview-' + discovery.inventory.id + '.html'
    );
    assert.equal(fs.statSync(report).mode & 0o777, 0o600);
    assert.doesNotMatch(fs.readFileSync(report, 'utf8'), /PRIVATE_FIXTURE_|127\.0\.0\.1:[0-9]+/);
    checkSource();
    log('opt-in and opt-out, offline project report excludes synthetic private body');
    await review.click();
    await until(() => desktop.evaluate(() => !!global.__fixture.open));
    const url = await desktop.evaluate(() => global.__fixture.open);
    const origin = new URL(url).origin;
    browser = await req('playwright-core').chromium.launch({
      headless: true,
      executablePath:
        process.env.OPENBOT_CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      env: { HOME: isolated, TMPDIR: tmp, PATH: '/bin:/usr/bin', LANG: 'en_US.UTF-8' },
    });
    const view = await browser.newPage({ viewport: { width: 1320, height: 920 } });
    view.setDefaultTimeout(9000);
    await view.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
    );
    const res = await view.goto(url);
    assert.equal(res.status(), 200);
    assert.equal(res.headers()['referrer-policy'], 'no-referrer');
    const submit = view.locator('#btn-confirm-import');
    await submit.waitFor({ state: 'attached' });
    log('browser report ready', {
      controls: await view.locator('input[aria-label^="选择导入 "]').count(),
      disabled: await submit.isDisabled(),
    });
    const select = view.locator('input[aria-label^="选择导入 "]');
    await select.first().waitFor({ state: 'attached' });
    for (const cb of await select.all())
      if ((await cb.isChecked()) && (await cb.isVisible())) await cb.uncheck();
    const chosen = select.filter({ visible: true }).first();
    await chosen.check();
    const name = (await chosen.getAttribute('aria-label')).slice('选择导入 '.length);
    assert(projectNames.includes(name));
    assert.equal((await workspace()).projects.length, 0);
    assert.equal((await roster()).length, 0);
    await submit.click();
    await view.locator('#status-banner.is-success').waitFor({ timeout: 23000 });
    const imported = await until(async () => (await workspace()).projects.find((p) => p.name === name));
    assert.equal((await workspace()).projects.length, 1);
    assert.equal((await roster()).length, 1);
    await browser.close();
    browser = null;
    checkSource();
    log('only one chosen project and one new Bot');
    await close();
    await launch();
    const after = await workspace();
    assert.equal(after.projects.length, 1);
    assert.equal(after.projects[0].id, imported.id);
    assert.equal(after.preferences.showNativeHistoryInSessionList, false);
    assert.equal(connections.snapshot().connections.length, 1);
    assert.equal((await roster()).length, 1);
    checkSource();
    assert.deepEqual(errors, []);
    log('PASS restart with one project and unchanged synthetic SQLite history');
  }
  async function blank(botFirst) {
    home = dir('profile');
    const chosen = dir('chosen-project');
    fs.writeFileSync(path.join(chosen, 'first-project.txt'), 'isolated worktree', { mode: 0o600 });
    await launch();
    await loc('#empty-state').waitFor();
    const snapshot = await workspace(),
      bots = await roster();
    log('initial', {
      ok: snapshot.ok,
      projects: snapshot.projects?.length,
      threads: snapshot.threads?.length,
      bots: bots.length,
      ready: await loc('#first-start-choice').count(),
      enabled: snapshot.preferences?.codexHistoryEnabled,
      choice: snapshot.preferences?.firstStartComplete,
    });
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.projects.length, 0);
    assert.equal(bots.length, 0);
    assert.equal(await page.evaluate(async () => (await window.grokbot.getConfig()).hasKey), false);
    await loc('#first-start-choice').waitFor();
    assert(!(await loc('#first-start-guide').isVisible()));
    await click('#first-start-import');
    await loc('#first-start-guide').waitFor();
    assert(await focus('#empty-discover-projects'));
    await click('#first-start-import-back');
    await loc('#first-start-choice').waitFor();
    assert(await focus('#first-start-import'));
    assert.equal((await workspace()).preferences.codexHistoryEnabled, false);
    log('back and focus without enabling imports');
    await click('#first-start-blank');
    await loc('#empty-new').waitFor();
    assert.equal((await workspace()).preferences.firstStartComplete, true);
    assert.equal((await workspace()).preferences.codexHistoryEnabled, false);
    assert.equal((await workspace()).projects.length, 0);
    assert(await focus('#empty-new'));
    await close();
    await launch();
    await loc('#empty-import-data').waitFor();
    assert(!(await loc('#first-start-choice').isVisible()));
    await click('#empty-import-data');
    await loc('#first-start-guide').waitFor();
    await click('#first-start-import-back');
    await loc('#empty-new').waitFor();
    assert(await focus('#empty-import-data'));
    log('blank survives relaunch, optional import available and reversible');
    let bot;
    if (botFirst) {
      await click('#empty-new');
      await click('#m-draft-options summary');
      await loc('#m-draft-brief').fill('Draft a test report');
      const before = await loc('#m-name').inputValue();
      await click('#m-draft-trigger');
      await until(async () => /模型接入|API connection/.test(await loc('#m-draft-status').innerText()));
      assert.equal(await loc('#m-name').inputValue(), before);
      assert.equal((await roster()).length, 0);
      await loc('#m-name').fill('First Bot');
      await click('#m-create');
      bot = await until(async () => (await roster()).find((b) => b.name === 'First Bot'));
      await loc('#modal-mask').waitFor({ state: 'hidden' });
      log('no API credentials, no draft overwrite, manual new Bot');
      if (!(await loc('#btn-session-tools').isVisible())) await click('#btn-workspace-perspective');
      await click('#btn-session-tools');
      await click('[data-ouw-new-project]');
    } else await click('#empty-new-project');
    const form = loc('[data-ouw-create-project]');
    await form.waitFor();
    await form.locator('textarea').first().fill('Isolated first project with no imports');
    await form.locator('input[type=text]').first().fill('First project');
    await form.locator('button.ouw-primary-action').click();
    const project = await until(async () =>
      (await workspace()).projects.find((p) => p.name === 'First project')
    );
    assert.equal((await workspace()).projects.length, 1);
    log('real project creation', { botFirst });
    const projectPage = loc('[data-ouw-page-ref="Project:' + project.id + '"]');
    await projectPage.waitFor();
    if (!botFirst) {
      const bind = projectPage
        .locator('[data-ouw-project-section="files"]')
        .getByRole('button', { name: /绑定新目录|Bind a new folder/ });
      await bind.click();
    }
    await until(async () => (await workspace()).navigation.projectRoots?.[project.id]?.length === 1);
    assert.equal((await signals()).picked, 1);
    if (botFirst) {
      const w = await workspace(),
        ref = w.bots.find((item) => (item.botId || item.id) === bot.id);
      assert(ref);
      assert(w.navigation.botProjects[ref.id]?.includes(project.id));
    }
    const folder = projectPage.locator('.ouw-project-folder-root').first();
    await folder.waitFor();
    if (!(await folder.evaluate((el) => el.open))) await folder.locator('summary').click();
    await folder.locator('[data-ouw-tree-item-kind="file"]').filter({ hasText: 'first-project.txt' }).waitFor();
    log('real file tree on one test directory');
    if (!botFirst) {
      await click('#btn-sidebar-create');
      await click('#btn-new-bot');
      await loc('#m-name').fill('First Bot');
      await click('#m-create');
      bot = await until(async () => (await roster()).find((b) => b.name === 'First Bot'));
      await loc('#modal-mask.hidden').waitFor({ state: 'attached' });
    }
    await close();
    await launch();
    await until(async () => (await roster()).some((b) => b.id === bot.id));
    const state = await workspace();
    assert.equal(state.projects.length, 1);
    assert.equal(state.navigation.projectRoots[project.id].length, 1);
    assert.equal(state.preferences.codexHistoryEnabled, false);
    assert.equal(state.preferences.firstStartComplete, true);
    assert(!(await loc('#first-start-guide').isVisible()));
    assert(!(await loc('#first-start-choice').isVisible()));
    assert.deepEqual(errors, []);
    log('PASS persistent Bot + project + worktree after restart');
  }

  try {
    if (mode === 'import') await importOneProject();
    else await blank(mode === 'bot-first');
    assert.equal((await signals()).rejected, 0);
  } finally {
    await browser?.close();
    await close();
  }
}
(async () => {
  for (const mode of ['bot-first', 'project-first', 'import']) await scenario(mode);
})().catch((error) => {
  console.error(
    String(error.stack || error)
      .replace(/https?:[^\s]+/g, '[local report]')
      .slice(0, 1200)
  );
  process.exitCode = 1;
});
