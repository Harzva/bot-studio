'use strict';

// BenchmarkBot：出题者。用 LLM 从能力基准包生成递增难度的挑战任务，
// 派发给解题 Bot，按确定性验收器评分，根据通过率自动升难或降难。
// 这是 RSI 循环的测量端——BenchmarkBot 出题，Solver 解题，失败驱动改进。

const crypto = require('node:crypto');

const DIFFICULTIES = ['easy', 'medium', 'hard', 'expert', 'extreme'];
const FAIL = (code, msg) => { throw Object.assign(new Error(msg), { code }); };

function validateConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config))
    FAIL('INVALID_CONFIG', 'BenchmarkBot 配置无效。');
  if (Object.keys(config).some(k => !['solverBotId', 'capability', 'difficulty', 'maxRounds', 'cooldownMs'].includes(k)))
    FAIL('INVALID_CONFIG', 'BenchmarkBot 配置含无效字段。');
  if (typeof config.solverBotId !== 'string' || !config.solverBotId.trim())
    FAIL('INVALID_CONFIG', '需要解题 Bot 的 ID。');
  const capability = config.capability || 'webgen';
  if (!['webgen', 'appgen', 'mediaops'].includes(capability))
    FAIL('INVALID_CONFIG', `未知能力线：${capability}。可选：webgen / appgen / mediaops。`);
  const difficulty = config.difficulty || 'medium';
  if (!DIFFICULTIES.includes(difficulty))
    FAIL('INVALID_CONFIG', `未知难度：${difficulty}。可选：${DIFFICULTIES.join(' / ')}。`);
  return {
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
    constraints: ['响应式布局（手机和桌面均可读）', '表单验证与错误提示', '暗色模式支持', '键盘导航完整', '本地化（中英文切换）'],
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

function generateChallenge(capability, difficulty, seed) {
  const mod = DIFFICULTY_MODIFIERS[difficulty];
  const tmpl = CAPABILITY_TASK_TEMPLATES[capability];
  if (!tmpl) FAIL('UNKNOWN_CAPABILITY', `未知能力线：${capability}`);
  const constraints = tmpl.constraints.slice(0, mod.constraintCount);
  const constraintText = constraints.map((c, i) => `${i + 1}. ${c}`).join('\n');
  const taskText = `${tmpl.base.replace('{requirement}', mod.sizeHint).replace('{appType}', capability === 'appgen' ? '命令行工具' : '应用').replace('{platform}', '已授权').replace('{topic}', '效率工具')}\n\n必须满足以下 ${constraints.length} 条约束：\n${constraintText}\n\n难度：${difficulty}。验收标准：${tmpl.acceptance}`;
  return {
    id: 'bench_' + crypto.randomUUID(),
    capability, difficulty, seed,
    taskText,
    constraints,
    acceptanceCriteria: tmpl.acceptance,
    generatedAt: Date.now(),
  };
}

class BenchmarkBot {
  constructor({ file, dispatch, evaluate, getState, changed = () => {} }) {
    if (typeof file !== 'string' || !file) FAIL('INVALID_HOST', 'BenchmarkBot 需要持久化路径。');
    if (typeof dispatch !== 'function') FAIL('INVALID_HOST', '需要派单函数。');
    if (typeof evaluate !== 'function') FAIL('INVALID_HOST', '需要验收函数。');
    this.file = file;
    this.dispatch = dispatch;
    this.evaluate = evaluate;
    this.getState = getState || (() => ({}));
    this.changed = changed;
    this.state = { version: 1, rounds: [], currentDifficulty: 'medium', totalPassed: 0, totalFailed: 0 };
    try {
      if (require('node:fs').existsSync(file)) {
        const raw = JSON.parse(require('node:fs').readFileSync(file, 'utf8'));
        if (raw.version !== 1 || !Array.isArray(raw.rounds)) FAIL('STATE_INVALID', '评分文件无效。');
        this.state = raw;
      }
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }

  save() {
    require('node:fs').writeFileSync(this.file, JSON.stringify(this.state, null, 2) + '\n');
  }

  get difficulty() { return this.state.currentDifficulty; }

  /** 从磁盘重读状态（外部修改如手动评分、CLI 直写后同步内存副本）。 */
  reload() {
    try {
      const raw = JSON.parse(require('node:fs').readFileSync(this.file, 'utf8'));
      if (raw.version === 1 && Array.isArray(raw.rounds)) this.state = raw;
    } catch (_) {}
    return this;
  }

  /** 生成一道挑战题并派发给解题 Bot。返回挑战对象。 */
  async runRound(config) {
    this.reload();
    const cfg = validateConfig({ ...config, difficulty: config?.difficulty || this.state.currentDifficulty });
    this.state.currentDifficulty = cfg.difficulty;
    const seed = crypto.randomUUID();
    const challenge = generateChallenge(cfg.capability, cfg.difficulty, seed);
    const round = {
      id: challenge.id,
      capability: cfg.capability,
      difficulty: cfg.difficulty,
      solverBotId: cfg.solverBotId,
      taskId: null,
      status: 'dispatched',
      createdAt: Date.now(),
      challengeText: challenge.taskText,
      acceptanceCriteria: challenge.acceptanceCriteria,
      constraints: challenge.constraints,
    };
    const dispatchResult = await this.dispatch({
      botId: cfg.solverBotId,
      title: `[Benchmark] ${cfg.capability}/${cfg.difficulty} #${this.state.rounds.length + 1}`,
      instruction: challenge.taskText,
    });
    round.taskId = dispatchResult.taskId || dispatchResult.id || null;
    this.state.rounds.push(round);
    this.save();
    this.changed(round);
    return round;
  }

  /** 验收已完成的挑战并更新难度。由外部在任务终态时调用。 */
  scoreRound(roundId, artifact, meta = {}) {
    const round = this.state.rounds.find(r => r.id === roundId || r.taskId === roundId);
    if (!round) FAIL('ROUND_NOT_FOUND', `未找到轮次：${roundId}`);
    if (round.status !== 'dispatched') return round;
    const verdict = this.evaluate(round, artifact, meta);
    round.status = verdict.passed ? 'passed' : 'failed';
    round.verdict = verdict;
    round.scoredAt = Date.now();
    if (verdict.passed) {
      this.state.totalPassed++;
      this._escalate(round.capability);
    } else {
      this.state.totalFailed++;
      this._deescalate(round.capability);
    }
    this.save();
    this.changed(round);
    return round;
  }

  _escalate(capability) {
    const key = 'currentDifficulty';
    const idx = DIFFICULTIES.indexOf(this.state.currentDifficulty);
    if (idx < DIFFICULTIES.length - 1) {
      this.state.currentDifficulty = DIFFICULTIES[idx + 1];
      this.changed({ type: 'difficulty_up', capability, from: DIFFICULTIES[idx], to: this.state.currentDifficulty });
    }
  }

  _deescalate(capability) {
    const idx = DIFFICULTIES.indexOf(this.state.currentDifficulty);
    if (idx > 0) {
      this.state.currentDifficulty = DIFFICULTIES[idx - 1];
      this.changed({ type: 'difficulty_down', capability, from: DIFFICULTIES[idx], to: this.state.currentDifficulty });
    }
  }

  /** 连续通过 N 轮才升难；连续失败 M 轮才降难（防抖）。 */
  shouldEscalate(capability, streak = 3) {
    const recent = this.state.rounds.filter(r => r.capability === capability && r.status === 'passed').slice(-streak);
    return recent.length >= streak;
  }

  shouldDeescalate(capability, streak = 2) {
    const recent = this.state.rounds.filter(r => r.capability === capability && r.status === 'failed').slice(-streak);
    return recent.length >= streak;
  }

  summary() {
    this.reload();
    const byCapability = {};
    for (const r of this.state.rounds) {
      const key = r.capability;
      byCapability[key] = byCapability[key] || { passed: 0, failed: 0, dispatched: 0 };
      if (r.status === 'passed') byCapability[key].passed++;
      else if (r.status === 'failed') byCapability[key].failed++;
      else byCapability[key].dispatched++;
    }
    return { version: this.state.version, currentDifficulty: this.state.currentDifficulty,
      totalRounds: this.state.rounds.length, totalPassed: this.state.totalPassed,
      totalFailed: this.state.totalFailed, byCapability, difficultyPath: DIFFICULTIES };
  }
}

module.exports = { BenchmarkBot, validateConfig, generateChallenge, DIFFICULTIES, DIFFICULTY_MODIFIERS, CAPABILITY_TASK_TEMPLATES };
