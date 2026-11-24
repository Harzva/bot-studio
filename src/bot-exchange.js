'use strict';

const { project, eligible } = require('./chat-handoffs');
const { taskExecution, taskEvent } = require('./executor-task-trace');
const { redactSecrets } = require('./secret-redactor');
const capText = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : '';
const safeCapText = (value, limit) => typeof value === 'string' ? capText(redactSecrets(value).text, limit) : '';
const time = value => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
// Read only explicit, retained handoffs for this exact pair. Never expose the
// composed prompt, memory, model configuration, attachments, paths or tool log.
function read(input = {}) {
  const groups = project(input), peerId = input.peerId;
  const allowed = new Set(groups.flatMap(group => group.items.filter(item => item.peerId === peerId).map(item => item.taskId)));
  const bots = Array.isArray(input.bots) ? input.bots : [];
  const source = bots.find(bot => bot && bot.id === input.botId);
  if (!source || !allowed.size) return { ok: false, code: 'BOT_EXCHANGE_NOT_FOUND' };
  const peer = bots.find(bot => bot && bot.id === peerId);
  const selected = new Map();
  for (const task of input.tasks || []) if (eligible(task,input.botId) && allowed.has(task.id) && (task.botId === peerId || task.delegatorBotId === peerId) && !selected.has(task.id)) selected.set(task.id, task);
  const ordered = [...selected.values()].sort((a,b) => time(b.createdAt)-time(a.createdAt) || a.id.localeCompare(b.id));
  const retained = ordered.slice(0, 50), items = [];
  const anchor = ordered.find(task => task.id === input.taskId);
  if (anchor && !retained.some(task => task.id === anchor.id)) retained[retained.length-1] = anchor;
  for (const task of retained) {
    const base = {taskId:task.id,status:task.status,resultPending:task.resultPending === true || !!task.resultError,
      execution:taskExecution(task),executionEvent:taskEvent(task)};
    const instruction = safeCapText(task.instruction, 6000);
    if (instruction) items.push({...base,id:'dispatch:'+task.id,fromBotId:task.delegatorBotId,toBotId:task.botId,
      kind:'dispatch',text:instruction,at:time(task.createdAt)});
    if (['done','failed','canceled','interrupted'].includes(task.status) && time(task.endedAt)) {
      const saved = task.status === 'done' && !base.resultPending && !['unknown','unmet'].includes(task.completionStatus);
      items.push({...base,id:'result:'+task.id,fromBotId:task.botId,toBotId:task.delegatorBotId,
        kind:saved ? 'result' : 'feedback',text:safeCapText(task.output,20000),at:time(task.endedAt),
        error:safeCapText(task.error,800),resultError:safeCapText(task.resultError,800)});
    }
  }
  const order = {dispatch:0,result:1,feedback:2};
  items.sort((a,b) => a.at-b.at || order[a.kind]-order[b.kind] || a.id.localeCompare(b.id));
  function summary(bot, id, name) {
    return {id,name:capText(bot && bot.name || name || id,120),deleted:!bot,
      avatar:capText(bot && bot.avatar,80),color:bot && /^#[0-9a-f]{6}$/i.test(bot.color) ? bot.color : '#8a8f98'};
  }
  const historicName = retained.find(task => task.botId === peerId || task.delegatorBotId === peerId);
  return {ok:true,sourceBot:summary(source,source.id),peerBot:summary(peer,peerId,
    historicName && (historicName.botId === peerId ? historicName.botName : historicName.delegatorBotName)),
    items,selectedTaskId:anchor ? anchor.id : '',taskCount:retained.length,omittedTasks:ordered.length-retained.length};
}
module.exports = {read};
