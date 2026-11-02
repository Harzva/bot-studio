#!/usr/bin/env node
import { createRequire } from 'node:module';
const { ensurePreviewCertificate, exportPreviewCa } = createRequire(import.meta.url)('../src/preview-tls');
try {
  const args = process.argv.slice(2), options = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--dir', '--host', '--days', '--export-ca'].includes(args[i]) || !args[i + 1] || Object.hasOwn(options, args[i].slice(2)))
      throw Error('Use --dir PRIVATE_DIR --host IPV4 [--days 1..30] [--export-ca FILE_IN_SEPARATE_PRIVATE_DIR].');
    options[args[i].slice(2)] = args[i + 1];
  }
  const value = ensurePreviewCertificate({ dir: options.dir, host: options.host,
    days: options.days === undefined ? 7 : Number(options.days) });
  const exported = options['export-ca'] === undefined ? {} : exportPreviewCa({ certFile: value.certFile,
    keyFile: value.keyFile, host: value.host, exportFile: options['export-ca'] });
  console.log(JSON.stringify({ ok: true, developmentOnly: true, created: value.created, dir: value.dir,
    host: value.host, certFile: value.certFile, keyFile: value.keyFile, caCertFile: value.caCertFile,
    ...value.metadata, ...exported, trustInstalled: false,
    next: 'Manually install only ' + (exported.caInstallFile ? 'caInstallFile' : 'caCertFile') + ' as a trusted CA on your test phone. Never copy either private key. Bypassing a certificate warning does not establish system trust.' }));
} catch (error) {
  console.error('Android preview certificate: ' + error.message);
  process.exitCode = 1;
}
