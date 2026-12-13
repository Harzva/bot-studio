#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { createGatewayClient, GatewayError } from './client.mjs'

const require = createRequire(import.meta.url)
const pkg = require('../package.json')
const string = (description, maxLength = 160) => ({ type: 'string', description, minLength: 1, maxLength })
const tools = [
  { name: 'openbot_status', description: 'Read the connected Bot Studio integration and its actual current Bot. The default target is the primary Bot.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'openbot_submit', description: 'Give a task to Bot Studio as a sub-agent. Returns a durable request ID, not a completion claim. Reuse request_id when checking an uncertain submission; use openbot_result for real results. Bot Studio chooses its configured primary Bot and delegates internally within its own permissions.', inputSchema: { type: 'object', properties: {
    conversation_id: string('Stable ID for this external conversation; use different IDs for unrelated conversations'),
    request_id: string('Stable unique ID for this logical task. Reusing the same ID must keep identical text and conversation'),
    text: string('Task and expected deliverable', 6000)
  }, required: ['conversation_id', 'request_id', 'text'], additionalProperties: false } },
  { name: 'openbot_result', description: 'Read the real status, progress and result of an existing Bot Studio request. This never re-executes the task.', inputSchema: { type: 'object', properties: { request_id: string('Durable request ID returned by openbot_submit') }, required: ['request_id'], additionalProperties: false } },
  { name: 'openbot_cancel', description: 'Cancel an existing Bot Studio request and its unfinished child tasks. Query its state afterward to verify cancellation.', inputSchema: { type: 'object', properties: { request_id: string('Durable request ID returned by openbot_submit') }, required: ['request_id'], additionalProperties: false } }
]

function argumentsFor(name, value) {
  const schema = tools.find(tool => tool.name === name)?.inputSchema
  if (!schema) throw new GatewayError('UNKNOWN_TOOL', 'Unknown Bot Studio tool')
  const args = value ?? {}
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !Object.hasOwn(schema.properties, key))) {
    throw new GatewayError('INVALID_ARGUMENT', 'Only documented tool arguments are allowed')
  }
  for (const key of schema.required || []) {
    const rule = schema.properties[key]
    if (typeof args[key] !== 'string' || !args[key].trim() || args[key].length > rule.maxLength) throw new GatewayError('INVALID_ARGUMENT', 'Missing or invalid required tool argument')
  }
  return args
}

export function createMcpServer(client) {
  const server = new Server({ name: 'openbot', version: pkg.version }, { capabilities: { tools: {} },
    instructions: 'Bot Studio is a persistent Bot organization. Its default external representative is the primary Bot. Submit a bounded task, retain its durable ID, and read real results before summarizing. Tool arguments cannot change the connected identity or target Bot. Internal tool permissions and approvals remain owned by Bot Studio.' })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    try {
      const args = argumentsFor(request.params.name, request.params.arguments)
      const options = { signal: extra.signal }
      let result
      switch (request.params.name) {
        case 'openbot_status': result = await client.identity(options); break
        case 'openbot_submit': result = await client.submit({ requestId: args.request_id, conversationId: args.conversation_id, text: args.text }, options); break
        case 'openbot_result': result = await client.get(args.request_id, options); break
        case 'openbot_cancel': result = await client.cancel(args.request_id, options); break
      }
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
    } catch (cause) {
      const result = { ok: false, code: cause instanceof GatewayError ? cause.code : 'BRIDGE_ERROR',
        message: cause instanceof GatewayError ? cause.message : 'Bot Studio bridge operation failed' }
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
    }
  })
  return server
}

async function main() {
  const args = process.argv.slice(2)
  let credentials
  if (args.length) {
    if (args.length !== 2 || args[0] !== '--credentials' || !args[1]) throw new GatewayError('INVALID_ARGUMENT', 'Use --credentials followed by a private JSON file')
    let fd
    try {
      fd = fs.openSync(args[1], fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.size > 65536 || stat.size === 0 || process.platform !== 'win32' && (stat.mode & 0o077) !== 0) throw new Error('invalid credential file')
      const data = fs.readFileSync(fd)
      if (data.byteLength > 65536) throw new Error('credential file grew')
      credentials = JSON.parse(data.toString('utf8'))
      if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials) ||
          typeof credentials.token !== 'string' || !credentials.token || typeof credentials.nodeUrl !== 'string' ||
          typeof credentials.userId !== 'string') throw new Error('invalid credential file fields')
    } catch {
      throw new GatewayError('CREDENTIAL_FILE_INVALID', 'Credentials must be a private JSON file no larger than 64 KiB')
    } finally { if (fd !== undefined) fs.closeSync(fd) }
  }
  const client = createGatewayClient({ url: credentials?.nodeUrl ?? process.env.BOTSTUDIO_NODE_URL ?? process.env.OPENBOT_NODE_URL,
    token: credentials?.token ?? process.env.BOTSTUDIO_INTEGRATION_TOKEN ?? process.env.OPENBOT_INTEGRATION_TOKEN,
    userId: credentials?.userId ?? process.env.BOTSTUDIO_USER_ID ?? process.env.OPENBOT_USER_ID ?? 'owner' })
  const server = createMcpServer(client)
  process.once('SIGTERM', () => { void server.close().finally(() => process.exit(0)) })
  process.once('SIGINT', () => { void server.close().finally(() => process.exit(0)) })
  await server.connect(new StdioServerTransport())
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(cause => {
    process.stderr.write(`Bot Studio MCP bridge failed: ${cause instanceof GatewayError ? cause.code : 'BRIDGE_START_FAILED'}\n`)
    process.exitCode = 1
  })
}
