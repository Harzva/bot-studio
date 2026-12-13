'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  posixSingleQuote,
  buildResumeSpec,
  detectMacExternalTerminals,
  buildAppleScriptArgs,
  launchMacExternalTerminal,
  resumeSessionInTerminal,
} = require('../src/session-terminal-resume');
const { createSuperterminalHost } = require('../src/superterminal-host');

function makeTempDir(t, name = 'openbot-resume-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('posixSingleQuote escapes single quotes and metacharacters safely', () => {
  assert.equal(posixSingleQuote('abc-123'), "'abc-123'");
  assert.equal(posixSingleQuote("a'b"), "'a'\\''b'");
  assert.equal(posixSingleQuote('$(rm -rf /)'), "'$(rm -rf /)'");
  assert.equal(posixSingleQuote('a; b && c | d'), "'a; b && c | d'");
});

test('buildResumeSpec constructs exact verified CLI commands for supported agents', t => {
  const cwd = makeTempDir(t, 'openbot-spec-');
  const spacedDir = path.join(cwd, "O'Reilly project");
  fs.mkdirSync(spacedDir);

  const cases = [
    ['codex', '019a1234-5678-7000-8000-abcdef123456', "codex resume '019a1234-5678-7000-8000-abcdef123456'"],
    ['agent:codex', 'thread_abc', "codex resume 'thread_abc'"],
    ['kimi', 'session_019a1234', "kimi --session 'session_019a1234'"],
    ['kimi-code', 'session_xyz', "kimi --session 'session_xyz'"],
    ['claude', '550e8400-e29b-41d4-a716-446655440000', "claude --resume '550e8400-e29b-41d4-a716-446655440000'"],
    ['opencode', 'ses_abc123', "opencode --session 'ses_abc123'"],
    ['gemini', 'gem_12345', "gemini --resume 'gem_12345'"],
    ['agy', 'conv-123', "agy --resume 'conv-123'"],
    ['pi', 'pi-session-1', "pi --session 'pi-session-1'"],
    ['hermes', 'hermes:2026:1', "hermes --resume 'hermes:2026:1'"],
  ];

  for (const [sourceType, nativeSessionId, expectedCommand] of cases) {
    const spec = buildResumeSpec({ sourceType, nativeSessionId, cwd: spacedDir });
    assert.equal(spec.ok, true, `expected ${sourceType} to succeed`);
    assert.equal(spec.command, expectedCommand);
    assert.equal(spec.cwd, spacedDir);
    assert.equal(spec.shellCommand, `cd ${posixSingleQuote(spacedDir)} && ${expectedCommand}`);
  }
});

test('buildResumeSpec rejects shell injection, flag injection, invalid cwd, and unsupported sources', t => {
  const cwd = makeTempDir(t);
  const filePath = path.join(cwd, 'not-a-dir.txt');
  fs.writeFileSync(filePath, 'hello');

  const badIds = [
    '',
    '   ',
    'abc; rm -rf /',
    'abc && echo pwned',
    '$(whoami)',
    '`id`',
    "id'test",
    'id"test',
    'id\nrm -rf /',
    '--evil-flag',
    '-rf',
    '../escape',
    'a'.repeat(257),
  ];

  for (const nativeSessionId of badIds) {
    const res = buildResumeSpec({ sourceType: 'codex', nativeSessionId, cwd });
    assert.equal(res.ok, false, `expected rejection for session id ${JSON.stringify(nativeSessionId)}`);
    assert.equal(res.target, 'unsupported');
    assert.equal(res.command, null);
  }

  for (const badCwd of ['', 'relative/path', path.join(cwd, 'missing'), filePath, `${cwd}\0bad`, `${cwd}\nwhoami`]) {
    const res = buildResumeSpec({ sourceType: 'codex', nativeSessionId: 'valid-id-123', cwd: badCwd });
    assert.equal(res.ok, false, `expected rejection for cwd ${JSON.stringify(badCwd)}`);
    assert.equal(res.target, 'unsupported');
  }

  for (const unsupportedSource of ['', 'unified-thread', 'openbot', 'workbuddy', 'unknown-cli']) {
    const res = buildResumeSpec({ sourceType: unsupportedSource, nativeSessionId: 'valid-id-123', cwd });
    assert.equal(res.ok, false, `expected unsupported for ${unsupportedSource}`);
    assert.equal(res.target, 'unsupported');
    assert.equal(res.code, 'UNSUPPORTED_SOURCE');
  }
});

test('resumeSessionInTerminal prefers Superterminal when installed and enabled', async t => {
  const cwd = makeTempDir(t);
  let externalCalled = false;
  let launchedWith = null;

  const result = await resumeSessionInTerminal(
    { sourceType: 'codex', nativeSessionId: '019a-valid-uuid', cwd, title: 'Demo\nTitle' },
    {
      isSuperterminalPluginPresent: () => true,
      getSuperterminalStatus: async () => ({ installed: true, enabled: true, closing: false, error: null }),
      launchSuperterminal: async opts => {
        launchedWith = opts;
        return { terminalId: 'term-123', botId: 'session-resume:abc' };
      },
      launchExternalTerminal: async () => {
        externalCalled = true;
        return { ok: true, app: 'Terminal.app' };
      },
    }
  );

  assert.equal(result.ok, true);
  assert.equal(result.target, 'superterminal');
  assert.equal(result.command, "codex resume '019a-valid-uuid'");
  assert.equal(result.cwd, cwd);
  assert.equal(result.terminalId, 'term-123');
  assert.equal(result.botId, 'session-resume:abc');
  assert.equal(externalCalled, false);
  assert.equal(launchedWith.title, 'Demo Title');
});

test('resumeSessionInTerminal falls back to external terminal when Superterminal is missing, disabled, or fails', async t => {
  const cwd = makeTempDir(t);

  const missingResult = await resumeSessionInTerminal(
    { sourceType: 'kimi', nativeSessionId: 'session_123', cwd },
    {
      isSuperterminalPluginPresent: () => false,
      launchExternalTerminal: async ({ shellCommand }) => {
        assert.equal(shellCommand, `cd ${posixSingleQuote(cwd)} && kimi --session 'session_123'`);
        return { ok: true, app: 'iTerm2' };
      },
    }
  );
  assert.equal(missingResult.ok, true);
  assert.equal(missingResult.target, 'external-terminal');
  assert.equal(missingResult.app, 'iTerm2');
  assert.equal(missingResult.command, "kimi --session 'session_123'");
  assert.match(missingResult.fallbackReason, /未安装/);

  const disabledResult = await resumeSessionInTerminal(
    { sourceType: 'claude', nativeSessionId: 'uuid-1234', cwd },
    {
      isSuperterminalPluginPresent: () => true,
      getSuperterminalStatus: async () => ({ installed: true, enabled: false }),
      launchExternalTerminal: async () => ({ ok: true, app: 'Terminal.app' }),
    }
  );
  assert.equal(disabledResult.ok, true);
  assert.equal(disabledResult.target, 'external-terminal');
  assert.equal(disabledResult.app, 'Terminal.app');
  assert.match(disabledResult.fallbackReason, /未启用/);

  const errorResult = await resumeSessionInTerminal(
    { sourceType: 'codex', nativeSessionId: 'uuid-5678', cwd },
    {
      isSuperterminalPluginPresent: () => true,
      getSuperterminalStatus: async () => ({ installed: true, enabled: true }),
      launchSuperterminal: async () => {
        throw new Error('PTY spawn failed');
      },
      launchExternalTerminal: async () => ({ ok: true, app: 'Terminal.app' }),
    }
  );
  assert.equal(errorResult.ok, true);
  assert.equal(errorResult.target, 'external-terminal');
  assert.match(errorResult.fallbackReason, /PTY spawn failed/);

  let superterminalTried = false;
  const preferExternalResult = await resumeSessionInTerminal(
    { sourceType: 'codex', nativeSessionId: 'uuid-9999', cwd, preferExternal: true },
    {
      isSuperterminalPluginPresent: () => true,
      getSuperterminalStatus: async () => {
        superterminalTried = true;
        return { installed: true, enabled: true };
      },
      launchExternalTerminal: async () => ({ ok: true, app: 'iTerm2' }),
    }
  );
  assert.equal(superterminalTried, false);
  assert.equal(preferExternalResult.ok, true);
  assert.equal(preferExternalResult.target, 'external-terminal');
});

test('resumeSessionInTerminal returns command-only honestly when both Superterminal and external terminal fail', async t => {
  const cwd = makeTempDir(t);
  const result = await resumeSessionInTerminal(
    { sourceType: 'codex', nativeSessionId: '019a-fallback', cwd },
    {
      isSuperterminalPluginPresent: () => true,
      getSuperterminalStatus: async () => ({ installed: false, enabled: false }),
      launchExternalTerminal: async () => ({ ok: false, reason: 'Automation permission denied' }),
    }
  );

  assert.equal(result.ok, false);
  assert.equal(result.target, 'command-only');
  assert.equal(result.command, "codex resume '019a-fallback'");
  assert.equal(result.cwd, cwd);
  assert.match(result.reason, /Automation permission denied/);
  assert.match(result.fallbackReason, /未安装/);
});

test('macOS external terminal launcher prioritizes iTerm2, passes command via osascript argv without interpolation, and falls back to Terminal.app', async () => {
  const detectedBoth = detectMacExternalTerminals({
    platform: 'darwin',
    home: '/Users/tester',
    existsSync: p => p === '/Applications/iTerm.app' || p === '/System/Applications/Utilities/Terminal.app',
  });
  assert.deepEqual(detectedBoth.map(x => x.app), ['iTerm2', 'Terminal.app']);

  const shellCommand = "cd '/tmp/dir with spaces' && codex resume 'id_123'";
  const itermArgs = buildAppleScriptArgs('iterm2', shellCommand);
  assert.equal(itermArgs.file, '/usr/bin/osascript');
  assert.equal(itermArgs.args.at(-2), '--');
  assert.equal(itermArgs.args.at(-1), shellCommand);
  assert.equal(itermArgs.args.slice(0, -2).some(part => part.includes(shellCommand)), false);

  const calls = [];
  const launched = await launchMacExternalTerminal({
    shellCommand,
    platform: 'darwin',
    home: '/Users/tester',
    existsSync: p => p === '/Applications/iTerm.app' || p === '/System/Applications/Utilities/Terminal.app',
    runOsascript: async (file, args) => {
      calls.push({ file, args });
      if (calls.length === 1) throw new Error('iTerm2 permission denied');
      return { stdout: '', stderr: '' };
    },
  });
  assert.equal(launched.ok, true);
  assert.equal(launched.app, 'Terminal.app');
  assert.equal(calls.length, 2);
});

test('Superterminal host openCommand executes resume command in target cwd PTY', async t => {
  const home = makeTempDir(t, 'openbot-st-home-');
  const targetCwd = makeTempDir(t, 'openbot-st-cwd-');
  const host = createSuperterminalHost({ home });
  t.after(async () => {
    await host.close();
  });

  await host.install();
  await host.enable();

  const scope = { botId: 'session-resume:test', cwd: targetCwd };
  const summary = await host.openCommand(scope, {
    command: 'printf "PWD=%s\\nRESUME=%s\\n" "$(pwd -P)" "OK"',
    useUserHome: true,
    homeDir: home,
  });

  assert.ok(summary.id);
  assert.equal(summary.execution.cwd, targetCwd);

  let output = '';
  for (let i = 0; i < 60; i++) {
    const read = await host.invoke(scope, 'read', { terminalId: summary.id, offset: 0 });
    output += '';
    if (read.data.includes('RESUME=OK')) {
      output = read.data;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.match(output, /RESUME=OK/);
  assert.ok(output.includes(`PWD=${targetCwd}`));
});

test('preload.js and main.js expose unifiedWorkspaceResumeInTerminal IPC contract', () => {
  const preloadSource = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
  const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(preloadSource, /unifiedWorkspaceResumeInTerminal:\s*input\s*=>\s*ipcRenderer\.invoke\('unified-workspace:resume-in-terminal',\s*input\)/);
  assert.match(mainSource, /handle\('unified-workspace:resume-in-terminal'/);
});
