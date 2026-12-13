'use strict';

// Host-only prototype. Inspired by Magpie's Reader -> IR -> Writer design
// (yetone/magpie, 31a185376aee40c7c90b12ddec2dd03d23642ee6, MIT).
// No upstream implementation copied. Never accept these bindings from renderer input.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { TextDecoder } = require('node:util');

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ROWS = 10000;
const MAX_TEXT_BYTES = 512 * 1024;
const CODEX_VERSION = '0.177.1';
// Rollout files are a native implementation detail. Admit only versions with
// explicit cold-read and resume evidence, never a prefix or semver range.
const CODEX_FORK_VERSIONS = Object.freeze(['0.174.0-alpha.17', CODEX_VERSION]);
const CLAUDE_VERSION = '2.1.339';
const hash = value => createHash('sha256').update(value).digest('hex');
function fail(code) { throw Object.assign(new Error(code), { code }); }

function rows(raw) {
  if (!Buffer.isBuffer(raw) || raw.length === 0 || raw.length > MAX_BYTES) fail('BRIDGE_SOURCE_SIZE');
  let lines;
  try { lines = new TextDecoder('utf-8', { fatal: true }).decode(raw).split(/\r?\n/); }
  catch { fail('BRIDGE_SOURCE_FORMAT'); }
  if (lines.length > MAX_ROWS + 1) fail('BRIDGE_SOURCE_SIZE');
  return lines.filter(line => line.trim()).map(line => {
    let o;
    try { o = JSON.parse(line); } catch { fail('BRIDGE_SOURCE_FORMAT'); }
    if (!o || Array.isArray(o) || typeof o !== 'object') fail('BRIDGE_SOURCE_FORMAT');
    return o;
  });
}
function parseNativeText(kind, raw, loss = null) {
  const input = rows(raw);
  const messages = [];
  const omit = name => { if (loss) loss[name]++; };
  const visibleBlocks = (content, expected) => content.filter(block => {
    if (block?.type === expected && typeof block.text === 'string') return true;
    if (['image','input_image','document','file','input_file','attachment'].includes(block?.type)) omit('unsupportedAttachments');
    else if (['tool_use','tool_result','function_call','function_call_output'].includes(block?.type)) omit('omittedToolRecords');
    else if (['thinking','redacted_thinking','reasoning'].includes(block?.type)) omit('omittedInternalRecords');
    else omit('otherUnsupportedBlocks');
    return false;
  }).map(block => block.text).join('\n');
  let total = 0;
  const add = (role, value) => {
    if (typeof value !== 'string' || !value.trim()) return;
    total += Buffer.byteLength(value);
    if (total > MAX_TEXT_BYTES) fail('BRIDGE_CONTEXT_LIMIT');
    messages.push(Object.freeze({ role, text: value }));
  };
  if (kind === 'claude') {
    const index = new Map(), position = new Map();
    let leaf, compactBoundary;
    for (const [offset,row] of input.entries()) {
      if (!row.isSidechain && row.type === 'system' && row.subtype === 'compact_boundary') {
        if (typeof row.uuid !== 'string' || !row.uuid) fail('BRIDGE_COMPACTION_UNSUPPORTED');
        compactBoundary = row;
      }
      if (typeof row.uuid !== 'string' || !row.uuid) continue;
      if (index.has(row.uuid)) fail('BRIDGE_SOURCE_FORMAT');
      index.set(row.uuid, row);
      position.set(row.uuid, offset);
      if (!row.isSidechain && (!row.isMeta || row.isCompactSummary === true) &&
          ['user', 'assistant'].includes(row.type) && row.message?.role === row.type) leaf = row;
    }
    let compactSummary, retained;
    const boundaryAt = compactBoundary ? position.get(compactBoundary.uuid) : -1;
    if (compactBoundary) {
      const span = compactBoundary.compactMetadata?.preservedSegment;
      compactSummary = index.get(span?.anchorUuid);
      retained = index.get(span?.tailUuid);
      const older = index.get(compactBoundary.logicalParentUuid);
      // Verified using actual Claude 2.1.339 /compact plus a fresh-process
      // resume: summary (despite transcript-only storage flag), then exactly
      // one retained assistant node, then the post-boundary chain. Other
      // preserved ranges or versions are intentionally not guessed.
      if (!span || Object.keys(span).sort().join(',') !== 'anchorUuid,headUuid,tailUuid' ||
          compactBoundary.parentUuid !== null || !older || position.get(older.uuid) >= boundaryAt ||
          typeof compactBoundary.sessionId !== 'string' || !compactBoundary.sessionId ||
          [older,compactSummary,retained].some(row=>row?.sessionId !== compactBoundary.sessionId) ||
          !compactSummary || compactSummary.version !== CLAUDE_VERSION || compactSummary.parentUuid !== compactBoundary.uuid ||
          position.get(compactSummary.uuid) <= boundaryAt || compactSummary.isSidechain || compactSummary.isMeta ||
          compactSummary.isCompactSummary !== true || compactSummary.isVisibleInTranscriptOnly !== true ||
          compactSummary.type !== 'user' || compactSummary.message?.role !== 'user' ||
          typeof compactSummary.message.content !== 'string' || !compactSummary.message.content.trim() ||
          !retained || span.headUuid !== span.tailUuid || retained.isSidechain || retained.isMeta ||
          retained.type !== 'assistant' || retained.message?.role !== 'assistant' || position.get(retained.uuid) >= boundaryAt ||
          !leaf || position.get(leaf.uuid) < position.get(compactSummary.uuid)) fail('BRIDGE_COMPACTION_UNSUPPORTED');
    }
    const chain = [], seen = new Set();
    let joinedCompact = false;
    while (leaf) {
      if (seen.has(leaf.uuid) || leaf.isSidechain) fail('BRIDGE_BRANCH_INVALID');
      if (leaf === compactSummary) {
        chain.push(retained, compactSummary);
        joinedCompact = true;
        break;
      }
      if ((compactBoundary && (position.get(leaf.uuid) <= boundaryAt || leaf.sessionId !== compactBoundary.sessionId)) ||
          leaf.isCompactSummary === true ||
          (leaf.type === 'system' && leaf.subtype === 'compact_boundary')) fail('BRIDGE_COMPACTION_UNSUPPORTED');
      seen.add(leaf.uuid);
      chain.push(leaf);
      if (leaf.parentUuid == null) break;
      leaf = index.get(leaf.parentUuid);
      if (!leaf) fail('BRIDGE_BRANCH_INCOMPLETE');
    }
    if (compactBoundary && !joinedCompact) fail('BRIDGE_COMPACTION_UNSUPPORTED');
    if (joinedCompact && loss) loss.compactionMode = 'claude-v2.1.339-single-retained-assistant';
    for (const row of chain.reverse()) {
      if (row.isMeta || !['user','assistant'].includes(row.type) || row.message?.role !== row.type) {
        omit('omittedInternalRecords');
        continue;
      }
      const content = row.message.content;
      // Only visible user/assistant text. Never reinterpret tool history or metadata as instructions.
      const text = typeof content === 'string' ? content : Array.isArray(content)
        ? visibleBlocks(content,'text')
        : '';
      if (/^\s*<(?:system-reminder|local-command-|command-|user_instructions|environment_context)\b/i.test(text)) { omit('omittedInternalRecords'); continue; }
      add(row.type, text);
    }
  } else if (kind === 'botstudio') {
    // The caller must resolve authorized, visible transcript rows in the host first.
    for (const row of input) {
      if (row.type === 'botstudio.visible-message/1' && ['user','assistant'].includes(row.role)) add(row.role,row.text);
    }
  } else if (kind === 'codex') {
    let effective = [];
    for (const row of input) {
      if (row.type === 'response_item') effective.push(row.payload);
      else if (row.type === 'compacted') {
        if (!Array.isArray(row.payload?.replacement_history)) fail('BRIDGE_COMPACTION_UNSUPPORTED');
        effective = row.payload.replacement_history.slice();
      }
    }
    for (const item of effective) {
      if (item?.type !== 'message') {
        if (/(?:tool|call)/.test(item?.type || '')) omit('omittedToolRecords');
        else if (item?.type === 'reasoning') omit('omittedInternalRecords');
        else omit('otherUnsupportedBlocks');
        continue;
      }
      if (!['user','assistant'].includes(item.role)) { omit('omittedInternalRecords'); continue; }
      if (!Array.isArray(item.content)) { omit('otherUnsupportedBlocks'); continue; }
      const expected = item.role === 'user' ? 'input_text' : 'output_text';
      const text = visibleBlocks(item.content,expected);
      if (/^\s*<(?:system-reminder|user_instructions|environment_context|developer_instructions|local-command-)/i.test(text)) { omit('omittedInternalRecords'); continue; }
      add(item.role, text);
    }
  } else if (kind === 'agy') {
    const steps = new Map();
    for (const row of input) if (Number.isSafeInteger(row.step_index) && row.step_index >= 0) steps.set(row.step_index, row);
    for (const row of steps.values()) {
      if (row.source === 'USER_EXPLICIT' && row.type === 'USER_INPUT') {
        const text = row.content;
        if (typeof text !== 'string') continue;
        const match = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(text);
        if (match) add('user', match[1].trim());
        else if (!text.includes('<USER_REQUEST>')) add('user', text);
      } else if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE') {
        add('assistant', row.content);
      }
    }
  } else fail('BRIDGE_ADAPTER_UNSUPPORTED');
  if (!messages.some(m => m.role === 'user')) fail('BRIDGE_NO_USER_HISTORY');
  return Object.freeze(messages);
}
function inspectNativeCarry(kind, raw) {
  const counts = { unsupportedAttachments:0, omittedToolRecords:0, omittedInternalRecords:0, otherUnsupportedBlocks:0 };
  const messages = parseNativeText(kind,raw,counts);
  const lossReport = Object.freeze({ schema:'botstudio.native-carry-loss/1', policy:'visible-text-only',
    countScope:['claude','codex'].includes(kind)?'selected-effective-history':'normalized-visible-input-only',
    carriedMessages:messages.length,...counts, toolReplay:false });
  return {messages,lossReport};
}
function bindingId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9:_-]{1,180}$/.test(value)) fail('BRIDGE_INVALID_BINDING');
  return value;
}
function plainDirectory(p, own = false) {
  if (typeof p !== 'string' || !path.isAbsolute(p) || p !== path.normalize(p)) fail('BRIDGE_PATH_INVALID');
  const real = fs.realpathSync(p);
  const st = fs.lstatSync(p);
  if (real !== p || !st.isDirectory() || (own && (st.uid !== process.getuid() || (st.mode & 0o022)))) fail('BRIDGE_PATH_UNSAFE');
  return p;
}
function targetUuid(keys) {
  const x = hash(JSON.stringify(keys));
  return x.slice(0,8)+'-'+x.slice(8,12)+'-4'+x.slice(13,16)+'-8'+x.slice(17,20)+'-'+x.slice(20,32);
}
// Caller must persist/reuse this plan ID, source digest, time, and bindings in its existing journal.
// Changing the payload for the same operation must not be treated as a retry.
function prepareCodexFork({ kind, raw, operationId, spaceId, ownerBotId, threadId, timestamp, projectRoot, codexHome, codexVersion, modelProvider = 'openai' }) {
  if (!CODEX_FORK_VERSIONS.includes(codexVersion)) fail('BRIDGE_TARGET_VERSION_UNVERIFIED');
  operationId = bindingId(operationId);
  const keys = [spaceId, ownerBotId, threadId].map(bindingId);
  modelProvider = bindingId(modelProvider);
  const d = new Date(timestamp);
  if (typeof timestamp !== 'string' || !Number.isFinite(d.getTime()) || d.toISOString() !== timestamp) fail('BRIDGE_TIME_INVALID');
  const cwd = plainDirectory(projectRoot);
  const home = plainDirectory(codexHome, true);
  const { messages, lossReport } = inspectNativeCarry(kind, raw);
  const nativeId = targetUuid(['botstudio-codex-fork-v1', home, ...keys, operationId]);
  const sourceDigest = hash(raw);
  const rec = (type, payload) => JSON.stringify({ timestamp, type, payload });
  const records = [
    rec('session_meta', { id:nativeId, session_id:nativeId, timestamp, cwd, originator:'codex_cli_rs', cli_version:codexVersion, source:'cli', model_provider:modelProvider }),
  ];
  for (const { role, text } of messages) {
    records.push(rec('response_item', { type:'message', role, content:[{ type:role === 'user' ? 'input_text' : 'output_text', text }] }));
    records.push(rec('event_msg', role === 'user'
      ? { type:'user_message', message:text, images:[], local_images:[], text_elements:[] }
      : { type:'agent_message', message:text }));
  }
  const prefix = records.join('\n') + '\n';
  const logical = { nativeId, operationId, spaceId:keys[0], ownerBotId:keys[1], threadId:keys[2], cwd, sourceDigest, messageCount:messages.length, lossReport, prefixDigest:hash(prefix) };
  const buckets = ['sessions', ...timestamp.slice(0,10).split('-')];
  const filename = 'rollout-' + timestamp.slice(0,19).replaceAll(':','-') + '-' + nativeId + '.jsonl';
  return bindPublisher({home,cwd,buckets,filename,prefix,logical});
}
function bindPublisher({home,cwd,buckets,filename,prefix,logical}) {
  function publish({managedPublication=null,kind=null}={}) {
    plainDirectory(home, true); plainDirectory(cwd);
    managedPublication?.authorizeHome(home);
    let dir = home;
    for (const part of buckets) {
      dir = path.join(dir, part);
      try { fs.mkdirSync(dir, { mode:0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      plainDirectory(dir, true);
    }
    const target = path.join(dir,filename);
    const inspect = () => {
      const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.uid !== process.getuid()) fail('BRIDGE_TARGET_UNSAFE');
        const expected = Buffer.from(prefix);
        const actual = Buffer.alloc(expected.length);
        let pos = 0;
        while (pos < actual.length) {
          const n = fs.readSync(fd, actual, pos, actual.length-pos, pos);
          if (!n) break;
          pos += n;
        }
        if (pos !== expected.length || !actual.equals(expected)) fail('BRIDGE_TARGET_CONFLICT');
      } finally { fs.closeSync(fd); }
    };
    let exists=false;
    try { inspect(); exists=true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if(exists){
      managedPublication?.finish({home,target,logical});
      return { ...logical, path:target, status:'reused' };
    }
    const temp = path.join(dir,'.botstudio-fork-'+randomUUID());
    const fd = fs.openSync(temp, 'wx', 0o600);
    let created = false;
    try {
      try { fs.writeFileSync(fd,prefix);fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      plainDirectory(dir,true);
      const staged=managedPublication?.stage({home,target,temp,logical,kind}) ?? temp;
      try { fs.linkSync(staged,target); created = true; }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
      inspect();
      const dirFD = fs.openSync(dir,fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      try { fs.fsyncSync(dirFD); } finally { fs.closeSync(dirFD); }
      managedPublication?.finish({home,target,logical});
      return { ...logical, path:target, status:created ? 'created' : 'reused' };
    } finally { try{fs.unlinkSync(temp);}catch(e){if(e.code!=='ENOENT')throw e;} }
  }
  return Object.freeze({ ...logical, publish });
}

function prepareClaudeFork({kind,raw,operationId,spaceId,ownerBotId,threadId,timestamp,projectRoot,claudeHome,claudeVersion}) {
  if (claudeVersion !== CLAUDE_VERSION) fail('BRIDGE_TARGET_VERSION_UNVERIFIED');
  operationId = bindingId(operationId);
  const keys = [spaceId,ownerBotId,threadId].map(bindingId);
  const d = new Date(timestamp);
  if (typeof timestamp !== 'string' || !Number.isFinite(d.getTime()) || d.toISOString() !== timestamp) fail('BRIDGE_TIME_INVALID');
  const cwd = plainDirectory(projectRoot);
  const home = plainDirectory(claudeHome,true);
  // Short ASCII paths only in this prototype. Do not guess the platform's hashed/long alias.
  if (!/^[A-Za-z0-9._/-]+$/.test(cwd) || cwd.length > 175) fail('BRIDGE_CLAUDE_PATH_UNVERIFIED');
  const bucket = cwd.replace(/[^A-Za-z0-9-]/g,'-');
  const { messages, lossReport } = inspectNativeCarry(kind,raw);
  const nativeId = targetUuid(['botstudio-claude-fork-v1',home,...keys,operationId]);
  let parentUuid = null;
  const records = messages.map(({role,text},i)=>{
    const uuid = targetUuid(['botstudio-claude-message-v1',nativeId,i]);
    const message = {role,content:[{type:'text',text}]};
    if (role === 'assistant') Object.assign(message,{
      id:'msg_'+uuid.replaceAll('-',''), type:'message', model:'<synthetic>',
      stop_reason:'end_turn', stop_sequence:null, usage:{input_tokens:0,output_tokens:0}
    });
    const record = {parentUuid,isSidechain:false,type:role,message,uuid,timestamp,userType:'external',
      entrypoint:'cli',cwd,sessionId:nativeId,version:claudeVersion};
    parentUuid=uuid;
    return JSON.stringify(record);
  });
  const prefix=records.join('\n')+'\n';
  const logical={nativeId,operationId,spaceId:keys[0],ownerBotId:keys[1],threadId:keys[2],cwd,sourceDigest:hash(raw),messageCount:messages.length,lossReport,prefixDigest:hash(prefix)};
  return bindPublisher({home,cwd,buckets:['projects',bucket],filename:nativeId+'.jsonl',prefix,logical});
}
const TARGET_WRITERS = Object.freeze({codex:prepareCodexFork,claude:prepareClaudeFork});
function prepareNativeFork(target,options) {
  if (!Object.hasOwn(TARGET_WRITERS,target)) fail('BRIDGE_TARGET_UNSUPPORTED');
  return TARGET_WRITERS[target](options);
}

module.exports = { CODEX_VERSION, CODEX_FORK_VERSIONS, CLAUDE_VERSION, parseNativeText, inspectNativeCarry, prepareCodexFork, prepareClaudeFork, prepareNativeFork };
