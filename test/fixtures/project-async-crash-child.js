'use strict';
// Test-only process. Only real native stores plus a deterministic loopback API.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { openOrgWorkspaceService } = require('../../src/org-workspace-service');
const { openTeamModeService } = require('../../src/team-mode-service');
const { UnifiedWorkspaceService } = require('../../src/unified-workspace-service');
const { TeamAsyncService, DEFINITIONS } = require('../../src/team-async-service');
const { createTeamAsyncCoordinator } = require('../../src/team-async-coordinator.cjs');
const { sharedBotRuntimeGate } = require('../../src/bot-runtime-gate');
const bots = ['lead', 'dev', 'test'].map(id => ({ id, name: id, model: 'crash-fixture', providerId: 'fixture', harness: 'legacy', messages: [], memory: { profile: 'PRIVATE_FIXTURE_' + id }, skills: [], files: [] }));
const ref = e => ({ type: e.type, id: e.id });
async function environment({ home, api, seed = false, chatOnce, fault } = {}) {
  let service;
  const org = await openOrgWorkspaceService({ home: path.join(home, 'org'), getBots: () => bots, getPrimaryBotId: () => 'lead', runText: async () => { throw Error('UNRESTRICTED_EXECUTOR'); } });
  const team = await openTeamModeService({ home: path.join(home, 'team'), getOrgService: async () => org, onChanged: () => service?.policyChanged() });
  let manifest = seed ? null : JSON.parse(fs.readFileSync(path.join(home, 'manifest.json')));
  const space = seed ? org.createSpace({ name: 'Crash project space', leaderBotId: 'lead', memberBotIds: ['lead', 'dev', 'test'] }).spaces.at(-1) : org.state().spaces.find(s => s.id === manifest.spaceId);
  if (seed) for (const b of bots) await team.saveEmployee({ botId: b.id, name: b.name, mode: 'ai', expectedRevision: (await team.state()).revision });
  const workspace = new UnifiedWorkspaceService({ dir: path.join(home, 'workspace'), startupSpaceIds: [space.id], getSnapshot: () => ({ bots, ...org.state(), legacyTasks: [] }),
    getBot: ({ spaceId, botId }) => org.unifiedContext({ spaceId, botId }), getLegacyMessages: () => [], describeExecution: () => ({}), execute: async () => { throw Error('UNRESTRICTED_EXECUTOR'); }, fileOptions: { watch: false, rescanIntervalMs: 60000 } });
  await workspace.files.ready();
  if (seed) {
    workspace.state({ spaceId: space.id, scopeRevision: 0 }); let counter = 0;
    const command = (action, input) => workspace.command({ spaceId: space.id, scopeRevision: 0, operationId: 'crash-seed-' + ++counter, action, ...input });
    const projects = ['One', 'Two'].map(name => command('createProject', { name }).entity), tasks = [];
    for (const project of projects) { const row = []; for (const b of bots) {
      const botRef = workspace.botReference(space.id, b.id);
      command('relate', { subjectRef: botRef, predicate: b.id === 'lead' ? 'bot_owns_project' : 'bot_participates_project', objectRef: ref(project) });
      row.push(command('createTask', { goal: 'Synthetic crash proof ' + b.id, acceptanceCriteria: 'Human review required', primaryProjectId: project.id, ownerBotRef: botRef }).entity);
    } tasks.push(row); }
    manifest = { spaceId: space.id, projects, tasks, api };
    fs.writeFileSync(path.join(home, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 });
  }
  const errors = [];
  service = new TeamAsyncService({ workspace, team, artifactRoot: path.join(home, 'artifacts'), getApi: () => manifest.api, chatOnce,
    authorizeProject: ({ projectId }) => manifest.projects.some(p => p.id === projectId), onError: error => errors.push({ code: error.code, message: error.message }) });
  if (fault) {
    // Reuse the coordinator's existing injected fault port, without adding a
    // production hook. The freshly constructed service core has no live work.
    service.core = createTeamAsyncCoordinator({ repository: workspace.repository, transcripts: workspace.transcripts, runtimeGate: sharedBotRuntimeGate,
      authorize: input => service.authorize(input), executor: { describe: input => service.describe(input), request: input => service.request(input) },
      tools: { definitions: DEFINITIONS, invoke: input => service.invoke(input) }, onChanged: input => service.onChanged(input), onError: error => errors.push({ code: error.code }), fault });
  }
  return { manifest, workspace, org, team, service, errors, async close() { await service.close(); await workspace.close(); await team.close(); await org.close(); } };
}
async function main() {
  const [home, stage] = process.argv.slice(2); let f, requests = 0, sent = false;
  process.on('message', () => {});
  function checkpoint(run) {
    if (sent) return; sent = true;
    const root = f.workspace.read(f.manifest.spaceId, 'WorkTask', run.asyncAttempt.rootId);
    const operation = f.workspace.repository.getOperation({ spaceId: f.manifest.spaceId, operationId: run.asyncAttempt.operationId });
    process.send({ type: 'checkpoint', stage, pid: process.pid, home, requests, manifest: f.manifest, root, run, operation });
  }
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    const input = JSON.parse(body); requests++;
    if (stage === 'dispatched') {
      const run = f.workspace.repository.listEntities({ spaceId: f.manifest.spaceId, type: 'Run' }).find(r => r.status === 'running');
      checkpoint(run); return; // Real HTTP request received; response deliberately held.
    }
    const content = input.messages[0].content.includes('Return only JSON') ? JSON.stringify({ assignments: ['dev', 'test'].map(id => ({ memberId: f.workspace.botReference(f.manifest.spaceId, id).id, goal: 'Return short evidence ' + id })) })
      : input.messages[0].content.includes('Summarize') ? 'Durable synthetic summary, pending human acceptance.' : 'Synthetic member evidence.';
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ model: 'crash-fixture-reported', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }], usage: { prompt_tokens: 5, completion_tokens: 5 } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const api = { apiKey: 'fixture-only', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'crash-fixture' };
  f = await environment({ home, api, seed: true, fault: stage === 'body-written' ? (point, info) => {
    if (point !== 'body-written') return;
    const run = f.workspace.read(f.manifest.spaceId, 'Run', info.runId);
    if (run.asyncAttempt.kind !== 'summary') return;
    checkpoint(run);
    // The existing synchronous fault boundary must not return to commitResult.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
    throw Error('Parent failed to kill the owned crash child');
  } : undefined });
  const task = f.manifest.tasks[0][0];
  await f.service.command({ action: 'submitExisting', spaceId: f.manifest.spaceId, projectId: f.manifest.projects[0].id, taskId: task.id, expectedRevision: task.revision,
    requestId: 'crash-existing-root', leaderBotId: 'lead', memberBotIds: ['dev', 'test'], contextRefs: [] });
}
if (require.main === module) main().catch(error => { process.send?.({ type: 'failed', error: { code: error.code, message: error.message } }); process.exit(1); });
module.exports = { environment };
