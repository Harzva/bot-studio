'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const RENDERER_DIR = path.resolve(__dirname, '../renderer');

const CORE_COLOR_TOKENS = Object.freeze([
  '--bg',
  '--bg-side',
  '--bg-panel',
  '--text',
  '--text-2',
  '--text-3',
  '--accent',
  '--danger'
]);

const AUTHORIZED_TOKEN_FILES = new Set([
  'index.html',
  'openbot-macos.css',
  'openbot-quiet-ui.css',
  'openbot-dark-theme.css',
  'file-viewer.css',
  'openbot-game-room-viewer.css',
  'browser-recording-controls.css'
]);

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractRootBlocks(cssText) {
  const cleaned = stripComments(cssText);
  const blocks = [];
  const rootRe = /:root\b[^{]*\{/g;
  let match;
  while ((match = rootRe.exec(cleaned)) !== null) {
    const start = match.index + match[0].length;
    let depth = 1;
    let cursor = start;
    while (cursor < cleaned.length && depth > 0) {
      if (cleaned[cursor] === '{') depth++;
      else if (cleaned[cursor] === '}') depth--;
      cursor++;
    }
    blocks.push(cleaned.slice(start, cursor - 1));
  }
  return blocks;
}

function findCoreTokensInRoot(cssText) {
  const found = new Set();
  for (const block of extractRootBlocks(cssText)) {
    for (const token of CORE_COLOR_TOKENS) {
      const declRe = new RegExp(`(?:^|[;\\s])${token}\\s*:`);
      if (declRe.test(block)) {
        found.add(token);
      }
    }
  }
  return [...found];
}

test('core :root color tokens appear ONLY in the 7 authorized renderer files', () => {
  const violations = [];
  const entries = fs.readdirSync(RENDERER_DIR, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.endsWith('.css')) {
      if (AUTHORIZED_TOKEN_FILES.has(entry.name)) continue;
      const cssText = fs.readFileSync(path.join(RENDERER_DIR, entry.name), 'utf8');
      const tokens = findCoreTokensInRoot(cssText);
      if (tokens.length) {
        violations.push({ file: `renderer/${entry.name}`, tokens });
      }
    }
  }

  // Also ensure scoped classic-qq skin in openbot-game-space.css is NOT falsely flagged as :root
  const gameSpaceCss = fs.readFileSync(path.join(RENDERER_DIR, 'openbot-game-space.css'), 'utf8');
  assert.deepEqual(findCoreTokensInRoot(gameSpaceCss), []);

  // Verify the 7 authorized files actually exist
  for (const allowed of AUTHORIZED_TOKEN_FILES) {
    assert.equal(fs.existsSync(path.join(RENDERER_DIR, allowed)), true, `Missing authorized token file: ${allowed}`);
  }

  assert.deepEqual(violations, [], `Unauthorized :root core color token declarations found: ${JSON.stringify(violations)}`);
});
