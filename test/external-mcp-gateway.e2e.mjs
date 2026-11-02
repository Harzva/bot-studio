import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const require = createRequire(import.meta.url)
const { NodeRuntime } = require('../node/runtime')
const { createNodeServer } = require('../node/server')
const integrationRequire = createRequire(new URL('../integrations/package.json', import.meta.url))
const { Client } = await import(pathToFileURL(integrationRequire.resolve('@modelcontextprotocol/sdk/client/index.js')).href)
const { StdioClientTransport } = await import(pathToFileURL(integrationRequire.resolve('@modelcontextprotocol/sdk/client/stdio.js')).href)

const tool = (name, args, id = name) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })
const toolResults = messages => messages.filter(message => message.role === 'tool').map(message => JSON.parse(message.content))

test('real MCP stdio → authenticated Node → primary Bot → two worker models/Harnesses → real summary', { timeout: 20000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-owned-mcp-gateway-'))
  const modelCalls = [], modelErrors = []
  let brainStep = 0
  const models = http.createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const request = JSON.parse(Buffer.concat(chunks))
      modelCalls.push(request)
      assert.equal(req.headers.authorization, 'Bearer owned-fake-key-' + request.model)
      let message
      if (request.model === 'research-model') {
        assert.deepEqual(request.tools || [], [])
        message = { role: 'assistant', content: 'RESEARCH_DELIVERED: 已核实研究证据' }
      } else if (request.model === 'writer-model') {
        assert.deepEqual(request.tools || [], [])
        message = { role: 'assistant', content: 'WRITER_DELIVERED: 已完成文字交付' }
      } else {
        assert.equal(request.model, 'brain-model')
        switch (brainStep++) {
          case 0:
            message = { role: 'assistant', content: null, tool_calls: [tool('bots_list', {})] }; break
          case 1:
            message = { role: 'assistant', content: null, tool_calls: [
              tool('tasks_dispatch', { botId: 'research', title: '核查研究证据', instruction: '返回已核实的研究证据' }, 'research-dispatch'),
              tool('tasks_dispatch', { botId: 'writer', title: '完成文字交付', instruction: '返回一段已完成的文字交付' }, 'writer-dispatch')
            ] }; break
          case 2: {
            const ids = toolResults(request.messages).filter(result => result.ok && result.data?.id).map(result => result.data.id)
            assert.equal(ids.length, 2)
            message = { role: 'assistant', content: null, tool_calls: ids.map((taskId, index) => tool('tasks_wait', { taskId, timeoutMs: 3000 }, 'wait-' + index)) }
            break
          }
          default: {
            const real = toolResults(request.messages).filter(result => result.data?.conclusion).map(result => result.data.conclusion)
            assert.equal(real.length, 2)
            assert(real.some(text => text.includes('RESEARCH_DELIVERED')))
            assert(real.some(text => text.includes('WRITER_DELIVERED')))
            message = { role: 'assistant', content: '主脑真实汇总：' + real.join('；') }
          }
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'owned-local-response-' + modelCalls.length, object: 'chat.completion', model: request.model,
        choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 7, completion_tokens: 11, total_tokens: 18 } }))
    } catch (error) {
      modelErrors.push(error.stack)
      res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'owned model fixture assertion failed' } }))
    }
  })
  await new Promise(resolve => models.listen(0, '127.0.0.1', resolve))
  const runtime = new NodeRuntime({ home, startChannels: false, device: 'owned-mcp-e2e' })
  const bots = ['brain', 'research', 'writer'].map(id => ({ id, name: id + 'Bot', providerId: id, model: id + '-model',
    harness: id === 'research' ? 'pi' : 'legacy', toolsEnabled: id === 'brain',
    persona: '职责：' + id, messages: [{ role: 'user', text: 'PRIVATE_DESKTOP_HISTORY_' + id }],
    summary: { text: 'PRIVATE_DESKTOP_SUMMARY_' + id, upTo: 1 }, memory: { profile: 'PRIVATE_DESKTOP_MEMORY_' + id }, files: [], skills: [] }))
  assert.equal(runtime.replaceState({ version: 6, bots, primaryBotId: 'brain', activeId: 'writer', shared: { files: [], skills: [] } }).ok, true)
  for (const bot of bots) assert.equal(runtime.config.upsertProfile({ id: bot.id, model: bot.model,
    baseUrl: `http://127.0.0.1:${models.address().port}/v1`, apiKey: 'owned-fake-key-' + bot.model }).ok, true)
  const gateway = runtime.enableIntegrations()
  const binding = gateway.createBinding({ id: 'codex', channel: 'mcp', allowedUsers: ['codex-owner'], allowTextDelegation: true })
  const node = createNodeServer({ runtime, rateLimit: 0 })
  const bound = await node.listen(0, '127.0.0.1')
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL('../integrations/mcp.mjs', import.meta.url))], stderr: 'pipe', env: {
      OPENBOT_NODE_URL: `http://127.0.0.1:${bound.port}`, OPENBOT_INTEGRATION_TOKEN: binding.token, OPENBOT_USER_ID: 'codex-owner'
    } })
  const client = new Client({ name: 'owned-real-stack', version: '1.0.0' })
  const stderr = [], protocolErrors = []
  transport.stderr.on('data', chunk => stderr.push(chunk.toString()))
  client.onerror = error => protocolErrors.push(error.message)
  try {
    await client.connect(transport)
    const call = async (name, args) => {
      const response = await client.callTool({ name, arguments: args })
      assert(!response.isError, JSON.stringify(response.content))
      return JSON.parse(response.content[0].text)
    }
    const status = await call('openbot_status', {})
    assert.equal(status.bot.id, 'brain')
    assert.equal(status.integration.allowTextDelegation, true)
    const accepted = await call('openbot_submit', { conversation_id: 'codex-work-one', request_id: 'external-proof-one', text: '请主脑委派研究与写作两个任务，并汇总真实结果。' })
    assert.equal(accepted.request.botId, 'brain')
    let result
    const deadline = Date.now() + 10000
    do {
      result = await call('openbot_result', { request_id: accepted.request.id })
      if (['done', 'failed', 'canceled', 'interrupted'].includes(result.request.status)) break
      await delay(20)
    } while (Date.now() < deadline)
    assert.deepEqual(modelErrors, [])
    assert.equal(result.request.status, 'done', JSON.stringify(result))
    assert.match(result.request.text, /主脑真实汇总/)
    assert.match(result.request.text, /RESEARCH_DELIVERED/)
    assert.match(result.request.text, /WRITER_DELIVERED/)
    assert.equal(modelCalls.length, 6)
    const workerTasks = gateway.executor.board.tasks
    assert.equal(workerTasks.length, 2)
    assert(workerTasks.every(task => task.status === 'done' && task.parentRunId === accepted.request.id && task.delegatorBotId === 'brain'))
    assert.equal(workerTasks.find(task => task.botId === 'research').apiExecution.harness, 'pi')
    assert.equal(workerTasks.find(task => task.botId === 'writer').apiExecution.harness, 'legacy')
    const duplicate = await call('openbot_submit', { conversation_id: 'codex-work-one', request_id: 'external-proof-one', text: '请主脑委派研究与写作两个任务，并汇总真实结果。' })
    assert.equal(duplicate.duplicate, true)
    assert.equal(duplicate.request.id, accepted.request.id)
    assert.equal(modelCalls.length, 6, 'logical retry must return the old receipt without another model call')
    const prompts = JSON.stringify(modelCalls.map(request => request.messages))
    assert(!prompts.includes('PRIVATE_DESKTOP_'))
    assert(!JSON.stringify(result).includes(binding.token))
    assert(!JSON.stringify(result).includes('owned-fake-key-'))
    assert.equal(stderr.join(''), '')
    assert.deepEqual(protocolErrors, [])
    const history = gateway.executor.history.data
    assert(history.events.some(event => event.type === 'approval' && event.ok === true))
    assert(history.runs.every(run => run.status === 'done'))
  } finally {
    await client.close()
    await node.close()
    models.closeAllConnections()
    await new Promise(resolve => models.close(resolve))
    fs.rmSync(home, { recursive: true, force: true })
  }
})
