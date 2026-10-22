import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const require = createRequire(import.meta.url)
const { NodeRuntime } = require('../../node/runtime.js')
const { createNodeServer } = require('../../node/server.js')
const markdown = readFileSync(new URL('../reference/node-api.md', import.meta.url), 'utf8')
const home = mkdtempSync(join(tmpdir(), 'openbot-doc-api-'))
const runtime = new NodeRuntime({ home, startChannels: false, log: () => {} })
const server = createNodeServer({ runtime, log: () => {}, appVersion: require('../../package.json').version })
const checks = []

function example(language, label) {
  const marker = '```' + language + ' [' + label + ']\n'
  const start = markdown.indexOf(marker)
  assert(start >= 0, 'Missing documented example: ' + label)
  const end = markdown.indexOf('\n```', start + marker.length)
  assert(end > start)
  return markdown.slice(start + marker.length, end)
}
function run(command, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', data => { stdout += data })
    child.stderr.on('data', data => { stderr += data })
    const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error(command + ' example timed out')) }, 15000)
    child.on('error', error => { clearTimeout(timer); reject(error) })
    child.on('exit', code => {
      clearTimeout(timer)
      if (code !== 0) return reject(new Error(command + ' example failed: ' + stderr.replaceAll(runtime.token, '[redacted]')))
      assert(!stdout.includes(runtime.token), 'Example must not print node credential')
      resolve(stdout)
    })
  })
}
try {
  runtime.start()
  const { port } = await server.listen(0, '127.0.0.1')
  const base = 'http://127.0.0.1:' + port
  const env = { ...process.env, OPENBOT_NODE_URL: base, OPENBOT_TOKEN: runtime.token }
  const ping = await (await fetch(base + '/api/v1/ping')).json()
  assert.equal(ping.ok, true); assert.equal(ping.version, 1)
  checks.push('ping returns protocol version 1, not app version')
  assert.equal((await fetch(base + '/api/v1/health')).status, 401)
  checks.push('private endpoint rejects missing node credential')
  const curl = await run('/bin/bash', ['-c', example('bash', 'curl')], env)
  assert.equal(JSON.parse(curl).ok, true); checks.push('documented curl example')
  const python = await run('python3', ['-c', example('python', 'Python')], env)
  assert(python.includes("'ok': True")); checks.push('documented Python example')
  const javascript = await run(process.execPath, ['--input-type=module', '-e', example('js', 'Node.js')], env)
  assert(javascript.includes('ok: true')); checks.push('documented Node.js example')
  console.log(JSON.stringify({ ok: true, passed: checks.length, checks, realModelCalls: 0, isolatedNode: true }, null, 2))
} finally {
  await server.close()
  rmSync(home, { recursive: true, force: true })
}
