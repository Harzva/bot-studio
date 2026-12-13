'use strict';

const os = require('node:os');
const path = require('node:path');

const AGENT_LOGIN_HINTS = Object.freeze({
  codex: Object.freeze({
    label: 'Codex',
    loginCommand: 'codex login',
    installCommand: 'npm install -g @openai/codex',
    authHintZh: '可在 Bot Studio 中点击「登录 Codex」重新登录，或在终端执行 `codex login`。',
    authHintEn: 'Click "Sign in to Codex" in Bot Studio or run `codex login` in Terminal.'
  }),
  claude: Object.freeze({
    label: 'Claude Code',
    loginCommand: 'claude login',
    installCommand: 'npm install -g @anthropic-ai/claude-code',
    authHintZh: '请在终端执行 `claude login` 重新授权，或在设置中核对 Anthropic API 凭据。',
    authHintEn: 'Run `claude login` in Terminal or verify your Anthropic API credentials.'
  }),
  gemini: Object.freeze({
    label: 'Gemini CLI',
    loginCommand: 'gemini',
    installCommand: 'npm install -g @google/gemini-cli',
    authHintZh: '请在终端启动 `gemini` 完成 Google 登录，或检查 `GEMINI_API_KEY` 配置。',
    authHintEn: 'Run `gemini` in Terminal to sign in with Google or check `GEMINI_API_KEY`.'
  }),
  kimi: Object.freeze({
    label: 'Kimi CLI',
    loginCommand: 'kimi login',
    installCommand: 'pip install kimi-cli',
    authHintZh: '请在终端执行 `kimi login` 重新登录，或检查 Moonshot / Kimi 凭据。',
    authHintEn: 'Run `kimi login` in Terminal or check your Kimi / Moonshot credentials.'
  }),
  qwen: Object.freeze({
    label: 'Qwen Code',
    loginCommand: 'qwen',
    installCommand: 'npm install -g @qwen-code/qwen-code',
    authHintZh: '请在终端启动 `qwen` 完成账号授权，或检查通义千问 API 凭据。',
    authHintEn: 'Run `qwen` in Terminal to re-authenticate or check API credentials.'
  }),
  opencode: Object.freeze({
    label: 'OpenCode',
    loginCommand: 'opencode auth login',
    installCommand: 'npm install -g opencode-ai',
    authHintZh: '请在终端执行 `opencode auth login` 重新配置或登录模型提供商凭据。',
    authHintEn: 'Run `opencode auth login` in Terminal to refresh your provider credentials.'
  }),
  grok: Object.freeze({
    label: 'Grok CLI',
    loginCommand: 'grok',
    installCommand: '',
    authHintZh: '请在终端运行 `grok` 重新登录，或检查 xAI `GROK_API_KEY` / `XAI_API_KEY`。',
    authHintEn: 'Run `grok` in Terminal to re-authenticate or check `XAI_API_KEY`.'
  }),
  copilot: Object.freeze({
    label: 'GitHub Copilot CLI',
    loginCommand: 'copilot /login',
    installCommand: 'npm install -g @github/copilot',
    authHintZh: '请在终端运行 `copilot` 并执行 `/login` 重新完成 GitHub 授权。',
    authHintEn: 'Run `copilot` in Terminal and use `/login` to re-authenticate with GitHub.'
  }),
  cline: Object.freeze({
    label: 'Cline CLI',
    loginCommand: 'cline auth',
    installCommand: 'npm install -g cline',
    authHintZh: '请在终端执行 `cline auth` 重新配置或刷新模型凭据。',
    authHintEn: 'Run `cline auth` in Terminal to update your model credentials.'
  }),
  aider: Object.freeze({
    label: 'Aider',
    loginCommand: 'aider --check-update',
    installCommand: 'pip install aider-chat',
    authHintZh: '请检查 `.env` 或系统环境变量中的模型 API Key 是否有效或已过期。',
    authHintEn: 'Verify that the configured model API key in your environment or `.env` is valid.'
  }),
  goose: Object.freeze({
    label: 'Goose',
    loginCommand: 'goose configure',
    installCommand: 'brew install block/goose/goose',
    authHintZh: '请在终端执行 `goose configure` 重新配置并验证模型提供商凭据。',
    authHintEn: 'Run `goose configure` in Terminal to refresh provider credentials.'
  }),
  amp: Object.freeze({
    label: 'Amp',
    loginCommand: 'amp login',
    installCommand: 'npm install -g @sourcegraph/amp',
    authHintZh: '请在终端执行 `amp login` 重新登录账号。',
    authHintEn: 'Run `amp login` in Terminal to sign back in.'
  }),
  'cursor-agent': Object.freeze({
    label: 'Cursor Agent',
    loginCommand: 'cursor-agent login',
    installCommand: 'curl https://cursor.com/install -fsS | bash',
    authHintZh: '请在终端执行 `cursor-agent login` 重新完成 Cursor 账号授权。',
    authHintEn: 'Run `cursor-agent login` in Terminal to refresh Cursor authentication.'
  }),
  codebuddy: Object.freeze({
    label: 'CodeBuddy',
    loginCommand: 'codebuddy login',
    installCommand: 'npm install -g @tencent-ai/codebuddy-code',
    authHintZh: '请在终端执行 `codebuddy login`（或启动 `codebuddy`）重新登录账号。',
    authHintEn: 'Run `codebuddy login` in Terminal to sign back in.'
  }),
  agy: Object.freeze({
    label: 'Antigravity',
    loginCommand: 'agy',
    installCommand: '',
    authHintZh: '请打开 Antigravity 重新登录账号后，再恢复该任务。',
    authHintEn: 'Open Antigravity to sign back in, then retry the task.'
  }),
  pi: Object.freeze({
    label: 'Pi',
    loginCommand: '',
    installCommand: '',
    authHintZh: '请检查 Pi 执行器所使用的模型提供商凭据或账号登录状态。',
    authHintEn: 'Check the model provider credentials configured for Pi.'
  }),
  openclaw: Object.freeze({
    label: 'OpenClaw',
    loginCommand: 'openclaw gateway status',
    installCommand: '',
    authHintZh: '请检查 OpenClaw Gateway 令牌与登录配置。',
    authHintEn: 'Verify OpenClaw Gateway token and authentication settings.'
  }),
  workbuddy: Object.freeze({
    label: 'WorkBuddy',
    loginCommand: '',
    installCommand: '',
    authHintZh: '请打开 WorkBuddy 桌面客户端确认原生登录态与 ACP 桥接就绪后重试。',
    authHintEn: 'Open WorkBuddy Desktop to verify native sign-in and ACP bridge readiness, then retry.'
  }),
  hermes: Object.freeze({
    label: 'Hermes',
    loginCommand: 'hermes',
    installCommand: '',
    authHintZh: '请在终端运行 `hermes` 检查账号授权或本地配置文件后重试。',
    authHintEn: 'Run `hermes` in Terminal to verify account authentication or config, then retry.'
  }),
  zcode: Object.freeze({
    label: 'ZCode',
    loginCommand: 'zcode-agent',
    installCommand: '',
    authHintZh: '请在终端检查 `zcode-agent` 登录态或模型服务凭据后重试。',
    authHintEn: 'Check `zcode-agent` sign-in or model provider credentials in Terminal, then retry.'
  }),
  muse: Object.freeze({
    label: 'Muse Code',
    loginCommand: 'muse',
    installCommand: '',
    authHintZh: '请在终端运行 `muse` 重新登录或核对模型提供商凭据后重试。',
    authHintEn: 'Run `muse` in Terminal to sign back in or verify provider credentials, then retry.'
  })
});

function isDefaultCodexHomePath(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return true;
  if (trimmed === '~/.codex' || trimmed === '~/.codex/') return true;
  const defaultPath = path.resolve(path.join(os.homedir(), '.codex'));
  return path.resolve(trimmed) === defaultPath;
}

function buildCodexLoginCommand(codexHomePath) {
  const raw = String(codexHomePath || '').trim();
  if (!raw || isDefaultCodexHomePath(raw)) {
    return 'codex login';
  }
  const escaped = raw.replace(/(["$`\\])/g, '\\$1');
  return `CODEX_HOME="${escaped}" codex login`;
}

function inferAgentId({ agentId, executorId, combinedText } = {}) {
  const explicit = String(agentId || '').trim().toLowerCase();
  if (explicit) return explicit;
  const exec = String(executorId || '').trim().toLowerCase();
  if (exec.startsWith('agent:')) return exec.slice(6);
  const text = String(combinedText || '');
  if (/api\.openai\.com|\bcodex\b|CODEX_HOME/i.test(text)) return 'codex';
  if (/\bclaude\b|anthropic/i.test(text)) return 'claude';
  if (/\bgemini\b|generativelanguage/i.test(text)) return 'gemini';
  if (/\bkimi\b|moonshot/i.test(text)) return 'kimi';
  if (/\bopencode\b/i.test(text)) return 'opencode';
  if (/\bgrok\b|api\.x\.ai/i.test(text)) return 'grok';
  if (/\bqwen\b|dashscope/i.test(text)) return 'qwen';
  if (/\bantigravity\b|\bagy\b/i.test(text)) return 'agy';
  if (/\bopenclaw\b/i.test(text)) return 'openclaw';
  if (/\bworkbuddy\b/i.test(text)) return 'workbuddy';
  if (/\bhermes\b/i.test(text)) return 'hermes';
  if (/\bzcode(?:-agent)?\b/i.test(text)) return 'zcode';
  if (/\bmuse(?:\s*code)?\b/i.test(text)) return 'muse';
  return '';
}

function clipOneLine(text, maxLen = 500) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
}

function resolveCandidateExecutorMeta(bot) {
  const execId = String(bot?.executorBinding?.executorId || (bot?.agent?.id ? 'agent:' + bot.agent.id : '') || '').trim();
  const agentId = execId.startsWith('agent:')
    ? execId.slice(6).trim().toLowerCase()
    : String(bot?.agent?.id || '').trim().toLowerCase();
  const transport = String(bot?.executorBinding?.transport || bot?.agent?.transport || '').trim().toLowerCase();
  const codexHomeId = String(bot?.executorBinding?.codexHomeId || bot?.agent?.codexHomeId || '').trim();
  const hint = AGENT_LOGIN_HINTS[agentId] || null;
  let executorLabel = '';
  if (agentId) {
    const baseLabel = (hint && hint.label) || String(bot?.agent?.name || agentId).trim();
    const transportTag = transport === 'appserver'
      ? 'App Server'
      : transport === 'acp'
        ? 'ACP'
        : (transport === 'cli' ? 'CLI' : '');
    executorLabel = transportTag ? `${baseLabel} ${transportTag}` : baseLabel;
  } else if (execId === 'dsh' || String(bot?.harness || '').trim().toLowerCase() === 'dsh') {
    executorLabel = bot?.model ? `DSH · ${bot.model}` : 'DSH';
  } else if (bot?.smartRouteMode) {
    executorLabel = bot?.model ? `智能通道 · ${bot.model}` : '智能通道';
  } else if (bot?.model) {
    executorLabel = String(bot.model).trim();
  } else {
    executorLabel = '已配置通道';
  }
  return { execId, agentId, transport, codexHomeId, executorLabel };
}

function pickAlternativeWorkerBots(bots, opts = {}) {
  const list = Array.isArray(bots) ? bots : [];
  const failedBotId = String(opts.failedBotId || '').trim();
  const delegatorBotId = String(opts.delegatorBotId || '').trim();
  const preferredAgentId = String(opts.preferredAgentId || '').trim().toLowerCase();
  const failedCodexHomeId = String(opts.failedCodexHomeId || '').trim();
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? Math.min(opts.limit, 3) : 3;

  const candidates = [];
  for (let idx = 0; idx < list.length; idx++) {
    const bot = list[idx];
    if (!bot || typeof bot !== 'object') continue;
    const id = String(bot.id || '').trim();
    const name = String(bot.name || '').trim();
    if (!id || !name) continue;
    if (bot.deleted === true || bot.hidden === true || bot.archivedAt || bot.deletedAt || bot.revokedAt ||
        bot.unsupportedReason || bot.executorReviewNeeded) continue;
    if (failedBotId && id === failedBotId) continue;
    if (delegatorBotId && id === delegatorBotId) continue;
    if (bot.executorState && bot.executorState.status === 'unknown') continue;

    const configured = Boolean(
      (bot.agent && bot.agent.id) ||
      (bot.executorBinding && bot.executorBinding.executorId) ||
      bot.model ||
      bot.providerId ||
      bot.smartRouteMode
    );
    if (!configured) continue;

    const meta = resolveCandidateExecutorMeta(bot);
    const sameAgent = Boolean(preferredAgentId && meta.agentId && meta.agentId === preferredAgentId);
    let score = 40;
    if (sameAgent && ((meta.codexHomeId && meta.codexHomeId !== failedCodexHomeId) || meta.transport === 'appserver')) {
      score = 100;
    } else if (sameAgent) {
      score = 80;
    } else if (meta.agentId) {
      score = 60;
    }

    candidates.push({
      id,
      name,
      executorLabel: meta.executorLabel,
      agentId: meta.agentId,
      transport: meta.transport,
      sameAgent,
      _score: score,
      _idx: idx
    });
  }

  candidates.sort((a, b) => (b._score - a._score) || (a._idx - b._idx));
  return candidates.slice(0, limit).map(({ id, name, executorLabel, agentId, transport, sameAgent }) => ({
    id,
    name,
    executorLabel,
    agentId,
    transport,
    sameAgent
  }));
}

function sanitizeAlternativeBots(rawAlts) {
  if (!Array.isArray(rawAlts)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawAlts) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    const name = String(item.name || '').trim();
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name,
      executorLabel: String(item.executorLabel || '').trim(),
      agentId: String(item.agentId || '').trim().toLowerCase(),
      transport: String(item.transport || '').trim().toLowerCase(),
      sameAgent: Boolean(item.sameAgent)
    });
    if (out.length >= 3) break;
  }
  return out;
}

function buildSwitchExecutorDetail(alternativeBots, botName) {
  const targetLabel = botName ? `「${botName}」` : '当前 Bot';
  if (Array.isArray(alternativeBots) && alternativeBots.length > 0) {
    const names = alternativeBots.map((b) => `「${b.name}${b.executorLabel ? `（${b.executorLabel}）` : ''}」`).join('、');
    return `点击下方直接改派给其他可用 Bot（如 ${names}）继续完成原任务，或点击「更换 ${targetLabel} 的执行器…」改用 Codex App Server / Claude / DSH 等其他执行器`;
  }
  return `点击「更换 ${targetLabel} 的执行器…」改用 Codex App Server / Claude / Gemini / DSH 等其他可用执行器，或让主 Bot 改派目录里其他已就绪的 Bot 继续完成`;
}

function diagnoseAgentFailure({
  error = '',
  errorCode = '',
  agentId = '',
  executorId = '',
  transport = '',
  botName = '',
  codexHomePath = '',
  codexHomeLabel = '',
  alternativeBots = []
} = {}) {
  const rawError = typeof error === 'string'
    ? error
    : String((error && (error.message || error.error || '')) || '');
  const code = String(errorCode || (error && error.code) || '').trim();
  const combined = `${code} ${rawError}`.trim();
  const normalizedAgentId = inferAgentId({ agentId, executorId, combinedText: combined });
  const hint = AGENT_LOGIN_HINTS[normalizedAgentId] || null;
  const agentDisplay = (hint && hint.label) || String(botName || normalizedAgentId || '执行器').trim();
  const isNativeAgent = Boolean(normalizedAgentId || String(executorId || '').startsWith('agent:'));
  const homeDesc = String(codexHomeLabel || '').trim()
    || (codexHomePath && !isDefaultCodexHomePath(codexHomePath) ? path.basename(codexHomePath) || codexHomePath : '默认 ~/.codex');
  const alts = sanitizeAlternativeBots(alternativeBots);
  const switchDetail = buildSwitchExecutorDetail(alts, botName);

  const finalize = (payload) => {
    const options = Array.isArray(payload.options) ? payload.options : [];
    const stepsZh = options.map((opt) => `${opt.labelZh}：${opt.detailZh}`);
    return {
      ...payload,
      options,
      stepsZh,
      solutionZh: payload.solutionZh || (stepsZh.join('；') + '。'),
      alternativeBots: alts
    };
  };

  // An empty ACP turn does not prove failure before dispatch. It also does not
  // imply an invalid account or permit retrying against another model.
  if (code === 'ACP_EMPTY_REPLY' || code === 'ACP_EMPTY_TEXT' || /ACP 智能体没有返回文本/.test(rawError)) {
    return finalize({
      category: 'outcome_unknown', code: 'ACP_EMPTY_REPLY',
      titleZh: `${agentDisplay} 未返回正文`,
      causeZh: '请求已发出。无法据此判断任务是否执行，未自动重发或切换模型。',
      options: [{ id: 'review_and_unlock', labelZh: '核查上一轮',
        detailZh: '先核对任务记录和实际变更。打开该 Bot，在输入区旁选择「核查上一轮」，确认后再决定是否发起新任务。' }],
      loginCommand: '', installCommand: '', supportsCodexLogin: false,
      agentId: normalizedAgentId, transport: 'acp', codexHomePath: '', codexHomeLabel: ''
    });
  }

  // 0. Executor outcome unknown / cleanup blocked (requires manual review to unlock)
  if (
    /^(?:EXECUTOR_OUTCOME_UNKNOWN|AGENT_CLEANUP_FAILED|EXECUTOR_CLEANUP_TIMEOUT|EXECUTOR_COMMIT_UNKNOWN)$/.test(code) ||
    /\b(?:EXECUTOR_OUTCOME_UNKNOWN|AGENT_CLEANUP_FAILED|EXECUTOR_CLEANUP_TIMEOUT|EXECUTOR_COMMIT_UNKNOWN)\b|上一轮执行结果未知|执行器清理(?:失败|未确认)/.test(combined)
  ) {
    return finalize({
      category: 'outcome_unknown',
      code: code || 'EXECUTOR_OUTCOME_UNKNOWN',
      titleZh: `${agentDisplay} 上一轮结果待核对（防重保护锁定）`,
      causeZh: `${agentDisplay} 上一轮执行中断或清理未确认，为防止重复执行已暂停新派单；重新登录不会解除该锁定。`,
      options: [
        {
          id: 'review_and_unlock',
          labelZh: '方案 1 · 核查上一轮结果并解锁',
          detailZh: `先核对 ${botName ? `「${botName}」` : agentDisplay} 上一轮任务的实际输出与文件变更，再点击输入区旁的「核查上一轮」，填写核对记录、勾选确认并点击「记录核对结果」即可恢复空闲`
        },
        {
          id: 'switch_executor_or_bot',
          labelZh: '方案 2 · 改派其他空闲可用 Bot 继续完成',
          detailZh: switchDetail
        },
        {
          id: 'switch_account',
          labelZh: '方案 3 · 切换其他已就绪 Bot 或通道处理新任务',
          detailZh: '若原任务仍在核查中，可先使用其他未锁定的 Bot 或备用模型通道继续当前工作，互不影响'
        }
      ],
      loginCommand: '',
      installCommand: hint ? hint.installCommand : '',
      supportsCodexLogin: false,
      agentId: normalizedAgentId,
      transport: String(transport || ''),
      codexHomePath: String(codexHomePath || ''),
      codexHomeLabel: normalizedAgentId === 'codex' ? homeDesc : ''
    });
  }

  // 1. Authentication / 401 / 403 / expired session
  if (
    code !== 'ACP_AUTH_NOT_REQUIRED' && (
      /^(?:AGENT_AUTH_REQUIRED|ACP_AUTH_REQUIRED|AUTH_UNAUTHORIZED)$/.test(code) ||
      /\b(?:401|403)\b|unauthorized|unauthenticated|missing bearer|basic authentication|invalid[_ ]api[_ ]key|authentication_error|auth(?:entication|orization)?\s*(?:is\s+)?required|login_required|token[_ ]?expired|refresh[_ ]?token|re-?authenticate|not\s+(?:logged|signed)\s+in|please run\s+\/login|need to log in|sign in required|subscription required|未登录|需要登录|登录已失效|授权已失效|授权失效|凭据失效|凭据被拒绝|AGENT_AUTH_REQUIRED|ACP_AUTH_REQUIRED|AUTH_UNAUTHORIZED/i.test(combined)
    )
  ) {
    if (normalizedAgentId === 'codex') {
      const loginCommand = buildCodexLoginCommand(codexHomePath);
      return finalize({
        category: 'auth_401',
        code: 'AGENT_AUTH_REQUIRED',
        titleZh: 'Codex 未登录或授权已失效 (401)',
        causeZh: `${agentDisplay}（${homeDesc}）未登录、缺少 auth.json 或登录凭据已失效 (401)。`,
        options: [
          {
            id: 'relogin',
            labelZh: '方案 1 · 重新登录',
            detailZh: `点击下方「登录 Codex」重新登录当前目录（${homeDesc}），或在终端执行 \`${loginCommand}\` 完成授权后再重发原任务`
          },
          {
            id: 'switch_executor_or_bot',
            labelZh: '方案 2 · 换执行器或改派其他可用 Bot',
            detailZh: switchDetail
          },
          {
            id: 'switch_account',
            labelZh: '方案 3 · 换其他账号',
            detailZh: '点击下方「切换至已登录账号」、「复用已有登录 (ln -s)」或「选择 Codex 账号…」，改用本机其他已登录 Codex Home 后继续完成'
          }
        ],
        loginCommand,
        installCommand: hint.installCommand,
        supportsCodexLogin: true,
        agentId: 'codex',
        transport: String(transport || ''),
        codexHomePath: String(codexHomePath || ''),
        codexHomeLabel: homeDesc
      });
    }

    if (hint && hint.loginCommand) {
      return finalize({
        category: 'auth_401',
        code: 'AGENT_AUTH_REQUIRED',
        titleZh: `${hint.label} 未登录或授权已失效 (401)`,
        causeZh: `${agentDisplay} 当前登录态缺失、令牌已过期，或凭据未被服务接受 (401/403)。`,
        options: [
          {
            id: 'relogin',
            labelZh: '方案 1 · 重新登录',
            detailZh: `在终端执行 \`${hint.loginCommand}\` 重新登录并刷新 ${hint.label} 授权凭据后重发`
          },
          {
            id: 'switch_executor_or_bot',
            labelZh: '方案 2 · 换执行器或改派其他可用 Bot',
            detailZh: switchDetail
          },
          {
            id: 'switch_account',
            labelZh: '方案 3 · 换其他账号或模型通道',
            detailZh: `更新 ${hint.label} 的其他可用 API Key / 账号凭据，或切换到已配置好的模型通道继续完成`
          }
        ],
        loginCommand: hint.loginCommand,
        installCommand: hint.installCommand,
        supportsCodexLogin: false,
        agentId: normalizedAgentId,
        transport: String(transport || ''),
        codexHomePath: String(codexHomePath || ''),
        codexHomeLabel: String(codexHomeLabel || '')
      });
    }

    return finalize({
      category: 'auth_401',
      code: 'AGENT_AUTH_REQUIRED',
      titleZh: '未登录或授权凭据已失效 (401/403)',
      causeZh: `${agentDisplay} 未登录或认证凭据已失效，请求被上游拒绝 (401/403)。`,
      options: [
        {
          id: 'relogin',
          labelZh: '方案 1 · 重新登录或更新密钥',
          detailZh: isNativeAgent
            ? `重新登录 ${agentDisplay} 账号或刷新当前本地会话凭据后重发`
            : '打开「设置 → 模型连接」检查并更新当前提供商的有效 API Key 后重发'
        },
        {
          id: 'switch_executor_or_bot',
          labelZh: '方案 2 · 换执行器或改派其他可用 Bot',
          detailZh: switchDetail
        },
        {
          id: 'switch_account',
          labelZh: '方案 3 · 换其他账号或模型通道',
          detailZh: '切换至其他有权限、已就绪的模型账号或 DSH/智能通道继续完成任务'
        }
      ],
      loginCommand: '',
      installCommand: hint ? hint.installCommand : '',
      supportsCodexLogin: false,
      agentId: normalizedAgentId,
      transport: String(transport || ''),
      codexHomePath: String(codexHomePath || ''),
      codexHomeLabel: String(codexHomeLabel || '')
    });
  }

  // 2. Quota / balance / 429
  if (
    /^(?:QUOTA_OR_RATE_LIMIT)$/.test(code) ||
    /\b(?:429|402)\b|quota|insufficient[_ ]?(?:quota|balance)|rate[_ ]?limit|too many requests|usageLimitExceeded|sessionBudgetExceeded|rateLimitExceeded|额度|余额不足|限流/i.test(combined)
  ) {
    return finalize({
      category: 'quota_429',
      code: 'QUOTA_OR_RATE_LIMIT',
      titleZh: '额度耗尽或触发限流 (429/402)',
      causeZh: `${agentDisplay} 当前账号额度已用尽或短时请求触发限流（并非账号未登录）。`,
      options: [
        {
          id: 'retry_after_cooldown',
          labelZh: '方案 1 · 等待限流冷却或补足额度后重发',
          detailZh: `若仅触发短时并发/TPM 限流，可等待几十秒后点击「填入原消息重发」，或为 ${agentDisplay} 当前账号充值恢复`
        },
        {
          id: 'switch_executor_or_bot',
          labelZh: '方案 2 · 换执行器或改派其他可用 Bot',
          detailZh: switchDetail
        },
        {
          id: 'switch_account',
          labelZh: '方案 3 · 换其他有余量的账号',
          detailZh: normalizedAgentId === 'codex'
            ? '点击下方「切换至已登录账号」或「选择 Codex 账号…」，切换至其他仍有余量的 Codex Home 后继续完成'
            : '打开「设置 → 模型连接」或切换至其他有额度的账号/备用模型通道后继续完成'
        }
      ],
      loginCommand: '',
      installCommand: hint ? hint.installCommand : '',
      supportsCodexLogin: normalizedAgentId === 'codex',
      agentId: normalizedAgentId,
      transport: String(transport || ''),
      codexHomePath: String(codexHomePath || ''),
      codexHomeLabel: normalizedAgentId === 'codex' ? homeDesc : ''
    });
  }

  // 3. Codex Home binding / directory missing
  if (/^(?:CODEX_HOME_REQUIRED|CODEX_HOME_UNAVAILABLE|CODEX_HOME_CHANGED)$/.test(code) ||
      /\b(?:CODEX_HOME_REQUIRED|CODEX_HOME_UNAVAILABLE|CODEX_HOME_CHANGED)\b/.test(combined)) {
    const loginCommand = buildCodexLoginCommand(codexHomePath);
    return finalize({
      category: 'codex_home_required',
      code: code || 'CODEX_HOME_REQUIRED',
      titleZh: 'Codex 账号目录缺失或未就绪',
      causeZh: `${agentDisplay} 绑定的 Codex Home 目录不可用、已变更或缺少登录信息。`,
      options: [
        {
          id: 'relogin',
          labelZh: '方案 1 · 重新登录或初始化目录',
          detailZh: `点击「登录 Codex」（或在终端运行 \`${loginCommand}\`）重新初始化授权后重发`
        },
        {
          id: 'switch_executor_or_bot',
          labelZh: '方案 2 · 换执行器或改派其他可用 Bot',
          detailZh: switchDetail
        },
        {
          id: 'switch_account',
          labelZh: '方案 3 · 换其他可用 Codex 账号目录',
          detailZh: '点击下方「选择 Codex 账号…」为该 Bot 重新绑定本机已就绪的 Codex Home 目录'
        }
      ],
      loginCommand,
      installCommand: (AGENT_LOGIN_HINTS.codex && AGENT_LOGIN_HINTS.codex.installCommand) || '',
      supportsCodexLogin: true,
      agentId: 'codex',
      transport: String(transport || ''),
      codexHomePath: String(codexHomePath || ''),
      codexHomeLabel: homeDesc
    });
  }

  // 4. Binary / CLI not installed
  if (
    /^(?:BOT_EXECUTOR_UNAVAILABLE|CODEX_RUNTIME_UNAVAILABLE)$/.test(code) ||
    /ENOENT|not installed|未安装|未检测到(?:这个执行器|执行器| Codex|命令行)|BOT_EXECUTOR_UNAVAILABLE|CODEX_RUNTIME_UNAVAILABLE/i.test(combined)
  ) {
    const installCmd = (hint && hint.installCommand) || (normalizedAgentId === 'codex' ? 'npm install -g @openai/codex' : '');
    return finalize({
      category: 'binary_missing',
      code: 'BOT_EXECUTOR_UNAVAILABLE',
      titleZh: `${agentDisplay} 命令行程序未安装`,
      causeZh: `本机找不到 ${agentDisplay} 的可执行文件。`,
      options: [
        {
          id: 'install_cli',
          labelZh: '方案 1 · 安装当前执行器命令行并重测',
          detailZh: installCmd
            ? `复制并在终端运行 \`${installCmd}\` 安装 ${agentDisplay}，随后点击「重新检测并填入消息」`
            : `确认本机已安装 ${agentDisplay} 并加入 PATH 后重新检测`
        },
        {
          id: 'switch_executor_or_bot',
          labelZh: '方案 2 · 换其他已安装执行器或改派可用 Bot',
          detailZh: switchDetail
        },
        {
          id: 'switch_account',
          labelZh: '方案 3 · 切换模型通道或云端/API 账号',
          detailZh: '若暂时不便在本机安装命令行，可改用 DSH / 智能通道或已配置 API 账号的模型 Bot 继续完成任务'
        }
      ],
      loginCommand: hint ? hint.loginCommand : '',
      installCommand: installCmd,
      supportsCodexLogin: false,
      agentId: normalizedAgentId,
      transport: String(transport || ''),
      codexHomePath: '',
      codexHomeLabel: ''
    });
  }

  // 5. OpenClaw Gateway unavailable
  if (code === 'OPENCLAW_GATEWAY_UNAVAILABLE' || /OPENCLAW_GATEWAY_UNAVAILABLE|OpenClaw Gateway/i.test(combined)) {
    return finalize({
      category: 'openclaw_gateway_unavailable',
      code: 'OPENCLAW_GATEWAY_UNAVAILABLE',
      titleZh: 'OpenClaw Gateway 未连接',
      causeZh: '未能连接到本机 OpenClaw Gateway 服务（连接被拒绝或网关未启动）。',
      options: [
        {
          id: 'restart_gateway',
          labelZh: '方案 1 · 启动或恢复 OpenClaw Gateway',
          detailZh: '在终端运行 `openclaw gateway status` 检查并拉起本机 Gateway（确认端口与令牌有效）后重发'
        },
        {
          id: 'switch_executor_or_bot',
          labelZh: '方案 2 · 换执行器或改派其他可用 Bot',
          detailZh: switchDetail
        },
        {
          id: 'switch_account',
          labelZh: '方案 3 · 切换网关配置或备用通道',
          detailZh: '检查模型连接设置中的网关地址与令牌，或改用不依赖 Gateway 的可用账号/通道完成'
        }
      ],
      loginCommand: 'openclaw gateway status',
      installCommand: '',
      supportsCodexLogin: false,
      agentId: normalizedAgentId || 'openclaw',
      transport: String(transport || ''),
      codexHomePath: '',
      codexHomeLabel: ''
    });
  }

  // 6. Network / proxy / 5xx timeout
  if (
    /^(?:UPSTREAM_UNAVAILABLE|NETWORK|NETWORK_ERROR|TIMEOUT)$/.test(code) ||
    /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|socket hang up|fetch failed|\bHTTP\s*5\d\d\b|UPSTREAM_UNAVAILABLE|网络|超时/i.test(combined)
  ) {
    return finalize({
      category: 'network_timeout',
      code: code || 'UPSTREAM_UNAVAILABLE',
      titleZh: '网络连接异常或上游服务超时',
      causeZh: `${agentDisplay} 请求上游接口时连接失败或超时。`,
      options: [
        {
          id: 'fix_network_retry',
          labelZh: '方案 1 · 检查网络/代理并精简任务重发',
          detailZh: '核对本机代理、VPN 与服务端点可达性；若任务过大易超时，可拆分为更小的单步指令后点击「填入原消息重发」'
        },
        {
          id: 'switch_executor_or_bot',
          labelZh: '方案 2 · 换执行器或改派其他可用 Bot',
          detailZh: switchDetail
        },
        {
          id: 'switch_account',
          labelZh: '方案 3 · 切换其他模型通道或备用账号',
          detailZh: '若某一提供商端点持续抖动，可切换至其他已登录账号或 DSH/本地可用通道继续完成'
        }
      ],
      loginCommand: '',
      installCommand: hint ? hint.installCommand : '',
      supportsCodexLogin: false,
      agentId: normalizedAgentId,
      transport: String(transport || ''),
      codexHomePath: String(codexHomePath || ''),
      codexHomeLabel: normalizedAgentId === 'codex' ? homeDesc : ''
    });
  }

  // 6b. Model / Provider configuration invalid or removed
  if (
    code === 'AGENT_MODEL_INVALID' ||
    /AGENT_MODEL_INVALID|knows no model|no model configured|invalid model|model not found|model_not_found|unknown model|默认模型.*不可用/i.test(combined)
  ) {
    const modelLoginCmd = normalizedAgentId === 'codex'
      ? buildCodexLoginCommand(codexHomePath)
      : (hint ? hint.loginCommand : '');
    return finalize({
      category: 'model_invalid',
      code: 'AGENT_MODEL_INVALID',
      titleZh: `${agentDisplay} 默认模型或提供商配置不可用`,
      causeZh: `${agentDisplay} 当前配置的模型名称失效或未配置默认模型，网关未接受该模型请求。`,
      options: [
        {
          id: 'reset_model_or_login',
          labelZh: '方案 1 · 刷新该执行器登录或切换有效模型',
          detailZh: modelLoginCmd
            ? `在终端运行 \`${modelLoginCmd}\` 或重新选择可用默认模型，或切至 ACP 自动协商有效模型后重发`
            : `检查 ${agentDisplay} 的配置文件，更新为当前网关支持的默认模型后重发`
        },
        {
          id: 'switch_executor_or_bot',
          labelZh: '方案 2 · 换执行器或改派其他可用 Bot',
          detailZh: switchDetail
        },
        {
          id: 'switch_account',
          labelZh: '方案 3 · 切换其他模型通道或备用账号',
          detailZh: '切换至其他已配置好的模型账号或 DSH / 智能通道继续完成任务'
        }
      ],
      loginCommand: modelLoginCmd,
      installCommand: hint ? hint.installCommand : '',
      supportsCodexLogin: normalizedAgentId === 'codex',
      agentId: normalizedAgentId,
      transport: String(transport || ''),
      codexHomePath: String(codexHomePath || ''),
      codexHomeLabel: normalizedAgentId === 'codex' ? homeDesc : ''
    });
  }

  // 7. Generic fallback
  const fallbackLoginCmd = normalizedAgentId === 'codex' ? buildCodexLoginCommand(codexHomePath) : (hint ? hint.loginCommand : '');
  return finalize({
    category: 'generic_failure',
    code: code || 'AGENT_FAILURE',
    titleZh: `${agentDisplay} 本轮未能完成任务`,
    causeZh: `${agentDisplay} 执行返回异常，未能完成本轮派单。`,
    options: [
      {
        id: 'inspect_and_retry',
        labelZh: '方案 1 · 核查报错/登录态后调整重发',
        detailZh: normalizedAgentId === 'codex'
          ? `结合下方原始报错检查登录态（如 \`${fallbackLoginCmd}\`）与工作区权限，确认后填入原消息重发`
          : `根据下方原始报错确认 ${agentDisplay} 的登录状态、参数与工作区权限后重发`
      },
      {
        id: 'switch_executor_or_bot',
        labelZh: '方案 2 · 换执行器或改派其他可用 Bot',
        detailZh: switchDetail
      },
      {
        id: 'switch_account',
        labelZh: '方案 3 · 换其他账号或模型通道',
        detailZh: normalizedAgentId === 'codex'
          ? '切换该 Bot 使用的其他 Codex Home 账号，或改走其他可用模型连接继续完成任务'
          : '在设置中切换其他可用账号、API Key 或智能通道后继续完成任务'
      }
    ],
    loginCommand: fallbackLoginCmd,
    installCommand: hint ? hint.installCommand : '',
    supportsCodexLogin: normalizedAgentId === 'codex',
    agentId: normalizedAgentId,
    transport: String(transport || ''),
    codexHomePath: String(codexHomePath || ''),
    codexHomeLabel: normalizedAgentId === 'codex' ? homeDesc : ''
  });
}

function formatDelegatedTaskFailureBody(opts = {}) {
  const raw = String(opts.rawError || '').trim() || '未知原因';
  const remediation = diagnoseAgentFailure({ ...opts, error: raw, errorCode: opts.errorCode });
  if (raw.includes('可选完成方案') || raw.includes('建议处理：')) {
    return { text: raw, remediation };
  }
  const stepsBlock = remediation.stepsZh.map((step, i) => `${i + 1}. ${step}`).join('\n');
  const clippedRaw = clipOneLine(raw, 500);
  const text = `${remediation.causeZh}\n\n可选完成方案（任选其一即可继续完成任务）：\n${stepsBlock}${clippedRaw ? `\n\n原始错误：${clippedRaw}` : ''}`;
  return { text, remediation };
}

function emptyAcpReply(agentId) {
  const code = 'ACP_EMPTY_REPLY';
  return Object.assign(new Error('ACP 智能体没有返回文本。请求已发出，请核查上一轮。未自动重发或切换模型。'),
    { code, outcomeUnknown: true, remediation: diagnoseAgentFailure({ errorCode: code, agentId, transport: 'acp' }) });
}

module.exports = {
  emptyAcpReply,
  AGENT_LOGIN_HINTS,
  isDefaultCodexHomePath,
  buildCodexLoginCommand,
  pickAlternativeWorkerBots,
  diagnoseAgentFailure,
  formatDelegatedTaskFailureBody
};
