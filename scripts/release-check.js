'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { fingerprint, hash } = require('./build-manifest');
const root = path.resolve(__dirname, '..');
(async () => {
  const pkg = require('../package.json');
  // 版本号以 package.json 为准：写死会让每次升版都撞在同一句错误上
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version) || pkg.productName !== 'OpenBot') {
    throw new Error('Release identity is not OpenBot with a semver version: ' + pkg.productName + '@' + pkg.version);
  }
  const build = JSON.parse(fs.readFileSync(path.join(root, 'build-info.json'), 'utf8'));
  if (build.sourceSha256 !== fingerprint().sourceSha256) throw new Error('Source changed after build; rebuild before releasing');
  const app = fs.readFileSync(path.join(root, 'dist/.last-app-path'), 'utf8').trim();
  const asar = await import('@electron/asar');
  const archive = path.join(app, 'Contents/Resources/app.asar');
  const embedded = JSON.parse(asar.extractFile(archive, 'build-info.json').toString('utf8'));
  if (embedded.sourceSha256 !== build.sourceSha256) throw new Error('Packaged app does not match this source build');
  // electron-packager 会重写包内 package.json（去掉 devDependencies 等），
  // 按字节比对必然失败；这里改为核对身份字段，其余文件仍然逐字节比对。
  // package-lock.json 被打包器排除（它只用于安装依赖），也不参与字节比对。
  for (const [name, digest] of Object.entries(build.files)) {
    if (name === 'package.json' || name === 'package-lock.json') continue;
    if (hash(asar.extractFile(archive, name)) !== digest) throw new Error('Packaged source digest mismatch: ' + name);
  }
  const packedPkg = JSON.parse(asar.extractFile(archive, 'package.json').toString('utf8'));
  if (packedPkg.name !== pkg.name || packedPkg.version !== pkg.version || packedPkg.main !== pkg.main) {
    throw new Error('Packaged package.json identity mismatch: ' + packedPkg.name + '@' + packedPkg.version);
  }
  const entries = asar.listPackage(archive);
  if (entries.some((name) => /\/(?:test|work|outputs|\.git)\//.test(name))) throw new Error('Development-only files found in release app');
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'pipe' });
  const dmg = path.join(root, 'dist', 'OpenBot-' + pkg.version + '-arm64.dmg');
  execFileSync('hdiutil', ['verify', dmg], { stdio: 'pipe' });
  console.log(JSON.stringify({ ok: true, version: pkg.version, app, dmg,
    sourceSha256: build.sourceSha256, dmgSha256: hash(fs.readFileSync(dmg)), signature: 'ad-hoc; not notarized' }, null, 2));
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
