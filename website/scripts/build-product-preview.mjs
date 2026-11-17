import { readFileSync, writeFileSync, mkdirSync, readdirSync, lstatSync, existsSync, rmSync, copyFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

const website = fileURLToPath(new URL('../', import.meta.url))
const root = resolve(website, '..')
const out = join(website, 'public/experience')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const require = createRequire(import.meta.url)
const appVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const source = {}, generated = {}, excluded = []
const htmlPath = 'renderer/index.html'
let html = readFileSync(join(root, htmlPath), 'utf8')
const seedAnchor = 'var s = seed();'
const scriptAnchor = '<script src="openbot-i18n.js"></script>'
const appTitles = ['<title>OpenBot</title>', '<title>Bot Studio</title>']
const matchingTitles = appTitles.filter(title => html.includes(title))
if (matchingTitles.length !== 1) throw new Error('Preview export needs review: App title changed')
const [titleAnchor] = matchingTitles
for (const anchor of [seedAnchor, scriptAnchor, "connect-src 'none'", titleAnchor]) {
  if (html.split(anchor).length !== 2) throw new Error('Preview export needs review: unique App anchor changed')
}
const shared = [...new Set(Array.from(html.matchAll(/(?:src|href)="(\.\.\/src\/[^"?#]+)"/g), match => match[1].slice(3)))]
if (!shared.length || shared.some(name => !/^src\/[a-z0-9-]+\.js$/.test(name))) throw new Error('Unexpected shared browser module')
if (existsSync(out)) {
  const marker = join(out, 'manifest.json')
  if (!existsSync(marker) || JSON.parse(readFileSync(marker, 'utf8')).generator !== 'openbot-public-preview-v1') throw new Error('Refusing to replace an unowned preview directory')
  rmSync(out, { recursive: true })
}
mkdirSync(out, { recursive: true })
function copy(name) {
  const absolute = join(root, name), info = lstatSync(absolute)
  if (info.isSymbolicLink()) throw new Error('Preview sources must not contain symbolic links')
  if (info.isDirectory()) { for (const item of readdirSync(absolute).sort()) if (!item.startsWith('.')) copy(join(name, item)); return }
  // Desktop auxiliary windows include server-filled templates and are not part
  // of the public browser surface. Only export the actual main App document.
  if (name.endsWith('.html') && name !== htmlPath) { excluded.push(name); return }
  const bytes = readFileSync(absolute), target = join(out, name)
  mkdirSync(dirname(target), { recursive: true }); copyFileSync(absolute, target)
  source[name] = hash(bytes); generated[name] = source[name]
}
copy('renderer'); shared.forEach(copy)
const fixture = Buffer.from('window.OpenBotPublicPreviewVersion = ' + JSON.stringify(appVersion) + ';\n' + readFileSync(join(website, 'demo/fixture.js'), 'utf8'))
// Existing visitors may have cached the earlier one-way ready protocol. Give
// each fixture its content revision independently of the unchanged App assets.
html = html.replace(scriptAnchor, '<script src="../fixture.js?v=' + hash(fixture).slice(0, 16) + '"></script>\n' + scriptAnchor)
  .replace(seedAnchor, 'var s = window.OpenBotPublicDemoFixture || seed();')
  .replace("connect-src 'none'", "connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'")
  .replace(titleAnchor, '<title>Bot Studio · 交互演示</title>')
// Keep script attributes/order and inline code unchanged while allowing cold
// connections to fetch the same owned static scripts before parser execution.
const scriptUrls = [...new Set(Array.from(html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/g), match => match[1]))]
if (!scriptUrls.length) throw new Error('Preview export needs external script review')
for (const url of scriptUrls) {
  const target = relative(out, resolve(out, dirname(htmlPath), url.split('?')[0]))
  if (!/^[a-zA-Z0-9_./?=-]+$/.test(url) || target.startsWith('../') || (!Object.hasOwn(generated, target) && target !== 'fixture.js')) throw new Error('Unowned preview preload: ' + url)
}
const firstScript = html.indexOf('<script ')
if (firstScript < 0 || firstScript > html.indexOf('</head>')) throw new Error('Preview script anchor moved out of head')
html = html.slice(0, firstScript) + scriptUrls.map(url => '<link rel="preload" as="script" href="' + url + '">').join('\n') + '\n' + html.slice(firstScript)
writeFileSync(join(out, htmlPath), html); generated[htmlPath] = hash(Buffer.from(html))
writeFileSync(join(out, 'fixture.js'), fixture); generated['fixture.js'] = hash(fixture)
// The scene rail and role showcase reuse the App characters and its night paint
// layer. Static SVG images need their own embedded CSS, without a DOM wrapper.
const characters = require(join(root, 'renderer/openbot-characters.js'))
const avatarCharacters = {
  brain: 'capsule', scout: 'sprout', design: 'tuantuan',
  writer: 'fold', planner: 'peek', analyst: 'bubble', developer: 'bolt',
  reviewer: 'ink', translator: 'mochi', assistant: 'cloud',
}
const knownCharacters = new Set(characters.characters.map(character => character.id))
for (const character of Object.values(avatarCharacters)) {
  if (!knownCharacters.has(character)) throw new Error('Unknown App character in website export: ' + character)
}
const nightPalette = readFileSync(join(root, 'renderer/openbot-avatar-theme.css'), 'utf8').replaceAll('.ob-avatar--family ', '')
mkdirSync(join(out, 'avatars'))
for (const [scene, character] of Object.entries(avatarCharacters)) {
  const svg = characters.svg(character, { state: 'idle', motion: 'off', phase: 0, size: 128,
    label: 'OpenBot companion: ' + character, withStyle: true }).replace('</svg>', '<style>' + nightPalette + '</style></svg>')
  const name = 'avatars/' + scene + '.svg'
  writeFileSync(join(out, name), svg); generated[name] = hash(Buffer.from(svg))
}
const license = readFileSync(join(root, 'LICENSE'))
writeFileSync(join(out, 'avatars/LICENSE.txt'), license); generated['avatars/LICENSE.txt'] = hash(license)
const manifest = { generator: 'openbot-public-preview-v1', appVersion,
  source, generated, excluded, adapted: [htmlPath], htmlEntry: htmlPath, syntheticFixture: 'website/demo/fixture.js',
  demoProtocol: 1, avatarCharacters, bridge: null, persistentStorage: false,
  sourceSha256: hash(Buffer.from(JSON.stringify(source))), bytes: Object.keys(generated).reduce((total, name) => total + readFileSync(join(out, name)).length, 0) }
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log(JSON.stringify({ preview: relative(root, out), appVersion: manifest.appVersion, sourceFiles: Object.keys(source).length, bytes: manifest.bytes, sourceSha256: manifest.sourceSha256 }))
