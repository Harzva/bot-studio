#!/usr/bin/env node
'use strict';
const { run } = require('../src/team-cli-adapter');

const HELP = `Bot Studio 团队空间 CLI（可选 TeamAI 后端）

  team info                                      查看后端版本
  team space --help                              公司空间、本地 Bot 和团队模板
  team init --workspace DIR --repo URL|.          初始化团队资源
            [--agent codex|claude|workbuddy|…] [--role ID]
  team status --workspace DIR                    查看同步状态
  team list skills|rules|docs|agents --workspace DIR
  team preview --workspace DIR                   预览 pull；不等同远程版本差异
  team sync --workspace DIR                      执行 TeamAI pull
  team doctor --workspace DIR                    诊断
  team recall --workspace DIR --query TEXT        搜索团队经验

DIR 必须是明确的绝对路径。--repo . 用于已初始化的本地 Git 仓库。
每个工作目录使用自己的 .openbot-team/home，个人智能体配置不继承。
--agent 显式选择资源投递目标；省略时不主动选择工具。
--json 返回 Bot Studio 结果信封；正文保留后端文本，不伪装成结构化资源。
上述 workspace 命令供本地拥有者使用；team space 使用现有团队登录和权限。
`;

function parse(argv) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) return { help: true };
  const args = [...argv];
  const input = { action: args.shift() };
  if (input.action === 'list' && args[0] && !args[0].startsWith('-')) input.type = args.shift();
  let json = false;
  while (args.length) {
    const flag = args.shift();
    if (flag === '--json') { if (json) throw new Error('重复参数：--json'); json = true; continue; }
    if (!['--workspace', '--repo', '--agent', '--role', '--query'].includes(flag)) throw new Error('不支持参数：' + flag);
    const key = flag.slice(2), val = args.shift();
    if (input[key] !== undefined || !val || val.startsWith('--')) throw new Error('缺失或重复参数：' + flag);
    input[key] = val;
  }
  return { input, json };
}

async function main(argv = process.argv.slice(2)) {
  if(argv[0]==='space')return require('./team-space-cli').main(argv.slice(1));
  const jsonRequested = argv.includes('--json');
  try {
    const parsed = parse(argv);
    if (parsed.help) { process.stdout.write(HELP); return 0; }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
    let result;
    try { result = await run(parsed.input, { signal: controller.signal }); }
    finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); }
    if (parsed.json) process.stdout.write(JSON.stringify(result) + '\n');
    else {
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
      if (result.error) process.stderr.write('团队 CLI：' + result.error + '\n');
    }
    return result.ok ? 0 : (result.error === 'CANCELLED' ? 130 : 1);
  } catch (error) {
    const result = { ok: false, error: error.code || 'INVALID_ARGUMENT', message: error.message };
    if (jsonRequested) process.stdout.write(JSON.stringify(result) + '\n');
    else process.stderr.write('团队 CLI：' + result.message + '\n');
    return 1;
  }
}
if (require.main === module) main().then(code => { process.exitCode = code; });
module.exports = { main, parse, HELP };
