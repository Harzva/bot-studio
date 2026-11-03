'use strict';

// Human collaboration lives under the existing authenticated team authority.
// These records never grant an Agent permission to run or speak for a person.
const TASK_ACTIONS = ['assignTask', 'acceptTask', 'submitTask', 'approveTask', 'cancelTask', 'handoffTask'];
const TASK_FIELDS = {
  assignTask: ['roomId', 'targetMemberId', 'title', 'description', 'operationId'],
  acceptTask: ['taskId', 'expectedRevision', 'operationId'],
  submitTask: ['taskId', 'expectedRevision', 'result', 'operationId'],
  approveTask: ['taskId', 'expectedRevision', 'operationId'],
  cancelTask: ['taskId', 'expectedRevision', 'operationId'],
  handoffTask: ['taskId', 'expectedRevision', 'targetMemberId', 'note', 'operationId']
};
const STATUSES = ['assigned', 'accepted', 'review', 'done', 'cancelled'];
const MAX_TASKS = 1000, MAX_HISTORY = 100;
const fail = (code, message) => { throw Object.assign(new Error(message), {code}); };
const clean = (value, max, optional = false) => {
  if (optional && value === undefined) return '';
  if (typeof value !== 'string' || value.length > max || (!optional && !value.trim())) fail('HT_INVALID_INPUT', '内容为空或超过长度限制');
  return value.trim();
};
function validateTasks(data) {
  if (data.collaborationVersion !== undefined && data.collaborationVersion !== 1) fail('HT_RECOVERY_REQUIRED', '团队协作资料版本不受支持');
  if (data.tasks === undefined) data.tasks = [];
  if (!Array.isArray(data.tasks) || data.tasks.length > MAX_TASKS || data.tasks.some(t => !t ||
    !STATUSES.includes(t.status) || !Number.isSafeInteger(t.revision) || t.revision < 1 ||
    !Array.isArray(t.audience) || !Array.isArray(t.history) || t.history.length > MAX_HISTORY ||
    !['id', 'roomId', 'teamId', 'createdBy', 'assigneeAccountId', 'assigneeMemberId', 'title'].every(k => typeof t[k] === 'string') ||
    !Number.isSafeInteger(t.seq))) fail('HT_RECOVERY_REQUIRED', '团队任务资料需要核查，请保留原文件');
}
function createHumanTeamCollaboration({getData, roomScope, canRead, publicState, messages, uid, clock}) {
  function scopeFor(task, state, accountId) {
    const scope = roomScope(state, task.roomId, accountId);
    if (!canRead(task, scope.participation)) fail('HT_FORBIDDEN', '任务不属于你可访问的协作范围');
    return scope;
  }
  function authorized(accountId, taskId) {
    const data = getData(), task = data.tasks.find(t => t.id === taskId);
    if (!task) fail('HT_NOT_FOUND', '任务不存在');
    scopeFor(task, data, accountId);
    return task;
  }
  function publicTask(task, data, summary = false) {
    const name = id => data.accounts.find(a => a.id === id)?.name || '成员';
    const {audience, seq, description, result, history, ...rest} = task;
    const base = {...rest, createdByName:name(task.createdBy),assigneeName:name(task.assigneeAccountId)};
    if(summary)return {...base,details:false};
    let handoffMemberIds=[];
    try{handoffMemberIds=roomScope(data,task.roomId,task.assigneeAccountId).audience.filter(a=>a.member.id!==task.assigneeMemberId&&canRead(task,a.slot)).map(a=>a.member.id);}catch{ /* The creator can still cancel after the assignee leaves. */ }
    return {...structuredClone({...rest,description,result}),details:true,handoffMemberIds, createdByName: name(task.createdBy), assigneeName: name(task.assigneeAccountId),
      history: task.history.map(h => ({...h, actorName: name(h.actorId), ...(h.targetAccountId ? {targetName: name(h.targetAccountId)} : {})}))};
  }
  function inbox(me) {
    const data = getData(), state = publicState(me), rooms = [], recent = [], visible = [];
    for (const room of state.rooms) {
      const scope = roomScope(data, room.id, me.id);
      const snapshot = messages(me, {roomId: room.id});
      rooms.push({id: room.id, teamId: room.teamId, name: room.name, members: snapshot.members.map(m => ({
        id: m.id, accountId: m.accountId, presence: m.presence, mode: m.mode
      }))});
      for (const m of snapshot.messages.slice(-20)) {
        if (m.accountId === me.id) continue;
        recent.push({id: m.id, roomId: room.id, teamId: room.teamId, roomName: room.name,
          accountId: m.accountId, memberId: m.membershipId, actorName: m.actorName,
          actorType: m.actorType, text: m.text.slice(0, 240), ts: m.ts, seq: m.seq});
      }
      for (const task of data.tasks.filter(t => t.roomId === room.id && canRead(t, scope.participation))) visible.push(publicTask(task, data, true));
    }
    recent.sort((a, b) => b.seq - a.seq);
    visible.sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
    return {ok: true, revision: data.revision, account: {id: state.account.id, name: state.account.name},
      teams: state.teams.map(t => ({id: t.id, name: t.name})), members: state.members,
      rooms, messages: recent.slice(0, 60), messagesTruncated: recent.length > 60,
      tasks: visible, taskProtocol: 1};
  }
  function mutate(next, me, action, value) {
    let task, target, scope;
    const now = clock();
    if (action === 'assignTask') {
      if (next.tasks.length >= MAX_TASKS) fail('HT_LIMIT', '团队任务已达归档上限');
      scope = roomScope(next, value.roomId, me.id);
      target = scope.audience.find(a => a.member.id === value.targetMemberId);
      if (!target) fail('HT_FORBIDDEN', '接收人必须在当前群聊中');
      task = {id: uid('teamtask_'), roomId: scope.room.id, teamId: scope.team.id,
        title: clean(value.title, 160), description: clean(value.description, 4000, true),
        createdBy: me.id, assigneeMemberId: target.member.id, assigneeAccountId: target.member.accountId,
        status: 'assigned', revision: 1, result: '', createdAt: now, updatedAt: now,
        seq: ++next.sequence, audience: scope.audience.map(a => a.slot.id), history: []};
      next.collaborationVersion = 1; next.tasks.push(task);
    } else {
      task = next.tasks.find(t => t.id === value.taskId);
      if (!task) fail('HT_NOT_FOUND', '任务不存在');
      scope = scopeFor(task, next, me.id);
      if (value.expectedRevision !== task.revision) fail('HT_STALE_REVISION', '任务已更新，请刷新后重试');
      if (['done', 'cancelled'].includes(task.status)) fail('HT_TASK_CLOSED', '任务已结束');
      if (task.history.length >= MAX_HISTORY || action === 'handoffTask' && task.history.length >= MAX_HISTORY - 3) fail('HT_LIMIT', '此任务的操作记录已达上限');
      const owner = task.createdBy === me.id, assignee = task.assigneeAccountId === me.id && task.assigneeMemberId === scope.me.id;
      if (['cancelTask', 'approveTask'].includes(action) ? !owner : !assignee) fail('HT_FORBIDDEN', '当前账号不能执行此任务操作');
      if (action === 'acceptTask') {
        if (task.status !== 'assigned') fail('HT_TASK_CONFLICT', '只有待接收任务可以接收');
        task.status = 'accepted';
      } else if (action === 'submitTask') {
        if (task.status !== 'accepted') fail('HT_TASK_CONFLICT', '请先接收任务');
        task.result = clean(value.result, 4000); task.status = 'review';
      } else if (action === 'approveTask') {
        if (task.status !== 'review') fail('HT_TASK_CONFLICT', '任务尚未提交结果');
        task.status = 'done';
      } else if (action === 'cancelTask') task.status = 'cancelled';
      else if (action === 'handoffTask') {
        if (!['assigned', 'accepted'].includes(task.status)) fail('HT_TASK_CONFLICT', '待验收任务不能交接');
        clean(value.note, 2000);
        target = scope.audience.find(a => a.member.id === value.targetMemberId && canRead(task, a.slot));
        if (!target || target.member.id === task.assigneeMemberId) fail('HT_FORBIDDEN', '请选择仍在原任务范围内的其他同事');
        task.assigneeMemberId = target.member.id; task.assigneeAccountId = target.member.accountId; task.status = 'assigned';
      }
      task.revision++; task.updatedAt = now;
    }
    task.history.push({action, actorId: me.id, at: now, ...(target ? {targetAccountId: target.member.accountId} : {}),
      ...(action === 'handoffTask' ? {note: clean(value.note, 2000)} : {})});
    return {task: publicTask(task, next)};
  }
  return {inbox, authorized, mutate, detail(me, taskId) { return {ok:true,task:publicTask(authorized(me.id,taskId),getData())}; }};
}
module.exports = {TASK_ACTIONS, TASK_FIELDS, validateTasks, createHumanTeamCollaboration};
