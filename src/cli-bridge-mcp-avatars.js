'use strict';

const fs = require('node:fs');
const path = require('node:path');

let cached;

function safeKey(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
}

function namespaceSvg(source, key) {
  let svg = String(source || '')
    .replace(/^\s*<\?xml[^>]*>\s*/i, '')
    .replace(/\s+xmlns(?::[\w-]+)?\s*=\s*(["']).*?\1/gi, '');
  const ids = new Map();
  svg = svg.replace(/\bid\s*=\s*(["'])(.*?)\1/g, (match, quote, id) => {
    const replacement = `ob-${safeKey(key)}-${safeKey(id)}`;
    ids.set(id, replacement);
    return `id=${quote}${replacement}${quote}`;
  });
  for (const [from, to] of ids) {
    const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    svg = svg
      .replace(new RegExp(`url\\(\\s*(['"]?)#${escaped}\\1\\s*\\)`, 'g'), `url(#${to})`)
      .replace(new RegExp(`((?:xlink:)?href\\s*=\\s*['"])#${escaped}(['"])`, 'g'), `$1#${to}$2`)
      .replace(new RegExp(`(aria-(?:labelledby|describedby)\\s*=\\s*['"][^'"]*)\\b${escaped}\\b`, 'g'), match => match.replace(from, to));
  }
  if (/https?:\/\//i.test(svg)) {
    throw new Error(`Avatar ${key} contains a forbidden external URL after xmlns stripping.`);
  }
  return svg;
}

function toSymbol(source, key) {
  const svg = namespaceSvg(source, key).trim();
  const open = svg.match(/^<svg\b([^>]*)>/i);
  if (!open || !/<\/svg>\s*$/i.test(svg)) throw new Error(`Avatar ${key} is not a self-contained SVG.`);
  const viewBox = open[1].match(/\bviewBox\s*=\s*(["'])(.*?)\1/i);
  const body = svg.replace(/^<svg\b[^>]*>/i, '').replace(/<\/svg>\s*$/i, '');
  return `<symbol id="ob-avatar-${safeKey(key)}" viewBox="${viewBox ? viewBox[2] : '0 0 128 128'}">${body}</symbol>`;
}

function buildAvatarAssets() {
  if (cached) return cached;
  const rendererDir = path.resolve(__dirname, '..', 'renderer');
  const logoDir = path.join(rendererDir, 'assets', 'agent-logos');
  const definitions = [];
  const keys = [];

  for (const file of fs.readdirSync(logoDir).filter(name => name.endsWith('.svg')).sort()) {
    const key = file.slice(0, -4);
    definitions.push(toSymbol(fs.readFileSync(path.join(logoDir, file), 'utf8'), key));
    keys.push(key);
  }
  // The repository has 19 physical logo files. Keep the documented twentieth
  // agent-openai slot as a namespaced alias of the exact same local codex.svg.
  definitions.push(toSymbol(fs.readFileSync(path.join(logoDir, 'codex.svg'), 'utf8'), 'agent-openai'));
  keys.push('agent-openai');

  // These are the repository's original local vector families, not network assets.
  const characters = require(path.join(rendererDir, 'openbot-characters.js'));
  for (const character of characters.characters) {
    const key = `character-${character.id}`;
    definitions.push(toSymbol(characters.svg(character.id, {
      size: 96,
      state: 'idle',
      motion: 'off',
      withStyle: false,
      label: character.name,
    }), key));
    keys.push(key);
  }
  const studio = require(path.join(rendererDir, 'openbot-studio-avatars.js'));
  for (const character of studio.characters) {
    const key = `studio-${character.id}`;
    definitions.push(toSymbol(studio.svg(character.id, { size: 96 }), key));
    keys.push(key);
  }

  const css = String(characters.css || '');
  if (/https?:\/\//i.test(css)) throw new Error('Character CSS contains a forbidden external URL.');
  cached = {
    definitions: `<svg class="avatar-definitions" aria-hidden="true" focusable="false"><defs>${definitions.join('')}</defs></svg>`,
    css,
    keys: Object.freeze(keys),
  };
  return Object.freeze(cached);
}

module.exports = { buildAvatarAssets, namespaceSvg, toSymbol };
