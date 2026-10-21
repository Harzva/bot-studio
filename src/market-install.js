'use strict';
// Dedicated Node process: Electron's executable is not a Node/npm installer.
const { resolveDshRuntimeModule } = require('./dsh-module');
const { INDEX, reviewed } = require('./market-catalog');
const { publicFetch } = require('./market-network');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
async function prepare({ storeRoot, packageName, version }) {
  const entry = reviewed(packageName, version);
  const { DshMarketplace } = await import(resolveDshRuntimeModule('@openbot/bot-agent-runtime'));
  const market = new DshMarketplace({ indexes: [INDEX], storeRoot, fetchImpl: publicFetch });
  const receipt = await market.prepare({ indexUrl: INDEX, packageName, version });
  if (receipt.integrity !== entry.versions[version]) throw new Error('插件内容与已审阅版本不一致');
  return receipt;
}
if (require.main === module) {
  let input = '';
  process.stdin.on('data', data => { input += data; if (input.length > 16384) process.exitCode = 1; });
  process.stdin.on('end', async () => {
    try { if (process.exitCode) throw new Error('安装请求过大'); process.stdout.write(JSON.stringify({ ok: true, receipt: await prepare(JSON.parse(input)) })); }
    catch (error) { process.stdout.write(JSON.stringify({ ok: false, code: error.code || 'MARKET_INSTALL', message: error.message })); process.exitCode = 1; }
  });
}
function installerNode() {
  const candidates = [...(process.versions.electron ? [] : [process.execPath]),
    ...(process.env.PATH || '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, 'node')),
    '/opt/homebrew/bin/node', '/usr/local/bin/node'];
  for (const candidate of candidates) {
    try {
      const node = fs.realpathSync(candidate);
      fs.accessSync(node, fs.constants.X_OK);
      fs.accessSync(path.join(path.dirname(node), 'npm'), fs.constants.X_OK);
      return node;
    } catch (_) { /* Try the next locally installed Node/npm pair. */ }
  }
  throw Object.assign(new Error('安装插件需要本机 Node.js 22 或更高版本及 npm。安装后重新打开 OpenBot。'), { code: 'MARKET_NODE_REQUIRED' });
}
// Inline owned bootstrap also works in a packaged ASAR; third-party code remains
// in the user's isolated artifact directory. Only the physical SDK is imported.
function installInNode(request, { signal } = {}) {
  reviewed(request.packageName, request.version);
  signal?.throwIfAborted();
  const node = installerNode();
  const source = `const https=require('node:https');const publicFetch=${publicFetch.toString()};
    const abort=new AbortController();process.on('SIGTERM',()=>abort.abort());
    let input='';process.stdin.on('data',x=>input+=x);process.stdin.on('end',async()=>{
      try{if(Number(process.versions.node.split('.')[0])<22)throw Error('安装插件需要 Node.js 22 或更高版本');
      const req=JSON.parse(input);const {DshMarketplace}=await import(req.runtime);
      const m=new DshMarketplace({indexes:[req.index],storeRoot:req.storeRoot,fetchImpl:publicFetch});
      const receipt=await m.prepare({indexUrl:req.index,packageName:req.packageName,version:req.version,signal:abort.signal});
      process.stdout.write(JSON.stringify({ok:true,receipt}));}
      catch(e){process.stdout.write(JSON.stringify({ok:false,message:e.message,code:e.code||'MARKET_INSTALL'}));process.exitCode=1;}});`;
  return new Promise((resolve, reject) => {
    const child = spawn(node, ['-e', source], { env: { PATH: path.dirname(node) + ':/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', overflow = false;
    const abort = () => child.kill('SIGTERM');
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdout.on('data', data => { output += data; if (output.length > 128 * 1024) { overflow = true; abort(); } });
    child.stderr.on('data', () => {});
    child.on('error', error => { signal?.removeEventListener('abort', abort); reject(error); });
    child.stdin.on('error', () => {});
    child.on('close', () => {
      signal?.removeEventListener('abort', abort);
      try {
        signal?.throwIfAborted();
        if (overflow) throw new Error('插件安装响应过大');
        const result = JSON.parse(output);
        if (!result.ok) throw Object.assign(new Error(result.message), { code: result.code });
        resolve(result.receipt);
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ ...request, index: INDEX, runtime: resolveDshRuntimeModule('@openbot/bot-agent-runtime') }));
  });
}
module.exports = { prepare, installInNode, installerNode };
