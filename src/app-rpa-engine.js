'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { createBuiltinPacks } = require('./app-rpa-builtin-packs');

const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,160}$/;
const ACTION_ID_RE = /^[a-z][a-z0-9_-]{1,63}$/;
const ALLOWED_STEP_OPS = Object.freeze([
  'launch',
  'open_url',
  'activate',
  'wait_text',
  'abort_if_text',
  'ax_press',
  'ocr_click',
  'type_text',
  'key_shortcut',
  'sleep_ms'
]);

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

function resolveDefaultHelperPath() {
  return path.join(__dirname, '..', 'native', 'app-rpa-helper').replace(/\.asar([/\\])/g, '.asar.unpacked$1');
}

function safeJsonRead(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function atomicWritePrivateJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch (_) {}
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function interpolateTemplate(value, params = {}) {
  if (typeof value !== 'string') return value;
  return value.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_m, key) => {
    const replacement = Object.hasOwn(params, key) && params[key] !== undefined && params[key] !== null
      ? String(params[key])
      : '';
    return replacement.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  });
}

function validateStepSpec(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw fail('APP_RPA_PLAYBOOK_INVALID', `步骤 #${index + 1} 必须是对象`);
  }
  const op = String(raw.op || '').trim();
  if (!ALLOWED_STEP_OPS.includes(op)) {
    throw fail('APP_RPA_PLAYBOOK_INVALID', `步骤 #${index + 1} 使用了不支持的操作: ${op}`);
  }
  const clean = { op };
  const strFields = ['url', 'role', 'title', 'titleContains', 'descContains', 'identifierContains',
    'textEquals', 'textContains', 'text', 'key', 'code', 'reason'];
  for (const k of strFields) {
    if (raw[k] !== undefined && raw[k] !== null) {
      if (typeof raw[k] !== 'string' || raw[k].length > 2048 || raw[k].includes('\0')) {
        throw fail('APP_RPA_PLAYBOOK_INVALID', `步骤 #${index + 1} 字段 ${k} 无效`);
      }
      clean[k] = raw[k];
    }
  }
  if (op === 'open_url' && (!clean.url || !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(clean.url))) {
    throw fail('APP_RPA_PLAYBOOK_INVALID', `步骤 #${index + 1} (open_url) 需要有效 url 模板`);
  }
  if (op === 'type_text' && typeof clean.text !== 'string') {
    throw fail('APP_RPA_PLAYBOOK_INVALID', `步骤 #${index + 1} (type_text) 需要 text`);
  }
  if (op === 'key_shortcut' && (!clean.key || typeof clean.key !== 'string')) {
    throw fail('APP_RPA_PLAYBOOK_INVALID', `步骤 #${index + 1} (key_shortcut) 需要 key`);
  }
  if (raw.modifiers !== undefined) {
    if (!Array.isArray(raw.modifiers) || raw.modifiers.some(m => !['cmd', 'command', 'shift', 'alt', 'option', 'ctrl', 'control'].includes(String(m).toLowerCase()))) {
      throw fail('APP_RPA_PLAYBOOK_INVALID', `步骤 #${index + 1} modifiers 无效`);
    }
    clean.modifiers = raw.modifiers.map(m => String(m).toLowerCase());
  }
  for (const numKey of ['timeoutMs', 'waitMs', 'ms', 'occurrence']) {
    if (raw[numKey] !== undefined && raw[numKey] !== null) {
      const n = Number(raw[numKey]);
      if (!Number.isSafeInteger(n) || n < 0 || n > 30000) {
        throw fail('APP_RPA_PLAYBOOK_INVALID', `步骤 #${index + 1} 数值 ${numKey} 超出范围`);
      }
      clean[numKey] = n;
    }
  }
  for (const boolKey of ['clickCenter', 'replaceAll', 'optional']) {
    if (raw[boolKey] !== undefined) clean[boolKey] = Boolean(raw[boolKey]);
  }
  return clean;
}

function validatePlaybookAction(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw fail('APP_RPA_PLAYBOOK_INVALID', '剧本动作定义必须是对象');
  }
  const actionId = String(input.actionId || '').trim();
  if (!ACTION_ID_RE.test(actionId)) {
    throw fail('APP_RPA_PLAYBOOK_INVALID', 'actionId 须为小写字母开头的 2-64 位标识符（字母/数字/_/-）');
  }
  const title = String(input.title || actionId).trim().slice(0, 80);
  const description = String(input.description || '').trim().slice(0, 400);
  const rawParams = Array.isArray(input.params) ? input.params : [];
  if (rawParams.length > 16) throw fail('APP_RPA_PLAYBOOK_INVALID', '参数定义过多（最多 16 个）');
  const params = rawParams.map(p => {
    const name = String(p?.name || '').trim();
    if (!/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(name)) {
      throw fail('APP_RPA_PLAYBOOK_INVALID', `参数名无效: ${name}`);
    }
    return {
      name,
      type: ['string', 'boolean', 'number'].includes(p?.type) ? p.type : 'string',
      required: Boolean(p?.required),
      description: String(p?.description || '').trim().slice(0, 160)
    };
  });
  const rawSteps = Array.isArray(input.steps) ? input.steps : [];
  if (!rawSteps.length || rawSteps.length > 24) {
    throw fail('APP_RPA_PLAYBOOK_INVALID', '剧本步骤须为 1–24 步');
  }
  const steps = rawSteps.map((s, idx) => validateStepSpec(s, idx));
  return { actionId, title, description, params, steps };
}

function playbookFileForBundle(playbooksDir, bundleId) {
  if (!BUNDLE_ID_RE.test(bundleId)) throw fail('APP_RPA_INVALID_BUNDLE', '无效的 Bundle ID');
  return path.join(playbooksDir, `${bundleId}.json`);
}

function createAppRpaEngine({
  userDataDir,
  helperPath = resolveDefaultHelperPath(),
  execFileImpl = execFile,
  externalMeetingManager = null,
  legacyBindingsReader = null,
  onChanged = () => {}
} = {}) {
  if (!userDataDir || !path.isAbsolute(userDataDir)) throw fail('APP_RPA_HOST_INVALID', '缺少有效的 userDataDir');
  const baseDir = path.join(userDataDir, 'app-rpa');
  const bindingsFile = path.join(baseDir, 'bindings.json');
  const playbooksDir = path.join(baseDir, 'playbooks');

  const execHelper = (payload, { timeoutMs = 15000, signal } = {}) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(fail('ABORTED', '操作已取消'));
    if (!fs.existsSync(helperPath)) {
      return reject(fail('APP_RPA_HELPER_MISSING', `原生 RPA 辅助程序未就绪: ${helperPath}`));
    }
    execFileImpl(helperPath, [JSON.stringify(payload)], {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      signal,
      windowsHide: true
    }, (error, stdout, _stderr) => {
      const text = String(stdout || '').trim();
      let parsed = null;
      if (text) {
        try { parsed = JSON.parse(text.split('\n').pop()); } catch (_) {}
      }
      if (parsed && parsed.ok === true) return resolve(parsed);
      if (parsed && parsed.ok === false) {
        return reject(fail(parsed.code || 'APP_RPA_STEP_FAILED', parsed.error || '原生应用操作失败'));
      }
      return reject(fail('APP_RPA_HELPER_ERROR', error?.message || '原生应用助手执行失败'));
    });
  });

  const builtinPacks = createBuiltinPacks({ execHelper, externalMeetingManager });

  function readStore() {
    const raw = safeJsonRead(bindingsFile, null);
    if (!raw || typeof raw !== 'object' || typeof raw.byBot !== 'object') {
      return { version: 1, byBot: {} };
    }
    return { version: 1, byBot: { ...raw.byBot } };
  }

  function writeStore(next) {
    atomicWritePrivateJson(bindingsFile, { version: 1, byBot: next.byBot || {} });
  }

  function readPlaybookDoc(bundleId) {
    const file = playbookFileForBundle(playbooksDir, bundleId);
    const raw = safeJsonRead(file, null);
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.actions)) {
      return { version: 1, bundleId, updatedAt: 0, actions: [] };
    }
    return raw;
  }

  function writePlaybookDoc(bundleId, doc) {
    const file = playbookFileForBundle(playbooksDir, bundleId);
    atomicWritePrivateJson(file, doc);
  }

  function getLegacyBoundBundles(botId) {
    if (typeof legacyBindingsReader !== 'function') return [];
    try {
      const list = legacyBindingsReader(botId);
      return Array.isArray(list) ? list : [];
    } catch (_) {
      return [];
    }
  }

  function getBotBindings(botId) {
    if (typeof botId !== 'string' || !botId.trim()) return [];
    const store = readStore();
    const list = Array.isArray(store.byBot[botId]) ? store.byBot[botId] : [];
    const merged = new Map();
    for (const row of list) {
      if (row && BUNDLE_ID_RE.test(row.bundleId)) merged.set(row.bundleId, { ...row, source: 'rpa' });
    }
    for (const leg of getLegacyBoundBundles(botId)) {
      if (leg && leg.status === 'active' && BUNDLE_ID_RE.test(leg.application?.bundleId || '')) {
        const bid = leg.application.bundleId;
        if (!merged.has(bid)) {
          merged.set(bid, {
            bundleId: bid,
            appName: leg.label || bid,
            boundAt: leg.createdAt || Date.now(),
            notes: '',
            source: 'app-use-binding'
          });
        }
      }
    }
    return [...merged.values()];
  }

  function isAppBoundToBot(botId, bundleId) {
    if (!BUNDLE_ID_RE.test(String(bundleId || ''))) return false;
    return getBotBindings(botId).some(b => b.bundleId === bundleId);
  }

  function assertBound(botId, bundleId) {
    if (!BUNDLE_ID_RE.test(String(bundleId || ''))) throw fail('APP_RPA_INVALID_BUNDLE', '应用 Bundle ID 格式无效');
    if (!isAppBoundToBot(botId, bundleId)) {
      throw fail('APP_RPA_NOT_BOUND', `当前 Bot 尚未绑定应用 ${bundleId}；请先由用户确认绑定后再操作。`);
    }
  }

  function listActionsForApp(bundleId) {
    const builtin = builtinPacks.getPack(bundleId);
    const builtinActions = builtin ? builtin.actions.map(a => ({ ...a })) : [];
    const customDoc = readPlaybookDoc(bundleId);
    const customActions = (customDoc.actions || []).map(a => ({
      ...a,
      source: 'custom'
    }));
    const seen = new Set(customActions.map(a => a.actionId));
    return [...customActions, ...builtinActions.filter(a => !seen.has(a.actionId))];
  }

  async function listInstalledApps(options = {}) {
    return execHelper({ mode: 'list_apps' }, options);
  }

  function bindApp(botId, { bundleId, appName = '', notes = '' } = {}) {
    if (typeof botId !== 'string' || !botId.trim()) throw fail('APP_RPA_BOT_REQUIRED', '缺少目标 Bot ID');
    const cleanBundle = String(bundleId || '').trim();
    if (!BUNDLE_ID_RE.test(cleanBundle)) throw fail('APP_RPA_INVALID_BUNDLE', '应用 Bundle ID 无效');
    const store = readStore();
    const current = Array.isArray(store.byBot[botId]) ? store.byBot[botId].slice() : [];
    const existingIdx = current.findIndex(r => r && r.bundleId === cleanBundle);
    const nextEntry = {
      bundleId: cleanBundle,
      appName: String(appName || current[existingIdx]?.appName || cleanBundle).trim().slice(0, 80),
      notes: String(notes || current[existingIdx]?.notes || '').trim().slice(0, 300),
      boundAt: current[existingIdx]?.boundAt || Date.now(),
      updatedAt: Date.now()
    };
    if (existingIdx >= 0) current[existingIdx] = nextEntry;
    else current.push(nextEntry);
    store.byBot[botId] = current;
    writeStore(store);
    const summary = getBotSummary(botId);
    try { onChanged({ botId, summary }); } catch (_) {}
    return { ok: true, binding: nextEntry, actions: listActionsForApp(cleanBundle) };
  }

  function unbindApp(botId, bundleId) {
    if (typeof botId !== 'string' || !botId.trim()) throw fail('APP_RPA_BOT_REQUIRED', '缺少目标 Bot ID');
    const cleanBundle = String(bundleId || '').trim();
    const store = readStore();
    const current = Array.isArray(store.byBot[botId]) ? store.byBot[botId] : [];
    store.byBot[botId] = current.filter(r => r && r.bundleId !== cleanBundle);
    writeStore(store);
    const summary = getBotSummary(botId);
    try { onChanged({ botId, summary }); } catch (_) {}
    return { ok: true, bundleId: cleanBundle, summary };
  }

  function getBotSummary(botId) {
    const bindings = getBotBindings(botId).map(b => ({
      ...b,
      hasBuiltinPack: Boolean(builtinPacks.getPack(b.bundleId)),
      actions: listActionsForApp(b.bundleId)
    }));
    return {
      botId,
      bindings,
      builtinPackBundles: builtinPacks.listPacks().map(p => ({ bundleId: p.bundleId, displayName: p.displayName }))
    };
  }

  async function inspectBoundApp(botId, bundleId, options = {}) {
    assertBound(botId, bundleId);
    let info = await execHelper({ mode: 'inspect', bundleId }, options);
    if (!info.running && options.launchIfStopped === true) {
      await execHelper({ mode: 'exec_step', bundleId, step: { op: 'launch', timeoutMs: 7000 } }, options);
      await new Promise(r => setTimeout(r, 700));
      info = await execHelper({ mode: 'inspect', bundleId }, options);
    }
    return info;
  }

  function upsertPlaybookAction(botId, bundleId, rawAction, { authorBotId = botId, synthesizedVia = 'bot' } = {}) {
    assertBound(botId, bundleId);
    const validated = validatePlaybookAction(rawAction);
    const doc = readPlaybookDoc(bundleId);
    const now = Date.now();
    const record = {
      ...validated,
      source: 'custom',
      authorBotId,
      synthesizedVia,
      updatedAt: now,
      stats: { runs: 0, successes: 0, lastRunAt: null, lastStatus: '' }
    };
    const idx = (doc.actions || []).findIndex(a => a && a.actionId === validated.actionId);
    const actions = Array.isArray(doc.actions) ? doc.actions.slice() : [];
    if (idx >= 0) {
      record.stats = actions[idx].stats || record.stats;
      actions[idx] = record;
    } else {
      if (actions.length >= 32) throw fail('APP_RPA_PLAYBOOK_LIMIT', '单个应用的自定义剧本数量已达上限（32）');
      actions.push(record);
    }
    writePlaybookDoc(bundleId, { version: 1, bundleId, updatedAt: now, actions });
    try { onChanged({ botId, summary: getBotSummary(botId) }); } catch (_) {}
    return { ok: true, bundleId, action: record };
  }

  function deletePlaybookAction(botId, bundleId, actionId) {
    assertBound(botId, bundleId);
    const doc = readPlaybookDoc(bundleId);
    const nextActions = (doc.actions || []).filter(a => a && a.actionId !== actionId);
    writePlaybookDoc(bundleId, { version: 1, bundleId, updatedAt: Date.now(), actions: nextActions });
    try { onChanged({ botId, summary: getBotSummary(botId) }); } catch (_) {}
    return { ok: true, bundleId, actionId };
  }

  function updateActionStats(bundleId, actionId, ok) {
    try {
      const doc = readPlaybookDoc(bundleId);
      const target = (doc.actions || []).find(a => a && a.actionId === actionId);
      if (!target) return;
      target.stats = target.stats || { runs: 0, successes: 0, lastRunAt: null, lastStatus: '' };
      target.stats.runs += 1;
      if (ok) target.stats.successes += 1;
      target.stats.lastRunAt = Date.now();
      target.stats.lastStatus = ok ? 'ok' : 'failed';
      writePlaybookDoc(bundleId, doc);
    } catch (_) {}
  }

  async function runDeclarativePlaybook(bundleId, action, params = {}, options = {}) {
    const missing = (action.params || []).filter(p => p.required && (params[p.name] === undefined || params[p.name] === ''));
    if (missing.length) {
      throw fail('APP_RPA_MISSING_PARAMS', `缺少必填参数: ${missing.map(m => m.name).join(', ')}`);
    }
    const executedSteps = [];
    try {
      for (let i = 0; i < action.steps.length; i++) {
        if (options.signal?.aborted) throw fail('ABORTED', 'RPA 执行已中止');
        const spec = action.steps[i];
        const op = spec.op;

        if (op === 'sleep_ms') {
          await new Promise(r => setTimeout(r, Math.min(Math.max(spec.ms ?? 300, 0), 10000)));
          executedSteps.push({ step: i + 1, op, ok: true });
          continue;
        }

        if (op === 'wait_text' || op === 'abort_if_text') {
          const needle = interpolateTemplate(spec.textContains || spec.textEquals || '', params);
          const timeoutMs = Math.min(Math.max(spec.timeoutMs ?? 4000, 300), 15000);
          const startAt = Date.now();
          let matched = false;
          let latestInspect = null;
          while (Date.now() - startAt <= timeoutMs) {
            if (options.signal?.aborted) throw fail('ABORTED', 'RPA 等待已中止');
            latestInspect = await execHelper({ mode: 'inspect', bundleId }, { signal: options.signal });
            const texts = [
              ...(latestInspect.ocrLines || []).map(l => l.text),
              ...(latestInspect.axElements || []).flatMap(a => [a.title, a.desc, a.value])
            ].filter(Boolean);
            matched = spec.textEquals
              ? texts.some(t => t === interpolateTemplate(spec.textEquals, params))
              : texts.some(t => needle && t.includes(needle));
            if (matched) break;
            if (op === 'abort_if_text') break;
            await new Promise(r => setTimeout(r, 350));
          }
          if (op === 'abort_if_text' && matched) {
            updateActionStats(bundleId, action.actionId, false);
            return {
              ok: false,
              blocked: true,
              code: spec.code || 'APP_RPA_ABORT_CONDITION',
              bundleId,
              actionId: action.actionId,
              message: spec.reason || `检测到阻断状态文本「${needle}」，已安全停止。`,
              executedSteps,
              liveWindowSnapshot: {
                windows: latestInspect?.windows || [],
                ocrSample: (latestInspect?.ocrLines || []).map(l => l.text).slice(0, 15)
              }
            };
          }
          if (op === 'wait_text' && !matched) {
            throw fail('APP_RPA_WAIT_TIMEOUT', `等待页面出现「${needle}」超时`);
          }
          executedSteps.push({ step: i + 1, op, matched, ok: true });
          continue;
        }

        const resolvedStep = { op };
        for (const [k, v] of Object.entries(spec)) {
          if (k === 'op' || k === 'optional') continue;
          resolvedStep[k] = typeof v === 'string' ? interpolateTemplate(v, params) : v;
        }
        try {
          const stepRes = await execHelper({ mode: 'exec_step', bundleId, step: resolvedStep }, { signal: options.signal });
          executedSteps.push({ step: i + 1, op, result: stepRes, ok: true });
        } catch (err) {
          if (spec.optional) {
            executedSteps.push({ step: i + 1, op, skippedOptional: true, error: err.message });
            continue;
          }
          throw err;
        }
      }

      const finalInspect = await execHelper({ mode: 'inspect', bundleId }, { signal: options.signal }).catch(() => null);
      updateActionStats(bundleId, action.actionId, true);
      return {
        ok: true,
        bundleId,
        actionId: action.actionId,
        source: 'custom',
        executedSteps,
        ocrSample: (finalInspect?.ocrLines || []).map(l => l.text).slice(0, 16)
      };
    } catch (error) {
      updateActionStats(bundleId, action.actionId, false);
      const snapshot = await execHelper({ mode: 'inspect', bundleId }, {}).catch(() => null);
      error.executedSteps = executedSteps;
      error.liveWindowSnapshot = snapshot
        ? {
            windows: snapshot.windows || [],
            axSample: (snapshot.axElements || []).slice(0, 35),
            ocrSample: (snapshot.ocrLines || []).slice(0, 40)
          }
        : null;
      throw error;
    }
  }

  async function runAction(botId, bundleId, actionId, params = {}, options = {}) {
    assertBound(botId, bundleId);
    const cleanAction = String(actionId || '').trim();
    const doc = readPlaybookDoc(bundleId);
    const custom = (doc.actions || []).find(a => a && a.actionId === cleanAction);
    if (custom) {
      return runDeclarativePlaybook(bundleId, custom, params, options);
    }
    const builtin = builtinPacks.getPack(bundleId);
    if (builtin && builtin.actions.some(a => a.actionId === cleanAction)) {
      return builtin.execute(cleanAction, params, { botId, signal: options.signal });
    }
    throw fail('APP_RPA_ACTION_NOT_FOUND', `应用 ${bundleId} 尚未配置动作 ${cleanAction}；可先用 app_rpa_inspect 或 app_rpa_synthesize 生成剧本，或用 cua_computer 仅限窗口兜底。`);
  }

  function buildBotAppRpaPromptBlock(botId) {
    const summary = getBotSummary(botId);
    if (!summary.bindings.length) return '';
    const lines = [
      '[App Use (RPA) 专属绑定能力]',
      '当前 Bot 已绑定以下本机应用。遇到这些应用的高频操作时，优先调用 `app_rpa_run` 执行确定性 RPA 动作（若尚无匹配动作，可用 `app_rpa_inspect` + `app_rpa_synthesize` 或 `local_agent_run` 学习生成并沉淀剧本；仅当 RPA 明确遇到未知弹窗阻断时，才可在绑定窗口内局部调用 `cua_computer` 兜底）：'
    ];
    for (const b of summary.bindings) {
      const actionList = b.actions.map(a => `${a.actionId}(${a.title})`).join(', ') || '暂无预设动作，可调用 app_rpa_synthesize 自动学习生成';
      lines.push(`- ${b.appName || b.bundleId} [bundleId=${b.bundleId}]：${actionList}`);
    }
    return lines.join('\n');
  }

  return {
    listInstalledApps,
    listBuiltinPacks: () => builtinPacks.listPacks(),
    getBotBindings,
    isAppBoundToBot,
    getBotSummary,
    bindApp,
    unbindApp,
    inspectBoundApp,
    upsertPlaybookAction,
    deletePlaybookAction,
    runAction,
    buildBotAppRpaPromptBlock,
    validatePlaybookAction
  };
}

module.exports = {
  createAppRpaEngine,
  validatePlaybookAction,
  interpolateTemplate,
  ALLOWED_STEP_OPS,
  resolveDefaultHelperPath
};
