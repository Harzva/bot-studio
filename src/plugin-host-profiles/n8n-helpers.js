'use strict';

const { constants, open } = require('node:fs/promises');
const { slugifySkill } = require('../bot-skill-registry');

const MARKET = 'https://n8n.io/workflows/';
const TEMPLATE_API = 'https://api.n8n.io/api/templates/workflows/';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_BYTES = 5 * 1024 * 1024;
const PAGE_SIZE = 100;
const EXECUTION_PAGES = 4;
const SKILL_MARKER = /^[\t ]*openbot-skill:[\t ]+(\S{1,96})[\t ]*$/;
const SUBWORKFLOW_NODE_TYPES = new Set([
  'n8n-nodes-base.executeWorkflow',
  '@n8n/n8n-nodes-langchain.toolWorkflow',
]);
const EXECUTION_STATUSES = new Set([
  'new', 'running', 'success', 'error', 'waiting', 'canceled', 'crashed',
]);
const TERMINAL_EXECUTION_STATUSES = new Set(['success', 'error', 'canceled', 'crashed']);

function laterExecution(saved, running) {
  if (!running || !saved) return running || saved || null;
  if (saved.id && saved.id === running.id) {
    return TERMINAL_EXECUTION_STATUSES.has(saved.status) ? saved : running;
  }
  if (/^\d+$/.test(saved.id) && /^\d+$/.test(running.id)) {
    return BigInt(running.id) > BigInt(saved.id) ? running : saved;
  }
  return Date.parse(running.startedAt) > Date.parse(saved.startedAt) ? running : saved;
}

function fail(message, code = 'N8N_WORKFLOWS') {
  throw Object.assign(new Error(message), { code });
}

function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
    fail('请检查' + label + '。', 'N8N_INPUT');
  }
  return value.trim();
}

function instanceUrl(value) {
  const input = text(value, '实例地址', 400);
  let url;
  try { url = new URL(input); } catch { fail('请输入完整的 n8n 实例地址。', 'N8N_INPUT'); }
  const localHttp = url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname);
  if ((url.protocol !== 'https:' && !localHttp) || url.username || url.password || url.search || url.hash) {
    fail('请输入 HTTPS 地址或本机 HTTP 地址。', 'N8N_INPUT');
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

function safeId(value, label = '工作流编号') {
  const id = text(value, label, 100);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) fail('无效的' + label + '。', 'N8N_INPUT');
  return id;
}

function summary(instance) {
  return { id: instance.id, label: instance.label, url: instance.url };
}

function workflowSummary(raw) {
  if (!raw || typeof raw.name !== 'string' || (typeof raw.active !== 'boolean' && !Object.hasOwn(raw, 'activeVersionId'))) {
    fail('n8n 返回了无效的工作流记录。', 'N8N_RESPONSE');
  }
  return {
    id: safeId(raw.id),
    name: raw.name.slice(0, 240),
    active: raw.active === true || raw.activeVersionId != null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt.slice(0, 40) : null,
  };
}

function graphLabel(value, max) {
  return typeof value === 'string'
    ? value.replace(/[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]+/gu, ' ').trim().slice(0, max)
    : '';
}

function readSubworkflowId(node) {
  if (!SUBWORKFLOW_NODE_TYPES.has(node.type) || !node.parameters) return '';
  const { source = 'database', workflowId } = node.parameters;
  if (source !== 'database') return '';
  const locator = workflowId?.__rl === true && (workflowId.mode === 'list' || workflowId.mode === 'id');
  const id = locator ? workflowId.value : workflowId;
  return typeof id === 'string' && id.length <= 100 && !/[^A-Za-z0-9_-]/.test(id) ? id : '';
}

function workflowSkillReferences(raw) {
  const { id, name, active } = workflowSummary(raw);
  if (id !== raw.id) fail('n8n 返回了无效的工作流编号。', 'N8N_RESPONSE');
  const hasGraph = Array.isArray(raw.nodes);
  const row = { id, name: graphLabel(name, 240), active, scan: hasGraph ? 'complete' : 'unavailable', references: [], subworkflows: [] };
  if (!hasGraph) return row;

  for (const node of raw.nodes) {
    if (!node || node.disabled === true) continue;
    const nodeName = graphLabel(node.name, 160);
    const declared = new Set();
    const notes = [node.notes];
    if (node.type === 'n8n-nodes-base.stickyNote') notes.push(node.parameters?.content);
    for (const note of notes) {
      if (typeof note !== 'string') continue;
      for (const line of note.split(/\r\n|[\r\n\u2028\u2029]/)) {
        const match = line.match(SKILL_MARKER);
        if (match && slugifySkill(match[1]) === match[1]) declared.add(match[1]);
      }
    }
    for (const slug of declared) row.references.push({ slug, nodeName, kind: 'declared' });

    const targetId = readSubworkflowId(node);
    if (targetId) row.subworkflows.push({ id: targetId, nodeName });
  }
  return row;
}

function connectionState(error) {
  if (error.code === 'N8N_NETWORK') return 'unreachable';
  if (error.code === 'N8N_AUTH') return 'auth';
  return 'error';
}

async function readBody(response) {
  if (Number(response.headers.get('content-length')) > MAX_BYTES) fail('n8n 响应超过大小限制。', 'N8N_RESPONSE');
  const reader = response.body?.getReader();
  if (!reader) fail('n8n 返回了空响应。', 'N8N_RESPONSE');
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BYTES) fail('n8n 响应超过大小限制。', 'N8N_RESPONSE');
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error.code === 'N8N_RESPONSE') throw error;
    fail('n8n 返回了无法读取的响应。', 'N8N_RESPONSE');
  }
}

async function readReportFile(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_BYTES) fail('请选择不超过 5 MB 的 Bot Studio 报告。', 'N8N_REPORT');
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
      fail('报告在读取时发生变化，请重新选择。', 'N8N_REPORT');
    }
    return bytes.subarray(0, offset).toString('utf8');
  } finally {
    await handle.close();
  }
}

module.exports = {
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
};
