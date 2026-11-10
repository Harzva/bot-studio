'use strict';

// First-party subprocess entry. Only the owning host supplies this bounded
// request; remote manifests never choose code paths or process arguments.
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const fail = message => { throw new Error(message); };
async function main() {
  const chunks = []; let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length; if (bytes > 2 * 1024 * 1024 + 8192) fail('Plugin preparation request too large.'); chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const keys = ['runtimeModule', 'storeRoot', 'indexUrl', 'packageName', 'version', 'timeoutMs', 'sourceType'];
  if (!input || Object.getPrototypeOf(input) !== Object.prototype || keys.some(key => !Object.hasOwn(input, key)) ||
      Object.keys(input).some(key => !keys.includes(key) && key !== 'indexSnapshot') || !['npm', 'git'].includes(input.sourceType)) fail('Invalid plugin preparation request.');
  const moduleFile = fs.realpathSync(fileURLToPath(input.runtimeModule));
  if (!/[\\/]node_modules[\\/]@openbot[\\/]bot-agent-runtime[\\/]src[\\/]index\.js$/.test(moduleFile)) fail('Unexpected runtime module.');
  const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(moduleFile), '..', 'package.json'), 'utf8'));
  if (pkg.name !== '@openbot/bot-agent-runtime' || pkg.version !== '0.6.0') fail('Unexpected runtime version.');
  if (typeof input.storeRoot !== 'string' || !path.isAbsolute(input.storeRoot) || path.resolve(input.storeRoot) === path.parse(input.storeRoot).root ||
      typeof input.packageName !== 'string' || !/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(input.packageName) || input.packageName.length > 214 ||
      typeof input.version !== 'string' || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?$/.test(input.version) ||
      !Number.isInteger(input.timeoutMs) || input.timeoutMs < 1000 || input.timeoutMs > 300000) fail('Invalid preparation selection.');
  const url = new URL(input.indexUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) fail('Invalid plugin index URL.');
  const snapshot = input.indexSnapshot;
  if (snapshot !== undefined && (typeof snapshot !== 'string' || Buffer.byteLength(snapshot) > 1024 * 1024 ||
      url.origin !== 'https://dsh.fish' || !/^\/api\/v1\/artifacts\/[^/]+\/install-plan$/.test(url.pathname))) fail('Invalid resolved index snapshot.');
  if (snapshot === undefined && bytes > 8192) fail('Plugin preparation request too large.');
  const fetchImpl = snapshot === undefined ? globalThis.fetch : (address, options) => {
    options?.signal?.throwIfAborted();
    if (address === url.href) return new Response(snapshot, { headers: { 'content-type': 'application/json' } });
    if (new URL(address).origin !== 'https://registry.npmjs.org') fail('Unexpected resolved registry request.');
    return globalThis.fetch(address, { ...options, redirect: 'error', credentials: 'omit' });
  };
  const { DshMarketplace, RUNTIME_VERSION } = await import(input.runtimeModule);
  if (RUNTIME_VERSION !== '0.6.0') fail('Runtime version mismatch.');
  const market = new DshMarketplace({ indexes: [url.href], registry: 'https://registry.npmjs.org/',
    storeRoot: input.storeRoot, timeoutMs: input.timeoutMs, fetchImpl });
  const receipt = input.sourceType === 'git'
    ? await require('./prepare-git.cjs').prepareGit({ market, indexUrl: url.href, packageName: input.packageName,
      version: input.version, storeRoot: input.storeRoot, runtime: { fingerprintBundle: (await import(input.runtimeModule)).fingerprintBundle },
      runtimeModule: input.runtimeModule, timeoutMs: input.timeoutMs })
    : await market.prepare({ indexUrl: url.href, packageName: input.packageName, version: input.version });
  process.stdout.write(JSON.stringify({ ok: true, receipt }) + '\n');
}
main().catch(() => { process.stderr.write('Plugin preparation failed.\n'); process.exitCode = 1; });
