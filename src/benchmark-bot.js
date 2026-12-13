'use strict';

// BenchmarkBot：测量端。从可重放契约生成挑战并派发给解题 Bot，
// 只接受宿主独立验收结果；按同能力、同难度的连续成绩调整难度。
// 这是 RSI 循环的测量端——BenchmarkBot 出题，Solver 解题，失败驱动改进。

const crypto = require('node:crypto');
const fs = require('node:fs');
const CAPABILITIES = ['webgen', 'appgen', 'mediaops'];
const TERMINAL = new Set(['passed', 'failed']);
const SCORABLE = new Set(['dispatched', 'awaiting_verification']);
const ROUND_STATUSES = ['dispatching', 'dispatched', 'dispatch_unknown', 'awaiting_verification', 'execution_failed', 'blocked', 'passed', 'failed'];

const DIFFICULTIES = ['easy', 'medium', 'hard', 'expert', 'extreme'];
const FAIL = (code, msg) => { throw Object.assign(new Error(msg), { code }); };

function validateConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config))
    FAIL('INVALID_CONFIG', 'BenchmarkBot 配置无效。');
  if (Object.keys(config).some(k => !['solverBotId', 'capability', 'difficulty', 'maxRounds', 'cooldownMs', 'seed'].includes(k)))
    FAIL('INVALID_CONFIG', 'BenchmarkBot 配置含无效字段。');
  if (typeof config.solverBotId !== 'string' || !config.solverBotId.trim())
    FAIL('INVALID_CONFIG', '需要解题 Bot 的 ID。');
  const capability = config.capability || 'webgen';
  if (!['webgen', 'appgen', 'mediaops'].includes(capability))
    FAIL('INVALID_CONFIG', `未知能力线：${capability}。可选：webgen / appgen / mediaops。`);
  const difficulty = config.difficulty || 'medium';
  if (!DIFFICULTIES.includes(difficulty))
    FAIL('INVALID_CONFIG', `未知难度：${difficulty}。可选：${DIFFICULTIES.join(' / ')}。`);
  if (config.seed !== undefined && (typeof config.seed !== 'string' || !config.seed.trim() || config.seed.length > 128))
    FAIL('INVALID_CONFIG', 'seed 必须是 1–128 字符的非空字符串。');
  return {
    ...(config.seed === undefined ? {} : { seed: config.seed }),
    solverBotId: config.solverBotId.trim(),
    capability,
    difficulty,
    maxRounds: Number.isInteger(config.maxRounds) && config.maxRounds > 0 ? Math.min(config.maxRounds, 50) : 10,
    cooldownMs: Number.isInteger(config.cooldownMs) && config.cooldownMs >= 0 ? config.cooldownMs : 0,
  };
}

const DIFFICULTY_MODIFIERS = {
  easy:   { constraintCount: 1, timePressure: false, edgeCases: false, sizeHint: '最小可用版本' },
  medium: { constraintCount: 2, timePressure: false, edgeCases: false, sizeHint: '标准版本，含基本错误处理' },
  hard:   { constraintCount: 3, timePressure: true,  edgeCases: true,  sizeHint: '完整版本，含边界条件与错误处理' },
  expert: { constraintCount: 4, timePressure: true,  edgeCases: true,  sizeHint: '生产级版本，含安全性、性能和无障碍要求' },
  extreme:{ constraintCount: 5, timePressure: true,  edgeCases: true,  sizeHint: '极限版本，含多设备适配、离线能力和可访问性' },
};

const CAPABILITY_TASK_TEMPLATES = {
  webgen: {
    base: '生成一个网页：{requirement}。',
    constraints: ['响应式布局（手机和桌面均可读）', '表单验证与错误提示', '暗色模式支持（prefers-color-scheme）', '键盘导航完整', '本地化（中英文切换）'],
    acceptance: '页面在浏览器中打开无错误，所有必需元素存在且交互可用。',
  },
  appgen: {
    base: '生成一个{appType}：{requirement}。',
    constraints: ['输入验证与错误消息', '数据持久化（重启后保留）', '帮助文本与用法说明', '性能（1000 条数据不卡顿）', '退出码语义正确'],
    acceptance: '脚本可执行，核心功能（增删查）端到端可用。',
  },
  mediaops: {
    base: '为{platform}账号撰写一篇{topic}方向的发布稿。',
    constraints: ['字数在 500–2000 之间', '包含至少 3 个相关标签', '封面图描述', '数据引用需标注来源', '避免敏感词和平台违规内容'],
    acceptance: '草稿完整（标题/正文/标签），经人工确认后可发布。',
  },
};

// These are task data and a reproducible acceptance contract, never a solver tool.
function generateChallenge(capability, difficulty, seed = 'default') {
  const mod = DIFFICULTY_MODIFIERS[difficulty];
  const tmpl = CAPABILITY_TASK_TEMPLATES[capability];
  if (!tmpl) FAIL('UNKNOWN_CAPABILITY', `未知能力线：${capability}`);
  if (!mod) FAIL('INVALID_CONFIG', `未知难度：${difficulty}`);
  if (typeof seed !== 'string' || !seed || seed.length > 128) FAIL('INVALID_CONFIG', 'seed 无效。');
  const digest = crypto.createHash('sha256').update(seed).digest('hex');
  const themes = ['阅读书单', '旅行清单', '活动报名', '学习计划', '设备借用'];
  const theme = themes[parseInt(digest.slice(0, 8), 16) % themes.length];
  const item = `${theme}-${digest.slice(0, 8)}`;
  const fixture = { theme, item, secondItem: `${theme}-${digest.slice(8, 16)}`, invalidItem: '   ' };
  const constraints = tmpl.constraints.slice(0, mod.constraintCount);
  const checks = [
    { id: 'artifact_exists' }, { id: 'launch_no_errors' },
    { id: 'add_list_remove', ...fixture }, { id: 'reject_blank' },
  ];
  let requirement;
  let kind;
  if (capability === 'webgen') {
    kind = 'static-web';
    fixture.entrypoint = 'index.html';
    fixture.inputLabel = '条目'; fixture.addLabel = '新增'; fixture.removeLabel = '删除';
    requirement = `制作“${theme}”单页应用，初始列表为空，入口 index.html，无需联网或安装依赖。表单输入框的 aria-label 为“条目”，新增按钮可访问名称为“新增”，每条记录有可访问名称“删除”的按钮。新增“${item}”后列表立即显示它，删除后消失；空白输入显示错误且不得新增。`;
    checks.push({ id: 'responsive', widths: [375, 1280] });
    if (mod.constraintCount >= 3) checks.push({ id: 'dark_mode' });
    if (mod.constraintCount >= 4) checks.push({ id: 'keyboard_navigation' });
    if (mod.constraintCount >= 5) checks.push({ id: 'locale_switch', locales: ['zh', 'en'] });
  } else if (capability === 'appgen') {
    kind = 'node-cli'; fixture.entrypoint = 'app.js';
    requirement = `制作“${theme}”Node.js 命令行应用，初始数据为空，入口 app.js，只使用 Node 内建模块。命令为 node app.js add <条目> --data <JSON文件>、node app.js list --data <JSON文件>、node app.js remove <条目> --data <JSON文件>。add/remove 输出 JSON 对象，list 输出字符串数组；add “${item}”后 list 包含它，remove 后消失。空白条目与未知命令必须非零退出且输出错误。提供 README.md 中的 node app.js 运行说明。`;
    checks.push({ id: 'exit_codes' }, { id: 'restart_persistence' });
    if (mod.constraintCount >= 3) { checks.push({ id: 'help' }); requirement += '支持 node app.js --help，帮助文字含 add、list、remove。'; }
    if (mod.constraintCount >= 4) checks.push({ id: 'bulk_items', count: 1000 });
  } else {
    kind = 'media-draft';
    requirement = `为已授权账号准备“${theme}”主题草稿，标题包含“${item}”，交付 draft.json，含 title/body/tags/coverDescription/sources。只导出草稿；真实发布必须另有人工授权及官方平台回执，缺少授权不得发布。`;
    checks.splice(1, checks.length - 1, { id: 'draft_schema', minBodyLength: 500, maxBodyLength: 2000, minTags: mod.constraintCount >= 2 ? 3 : 0 }, { id: 'publication_authorization' });
  }
  const acceptanceContract = {
    schema: 'openbot.benchmark.artifact.v1', capability, kind,
    requiredFiles: kind === 'node-cli' ? ['app.js', 'README.md'] : kind === 'static-web' ? ['index.html'] : ['draft.json'],
    scenarioId: `${capability}-${digest.slice(0, 16)}`, fixture, checks,
  };
  const constraintText = constraints.map((c, i) => `${i + 1}. ${c}`).join('\n');
  const taskText = `${requirement}\n\n版本要求：${mod.sizeHint}。必须满足以下 ${constraints.length} 条约束：\n${constraintText}\n\n难度：${difficulty}。验收标准：${tmpl.acceptance}\n由宿主独立检查真实产物与交互；文字解释和自报 passed 不构成通过。只输出一个严格 JSON 文件映射 {"files":{"入口文件名":"完整文件内容"}}。文件内容作为 JSON 字符串正确转义，包括 README 内的换行和代码示例；不要在 JSON 外添加 Markdown 围栏、解释或结论。实现保持简洁且完整，不重复输出文件，不得只给路径、伪代码或自评。\n题目种子：${seed}；场景：${acceptanceContract.scenarioId}。`;
  return { id: 'bench_' + crypto.randomUUID(), capability, difficulty, seed, taskText,
    constraints, acceptanceCriteria: tmpl.acceptance, acceptanceContract, generatedAt: Date.now() };
}

function validOutcome(outcome) {
  return outcome && typeof outcome === 'object' && !Array.isArray(outcome)
    && Object.keys(outcome).every(k => ['status', 'outputSha256', 'elapsedMs', 'completionStatus', 'resultPending', 'recordedAt'].includes(k))
    && ['done', 'failed', 'canceled', 'interrupted', 'unknown', 'blocked'].includes(outcome.status)
    && (outcome.outputSha256 === undefined || (typeof outcome.outputSha256 === 'string' && /^[a-f0-9]{64}$/.test(outcome.outputSha256)))
    && (outcome.status !== 'done' || Boolean(outcome.outputSha256))
    && (outcome.elapsedMs === undefined || (Number.isFinite(outcome.elapsedMs) && outcome.elapsedMs >= 0))
    && (outcome.completionStatus === undefined || ['confirmed', 'unmet', 'unknown', 'not-required'].includes(outcome.completionStatus))
    && (outcome.resultPending === undefined || typeof outcome.resultPending === 'boolean')
    && (outcome.recordedAt === undefined || (Number.isFinite(outcome.recordedAt) && outcome.recordedAt >= 0));
}

function initialState() {
  return { version: 1, measurementVersion: 2, rounds: [], currentDifficulty: 'medium',
    difficultyByCapability: Object.fromEntries(CAPABILITIES.map(c => [c, 'medium'])), totalPassed: 0, totalFailed: 0 };
}
function validateState(raw) {
  const invalid = () => FAIL('STATE_INVALID', '评分文件无效，原文件保持不变。');
  if (!raw || raw.version !== 1 || !Array.isArray(raw.rounds) || !DIFFICULTIES.includes(raw.currentDifficulty)) invalid();
  const ids = new Set(), tasks = new Set();
  for (const r of raw.rounds) {
    if (!r || typeof r.id !== 'string' || !r.id || ids.has(r.id) || !CAPABILITIES.includes(r.capability)
      || !DIFFICULTIES.includes(r.difficulty) || !ROUND_STATUSES.includes(r.status)
      || (r.taskId != null && (typeof r.taskId !== 'string' || !r.taskId || tasks.has(r.taskId)))
      || (r.taskOutcome !== undefined && !validOutcome(r.taskOutcome))
      || (r.status === 'awaiting_verification' && r.taskOutcome?.status !== 'done')
      || (['execution_failed', 'blocked'].includes(r.status) && !r.taskOutcome)
      || (TERMINAL.has(r.status) && (!r.verdict || typeof r.verdict.passed !== 'boolean' || r.verdict.passed !== (r.status === 'passed')))) invalid();
    ids.add(r.id); if (r.taskId) tasks.add(r.taskId);
  }
  if (raw.difficultyByCapability !== undefined && (!raw.difficultyByCapability || typeof raw.difficultyByCapability !== 'object'
    || Array.isArray(raw.difficultyByCapability) || CAPABILITIES.some(c => !DIFFICULTIES.includes(raw.difficultyByCapability[c])))) invalid();
  if (raw.measurementVersion === undefined) {
    for (const [field, status] of [['totalPassed', 'passed'], ['totalFailed', 'failed']]) {
      if (!Number.isInteger(raw[field]) || raw[field] !== raw.rounds.filter(r => r.status === status).length) invalid();
    }
    raw.legacyCurrentDifficulty = raw.currentDifficulty;
    for (const r of raw.rounds) {
      if (r.acceptanceContract?.schema !== 'openbot.benchmark.artifact.v1' || !r.seed) r.legacyUnverified = true;
    }
    // Preserve old records, but unverified length-based grades are not measurements.
    raw.totalPassed = raw.rounds.filter(r => !r.legacyUnverified && r.status === 'passed').length;
    raw.totalFailed = raw.rounds.filter(r => !r.legacyUnverified && r.status === 'failed').length;
    raw.measurementVersion = 2;
    if (raw.rounds.some(r => r.legacyUnverified)) {
      raw.difficultyByCapability = Object.fromEntries(CAPABILITIES.map(c => {
        const measured = raw.rounds.filter(r => r.capability === c && !r.legacyUnverified).at(-1);
        return [c, measured ? measured.difficulty : 'medium'];
      }));
      raw.currentDifficulty = raw.difficultyByCapability[raw.rounds.at(-1)?.capability] || 'medium';
    }
  }
  if (raw.measurementVersion !== 2) invalid();
  for (const [field, status] of [['totalPassed', 'passed'], ['totalFailed', 'failed']]) {
    if (!Number.isInteger(raw[field]) || raw[field] !== raw.rounds.filter(r => !r.legacyUnverified && r.status === status).length) invalid();
  }
  // Legacy files used one shared scalar. Preserve their last recorded level for each
  // capability without carrying an unrelated capability's last setting into it.
  if (!raw.difficultyByCapability) raw.difficultyByCapability = Object.fromEntries(CAPABILITIES.map(c => {
    const last = raw.rounds.filter(r => r.capability === c).at(-1);
    return [c, raw.rounds.at(-1)?.capability === c ? raw.currentDifficulty : last ? last.difficulty : 'medium'];
  }));
  return raw;
}

class BenchmarkBot {
  constructor({ file, dispatch, evaluate, getState, changed = () => {} }) {
    if (typeof file !== 'string' || !file) FAIL('INVALID_HOST', 'BenchmarkBot 需要持久化路径。');
    if (typeof dispatch !== 'function') FAIL('INVALID_HOST', '需要派单函数。');
    if (typeof evaluate !== 'function') FAIL('INVALID_HOST', '需要验收函数。');
    Object.assign(this, { file, dispatch, evaluate, getState: getState || (() => ({})), changed });
    this.state = initialState();
    this._diskDigest = null;
    this._scoring = new Map();
    this.reload();
  }

  save() {
    validateState(this.state);
    let current = null;
    try { current = fs.readFileSync(this.file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const digest = current === null ? null : crypto.createHash('sha256').update(current).digest('hex');
    if (digest !== this._diskDigest) FAIL('STATE_CONFLICT', '评分文件已变化，请重读后重试；原文件保持不变。');
    const text = JSON.stringify(this.state, null, 2) + '\n';
    const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, this.file);
      this._diskDigest = crypto.createHash('sha256').update(text).digest('hex');
    } finally { try { fs.unlinkSync(temporary); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  }

  get difficulty() { return this.state.currentDifficulty; }
  difficultyFor(capability) {
    if (!CAPABILITIES.includes(capability)) FAIL('UNKNOWN_CAPABILITY', `未知能力线：${capability}`);
    return this.state.difficultyByCapability[capability];
  }

  /** A corrupt/missing previously loaded file must never be silently replaced. */
  reload() {
    let text;
    try { text = fs.readFileSync(this.file, 'utf8'); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      if (this._diskDigest !== null) FAIL('STATE_MISSING', '评分文件丢失，拒绝覆盖。');
      return this;
    }
    let raw;
    try { raw = JSON.parse(text); } catch (_) { FAIL('STATE_INVALID', '评分文件损坏，原文件保持不变。'); }
    this.state = validateState(raw);
    this._diskDigest = crypto.createHash('sha256').update(text).digest('hex');
    return this;
  }

  async runRound(config) {
    this.reload();
    const capability = config?.capability || 'webgen';
    const cfg = validateConfig({ ...config, difficulty: config?.difficulty || this.difficultyFor(capability) });
    this.state.currentDifficulty = cfg.difficulty;
    this.state.difficultyByCapability[cfg.capability] = cfg.difficulty;
    const challenge = generateChallenge(cfg.capability, cfg.difficulty, cfg.seed || crypto.randomUUID());
    const round = {
      id: challenge.id, capability: cfg.capability, difficulty: cfg.difficulty, seed: challenge.seed,
      solverBotId: cfg.solverBotId, taskId: null, status: 'dispatching', createdAt: Date.now(),
      challengeText: challenge.taskText, acceptanceCriteria: challenge.acceptanceCriteria,
      constraints: challenge.constraints, acceptanceContract: challenge.acceptanceContract,
    };
    this.state.rounds.push(round);
    this.save(); // Journal intent before dispatch: an unknown outcome is not replayed.
    let result;
    try {
      result = await this.dispatch({ botId: cfg.solverBotId,
        title: `[Benchmark] ${cfg.capability}/${cfg.difficulty} #${this.state.rounds.length}`,
        instruction: challenge.taskText, challenge });
    } catch (e) {
      this.reload();
      const saved = this.state.rounds.find(r => r.id === round.id);
      saved.status = 'dispatch_unknown'; saved.dispatchError = { code: String(e.code || 'DISPATCH_ERROR') };
      this.save(); this.changed(saved); throw e;
    }
    this.reload();
    const saved = this.state.rounds.find(r => r.id === round.id);
    const taskId = result && (result.taskId || result.id);
    if (typeof taskId !== 'string' || !taskId || this.state.rounds.some(r => r.id !== saved.id && r.taskId === taskId)) {
      saved.status = 'dispatch_unknown'; this.save(); this.changed(saved);
      FAIL('DISPATCH_UNKNOWN', '派单回执缺失或重复；结果未知，不自动重放。');
    }
    saved.taskId = taskId; saved.status = 'dispatched'; this.save(); this.changed(saved);
    return saved;
  }

  /** Record only host-observed task metadata. Output text never enters this ledger. */
  recordTaskOutcome(taskId, outcome) {
    this.reload();
    const round = this.state.rounds.find(r => r.taskId === taskId);
    if (!round) FAIL('ROUND_NOT_FOUND', `未找到任务轮次：${taskId}`);
    if (!validOutcome(outcome) || Object.hasOwn(outcome, 'recordedAt'))
      FAIL('OUTCOME_INVALID', '任务终态元数据无效；完成任务必须绑定输出 SHA-256。');
    if (round.taskOutcome) {
      if (['status', 'outputSha256', 'completionStatus', 'resultPending', 'elapsedMs'].some(k => round.taskOutcome[k] !== outcome[k]))
        FAIL('OUTCOME_CONFLICT', '已有任务终态与新回执不一致，拒绝覆盖。');
      return round;
    }
    if (round.status !== 'dispatched') return round;
    round.taskOutcome = { ...outcome, recordedAt: Date.now() };
    const blocked = outcome.resultPending || ['unknown', 'unmet'].includes(outcome.completionStatus);
    round.status = outcome.status === 'done' && !blocked ? 'awaiting_verification'
      : outcome.status === 'failed' && !blocked ? 'execution_failed' : 'blocked';
    this.save(); this.changed(round);
    return round;
  }

  /** Synchronous evaluators remain synchronous; async evaluators return a Promise. */
  scoreRound(roundId, artifact, meta = {}) {
    this.reload();
    const round = this.state.rounds.find(r => r.id === roundId || r.taskId === roundId);
    if (!round) FAIL('ROUND_NOT_FOUND', `未找到轮次：${roundId}`);
    if (round.legacyUnverified) FAIL('VERIFICATION_REQUIRED', '旧轮次无可信验收契约，保留历史记录。');
    if (!SCORABLE.has(round.status)) return round;
    if (this._scoring.has(round.id)) return this._scoring.get(round.id);
    const verdict = this.evaluate(structuredClone(round), artifact, meta);
    if (verdict && typeof verdict.then === 'function') {
      const pending = Promise.resolve(verdict).then(v => this._commitScore(round.id, v))
        .finally(() => this._scoring.delete(round.id));
      this._scoring.set(round.id, pending);
      return pending;
    }
    return this._commitScore(round.id, verdict);
  }

  _commitScore(id, verdict) {
    if (!verdict || typeof verdict.passed !== 'boolean') FAIL('VERDICT_INVALID', '验收必须返回明确 passed 布尔值；未知结果不计分。');
    // JSON data only: do not retain an evaluator-owned mutable result.
    const savedVerdict = JSON.parse(JSON.stringify(verdict));
    this.reload();
    const round = this.state.rounds.find(r => r.id === id);
    if (!round || !SCORABLE.has(round.status)) return round;
    round.status = savedVerdict.passed ? 'passed' : 'failed';
    round.verdict = savedVerdict; round.scoredAt = Date.now();
    this.state[savedVerdict.passed ? 'totalPassed' : 'totalFailed']++;
    const current = this.difficultyFor(round.capability);
    let event;
    if (round.difficulty === current) {
      const idx = DIFFICULTIES.indexOf(current);
      const delta = this.shouldEscalate(round.capability) ? 1 : this.shouldDeescalate(round.capability) ? -1 : 0;
      const next = DIFFICULTIES[Math.max(0, Math.min(DIFFICULTIES.length - 1, idx + delta))];
      if (next !== current) {
        this.state.difficultyByCapability[round.capability] = next;
        event = { type: delta > 0 ? 'difficulty_up' : 'difficulty_down', capability: round.capability, from: current, to: next };
      }
    }
    this.state.currentDifficulty = this.difficultyFor(round.capability);
    this.save(); this.changed(round); if (event) this.changed(event);
    return round;
  }

  _hasStreak(capability, status, streak) {
    if (!Number.isInteger(streak) || streak < 1) return false;
    const recent = this.state.rounds.filter(r => r.capability === capability && !r.legacyUnverified).slice(-streak);
    return recent.length === streak && recent.every(r => r.status === status && r.difficulty === this.difficultyFor(capability));
  }
  shouldEscalate(capability, streak = 3) { return this._hasStreak(capability, 'passed', streak); }
  shouldDeescalate(capability, streak = 2) { return this._hasStreak(capability, 'failed', streak); }

  summary() {
    this.reload();
    const byCapability = {};
    const statusCounts = Object.fromEntries([...ROUND_STATUSES, 'legacy_unverified'].map(status => [status, 0]));
    const legacy = { total: 0, passed: 0, failed: 0 };
    for (const r of this.state.rounds) {
      const key = r.capability;
      if (r.legacyUnverified) {
        legacy.total++; if (TERMINAL.has(r.status)) legacy[r.status]++;
        statusCounts.legacy_unverified++;
        byCapability[key] ||= { passed: 0, failed: 0, dispatched: 0 };
        byCapability[key].legacy_unverified = (byCapability[key].legacy_unverified || 0) + 1;
        continue;
      }
      statusCounts[r.status]++;
      byCapability[key] = byCapability[key] || { passed: 0, failed: 0, dispatched: 0 };
      if (TERMINAL.has(r.status)) byCapability[key][r.status]++;
      else {
        if (r.status === 'dispatched') byCapability[key].dispatched++;
        else byCapability[key][r.status] = (byCapability[key][r.status] || 0) + 1;
      }
    }
    return { version: this.state.version, measurementVersion: this.state.measurementVersion, legacy, currentDifficulty: this.state.currentDifficulty,
      difficultyByCapability: { ...this.state.difficultyByCapability },
      totalRounds: this.state.rounds.length, totalPassed: this.state.totalPassed,
      totalFailed: this.state.totalFailed, byCapability, statusCounts, difficultyPath: DIFFICULTIES };
  }
}

module.exports = { BenchmarkBot, validateConfig, generateChallenge, DIFFICULTIES, DIFFICULTY_MODIFIERS, CAPABILITY_TASK_TEMPLATES };
