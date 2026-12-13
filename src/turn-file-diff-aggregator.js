/**
 * Clean-room MIT cross-engine file diff aggregator for AG-UI `file_diff` snapshots.
 *
 * Aggregates sequential edits across Codex App Server, ACP, and fallback mutating tools
 * into normalized, net per-file diffs (preserving edit order, cancelling A -> B -> A
 * reverts, stripping failed calls, redacting secrets, and bounding payload size).
 */
'use strict';

const path = require('path');
const { parsePatch, createTwoFilesPatch, diffArrays, formatPatch } = require('diff');
const { redactText, stripBidiControls, isPlainRecord } = require('./protocol-sanitizer');

const MAX_DISPLAY_PATH_CHARS = 480;
const DEFAULT_MAX_FILES = 64;
const DEFAULT_MAX_DIFF_CHARS_PER_FILE = 12000;
const FAILED_STATUS_RE = /^(?:failed|error|declined|cancelled|canceled|aborted|rejected)$/i;
const MUTATING_TOOL_RE = /^(?:write_file|write_to_file|edit_file|edit|replace_file_content|multi_replace_file_content|apply_patch|patch_file|create_file|delete_file|remove_file|fs[/_]write_text_file|fs[/_]edit_file|notebook_edit)$/i;

function normalizeSlashes(value) {
  return String(value || '').replace(/\\/g, '/');
}

function stripOptionalGitPrefix(value) {
  const clean = normalizeSlashes(value).trim();
  if (clean === '/dev/null' || clean === 'dev/null') return '/dev/null';
  if (clean.startsWith('a/') || clean.startsWith('b/')) {
    return clean.slice(2);
  }
  return clean;
}

/**
 * Normalize a file path for safe AG-UI / inspector display.
 * Collapses slashes, strips control/bidi characters, and makes workspace-relative when under `cwd`.
 */
function normalizeDisplayPath(rawPath, cwd = '', options = {}) {
  const { stripGitPrefix = false } = isPlainRecord(options) ? options : {};
  let text = stripBidiControls(String(rawPath || '')).replace(/\0/g, '').trim();
  if (!text) return '';
  if (stripGitPrefix) {
    text = stripOptionalGitPrefix(text);
  } else {
    text = normalizeSlashes(text);
  }
  if (text === '/dev/null') return '';
  text = text.replace(/\/+/g, '/');
  while (text.startsWith('./')) {
    text = text.slice(2);
  }
  if (cwd && typeof cwd === 'string') {
    const cleanCwd = path.posix.normalize(normalizeSlashes(stripBidiControls(cwd)).replace(/\/+$/, ''));
    const normalizedPath = path.posix.normalize(text);
    if (cleanCwd && cleanCwd !== '.' && path.posix.isAbsolute(cleanCwd) && path.posix.isAbsolute(normalizedPath)) {
      const rel = path.posix.relative(cleanCwd, normalizedPath);
      if (rel && !rel.startsWith('..') && !path.posix.isAbsolute(rel)) {
        text = rel;
      } else if (normalizedPath === cleanCwd) {
        text = path.posix.basename(normalizedPath);
      } else {
        text = normalizedPath;
      }
    } else if (!path.posix.isAbsolute(normalizedPath)) {
      text = normalizedPath;
    }
  } else {
    text = path.posix.normalize(text);
  }
  while (text.startsWith('./')) {
    text = text.slice(2);
  }
  if (text === '.' || text === '..') return '';
  text = redactText(text);
  if (text.length > MAX_DISPLAY_PATH_CHARS) {
    text = `...${text.slice(-(MAX_DISPLAY_PATH_CHARS - 3))}`;
  }
  return text;
}

function splitLinesPreserveShape(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  if (!normalized) return [];
  const parts = normalized.split('\n');
  if (parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop();
  }
  return parts;
}

function parseSinglePatchSafe(rawPatch) {
  if (typeof rawPatch !== 'string' || !rawPatch.trim()) return [];
  try {
    return parsePatch(rawPatch);
  } catch {
    return [];
  }
}

function inferStatusFromParsedPatch(parsed, fallbackOldPath, fallbackNewPath) {
  const rawOld = normalizeSlashes(parsed?.oldFileName || '').trim();
  const rawNew = normalizeSlashes(parsed?.newFileName || '').trim();
  if (rawOld === '/dev/null' || rawOld === 'dev/null') return 'added';
  if (rawNew === '/dev/null' || rawNew === 'dev/null') return 'deleted';
  const hunks = Array.isArray(parsed?.hunks) ? parsed.hunks : [];
  if (hunks.length === 1 && hunks[0].oldStart === 0 && hunks[0].oldLines === 0 && hunks[0].newLines > 0 && !rawOld) {
    return 'added';
  }
  if (hunks.length === 1 && hunks[0].newStart === 0 && hunks[0].newLines === 0 && hunks[0].oldLines > 0 && !rawNew) {
    return 'deleted';
  }
  if (fallbackOldPath && fallbackNewPath && fallbackOldPath !== fallbackNewPath) {
    return 'renamed';
  }
  return 'modified';
}

function countHunkChanges(hunks) {
  let added = 0;
  let deleted = 0;
  for (const hunk of Array.isArray(hunks) ? hunks : []) {
    for (const line of Array.isArray(hunk?.lines) ? hunk.lines : []) {
      if (typeof line !== 'string') continue;
      if (line.startsWith('+') && !line.startsWith('+++')) added += 1;
      else if (line.startsWith('-') && !line.startsWith('---')) deleted += 1;
    }
  }
  return { added, deleted };
}

function formatCleanFilePatch(filePath, status, hunks) {
  if (!Array.isArray(hunks) || hunks.length === 0) return '';
  const oldFileName = status === 'added' ? '/dev/null' : `a/${filePath}`;
  const newFileName = status === 'deleted' ? '/dev/null' : `b/${filePath}`;
  const formatted = formatPatch({ oldFileName, newFileName, hunks });
  return formatted.replace(/^={10,}\r?\n/, '');
}

/**
 * Parse unified diff text into normalized file change descriptors.
 */
function parseUnifiedDiffFiles(diffText, options = {}) {
  const { cwd = '', fallbackPath = '' } = isPlainRecord(options) ? options : {};
  const parsedList = parseSinglePatchSafe(diffText);
  const results = [];
  for (const parsed of parsedList) {
    const hunks = Array.isArray(parsed?.hunks) ? parsed.hunks : [];
    if (hunks.length === 0) continue;
    const oldClean = parsed.oldFileName && parsed.oldFileName !== '/dev/null'
      ? normalizeDisplayPath(parsed.oldFileName, cwd, { stripGitPrefix: true })
      : '';
    const newClean = parsed.newFileName && parsed.newFileName !== '/dev/null'
      ? normalizeDisplayPath(parsed.newFileName, cwd, { stripGitPrefix: true })
      : '';
    const status = inferStatusFromParsedPatch(parsed, oldClean, newClean);
    const fallbackClean = fallbackPath ? normalizeDisplayPath(fallbackPath, cwd) : '';
    const displayPath = status === 'deleted'
      ? (oldClean || newClean || fallbackClean)
      : (newClean || oldClean || fallbackClean);
    if (!displayPath) continue;
    const { added, deleted } = countHunkChanges(hunks);
    const patch = formatCleanFilePatch(displayPath, status, hunks);
    results.push({
      path: displayPath,
      oldPath: oldClean || displayPath,
      status,
      added,
      deleted,
      patch,
    });
  }
  return results;
}

// --- Virtual line compositor helpers for clean sequential patch composition ---

function segmentsLineCount(segments) {
  let total = 0;
  for (const seg of segments) {
    total += seg.type === 'gap' ? seg.count : 1;
  }
  return total;
}

function appendGapToEnd(segments, startId, count) {
  if (count <= 0) return;
  const last = segments[segments.length - 1];
  if (last && last.type === 'gap' && last.startId + last.count === startId) {
    last.count += count;
    return;
  }
  segments.push({ type: 'gap', startId, count });
}

function ensureSegmentsUpTo(segments, minLen, origCounter) {
  const currentLen = segmentsLineCount(segments);
  if (currentLen >= minLen) return;
  const needed = minLen - currentLen;
  appendGapToEnd(segments, origCounter.next, needed);
  origCounter.next += needed;
}

function locateSegmentPosition(segments, targetLineIdx) {
  let offset = 0;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const len = seg.type === 'gap' ? seg.count : 1;
    if (targetLineIdx < offset + len) {
      return { segIndex: i, innerOffset: targetLineIdx - offset };
    }
    offset += len;
  }
  return { segIndex: segments.length, innerOffset: 0 };
}

function splitGapBoundaryAt(segments, lineIdx) {
  const pos = locateSegmentPosition(segments, lineIdx);
  if (pos.segIndex >= segments.length) return pos.segIndex;
  const seg = segments[pos.segIndex];
  if (seg.type !== 'gap' || pos.innerOffset === 0) return pos.segIndex;
  const before = { type: 'gap', startId: seg.startId, count: pos.innerOffset };
  const after = { type: 'gap', startId: seg.startId + pos.innerOffset, count: seg.count - pos.innerOffset };
  segments.splice(pos.segIndex, 1, before, after);
  return pos.segIndex + 1;
}

function materializeRange(segments, startLineIdx, count, origCounter) {
  ensureSegmentsUpTo(segments, startLineIdx + count, origCounter);
  splitGapBoundaryAt(segments, startLineIdx);
  splitGapBoundaryAt(segments, startLineIdx + count);
  const startPos = locateSegmentPosition(segments, startLineIdx);
  let cursor = startPos.segIndex;
  let remaining = count;
  while (remaining > 0 && cursor < segments.length) {
    const seg = segments[cursor];
    if (seg.type !== 'gap') {
      remaining -= 1;
      cursor += 1;
      continue;
    }
    const take = Math.min(seg.count, remaining);
    const expanded = [];
    for (let k = 0; k < take; k += 1) {
      expanded.push({ type: 'orig', id: seg.startId + k, known: false, text: null });
    }
    if (take < seg.count) {
      expanded.push({ type: 'gap', startId: seg.startId + take, count: seg.count - take });
    }
    segments.splice(cursor, 1, ...expanded);
    cursor += take;
    remaining -= take;
  }
  return startPos.segIndex;
}

function peekSegmentsAt(segments, startLineIdx, count) {
  const out = [];
  let offset = 0;
  for (let i = 0; i < segments.length && out.length < count; i += 1) {
    const seg = segments[i];
    const len = seg.type === 'gap' ? seg.count : 1;
    if (offset + len <= startLineIdx) {
      offset += len;
      continue;
    }
    const skip = Math.max(0, startLineIdx - offset);
    const take = Math.min(len - skip, count - out.length);
    for (let k = 0; k < take; k += 1) {
      out.push(seg);
    }
    offset += len;
  }
  return out;
}

function locateHunkStartLine(segments, hunk, lineDelta = 0) {
  const expectedOld = [];
  for (const raw of hunk.lines || []) {
    if (typeof raw !== 'string') continue;
    if (raw.startsWith(' ') || raw.startsWith('-')) {
      expectedOld.push(raw.slice(1));
    }
  }
  if (expectedOld.length === 0) {
    return hunk.oldStart <= 0 ? 0 : Math.max(0, hunk.oldStart + lineDelta);
  }
  const preferredIdx = Math.max(0, (hunk.oldStart || 1) + lineDelta - 1);
  const totalKnownLen = segmentsLineCount(segments);
  const matchesAt = (idx) => {
    if (idx < 0) return -1;
    const slice = peekSegmentsAt(segments, idx, expectedOld.length);
    let knownMatches = 0;
    for (let j = 0; j < expectedOld.length; j += 1) {
      const seg = slice[j];
      if (!seg || seg.type === 'gap' || (seg.type === 'orig' && !seg.known)) {
        continue;
      }
      if (seg.text !== expectedOld[j]) return -1;
      knownMatches += 1;
    }
    return knownMatches;
  };
  if (matchesAt(preferredIdx) >= 0) return preferredIdx;
  const maxSearch = Math.min(totalKnownLen, 200);
  for (let delta = 1; delta <= maxSearch; delta += 1) {
    if (preferredIdx + delta <= totalKnownLen && matchesAt(preferredIdx + delta) > 0) {
      return preferredIdx + delta;
    }
    if (preferredIdx - delta >= 0 && matchesAt(preferredIdx - delta) > 0) {
      return preferredIdx - delta;
    }
  }
  return preferredIdx;
}

function applyHunkToSegments(segments, hunk, baseTextById, origCounter, lineDelta = 0) {
  const startLineIdx = locateHunkStartLine(segments, hunk, lineDelta);
  const oldLinesToConsume = (hunk.lines || []).filter(
    (line) => typeof line === 'string' && (line.startsWith(' ') || line.startsWith('-'))
  ).length;
  const segStartIdx = materializeRange(segments, startLineIdx, oldLinesToConsume, origCounter);
  let cursor = segStartIdx;
  let oldCount = 0;
  let newCount = 0;

  for (const rawLine of hunk.lines || []) {
    if (typeof rawLine !== 'string' || rawLine.startsWith('\\')) continue;
    const op = rawLine[0];
    const text = rawLine.slice(1);
    if (op === ' ') {
      oldCount += 1;
      newCount += 1;
      const seg = segments[cursor];
      if (seg) {
        if (seg.type === 'orig' && !seg.known) {
          seg.known = true;
          seg.text = text;
          if (!baseTextById.has(seg.id)) baseTextById.set(seg.id, text);
        }
        cursor += 1;
      }
    } else if (op === '-') {
      oldCount += 1;
      const seg = segments[cursor];
      if (seg) {
        if (seg.type === 'orig') {
          if (!baseTextById.has(seg.id)) baseTextById.set(seg.id, text);
        }
        segments.splice(cursor, 1);
      }
    } else if (op === '+') {
      newCount += 1;
      segments.splice(cursor, 0, { type: 'added', text });
      cursor += 1;
    }
  }
  return newCount - oldCount;
}

function buildHunksFromRegions(segments, baseTextById, maxOrigId, { context = 3 } = {}) {
  const regions = [];
  let prevOrigId = 0;
  let regionBase = [];
  let regionCurr = [];
  let regionOldStart = 1;
  let regionNewStart = 1;
  let currNewOffset = 1;

  function flushRegion() {
    if (regionBase.length === 0 && regionCurr.length === 0) return;
    regions.push({
      oldStart: regionOldStart,
      newStart: regionNewStart,
      baseItems: regionBase,
      currItems: regionCurr,
    });
    regionBase = [];
    regionCurr = [];
  }

  for (const seg of segments) {
    if (seg.type === 'gap') {
      while (prevOrigId + 1 < seg.startId) {
        prevOrigId += 1;
        if (regionBase.length === 0 && regionCurr.length === 0) {
          regionOldStart = prevOrigId;
          regionNewStart = currNewOffset;
        }
        regionBase.push({ kind: 'orig', id: prevOrigId, text: baseTextById.get(prevOrigId) ?? '' });
      }
      flushRegion();
      prevOrigId = seg.startId + seg.count - 1;
      currNewOffset += seg.count;
      continue;
    }
    if (seg.type === 'orig') {
      while (prevOrigId + 1 < seg.id) {
        prevOrigId += 1;
        if (regionBase.length === 0 && regionCurr.length === 0) {
          regionOldStart = prevOrigId;
          regionNewStart = currNewOffset;
        }
        regionBase.push({ kind: 'orig', id: prevOrigId, text: baseTextById.get(prevOrigId) ?? '' });
      }
      prevOrigId = seg.id;
      if (regionBase.length === 0 && regionCurr.length === 0) {
        regionOldStart = seg.id;
        regionNewStart = currNewOffset;
      }
      const origText = baseTextById.has(seg.id) ? baseTextById.get(seg.id) : (seg.known ? seg.text : `\x00ORIG_${seg.id}`);
      const currText = seg.known ? seg.text : origText;
      regionBase.push({ kind: 'orig', id: seg.id, text: origText });
      regionCurr.push({ kind: 'orig', id: seg.id, text: currText, known: seg.known });
      currNewOffset += 1;
    } else if (seg.type === 'added') {
      if (regionBase.length === 0 && regionCurr.length === 0) {
        regionOldStart = prevOrigId + 1;
        regionNewStart = currNewOffset;
      }
      regionCurr.push({ kind: 'added', text: seg.text });
      currNewOffset += 1;
    }
  }
  while (prevOrigId < maxOrigId) {
    prevOrigId += 1;
    if (regionBase.length === 0 && regionCurr.length === 0) {
      regionOldStart = prevOrigId;
      regionNewStart = currNewOffset;
    }
    regionBase.push({ kind: 'orig', id: prevOrigId, text: baseTextById.get(prevOrigId) ?? '' });
  }
  flushRegion();

  const hunks = [];
  for (const region of regions) {
    const baseTexts = region.baseItems.map((it) => it.text);
    const currTexts = region.currItems.map((it) => it.text);
    const ops = diffArrays(baseTexts, currTexts);
    if (!ops.some((part) => part.added || part.removed)) continue;

    // Expand operations into tagged lines with coordinates relative to region start
    const linesWithKind = [];
    let oldPos = region.oldStart;
    let newPos = region.newStart;
    for (const part of ops) {
      for (const value of part.value) {
        if (part.removed) {
          linesWithKind.push({ op: '-', text: value, oldLine: oldPos, newLine: newPos });
          oldPos += 1;
        } else if (part.added) {
          linesWithKind.push({ op: '+', text: value, oldLine: oldPos, newLine: newPos });
          newPos += 1;
        } else {
          linesWithKind.push({ op: ' ', text: value, oldLine: oldPos, newLine: newPos });
          oldPos += 1;
          newPos += 1;
        }
      }
    }

    // Group changed indices separated by <= context * 2 context lines
    const changeIndices = [];
    for (let i = 0; i < linesWithKind.length; i += 1) {
      if (linesWithKind[i].op !== ' ') changeIndices.push(i);
    }
    if (changeIndices.length === 0) continue;

    const groups = [];
    let gStart = changeIndices[0];
    let gEnd = changeIndices[0];
    for (let k = 1; k < changeIndices.length; k += 1) {
      if (changeIndices[k] - gEnd - 1 <= context * 2) {
        gEnd = changeIndices[k];
      } else {
        groups.push([gStart, gEnd]);
        gStart = changeIndices[k];
        gEnd = changeIndices[k];
      }
    }
    groups.push([gStart, gEnd]);

    for (const [firstChange, lastChange] of groups) {
      let winStart = Math.max(0, firstChange - context);
      let winEnd = Math.min(linesWithKind.length - 1, lastChange + context);
      while (winStart < firstChange && linesWithKind[winStart].text.startsWith('\x00ORIG_')) {
        winStart += 1;
      }
      while (winEnd > lastChange && linesWithKind[winEnd].text.startsWith('\x00ORIG_')) {
        winEnd -= 1;
      }
      const slice = linesWithKind.slice(winStart, winEnd + 1);
      let hunkOldLines = 0;
      let hunkNewLines = 0;
      const hunkLines = [];
      for (const entry of slice) {
        hunkLines.push(`${entry.op}${entry.text}`);
        if (entry.op !== '+') hunkOldLines += 1;
        if (entry.op !== '-') hunkNewLines += 1;
      }
      const hOldStart = hunkOldLines === 0 ? Math.max(0, slice[0].oldLine - 1) : slice[0].oldLine;
      const hNewStart = hunkNewLines === 0 ? Math.max(0, slice[0].newLine - 1) : slice[0].newLine;
      hunks.push({
        oldStart: hOldStart,
        oldLines: hunkOldLines,
        newStart: hNewStart,
        newLines: hunkNewLines,
        lines: hunkLines,
      });
    }
  }
  return hunks;
}

/**
 * Compose an ordered array of unified diff patches for the SAME file into one net patch.
 * Preserves sequential causality and drops net-zero edits cleanly.
 */
function composeSequentialPatches(patches, options = {}) {
  const { path: rawFilePath = 'file', cwd = '' } = isPlainRecord(options) ? options : {};
  const displayPath = normalizeDisplayPath(rawFilePath, cwd, { stripGitPrefix: true }) || 'file';
  const parsedSteps = [];
  for (const entry of Array.isArray(patches) ? patches : []) {
    if (typeof entry === 'string') {
      const parsed = parseSinglePatchSafe(entry);
      for (const item of parsed) {
        if (Array.isArray(item?.hunks) && item.hunks.length > 0) {
          parsedSteps.push(item);
        }
      }
    } else if (isPlainRecord(entry) && Array.isArray(entry.hunks) && entry.hunks.length > 0) {
      parsedSteps.push(entry);
    }
  }
  if (parsedSteps.length === 0) {
    return { path: displayPath, status: 'modified', added: 0, deleted: 0, hunks: [], patch: '' };
  }

  let initialStatus = inferStatusFromParsedPatch(parsedSteps[0]);
  let finalDeleted = false;
  const segments = [];
  const baseTextById = new Map();
  const origCounter = { next: 1 };

  for (const step of parsedSteps) {
    const stepStatus = inferStatusFromParsedPatch(step);
    if (stepStatus === 'deleted') {
      finalDeleted = true;
    } else if (stepStatus === 'added') {
      finalDeleted = false;
    } else {
      finalDeleted = false;
    }
    let stepLineDelta = 0;
    for (const hunk of step.hunks || []) {
      stepLineDelta += applyHunkToSegments(segments, hunk, baseTextById, origCounter, stepLineDelta);
    }
  }

  const maxOrigId = origCounter.next - 1;
  const hunks = buildHunksFromRegions(segments, baseTextById, maxOrigId, { context: 3 });
  if (hunks.length === 0) {
    return { path: displayPath, status: 'modified', added: 0, deleted: 0, hunks: [], patch: '' };
  }

  let status = 'modified';
  if (initialStatus === 'added') {
    status = 'added';
    // Re-normalize hunk oldStart/oldLines=0 -> 0,0 when file did not exist in baseline
    for (const h of hunks) {
      if (h.oldLines === 0) h.oldStart = 0;
    }
  } else if (finalDeleted) {
    status = 'deleted';
    for (const h of hunks) {
      if (h.newLines === 0) h.newStart = 0;
    }
  }

  const { added, deleted } = countHunkChanges(hunks);
  const patch = formatCleanFilePatch(displayPath, status, hunks);
  return { path: displayPath, status, added, deleted, hunks, patch };
}

function capDiffText(diffText, maxChars) {
  const clean = redactText(String(diffText || ''));
  if (!maxChars || clean.length <= maxChars) {
    return { diff: clean, truncated: false };
  }
  const suffix = '\n... [diff truncated]';
  const cut = Math.max(0, maxChars - suffix.length);
  return { diff: `${clean.slice(0, cut)}${suffix}`, truncated: true };
}

/**
 * Normalize and summarize file change entries with secret redaction and bounded size.
 */
function summarizeTurnFileChanges(fileEntries, options = {}) {
  const {
    cwd = '',
    maxFiles = DEFAULT_MAX_FILES,
    maxDiffCharsPerFile = DEFAULT_MAX_DIFF_CHARS_PER_FILE,
  } = isPlainRecord(options) ? options : {};

  const files = [];
  let totalAdded = 0;
  let totalDeleted = 0;
  let anyTruncated = false;
  const list = Array.isArray(fileEntries) ? fileEntries : [];

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (files.length >= maxFiles) {
      anyTruncated = true;
      break;
    }
    const cleanPath = normalizeDisplayPath(item.path, cwd);
    if (!cleanPath) continue;
    const added = Math.max(0, Number(item.added) || 0);
    const deleted = Math.max(0, Number(item.deleted) || 0);
    const { diff, truncated } = capDiffText(item.diff ?? item.patch ?? '', maxDiffCharsPerFile);
    if (truncated) anyTruncated = true;
    const status = typeof item.status === 'string' && item.status ? item.status : 'modified';
    files.push({ path: cleanPath, status, added, deleted, diff, truncated });
    totalAdded += added;
    totalDeleted += deleted;
  }

  return {
    files,
    stats: {
      filesChanged: files.length,
      added: totalAdded,
      deleted: totalDeleted,
      truncated: anyTruncated,
    },
  };
}

function normalizeChangeKind(rawKind) {
  const k = String(rawKind || '').toLowerCase();
  if (k === 'add' || k === 'added' || k === 'create' || k === 'created') return 'added';
  if (k === 'delete' || k === 'deleted' || k === 'remove' || k === 'removed') return 'deleted';
  if (k === 'rename' || k === 'renamed' || k === 'move' || k === 'moved') return 'renamed';
  return 'modified';
}

function coerceEntryFromPatchOrTexts({ filePath, kind, patchText, oldText, newText, cwd }) {
  const cleanPath = normalizeDisplayPath(filePath, cwd, { stripGitPrefix: true });
  if (typeof patchText === 'string' && patchText.trim()) {
    const parsed = parseUnifiedDiffFiles(patchText, { cwd, fallbackPath: cleanPath });
    if (parsed.length > 0) return parsed;
  }
  if (!cleanPath) return [];
  if (typeof oldText === 'string' || typeof newText === 'string') {
    return [{
      path: cleanPath,
      kind: normalizeChangeKind(kind),
      oldText: oldText == null ? null : String(oldText),
      newText: newText == null ? null : String(newText),
    }];
  }
  return [];
}

/**
 * Extract normalized file changes from a Codex App Server notification or item.
 */
function extractCodexFileChanges(message, options = {}) {
  const { cwd = '' } = isPlainRecord(options) ? options : {};
  if (!isPlainRecord(message)) return { mode: 'none', failed: false, sourceId: '', changes: [] };

  const method = String(message.method || '');
  const params = isPlainRecord(message.params) ? message.params : message;
  const item = isPlainRecord(params.item) ? params.item : (params.type === 'fileChange' ? params : null);

  if (method === 'turn/diff/updated') {
    const diffText = params.diff ?? params.unifiedDiff ?? params.patch;
    let changes = [];
    if (typeof diffText === 'string') {
      changes = parseUnifiedDiffFiles(diffText, { cwd });
    } else if (Array.isArray(params.files || params.changes)) {
      for (const ch of (params.files || params.changes)) {
        if (!isPlainRecord(ch)) continue;
        changes.push(...coerceEntryFromPatchOrTexts({
          filePath: ch.path || ch.file || ch.newPath || ch.oldPath,
          kind: ch.kind || ch.type || ch.status,
          patchText: ch.diff ?? ch.unifiedDiff ?? ch.patch,
          oldText: ch.oldText ?? ch.before,
          newText: ch.newText ?? ch.after ?? ch.content,
          cwd,
        }));
      }
    }
    return { mode: 'snapshot', failed: false, sourceId: 'turn-diff', changes };
  }

  if (method === 'item/fileChange/patchUpdated' || (item && item.type === 'fileChange')) {
    const status = String(item?.status || params.status || '');
    const failed = FAILED_STATUS_RE.test(status) || Boolean(item?.error || params.error);
    const sourceId = String(item?.id || params.itemId || params.callId || 'fileChange');
    const changes = [];
    const rawDiff = params.diff ?? params.patch ?? params.unifiedDiff ?? item?.diff ?? item?.patch ?? item?.unifiedDiff;
    if (typeof rawDiff === 'string' && rawDiff.trim()) {
      changes.push(...parseUnifiedDiffFiles(rawDiff, { cwd, fallbackPath: params.path || item?.path || '' }));
    }
    const rawList = Array.isArray(params.changes)
      ? params.changes
      : (Array.isArray(item?.changes) ? item.changes : []);
    for (const ch of rawList) {
      if (!isPlainRecord(ch)) continue;
      changes.push(...coerceEntryFromPatchOrTexts({
        filePath: ch.path || ch.file || ch.targetPath,
        kind: ch.kind || ch.type || ch.action,
        patchText: ch.diff ?? ch.patch ?? ch.unifiedDiff,
        oldText: ch.oldText ?? ch.before,
        newText: ch.newText ?? ch.after ?? ch.content,
        cwd,
      }));
    }
    return { mode: 'incremental', failed, sourceId, changes };
  }

  return { mode: 'none', failed: false, sourceId: '', changes: [] };
}

/**
 * Extract ACP structured `diff` blocks from a `tool_call` or `tool_call_update` payload.
 */
function extractAcpDiffChanges(update, options = {}) {
  const { cwd = '' } = isPlainRecord(options) ? options : {};
  if (!isPlainRecord(update)) return { failed: false, sourceId: '', changes: [] };

  const status = String(update.status || '');
  const failed = FAILED_STATUS_RE.test(status);
  const sourceId = String(update.toolCallId || update.id || '');
  const changes = [];

  const blocks = Array.isArray(update.content)
    ? update.content
    : (isPlainRecord(update.content) ? [update.content] : []);
  for (const block of blocks) {
    if (!isPlainRecord(block)) continue;
    if (block.type === 'diff') {
      changes.push(...coerceEntryFromPatchOrTexts({
        filePath: block.path || block.filePath,
        kind: block.kind,
        patchText: block.patch ?? block.diff,
        oldText: block.oldText === undefined ? '' : block.oldText,
        newText: block.newText === undefined ? '' : block.newText,
        cwd,
      }));
    }
  }
  if (typeof update.diff === 'string' && update.diff.trim()) {
    changes.push(...parseUnifiedDiffFiles(update.diff, { cwd }));
  }
  return { failed, sourceId, changes };
}

/**
 * Fallback diff extractor for completed non-failed mutating tool calls when native diff blocks are absent.
 */
function extractToolFallbackChanges({ toolCallId = '', toolCallName = '', args, result, isError = false, cwd = '' } = {}) {
  const sourceId = String(toolCallId || '');
  if (isError) {
    return { failed: true, sourceId, changes: [] };
  }
  const cleanName = String(toolCallName || '').trim();
  if (!cleanName || !MUTATING_TOOL_RE.test(cleanName)) {
    return { failed: false, sourceId, changes: [] };
  }
  let parsedArgs = args;
  if (typeof parsedArgs === 'string') {
    try {
      parsedArgs = JSON.parse(parsedArgs);
    } catch {
      parsedArgs = { patch: parsedArgs };
    }
  }
  if (!isPlainRecord(parsedArgs)) {
    return { failed: false, sourceId, changes: [] };
  }

  const changes = [];
  const filePath = parsedArgs.path || parsedArgs.filePath || parsedArgs.file_path || parsedArgs.TargetFile || parsedArgs.target_file || parsedArgs.file || '';
  const patchText = parsedArgs.patch || parsedArgs.diff || parsedArgs.unifiedDiff;

  if (typeof patchText === 'string' && patchText.trim()) {
    changes.push(...parseUnifiedDiffFiles(patchText, { cwd, fallbackPath: filePath }));
    return { failed: false, sourceId, changes };
  }

  if (Array.isArray(parsedArgs.ReplacementChunks) && filePath) {
    for (const chunk of parsedArgs.ReplacementChunks) {
      if (!isPlainRecord(chunk)) continue;
      changes.push(...coerceEntryFromPatchOrTexts({
        filePath,
        kind: 'modified',
        oldText: chunk.TargetContent ?? '',
        newText: chunk.ReplacementContent ?? '',
        cwd,
      }));
    }
    return { failed: false, sourceId, changes };
  }

  const oldText = parsedArgs.oldText ?? parsedArgs.old_text ?? parsedArgs.old_string ?? parsedArgs.oldString ?? parsedArgs.TargetContent ?? null;
  const newText = parsedArgs.newText ?? parsedArgs.new_text ?? parsedArgs.new_string ?? parsedArgs.newString ?? parsedArgs.ReplacementContent ?? parsedArgs.content ?? parsedArgs.CodeContent ?? null;

  if (filePath && (typeof oldText === 'string' || typeof newText === 'string')) {
    const kind = /^delete/i.test(cleanName) || /^remove/i.test(cleanName)
      ? 'deleted'
      : (/^(create|write)/i.test(cleanName) && oldText == null ? 'added' : 'modified');
    changes.push(...coerceEntryFromPatchOrTexts({
      filePath,
      kind,
      oldText: kind === 'added' ? '' : (oldText ?? ''),
      newText: kind === 'deleted' ? '' : (newText ?? ''),
      cwd,
    }));
  }

  void result;
  return { failed: false, sourceId, changes };
}

/**
 * Create a stateful turn-scoped aggregator for incremental edits + authoritative snapshots.
 */
function createTurnFileDiffAggregator(options = {}) {
  const {
    cwd = '',
    maxFiles = DEFAULT_MAX_FILES,
    maxDiffCharsPerFile = DEFAULT_MAX_DIFF_CHARS_PER_FILE,
  } = isPlainRecord(options) ? options : {};

  let seq = 0;
  let authoritativeSnapshot = null; // { seq, files }
  const incrementalOrder = [];
  const incrementalBySource = new Map(); // sourceId -> { seq, changes }

  function recordIncremental(sourceId, changes, { failed = false } = {}) {
    const key = String(sourceId || `inc-${++seq}`);
    seq += 1;
    if (failed) {
      incrementalBySource.delete(key);
      return;
    }
    if (!Array.isArray(changes) || changes.length === 0) return;
    if (!incrementalBySource.has(key)) {
      incrementalOrder.push(key);
    }
    incrementalBySource.set(key, { seq, changes: [...changes] });
  }

  function replaceSnapshot(snapshotFiles) {
    seq += 1;
    authoritativeSnapshot = {
      seq,
      files: Array.isArray(snapshotFiles) ? [...snapshotFiles] : [],
    };
  }

  function applySequentialChangeToState(fileStates, rawChange) {
    const cleanPath = normalizeDisplayPath(rawChange.path, cwd, { stripGitPrefix: true });
    if (!cleanPath) return;

    let state = fileStates.get(cleanPath);
    if (!state) {
      state = {
        path: cleanPath,
        mode: 'none', // 'fulltext' | 'patches'
        baselineText: null,
        currentText: null,
        wasNew: false,
        wasDeleted: false,
        patches: [],
      };
      fileStates.set(cleanPath, state);
    }

    if (typeof rawChange.patch === 'string' && rawChange.patch.trim()) {
      if (state.mode === 'fulltext') {
        const seedPatch = createTwoFilesPatch(
          state.wasNew ? '/dev/null' : `a/${cleanPath}`,
          state.wasDeleted ? '/dev/null' : `b/${cleanPath}`,
          state.baselineText ?? '',
          state.currentText ?? '',
          '',
          '',
          { context: 3 }
        );
        state.mode = 'patches';
        if (state.baselineText !== state.currentText) {
          state.patches.push(seedPatch);
        }
      }
      state.mode = 'patches';
      state.patches.push(rawChange.patch);
      return;
    }

    const oldStr = rawChange.oldText == null ? null : String(rawChange.oldText);
    const newStr = rawChange.newText == null ? '' : String(rawChange.newText);
    const kind = normalizeChangeKind(rawChange.kind || rawChange.status);

    if (state.mode === 'none') {
      if (kind === 'added' || oldStr === '') {
        state.mode = 'fulltext';
        state.wasNew = true;
        state.baselineText = '';
        state.currentText = newStr;
        state.wasDeleted = kind === 'deleted';
        return;
      }
      if (oldStr !== null) {
        // Full text chain vs snippet patch: treat as fulltext first so exact reverts cancel
        state.mode = 'fulltext';
        state.wasNew = false;
        state.baselineText = oldStr;
        state.currentText = newStr;
        state.wasDeleted = kind === 'deleted' || newStr === '';
        return;
      }
    }

    if (state.mode === 'fulltext') {
      if (oldStr !== null && state.currentText === oldStr) {
        state.currentText = newStr;
        state.wasDeleted = kind === 'deleted' || (!state.wasNew && newStr === '' && oldStr !== '');
        return;
      }
      if (oldStr !== null && oldStr.length > 0 && state.currentText !== null && state.currentText.includes(oldStr)) {
        state.currentText = state.currentText.replace(oldStr, newStr);
        state.wasDeleted = kind === 'deleted';
        return;
      }
      if (oldStr === null) {
        state.currentText = newStr;
        state.wasDeleted = kind === 'deleted';
        return;
      }
      // Fall back to unified patch composition when snippet does not match tracked full text
      const seedPatch = createTwoFilesPatch(
        state.wasNew ? '/dev/null' : `a/${cleanPath}`,
        state.wasDeleted ? '/dev/null' : `b/${cleanPath}`,
        state.baselineText ?? '',
        state.currentText ?? '',
        '',
        '',
        { context: 3 }
      );
      state.mode = 'patches';
      if (state.baselineText !== state.currentText) {
        state.patches.push(seedPatch);
      }
      state.patches.push(
        createTwoFilesPatch(
          kind === 'added' ? '/dev/null' : `a/${cleanPath}`,
          kind === 'deleted' ? '/dev/null' : `b/${cleanPath}`,
          oldStr ?? '',
          newStr,
          '',
          '',
          { context: 3 }
        )
      );
      return;
    }

    // Already in patches mode
    const patchFromTexts = createTwoFilesPatch(
      kind === 'added' ? '/dev/null' : `a/${cleanPath}`,
      kind === 'deleted' ? '/dev/null' : `b/${cleanPath}`,
      oldStr ?? '',
      newStr,
      '',
      '',
      { context: 3 }
    );
    state.patches.push(patchFromTexts);
  }

  function finalizeFileState(state) {
    if (state.mode === 'fulltext') {
      const base = state.baselineText ?? '';
      const curr = state.currentText ?? '';
      if (base === curr) return null;
      let status = 'modified';
      if (state.wasNew) status = 'added';
      else if (state.wasDeleted && curr === '') status = 'deleted';
      const oldName = status === 'added' ? '/dev/null' : `a/${state.path}`;
      const newName = status === 'deleted' ? '/dev/null' : `b/${state.path}`;
      const rawPatch = createTwoFilesPatch(oldName, newName, base, curr, '', '', { context: 3 });
      const parsed = parseUnifiedDiffFiles(rawPatch, { cwd, fallbackPath: state.path });
      if (parsed.length === 0) return null;
      return {
        path: state.path,
        status,
        added: parsed[0].added,
        deleted: parsed[0].deleted,
        diff: parsed[0].patch,
      };
    }

    if (state.mode === 'patches' && state.patches.length > 0) {
      const composed = composeSequentialPatches(state.patches, { path: state.path, cwd });
      if (!composed.patch || (composed.added === 0 && composed.deleted === 0)) {
        return null;
      }
      return {
        path: state.path,
        status: composed.status,
        added: composed.added,
        deleted: composed.deleted,
        diff: composed.patch,
      };
    }
    return null;
  }

  function getSummary() {
    const fileStates = new Map();
    const minIncSeq = authoritativeSnapshot ? authoritativeSnapshot.seq : 0;

    if (authoritativeSnapshot) {
      for (const snapFile of authoritativeSnapshot.files) {
        applySequentialChangeToState(fileStates, snapFile);
      }
    }

    for (const key of incrementalOrder) {
      const entry = incrementalBySource.get(key);
      if (!entry || entry.seq <= minIncSeq) continue;
      for (const ch of entry.changes) {
        applySequentialChangeToState(fileStates, ch);
      }
    }

    const compiled = [];
    for (const state of fileStates.values()) {
      const finalized = finalizeFileState(state);
      if (finalized) compiled.push(finalized);
    }

    return summarizeTurnFileChanges(compiled, { cwd, maxFiles, maxDiffCharsPerFile });
  }

  return {
    recordIncremental,
    replaceSnapshot,
    getSummary,
  };
}

module.exports = {
  MUTATING_TOOL_RE,
  normalizeDisplayPath,
  parseUnifiedDiffFiles,
  composeSequentialPatches,
  summarizeTurnFileChanges,
  extractCodexFileChanges,
  extractAcpDiffChanges,
  extractToolFallbackChanges,
  createTurnFileDiffAggregator,
};
