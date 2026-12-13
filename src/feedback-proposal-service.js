'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJson } = require('./persistence');
const { redactSecrets } = require('./secret-redactor');

const MAX_PROPOSALS = 300;
const VALID_CHANNELS = new Set(['colleague', 'user']);
const VALID_CATEGORIES = new Set(['ui', 'copy', 'bug', 'feature']);
const VALID_STATUSES = new Set([
  'pending_review',
  'dispatching',
  'awaiting_acceptance',
  'needs_user',
  'accepted',
  'rejected',
  'failed',
  'unknown',
]);
const ACTIONABLE_STATUSES = new Set([
  'pending_review',
  'awaiting_acceptance',
  'needs_user',
  'dispatching',
  'unknown',
]);
const CLOSED_STATUSES = new Set(['accepted', 'rejected']);
const EXTERNAL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{1,127}$/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,199}$/;

const INTAKE_KEYS = new Set([
  'externalId',
  'source',
  'appId',
  'channel',
  'category',
  'title',
  'description',
  'reporterName',
  'reporterRole',
  'pageUrl',
  'routePath',
  'viewport',
  'allowedPaths',
  'previewHint',
  'projectId',
]);

function coded(code, message, extra = {}) {
  const err = new Error(message || code);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function defaultRemediation(code) {
  return [
    {
      id: 'reconcile_lease',
      title: '先核对关联的个人 L1 隔离工作树与租约真实状态',
      detail: '重启或超时后工作树可能已完成但未回传状态，刷新提案列表/详情将自动与 L1 租约对账，避免重复派单。',
      action: 'refresh-proposals',
      forCode: code,
    },
    {
      id: 'switch_bot',
      title: '更换其他已登录 Codex 或可用执行 Bot',
      detail: '在执行面板中选择另一个已配置模型连接或本地 Codex 的执行 Bot 重试。',
      action: 'switch-executor',
      forCode: code,
    },
    {
      id: 'manual_inspect',
      title: '人工打开工程或隔离工作树核查处理',
      detail: '若自动化流程卡滞，可直接在本地目录审阅修改并手动决定采纳或驳回。',
      action: 'inspect-worktree',
      forCode: code,
    },
  ];
}

function sanitizeText(raw, maxLen = 4000) {
  let str = String(raw == null ? '' : raw)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim();
  if (!str) return '';
  try {
    str = redactSecrets(str, {
      includeBroadAuth: true,
      includeBroadKv: true,
      includeQueryParams: true,
      includeXai: true,
    }).text;
  } catch (_) {}
  return str.length > maxLen ? str.slice(0, maxLen - 1) + '…' : str;
}

function canonicalDigest(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');
}

function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o077)) {
    throw coded('PRIVATE_STATE_REQUIRED', '外部提案存储目录权限不安全。');
  }
}

function readProposalsSafe(file) {
  if (!fs.existsSync(file)) return [];
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o077) || stat.size > 16 * 1024 * 1024) {
    throw coded('PRIVATE_STATE_REQUIRED', '外部提案存储文件权限或大小异常。');
  }
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.proposals)) {
    throw coded('PROPOSAL_STORAGE_INVALID', '外部提案存储格式无效。');
  }
  return parsed.proposals;
}

function normalizeAllowedPaths(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw coded('PROPOSAL_INVALID', 'allowedPaths 必须是字符串数组。');
  }
  const out = [];
  for (const item of raw.slice(0, 32)) {
    const clean = sanitizeText(item, 200);
    if (clean) out.push(clean);
  }
  return out;
}

function cloneProposal(p) {
  return p ? structuredClone(p) : null;
}

class FeedbackProposalService {
  constructor({
    home,
    getWatchDesktop = null,
    getWorkspace = null,
    getState = null,
    escalate = null,
    onChanged = () => {},
    now = Date.now,
  } = {}) {
    if (!home || !path.isAbsolute(home)) {
      throw coded('INVALID_HOST', 'FeedbackProposalService 需要绝对路径宿主目录。');
    }
    this.dir = path.join(home, 'feedback-proposals');
    this.file = path.join(this.dir, 'proposals.json');
    this.getWatchDesktop = typeof getWatchDesktop === 'function' ? getWatchDesktop : null;
    this.getWorkspace = typeof getWorkspace === 'function' ? getWorkspace : null;
    this.getState = typeof getState === 'function' ? getState : null;
    this.escalate = typeof escalate === 'function' ? escalate : null;
    this.onChanged = typeof onChanged === 'function' ? onChanged : () => {};
    this.now = typeof now === 'function' ? now : Date.now;
    this.closed = false;
    this.storageWarning = null;
    this.proposals = new Map();
    this.busyIds = new Set();
    this.#load();
  }

  async #withProposalLock(id, fn) {
    if (this.busyIds.has(id)) {
      throw coded('PROPOSAL_BUSY', '该提案正在执行状态变更，请等待当前操作完成后重试。');
    }
    this.busyIds.add(id);
    try {
      return await fn();
    } finally {
      this.busyIds.delete(id);
    }
  }

  #assertOpen() {
    if (this.closed) throw coded('PROPOSALS_CLOSED', '外部提案服务已关闭。');
    if (this.storageWarning) throw coded('PRIVATE_STATE_REQUIRED', this.storageWarning);
  }

  #load() {
    try {
      ensurePrivateDir(this.dir);
      const rows = readProposalsSafe(this.file);
      let migrated = false;
      const nowMs = this.now();
      for (const raw of rows) {
        if (!raw || typeof raw.id !== 'string') continue;
        const item = structuredClone(raw);
        if (item.status === 'dispatching') {
          item.status = 'unknown';
          item.errorCode = 'PROPOSAL_RESTART_UNKNOWN';
          item.errorMessage = '上次在 Bot Studio 退出前尚未收到执行终态回执，请先核查隔离工作树或重新派发。';
          item.remediationOptions = defaultRemediation('PROPOSAL_RESTART_UNKNOWN');
          item.updatedAt = nowMs;
          item.revision = Number.isInteger(item.revision) ? item.revision + 1 : 2;
          item.events = Array.isArray(item.events) ? item.events : [];
          item.events.push({
            ts: nowMs,
            type: 'restart_unknown',
            actor: 'system',
            message: '应用重启，未完结执行标记为结果待核查（unknown）',
          });
          migrated = true;
        }
        this.proposals.set(item.id, item);
      }
      if (migrated) this.#persist();
    } catch (error) {
      this.storageWarning = error?.message || '无法加载外部提案存储。';
    }
  }

  #persist() {
    ensurePrivateDir(this.dir);
    const list = [...this.proposals.values()]
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
      .slice(-MAX_PROPOSALS);
    this.proposals = new Map(list.map(p => [p.id, p]));
    writeJson(this.file, { version: 1, proposals: list });
  }

  #findByIdOrExternal(idOrExt) {
    if (typeof idOrExt !== 'string' || !idOrExt.trim()) return null;
    const target = idOrExt.trim();
    if (this.proposals.has(target)) return this.proposals.get(target);
    for (const p of this.proposals.values()) {
      if (p.externalId === target) return p;
    }
    return null;
  }

  #emitChanged(payload) {
    try {
      this.onChanged(payload);
    } catch (_) {}
  }

  async intake(rawInput) {
    this.#assertOpen();
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw coded('PROPOSAL_INVALID', '提案请求体必须是对象。');
    }
    for (const key of Object.keys(rawInput)) {
      if (!INTAKE_KEYS.has(key)) {
        throw coded('PROPOSAL_INVALID', `包含未允许的提案字段：${key}`);
      }
    }

    const externalId = typeof rawInput.externalId === 'string' ? rawInput.externalId.trim() : '';
    if (!EXTERNAL_ID_RE.test(externalId)) {
      throw coded('PROPOSAL_INVALID', 'externalId 须为 2-128 位字母、数字或 _.:-。');
    }
    const source = sanitizeText(rawInput.source || 'feedback-pool', 64) || 'feedback-pool';
    const appId = typeof rawInput.appId === 'string' && SAFE_ID_RE.test(rawInput.appId.trim())
      ? rawInput.appId.trim() : '';
    if (!appId) {
      throw coded('PROPOSAL_INVALID', 'appId 无效。');
    }
    const channel = VALID_CHANNELS.has(rawInput.channel) ? rawInput.channel : 'colleague';
    const category = VALID_CATEGORIES.has(rawInput.category) ? rawInput.category : 'ui';
    const title = sanitizeText(rawInput.title, 200);
    const description = sanitizeText(rawInput.description, 4000);
    if (!title || !description) {
      throw coded('PROPOSAL_INVALID', 'title 与 description 均不能为空。');
    }

    const normalizedSpec = {
      externalId,
      source,
      appId,
      channel,
      category,
      title,
      description,
      reporterName: sanitizeText(rawInput.reporterName || '匿名', 80) || '匿名',
      reporterRole: sanitizeText(rawInput.reporterRole || '', 40),
      pageUrl: sanitizeText(rawInput.pageUrl || '', 500),
      routePath: sanitizeText(rawInput.routePath || '', 240),
      viewport: sanitizeText(rawInput.viewport || '', 40),
      allowedPaths: normalizeAllowedPaths(rawInput.allowedPaths),
      previewHint: sanitizeText(rawInput.previewHint || '', 240),
      projectId: typeof rawInput.projectId === 'string' && SAFE_ID_RE.test(rawInput.projectId.trim())
        ? rawInput.projectId.trim() : null,
    };
    const digest = canonicalDigest(normalizedSpec);

    for (const existing of this.proposals.values()) {
      if (existing.source === source && existing.externalId === externalId) {
        if (existing.payloadDigest === digest) {
          return { ok: true, duplicate: true, proposal: cloneProposal(existing) };
        }
        throw coded('PROPOSAL_CONFLICT', '相同 externalId 已被其他内容的提案占用。');
      }
    }

    const ts = this.now();
    const id = 'prop_' + crypto.randomUUID();
    const proposal = {
      id,
      revision: 1,
      payloadDigest: digest,
      ...normalizedSpec,
      status: 'pending_review',
      workerBotId: null,
      supervisorBotId: null,
      leaseId: null,
      runId: null,
      worktreeBranch: null,
      worktreeDisplayPath: null,
      commitSha: null,
      changedFiles: [],
      diffSummary: '',
      reviewSummary: null,
      verifierReceipt: null,
      escalationReceipt: null,
      errorCode: null,
      errorMessage: null,
      remediationOptions: null,
      decidedBy: null,
      decidedAt: null,
      decisionNote: '',
      createdAt: ts,
      updatedAt: ts,
      events: [
        {
          ts,
          type: 'intake',
          actor: normalizedSpec.reporterName,
          message: `收到来自 ${source} 的${channel === 'user' ? '用户' : '同事'}意见提案`,
        },
      ],
    };

    // Atomic write-before-notify: persist proposal cleanly before firing external escalation alerts
    this.proposals.set(id, proposal);
    this.#persist();
    this.#emitChanged({ action: 'intake', id, externalId, appId });

    if (this.escalate) {
      try {
        const esc = await this.escalate({
          kind: 'approval',
          severity: 'normal',
          botId: 'feedback-inbox',
          title: `【外部待采纳提案】${proposal.title}`,
          reason: [
            `应用：${proposal.appId} (${proposal.channel === 'user' ? '用户' : '同事'})`,
            `反馈人：${proposal.reporterName}`,
            `内容：${proposal.description.slice(0, 240)}`,
          ].join('\n'),
          options: [
            '打开 Bot Studio 左侧栏「外部待采纳提案」查看详情并一键 L1 隔离执行',
            '在审批前如信息不清，可联系反馈同事补充期望视觉效果',
          ],
          foreground: false,
        });
        proposal.escalationReceipt = {
          ok: Boolean(esc?.ok),
          suppressed: Boolean(esc?.suppressed),
          code: esc?.code || esc?.reason || null,
          deliveredCount: Number(esc?.deliveredCount || 0),
          at: this.now(),
        };
      } catch (error) {
        proposal.escalationReceipt = {
          ok: false,
          suppressed: false,
          code: error?.code || 'ESCALATION_FAILED',
          deliveredCount: 0,
          at: this.now(),
        };
      }
      this.#persist();
    }

    return { ok: true, duplicate: false, proposal: cloneProposal(proposal) };
  }

  appendNote({ id, note, author = 'external' } = {}) {
    this.#assertOpen();
    const proposal = this.#findByIdOrExternal(id);
    if (!proposal) throw coded('PROPOSAL_NOT_FOUND', '找不到对应的外部提案。');
    if (CLOSED_STATUSES.has(proposal.status)) {
      throw coded('PROPOSAL_CLOSED', '该提案已结单，无法继续追加说明。');
    }
    const cleanNote = sanitizeText(note, 2000);
    if (!cleanNote) throw coded('PROPOSAL_INVALID', '补充说明不能为空。');
    const ts = this.now();
    proposal.revision += 1;
    proposal.updatedAt = ts;
    proposal.events.push({
      ts,
      type: 'note',
      actor: sanitizeText(author, 80) || 'external',
      message: cleanNote,
    });
    this.#persist();
    this.#emitChanged({ action: 'note', id: proposal.id });
    return { ok: true, proposal: cloneProposal(proposal) };
  }

  async #reconcileWithL1Status(proposal, cachedStatusByProject) {
    if (!proposal?.leaseId || !this.getWatchDesktop) return false;
    let statusRes = null;
    try {
      const cacheKey = proposal.projectId || '__all__';
      if (!cachedStatusByProject.has(cacheKey)) {
        const watch = this.getWatchDesktop();
        if (typeof watch?.personalL1Status === 'function') {
          cachedStatusByProject.set(
            cacheKey,
            await watch.personalL1Status({
              spaceId: 'personal',
              ...(proposal.projectId ? { projectId: proposal.projectId } : {}),
            })
          );
        } else {
          cachedStatusByProject.set(cacheKey, null);
        }
      }
      statusRes = cachedStatusByProject.get(cacheKey);
    } catch (_) {
      return false;
    }
    const delivery = (statusRes?.deliveries || []).find(d => d?.lease?.id === proposal.leaseId);
    if (!delivery) return false;

    const lease = delivery.lease;
    const goalStatus = delivery.goalSupervision?.status || null;
    let changed = false;
    if (lease.branch && proposal.worktreeBranch !== lease.branch) {
      proposal.worktreeBranch = lease.branch;
      changed = true;
    }
    if (delivery.reviewSummary && JSON.stringify(proposal.reviewSummary) !== JSON.stringify(delivery.reviewSummary)) {
      proposal.reviewSummary = delivery.reviewSummary;
      changed = true;
    }
    if (delivery.verifierReceipt && JSON.stringify(proposal.verifierReceipt) !== JSON.stringify(delivery.verifierReceipt)) {
      proposal.verifierReceipt = delivery.verifierReceipt;
      changed = true;
    }

    if (!CLOSED_STATUSES.has(proposal.status)) {
      let nextStatus = proposal.status;
      if (lease.status === 'settled' && (!goalStatus || goalStatus === 'awaiting_review')) {
        nextStatus = 'awaiting_acceptance';
      } else if (lease.status === 'quarantined' || goalStatus === 'needs_user') {
        nextStatus = 'needs_user';
      } else if (goalStatus === 'unknown') {
        nextStatus = 'unknown';
      } else if (goalStatus === 'accepted') {
        nextStatus = 'accepted';
      }
      if (nextStatus !== proposal.status) {
        proposal.status = nextStatus;
        proposal.revision += 1;
        proposal.updatedAt = this.now();
        changed = true;
      }
    }
    return changed;
  }

  async #collectRuntimeOptions() {
    let projects = [];
    if (this.getWorkspace) {
      try {
        const ws = await this.getWorkspace();
        if (ws?.repository?.listEntities) {
          projects = ws.repository
            .listEntities({ spaceId: 'personal', type: 'Project' })
            .filter(p => p && !p.archivedAt && !p.deletedAt)
            .map(p => ({ id: p.id, name: sanitizeText(p.name || p.id, 120) }));
        }
      } catch (_) {}
    }

    let goalWorkers = [];
    let goalSupervisors = [];
    if (this.getWatchDesktop) {
      try {
        const st = await this.getWatchDesktop().personalL1Status({ spaceId: 'personal' });
        if (Array.isArray(st?.goalWorkers)) goalWorkers = st.goalWorkers;
        if (Array.isArray(st?.goalSupervisors)) goalSupervisors = st.goalSupervisors;
      } catch (_) {}
    }

    if (!goalWorkers.length && this.getState) {
      try {
        const stateBots = Array.isArray(this.getState()?.bots) ? this.getState().bots : [];
        goalWorkers = stateBots
          .filter(b => b && !b.nodeHostId && !['node', 'remote'].includes(b.executionLocation))
          .slice(0, 60)
          .map(b => ({
            id: b.id,
            name: sanitizeText(b.name || b.id, 120),
            kind: b.agent?.id ? 'codex' : 'dsh',
          }));
      } catch (_) {}
    }

    return { projects, goalWorkers, goalSupervisors };
  }

  async list({ status, appId, limit = 100 } = {}) {
    this.#assertOpen();
    const cache = new Map();
    let dirty = false;
    for (const p of this.proposals.values()) {
      if (p.leaseId && !CLOSED_STATUSES.has(p.status)) {
        if (await this.#reconcileWithL1Status(p, cache)) dirty = true;
      }
    }
    if (dirty) this.#persist();

    const all = [...this.proposals.values()];
    const counts = {
      total: all.length,
      pending: all.filter(p => ACTIONABLE_STATUSES.has(p.status)).length,
      pendingReview: all.filter(p => p.status === 'pending_review').length,
      awaitingAcceptance: all.filter(p => p.status === 'awaiting_acceptance').length,
      needsUser: all.filter(p => p.status === 'needs_user').length,
      active: all.filter(p => p.status === 'dispatching').length,
      accepted: all.filter(p => p.status === 'accepted').length,
      rejected: all.filter(p => p.status === 'rejected').length,
      failed: all.filter(p => p.status === 'failed').length,
      unknown: all.filter(p => p.status === 'unknown').length,
    };

    let filtered = all;
    if (status === 'pending') {
      filtered = filtered.filter(p => ACTIONABLE_STATUSES.has(p.status));
    } else if (status && VALID_STATUSES.has(status)) {
      filtered = filtered.filter(p => p.status === status);
    }
    if (appId && typeof appId === 'string') {
      filtered = filtered.filter(p => p.appId === appId.trim());
    }

    filtered.sort((a, b) => {
      const aAct = ACTIONABLE_STATUSES.has(a.status) ? 0 : 1;
      const bAct = ACTIONABLE_STATUSES.has(b.status) ? 0 : 1;
      if (aAct !== bAct) return aAct - bAct;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

    const bounded = Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_PROPOSALS) : 100;
    const runtimeOpts = await this.#collectRuntimeOptions();
    return {
      ok: true,
      proposals: filtered.slice(0, bounded).map(cloneProposal),
      counts,
      ...runtimeOpts,
    };
  }

  async get(idOrExternalId) {
    this.#assertOpen();
    const proposal = this.#findByIdOrExternal(idOrExternalId);
    if (!proposal) throw coded('PROPOSAL_NOT_FOUND', '找不到对应的外部提案。');
    if (proposal.leaseId && !CLOSED_STATUSES.has(proposal.status)) {
      if (await this.#reconcileWithL1Status(proposal, new Map())) {
        this.#persist();
      }
    }
    return { ok: true, proposal: cloneProposal(proposal) };
  }

  async dispatchL1({
    id,
    expectedRevision,
    projectId,
    workerBotId = null,
    supervisorBotId = null,
    goal = '',
    acceptanceCriteria = '',
    humanConfirmed = false,
  } = {}) {
    this.#assertOpen();
    if (humanConfirmed !== true) {
      throw coded('PROPOSAL_CONFIRMATION_REQUIRED', '派发 L1 隔离执行需要显式人工确认。');
    }
    const proposal = this.#findByIdOrExternal(id);
    if (!proposal) throw coded('PROPOSAL_NOT_FOUND', '找不到对应的外部提案。');
    if (CLOSED_STATUSES.has(proposal.status)) {
      throw coded('PROPOSAL_CLOSED', '该提案已结单，不可再次派发。');
    }
    if (proposal.status === 'dispatching') {
      throw coded('PROPOSAL_BUSY', '该提案当前正在隔离工作树中执行，请勿重复派发。');
    }
    if (expectedRevision !== undefined && expectedRevision !== null && proposal.revision !== expectedRevision) {
      throw coded('PROPOSAL_STALE', '提案状态已更新，请刷新后重试。');
    }
    const resolvedProjectId = typeof projectId === 'string' && projectId.trim()
      ? projectId.trim() : proposal.projectId;
    if (!resolvedProjectId || !SAFE_ID_RE.test(resolvedProjectId)) {
      throw coded('PROPOSAL_PROJECT_REQUIRED', '请先选择要绑定执行的目标工程（Project）。');
    }
    if (this.getWorkspace) {
      try {
        const ws = await this.getWorkspace();
        if (ws?.repository?.listEntities) {
          const validProj = ws.repository
            .listEntities({ spaceId: 'personal', type: 'Project' })
            .find(p => p && p.id === resolvedProjectId && !p.archivedAt && !p.deletedAt);
          if (!validProj) {
            throw coded('PROPOSAL_PROJECT_NOT_FOUND', `目标工程 ${resolvedProjectId} 不存在或已归档。`);
          }
        }
      } catch (err) {
        if (err?.code === 'PROPOSAL_PROJECT_NOT_FOUND') throw err;
      }
    }

    const desktop = this.getWatchDesktop ? this.getWatchDesktop() : null;
    if (!desktop || typeof desktop.personalL1Dispatch !== 'function') {
      throw coded('PROPOSAL_L1_UNAVAILABLE', 'Bot Studio 个人 L1 隔离执行引擎不可用。', {
        remediationOptions: defaultRemediation('PROPOSAL_L1_UNAVAILABLE'),
      });
    }

    return this.#withProposalLock(proposal.id, async () => {

    const cleanGoal = sanitizeText(goal, 1000) || `落实外部意见：${proposal.title}`;
    const cleanCriteria = sanitizeText(acceptanceCriteria, 1000) ||
      (proposal.allowedPaths.length
        ? `仅在允许目录 (${proposal.allowedPaths.join(', ')}) 内调整并通过核验，人工确认后采纳`
        : '在隔离 worktree 内完成调整、不触及敏感受限文件并经人工 L1 确认');

    const promptLines = [
      `来自 ${proposal.source} 的外部界面/体验优化提案：${proposal.title}`,
      `反馈人：${proposal.reporterName}（${proposal.channel === 'user' ? '用户意见' : '公司同事'}）`,
      `应用标识：${proposal.appId}`,
      proposal.routePath || proposal.pageUrl ? `页面位置：${proposal.routePath || proposal.pageUrl} (${proposal.viewport || '-'})` : null,
      proposal.allowedPaths.length ? `允许改动路径约束：${proposal.allowedPaths.join(', ')}` : null,
      '',
      '具体意见内容：',
      proposal.description,
      '',
      `验收要求：${cleanCriteria}`,
    ].filter(line => line !== null).join('\n');

    const startTs = this.now();
    proposal.status = 'dispatching';
    proposal.projectId = resolvedProjectId;
    proposal.workerBotId = workerBotId || null;
    proposal.supervisorBotId = supervisorBotId || null;
    proposal.errorCode = null;
    proposal.errorMessage = null;
    proposal.remediationOptions = null;
    proposal.revision += 1;
    proposal.updatedAt = startTs;
    proposal.events.push({
      ts: startTs,
      type: 'dispatch_l1',
      actor: 'desktop-owner',
      message: `派发到工程 ${resolvedProjectId}（L1 隔离 worktree${workerBotId ? ` · Bot: ${workerBotId}` : ''}）`,
    });
    this.#persist();
    this.#emitChanged({ action: 'dispatching', id: proposal.id });

    try {
      const result = await desktop.personalL1Dispatch({
        spaceId: 'personal',
        projectId: resolvedProjectId,
        ...(workerBotId ? { workerBotId } : {}),
        reviewerBotId: supervisorBotId || 'jarvis',
        goal: cleanGoal,
        acceptanceCriteria: cleanCriteria,
        prompt: promptLines,
        requestedAutonomyLevel: 'L1',
      });

      const doneTs = this.now();
      const lease = result?.lease || null;
      const run = result?.run || null;
      proposal.leaseId = lease?.id || result?.receipt?.leaseId || proposal.leaseId;
      proposal.runId = run?.id || result?.receipt?.runId || proposal.runId;
      proposal.worktreeBranch = lease?.branch || result?.receipt?.branch || proposal.worktreeBranch;
      if (lease?.worktreeDisplayPath || lease?.worktreePath) {
        proposal.worktreeDisplayPath = lease.worktreeDisplayPath || lease.worktreePath;
      }
      if (result?.reviewerReceipt) proposal.reviewSummary = result.reviewerReceipt;
      if (result?.verifierReceipt) proposal.verifierReceipt = result.verifierReceipt;
      const touched = result?.verifierReceipt?.diffStats?.changedFiles;
      if (Array.isArray(touched)) proposal.changedFiles = touched.slice(0, 64);
      if (typeof result?.verifierReceipt?.logSummary === 'string') {
        proposal.diffSummary = sanitizeText(result.verifierReceipt.logSummary, 1200);
      }

      if (result?.ok === true) {
        if (lease?.status === 'settled' || result?.status === 'awaiting_review') {
          proposal.status = 'awaiting_acceptance';
          proposal.events.push({
            ts: doneTs,
            type: 'l1_ready',
            actor: workerBotId || 'worker',
            message: `隔离工作树改动完成（分支 ${proposal.worktreeBranch || '-'}），等待开发者人工 L1 采纳`,
          });
        } else if (result?.status === 'admitted') {
          proposal.status = 'dispatching';
        } else {
          proposal.status = 'needs_user';
        }
      } else if (result?.outcomeUnknown === true || result?.status === 'quarantined') {
        proposal.status = 'unknown';
        proposal.errorCode = result?.error?.code || 'L1_OUTCOME_UNKNOWN';
        proposal.errorMessage = sanitizeText(result?.error?.message || '隔离执行中断，工作树现场已保留，请先核查。', 500);
        proposal.remediationOptions = Array.isArray(result?.remediationOptions) && result.remediationOptions.length
          ? result.remediationOptions : defaultRemediation(proposal.errorCode);
        proposal.events.push({
          ts: doneTs,
          type: 'l1_unknown',
          actor: 'system',
          message: proposal.errorMessage,
        });
      } else {
        proposal.status = 'failed';
        proposal.errorCode = result?.error?.code || 'PROPOSAL_DISPATCH_FAILED';
        proposal.errorMessage = sanitizeText(result?.error?.message || 'L1 隔离执行未完成。', 500);
        proposal.remediationOptions = Array.isArray(result?.remediationOptions) && result.remediationOptions.length
          ? result.remediationOptions : defaultRemediation(proposal.errorCode);
      }

      proposal.revision += 1;
      proposal.updatedAt = doneTs;
      this.#persist();
      this.#emitChanged({ action: 'dispatch_settled', id: proposal.id, status: proposal.status });
      return { ok: true, proposal: cloneProposal(proposal) };
    } catch (error) {
      const failTs = this.now();
      const code = error?.code || 'PROPOSAL_DISPATCH_FAILED';
      const isUnknown = error?.outcomeUnknown === true;
      proposal.status = isUnknown ? 'unknown' : 'failed';
      proposal.errorCode = code;
      proposal.errorMessage = sanitizeText(error?.message || 'L1 隔离执行失败', 500);
      proposal.remediationOptions = Array.isArray(error?.remediationOptions) && error.remediationOptions.length
        ? error.remediationOptions : defaultRemediation(code);
      proposal.revision += 1;
      proposal.updatedAt = failTs;
      proposal.events.push({
        ts: failTs,
        type: 'l1_failed',
        actor: 'system',
        message: `${code}: ${proposal.errorMessage}`,
      });
      this.#persist();
      this.#emitChanged({ action: 'dispatch_failed', id: proposal.id, code });
      throw coded(code, proposal.errorMessage, { remediationOptions: proposal.remediationOptions, proposal: cloneProposal(proposal) });
    }
    });
  }

  async accept({
    id,
    expectedRevision,
    action = 'commit_bot_branch',
    commitMessage = '',
    note = '',
    cleanupWorktree = false,
    humanConfirmed = false,
  } = {}) {
    this.#assertOpen();
    if (humanConfirmed !== true) {
      throw coded('PROPOSAL_CONFIRMATION_REQUIRED', '采纳外部提案需要开发者显式人工确认。');
    }
    const proposal = this.#findByIdOrExternal(id);
    if (!proposal) throw coded('PROPOSAL_NOT_FOUND', '找不到对应的外部提案。');
    if (proposal.status === 'rejected') {
      throw coded('PROPOSAL_CLOSED', '该提案已驳回，不可采纳。');
    }
    if (proposal.status === 'accepted') {
      return { ok: true, duplicate: true, proposal: cloneProposal(proposal) };
    }
    if (expectedRevision !== undefined && expectedRevision !== null && proposal.revision !== expectedRevision) {
      throw coded('PROPOSAL_STALE', '提案状态已变化，请刷新后再确认采纳。');
    }

    return this.#withProposalLock(proposal.id, async () => {
      if (proposal.status === 'rejected') {
        throw coded('PROPOSAL_CLOSED', '该提案已驳回，不可采纳。');
      }
      if (proposal.status === 'accepted') {
        return { ok: true, duplicate: true, proposal: cloneProposal(proposal) };
      }
      if (expectedRevision !== undefined && expectedRevision !== null && proposal.revision !== expectedRevision) {
        throw coded('PROPOSAL_STALE', '提案状态已变化，请刷新后再确认采纳。');
      }

      if (proposal.leaseId && this.getWatchDesktop) {
        const desktop = this.getWatchDesktop();
        if (typeof desktop?.personalL1Accept === 'function') {
          let liveLease = null;
          if (typeof desktop.personalL1Status === 'function') {
            const st = await desktop.personalL1Status({
              spaceId: 'personal',
              ...(proposal.projectId ? { projectId: proposal.projectId } : {}),
              leaseId: proposal.leaseId,
            });
            liveLease = (st?.leases || []).find(l => l.id === proposal.leaseId) || null;
          }
          const safeAction = ['continue_local', 'commit_bot_branch'].includes(action) ? action : 'commit_bot_branch';
          const acceptRes = await desktop.personalL1Accept({
            spaceId: 'personal',
            ...(proposal.projectId ? { projectId: proposal.projectId } : {}),
            leaseId: proposal.leaseId,
            action: safeAction,
            humanConfirmed: true,
            requestedAutonomyLevel: 'L1',
            ...(Number.isSafeInteger(liveLease?.revision) ? { expectedRevision: liveLease.revision } : {}),
            ...(Number.isSafeInteger(liveLease?.controlEpoch) ? { expectedControlEpoch: liveLease.controlEpoch } : {}),
            cleanupWorktree: Boolean(cleanupWorktree),
            ...(commitMessage ? { commitMessage: sanitizeText(commitMessage, 400) } : {}),
          });
          if (acceptRes?.commitSha) proposal.commitSha = acceptRes.commitSha;
        }
      }

      const ts = this.now();
      proposal.status = 'accepted';
      proposal.decidedBy = 'desktop-owner';
      proposal.decidedAt = ts;
      proposal.decisionNote = sanitizeText(note || commitMessage || '开发者已确认采纳', 500);
      proposal.revision += 1;
      proposal.updatedAt = ts;
      proposal.events.push({
        ts,
        type: 'accepted',
        actor: 'desktop-owner',
        message: `人工确认采纳${proposal.commitSha ? ` (commit ${proposal.commitSha.slice(0, 8)})` : ''}：${proposal.decisionNote}`,
      });
      this.#persist();
      this.#emitChanged({ action: 'accepted', id: proposal.id });
      return { ok: true, proposal: cloneProposal(proposal) };
    });
  }

  async reject({
    id,
    expectedRevision,
    reason = '开发者暂不采纳',
    discardWorktree = true,
    humanConfirmed = false,
  } = {}) {
    this.#assertOpen();
    if (humanConfirmed !== true) {
      throw coded('PROPOSAL_CONFIRMATION_REQUIRED', '驳回外部提案需要显式人工确认。');
    }
    const proposal = this.#findByIdOrExternal(id);
    if (!proposal) throw coded('PROPOSAL_NOT_FOUND', '找不到对应的外部提案。');
    if (proposal.status === 'accepted') {
      throw coded('PROPOSAL_CLOSED', '该提案已采纳归档，无法直接驳回。');
    }
    if (proposal.status === 'rejected') {
      return { ok: true, duplicate: true, proposal: cloneProposal(proposal) };
    }
    if (expectedRevision !== undefined && expectedRevision !== null && proposal.revision !== expectedRevision) {
      throw coded('PROPOSAL_STALE', '提案状态已变化，请刷新后再确认驳回。');
    }

    return this.#withProposalLock(proposal.id, async () => {
      if (proposal.status === 'accepted') {
        throw coded('PROPOSAL_CLOSED', '该提案已采纳归档，无法直接驳回。');
      }
      if (proposal.status === 'rejected') {
        return { ok: true, duplicate: true, proposal: cloneProposal(proposal) };
      }
      if (expectedRevision !== undefined && expectedRevision !== null && proposal.revision !== expectedRevision) {
        throw coded('PROPOSAL_STALE', '提案状态已变化，请刷新后再确认驳回。');
      }

      const cleanReason = sanitizeText(reason || '开发者暂不采纳', 400) || '开发者暂不采纳';
      if (discardWorktree && proposal.leaseId && this.getWatchDesktop) {
        const desktop = this.getWatchDesktop();
        if (typeof desktop?.personalL1Discard === 'function') {
          try {
            let liveLease = null;
            if (typeof desktop.personalL1Status === 'function') {
              const st = await desktop.personalL1Status({
                spaceId: 'personal',
                ...(proposal.projectId ? { projectId: proposal.projectId } : {}),
                leaseId: proposal.leaseId,
              });
              liveLease = (st?.leases || []).find(l => l.id === proposal.leaseId) || null;
            }
            if (liveLease?.resolutionReason && String(liveLease.resolutionReason).startsWith('accepted:')) {
              throw coded('PROPOSAL_ALREADY_ACCEPTED', '关联工作树租约已被人工采纳，不能驳回覆盖。');
            }
            if (!liveLease || liveLease.status !== 'released') {
              await desktop.personalL1Discard({
                spaceId: 'personal',
                ...(proposal.projectId ? { projectId: proposal.projectId } : {}),
                leaseId: proposal.leaseId,
                humanConfirmed: true,
                requestedAutonomyLevel: 'L1',
                ...(Number.isSafeInteger(liveLease?.revision) ? { expectedRevision: liveLease.revision } : {}),
                ...(Number.isSafeInteger(liveLease?.controlEpoch) ? { expectedControlEpoch: liveLease.controlEpoch } : {}),
                reason: cleanReason,
              });
            }
          } catch (err) {
            if (err?.code === 'PROPOSAL_ALREADY_ACCEPTED') throw err;
            // Allow rejecting proposal only when lease is genuinely missing or already discarded
            if (err?.code && !['WT_LEASE_NOT_FOUND', 'WT_ALREADY_RELEASED'].includes(err.code)) {
              throw coded(err.code, err.message || '清理隔离工作树失败', {
                remediationOptions: err.remediationOptions || defaultRemediation(err.code),
              });
            }
          }
        }
      }

      const ts = this.now();
      proposal.status = 'rejected';
      proposal.decidedBy = 'desktop-owner';
      proposal.decidedAt = ts;
      proposal.decisionNote = cleanReason;
      proposal.revision += 1;
      proposal.updatedAt = ts;
      proposal.events.push({
        ts,
        type: 'rejected',
        actor: 'desktop-owner',
        message: `已驳回提案：${cleanReason}`,
      });
      this.#persist();
      this.#emitChanged({ action: 'rejected', id: proposal.id });
      return { ok: true, proposal: cloneProposal(proposal) };
    });
  }

  close() {
    this.closed = true;
  }
}

module.exports = {
  FeedbackProposalService,
  VALID_CHANNELS,
  VALID_CATEGORIES,
  VALID_STATUSES,
};
