'use strict';

// Trusted main-host bridge. Never expose sourceRoot/path/Store to tool arguments.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { validBotId } = require('./persistence');
const { safeName } = require('./store');
const viewer = require('./file-viewer');
const LIMITS = Object.freeze({ film: viewer.IMPORT_LIMITS.media, captions: viewer.IMPORT_LIMITS.text });
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const HASH = /^[a-f0-9]{64}$/;
const BLOCK = 256 * 1024;
const failure = (code, message) => Object.assign(new Error(message), { code });
const requireThat = (ok, code, message) => { if (!ok) throw failure(code, message); };
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const stamp = s => [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(':');

function directoryChain(dir) {
  requireThat(path.isAbsolute(dir) && path.resolve(dir) === dir, 'DEMO_ARTIFACT_PATH', 'Host directory must be absolute and normalized');
  let current = path.parse(dir).root;
  for (const part of dir.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const s = fs.lstatSync(current);
    requireThat(s.isDirectory() && !s.isSymbolicLink(), 'DEMO_ARTIFACT_PATH', 'Directory chain contains a link or non-directory');
  }
  requireThat(fs.realpathSync(dir) === dir, 'DEMO_ARTIFACT_PATH', 'Host directory is not canonical');
  return fs.lstatSync(dir);
}
function regular(file, limit) {
  const s = fs.lstatSync(file);
  requireThat(s.isFile() && !s.isSymbolicLink() && s.nlink === 1, 'DEMO_ARTIFACT_FILE', 'Artifact must be one ordinary unlinked file');
  requireThat(s.uid === process.getuid() && !(s.mode & 0o022), 'DEMO_ARTIFACT_FILE', 'Artifact ownership or write permissions are unsafe');
  requireThat(s.size > 0 && s.size <= limit, 'DEMO_ARTIFACT_LIMIT', 'Artifact is empty or exceeds the existing import limit');
  return s;
}
function sourceFile(root, artifact) {
  requireThat(typeof artifact.path === 'string' && path.isAbsolute(artifact.path) && path.resolve(artifact.path) === artifact.path &&
    artifact.path.startsWith(root + path.sep), 'DEMO_ARTIFACT_PATH', 'Artifact must be a strict descendant of its Bot run');
  const expected = artifact.kind === 'film' ? 'film.mp4' : 'captions.srt';
  requireThat(path.basename(artifact.path) === expected, 'DEMO_ARTIFACT_PATH', 'Unexpected completed artifact filename');
  directoryChain(path.dirname(artifact.path));
  return regular(artifact.path, LIMITS[artifact.kind]);
}
function botExists(store, botId) {
  requireThat(store.load()?.bots?.some(bot => bot.id === botId), 'DEMO_ARTIFACT_BOT', 'Bot is not present in the current Store');
}
function outputName(botId, runId, kind) {
  const suffix = kind === 'film' ? 'film.mp4' : 'captions.srt';
  return safeName('demo-' + runId.slice(0, 40) + '-' + digest(JSON.stringify([botId, runId])).slice(0, 16) + '-' + suffix);
}
async function verifyStaged(temp, copied, artifact, check) {
  let opened;
  try {
    requireThat(stamp(regular(temp, LIMITS[artifact.kind])) === stamp(copied), 'DEMO_ARTIFACT_CHANGED', 'Staged output changed');
    opened = await fs.promises.open(temp, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); await check();
    requireThat(stamp(await opened.stat()) === stamp(copied), 'DEMO_ARTIFACT_CHANGED', 'Staged descriptor changed');
    await check();
    const hash = crypto.createHash('sha256'), buffer = Buffer.alloc(BLOCK);
    let bytes = 0;
    while (true) {
      const read = await opened.read(buffer, 0, buffer.length, null); await check();
      if (!read.bytesRead) break;
      bytes += read.bytesRead;
      requireThat(bytes <= copied.size, 'DEMO_ARTIFACT_CHANGED', 'Staged output grew');
      hash.update(buffer.subarray(0, read.bytesRead));
    }
    requireThat(bytes === copied.size && hash.digest('hex') === artifact.sha256 && stamp(await opened.stat()) === stamp(copied),
      'DEMO_ARTIFACT_CHANGED', 'Staged bytes do not match the verified source SHA');
    await check();
    requireThat(stamp(regular(temp, LIMITS[artifact.kind])) === stamp(copied), 'DEMO_ARTIFACT_CHANGED', 'Staged path changed');
  } finally { if (opened) await opened.close(); }
}

/**
 * Publish a completed, host-verified film+SRT to the same Bot's existing Space.
 * Returns receipts even on partial failure; no returned value contains a path.
 * guard must throw or return false/{ok:false} when run authority is no longer valid.
 * presentFile uses the existing host convention (botId, safeName), optionally async.
 */
async function publishDemoArtifacts({ store, botId, runId, sourceRoot, artifacts, guard, presentFile, signal } = {}) {
  const receipts = [], cards = [];
  const result = (ok, error) => ({ ok, botId, runId, receipts, cards,
    ...(error ? { code: error.code || 'DEMO_ARTIFACT_FAILED', message: 'Demo artifact publication did not complete' } : {}) });
  let rootStamp, destination, destStamp;
  try {
    requireThat(validBotId(botId) && typeof runId === 'string' && RUN_ID.test(runId), 'DEMO_ARTIFACT_IDENTITY', 'Invalid Bot or run identity');
    requireThat(store && typeof store.load === 'function' && typeof store.workDir === 'function' && typeof guard === 'function', 'DEMO_ARTIFACT_HOST', 'Trusted Store and guard are required');
    requireThat(presentFile === undefined || typeof presentFile === 'function', 'DEMO_ARTIFACT_HOST', 'presentFile must be a host callback');
    requireThat(Array.isArray(artifacts) && artifacts.length === 2 &&
      new Set(artifacts.map(a => a?.kind)).size === 2 && artifacts.every(a => Object.hasOwn(LIMITS, a?.kind) && HASH.test(a?.sha256)),
    'DEMO_ARTIFACT_INPUT', 'One verified film and one captions file are required');
    const expectedRoot = path.join(store.workDir(botId), 'app-demos', runId);
    requireThat(sourceRoot === expectedRoot, 'DEMO_ARTIFACT_IDENTITY', 'Source root is not the exact Bot run root');
    const root = directoryChain(sourceRoot);
    requireThat(root.uid === process.getuid() && !(root.mode & 0o077), 'DEMO_ARTIFACT_PATH', 'Run root must be current-user private');
    rootStamp = [root.dev, root.ino].join(':');
    const identity = Object.freeze({ botId, runId });
    const check = async () => {
      requireThat(!signal?.aborted, 'ABORTED', 'Demo publication cancelled');
      const allowed = await guard(identity);
      requireThat(!signal?.aborted && allowed !== false && allowed?.ok !== false, 'ABORTED', 'Demo publication authority ended');
      const now = directoryChain(sourceRoot);
      requireThat([now.dev, now.ino].join(':') === rootStamp && now.uid === process.getuid() && !(now.mode & 0o077), 'DEMO_ARTIFACT_CHANGED', 'Run root changed');
      if (destination) {
        store._assertInside(destination);
        const dest = directoryChain(destination);
        requireThat([dest.dev, dest.ino].join(':') === destStamp && dest.uid === process.getuid() && !(dest.mode & 0o022),
          'DEMO_ARTIFACT_CHANGED', 'Space directory identity or permissions changed');
      }
    };
    await check(); botExists(store, botId);
    // Validate every source before creating a Space or publishing any bytes.
    const sources = artifacts.map(a => ({ ...a, before: sourceFile(sourceRoot, a) }));
    const staged = [];
    try {
      for (const artifact of sources) {
        const receipt = { artifact: artifact.kind, name: outputName(botId, runId, artifact.kind),
          sha256: artifact.sha256, bytes: artifact.before.size, published: false, verified: false, presentation: 'not-requested' };
        receipts.push(receipt);
        await check();
        let input, output, temp;
        try {
          input = await fs.promises.open(artifact.path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
          await check();
          requireThat(stamp(await input.stat()) === stamp(artifact.before), 'DEMO_ARTIFACT_CHANGED', 'Source changed before reading');
          await check();
          if (!destination) {
            destination = store.ensureSpace(botId);
            requireThat(destination === store.spaceDir(botId), 'DEMO_ARTIFACT_IDENTITY', 'Output is not this Bot Space');
            const dir = directoryChain(destination);
            requireThat(dir.uid === process.getuid() && !(dir.mode & 0o022), 'DEMO_ARTIFACT_PATH', 'Space directory ownership or write permissions are unsafe');
            destStamp = [dir.dev, dir.ino].join(':');
          }
          temp = path.join(destination, '.demo-' + crypto.randomBytes(16).toString('hex') + '.tmp');
          output = await fs.promises.open(temp, 'wx', 0o600); await check();
          const hash = crypto.createHash('sha256'), buffer = Buffer.alloc(BLOCK);
          let total = 0;
          while (true) {
            const { bytesRead } = await input.read(buffer, 0, buffer.length, null); await check();
            if (!bytesRead) break;
            total += bytesRead;
            requireThat(total <= LIMITS[artifact.kind] && total <= artifact.before.size, 'DEMO_ARTIFACT_CHANGED', 'Source grew while copying');
            hash.update(buffer.subarray(0, bytesRead));
            let offset = 0;
            while (offset < bytesRead) {
              const written = await output.write(buffer, offset, bytesRead - offset); await check();
              requireThat(written.bytesWritten > 0, 'DEMO_ARTIFACT_WRITE', 'Write made no progress');
              offset += written.bytesWritten;
            }
          }
          requireThat(total === artifact.before.size && hash.digest('hex') === artifact.sha256 &&
            stamp(await input.stat()) === stamp(artifact.before), 'DEMO_ARTIFACT_CHANGED', 'Source size, metadata or SHA changed');
          await check();
          requireThat(stamp(sourceFile(sourceRoot, artifact)) === stamp(artifact.before), 'DEMO_ARTIFACT_CHANGED', 'Source path changed');
          await output.sync(); await check();
          const copied = await output.stat(); await check();
          await output.close(); output = null; await check();
          await verifyStaged(temp, copied, artifact, check); await check();
          staged.push({ temp, receipt, copied }); temp = null;
        } finally {
          try { if (input) await input.close(); }
          finally {
            try { if (output) await output.close(); }
            finally { if (temp) { try { fs.unlinkSync(temp); } catch (_) {} } }
          }
        }
      }
      // All hashes are known before first publication. linkSync is atomic/no-replace.
      for (const { temp, receipt, copied } of staged) {
        await check(); botExists(store, botId);
        const target = path.join(destination, receipt.name);
        store._assertInside(target);
        requireThat(stamp(regular(temp, LIMITS[receipt.artifact])) === stamp(copied), 'DEMO_ARTIFACT_CHANGED', 'Staged output changed');
        fs.linkSync(temp, target);
        receipt.published = true; // Record the irreversible fact before any later work.
        fs.unlinkSync(temp);
        const resolved = viewer.resolveSpaceFile(store, botId, receipt.name);
        const outputStat = regular(target, LIMITS[receipt.artifact]);
        requireThat(resolved.size === receipt.bytes && outputStat.size === receipt.bytes && outputStat.dev === copied.dev &&
          outputStat.ino === copied.ino && outputStat.mtimeMs === copied.mtimeMs, 'DEMO_ARTIFACT_CHANGED', 'Published output changed');
        receipt.verified = true;
        const card = { botId, name: resolved.name, kind: resolved.kind };
        cards.push(card);
        await check(); botExists(store, botId);
        if (presentFile) {
          receipt.presentation = 'unknown'; // Callback may send a card before rejecting.
          const presented = await presentFile(botId, card.name);
          requireThat(presented?.ok !== false, 'DEMO_ARTIFACT_PRESENT', 'Card presentation was not acknowledged');
          receipt.presentation = 'acknowledged';
          await check();
        }
      }
    } finally {
      for (const { temp } of staged) { try { fs.unlinkSync(temp); } catch (_) {} }
    }
    return result(true);
  } catch (error) { return result(false, error); }
}

module.exports = { publishDemoArtifacts, LIMITS };
