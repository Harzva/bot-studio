'use strict';

// A caller-owned, isolated native integration rig. Preparing it makes no model
// request; the caller supplies the real chatOnce transport and explicitly ticks
// the production watch after freezing its evaluation contract.
const fs = require('node:fs');
const path = require('node:path');
const { UnifiedWorkspaceService } = require('../src/unified-workspace-service');
const { openOrgWorkspaceService } = require('../src/org-workspace-service');
const { openTeamModeService } = require('../src/team-mode-service');
const { TeamAsyncService } = require('../src/team-async-service');
const { createBotRuntimeGate } = require('../src/bot-runtime-gate');
const { createProjectCollaborationHost } = require('../src/project-collaboration-host');
const { createProjectSupervisorHost } = require('../src/project-supervisor-host');
const { ProjectWatchService } = require('../src/project-watch-service');
const { createProjectWatchAttention } = require('../src/project-watch-attention');

async function prepareProactiveWatchSession({ home, chatOnce, getApi, objective, criteria = [], startAt = Date.now(), quietHours,
  attention, notificationPersist, sendNotification, intervalMs = 1000, stalledAfterMs = 2000, expiresAt = startAt + 7 * 86400000 } = {}) {
  if (!path.isAbsolute(home || '') || typeof chatOnce !== 'function' || typeof getApi !== 'function' ||
      !Number.isSafeInteger(startAt) || typeof objective !== 'string' || !objective.trim()) throw Error('An isolated home and explicit assessment transport are required.');
  fs.mkdirSync(home, { recursive: true });
  if (fs.readdirSync(home).length) throw Error('The integration rig requires an empty caller-owned directory.');
  let clock = startAt, closed = false, service, inbox;
  const bots = ['watch-supervisor', 'watch-worker'].map(id => ({ id, name: id, model: 'host-configured', providerId: 'host-configured',
    messages: [], files: [], skills: [], ...(id === 'watch-supervisor' ? { toolsEnabled: true, supervisionEnabled: true } : {}) }));
  const unrestricted = async () => { throw Error('This observe-only session cannot dispatch an executor.'); };
  const org = await openOrgWorkspaceService({ home: path.join(home, 'org'), getBots: () => bots, getPrimaryBotId: () => bots[0].id, runText: unrestricted });
  const space = org.createSpace({ name: 'Engineering watch', leaderBotId: bots[0].id, memberBotIds: bots.map(bot => bot.id) }).spaces.at(-1);
  const instance = org.instance({ spaceId: space.id, botId: bots[0].id });
  org.saveInstance({ spaceId: space.id, botId: bots[0].id, expectedRevision: instance.revision, patch: { toolsEnabled: true } });
  const team = await openTeamModeService({ home: path.join(home, 'team'), getOrgService: async () => org });
  for (const bot of bots) await team.saveEmployee({ botId: bot.id, mode: 'ai', name: bot.name, expectedRevision: (await team.state()).revision });
  const workspace = new UnifiedWorkspaceService({ dir: path.join(home, 'workspace'), startupSpaceIds: [space.id],
    getSnapshot: () => ({ bots, ...org.state(), legacyTasks: [] }), getBot: input => org.unifiedContext(input),
    getLegacyMessages: () => [], describeExecution: () => ({}), execute: unrestricted, fileOptions: { watch: false } });
  await workspace.files.ready(); workspace.state({ spaceId: space.id, scopeRevision: 0 });
  let sequence = 0;
  const command = (action, input) => workspace.command({ action, spaceId: space.id, scopeRevision: 0, operationId: 'owner-seed-' + ++sequence, ...input });
  const project = command('createProject', { name: 'Engineering watch' }).entity;
  command('relate', { subjectRef: workspace.botReference(space.id, bots[0].id), predicate: 'bot_owns_project', objectRef: { type: 'Project', id: project.id } });
  const task = command('createTask', { primaryProjectId: project.id, goal: objective, acceptanceCriteria: criteria.join('\n') || 'Owner review', ownerBotRef: workspace.botReference(space.id, bots[0].id) }).entity;
  const teamAsync = new TeamAsyncService({ workspace, team, artifactRoot: path.join(home, 'artifacts'), runtimeGate: createBotRuntimeGate(),
    getApi, chatOnce: unrestricted, watchGuard: () => { throw Error('Observe-only session cannot run a watch root.'); } });
  const facade = createProjectCollaborationHost({ getWorkspace: async () => workspace, getTeamAsync: async () => teamAsync, assertOpen() { if (closed) throw Error('Session closed.'); } });
  await facade.enable(true);
  const getWatch = input => workspace.repository.getEntity({ spaceId: input.spaceId, ref: { type: 'ProjectWatch', id: input.watchId } });
  const host = createProjectSupervisorHost({ getWorkspace: async () => workspace, getProjectCollaboration: () => facade,
    getTeamAsync: () => teamAsync, getState: () => ({ bots }), getWatch, getApi, chatOnce, now: () => clock,
    notify: (watch, event) => inbox.notify(watch, event), recoverNotice: (watch, event) => inbox.recoverNotice(watch, event) });
  const make = () => {
    inbox = createProjectWatchAttention({ dir: path.join(home, 'attention'), getWatch, authorizeWatch: host.authorize, assertWatch: host.assertExecution, now: () => clock, persist: notificationPersist, send: sendNotification });
    service = new ProjectWatchService({ repository: workspace.repository, host, spaceIds: () => [space.id], now: () => clock });
  };
  make();
  const prepared = await host.prepareCreate({ spaceId: space.id, projectId: project.id, supervisorBotId: bots[0].id, mode: 'observe',
    objective, criteria, taskIds: [], memberBotIds: [], intervalMs, stalledAfterMs, expiresAt, restartAllowed: true,
    rootBudget: { modelRequests: 1, toolCalls: 0 }, quietHours, ...(attention !== undefined ? { attention } : {}) });
  const watch = await service.create(prepared);
  return { home, space, project, task, watch, workspace, org, bots, get service() { return service; },
    state: () => service.state({ spaceId: space.id, projectId: project.id }),
    inbox: options => inbox.inbox(options), attentionSnapshot: () => inbox.snapshot(),
    async tickAt(at) { if (closed || !Number.isSafeInteger(at) || at < clock) throw Error('Invalid session clock.'); clock = at; await service.tick(); await inbox.tick(); return this.state(); },
    restartAttention() { service.close(); make(); },
    async stop() { return service.command({ action: 'stop', spaceId: space.id, projectId: project.id, watchId: watch.id }); },
    async close() { if (closed) return; service.close(); await facade.close(); await workspace.close(); await team.close(); await org.close(); closed = true; }
  };
}
async function prepareOwnerAttentionSession({ home, ownerId, scopeId, startAt = Date.now(), occurrences = [] } = {}) {
  if (!path.isAbsolute(home || '') || !Number.isSafeInteger(startAt)) throw Error('An isolated owner attention home is required.');
  fs.mkdirSync(home, { recursive: true });
  if (fs.readdirSync(home).length) throw Error('The owner attention rig requires an empty caller-owned directory.');
  const { QuietNotifications } = require('../src/quiet-notifications');
  const { createAttentionOwnerPort } = require('../src/attention-owner-port');
  let clock = startAt, notifications, port;
  function restore() {
    port?.close(); notifications = new QuietNotifications({ dir: home, now: () => clock });
    port = createAttentionOwnerPort({ notifications, ownerId, scopeId, now: () => clock });
  }
  restore();
  const policies = []; for (const input of occurrences) policies.push(await port.owner.createOccurrence(input));
  return { home, policies, get owner() { return port.owner; }, get producer() { return port.producer; },
    inbox: options => port.inbox(options), snapshot: () => notifications.snapshot(), restart: restore,
    async tickAt(at) { if (!Number.isSafeInteger(at) || at < clock) throw Error('Invalid owner attention clock.'); clock = at; return port.producer.tick(); },
    close() { port.close(); } };
}
module.exports = { prepareProactiveWatchSession, prepareOwnerAttentionSession };
