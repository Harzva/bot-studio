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
  return '';
}

function clipOneLine(text, maxLen = 500) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
}

function diagnoseAgentFailure({
  error = '',
  errorCode = '',
  agentId = '',
  executorId = '',
  transport = '',
  botName = '',
  codexHomePath = '',
  codexHomeLabel = ''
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

  // 1. Authentication / 401 / 403 / expired session
  if (
    /^(?:AGENT_AUTH_REQUIRED|AUTH_UNAUTHORIZED)$/.test(code) ||
    /\b(?:401|403)\b|unauthorized|missing bearer|basic authentication|invalid[_ ]api[_ ]key|authentication_error|login_required|token[_ ]?expired|refresh[_ ]?token|re-?authenticate|未登录|登录已失效|授权已失效|授权失效|凭据失效|凭据被拒绝|AGENT_AUTH_REQUIRED|AUTH_UNAUTHORIZED/i.test(combined)
  ) {
    if (normalizedAgentId === 'codex') {
      const loginCommand = buildCodexLoginCommand(codexHomePath);
      const stepsZh = [
        `点击下方「登录 Codex」重新登录当前账号目录（${homeDesc}）`,
        '或点击「切换至已登录账号」/「复用已有登录 (ln -s)」借用本机已有 Codex Home 授权',
        `也可在终端运行 \`${loginCommand}\` 完成登录后再点击重发`
      ];
      return {
        category: 'auth_401',
        code: 'AGENT_AUTH_REQUIRED',
        titleZh: 'Codex 未登录或授权已失效 (401)',
        causeZh: `${agentDisplay}（${homeDesc}）未登录、缺少 auth.json 或登录凭据已失效 (401)。`,
        solutionZh: stepsZh.join('；') + '。',
        stepsZh,
        loginCommand,
        installCommand: hint.installCommand,
        supportsCodexLogin: true,
        agentId: 'codex',
        transport: String(transport || ''),
        codexHomePath: String(codexHomePath || ''),
        codexHomeLabel: homeDesc
      };
    }

    if (hint && hint.loginCommand) {
      const stepsZh = [
        `在终端执行 \`${hint.loginCommand}\` 重新登录并刷新 ${hint.label} 授权凭据`,
        '如改用 API Key 模式，请在对应配置/环境变量中更新有效的 API Key 后重试'
      ];
      return {
        category: 'auth_401',
        code: 'AGENT_AUTH_REQUIRED',
        titleZh: `${hint.label} 未登录或授权已失效 (401)`,
        causeZh: `${agentDisplay} 当前登录态缺失、令牌已过期，或凭据未被服务接受 (401/403)。`,
        solutionZh: hint.authHintZh,
        stepsZh,
        loginCommand: hint.loginCommand,
        installCommand: hint.installCommand,
        supportsCodexLogin: false,
        agentId: normalizedAgentId,
        transport: String(transport || ''),
        codexHomePath: String(codexHomePath || ''),
        codexHomeLabel: String(codexHomeLabel || '')
      };
    }

    const stepsZh = isNativeAgent
      ? ['重新登录该执行器账号或检查其登录凭据是否过期', '也可在设置中为该 Bot 切换至其他可用账号或模型通道后重试']
      : ['打开「设置 → 模型连接」检查并更新有效 API Key', '或点击下方操作切换至其他已就绪的模型通道后再试'];
    return {
      category: 'auth_401',
      code: 'AGENT_AUTH_REQUIRED',
      titleZh: '未登录或授权凭据已失效 (401/403)',
      causeZh: `${agentDisplay} 未登录或认证凭据已失效，请求被上游拒绝 (401/403)。`,
      solutionZh: stepsZh.join('；') + '。',
      stepsZh,
      loginCommand: '',
      installCommand: hint ? hint.installCommand : '',
      supportsCodexLogin: false,
      agentId: normalizedAgentId,
      transport: String(transport || ''),
      codexHomePath: String(codexHomePath || ''),
      codexHomeLabel: String(codexHomeLabel || '')
    };
  }

  // 2. Quota / balance / 429
  if (
    /^(?:QUOTA_OR_RATE_LIMIT)$/.test(code) ||
    /\b(?:429|402)\b|quota|insufficient[_ ]?(?:quota|balance)|rate[_ ]?limit|too many requests|usageLimitExceeded|sessionBudgetExceeded|rateLimitExceeded|额度|余额不足|限流/i.test(combined)
  ) {
    const stepsZh = normalizedAgentId === 'codex'
      ? ['点击「选择其他 Codex 账号…」或一键切换至有余量的 Codex Home', '也可等待限流冷却恢复，或切至其他模型通道后重试']
      : ['切换至其他仍有额度的账号/模型通道，或等待限流窗口恢复后再重试'];
    return {
      category: 'quota_429',
      code: 'QUOTA_OR_RATE_LIMIT',
      titleZh: '额度耗尽或触发限流 (429/402)',
      causeZh: `${agentDisplay} 当前账号额度已用尽或短时请求触发限流（并非账号未登录）。`,
      solutionZh: stepsZh.join('；') + '。',
      stepsZh,
      loginCommand: '',
      installCommand: hint ? hint.installCommand : '',
      supportsCodexLogin: normalizedAgentId === 'codex',
      agentId: normalizedAgentId,
      transport: String(transport || ''),
      codexHomePath: String(codexHomePath || ''),
      codexHomeLabel: normalizedAgentId === 'codex' ? homeDesc : ''
    };
  }

  // 3. Codex Home binding / directory missing
  if (/^(?:CODEX_HOME_REQUIRED|CODEX_HOME_UNAVAILABLE|CODEX_HOME_CHANGED)$/.test(code) ||
      /\b(?:CODEX_HOME_REQUIRED|CODEX_HOME_UNAVAILABLE|CODEX_HOME_CHANGED)\b/.test(combined)) {
    const loginCommand = buildCodexLoginCommand(codexHomePath);
    const stepsZh = [
      '点击下方「选择其他 Codex 账号…」为该 Bot 指定已就绪的 Codex Home 目录',
      `或点击「登录 Codex」（也可运行 \`${loginCommand}\`）重新授权后再重试`
    ];
    return {
      category: 'codex_home_required',
      code: code || 'CODEX_HOME_REQUIRED',
      titleZh: 'Codex 账号目录缺失或未就绪',
      causeZh: `${agentDisplay} 绑定的 Codex Home 目录不可用、已变更或缺少登录信息。`,
      solutionZh: stepsZh.join('；') + '。',
      stepsZh,
      loginCommand,
      installCommand: (AGENT_LOGIN_HINTS.codex && AGENT_LOGIN_HINTS.codex.installCommand) || '',
      supportsCodexLogin: true,
      agentId: 'codex',
      transport: String(transport || ''),
      codexHomePath: String(codexHomePath || ''),
      codexHomeLabel: homeDesc
    };
  }

  // 4. Binary / CLI not installed
  if (
    /^(?:BOT_EXECUTOR_UNAVAILABLE|CODEX_RUNTIME_UNAVAILABLE)$/.test(code) ||
    /ENOENT|not installed|未安装|未检测到(?:这个执行器|执行器| Codex|命令行)|BOT_EXECUTOR_UNAVAILABLE|CODEX_RUNTIME_UNAVAILABLE/i.test(combined)
  ) {
    const installCmd = (hint && hint.installCommand) || (normalizedAgentId === 'codex' ? 'npm install -g @openai/codex' : '');
    const stepsZh = installCmd
      ? [`请在终端执行 \`${installCmd}\` 安装 ${agentDisplay}`, '安装完成后点击「重新检测并填入消息」或更换其他执行 Bot']
      : [`请确认本机已安装 ${agentDisplay} 并加入 PATH，或更换其他已就绪的执行 Bot`];
    return {
      category: 'binary_missing',
      code: 'BOT_EXECUTOR_UNAVAILABLE',
      titleZh: `${agentDisplay} 命令行程序未安装`,
      causeZh: `本机找不到 ${agentDisplay} 的可执行文件。`,
      solutionZh: stepsZh.join('；') + '。',
      stepsZh,
      loginCommand: hint ? hint.loginCommand : '',
      installCommand: installCmd,
      supportsCodexLogin: false,
      agentId: normalizedAgentId,
      transport: String(transport || ''),
      codexHomePath: '',
      codexHomeLabel: ''
    };
  }

  // 5. OpenClaw Gateway unavailable
  if (code === 'OPENCLAW_GATEWAY_UNAVAILABLE' || /OPENCLAW_GATEWAY_UNAVAILABLE|OpenClaw Gateway/i.test(combined)) {
    const stepsZh = [
      '请先启动本机 OpenClaw Gateway 并确认端口监听与令牌配置有效',
      '可在终端运行 `openclaw gateway status` 检查服务状态后重试'
    ];
    return {
      category: 'openclaw_gateway_unavailable',
      code: 'OPENCLAW_GATEWAY_UNAVAILABLE',
      titleZh: 'OpenClaw Gateway 未连接',
      causeZh: '未能连接到本机 OpenClaw Gateway 服务（连接被拒绝或网关未启动）。',
      solutionZh: stepsZh.join('；') + '。',
      stepsZh,
      loginCommand: 'openclaw gateway status',
      installCommand: '',
      supportsCodexLogin: false,
      agentId: normalizedAgentId || 'openclaw',
      transport: String(transport || ''),
      codexHomePath: '',
      codexHomeLabel: ''
    };
  }

  // 6. Network / proxy / 5xx timeout
  if (
    /^(?:UPSTREAM_UNAVAILABLE|NETWORK|NETWORK_ERROR|TIMEOUT)$/.test(code) ||
    /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|socket hang up|fetch failed|\bHTTP\s*5\d\d\b|UPSTREAM_UNAVAILABLE|网络|超时/i.test(combined)
  ) {
    const stepsZh = [
      '检查本机网络与代理连接是否正常（以及目标服务端点是否可达）',
      '可稍后重发原请求，或切换至其他可用的执行 Bot / 模型通道'
    ];
    return {
      category: 'network_timeout',
      code: code || 'UPSTREAM_UNAVAILABLE',
      titleZh: '网络连接异常或上游服务超时',
      causeZh: `${agentDisplay} 请求上游接口时连接失败或超时。`,
      solutionZh: stepsZh.join('；') + '。',
      stepsZh,
      loginCommand: '',
      installCommand: hint ? hint.installCommand : '',
      supportsCodexLogin: false,
      agentId: normalizedAgentId,
      transport: String(transport || ''),
      codexHomePath: String(codexHomePath || ''),
      codexHomeLabel: normalizedAgentId === 'codex' ? homeDesc : ''
    };
  }

  // 7. Generic fallback
  const stepsZh = [
    normalizedAgentId === 'codex'
      ? `检查 ${agentDisplay} 的账号登录状态（如在终端运行 \`${buildCodexLoginCommand(codexHomePath)}\`）与工作目录权限`
      : `核对下方原始报错详情，确认 ${agentDisplay} 的登录态与配置正常后重试`,
    '或切换其他可用执行 Bot / 模型通道继续处理'
  ];
  return {
    category: 'generic_failure',
    code: code || 'AGENT_FAILURE',
    titleZh: `${agentDisplay} 本轮未能完成任务`,
    causeZh: `${agentDisplay} 执行返回异常，未能完成本轮派单。`,
    solutionZh: stepsZh.join('；') + '。',
    stepsZh,
    loginCommand: normalizedAgentId === 'codex' ? buildCodexLoginCommand(codexHomePath) : (hint ? hint.loginCommand : ''),
    installCommand: hint ? hint.installCommand : '',
    supportsCodexLogin: normalizedAgentId === 'codex',
    agentId: normalizedAgentId,
    transport: String(transport || ''),
    codexHomePath: String(codexHomePath || ''),
    codexHomeLabel: normalizedAgentId === 'codex' ? homeDesc : ''
  };
}

function formatDelegatedTaskFailureBody(opts = {}) {
  const raw = String(opts.rawError || '').trim() || '未知原因';
  const remediation = diagnoseAgentFailure({ ...opts, error: raw, errorCode: opts.errorCode });
  if (raw.includes('建议处理：')) {
    return { text: raw, remediation };
  }
  const stepsBlock = remediation.stepsZh.map((step, i) => `${i + 1}. ${step}`).join('\n');
  const clippedRaw = clipOneLine(raw, 500);
  const text = `${remediation.causeZh}\n\n建议处理：\n${stepsBlock}${clippedRaw ? `\n\n原始错误：${clippedRaw}` : ''}`;
  return { text, remediation };
}

module.exports = {
  AGENT_LOGIN_HINTS,
  isDefaultCodexHomePath,
  buildCodexLoginCommand,
  diagnoseAgentFailure,
  formatDelegatedTaskFailureBody
};
