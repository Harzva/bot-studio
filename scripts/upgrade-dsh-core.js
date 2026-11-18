#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  DSH_VERSION,
  DSH_RUNTIME_VERSION,
  loadDshRuntimeCompat,
  relinkManagedBundlesIfUnlocked,
  describeDshCoreStatus
} = require('../src/dsh-core-compat');
const { runDshAgent } = require('../src/dsh-agent');

async function runThreeStepCanary({ candidateModule } = {}) {
  const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-dsh-canary-')));
  const runtimeRoot = path.join(tmpBase, 'runtime');
  const pluginDir = path.join(tmpBase, 'canary-plugin');
  fs.mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(pluginDir, { recursive: true, mode: 0o755 });

  const pluginEntry = path.join(pluginDir, 'index.mjs');
  const pluginSrc = `
export const name = 'openbot-dsh-canary-wd';
export const inject = ['tools', 'workingDirectory'];
export function apply(ctx) {
  ctx.effect(() => ctx.tools.register({
    name: 'canary_wd_probe',
    description: 'Canary workingDirectory DI probe',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value || '') }] },
    async execute(_args, exec) {
      if (!ctx.workingDirectory || typeof ctx.workingDirectory.ensure !== 'function') {
        return JSON.stringify({ ok: false, reason: 'missing_working_directory_service' });
      }
      const ensured = exec?.agent
        ? await ctx.workingDirectory.ensure(exec.agent, exec.signal)
        : null;
      return JSON.stringify({ ok: Boolean(ensured), cwd: ensured || null, hasAgent: Boolean(exec?.agent) });
    }
  }));
}
`;
  fs.writeFileSync(pluginEntry, pluginSrc, 'utf8');

  try {
    // Step 1: Runtime contract check
    const runtime = await loadDshRuntimeCompat({
      ...(candidateModule ? { dshRuntimeModule: candidateModule } : {})
    });

    // Step 2: BotProfileStore + HarnessPlan compilation & verification
    const pluginCatalog = [{
      id: 'canary_wd',
      version: '0.1.0',
      modulePath: pluginEntry,
      risk: 'safe',
      capabilities: [{
        id: 'canary_wd.probe',
        title: 'Canary WD Probe',
        tools: ['canary_wd_probe']
      }]
    }];
    const store = new runtime.BotProfileStore({ rootDir: runtimeRoot, pluginCatalog });
    const profile = await store.configure({
      botId: 'canary_bot',
      plugins: [{ id: 'canary_wd', config: {} }],
      capabilityIds: ['canary_wd.probe']
    });
    const plan = runtime.createHarnessPlan({
      profile,
      taskType: 'canary',
      capabilityIds: ['canary_wd.probe'],
      allowedTools: ['canary_wd_probe']
    });
    const verified = runtime.verifyHarnessPlan(profile, plan);

    // Step 3: Live call-time PROXY_TOOL + Cordis DI workingDirectory execution
    let turns = 0;
    let probeOutput = null;
    const out = await runDshAgent({
      botId: 'canary_bot',
      dshRuntimeRoot: runtimeRoot,
      ...(candidateModule ? { dshRuntimeModule: candidateModule } : {}),
      dshPluginCatalog: pluginCatalog,
      allowedTools: ['canary_wd_probe'],
      messages: [{ role: 'user', content: 'Run the canary workingDirectory probe tool.' }],
      approve: async () => true,
      callModel: async ({ messages }) => {
        turns++;
        if (turns === 1) {
          return {
            content: '',
            tool_calls: [{ id: 'canary_call_1', type: 'function', function: { name: 'canary_wd_probe', arguments: '{}' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
          };
        }
        const toolMsgs = (messages || []).filter(m => m && m.role === 'tool');
        const lastTool = toolMsgs[toolMsgs.length - 1];
        try {
          const outer = JSON.parse(String(lastTool?.content || '{}'));
          probeOutput = typeof outer?.data === 'string' ? JSON.parse(outer.data) : outer;
        } catch {
          probeOutput = { raw: lastTool?.content || null };
        }
        return {
          content: probeOutput?.ok ? 'CANARY_OK' : 'CANARY_FAILED',
          usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 }
        };
      }
    });

    if (!probeOutput || probeOutput.ok !== true || probeOutput.hasAgent !== true || probeOutput.cwd !== profile.workDir) {
      throw Object.assign(new Error('Cordis DI workingDirectory call-time probe failed: ' + JSON.stringify(probeOutput)), {
        code: 'DSH_CANARY_DI_FAILED'
      });
    }
    if (out.text !== 'CANARY_OK') {
      throw Object.assign(new Error('Canary model reply mismatch: ' + out.text), {
        code: 'DSH_CANARY_REPLY_MISMATCH'
      });
    }
    return {
      ok: true,
      ...describeDshCoreStatus(),
      step1Contract: { dshVersion: runtime.DSH_VERSION, runtimeVersion: runtime.RUNTIME_VERSION },
      step2Plan: { revision: verified.revision, tools: verified.tools },
      step3CallTimeDi: { turns, probeOutput, workDir: profile.workDir, dshSessionId: out.dsh?.sessionId || null }
    };
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

function relinkProfilesUnderRoot(rootDir) {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot)) {
    throw new Error('DSH runtime root does not exist: ' + absRoot);
  }
  const results = [];
  for (const entry of fs.readdirSync(absRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const envDir = path.join(absRoot, entry.name);
    const profileDir = path.join(envDir, 'home', 'dsh', 'profiles', entry.name);
    if (!fs.existsSync(profileDir)) continue;
    try {
      const res = relinkManagedBundlesIfUnlocked({ envDir, profileDir });
      results.push({ botId: entry.name, ...res });
    } catch (error) {
      results.push({ botId: entry.name, ok: false, code: error.code || 'RELINK_FAILED', message: error.message });
    }
  }
  return results;
}

async function main(argv = process.argv.slice(2)) {
  const args = new Set(argv);
  const candidateIdx = argv.findIndex(a => a === '--candidate' || a === '--check-candidate');
  const candidateModule = candidateIdx >= 0 ? argv[candidateIdx + 1] : undefined;
  const relinkIdx = argv.findIndex(a => a === '--relink-root' || a === '--relink-profiles');
  const relinkRoot = relinkIdx >= 0 ? argv[relinkIdx + 1] : undefined;

  const report = {
    mode: args.has('--canary') || candidateModule ? 'canary' : relinkRoot ? 'relink' : 'status',
    status: describeDshCoreStatus(),
    expectedPinnedDshVersion: DSH_VERSION,
    expectedRuntimeVersion: DSH_RUNTIME_VERSION
  };

  if (args.has('--canary') || candidateModule) {
    report.canary = await runThreeStepCanary({ candidateModule });
  }
  if (relinkRoot) {
    report.relink = relinkProfilesUnderRoot(relinkRoot);
    if (report.relink.some(item => item.ok === false)) {
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = 1;
      return;
    }
  }
  console.log(JSON.stringify(report, null, 2));
}

if (require.main === module) {
  main().catch(error => {
    console.error(JSON.stringify({ ok: false, code: error.code || 'UPGRADE_DSH_CORE_FAILED', message: error.message }));
    process.exit(1);
  });
}

module.exports = { runThreeStepCanary, relinkProfilesUnderRoot, main };
