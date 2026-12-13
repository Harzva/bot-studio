#!/usr/bin/env node
import fs from 'node:fs';
import { resolve, isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { createIdentityService } from './index.mjs';
import lockModule from '../../src/node-instance-lock.js';

/** Run on the identity server as its OS owner, while the identity daemon is stopped.
 * Passwords come from a private file, never process arguments or console output. */
function readPrivate(file) {
  if (!isAbsolute(file || '')) throw Error('A private absolute input file is required');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o777) !== 0o600 || st.uid !== process.getuid() || st.size > 8192) throw Error('Invalid private input');
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally { fs.closeSync(fd); }
}

let service, lock;
try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    data: { type: 'string', default: './identity-data' }, file: { type: 'string' },
  } });
  if (positionals.length !== 1 || !['bootstrap-admin', 'reset-admin-password'].includes(positionals[0])) throw Error('Invalid operation');
  const input = readPrivate(values.file), dir = resolve(values.data);
  lock = await lockModule.acquireNodeInstanceLock(dir);
  service = await createIdentityService({ dir, baseURL: process.env.BETTER_AUTH_URL || 'http://127.0.0.1:4319', secret: process.env.BETTER_AUTH_SECRET, emailEnabled: false });
  const result = await (positionals[0] === 'bootstrap-admin' ? service.bootstrapAdmin(input) : service.recoverAdmin(input));
  console.log(JSON.stringify({ ok: true, employeeNumber: result.employee?.employeeNumber || result.employeeNumber, mustChangePassword: true }));
} catch (error) {
  console.error(/^HT_[A-Z_]+$/.test(error.code || '') ? error.code : 'Employee administration failed: stop the identity service and check the private input, secret and data directory');
  process.exitCode = 1;
} finally { service?.close(); await lock?.release(); }
