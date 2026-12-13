'use strict';

// Augment a copy of the existing graph shell. Read graph data only in the
// user's own browser through the original local asset references.
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');

function collect(staged) {
  const bySource = new Map();
  const vaults = new Set();
  let mappedDestinations = 0;
  for (const entry of fs.readdirSync(staged, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const file = path.join(staged, entry.name, 'imported-history-index.json');
    if (!fs.existsSync(file)) continue;
    if (!fs.lstatSync(file).isFile()) throw new Error('Expected a local imported-history index');
    // Select only the four fields used in a link. Titles, messages and profile
    // contents never enter this exporter or its generated mapping.
    const selectors = '[.vaultId, .name, (.sessions | map([.sourceConversationId, .threadId]))]';
    const projected = execFileSync('/usr/bin/jq', ['-ce', selectors, file], {encoding:'utf8', maxBuffer:32*1024*1024});
    const [vaultId, name, sessions] = JSON.parse(projected);
    if (typeof name !== 'string' || !name.trim() || name.length > 200 || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(vaultId) ||
        entry.name !== vaultId || vaults.has(vaultId)) throw new Error('Invalid library identity');
    vaults.add(vaultId);
    for (const [source, thread] of sessions) {
      if (typeof source !== 'string' || !source || source.length > 8192 || source.includes('\0') ||
          typeof thread !== 'string' || !/^thread_[0-9a-f]{40}$/.test(thread)) throw new Error('Invalid session mapping');
      if (!bySource.has(source)) bySource.set(source, new Map());
      const destinations = bySource.get(source);
      const key = vaultId + '/' + thread;
      if (!destinations.has(key)) { mappedDestinations++; destinations.set(key, [vaultId, name, thread]); }
    }
  }
  if (!vaults.size) throw new Error('No library indices found');
  const links = [...bySource].map(([source, destinations]) => [source, [...destinations.values()]]);
  return {links, counts:{vaults:vaults.size, indexedSessions:links.length, mappedDestinations,
    ambiguousSessions:links.filter(([, choices]) => choices.length > 1).length}};
}

function installGraphLinks() {
  const source = document.getElementById('vault-graph-links');
  const links = new Map(JSON.parse(source.textContent));
  const inspector = document.getElementById('inspector-content');
  if (!inspector) return;
  function update() {
    const details = inspector.querySelector('.session-dossier');
    const id = details && details.querySelector('.session-id-value');
    if (!id || details.querySelector('[data-vault-destinations]')) return;
    const choices = links.get(id.textContent) || [];
    const box = document.createElement('div');
    box.dataset.vaultDestinations = '';
    if (!choices.length) {
      box.className = 'session-source-note';
      box.textContent = '此会话尚未映射到本机资料库。';
    } else {
      if (choices.length > 1) {
        const label = document.createElement('p');
        label.textContent = '选择要打开的资料库';
        box.appendChild(label);
      }
      for (const [vaultId, name, thread] of choices) {
        const link = document.createElement('a');
        link.className = 'fit-button';
        const repeated = choices.some(choice => choice[1] === name && (choice[0] !== vaultId || choice[2] !== thread));
        link.textContent = '在 ' + name + ' 中打开' + (repeated ? ' (' + vaultId + ' · ' + thread.slice(-8) + ')' : '');
        link.href = 'botstudio://vault/' + encodeURIComponent(vaultId) + '/thread/' + encodeURIComponent(thread);
        link.addEventListener('click', event => { if (!event.isTrusted) event.preventDefault(); });
        box.appendChild(link);
      }
    }
    id.after(box);
  }
  new MutationObserver(update).observe(inspector, {childList:true});
  update();
}

function exportGraph({graph, staged, output}) {
  const original = path.join(graph, 'graph.html');
  const source = fs.readFileSync(original, 'utf8');
  if (!source.includes('id="inspector-content"') || !source.includes('src="./graph-app.js"')) throw new Error('Unsupported graph shell');
  const {links,counts} = collect(staged);
  const html = source.replace(/(src|href)="\.\/([^"#?]+)"/g, (_, attr, file) => {
    if (path.basename(file) !== file) throw new Error('Unexpected graph asset path');
    const absolute = path.join(graph, file);
    if (!fs.statSync(absolute).isFile()) throw new Error('Missing graph asset');
    return attr + '="' + pathToFileURL(absolute).href + '"';
  });
  const data = JSON.stringify(links).replaceAll('<', '\\u003c');
  const enhancement = '<style>[data-vault-destinations]{display:flex;align-items:center;gap:.5rem;flex-wrap:wrap;margin:.6rem 0}[data-vault-destinations] p{width:100%;margin:0}</style>' +
    '<script type="application/json" id="vault-graph-links">' + data + '</script>' +
    '<script>document.addEventListener("DOMContentLoaded",' + installGraphLinks.toString() + ');</script>';
  const rendered = html.replace('</body>', () => enhancement + '\n</body>');
  if (rendered === html) throw new Error('Unsupported graph document');
  fs.mkdirSync(path.dirname(output), {recursive:true, mode:0o700});
  if (fs.existsSync(output)) {
    if (!fs.lstatSync(output).isFile() || fs.readFileSync(output,'utf8') !== rendered) throw new Error('Output already exists with different contents');
  } else fs.writeFileSync(output, rendered, {flag:'wx',mode:0o600});
  return counts;
}

if (require.main === module) {
  const {values} = parseArgs({options:{graph:{type:'string'}, staged:{type:'string'}, output:{type:'string'}}});
  if (![values.graph, values.staged, values.output].every(p => typeof p === 'string' && path.isAbsolute(p))) throw new Error('Pass absolute --graph, --staged and --output paths');
  console.log(JSON.stringify(exportGraph(values)));
}
module.exports = {exportGraph};
