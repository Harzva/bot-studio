import assert from 'node:assert/strict'
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve, sep } from 'node:path'
import { documentRoutes } from './document-routes.mjs'

const output = resolve(process.env.OPENBOT_DOCS_DIST || fileURLToPath(new URL('../.vitepress/dist/', import.meta.url)))
const base = process.env.OPENBOT_DOCS_BASE || '/'
assert(/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(base), 'OPENBOT_DOCS_BASE must be / or a slash-delimited project path')
const files = []
function visit(directory) {
  for (const entry of readdirSync(directory)) {
    const file = join(directory, entry), stat = lstatSync(file)
    assert(!stat.isSymbolicLink(), 'Pages artifact must not contain symbolic links')
    if (stat.isDirectory()) visit(file)
    else { assert(stat.isFile() && stat.nlink === 1, 'Pages artifact must contain regular files without hard links'); files.push(file) }
  }
}
visit(output)
for (const name of ['index.html', '404.html', 'favicon.svg', 'THIRD_PARTY_NOTICES.txt']) assert(existsSync(join(output, name)), 'Missing artifact file: ' + name)
if (existsSync(join(output, 'robots.txt'))) {
  const sitemap = /^Sitemap:\s*(https?:\/\/\S+)\s*$/m.exec(readFileSync(join(output, 'robots.txt'), 'utf8'))
  if (sitemap) assert(existsSync(join(output, new URL(sitemap[1]).pathname.split('/').pop())), 'robots.txt points to a missing sitemap artifact')
}
for (const route of documentRoutes) {
  const name = route === '/' ? 'index.html' : route.endsWith('/') ? route.slice(1) + 'index.html' : route.slice(1) + '.html'
  assert(existsSync(join(output, name)), 'Missing built document: ' + route)
}
let references = 0
for (const file of files.filter(file => file.endsWith('.html'))) {
  const html = readFileSync(file, 'utf8')
  const shippedRenderer = file.endsWith('/experience/renderer/index.html') && html.includes('Bot Studio')
  const historicalCompare = file.endsWith('/compare/index.html') && html.includes('OpenBot')
  assert(html.includes('BotStudio') || shippedRenderer || historicalCompare, 'Missing page title: ' + file)
  for (const match of html.matchAll(/\b(?:href|src)=["']([^"']+)["']/g)) {
    const value = match[1].replaceAll('&amp;', '&')
    if (/^(?:https?:|mailto:|tel:|data:|javascript:|#|\/\/)/.test(value)) continue
    const pathname = decodeURIComponent(value.split(/[?#]/)[0])
    if (!pathname) continue
    let target
    if (pathname.startsWith('/')) {
      assert(pathname.startsWith(base), 'Reference escapes configured base: ' + value)
      target = resolve(output, pathname.slice(base.length))
    } else target = resolve(dirname(file), pathname)
    assert(target === output || target.startsWith(output + sep), 'Reference escapes artifact: ' + value)
    const candidates = [target, target + '.html', join(target, 'index.html')]
    assert(candidates.some(candidate => existsSync(candidate) && lstatSync(candidate).isFile()), 'Missing local artifact reference: ' + value)
    references++
  }
}
console.log(JSON.stringify({ ok: true, base, pages: documentRoutes.length, files: files.length, localReferences: references, noSymbolicOrHardLinks: true }, null, 2))
