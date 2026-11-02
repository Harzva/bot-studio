import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createGatewayClient } from '../integrations/client.mjs'

const requireIntegration = createRequire(new URL('../integrations/package.json', import.meta.url))
const { Client } = await import(pathToFileURL(requireIntegration.resolve('@modelcontextprotocol/sdk/client/index.js')).href)
const { StdioClientTransport } = await import(pathToFileURL(requireIntegration.resolve('@modelcontextprotocol/sdk/client/stdio.js')).href)
const MCP = fileURLToPath(new URL('../integrations/mcp.mjs', import.meta.url))
const SECRET = 'fixture-integration-token-never-in-errors'
const CANARY = 'PRIVATE-REMOTE-ERROR-BODY'

async function fixture() {
  const calls = [], jobs = new Map()
  const state = { reject: false, redirect: '', delay: false }
  const server = http.createServer(async (req, res) => {
    const body = []
    for await (const chunk of req) body.push(chunk)
    const payload = body.length ? JSON.parse(Buffer.concat(body)) : undefined
    const path = new URL(req.url, 'http://fixture').pathname
    calls.push({ method: req.method, path, payload, auth: req.headers.authorization })
    const reply = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (state.delay) return
    if (state.redirect) { res.writeHead(302, { location: state.redirect }); res.end(); return }
    if (state.reject || req.headers.authorization !== 'Bearer ' + SECRET) return reply(401, { ok: false, message: CANARY + SECRET })
    if (path.endsWith('/identity')) return reply(200, { ok: true, integration: { id: 'codex', channel: 'mcp', target: { mode: 'primary' }, allowTextDelegation: true }, bot: { id: 'primary_brain', name: '主 Bot' } })
    if (path.endsWith('/requests') && req.method === 'POST') {
      const old = jobs.get(payload.requestId)
      if (old && old.instruction !== payload.text) return reply(409, { ok: false, code: 'REQUEST_CONFLICT', message: CANARY })
      const request = old || { id: payload.requestId, botId: 'primary_brain', botName: '主 Bot', status: 'running', progress: '处理中', text: '', instruction: payload.text, createdAt: Date.now(), updatedAt: Date.now() }
      jobs.set(request.id, request)
      return reply(200, { ok: true, duplicate: !!old, request })
    }
    const match = path.match(/\/requests\/([^/]+)(\/cancel)?$/)
    if (match && jobs.has(match[1])) {
      const request = jobs.get(match[1])
      if (match[2]) { request.status = 'canceled'; request.progress = '已取消' }
      return reply(200, { ok: true, request })
    }
    reply(404, { ok: false, message: CANARY })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { calls, jobs, state, url: `http://127.0.0.1:${server.address().port}`, close: async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve))
  } }
}

test('official SDK stdio client reaches primary Bot through the four bridge tools', { timeout: 15000 }, async () => {
  const f = await fixture()
  const transport = new StdioClientTransport({ command: process.execPath, args: [MCP], stderr: 'pipe', env: {
    OPENBOT_NODE_URL: f.url, OPENBOT_INTEGRATION_TOKEN: SECRET, OPENBOT_USER_ID: 'codex-owner'
  } })
  const client = new Client({ name: 'real-sdk-fixture', version: '1.0.0' })
  const protocolErrors = [], stderr = []
  client.onerror = error => protocolErrors.push(error.message)
  transport.stderr.on('data', chunk => stderr.push(chunk.toString()))
  try {
    await client.connect(transport)
    const list = await client.listTools()
    assert.deepEqual(list.tools.map(tool => tool.name), ['openbot_status', 'openbot_submit', 'openbot_result', 'openbot_cancel'])
    for (const tool of list.tools) assert.equal(tool.inputSchema.additionalProperties, false)
    const call = async (name, args) => {
      const response = await client.callTool({ name, arguments: args })
      return { response, value: JSON.parse(response.content[0].text) }
    }
    const identity = await call('openbot_status', {})
    assert.equal(identity.value.bot.id, 'primary_brain')
    const input = { conversation_id: 'chat-one', request_id: 'logical-task-one', text: '请让主 Bot 处理这件事' }
    const submitted = await call('openbot_submit', input)
    assert.equal(submitted.value.request.status, 'running')
    assert.equal(submitted.value.request.botId, 'primary_brain')
    const sent = f.calls.find(call => call.method === 'POST')
    assert.equal(sent.payload.userId, 'codex-owner')
    assert.equal(sent.payload.requestId, 'logical-task-one')
    assert.equal(sent.payload.botId, undefined)
    assert.equal(sent.auth, 'Bearer ' + SECRET)
    const duplicate = await call('openbot_submit', input)
    assert.equal(duplicate.value.duplicate, true)
    f.jobs.get('logical-task-one').status = 'done'
    f.jobs.get('logical-task-one').text = '这是主脑汇总的实际结果'
    const result = await call('openbot_result', { request_id: 'logical-task-one' })
    assert.equal(result.value.request.text, '这是主脑汇总的实际结果')
    await call('openbot_submit', { ...input, request_id: 'task-to-cancel', text: '这个任务将被取消' })
    const canceled = await call('openbot_cancel', { request_id: 'task-to-cancel' })
    assert.equal(canceled.value.request.status, 'canceled')
    const before = f.calls.length
    const injection = await call('openbot_submit', { ...input, userId: 'someone-else', botId: 'worker' })
    assert.equal(injection.response.isError, true)
    assert.equal(injection.value.code, 'INVALID_ARGUMENT')
    assert.equal(f.calls.length, before)
    f.state.reject = true
    const refused = await call('openbot_status', {})
    assert.equal(refused.response.isError, true)
    assert.equal(refused.value.code, 'HTTP_401')
    assert(!JSON.stringify(refused).includes(SECRET))
    assert(!JSON.stringify(refused).includes(CANARY))
    assert.deepEqual(protocolErrors, [])
    assert.equal(stderr.join(''), '')
  } finally { await client.close(); await f.close() }
})

test('client enforces transport security and never exposes URLs or credentials in errors', async () => {
  for (const url of ['http://example.com', 'http://192.168.1.7', 'https://user:password@example.com', 'https://example.com/?token=secret']) {
    assert.throws(() => createGatewayClient({ url, token: SECRET }), cause => !cause.message.includes(SECRET) && ['INSECURE_URL', 'INVALID_URL'].includes(cause.code))
  }
  assert.throws(() => createGatewayClient({ token: '' }), { code: 'MISSING_TOKEN' })
  for (const url of ['http://localhost:4718', 'http://[::1]:4718', 'https://private-node.example']) {
    assert.doesNotThrow(() => createGatewayClient({ url, token: SECRET }))
  }
  const f = await fixture()
  const client = createGatewayClient({ url: f.url, token: SECRET })
  try {
    f.state.redirect = f.url + '/credential-sink'
    await assert.rejects(client.identity(), { code: 'GATEWAY_UNREACHABLE' })
    assert.equal(f.calls.length, 1, 'credentials must not follow an HTTP redirect')
    f.state.redirect = ''
    f.state.reject = true
    await assert.rejects(client.identity(), cause => cause.code === 'HTTP_401' && !cause.message.includes(CANARY) && !cause.message.includes(SECRET))
  } finally { await f.close() }
})

test('wait expiration preserves a running request and does not resubmit or cancel it', async () => {
  const f = await fixture()
  const client = createGatewayClient({ url: f.url, token: SECRET })
  try {
    await client.submit({ requestId: 'still-running', conversationId: 'waiting-chat', text: '不要自动重试任务' })
    const response = await client.wait('still-running', { timeoutMs: 25, pollMs: 10 })
    assert.equal(response.pending, true)
    assert.equal(response.request.status, 'running')
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 1)
    assert.equal(f.calls[0].payload.userId, 'owner')
    const beforeDefaultWait = f.calls.length
    const waitingSince = Date.now()
    const defaultWait = await client.wait('still-running', { timeoutMs: 35 })
    assert.equal(defaultWait.pending, true)
    assert(Date.now() - waitingSince >= 25, 'a short deadline must yield while waiting')
    assert(f.calls.length - beforeDefaultWait <= 2, 'default polling must not spin on a running request')
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 1)
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(client.wait('still-running', { signal: controller.signal }), { code: 'ABORTED' })
    assert.equal(f.jobs.get('still-running').status, 'running')
  } finally { await f.close() }
})

test('request timeout aborts a stalled HTTP request without retrying it', { timeout: 3000 }, async () => {
  const f = await fixture()
  f.state.delay = true
  const client = createGatewayClient({ url: f.url, token: SECRET, requestTimeoutMs: 100 })
  try {
    await assert.rejects(client.submit({ requestId: 'uncertain', conversationId: 'timeout-chat', text: '保留幂等键' }), { code: 'REQUEST_TIMEOUT' })
    assert.equal(f.calls.length, 1)
  } finally { await f.close() }
})

test('stdio bridge loads a private credential file and rejects an exposed one without leaking secrets', { timeout: 10000 }, async () => {
  const f = await fixture()
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-owned-mcp-credentials-'))
  const file = path.join(directory, 'credentials.json')
  fs.writeFileSync(file, JSON.stringify({ nodeUrl: f.url, integrationId: 'codex', userId: 'file-owner', token: SECRET }), { mode: 0o600 })
  const connect = () => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [MCP, '--credentials', file], stderr: 'pipe' })
    const client = new Client({ name: 'credential-file-fixture', version: '1.0.0' })
    const stderr = []
    transport.stderr.on('data', chunk => stderr.push(chunk.toString()))
    return { transport, client, stderr }
  }
  let opened
  try {
    opened = connect()
    await opened.client.connect(opened.transport)
    const response = await opened.client.callTool({ name: 'openbot_submit', arguments: { request_id: 'file-request', conversation_id: 'file-chat', text: '凭据留在私有文件中' } })
    assert(!response.isError)
    assert.equal(f.calls[0].payload.userId, 'file-owner')
    assert.equal(opened.stderr.join(''), '')
    await opened.client.close()
    opened = null
    if (process.platform !== 'win32') {
      fs.chmodSync(file, 0o644)
      const denied = connect()
      try {
        await assert.rejects(denied.client.connect(denied.transport))
        assert.match(denied.stderr.join(''), /CREDENTIAL_FILE_INVALID/)
        assert(!denied.stderr.join('').includes(SECRET))
      } finally { await denied.client.close() }
    }
  } finally { await opened?.client.close(); await f.close(); fs.rmSync(directory, { recursive: true, force: true }) }
})
