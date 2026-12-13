#!/usr/bin/env node
'use strict';
// Explicit CLI preparation only. Importing this module never downloads or loads models.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { Transform, Readable } = require('node:stream');
const DEFAULT_EVIDENCE = path.join(os.homedir(), 'Library/Caches/OpenBot/hardware-audio-preparation');
const DEFAULT_MODELS = path.join(os.homedir(), 'Library/Application Support/OpenBot Hardware Models');
const KWS_ROOT = 'sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20';
const KWS = { name: KWS_ROOT + '.tar.bz2', url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/' + KWS_ROOT + '.tar.bz2', bytes: 32885699,
  sha256: '68447f4fbc67e70eee3a93961f36e81e98f47aef73ce7e7ca00885c6cd3616a6', githubAssetId: 331699066 };
const KWS_FILES = ['encoder-epoch-13-avg-2-chunk-8-left-64.int8.onnx', 'decoder-epoch-13-avg-2-chunk-8-left-64.onnx', 'joiner-epoch-13-avg-2-chunk-8-left-64.int8.onnx', 'tokens.txt', 'en.phone'];
const hashFile = async filename => { const hash = crypto.createHash('sha256'); for await (const chunk of fs.createReadStream(filename)) hash.update(chunk); return hash.digest('hex'); };
function officialUrl(input) {
  const url = new URL(input), host = url.hostname;
  if (url.protocol !== 'https:' || url.username || url.password || !(host === 'github.com' || host === 'release-assets.githubusercontent.com' || host === 'huggingface.co' || host.endsWith('.huggingface.co') || host.endsWith('.hf.co'))) throw new Error('Model URL is not an approved official origin');
  return url;
}
async function download(asset, target) {
  if (fs.existsSync(target)) {
    const stat = fs.lstatSync(target);
    if (stat.isFile() && !stat.isSymbolicLink() && stat.size === asset.bytes && await hashFile(target) === asset.sha256) return { cached: true };
    throw new Error('Existing model original failed integrity: ' + asset.name);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = target + '.' + crypto.randomUUID() + '.part';
  try {
    let url = officialUrl(asset.url), response;
    const signal = AbortSignal.timeout(600000);
    for (let redirects = 0; redirects < 8; redirects++) {
      response = await fetch(url, { redirect: 'manual', signal, headers: { 'user-agent': 'OpenBot-Hardware-Models/1' } });
      if ([301, 302, 303, 307, 308].includes(response.status)) { const next = response.headers.get('location'); await response.body?.cancel(); url = officialUrl(new URL(next, url).href); continue; }
      break;
    }
    if (!response?.ok || !response.body) throw new Error('Official model download HTTP ' + response?.status);
    let bytes = 0; const hash = crypto.createHash('sha256');
    const verify = new Transform({ transform(chunk, _, callback) {
      bytes += chunk.length;
      if (bytes > asset.bytes) return callback(new Error('Model byte limit exceeded'));
      hash.update(chunk); callback(null, chunk);
    } });
    await pipeline(Readable.fromWeb(response.body), verify, fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    if (bytes !== asset.bytes || hash.digest('hex') !== asset.sha256) throw new Error('Official model integrity mismatch: ' + asset.name);
    fs.renameSync(temporary, target);
    return { cached: false };
  } finally { fs.rmSync(temporary, { force: true }); }
}
async function prepare({ evidenceDir = DEFAULT_EVIDENCE, modelDir = DEFAULT_MODELS } = {}) {
  if ([evidenceDir, modelDir].some(value => /^\/Volumes\/酷狼(?:\/|$)/.test(path.resolve(value)))) throw new Error('Active model preparation requires internal SSD or an approved SSD build volume');
  if (!path.isAbsolute(evidenceDir) || !path.isAbsolute(modelDir) || [os.homedir(), '/'].includes(modelDir)) throw new Error('Explicit independent model and evidence directories required');
  if (fs.existsSync(modelDir)) {
    const stat = fs.lstatSync(modelDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Existing model directory must be physical');
    if (fs.readdirSync(modelDir).length) {
      const prior = JSON.parse(fs.readFileSync(path.join(modelDir, 'manifest.json'), 'utf8'));
      if (prior.schema !== 'openbot.hardware-audio-models/1') throw new Error('Refuse replacing a directory not owned by hardware model preparation');
    }
  }
  const lockPath = require.resolve('@deepseek-ai/dsh-experimental-speech-to-text-sensevoice/package.json');
  const lock = JSON.parse(fs.readFileSync(path.join(path.dirname(lockPath), 'runtime/assets.json'), 'utf8'));
  // Pin the source package's currently reviewed int8 model, not a floating URL.
  if (lock.models.int8.sha256 !== 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51' || lock.models.int8.bytes !== 239233841) throw new Error('SenseVoice asset manifest changed; review before downloading');
  const originals = path.join(evidenceDir, 'models'); fs.mkdirSync(originals, { recursive: true, mode: 0o700 });
  const assets = [
    { ...lock.models.int8, relative: 'asr/model.int8.onnx' },
    { ...lock.tokens, relative: 'asr/tokens.txt' },
    { ...lock.vad, relative: 'vad/silero_vad.onnx' },
    { ...KWS, relative: 'kws/' + KWS.name }
  ];
  for (const asset of assets) officialUrl(asset.url);
  const downloads = await Promise.all(assets.map(async asset => {
    const result = await download(asset, path.join(originals, asset.relative));
    process.stdout.write('Verified ' + asset.relative + '\n');
    return { ...asset, ...result };
  }));
  fs.mkdirSync(path.dirname(modelDir), { recursive: true, mode: 0o700 });
  if (fs.existsSync(modelDir) && fs.lstatSync(modelDir).isSymbolicLink()) throw new Error('Model directory must not be a symlink');
  const staging = fs.mkdtempSync(path.join(path.dirname(modelDir), '.hardware-models-'));
  try {
    for (const asset of assets.slice(0, 3)) { const target = path.join(staging, asset.relative); fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 }); fs.copyFileSync(path.join(originals, asset.relative), target); }
    const kwsDirectory = path.join(staging, 'kws'); fs.mkdirSync(kwsDirectory, { mode: 0o700 });
    // Never tar-extract an arbitrary tree. Read only exact reviewed regular members
    // into independently constructed destinations, with per-member size limits.
    const extraction = String.raw`import tarfile,sys,json,os
archive,destination,root=sys.argv[1:4]
names=json.loads(sys.argv[4])
with tarfile.open(archive,'r:bz2') as tar:
 for name in names:
  selected=[m for m in tar.getmembers() if m.name==root+'/'+name]
  if len(selected)!=1 or not selected[0].isfile() or selected[0].size>20000000: raise RuntimeError('Unsafe/missing reviewed model member')
  member=selected[0]
  with tar.extractfile(member) as source, open(os.path.join(destination,name),'xb') as target:
   remaining=member.size
   while remaining:
    chunk=source.read(min(1048576,remaining))
    if not chunk: raise RuntimeError('Truncated model member')
    target.write(chunk);remaining-=len(chunk)
`;
    execFileSync('/usr/bin/python3', ['-c', extraction, path.join(originals, 'kws', KWS.name), kwsDirectory, KWS_ROOT, JSON.stringify(KWS_FILES)], { timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });
    const files = [];
    for (const relative of [...assets.slice(0, 3).map(asset => asset.relative), ...KWS_FILES.map(name => 'kws/' + name)]) {
      const filename = path.join(staging, relative);
      const entry = { path: relative, bytes: fs.statSync(filename).size, sha256: await hashFile(filename) };
      const known = assets.find(asset => asset.relative === relative);
      if (known && (entry.bytes !== known.bytes || entry.sha256 !== known.sha256)) throw new Error('Active model copy failed integrity');
      files.push(entry);
    }
    const manifest = { schema: 'openbot.hardware-audio-models/1', preparedAt: Date.now(), files, sources: downloads,
      kwsDocumentation: 'https://k2-fsa.github.io/sherpa/onnx/kws/pretrained_models/index.html', githubDigest: 'sha256:' + KWS.sha256 };
    fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    if (fs.existsSync(modelDir)) fs.renameSync(modelDir, modelDir + '.prior-' + Date.now());
    fs.renameSync(staging, modelDir);
    fs.writeFileSync(path.join(originals, 'preparation-receipt.json'), JSON.stringify({ ...manifest, modelDir }, null, 2) + '\n', { mode: 0o600 });
    return { ready: true, modelDir, files: files.length, sources: downloads.length };
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}
module.exports = { prepare, officialUrl, KWS, KWS_FILES };
if (require.main === module) {
  const args = Object.fromEntries(process.argv.slice(2).map(argument => { const [key, ...value] = argument.split('='); return [key, value.join('=')]; }));
  prepare({ evidenceDir: args['--evidence'] || DEFAULT_EVIDENCE, modelDir: args['--models'] || DEFAULT_MODELS }).then(result => console.log(JSON.stringify(result))).catch(error => { console.error('Model preparation failed: ' + error.message); process.exitCode = 1; });
}
