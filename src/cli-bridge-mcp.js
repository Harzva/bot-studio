'use strict';

// Stdio MCP server that exposes the owner CLI bridge as MCP tools, so MCP
// clients (Kimi CLI, codex, ZCode, ...) can dispatch real text tasks to
// desktop Bots. Every tool call is just the bridge's JSON API under the
// same token and scope rules — no separate authority is created here.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const { resolveClient } = require('./cli-bridge-client');

const WAIT_DEFAULT_SECONDS = 600;
const TERMINAL = new Set(['completed', 'failed', 'canceled', 'unknown']);

async function waitForTerminal(client, id, timeoutSeconds) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  for (;;) {
    const { task } = await client.call('GET', `/v1/tasks/${encodeURIComponent(id)}`);
    if (TERMINAL.has(task.status)) return task;
    if (Date.now() > deadline) {
      return { ...task, status: 'wait-timeout', note: `等待超时（${timeoutSeconds}s）；任务仍在执行，用 openbot_task 查询 ${id}，不要重复派发。` };
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

function createOpenBotMcpServer({ client } = {}) {
  const resolved = client || resolveClient();
  const server = new McpServer({ name: 'openbot-cli-bridge', version: '0.1.0' }, { instructions:
    '通过本机 OpenBot CLI 桥把真实文字任务派发给桌面 Bot（按 Bot 保存的执行器绑定执行，默认 dsh 内核与其 provider API）。'
    + '先 openbot_bots 查看可用 Bot 与原因；openbot_dispatch 派发并等待终态；结果未知时用 openbot_task 查询原任务 ID，不要重复派发。' });
  server.registerTool('openbot_bots', {
    title: 'OpenBot Bot 列表',
    description: '列出本机 OpenBot 的 Bot 及其可用性（available/reason）。派发前先用它确认目标 Bot 名字。',
    inputSchema: {},
  }, async () => {
    const { bots } = await resolved.call('GET', '/v1/bots');
    return { content: [{ type: 'text', text: JSON.stringify({ bots }, null, 2) }] };
  });
  server.registerTool('openbot_dispatch', {
    title: 'OpenBot 派发任务',
    description: '把一条真实文字任务派发给指定 Bot（-bot 名字须已存在），等待终态并返回结果文本。completed=成功；failed/canceled=未成功；unknown/wait-timeout=结果未知，禁止重发，用 openbot_task 回查。',
    inputSchema: {
      bot: z.string().min(1).describe('Bot 名称或 ID（须已存在于 OpenBot）'),
      text: z.string().min(1).max(20000).describe('任务内容'),
      waitSeconds: z.number().int().positive().max(3600).optional().describe('等待终态的秒数，默认 600'),
    },
  }, async ({ bot, text, waitSeconds }) => {
    const { task } = await resolved.call('POST', '/v1/tasks', { bot, text });
    const final = await waitForTerminal(resolved, task.id, waitSeconds ?? WAIT_DEFAULT_SECONDS);
    return { content: [{ type: 'text', text: JSON.stringify({ task: final }, null, 2) }] };
  });
  server.registerTool('openbot_task', {
    title: 'OpenBot 查询任务',
    description: '按任务 ID 查询状态与结果（不改任何状态）。',
    inputSchema: { id: z.string().min(1).describe('任务 ID（clitask_…）') },
  }, async ({ id }) => {
    const { task } = await resolved.call('GET', `/v1/tasks/${encodeURIComponent(id)}`);
    return { content: [{ type: 'text', text: JSON.stringify({ task }, null, 2) }] };
  });
  server.registerTool('openbot_cancel', {
    title: 'OpenBot 取消任务',
    description: '请求取消一个仍在执行的任务（请求-确认；晚到结果按 unknown 处理，不回滚副作用）。',
    inputSchema: { id: z.string().min(1).describe('任务 ID（clitask_…）') },
  }, async ({ id }) => {
    const { task } = await resolved.call('POST', `/v1/tasks/${encodeURIComponent(id)}/cancel`);
    return { content: [{ type: 'text', text: JSON.stringify({ task }, null, 2) }] };
  });
  return server;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(`OpenBot CLI 桥 MCP server（stdio）。

MCP 客户端配置示例（Kimi/codex/ZCode 等通用）：
  {"command": "${process.execPath}", "args": ["${require('node:path').resolve(__dirname, '..', 'bin', 'openbot-mcp')}"]}

环境变量 OPENBOT_USER_DATA 可覆盖 OpenBot 数据目录（默认 ~/Library/Application Support/openbot）。
工具：openbot_bots / openbot_dispatch / openbot_task / openbot_cancel。\n`);
    process.exit(0);
  }
  const server = createOpenBotMcpServer();
  await server.connect(new StdioServerTransport());
  // Keep the process alive until the client closes stdio; errors surface on stderr.
}

module.exports = { createOpenBotMcpServer, waitForTerminal, main };

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`openbot-mcp 启动失败：${error?.code ?? ''} ${error?.message ?? error}\n`);
    process.exit(1);
  });
}
