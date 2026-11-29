#!/usr/bin/env node
// Small debug-only build; Android SDK tools and the JDK remain external inputs.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const project = path.dirname(fileURLToPath(import.meta.url));
const toolHome = process.env.BOTSTUDIO_ANDROID_TOOLS || process.env.OPENBOT_ANDROID_TOOLS || path.join(os.homedir(), '.local/share/openbot/android-tools');
const sdk = process.env.ANDROID_SDK_ROOT || path.join(toolHome, 'sdk');
const javaHome = process.env.JAVA_HOME || findJava();
const tools = path.join(sdk, 'build-tools', process.env.BOTSTUDIO_ANDROID_BUILD_TOOLS || process.env.OPENBOT_ANDROID_BUILD_TOOLS || '35.0.0');
const androidJar = path.join(sdk, 'platforms', 'android-35', 'android.jar');
const args = process.argv.slice(2);
if (args.length && !(args.length === 2 && args[0] === '--out' && args[1])) {
  throw Error('Usage: node integrations/android-preview/build.mjs [--out PRIVATE_OUTPUT_DIR]');
}
const output = path.resolve(args[1] || path.join(os.tmpdir(), 'openbot-android-preview-output'));
const env = { ...process.env, JAVA_HOME: javaHome, PATH: path.join(javaHome, 'bin') + path.delimiter + process.env.PATH };
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function walk(dir, suffix) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(file, suffix) : file.endsWith(suffix) ? [file] : [];
  });
}
function findJava() {
  const dir = path.join(toolHome, 'jdk');
  if (fs.existsSync(dir)) {
    const candidates = [path.join(dir, 'Contents', 'Home'), dir,
      ...fs.readdirSync(dir).map(name => path.join(dir, name, 'Contents', 'Home'))];
    const found = candidates.find(candidate => fs.existsSync(path.join(candidate, 'bin', 'javac')));
    if (found) return found;
  }
  throw Error('Set JAVA_HOME to an installed JDK 21, or install it under OPENBOT_ANDROID_TOOLS/jdk.');
}
function run(command, argv) {
  const result = spawnSync(command, argv, { env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    throw Error(path.basename(command) + ' failed: ' + (result.error?.message || result.stderr || result.stdout));
  }
  return String(result.stdout || '') + String(result.stderr || '');
}
function privateFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) {
    throw Error('Signing material must be an owner-only regular file: ' + file);
  }
}
function signingMaterial() {
  const dir = path.join(toolHome, 'signing');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) {
    throw Error('Signing directory must be private and owned by the current user.');
  }
  const key = path.join(dir, 'openbot-preview.p12'), password = path.join(dir, 'openbot-preview.pass');
  if (fs.existsSync(key) !== fs.existsSync(password)) throw Error('Incomplete signing identity; inspect private signing directory.');
  if (!fs.existsSync(key)) {
    fs.writeFileSync(password, crypto.randomBytes(32).toString('base64') + '\n', { flag: 'wx', mode: 0o600 });
    run(path.join(javaHome, 'bin', 'keytool'), ['-genkeypair', '-noprompt', '-keystore', key, '-storetype', 'PKCS12',
      '-alias', 'openbot-preview', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '3650',
      '-dname', 'CN=OpenBot Local Debug,O=OpenBot', '-storepass:file', password, '-keypass:file', password]);
    fs.chmodSync(key, 0o600);
  }
  privateFile(key); privateFile(password);
  return { key, password };
}

for (const file of [androidJar, path.join(tools, 'aapt2'), path.join(tools, 'd8'), path.join(tools, 'zipalign'),
  path.join(tools, 'apksigner'), path.join(javaHome, 'bin', 'javac'), path.join(project, 'src/com/openbot/preview/MainActivity.java')]) {
  if (!fs.existsSync(file)) throw Error('Missing required build input: ' + file);
}
fs.mkdirSync(output, { recursive: true, mode: 0o700 });
if (fs.lstatSync(output).isSymbolicLink() || !fs.statSync(output).isDirectory() || (fs.statSync(output).mode & 0o077)) {
  throw Error('Choose a private (0700) output directory.');
}
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'openbot-android-build-'));
try {
  run('python3', [path.join(project, 'verify-config.py')]);
  const generated = path.join(work, 'generated'), classes = path.join(work, 'classes'), dex = path.join(work, 'dex');
  for (const dir of [generated, classes, dex]) fs.mkdirSync(dir);
  const resources = path.join(work, 'resources.zip'), unsigned = path.join(work, 'unsigned.apk'), aligned = path.join(work, 'aligned.apk');
  run(path.join(tools, 'aapt2'), ['compile', '--dir', path.join(project, 'res'), '-o', resources]);
  run(path.join(tools, 'aapt2'), ['link', '-o', unsigned, '-I', androidJar, '--manifest', path.join(project, 'AndroidManifest.xml'),
    '--java', generated, resources]);
  const source = [...walk(path.join(project, 'src'), '.java'), ...walk(generated, '.java')];
  run(path.join(javaHome, 'bin', 'javac'), ['-encoding', 'UTF-8', '-source', '8', '-target', '8', '-bootclasspath', androidJar, '-d', classes, ...source]);
  const jar = path.join(work, 'classes.jar');
  run(path.join(javaHome, 'bin', 'jar'), ['--create', '--file', jar, '-C', classes, '.']);
  run(path.join(tools, 'd8'), ['--lib', androidJar, '--min-api', '26', '--output', dex, jar]);
  run('/usr/bin/zip', ['-q', '-j', unsigned, ...walk(dex, '.dex')]);
  run(path.join(tools, 'zipalign'), ['-f', '4', unsigned, aligned]);
  const material = signingMaterial(), apk = path.join(output, 'openbot-preview-0.9.2-dev.2.apk'), candidate = path.join(work, 'signed.apk');
  run(path.join(tools, 'apksigner'), ['sign', '--ks', material.key, '--ks-key-alias', 'openbot-preview',
    '--ks-pass', 'file:' + material.password, '--out', candidate, aligned]);
  const signature = run(path.join(tools, 'apksigner'), ['verify', '--verbose', '--print-certs', candidate]);
  run(path.join(tools, 'zipalign'), ['-c', '4', candidate]);
  const badging = run(path.join(tools, 'aapt2'), ['dump', 'badging', candidate]);
  const permissions = [...badging.matchAll(/uses-permission: name='([^']+)'/g)].map(match => match[1]);
  if (JSON.stringify(permissions) !== JSON.stringify(['android.permission.INTERNET'])) throw Error('Unexpected APK permission set.');
  if (!badging.includes("package: name='com.openbot.preview' versionCode='2' versionName='0.9.2-dev.2'")) throw Error('Unexpected APK identity.');
  if (!badging.includes('application-debuggable')) throw Error('This build must remain an explicitly debuggable preview.');
  const network = run(path.join(tools, 'aapt2'), ['dump', 'xmltree', '--file', 'res/xml/network_security_config.xml', candidate]);
  const domains = [...network.matchAll(/T: '([^']+)'/g)].map(match => match[1]);
  if (JSON.stringify(domains) !== JSON.stringify(['127.0.0.1', 'localhost']) ||
      (network.match(/cleartextTrafficPermitted=true/g) || []).length !== 1 ||
      (network.match(/cleartextTrafficPermitted=false/g) || []).length !== 1 ||
      (network.match(/includeSubdomains=false/g) || []).length !== 2 || network.includes('includeSubdomains=true')) {
    throw Error('Unexpected compiled APK transport policy.');
  }
  const manifest = run(path.join(tools, 'aapt2'), ['dump', 'xmltree', '--file', 'AndroidManifest.xml', candidate]);
  if (!/android:allowBackup\([^)]*\)=false/.test(manifest) || !/android:usesCleartextTraffic\([^)]*\)=false/.test(manifest)) {
    throw Error('Unexpected compiled APK backup or cleartext policy.');
  }
  const staged = path.join(output, '.openbot-preview-' + crypto.randomBytes(8).toString('hex') + '.apk');
  fs.copyFileSync(candidate, staged, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(staged, 0o600);
  fs.renameSync(staged, apk);
  const inputs = ['AndroidManifest.xml', 'build.mjs', 'verify-config.py', ...walk(path.join(project, 'res'), '').map(file => path.relative(project, file)),
    ...walk(path.join(project, 'src'), '.java').map(file => path.relative(project, file))];
  const metadata = { app: 'Bot Studio 预览', package: 'com.openbot.preview', version: '0.9.2-dev.2', versionCode: 2,
    debugOnly: true, minSdk: 26, targetSdk: 35, permissions, apk, apkSha256: sha(apk), bytes: fs.statSync(apk).size,
    certificateSha256: signature.match(/Signer #1 certificate SHA-256 digest: (\S+)/)?.[1] || null,
    toolVersions: { javac: run(path.join(javaHome, 'bin', 'javac'), ['-version']).trim(),
      aapt2: run(path.join(tools, 'aapt2'), ['version']).trim(), buildTools: path.basename(tools), platform: 'android-35' },
    sourceSha256: Object.fromEntries(inputs.map(file => [file, sha(path.join(project, file))])),
    checks: { signature: true, alignment: true, identity: true, permissionAllowlist: true,
      compiledTransportPolicy: true, backupDisabled: true }, builtAt: new Date().toISOString() };
  fs.writeFileSync(path.join(output, 'android-build-verification.json'), JSON.stringify(metadata, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(metadata, null, 2));
} finally { fs.rmSync(work, { recursive: true, force: true }); }
