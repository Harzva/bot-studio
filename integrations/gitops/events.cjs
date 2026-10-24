'use strict';
const crypto = require('node:crypto');
const ACTIONS = Object.freeze({
  pull_request: ['opened','edited','synchronize','reopened','ready_for_review','converted_to_draft','closed'],
  pull_request_review: ['submitted','edited','dismissed'],
  issue_comment: ['created','edited'], pull_request_review_comment: ['created','edited'],
  workflow_run: ['completed'], release: ['published'],
});
const IGNORED_NAMES = new Set(['GitOps event relay','Wedding updates to Feishu']);
const IGNORED_PATHS = new Set(['.github/workflows/gitops-event-relay.yml','.github/workflows/wedding-feishu-notify.yml']);
class EventError extends Error { constructor(code, status = 400) { super(code); this.code = code; this.status = status; } }
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const clean = (value, length = 240) => Array.from((typeof value === 'string' ? value : '')
  .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
  .replace(/\s+/g, ' ').trim().replace(/@/g, '@\u200b').replace(/<at\b/gi, '<\u200bat')).slice(0,length).join('');
const integer = value => Number.isSafeInteger(value) && value > 0 ? value : null;
const sha = value => typeof value === 'string' && /^[a-f\d]{40,64}$/i.test(value) ? value : '';
function repositoriesSet(repositories) {
  if (!Array.isArray(repositories) || !repositories.length || repositories.length > 100 || repositories.some(r => typeof r !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r) || r.split('/').some(x => x === '.' || x === '..'))) throw new EventError('invalid_repository_allowlist');
  return new Set(repositories);
}
function repository(payload, repositories) {
  const value = typeof payload.repository === 'string' ? payload.repository : object(payload.repository).full_name;
  if (!repositories.has(value)) throw new EventError('repository_not_allowed',403);
  return value;
}
function deliveryKey(repository, deliveryId) {
  if (typeof deliveryId !== 'string' || !/^[A-Za-z0-9:._\/-]{1,200}$/.test(deliveryId)) throw new EventError('invalid_delivery_id');
  return 'gitops-' + crypto.createHash('sha256').update(repository + '\0' + deliveryId).digest('hex');
}
function safeUrl(value, repo, event) {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u0020\u007f\\]/.test(value)) throw new EventError('invalid_event_url');
  let url; try { url = new URL(value); } catch { throw new EventError('invalid_event_url'); }
  const root = '/' + repo;
  if (url.origin !== 'https://github.com' || url.username || url.password || url.search || !url.pathname.startsWith(root)) throw new EventError('invalid_event_url');
  const tail = url.pathname.slice(root.length);
  const valid = event === 'push' ? (tail === '' || tail === '/' || /^\/commit\/[a-f\d]{40,64}$/i.test(tail)) && !url.hash
    : event.startsWith('pull_request') || event === 'issue_comment' ? /^\/pull\/[1-9]\d*$/.test(tail) && (!url.hash || /^#(?:issuecomment-|pullrequestreview-|discussion_r)[1-9]\d*$/.test(url.hash))
    : event === 'workflow_run' ? /^\/actions\/runs\/[1-9]\d*$/.test(tail) && !url.hash
    : event === 'release' ? /^\/releases\/tag\/[^/]+$/.test(tail) && !url.hash
    : event === 'workflow_dispatch' ? (tail === '' || tail === '/') && !url.hash : false;
  if (!valid) throw new EventError('invalid_event_url');
  return url.href.replace(/\/$/, event === 'workflow_dispatch' || event === 'push' ? '' : '/');
}
function finalize(data, deliveryId, repositories) {
  const repo = repository(data, repositories);
  const event = data.event === 'pull_request_target' ? 'pull_request' : data.event;
  const action = data.action == null ? null : data.action;
  if (!['push','workflow_dispatch',...Object.keys(ACTIONS)].includes(event)) throw new EventError('unsupported_event',422);
  if (ACTIONS[event] && !ACTIONS[event].includes(action)) throw new EventError('unsupported_action',422);
  const title = clean(data.title);
  const url = safeUrl(data.url, repo, event);
  const actor = clean(data.actor,80), ref = clean(data.ref,200), commit = sha(data.sha), result = clean(data.result,80);
  const requestId = deliveryKey(repo, deliveryId);
  const text = ['OpenBot · gitops', repo, event + (action ? ' · ' + action : ''), title,
    actor ? '作者：' + actor : '', result ? '结果：' + result : '', ref ? '引用：' + ref : '', commit ? '提交：' + commit : '', url].filter(Boolean).join('\n');
  return {requestId, repository:repo, event, action, deliveryId, title, url, actor, ...(ref ? {ref} : {}), ...(commit ? {sha:commit} : {}), ...(integer(data.pr_number) ? {prNumber:data.pr_number} : {}), text};
}
function normalizeRelayEvent(payload, {repositories, deliveryId} = {}) {
  payload = object(payload);
  if(['repository','event','delivery_id','actor','title','url'].some(key=>typeof payload[key]!=='string'))throw new EventError('invalid_relay_schema');
  const repo = repository(payload,repositories);
  if (deliveryId && deliveryId !== payload.delivery_id) throw new EventError('delivery_id_mismatch');
  if (payload.event === 'workflow_run' && (IGNORED_NAMES.has(payload.title) || [...IGNORED_NAMES].some(n => typeof payload.title === 'string' && payload.title.startsWith(n + ' — ')))) return null;
  return finalize({...payload,repository:repo},payload.delivery_id,repositories);
}
function normalizeGithubEvent(payload, {event,deliveryId,repositories} = {}) {
  payload = object(payload);
  const repo = repository(payload,repositories), base = 'https://github.com/' + repo;
  event = event === 'pull_request_target' ? 'pull_request' : event;
  if(event==='ping'){deliveryKey(repo,deliveryId);return null;}
  const data = {repository:repo,event,action:payload.action,actor:object(payload.sender).login};
  if (event === 'push') {
    if (typeof payload.ref !== 'string' || !/^refs\/(heads|tags)\/.+/.test(payload.ref)) throw new EventError('invalid_push_ref');
    data.ref = payload.ref; data.sha = sha(payload.after);
    data.title = object(payload.head_commit).message || (payload.deleted ? '删除引用' : '推送引用');
    data.url = data.sha && !/^0+$/.test(data.sha) ? base + '/commit/' + data.sha : base;
  } else if (event === 'pull_request' || event === 'pull_request_review' || event === 'pull_request_review_comment' || event === 'issue_comment') {
    const pr = object(event === 'issue_comment' ? payload.issue : payload.pull_request);
    if (event === 'issue_comment' && !pr.pull_request) return null;
    const n = integer(pr.number) || integer(payload.number); if (!n) throw new EventError('missing_pull_request_number');
    data.pr_number=n; data.title=pr.title; data.url=base+'/pull/'+n;
    data.ref=object(pr.head).ref; data.sha=sha(object(pr.head).sha);
    if(event==='pull_request'&&payload.action==='closed')data.result=pr.merged===true?'merged':'closed without merge';
    if(event==='pull_request_review')data.result=object(payload.review).state;
  } else if (event === 'workflow_run') {
    const run=object(payload.workflow_run);
    if (IGNORED_NAMES.has(run.name) || IGNORED_PATHS.has(typeof run.path === 'string' ? run.path.split('@')[0] : '')) return null;
    const id=integer(run.id); if (!id) throw new EventError('missing_workflow_run_id');
    data.title=run.display_title || run.name; data.ref=run.head_branch; data.sha=sha(run.head_sha);
    data.url=base+'/actions/runs/'+id;
    data.result=run.conclusion;
  } else if (event === 'release') {
    const release=object(payload.release), tag=release.tag_name;
    if (typeof tag !== 'string' || !tag || tag.length>200 || /[\u0000-\u001f\u007f]/.test(tag)) throw new EventError('invalid_release_tag');
    data.title=release.name || tag; data.ref=tag; data.url=base+'/releases/tag/'+encodeURIComponent(tag);
  } else if (event === 'workflow_dispatch') {
    data.title='GitOps webhook 连通测试'; data.url=base;
  } else throw new EventError('unsupported_event',422);
  return finalize(data,deliveryId,repositories);
}
module.exports={EventError,repositoriesSet,deliveryKey,normalizeGithubEvent,normalizeRelayEvent};
