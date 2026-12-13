import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, relative, sep } from 'node:path'

const source = fileURLToPath(new URL('../', import.meta.url))
function articles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith('.') || ['node_modules', 'public', 'scripts'].includes(entry.name)) return []
    const file = join(directory, entry.name)
    if (entry.isDirectory()) return articles(file)
    return entry.name.endsWith('.md') && !['README.md', 'PRODUCT.md'].includes(entry.name) ? [file] : []
  })
}

const articleRoutes = articles(source).map(file => {
  const route = '/' + relative(source, file).split(sep).join('/').replace(/\.md$/, '')
  return route === '/index' ? '/' : route.replace(/\/index$/, '/')
}).sort((left, right) => left.localeCompare(right))

// Static HTML destinations are copied from public/ and have no Markdown source.
export const documentRoutes = [...articleRoutes, '/bot-as-anything/index']
