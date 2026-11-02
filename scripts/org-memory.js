#!/usr/bin/env node
'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { readProfileFile } = require('../src/meta-profile-host');
const { openOrgMemoryStore } = require('../src/org-memory-store');

const HELP = `Local organization memory core (not connected to the desktop App).
Explicit local-owner commands; never expose this CLI as an authenticated API.

node scripts/org-memory.js init --home /absolute/private-dir --organization organization.json
node scripts/org-memory.js write --home /absolute/private-dir --scope scope.json --input command.json
node scripts/org-memory.js query --home /absolute/private-dir --scope scope.json [--query text] [--limit 20]
node scripts/org-memory.js organization --home /absolute/private-dir --scope scope.json --input organization.json --expected-revision 0

No default App home, credentials, model requests, browser or container startup.
`;

function args(argv) {
  const action = argv[0];
  if (!action || ['help', '--help', '-h'].includes(action)) return { action: 'help' };
  const allowed = {
    init: ['home', 'organization'],
    write: ['home', 'scope', 'input'],
    query: ['home', 'scope', 'query', 'limit'],
    organization: ['home', 'scope', 'input', 'expected-revision']
  }[action];
  if (!allowed) throw Object.assign(new Error('Unknown command.'), { code: 'INVALID_ARGS' });
  const parsed = { action };
  for (let i = 1; i < argv.length; i += 2) {
    const name = argv[i].replace(/^--/, '');
    if (!argv[i].startsWith('--') || !allowed.includes(name) || parsed[name] !== undefined ||
        argv[i + 1] === undefined || argv[i + 1].startsWith('--')) {
      throw Object.assign(new Error('Unknown, duplicate or incomplete option.'), { code: 'INVALID_ARGS' });
    }
    parsed[name] = argv[i + 1];
  }
  const required = action === 'query' ? ['home', 'scope'] : allowed;
  for (const name of required) if (!parsed[name]) throw Object.assign(new Error('Missing --' + name), { code: 'INVALID_ARGS' });
  if (!path.isAbsolute(parsed.home)) throw Object.assign(new Error('--home must be absolute.'), { code: 'INVALID_ARGS' });
  for (const name of ['limit', 'expected-revision']) if (parsed[name] !== undefined) {
    if (!/^(0|[1-9][0-9]*)$/.test(parsed[name]) || !Number.isSafeInteger(Number(parsed[name]))) {
      throw Object.assign(new Error('Invalid --' + name), { code: 'INVALID_ARGS' });
    }
    parsed[name] = Number(parsed[name]);
  }
  return parsed;
}

async function main(argv) {
  const options = args(argv);
  if (options.action === 'help') { process.stdout.write(HELP); return; }
  // Parse all untrusted input files before acquiring a writer or creating a home.
  const organization = options.action === 'init' ? readProfileFile(options.organization) : undefined;
  const scopeInput = options.scope ? readProfileFile(options.scope) : null;
  const input = options.input ? readProfileFile(options.input) : null;
  const store = await openOrgMemoryStore({ home: options.home, organization });
  let result;
  try {
    if (options.action === 'init') result = { revision: store.snapshot().revision, initialized: true };
    else {
      // The human local owner selects this Bot context. A future server must
      // derive it from its authenticated binding, never from model arguments.
      const scope = store.issueScope(scopeInput);
      if (options.action === 'write') result = store.apply(scope, input);
      if (options.action === 'query') result = { records: store.query(scope, { query: options.query || '', limit: options.limit ?? 20 }) };
      if (options.action === 'organization') result = store.replaceOrganization(scope, input, options['expected-revision']);
    }
  } finally { await store.close(); }
  process.stdout.write(JSON.stringify({ ok: true, ...result }, null, 2) + '\n');
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  // A failed owned-lock release deliberately retains its loopback gate. The
  // local CLI has no outstanding async work here; exit after a synchronous error
  // receipt rather than hanging or claiming the lock was released.
  fs.writeSync(2, JSON.stringify({ ok: false, error: { code: error.code || 'FAILED', message: error.message } }) + '\n');
  process.exit(1);
});

module.exports = { main, args };
