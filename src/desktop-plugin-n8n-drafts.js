'use strict';

const { createHash } = require('node:crypto');
const { posix, win32 } = require('node:path');

const REPORT_SCHEMA = 'template-v1-report-data/1';
const HTML_TAG = /<!--[\s\S]*?(?:-->|$)|<([a-z][\w:-]*)\b((?:"[^"]*"|'[^']*'|[^'"<>])*)>/gi;
const HTML_ATTRIBUTE = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g;
const HTML_RAW_TEXT = /^(script|style|textarea|title|iframe|xmp|noembed|noframes|noscript)$/i;
const COPIED_NODE_FIELDS = [
  'id', 'name', 'type', 'typeVersion', 'position', 'parameters', 'disabled', 'notes',
  'notesInFlow', 'retryOnFail', 'maxTries', 'waitBetweenTries', 'alwaysOutputData',
  'executeOnce', 'continueOnFail', 'onError',
];
const COPIED_SETTINGS = [
  'executionOrder', 'executionTimeout', 'saveDataErrorExecution', 'saveDataSuccessExecution',
  'saveExecutionProgress', 'saveManualExecutions', 'timezone',
];

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function reportJSON(html) {
  let payload;
  const tags = new RegExp(HTML_TAG);
  let tag;
  while ((tag = tags.exec(html))) {
    const name = tag[1];
    if (!name || !HTML_RAW_TEXT.test(name)) continue;
    const openingEnd = tag.index + tag[0].length;
    const closingTag = new RegExp(`</${name}\\s*>`, 'gi');
    closingTag.lastIndex = openingEnd;
    const closing = closingTag.exec(html);
    if (!closing) break;
    tags.lastIndex = closingTag.lastIndex;

    if (name.toLowerCase() === 'script') {
      const attributes = new Map();
      for (const [, key, quoted, singleQuoted, unquoted] of tag[2].matchAll(HTML_ATTRIBUTE)) {
        const normalizedKey = key.toLowerCase();
        if (!attributes.has(normalizedKey)) {
          attributes.set(normalizedKey, quoted ?? singleQuoted ?? unquoted ?? '');
        }
      }
      if (attributes.get('id') === 'report-data' && attributes.get('type')?.toLowerCase() === 'application/json') {
        if (payload !== undefined) throw new Error('The Bot Studio HTML report contains multiple report-data blocks.');
        payload = html.slice(openingEnd, closing.index);
      }
    }
  }
  if (payload === undefined) throw new Error('The Bot Studio HTML report is missing its report-data JSON script.');
  return payload;
}

function canonicalProjectIdentity(row) {
  const folder = typeof row.folder === 'string' ? row.folder.trim() : '';
  if (posix.isAbsolute(folder)) return `path:${posix.normalize(folder).replace(/\/$/, '')}`;
  if (win32.isAbsolute(folder)) {
    return `path:${win32.normalize(folder).replace(/\\$/, '').replace(/^[A-Z]:/, drive => drive.toLowerCase())}`;
  }
  const id = cleanText(row.id, 512);
  return id ? `id:${id}` : '';
}

function readBotStudioReport(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('Select a Bot Studio report file.');
  const input = text.trim();
  const json = input.startsWith('<') ? reportJSON(input) : input;
  let report;
  try {
    report = JSON.parse(json);
  } catch {
    throw new Error('The Bot Studio report contains invalid JSON.');
  }
  if (report?.schema !== REPORT_SCHEMA || !Array.isArray(report.rows)) {
    throw new Error('Unsupported Bot Studio project discovery report.');
  }

  const generatedAt = cleanText(report.audit?.generatedAt ?? report.generatedAt, 100);
  const projectIds = new Set();
  const projects = report.rows.map((row, index) => {
    const identity = record(row) && canonicalProjectIdentity(row);
    const name = cleanText(row?.name, 200);
    if (!identity || !name || !Number.isSafeInteger(row.rank) || row.rank < 1) {
      throw new Error(`Invalid project at row ${index + 1} of the Bot Studio report.`);
    }
    const id = createHash('sha256').update(identity).digest('hex');
    if (projectIds.has(id)) throw new Error('The Bot Studio report contains duplicate project entries.');
    projectIds.add(id);
    return {
      id, name, rank: row.rank, tier: cleanText(row.tier, 100), evidence: cleanText(row.evidence, 600),
    };
  });
  return { generatedAt, projects };
}

function parseTemplateId(value) {
  const input = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  const urlId = /^https:\/\/n8n\.io\/workflows\/([1-9]\d*)(?:-[a-z0-9]+(?:-[a-z0-9]+)*)?\/?$/.exec(input)?.[1];
  const id = Number(urlId ?? (/^[1-9]\d*$/.test(input) ? input : NaN));
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('Enter a positive template ID or an official n8n workflow URL.');
  return id;
}

function noteValue(value, max) {
  // Encode expression delimiters as well as Markdown/HTML syntax. The note
  // renders the source text without turning it into instructions or a link.
  return cleanText(value, max).replace(/[&<>{}\x60*_[\]\\!|:~]/g, char => `&#${char.charCodeAt(0)};`);
}

function workflowName(value, fallback) {
  return (cleanText(value, 128) || cleanText(fallback, 128)).replace(/[{}]/g, char => char === '{' ? '｛' : '｝');
}

function starterNodeId(label) {
  const hash = createHash('sha256').update('bot-studio.n8n.draft-node:' + label).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function sourceNote(name, content, position, id = starterNodeId(name)) {
  return {
    id, name, type: 'n8n-nodes-base.stickyNote', typeVersion: 1, position,
    parameters: { content, width: 420, height: 280 },
  };
}

function buildProjectDraft({ name, project, generatedAt }) {
  const projectName = cleanText(project?.name, 200);
  if (!projectName || !Number.isSafeInteger(project.rank) || project.rank < 1) {
    throw new Error('Select a project from the Bot Studio report.');
  }
  const content = [
    '## Bot Studio project discovery',
    `- Project: ${noteValue(projectName, 160)}`,
    `- Report: ${noteValue(generatedAt, 100) || 'Undated'}`,
    `- Rank: ${project.rank}${project.tier ? ` · ${noteValue(project.tier, 100)}` : ''}`,
    `- Evidence: ${noteValue(project.evidence, 320) || 'None listed'}`,
    '',
    'Choose the next project step, then add and test the nodes it needs.',
  ].join('\n');
  return {
    name: workflowName(name, `Bot Studio · ${projectName}`),
    nodes: [
      { id: starterNodeId('Manual Trigger'), name: 'Manual Trigger', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
      sourceNote('Bot Studio source', content, [240, -40]),
    ],
    connections: {},
    settings: {},
  };
}

function pick(object, fields) {
  return Object.fromEntries(fields.filter(field => Object.hasOwn(object, field)).map(field => [field, object[field]]));
}

function copyWorkflowGraph({ name, workflow }) {
  if (!record(workflow) || !Array.isArray(workflow.nodes) || !record(workflow.connections)) {
    throw new Error('The selected n8n workflow has no valid graph.');
  }
  const usedNames = new Set();
  const nodes = workflow.nodes.map(node => {
    if (!record(node) || typeof node.name !== 'string' || !node.name || usedNames.has(node.name)
      || typeof node.type !== 'string' || !node.type || !Array.isArray(node.position)
      || node.position.length !== 2 || !node.position.every(Number.isFinite)) {
      throw new Error('The selected n8n workflow contains an invalid node.');
    }
    usedNames.add(node.name);
    return structuredClone(pick(node, COPIED_NODE_FIELDS));
  });
  return {
    name: workflowName(name, `Copy of ${cleanText(workflow.name, 120) || 'n8n workflow'}`),
    nodes,
    connections: structuredClone(workflow.connections),
    settings: record(workflow.settings) ? structuredClone(pick(workflow.settings, COPIED_SETTINGS)) : {},
  };
}

function buildWorkflowDraft({ name, workflow, source }) {
  const graph = copyWorkflowGraph({ name, workflow });
  const usedNames = new Set(graph.nodes.map(node => node.name));
  const usedIds = new Set(graph.nodes.map(node => node.id));
  const noteX = graph.nodes.reduce((x, node) => Math.max(x, node.position[0] + 440), 0);
  let sourceName = 'Bot Studio source';
  for (let suffix = 2; usedNames.has(sourceName); suffix += 1) sourceName = `Bot Studio source ${suffix}`;
  let noteId = starterNodeId(sourceName);
  for (let suffix = 2; usedIds.has(noteId); suffix += 1) noteId = starterNodeId(`${sourceName}:${suffix}`);
  graph.nodes.push(sourceNote(sourceName, [
    '## Bot Studio workflow import',
    `- Source: ${noteValue(source, 240) || 'n8n workflow'}`,
    `- Original: ${noteValue(workflow.name, 160) || 'Untitled'}`,
    '',
    'Review the imported steps and reconnect credentials before running or publishing.',
  ].join('\n'), [noteX, 0], noteId));
  return graph;
}

module.exports = { readBotStudioReport, buildProjectDraft, buildWorkflowDraft, copyWorkflowGraph, parseTemplateId };
