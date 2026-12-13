#!/usr/bin/env node
'use strict';

// Standalone second-level verification gate for mcp-ui-pack (runs in <1s, zero Electron needed).
// Verifies Ed25519 signature, file SHA-256 pins, zero native binaries / cordis patches,
// default-src 'none' CSP compliance, 3-card x 4-skin DOM markers, and XSS escape resilience.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {
  VALID_UI_SKINS,
  defaultOfficialTrustKeys,
  verifyPackDirectory,
  applyInitialSkin,
} = require('../src/mcp-ui-pack-resolver');

const REQUIRED_CARD_MARKERS = Object.freeze({
  'ui://openbot/bot-directory': ['id="btn-skin-switch"', 'id="skin-menu"', 'data-skin-option="studio"', 'data-skin-option="kimi"', 'data-skin-option="rail"', 'data-skin-option="terminal"'],
  'ui://openbot/task-status': ['id="btn-show-all"', '显示全部', 'showAll: false', 'empty-card-filtered', 'id="btn-skin-switch"', 'id="skin-menu"'],
  'ui://openbot/space-workspace': ['id="btn-skin-switch"', 'id="skin-menu"', 'data-skin-option="studio"', 'data-skin-option="terminal"'],
});

function extractInlineScripts(html) {
  const scripts = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    const attrs = m[1] || '';
    if (/type\s*=\s*["']application\/json["']/i.test(attrs)) continue;
    scripts.push(m[2]);
  }
  return scripts;
}

function checkScriptSyntaxAndXssResilience(uri, html) {
  const scripts = extractInlineScripts(html);
  if (!scripts.length) throw new Error(`${uri} contains no inline script block`);
  for (let i = 0; i < scripts.length; i += 1) {
    // Syntax parse check inside an isolated VM compiler (does not execute).
    new vm.Script(scripts[i], { filename: `${uri}#script-${i}.js` });
  }
  const joined = scripts.join('\n');
  // Enforce zero dangerous HTML/JS execution sinks across all cards.
  const forbiddenSinks = [/\beval\s*\(/, /\bnew\s+Function\s*\(/, /\bdocument\.write\s*\(/, /\.outerHTML\s*=/, /\.insertAdjacentHTML\s*\(/];
  for (const re of forbiddenSinks) {
    if (re.test(joined)) throw new Error(`Forbidden XSS sink ${re} detected in ${uri}`);
  }
  // Any .innerHTML assignment must be strictly bounded to avatarHtml(...) local SVG helper.
  const innerHtmlLines = joined.split('\n').filter(line => /\.innerHTML\s*=/.test(line));
  for (const line of innerHtmlLines) {
    if (!/\.innerHTML\s*=\s*avatarHtml\s*\(/.test(line)) {
      throw new Error(`Unbounded .innerHTML sink detected in ${uri}: ${line.trim().slice(0, 120)}`);
    }
  }
  return scripts.length;
}

function verifyMcpUiPackGate({ packDir, trustKeys = defaultOfficialTrustKeys() } = {}) {
  const dir = path.resolve(packDir);
  const verified = verifyPackDirectory(dir, { trustKeys });
  const cardChecks = {};

  for (const [uri, card] of Object.entries(verified.cards)) {
    const markers = REQUIRED_CARD_MARKERS[uri] || [];
    for (const marker of markers) {
      if (!card.html.includes(marker)) {
        throw new Error(`Card ${uri} missing required marker: ${marker}`);
      }
    }
    for (const skin of VALID_UI_SKINS) {
      const skinned = applyInitialSkin(card.html, skin);
      if (!skinned.includes(`<html lang="zh-CN" data-skin="${skin}">`)) {
        throw new Error(`Card ${uri} failed skin application for ${skin}`);
      }
      if (!skinned.includes(`data-skin-option="${skin}" aria-checked="true"`)) {
        throw new Error(`Card ${uri} failed active skin menu toggle for ${skin}`);
      }
    }
    const scriptCount = checkScriptSyntaxAndXssResilience(uri, card.html);
    cardChecks[uri] = {
      file: card.file,
      bytes: card.bytes,
      sha256: card.sha256,
      payloadSchemaVersion: card.payloadSchemaVersion,
      skinsVerified: VALID_UI_SKINS.length,
      inlineScriptsParsed: scriptCount,
      xssGuardOk: true,
    };
  }

  return {
    ok: true,
    packDir: dir,
    releaseDigest: verified.releaseDigest,
    version: verified.version,
    keyId: verified.keyId,
    cards: cardChecks,
  };
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    let packDir = null;
    let publicKeyFile = null;
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--dir') packDir = args[++i];
      else if (args[i] === '--pubkey') publicKeyFile = args[++i];
    }
    if (!packDir) {
      process.stdout.write('Usage: node scripts/verify-mcp-ui-pack.js --dir <packDir> [--pubkey <ed25519-pub.pem>]\n');
      process.exit(1);
    }
    const trustKeys = publicKeyFile
      ? [{ id: 'openbot-desktop-2026-10', publisher: 'openbot', publicKey: fs.readFileSync(path.resolve(publicKeyFile), 'utf8'), revoked: false }]
      : defaultOfficialTrustKeys();
    const report = verifyMcpUiPackGate({ packDir, trustKeys });
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } catch (err) {
    process.stderr.write(`verify-mcp-ui-pack failed: ${err?.code ? err.code + ': ' : ''}${err?.message || err}\n`);
    process.exit(1);
  }
}

module.exports = { verifyMcpUiPackGate };
