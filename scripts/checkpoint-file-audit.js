#!/usr/bin/env node
'use strict';

const service = require('../src/file-audit-checkpoints');

function main(argv) {
  const commands = { create: service.createCheckpoint, run: service.runCheckpoint, inspect: service.inspectCheckpoint, resume: service.resumeCheckpoint };
  const usage = 'Usage: node scripts/checkpoint-file-audit.js <create|run|inspect|resume> --root <input-directory> --state <outside-state-file> [--max-steps <0..256>]';
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) { process.stdout.write(usage + '\n'); return; }
  const command = argv[0];
  if (!Object.hasOwn(commands, command)) throw new service.FileAuditCheckpointError('INVALID_ARGUMENTS', usage);
  const options = {};
  const seen = new Set();
  for (let index = 1; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!['--root', '--state', '--max-steps'].includes(key) || value === undefined || value.startsWith('--') || seen.has(key)) throw new service.FileAuditCheckpointError('INVALID_ARGUMENTS', usage);
    seen.add(key);
    if (key === '--root') options.root = value;
    else if (key === '--state') options.statePath = value;
    else {
      if (!['run', 'resume'].includes(command) || !/^(0|[1-9]\d*)$/.test(value)) throw new service.FileAuditCheckpointError('INVALID_ARGUMENTS', usage);
      options.maxSteps = Number(value);
    }
  }
  const result = commands[command](options);
  process.stdout.write(JSON.stringify({ ok: true, ...result }) + '\n');
}
try { main(process.argv.slice(2)); } catch (error) {
  const known = error instanceof service.FileAuditCheckpointError;
  process.stderr.write(JSON.stringify({ ok: false, error: { code: known ? error.code : 'CHECKPOINT_FAILED', message: known ? error.message : 'The checkpoint operation failed safely. Inspect the explicit state file before retrying.' } }) + '\n');
  process.exitCode = 1;
}
