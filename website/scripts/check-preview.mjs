import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'

const base = process.env.OPENBOT_DOCS_BASE || '/'
const url = 'http://127.0.0.1:4177' + base
try { await fetch(url); throw new Error('Port 4177 is already in use; refusing to check another process') }
catch (error) { if (error.message.includes('already in use')) throw error }
const server = spawn(process.execPath, ['node_modules/vitepress/bin/vitepress.js', 'preview', '--host', '127.0.0.1', '--port', '4177', '--strictPort'], { stdio: 'inherit', env: process.env })
const exited = once(server, 'exit')
try {
  let ready = false
  for (let attempt = 0; attempt < 60; attempt++) {
    if (server.exitCode !== null) throw new Error('Preview exited before readiness')
    try { if ((await fetch(url)).ok) { ready = true; break } } catch {}
    await delay(250)
  }
  if (!ready) throw new Error('Preview did not become ready')
  for (const script of ['scripts/verify-site.mjs', 'scripts/verify-product-landing.mjs', 'scripts/verify-product-motion.mjs', 'scripts/verify-companion-field.mjs', 'scripts/verify-product-preview.mjs', 'scripts/verify-idle-demo.mjs']) {
    const child = spawn(process.execPath, [script], { stdio: 'inherit', env: { ...process.env, OPENBOT_DOCS_URL: url } })
    const [code] = await once(child, 'exit')
    if (code !== 0) { process.exitCode = code || 1; break }
  }
} finally {
  server.kill('SIGTERM')
  await Promise.race([exited, delay(5000)])
  if (server.exitCode === null) server.kill('SIGKILL')
}
