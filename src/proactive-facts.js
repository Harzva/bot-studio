'use strict';

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const fs = require('node:fs');
const { projectMetadata } = require('./desktop-plugin-contextstudio-broker');
const { redactSecrets } = require('./secret-redactor');

const runFile = promisify(execFile);
const PERSONAL = 'personal';
const MAX_SUGGESTIONS = 20;
const CHECK_PAGE_SIZE = 100;
const GITHUB_FIELDS = [
  'number', 'url', 'headRefOid', 'state', 'isDraft', 'mergeStateStatus',
  'reviewDecision', 'statusCheckRollup', 'latestReviews',
].join(',');
// gh retrieves composite fields. Project them before stdout so review bodies and
// check URLs never enter the desktop process or become prompt input.
const GITHUB_PROJECTION = [
  '{number,url,headRefOid,state,isDraft,mergeStateStatus,reviewDecision,',
  'statusCheckRollup: (.statusCheckRollup | if type == "array" then ',
  'map({__typename,context,name,workflowName,startedAt,completedAt,state,status,conclusion}) else null end),',
  'latestReviews: [.latestReviews[]? | {submittedAt,state}]}',
].join('');
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const GITHUB_REF = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})#([1-9][0-9]{0,9})$/;
const GIT_SHA = /^[a-f0-9]{40}$/i;
const CHECK_PENDING = new Set(['EXPECTED', 'PENDING', 'QUEUED', 'IN_PROGRESS', 'REQUESTED', 'WAITING']);
const CHECK_PASS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const CHECK_FAIL = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE']);
const PR_STATES = new Set(['open', 'closed', 'merged']);
const MERGE_STATES = new Set(['behind', 'blocked', 'clean', 'dirty', 'draft', 'has_hooks', 'unstable', 'unknown']);
const REVIEW_DECISIONS = new Set(['approved', 'changes_requested', 'review_required']);
const REVIEW_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED']);

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function parsePrRef(value) {
  const match = typeof value === 'string' && GITHUB_REF.exec(value.trim());
  const number = match ? Number(match[3]) : 0;
  if (!match || ['.', '..'].includes(match[2]) || number > 2147483647) {
    throw failure('PROACTIVE_PR_INVALID', '请使用 GitHub PR 引用 owner/repo#123。');
  }
  const repo = `${match[1]}/${match[2]}`.toLowerCase();
  return { repo, number, key: `${repo}#${number}` };
}

function verifiedPrRef(pr) {
  const ref = parsePrRef(pr?.key);
  if (pr.repo !== ref.repo || pr.number !== ref.number) {
    throw failure('PROACTIVE_PR_INVALID', 'GitHub PR 引用与查询范围不一致。');
  }
  return ref;
}

// Only an installed executable in a fixed user or package-manager location.
// An open project's PATH, aliases and CLI configuration must not choose a binary.
function installedGh(name, searchPath) {
  for (const dir of searchPath.split(path.delimiter)) {
    try {
      const candidate = fs.realpathSync(path.join(dir, name));
      const allowed = [dir, '/opt/homebrew/Cellar/gh', '/usr/local/Cellar/gh'];
      if (!allowed.some(base => candidate.startsWith(base + path.sep)) || path.basename(candidate) !== 'gh') continue;
      const stat = fs.lstatSync(candidate);
      if (!stat.isFile() || ![0, process.getuid()].includes(stat.uid) || stat.mode & 0o6022) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* No fallback to a project-provided CLI. */ }
  }
  return null;
}

async function readGithubPr(pr, { run = runFile, find = installedGh, env = process.env, signal } = {}) {
  const selected = verifiedPrRef(pr);
  const searchPath = [path.join(os.homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'].join(path.delimiter);
  const cli = find('gh', searchPath);
  if (!cli || !path.isAbsolute(cli)) {
    throw failure('PROACTIVE_GITHUB_UNAVAILABLE', '找不到本机 GitHub CLI。请检查 gh 安装和登录。');
  }
  let stdout;
  try {
    ({ stdout } = await run(cli, ['pr', 'view', String(selected.number), '--repo', `github.com/${selected.repo}`,
      '--json', GITHUB_FIELDS, '--jq', GITHUB_PROJECTION], {
      cwd: os.homedir(), encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
      shell: false, windowsHide: true, signal,
      env: { HOME: os.homedir(), PATH: '/usr/bin:/bin', LANG: env.LANG || 'en_US.UTF-8',
        GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1',
        GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', GH_DEBUG: '' },
    }));
  } catch (error) {
    if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw failure('PROACTIVE_GITHUB_RESULT_INVALID', 'GitHub 返回的数据超出读取上限。');
    }
    if (error?.killed) throw failure('PROACTIVE_GITHUB_TIMEOUT', '读取指定 GitHub PR 超时。');
    throw failure('PROACTIVE_GITHUB_READ_FAILED', '无法读取指定 GitHub PR。请检查本机 gh 登录与仓库权限。');
  }
  try {
    return JSON.parse(stdout);
  } catch (_) {
    throw failure('PROACTIVE_GITHUB_RESULT_INVALID', 'GitHub CLI 没有返回可核对的 PR 数据。');
  }
}

function enumValue(value, allowed, fallback) {
  const normalized = typeof value === 'string' ? value.toLowerCase() : '';
  return allowed.has(normalized) ? normalized : fallback;
}

function timestamp(value) {
  if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function checkStatus(check) {
  let result;
  if (check?.__typename === 'StatusContext') {
    result = check.state;
  } else if (check?.__typename === 'CheckRun') {
    result = check.status === 'COMPLETED' ? check.conclusion : check.status;
    if (check.status !== 'COMPLETED') return CHECK_PENDING.has(result) ? 'pending' : 'unknown';
  }
  if (CHECK_PASS.has(result)) return 'passed';
  if (CHECK_FAIL.has(result)) return 'failed';
  return CHECK_PENDING.has(result) ? 'pending' : 'unknown';
}

function readChecks(rows, head) {
  if (!Array.isArray(rows)) return { ci: 'unknown', ciComplete: false, ciRevision: digest(null), failedChecks: [] };
  if (rows.length > CHECK_PAGE_SIZE) {
    throw failure('PROACTIVE_GITHUB_RESULT_INVALID', 'GitHub 检查结果超过单页读取范围。');
  }
  const states = [];
  const entries = [];
  const failures = [];
  for (const row of rows) {
    // Older gh output has no per-check head. When an adapter supplies a head,
    // refuse to use evidence tied to a different commit.
    if (row?.headSha !== undefined &&
        (typeof row.headSha !== 'string' || !GIT_SHA.test(row.headSha) || row.headSha.toLowerCase() !== head)) {
      throw failure('PROACTIVE_GITHUB_RESULT_INVALID', 'GitHub 检查对应的提交与 PR 当前提交不一致。');
    }
    const state = checkStatus(row);
    states.push(state);
    const name = [row?.workflowName, row?.name, row?.context]
      .map(part => typeof part === 'string' ? part.slice(0, 256) : '').join('\n');
    const entry = digest([state, name, timestamp(row?.startedAt), timestamp(row?.completedAt)]);
    entries.push(entry);
    if (state === 'failed') failures.push(entry);
  }
  const hasFailure = states.includes('failed');
  const hasPending = states.includes('pending');
  // gh pr view returns one page. At the page boundary it does not expose the
  // presence of another page, so positive completion cannot be proved.
  const incomplete = rows.length === CHECK_PAGE_SIZE || states.includes('unknown');
  const ciComplete = rows.length > 0 && !incomplete && !hasPending;
  const ci = hasFailure ? 'failed' : hasPending ? 'pending' :
    incomplete ? 'unknown' : ciComplete ? 'passed' : 'none';
  return { ci, ciComplete, ciRevision: digest(entries.sort()), failedChecks: [...new Set(failures)].sort() };
}

function readReviewRevision(reviews) {
  if (!Array.isArray(reviews)) return digest([]);
  const records = reviews.slice(0, CHECK_PAGE_SIZE).flatMap(review => {
    const at = timestamp(review?.submittedAt);
    return at && REVIEW_STATES.has(review.state) ? [`${at}/${review.state}`] : [];
  });
  return digest(records.sort());
}

function normalizePrSnapshot(raw, expected) {
  const ref = verifiedPrRef(expected);
  const url = `https://github.com/${ref.repo}/pull/${ref.number}`;
  const state = enumValue(raw?.state, PR_STATES, null);
  if (raw?.number !== ref.number || typeof raw.url !== 'string' || raw.url.toLowerCase() !== url ||
      typeof raw.headRefOid !== 'string' || !GIT_SHA.test(raw.headRefOid) || /^0+$/.test(raw.headRefOid) || !state) {
    throw failure('PROACTIVE_GITHUB_RESULT_INVALID', 'GitHub 返回的仓库、PR 或提交与已授权范围不符。');
  }
  const head = raw.headRefOid.toLowerCase();
  const facts = {
    ...ref, url, head, state, isDraft: raw.isDraft === true,
    review: enumValue(raw.reviewDecision, REVIEW_DECISIONS, 'none'),
    mergeState: enumValue(raw.mergeStateStatus, MERGE_STATES, 'unknown'),
    ...readChecks(raw.statusCheckRollup, head),
    reviewRevision: readReviewRevision(raw.latestReviews),
  };
  return { ...facts, revision: digest(facts) };
}

function prEvents(previous, current) {
  if (!previous || !current || previous.key !== current.key || previous.revision === current.revision) return [];
  const events = [];
  const newHead = previous.head !== current.head;
  const previousFailures = new Set(previous.failedChecks || []);
  const newFailure = (current.failedChecks || []).some(fingerprint => !previousFailures.has(fingerprint));
  if (current.ci === 'failed' && (newHead || previous.ci !== 'failed' || newFailure)) events.push('ci-failed');
  if (current.ciComplete && (newHead || !previous.ciComplete || previous.ci !== current.ci)) {
    events.push('ci-finished');
  }
  if (previous.review !== current.review || previous.reviewRevision !== current.reviewRevision) events.push('review');
  if (current.state === 'merged' && previous.state !== 'merged') events.push('merged');
  if (current.state === 'closed' && previous.state !== 'closed') events.push('closed');
  if (current.mergeState === 'dirty' && previous.mergeState !== 'dirty') events.push('conflict');
  events.push('updated');
  return events;
}

function activeEntity(entity) {
  return entity && !entity.archivedAt && !entity.deletedAt;
}

function newestBy(entries, keyFor, orderFor) {
  const index = new Map();
  for (const entity of entries) {
    const key = keyFor(entity);
    if (!key) continue;
    const last = index.get(key);
    const order = last ? orderFor(entity) - orderFor(last) || entity.revision - last.revision || entity.id.localeCompare(last.id) : 1;
    if (order > 0) index.set(key, entity);
  }
  return index;
}

function taskPreview(value) {
  if (typeof value !== 'string') return '';
  return redactSecrets(value).text.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 120);
}

const PROJECT_REASONS = Object.freeze({
  unknown: '原执行的结果仍需核对。',
  waiting_input: '任务正在等待输入或确认。',
  awaiting_review: '任务已进入待验收状态，请查看现有输出和证据。',
  failed: '任务失败，可以查看原执行回执并决定下一步。',
});

function workspaceSuggestions(workspace, projectId, botId) {
  if (typeof projectId !== 'string' || !PROJECT_ID.test(projectId)) {
    throw failure('PROACTIVE_PROJECT_INVALID', '请选择有效的个人工程。');
  }
  workspace.selection(PERSONAL);
  const repository = workspace.repository;
  const project = repository.getEntity({ spaceId: PERSONAL, ref: { type: 'Project', id: projectId } });
  if (!activeEntity(project) || project.id !== projectId) {
    throw failure('PROACTIVE_PROJECT_UNAVAILABLE', '所选个人工程已归档或不可用。');
  }

  const scope = botId ? projectMetadata(workspace, { botId }, { projectId }) : null;
  const authorized = scope ? JSON.parse(scope.snapshot).entities : [];
  const allowed = (type, id) => !scope || authorized.some(row => row.type === type && row.id === id);
  const read = type => repository.listEntities({ spaceId: PERSONAL, type }).filter(activeEntity);
  const tasks = read('WorkTask').filter(task => allowed('WorkTask', task.id) && task.primaryProjectId === projectId && !task.asyncParent &&
    task.status !== 'completed' && task.status !== 'canceled');
  if (tasks.length === 0) return [];
  const taskIds = new Set(tasks.map(task => task.id));
  const runs = read('Run').filter(run => allowed('Run', run.id) && run.taskRef?.type === 'WorkTask' && taskIds.has(run.taskRef.id) &&
    (!run.projectRef || (run.projectRef.type === 'Project' && run.projectRef.id === projectId)));
  const latestRuns = newestBy(runs, run => run.taskRef.id,
    run => Date.parse(run.createdAt) || 0);
  const leases = newestBy(read('WorktreeLease').filter(lease => lease.projectId === projectId && taskIds.has(lease.taskId)),
    lease => lease.taskId, lease => lease.revision);
  return tasks.flatMap(task => {
    const run = latestRuns.get(task.id);
    const lease = leases.get(task.id);
    const unknown = run?.outcomeUnknown === true || run?.asyncAttempt?.error?.outcomeUnknown === true ||
      lease?.status === 'quarantined';
    const status = unknown ? 'unknown' : task.status;
    if (!Object.hasOwn(PROJECT_REASONS, status)) return [];
    const reason = PROJECT_REASONS[status];
    const evidence = {
      source: 'workspace', projectId, taskId: task.id, taskRevision: task.revision, status,
      updatedAt: timestamp(task.updatedAt),
      ...(run ? { runId: run.id, runRevision: run.revision } : {}),
      ...(lease?.status === 'quarantined' ? { leaseId: lease.id, leaseRevision: lease.revision } : {}),
    };
    const title = taskPreview(task.title) || '工程任务 ' + task.id;
    return [{ key: 'work-task:' + task.id, revision: digest(evidence), title, reason, evidence }];
  });
}

function githubSuggestions(pr) {
  if (pr.state !== 'open') return [];
  const reasons = [];
  if (pr.mergeState === 'dirty') reasons.push('GitHub 报告该 PR 有合并冲突。');
  if (pr.ci === 'failed') reasons.push('当前提交有未通过的 CI 检查。');
  if (pr.review === 'changes_requested') reasons.push('已有评审要求修改。');
  if (reasons.length === 0) return [];
  const { repo, number, head, url, state, ci, ciComplete, review, mergeState, revision } = pr;
  const evidence = { source: 'github', repo, number, head, url, state, ci, ciComplete, review, mergeState };
  return [{ key: 'github:' + pr.key, revision, title: '查看 GitHub PR ' + pr.key, reason: reasons.join(''), evidence }];
}

const ATTENTION_PRIORITY = Object.freeze({ unknown: 0, waiting_input: 1, failed: 2, awaiting_review: 3 });

function attentionPriority({ evidence }) {
  if (evidence.source === 'workspace') return ATTENTION_PRIORITY[evidence.status];
  if (evidence.mergeState === 'dirty') return 0;
  return evidence.ci === 'failed' ? 2 : 3;
}

function createProactiveFactReader({ getWorkspace, botId, signal, readPr = readGithubPr, assertOpen = () => {} } = {}) {
  return async function observe(rule) {
    assertOpen();
    const ref = rule.pr ? parsePrRef(rule.pr) : null;
    const pr = ref ? normalizePrSnapshot(await readPr(ref, { signal }), ref) : null;
    assertOpen();
    const workspace = rule.projectId ? await getWorkspace() : null;
    assertOpen();
    const suggestions = rule.projectId ? workspaceSuggestions(workspace, rule.projectId, botId) : [];
    if (pr) suggestions.push(...githubSuggestions(pr));
    suggestions.sort((a, b) => a.key.localeCompare(b.key, 'en'));
    return { suggestions: suggestions.slice(0, MAX_SUGGESTIONS), pr };
  };
}

module.exports = { createProactiveFactReader, normalizePrSnapshot, parsePrRef, prEvents, readGithubPr };
