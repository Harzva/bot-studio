'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { basename, join } = require('node:path');
const { ChatGPTPlanStore } = require('../chatgpt-plan-store');
const { canonical, fields, plain } = require('../desktop-plugin-contract');
const {
  readBotStudioReport,
  buildProjectDraft,
  buildWorkflowDraft,
  parseTemplateId,
} = require('../desktop-plugin-n8n-drafts');
const { createN8nRepositories } = require('../desktop-plugin-n8n-repositories');
const {
  MARKET,
  TEMPLATE_API,
  PAGE_SIZE,
  EXECUTION_PAGES,
  EXECUTION_STATUSES,
  TERMINAL_EXECUTION_STATUSES,
  laterExecution,
  fail,
  text,
  instanceUrl,
  safeId,
  summary,
  workflowSummary,
  workflowSkillReferences,
  connectionState,
  readBody,
  readReportFile,
} = require('./n8n-helpers');

const N8N_RPC_METHODS = Object.freeze([
  'status',
  'health',
  'skill-references',
  'connect',
  'list',
  'open-workflow',
  'open-market',
  'choose-report',
  'fork-repository',
  'list-repositories',
  'repository-details',
  'commit-repository',
  'open-repository',
  'create-draft',
]);

function createN8nRuntime({ directory, safeStorage, pickReport, openExternal, openFolder, fetchImpl = fetch } = {}) {
  if (!directory) {
    const unavailable = () => fail('n8n 工作台尚未配置存储目录。', 'N8N_STORAGE');
    return {
      broker: {},
      facade: {
        action: async () => unavailable(),
      },
      getStatus: () => ({ configured: false, instances: [] }),
      getHealth: () => ({ ok: false, configured: false, availability: 'unconfigured', error: 'N8N_STORAGE' }),
      invokeMethod: async () => unavailable(),
      close: async () => {},
    };
  }

  function encryption() {
    if (safeStorage.isEncryptionAvailable() !== true || safeStorage.getSelectedStorageBackend?.() === 'basic_text') {
      fail('本机钥匙串不可用，暂时无法保存 n8n 连接。', 'N8N_STORAGE');
    }
  }

  const store = new ChatGPTPlanStore({
    directory: join(directory, 'n8n-workflows'),
    encrypt(value) { encryption(); return safeStorage.encryptString(value); },
    decrypt(bytes) { encryption(); return safeStorage.decryptString(bytes); },
  });
  const repositories = createN8nRepositories({ root: join(directory, 'n8n-workflows', 'repositories'), openFolder });
  const reports = new Map();
  const drafts = new Map();
  let writeQueue = Promise.resolve();

  async function readState(guard) {
    guard();
    await store.open();
    guard();
    const state = store.read() ?? { instances: [] };
    if (!Array.isArray(state.instances)) fail('n8n 连接配置损坏。', 'N8N_STORAGE');
    return state;
  }

  async function instanceFor(id, guard) {
    const { instances } = await readState(guard);
    const instance = instances.find(item => item.id === safeId(id, '实例编号'));
    if (!instance) fail('找不到这个 n8n 连接。', 'N8N_CONNECTION');
    return instance;
  }

  async function request(url, { guard, signal, key, body, idempotencyKey }) {
    guard();
    const headers = { accept: 'application/json' };
    if (key) headers['X-N8N-API-KEY'] = key;
    if (body) headers['Content-Type'] = 'application/json';
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    let response;
    try {
      response = await fetchImpl(url, {
        method: body ? 'POST' : 'GET',
        body: body ? canonical(body) : undefined,
        headers,
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000),
      });
    } catch {
      guard();
      fail(body ? '草案请求中断，请刷新工作流列表核对结果。' : '无法连接，请检查实例地址和网络。', 'N8N_NETWORK');
    }
    guard();
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      fail('n8n 授权不足，请检查 API 密钥和权限。', 'N8N_AUTH');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error('请求失败（HTTP ' + response.status + '）。'), { code: 'N8N_HTTP', status: response.status });
    }
    const value = await readBody(response);
    guard();
    return value;
  }

  const api = (instance, route, context) =>
    request(instanceUrl(instance.url) + '/api/v1/' + route, { ...context, key: instance.apiKey });

  function nextCursor(cursor, seen) {
    if (cursor == null || cursor === '') return '';
    if (typeof cursor !== 'string' || cursor.length > 4096 || seen.has(cursor)) {
      fail('n8n 返回了无效的分页信息。', 'N8N_RESPONSE');
    }
    seen.add(cursor);
    return cursor;
  }

  async function listWorkflows(instance, context, { scanSkills = false } = {}) {
    const items = [];
    const cursors = new Set();
    let cursor;
    do {
      const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (cursor) query.set('cursor', cursor);
      if (scanSkills) query.set('excludePinnedData', 'true');
      const page = await api(instance, 'workflows?' + query, context);
      if (!Array.isArray(page.data) || page.data.length > PAGE_SIZE) fail('无法读取 n8n 的工作流清单。', 'N8N_RESPONSE');
      items.push(...page.data.map(scanSkills ? workflowSkillReferences : workflowSummary));
      cursor = nextCursor(page.nextCursor, cursors);
    } while (cursor && cursors.size < 10);
    return { workflows: items, truncated: !!cursor };
  }

  async function executionHistory(instance, workflowIds, context, status) {
    const latest = new Map();
    const seen = new Set();
    let cursor = '';
    let historyState = 'complete';
    for (let pageIndex = 0; workflowIds.size && pageIndex < EXECUTION_PAGES; pageIndex++) {
      const query = new URLSearchParams({ limit: String(PAGE_SIZE), includeData: 'false' });
      if (cursor) query.set('cursor', cursor);
      if (status) query.set('status', status);
      try {
        const page = await api(instance, 'executions?' + query, context);
        if (!Array.isArray(page.data) || page.data.length > PAGE_SIZE) fail('无法读取执行记录。', 'N8N_RESPONSE');
        for (const row of page.data) {
          if (!row || !workflowIds.has(row.workflowId) || latest.has(row.workflowId)) continue;
          const executionStatus = row.status === 'cancelled' ? 'canceled' : row.status;
          if (status && executionStatus !== status) fail('n8n 返回了不符合筛选条件的执行记录。', 'N8N_RESPONSE');
          latest.set(row.workflowId, {
            id: typeof row.id === 'string' || Number.isSafeInteger(row.id) ? String(row.id).slice(0, 100) : '',
            status: EXECUTION_STATUSES.has(executionStatus) ? executionStatus : 'unknown',
            startedAt: typeof row.startedAt === 'string' ? row.startedAt.slice(0, 40) : null,
            stoppedAt: typeof row.stoppedAt === 'string' ? row.stoppedAt.slice(0, 40) : null,
            mode: typeof row.mode === 'string' ? row.mode.slice(0, 40) : null,
          });
        }
        cursor = nextCursor(page.nextCursor, seen);
        if (!cursor || latest.size === workflowIds.size) { historyState = 'complete'; break; }
        historyState = 'partial';
      } catch (error) {
        context.guard();
        historyState = latest.size ? 'partial' : error.code === 'N8N_AUTH' ? 'denied' : 'unavailable';
        break;
      }
    }
    return { latest, historyState };
  }

  async function workflowRows(instance, context, { includeRunning = false } = {}) {
    const { workflows, truncated } = await listWorkflows(instance, context);
    const ids = new Set(workflows.map(row => row.id));
    const [saved, running] = await Promise.all([
      executionHistory(instance, ids, context),
      includeRunning ? executionHistory(instance, ids, context, 'running') : null,
    ]);
    let historyState = saved.historyState;
    if (running && running.historyState !== historyState) historyState = 'partial';
    return {
      workflows: workflows.map(row => {
        const latestSaved = saved.latest.get(row.id);
        const latestRunning = running?.latest.get(row.id);
        const lastExecution = laterExecution(latestSaved, latestRunning);
        const closedAfterSample = latestSaved?.id && latestSaved.id === latestRunning?.id && TERMINAL_EXECUTION_STATUSES.has(latestSaved.status);
        return { ...row, lastExecution, ...(includeRunning ? { running: Boolean(latestRunning && !closedAfterSample) } : {}) };
      }),
      historyAvailable: historyState === 'complete' || historyState === 'partial',
      historyState,
      truncated,
    };
  }

  async function inspectInstance(instance, context) {
    try {
      return { ...summary(instance), connection: 'online', ...await workflowRows(instance, context, { includeRunning: true }) };
    } catch (error) {
      context.guard();
      return { ...summary(instance), connection: connectionState(error), message: error.message, historyState: 'unavailable', workflows: [], truncated: false };
    }
  }

  async function inspectSkillReferences(instance, context) {
    const { id, label } = instance;
    try {
      return { id, label, connection: 'online', ...await listWorkflows(instance, context, { scanSkills: true }) };
    } catch (error) {
      context.guard();
      return { id, label, connection: connectionState(error), workflows: [], truncated: false };
    }
  }

  async function inspectInstances(context, inspect) {
    const { instances } = await readState(context.guard);
    const results = [];
    for (let index = 0; index < instances.length; index += 4) {
      context.guard();
      results.push(...await Promise.all(instances.slice(index, index + 4).map(instance => {
        const deadline = AbortSignal.timeout(12000);
        const signal = context.signal ? AbortSignal.any([context.signal, deadline]) : deadline;
        return inspect(instance, { ...context, signal });
      })));
    }
    context.guard();
    return { availability: 'ready', checkedAt: Date.now(), instances: results };
  }

  function write(fn) {
    const next = writeQueue.catch(() => {}).then(fn);
    writeQueue = next;
    return next;
  }

  async function connect(input, context) {
    fields(input, ['label', 'url', 'apiKey']);
    const label = text(input.label, '连接名称', 80);
    const url = instanceUrl(input.url);
    const apiKey = text(input.apiKey, 'API 密钥', 4096);
    const connection = { id: randomUUID(), label, url, apiKey };
    const response = await api(connection, 'workflows?limit=1', context);
    if (!Array.isArray(response.data)) fail('这个地址没有返回 n8n 工作流清单。', 'N8N_RESPONSE');
    return write(async () => {
      const current = await readState(context.guard);
      const previous = current.instances.find(item => item.url === url);
      if (!previous && current.instances.length >= 12) fail('已达到 12 个 n8n 连接的上限。', 'N8N_INPUT');
      if (previous) connection.id = previous.id;
      const instances = previous
        ? current.instances.map(item => item.id === connection.id ? connection : item)
        : [...current.instances, connection];
      context.guard();
      store.write({ ...current, instances });
      return { instance: summary(connection) };
    });
  }

  async function chooseReport(context) {
    context.guard();
    const file = await pickReport();
    context.guard();
    if (!file) return { report: null };
    const parsed = readBotStudioReport(await readReportFile(file));
    context.guard();
    const report = { id: randomUUID(), label: basename(file).slice(0, 160), ...parsed };
    reports.set(report.id, report);
    if (reports.size > 4) reports.delete(reports.keys().next().value);
    return { report };
  }

  async function readSourceWorkflow(instance, value, context) {
    const id = safeId(value);
    const workflow = await api(instance, 'workflows/' + id, context);
    return { workflow, sourceLabel: 'n8n · ' + instance.label + ' · ' + id, sourceKey: instance.url + '/workflow/' + id };
  }

  async function readSourceTemplate(value, context) {
    const id = parseTemplateId(value);
    const template = await request(TEMPLATE_API + id, context);
    return { workflow: template.workflow?.workflow, sourceLabel: MARKET + id + '/', sourceKey: String(id) };
  }

  async function forkRepository(input, context) {
    let source;
    if (input.kind === 'workflow') {
      fields(input, ['kind', 'instanceId', 'name', 'workflowId'], ['kind', 'instanceId', 'workflowId']);
      const instance = await instanceFor(input.instanceId, context.guard);
      source = await readSourceWorkflow(instance, input.workflowId, context);
    } else if (input.kind === 'template') {
      fields(input, ['kind', 'instanceId', 'name', 'template'], ['kind', 'template']);
      source = await readSourceTemplate(input.template, context);
    } else {
      fail('请选择要克隆的工作流或模板。', 'N8N_INPUT');
    }
    const name = input.name ? text(input.name, '本地项目名称', 128) : source.workflow?.name;
    return repositories.fork({ ...source, kind: input.kind, name }, context);
  }

  async function draftBody(input, instance, context) {
    if (input.kind === 'starter') {
      fields(input, ['kind', 'instanceId']);
      if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(instance.url).hostname)) {
        fail('请先选择本机 n8n 实例，再创建任务复盘示例。', 'N8N_INPUT');
      }
      const workflow = require('../desktop-plugin-n8n-templates/task-reflection.json');
      return buildWorkflowDraft({ name: workflow.name, workflow, source: 'Bot Studio · 本机任务复盘示例' });
    }
    const name = text(input.name, '草案名称', 128);
    switch (input.kind) {
      case 'report': {
        fields(input, ['kind', 'instanceId', 'name', 'reportId', 'projectId']);
        const report = reports.get(text(input.reportId, '报告编号', 100));
        const project = report?.projects.find(row => row.id === input.projectId);
        if (!project) fail('请重新选择报告和工程条目。', 'N8N_REPORT');
        return buildProjectDraft({ name, project, generatedAt: report.generatedAt });
      }
      case 'workflow': {
        fields(input, ['kind', 'instanceId', 'name', 'workflowId']);
        const { workflow, sourceLabel } = await readSourceWorkflow(instance, input.workflowId, context);
        return buildWorkflowDraft({ name, workflow, source: sourceLabel });
      }
      case 'template': {
        fields(input, ['kind', 'instanceId', 'name', 'template']);
        const { workflow, sourceLabel } = await readSourceTemplate(input.template, context);
        return buildWorkflowDraft({ name, workflow, source: sourceLabel });
      }
      case 'repository': {
        fields(input, ['kind', 'instanceId', 'name', 'repositoryId', 'versionId']);
        const { workflow, repository, sha } = await repositories.version(input.repositoryId, input.versionId, context);
        return buildWorkflowDraft({ name, workflow, source: repository.sourceLabel + ' · Git ' + sha });
      }
      default: fail('请选择草案来源。', 'N8N_INPUT');
    }
  }

  const draftReceipt = (draft, instance) => ({ draft: { ...draft, url: instance.url + '/workflow/' + draft.id } });

  function appendReceiptMarker(body, marker) {
    const note = body.nodes.findLast(node => node.type === 'n8n-nodes-base.stickyNote');
    if (!note) fail('草案缺少来源记录。', 'N8N_RESPONSE');
    note.parameters.content += '\n\n' + marker;
  }

  async function readReceiptWorkflow(instance, id, context) {
    const graph = await api(instance, 'workflows/' + safeId(id), context);
    if (graph?.id !== id) fail('n8n 返回的工作流与草案记录不符。', 'N8N_RESPONSE');
    return graph;
  }

  async function recoverDraft(instance, body, marker, context) {
    const { workflows } = await listWorkflows(instance, context);
    for (const candidate of workflows.filter(w => w.name === body.name).slice(0, 12)) {
      const graph = await readReceiptWorkflow(instance, candidate.id, context);
      if (graph.nodes?.some(node => node.type === 'n8n-nodes-base.stickyNote' &&
          typeof node.parameters?.content === 'string' && node.parameters.content.split('\n').includes(marker))) {
        return draftReceipt(workflowSummary(graph), instance);
      }
    }
    fail('上次保存的结果尚未确认。请到 n8n 核对同名草案后再继续。', 'N8N_DRAFT_UNCERTAIN');
  }

  async function saveReceipt(key, update, guard) {
    return write(async () => {
      const state = await readState(guard);
      const receipts = { ...state.draftReceipts };
      const after = update(receipts[key], state);
      if (after === undefined) delete receipts[key];
      else receipts[key] = after;
      guard();
      store.write({ ...state, draftReceipts: receipts });
    });
  }

  async function createDraft(input, context) {
    const instance = await instanceFor(input.instanceId, context.guard);
    const body = await draftBody(input, instance, context);
    if (input.kind !== 'report' && input.kind !== 'starter') {
      for (const node of body.nodes) if (node.type !== 'n8n-nodes-base.stickyNote') node.disabled = true;
    }
    const key = createHash('sha256').update(instance.id).update(canonical(body)).digest('hex');
    if (drafts.has(key)) return drafts.get(key);
    const pending = (async () => {
      let previous;
      await saveReceipt(key, (stored, state) => {
        const current = state.instances.find(item => item.id === instance.id);
        if (!current || current.url !== instance.url || current.apiKey !== instance.apiKey) {
          fail('n8n 连接已变更，请重新选择实例。', 'N8N_CONNECTION');
        }
        previous = stored;
        return stored ?? { startedAt: Date.now() };
      }, context.guard);
      let requestKey = previous?.requestKey ?? key;
      let deletedReceipt;
      if (previous?.workflowId) {
        try {
          const graph = await readReceiptWorkflow(instance, previous.workflowId, context);
          return draftReceipt(workflowSummary(graph), instance);
        } catch (error) {
          // Only an authoritative 404 on the exact prior starter allows a new
          // attempt. Ambiguous network outcomes never justify a duplicate.
          if (input.kind !== 'starter' || error.code !== 'N8N_HTTP' || error.status !== 404) throw error;
          requestKey = randomUUID();
          await saveReceipt(key, (stored, state) => {
            const current = state.instances.find(item => item.id === instance.id);
            if (!current || current.url !== instance.url || current.apiKey !== instance.apiKey || stored?.workflowId !== previous.workflowId) {
              fail('n8n 连接或回执已变更，请重新核对。', 'N8N_CONNECTION');
            }
            return { startedAt: Date.now(), requestKey };
          }, context.guard);
          deletedReceipt = previous;
          previous = undefined;
        }
      }
      const marker = 'Bot Studio 草案记录 ' + requestKey;
      appendReceiptMarker(body, marker);
      let result;
      if (previous) {
        result = await recoverDraft(instance, body, marker, context);
      } else {
        try {
          const created = await api(instance, 'workflows', { ...context, body, idempotencyKey: requestKey });
          const draft = workflowSummary(created);
          if (draft.active) fail('n8n 返回了非预期的发布状态，请核对草案。', 'N8N_RESPONSE');
          result = draftReceipt(draft, instance);
        } catch (error) {
          if (error.code === 'N8N_AUTH' || (error.code === 'N8N_HTTP' && [400, 422].includes(error.status))) {
            // A rejected replacement must not fall back to the deleted draft's
            // original idempotency key. Recheck its ID before a fresh attempt.
            await saveReceipt(key, () => deletedReceipt, context.guard).catch(() => {});
          }
          throw error;
        }
      }
      await saveReceipt(key, receipt => ({ ...receipt, workflowId: result.draft.id }), context.guard);
      return result;
    })();
    drafts.set(key, pending);
    try { return await pending; }
    finally { drafts.delete(key); }
  }

  async function action(raw, { guard, signal } = {}) {
    guard();
    const requestObj = plain(raw);
    fields(requestObj, ['action', 'input'], ['action']);
    const input = requestObj.input ?? {};
    const context = { guard, signal };
    switch (requestObj.action) {
      case 'status':
        fields(input, []);
        return { instances: (await readState(guard)).instances.map(summary) };
      case 'health':
        fields(input, []);
        return inspectInstances(context, inspectInstance);
      case 'skill-references':
        fields(input, []);
        return inspectInstances(context, inspectSkillReferences);
      case 'connect':
        return connect(input, context);
      case 'list':
        fields(input, ['instanceId']);
        return workflowRows(await instanceFor(input.instanceId, guard), context);
      case 'open-workflow': {
        fields(input, ['instanceId', 'workflowId']);
        const instance = await instanceFor(input.instanceId, guard);
        const id = safeId(input.workflowId);
        guard();
        await openExternal(instance.url + '/workflow/' + id);
        return {};
      }
      case 'open-market':
        fields(input, []);
        await openExternal(MARKET);
        return {};
      case 'choose-report':
        fields(input, []);
        return chooseReport(context);
      case 'fork-repository':
        return forkRepository(input, context);
      case 'list-repositories':
        fields(input, []);
        return repositories.list(context);
      case 'repository-details':
        fields(input, ['repositoryId']);
        return repositories.details(input.repositoryId, context);
      case 'commit-repository':
        fields(input, ['repositoryId', 'message']);
        return repositories.commit(input.repositoryId, text(input.message, '变更说明', 160), context);
      case 'open-repository':
        fields(input, ['repositoryId']);
        return repositories.reveal(input.repositoryId, context);
      case 'create-draft':
        return createDraft(input, context);
      default:
        fail('无法识别 n8n 工作台操作。', 'N8N_INPUT');
    }
  }

  return {
    broker: {},
    facade: { action },
    isBusy: () => drafts.size > 0,
    getStatus: () => ({ configured: true, activeDrafts: drafts.size, cachedReports: reports.size }),
    getHealth: () => ({ ok: true, configured: true, availability: 'ready', activeDrafts: drafts.size, cachedReports: reports.size }),
    invokeMethod: (method, input = {}, options = {}) => action(
      { action: method, ...(input !== undefined ? { input } : {}) },
      { guard: options?.guard || (() => {}), signal: options?.signal }
    ),
    close() {
      reports.clear();
      drafts.clear();
      return store.close();
    },
  };
}

const n8nProfile = Object.freeze({
  profileId: 'n8n',
  pluginId: 'n8n-workflows',
  capabilities: Object.freeze(['n8n.read', 'n8n.connect', 'n8n.draft', 'n8n.repository']),
  rpcMethods: N8N_RPC_METHODS,
  createRuntime: createN8nRuntime,
});

module.exports = { n8nProfile, createN8nRuntime, N8N_RPC_METHODS };
