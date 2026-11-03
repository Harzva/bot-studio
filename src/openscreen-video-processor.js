'use strict';

// Host-owned, opt-in video post-processing. The caller must bind the media handle
// to its existing approval and verify the engine before returning either path.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const MAX_MEDIA = 2 * 1024 * 1024 * 1024;
const MAX_OUTPUT = 2 * 1024 * 1024 * 1024;
const MAX_LOG = 1024 * 1024;
const validId = s => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(s);
function fail(code, message) { return Object.assign(new Error(message), { code }); }
function validateAnnotation(a, i) {
  if (!a || typeof a !== 'object' || Array.isArray(a) || Object.keys(a).some(k => !['text','startMs','endMs','x','y'].includes(k))) throw fail('INVALID_ANNOTATION', 'Invalid annotation');
  if (typeof a.text !== 'string' || !a.text.trim() || a.text.length > 200 || /[\x00-\x1f\x7f]/.test(a.text) || !Number.isInteger(a.startMs) || !Number.isInteger(a.endMs) || a.startMs < 0 || a.endMs <= a.startMs || a.endMs > 180000 || !Number.isFinite(a.x) || !Number.isFinite(a.y) || a.x < 0 || a.x > 60 || a.y < 0 || a.y > 88) throw fail('INVALID_ANNOTATION', 'Invalid annotation');
  return { id: `label-${i}`, startMs:a.startMs, endMs:a.endMs, type:'text', content:a.text, textContent:a.text, position:{x:a.x,y:a.y}, size:{width:40,height:12}, style:{fontSize:32,color:'#111111',backgroundColor:'#ffffff'}, zIndex:1 };
}
async function privateDir(dir) {
  const st = await fsp.lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) || (process.getuid && st.uid !== process.getuid()) || await fsp.realpath(dir) !== dir) throw fail('UNSAFE_ROOT', 'Processing directory must be private and canonical');
}
async function ensureRegular(file, max) {
  const st = await fsp.lstat(file);
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size <= 0 || st.size > max) throw fail('INVALID_MEDIA', 'Expected a bounded regular file');
  return st;
}
function execute(executable, args, { signal, timeoutMs, profile, tmp, onProgress, mode = 'engine' }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(fail('CANCELLED', 'Operation cancelled'));
    let child, done = null, buffer = '', diagnostic = '', bytes = 0, reason = null, timer, killTimer;
    const env = { PATH:'/usr/bin:/bin:/usr/sbin:/sbin', LANG:'C', LC_ALL:'C', TMPDIR:tmp, HOME:process.env.HOME };
    try { child = spawn(executable, mode === 'engine' ? [`--user-data-dir=${profile}`, ...args] : args, { stdio:['ignore','pipe','pipe'], shell:false, detached:process.platform !== 'win32', env }); }
    catch (err) { reject(fail('ENGINE_START_FAILED', err.message)); return; }
    const stop = (code, message) => {
      if (reason) return;
      reason = fail(code, message);
      try { process.platform === 'win32' ? child.kill('SIGTERM') : process.kill(-child.pid, 'SIGTERM'); } catch {}
      killTimer = setTimeout(() => { try { process.platform === 'win32' ? child.kill('SIGKILL') : process.kill(-child.pid, 'SIGKILL'); } catch {} }, 2000);
      killTimer.unref();
    };
    const aborted = () => stop('CANCELLED', 'Operation cancelled');
    signal?.addEventListener('abort', aborted, { once:true });
    if (signal?.aborted) aborted();
    timer = setTimeout(() => stop('ENGINE_TIMEOUT', 'OpenScreen timed out'), timeoutMs);
    timer.unref();
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > MAX_LOG) return stop('ENGINE_OUTPUT_LIMIT', 'OpenScreen output exceeded limit');
      buffer += chunk.toString('utf8');
      if (mode !== 'engine') return;
      let n;
      while ((n = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0,n); buffer = buffer.slice(n+1);
        let event; try { event = JSON.parse(line); } catch { stop('ENGINE_PROTOCOL', 'Invalid OpenScreen output'); return; }
        if (event.event === 'done') done = event;
        if (event.event === 'progress' && Number.isFinite(event.percentage)) { try { onProgress?.({ phase:args[0], percentage:Math.max(0,Math.min(100,event.percentage)) }); } catch {} }
      }
    });
    // Drain stderr without forwarding media paths, transcript or private data.
    child.stderr.on('data', chunk => { bytes += chunk.length; if (mode === 'inspect') diagnostic += chunk.toString('utf8'); if (bytes > MAX_LOG) stop('ENGINE_OUTPUT_LIMIT', 'OpenScreen output exceeded limit'); });
    child.on('error', err => { if (!reason) reason = fail('ENGINE_START_FAILED', err.message); });
    child.on('close', async code => {
      clearTimeout(timer); clearTimeout(killTimer); signal?.removeEventListener('abort', aborted);
      // Electron helpers inherit this process group. Never release the global
      // fence while one of them is still alive or cannot be inspected.
      if (process.platform !== 'win32' && child.pid) {
        const alive = () => { try { process.kill(-child.pid, 0); return true; } catch (e) { if (e.code === 'ESRCH') return false; return true; } };
        if (alive()) {
          try { process.kill(-child.pid, 'SIGTERM'); } catch {}
          const deadline = Date.now() + 2000;
          while (alive() && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
          if (alive()) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
          const killDeadline = Date.now() + 2000;
          while (alive() && Date.now() < killDeadline) await new Promise(r => setTimeout(r, 50));
          if (alive()) return reject(fail('ENGINE_STOP_UNKNOWN', 'OpenScreen cleanup could not be confirmed'));
        }
      }
      if (reason) return reject(reason);
      if (mode === 'engine') {
        if (buffer.trim()) return reject(fail('ENGINE_PROTOCOL', 'Incomplete OpenScreen output'));
        if (code !== 0 || !done || done.success !== true) return reject(fail('ENGINE_FAILED', 'OpenScreen did not complete successfully'));
        return resolve(done);
      }
      if (mode === 'inspect') {
        // With no output specified ffmpeg reports its input and exits 1.
        if (code !== 1) return reject(fail('MEDIA_VALIDATION_FAILED','Media inspection failed'));
        return resolve(diagnostic);
      }
      if (code !== 0) return reject(fail('MEDIA_VALIDATION_FAILED', 'Media validation command failed'));
      resolve(buffer);
    });
  });
}

async function verifyExecutable(file) {
  try {
    if (typeof file !== 'string' || !path.isAbsolute(file) || await fsp.realpath(file) !== file) throw new Error('bad path');
    await ensureRegular(file,MAX_MEDIA);
    await fsp.access(file,fs.constants.X_OK);
  } catch { throw fail('MEDIA_TOOLS_UNAVAILABLE', 'No verified media utility'); }
}
async function verifyVideo(file, tools, opts, requireAudio) {
  const text = await execute(tools.ffmpeg,['-hide_banner','-nostdin','-protocol_whitelist','file,pipe','-i',file],{...opts,mode:'inspect'});
  const inputLines = [...text.matchAll(/^Input #0, ([A-Za-z0-9_,]+), from /gm)];
  const durationLines = [...text.matchAll(/^  Duration: (\d{2,}):(\d{2}):(\d{2}(?:\.\d+)?),/gm)];
  const streams = [...text.matchAll(/^  Stream #0:\d+(?:\[[^\]]+\])?(?:\([^)]*\))?: (Video|Audio):/gm)].map(m=>m[1]);
  const names = inputLines.length === 1 ? inputLines[0][1].split(',') : [];
  let duration = NaN;
  if (durationLines.length === 1) { const d = durationLines[0]; const minutes=Number(d[2]), seconds=Number(d[3]); if(minutes < 60 && seconds < 60) duration=Number(d[1])*3600+minutes*60+seconds; }
  const hasVideo = streams.filter(s=>s==='Video').length === 1;
  const hasAudio = streams.includes('Audio');
  if (!names.includes('mp4') || !Number.isFinite(duration) || duration <= 0 || duration > 180.5 || !hasVideo || (requireAudio && !hasAudio)) throw fail('MEDIA_VALIDATION_FAILED','Media container, streams or duration are invalid');
  await execute(tools.ffmpeg,['-v','error','-nostdin','-xerror','-protocol_whitelist','file,pipe','-i',file,'-map','0:v:0','-map','0:a?','-f','null','-'],{...opts,mode:'decode'});
  return {duration,hasAudio};
}

function createOpenScreenVideoProcessor({ root, resolveAuthorizedMedia, resolveVerifiedEngine, resolveVerifiedMediaTools, timeoutMs = 15 * 60 * 1000 }) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.normalize(root) !== root || typeof resolveAuthorizedMedia !== 'function' || typeof resolveVerifiedEngine !== 'function' || typeof resolveVerifiedMediaTools !== 'function' || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60 * 60 * 1000) throw fail('INVALID_CONFIG', 'Invalid processing configuration');
  return {
    async run({ runId, mediaHandle, captions = true, annotations = [], signal, onProgress }) {
      if (!validId(runId) || typeof mediaHandle !== 'string' || !validId(mediaHandle) || typeof captions !== 'boolean' || !Array.isArray(annotations) || annotations.length > 20) throw fail('INVALID_REQUEST', 'Invalid processing request');
      const labels = annotations.map(validateAnnotation);
      await privateDir(root);
      const lock = path.join(root,'.active');
      try { await fsp.mkdir(lock, { mode:0o700 }); } catch (e) { if (e.code === 'EEXIST') throw fail('BUSY', 'A processing job is already active or needs recovery'); throw e; }
      let runDir, retainLock = false;
      try {
        if (signal?.aborted) throw fail('CANCELLED','Operation cancelled');
        runDir = path.join(root,runId);
        try { await fsp.mkdir(runDir,{mode:0o700}); } catch (e) { if (e.code === 'EEXIST') throw fail('RUN_EXISTS','Run already exists and will not be replayed'); throw e; }
        const media = await resolveAuthorizedMedia(mediaHandle, { signal });
        if (typeof media !== 'string' || !path.isAbsolute(media)) throw fail('MEDIA_NOT_AUTHORIZED','Media was not authorized');
        const before = await ensureRegular(media,MAX_MEDIA);
        const source = await fsp.open(media, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        try {
          const opened = await source.stat();
          if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) throw fail('MEDIA_CHANGED','Media changed before copying');
          const dest = await fsp.open(path.join(runDir,'input.mp4'), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
          try {
            const h = crypto.createHash('sha256'); let offset = 0; const buffer = Buffer.allocUnsafe(1024*1024);
            while (offset < opened.size) {
              if (signal?.aborted) throw fail('CANCELLED','Operation cancelled');
              const { bytesRead } = await source.read(buffer,0,Math.min(buffer.length,opened.size-offset),offset);
              if (!bytesRead) throw fail('MEDIA_CHANGED','Media ended during copying');
              h.update(buffer.subarray(0,bytesRead)); let written = 0;
              while (written < bytesRead) { const r = await dest.write(buffer,written,bytesRead-written,offset+written); if (!r.bytesWritten) throw fail('COPY_FAILED','Failed to copy media'); written += r.bytesWritten; }
              offset += bytesRead;
            }
            const after = await source.stat();
            if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) throw fail('MEDIA_CHANGED','Media changed during copying');
            await dest.sync();
            await fsp.writeFile(path.join(runDir,'source.json'), JSON.stringify({sha256:h.digest('hex'),size:opened.size}),{mode:0o600,flag:'wx'});
          } finally { await dest.close(); }
        } finally { await source.close(); }
        const engine = await resolveVerifiedEngine({ signal });
        if (typeof engine !== 'string' || !path.isAbsolute(engine) || await fsp.realpath(engine) !== engine) throw fail('ENGINE_UNAVAILABLE','No verified OpenScreen engine');
        await ensureRegular(engine,MAX_MEDIA);
        const profile = path.join(root,'.engine-profile');
        await fsp.mkdir(profile,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;}); await privateDir(profile);
        const tmp = path.join(runDir,'tmp'); await fsp.mkdir(tmp,{mode:0o700});
        const project = path.join(runDir,'project.openscreen'), output = path.join(runDir,'output.mp4');
        await fsp.writeFile(project, JSON.stringify({version:2,media:{screenVideoPath:path.join(runDir,'input.mp4')},editor:{annotationRegions:labels}}), {mode:0o600,flag:'wx'});
        const opts = { signal,timeoutMs,profile,tmp,onProgress };
        const mediaTools = await resolveVerifiedMediaTools({signal});
        if (!mediaTools || typeof mediaTools !== 'object') throw fail('MEDIA_TOOLS_UNAVAILABLE','No verified media utilities');
        await verifyExecutable(mediaTools.ffmpeg);
        const sourceInfo = await verifyVideo(path.join(runDir,'input.mp4'),mediaTools,opts,captions);
        let captionCount = null;
        if (captions) {
          const done = await execute(engine,['captions',project,'--json'],opts);
          if (!Number.isSafeInteger(done.captionCount) || done.captionCount < 0 || done.captionCount > 100000) throw fail('ENGINE_PROTOCOL','Caption count was not reported');
          captionCount = done.captionCount;
        }
        await execute(engine,['export',project,'-o',output,'--json'],opts);
        if (signal?.aborted) throw fail('CANCELLED','Operation cancelled');
        const result = await ensureRegular(output, MAX_OUTPUT);
        const outputInfo = await verifyVideo(output,mediaTools,opts,sourceInfo.hasAudio);
        if (Math.abs(outputInfo.duration-sourceInfo.duration) > 0.25) throw fail('MEDIA_VALIDATION_FAILED','Export duration differs from source');
        const captionsGenerated = captionCount !== null && captionCount > 0;
        await fsp.writeFile(path.join(runDir,'completed.json'), JSON.stringify({size:result.size,captions,captionCount,captionsGenerated,annotationCount:labels.length,duration:outputInfo.duration}),{mode:0o600,flag:'wx'});
        return { runId, outputPath:output, projectPath:project, captions, captionCount, captionsGenerated, annotationCount:labels.length };
      } catch (e) {
        retainLock = e.code === 'ENGINE_STOP_UNKNOWN';
        if (runDir) { try { await fsp.writeFile(path.join(runDir,'failed.json'),JSON.stringify({code:e.code || 'FAILED'}),{mode:0o600,flag:'wx'}); } catch {} }
        throw e;
      } finally { if (!retainLock) await fsp.rmdir(lock); }
    }
  };
}
module.exports = { createOpenScreenVideoProcessor };
