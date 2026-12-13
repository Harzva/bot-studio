'use strict';

const { SaxesParser } = require('saxes');

const sheet = [
  'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
  'http://purl.oclc.org/ooxml/spreadsheetml/main'
];
const slides = [
  'http://schemas.openxmlformats.org/presentationml/2006/main',
  'http://purl.oclc.org/ooxml/presentationml/main'
];
const drawing = [
  'http://schemas.openxmlformats.org/drawingml/2006/main',
  'http://purl.oclc.org/ooxml/drawingml/main'
];
const officeRelationships = [
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships'
];
const packageRelationships = ['http://schemas.openxmlformats.org/package/2006/relationships'];
const workbookPath = 'xl/workbook.xml';
const presentationPath = 'ppt/presentation.xml';
const sheetPath = /^xl\/worksheets\/[A-Za-z0-9_.-]+\.xml$/;
const sharedPath = /^xl\/[A-Za-z0-9_.-]+\.xml$/;
const slidePath = /^ppt\/slides\/[A-Za-z0-9_.-]+\.xml$/;
const MAX_DEPTH = 128;
const MAX_NODES = 160000;
const MAX_SECTIONS = 80;
const MAX_SECTION_TEXT = 24000;
const MAX_FILE_TEXT = 240000;
const MAX_CELL_TEXT = 6000;
const MAX_ROW_WIDTH = 128;

function fail(code = 'parse-failed') {
  throw Object.assign(new Error(code), { code });
}

function isOfficePart(name, extension) {
  if (extension === 'xlsx') {
    return name === 'xl/_rels/workbook.xml.rels' || sharedPath.test(name) || sheetPath.test(name);
  }
  if (extension === 'pptx') {
    return name === presentationPath || name === 'ppt/_rels/presentation.xml.rels' || slidePath.test(name);
  }
  return false;
}

function is(tag, namespace, local) {
  return tag?.local === local && namespace.includes(tag.uri);
}

function attribute(tag, local, namespaces = ['']) {
  if (namespaces[0] === '') return tag.attributes[local]?.value;
  return Object.values(tag.attributes).find(value => value.local === local && namespaces.includes(value.uri))?.value;
}

function visitXml(parts, name, namespace, root, signal, handlers) {
  const bytes = parts.get(name);
  if (!bytes) fail();
  signal?.throwIfAborted();
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  let xml;
  try { xml = new TextDecoder(encoding, { fatal: true }).decode(bytes); }
  catch { fail('encoding'); }
  const parser = new SaxesParser({ xmlns: true });
  const stack = [];
  let nodes = 0;
  parser.on('doctype', () => fail());
  parser.on('error', () => fail());
  parser.on('opentag', tag => {
    if (++nodes > MAX_NODES || stack.length >= MAX_DEPTH) fail('parse-limit');
    if (nodes % 256 === 0) signal?.throwIfAborted();
    if (!stack.length && !is(tag, namespace, root)) fail();
    stack.push(tag);
    handlers.open?.(tag, stack);
  });
  parser.on('closetag', tag => {
    handlers.close?.(tag, stack);
    stack.pop();
  });
  for (const event of ['text', 'cdata']) {
    parser.on(event, text => handlers.text?.(text, stack));
  }
  parser.write(xml).close();
}

function orderedParts(parts, specification, signal, markLimited) {
  const { name, relations, directory, namespace, root, list, item, kind, pattern } = specification;
  const ids = [];
  visitXml(parts, name, namespace, root, signal, {
    open(tag, stack) {
      if (stack.length !== 3 || !is(stack[1], namespace, list) || !is(tag, namespace, item)) return;
      const id = attribute(tag, 'id', officeRelationships);
      if (!id) fail();
      ids.push({ id, name: attribute(tag, 'name') });
    }
  });
  if (!ids.length) return { documents: [] };

  const targets = new Map();
  let shared;
  visitXml(parts, relations, packageRelationships, 'Relationships', signal, {
    open(tag, stack) {
      if (stack.length !== 2 || !is(tag, packageRelationships, 'Relationship')) return;
      const id = attribute(tag, 'Id');
      const type = attribute(tag, 'Type');
      if (!id || targets.has(id)) fail();
      const mode = attribute(tag, 'TargetMode');
      const target = attribute(tag, 'Target');
      // OOXML references are resolved only within the selected package parts.
      const part = target?.startsWith('/') ? target.slice(1) : `${directory}/${target || ''}`;
      const local = mode === undefined || mode === 'Internal';
      const valid = local && !part.split('/').some(segment => segment === '.' || segment === '..');
      targets.set(id, { isDocument: officeRelationships.some(uri => type === `${uri}/${kind}`), part: valid && part });
      if (kind === 'worksheet' && officeRelationships.some(uri => type === `${uri}/sharedStrings`)) {
        if (shared || !valid || !sharedPath.test(part)) fail();
        shared = part;
      }
    }
  });

  const documents = [];
  const seen = new Set();
  for (const [index, { id, name: label }] of ids.entries()) {
    const target = targets.get(id);
    if (!target) fail();
    // Workbooks can include non-worksheet tabs such as chart sheets.
    if (!target.isDocument && kind === 'worksheet') { markLimited(); continue; }
    if (!target.isDocument || !target.part || !pattern.test(target.part) || seen.has(target.part)) fail();
    seen.add(target.part);
    documents.push({ path: target.part, label: kind === 'slide' ? `幻灯片 ${index + 1}` : `工作表 · ${label || index + 1}` });
  }
  return { documents, shared };
}

function appendBounded(value, text, max, markLimited) {
  const length = max - value.length;
  if (text.length <= length) return value + text;
  markLimited();
  const end = /^[\uDC00-\uDFFF]$/.test(text[length]) ? length - 1 : length;
  return end > 0 ? value + text.slice(0, end) : value;
}

function textWithinRichString(stack, depth) {
  if (!is(stack.at(-1), sheet, 't')) return false;
  return stack.length === depth + 1 || (stack.length === depth + 2 && is(stack[depth], sheet, 'r'));
}

function sharedStrings(parts, shared, signal, markLimited) {
  const values = [];
  if (!shared) return values;
  let value = null;
  visitXml(parts, shared, sheet, 'sst', signal, {
    open(tag, stack) {
      if (stack.length === 2 && is(tag, sheet, 'si')) value = '';
    },
    text(text, stack) {
      if (value !== null && textWithinRichString(stack, 2)) value = appendBounded(value, text, MAX_CELL_TEXT, markLimited);
    },
    close(tag, stack) {
      if (stack.length !== 2 || !is(tag, sheet, 'si')) return;
      values.push(value);
      value = null;
    }
  });
  return values;
}

function columnNumber(ref) {
  const letters = /^([A-Z]{1,3})[1-9]\d*$/.exec(ref || '')?.[1];
  if (!letters) return null;
  return [...letters].reduce((index, char) => index * 26 + char.charCodeAt(0) - 64, 0) - 1;
}

function cellText(cell, values) {
  if (cell.type === 'inlineStr') return cell.inline;
  const { raw } = cell;
  if (cell.type === 's') {
    if (!/^\d+$/.test(raw) || values[Number(raw)] === undefined) fail();
    return values[Number(raw)];
  }
  if (cell.type === 'b') return raw === '1' ? 'TRUE' : raw === '0' ? 'FALSE' : raw;
  return raw;
}

function readSheet(parts, name, values, signal, addLine, markLimited) {
  let row = null;
  let cell = null;
  visitXml(parts, name, sheet, 'worksheet', signal, {
    open(tag, stack) {
      if (stack.length === 3 && is(stack[1], sheet, 'sheetData') && is(tag, sheet, 'row')) row = [];
      if (row && stack.length === 4 && is(tag, sheet, 'c')) {
        cell = { column: columnNumber(attribute(tag, 'r')) ?? row.length, type: attribute(tag, 't'), raw: '', inline: '' };
      }
    },
    text(text, stack) {
      if (!cell || cell.column >= MAX_ROW_WIDTH) return;
      if (stack.length === 5 && is(stack[4], sheet, 'v')) {
        cell.raw = appendBounded(cell.raw, text, MAX_CELL_TEXT, markLimited);
      }
      if (is(stack[4], sheet, 'is') && textWithinRichString(stack, 5)) {
        cell.inline = appendBounded(cell.inline, text, MAX_CELL_TEXT, markLimited);
      }
    },
    close(tag, stack) {
      if (cell && stack.length === 4) {
        if (cell.column >= MAX_ROW_WIDTH) markLimited();
        else row[cell.column] = cellText(cell, values).replace(/[\t\n\r]+/g, ' ');
        cell = null;
      }
      if (row && stack.length === 3) {
        addLine(row.join('\t'));
        row = null;
      }
    }
  });
}

function readSlide(parts, name, signal, addLine, markLimited) {
  let paragraph = null;
  let tableRow = null;
  let tableCell = null;
  visitXml(parts, name, slides, 'sld', signal, {
    open(tag, stack) {
      const parent = stack.at(-2);
      if (is(tag, drawing, 'tr') && is(parent, drawing, 'tbl')) tableRow = [];
      if (tableRow && is(tag, drawing, 'tc') && is(parent, drawing, 'tr')) tableCell = [];
      if (is(tag, drawing, 'p') && (is(parent, slides, 'txBody') || (tableCell && is(parent, drawing, 'txBody')))) {
        paragraph = { value: '', depth: stack.length };
      }
      if (paragraph && stack.length === paragraph.depth + 1 && is(tag, drawing, 'br')) {
        paragraph.value = appendBounded(paragraph.value, '\n', MAX_CELL_TEXT, markLimited);
      }
    },
    text(text, stack) {
      if (!paragraph || stack.length !== paragraph.depth + 2 || !is(stack.at(-1), drawing, 't')) return;
      if (is(stack.at(-2), drawing, 'r') || is(stack.at(-2), drawing, 'fld')) {
        paragraph.value = appendBounded(paragraph.value, text, MAX_CELL_TEXT, markLimited);
      }
    },
    close(tag, stack) {
      if (paragraph && stack.length === paragraph.depth) {
        if (tableCell) tableCell.push(paragraph.value.replace(/\s+/g, ' ').trim());
        else addLine(paragraph.value);
        paragraph = null;
      }
      if (tableCell && is(tag, drawing, 'tc')) {
        tableRow.push(tableCell.filter(Boolean).join(' '));
        tableCell = null;
      }
      if (tableRow && is(tag, drawing, 'tr')) {
        addLine(tableRow.join('\t'));
        tableRow = null;
      }
    }
  });
}

function extractOfficeText(parts, extension, { signal } = {}) {
  let limited = false;
  const markLimited = () => { limited = true; };
  let ordered;
  if (extension === 'xlsx') {
    ordered = orderedParts(parts, { name: workbookPath, relations: 'xl/_rels/workbook.xml.rels', directory: 'xl',
      namespace: sheet, root: 'workbook', list: 'sheets', item: 'sheet', kind: 'worksheet', pattern: sheetPath }, signal, markLimited);
  } else if (extension === 'pptx') {
    ordered = orderedParts(parts, { name: presentationPath, relations: 'ppt/_rels/presentation.xml.rels', directory: 'ppt',
      namespace: slides, root: 'presentation', list: 'sldIdLst', item: 'sldId', kind: 'slide', pattern: slidePath }, signal, markLimited);
  } else fail('unsupported');

  const values = sharedStrings(parts, ordered.shared, signal, markLimited);
  const sections = [];
  let length = 0;
  for (const [index, document] of ordered.documents.entries()) {
    signal?.throwIfAborted();
    if (index >= MAX_SECTIONS || length >= MAX_FILE_TEXT) { markLimited(); break; }
    const max = Math.min(MAX_SECTION_TEXT, MAX_FILE_TEXT - length);
    let text = '';
    const addLine = line => {
      if (!line.trim()) return;
      text = appendBounded(text, (text ? '\n' : '') + line, max, markLimited);
    };
    if (extension === 'xlsx') readSheet(parts, document.path, values, signal, addLine, markLimited);
    else readSlide(parts, document.path, signal, addLine, markLimited);
    if (text.trim()) {
      sections.push({ label: document.label, text });
      length += text.length;
    }
  }
  return { sections, limited };
}

module.exports = { extractOfficeText, isOfficePart };
