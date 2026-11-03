'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { createOpenScreenEngineManager, RELEASE } = require('./openscreen-engine-manager');
const { createOpenScreenVideoProcessor } = require('./openscreen-video-processor');
const { createOpenScreenModelCache } = require('./openscreen-model-cache');

const error = (code, message) => Object.assign(new Error(message), { code });
function createOpenScreenHost({ root, recording, listBots, assertOpen, chooseOutput, engineFactory = createOpenScreenEngineManager, processorFactory = createOpenScreenVideoProcessor, modelCacheFactory = createOpenScreenModelCache, validateBinding, assertStorage }) {
  if (!path.isAbsolute(root) || typeof listBots !== 'function' || typeof assertOpen !== 'function' || typeof chooseOutput !== 'function') throw error('OPENSCREEN_CONFIG', '视频处理不可用');
  function checkStorage() { if (typeof assertStorage !== 'function') throw error('OPENSCREEN_VOLUME', '外置存储校验不可用'); assertStorage(); }
  checkStorage();
  const parent = path.dirname(root);
  if (fs.realpathSync(parent) !== parent || !fs.statSync(parent).isDirectory()) throw error('OPENSCREEN_ROOT', '视频处理目录的上级目录不可用');
  checkStorage(); try { fs.mkdirSync(root, { mode:0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; } checkStorage();
  if (fs.realpathSync(root) !== root || fs.lstatSync(root).isSymbolicLink() || (fs.statSync(root).mode & 0o077)) throw error('OPENSCREEN_ROOT', '视频处理目录无效');
  const engine = engineFactory({ root:path.join(root, 'engine'), assertStorage:checkStorage });
  const processingRoot = path.join(root, 'jobs');
  function privateChild(dir){checkStorage();try{fs.mkdirSync(dir,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}checkStorage();const st=fs.lstatSync(dir);if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o077)||fs.realpathSync(dir)!==dir)throw error('OPENSCREEN_ROOT','视频处理目录无效');}
  privateChild(processingRoot);
  const jobsRoot=path.join(root,'job-journal');privateChild(jobsRoot);
  const jobs=require('./openscreen-jobs').createOpenScreenJobs({root:jobsRoot,assertStorage:checkStorage,validateBinding,run:(payload,options)=>videoAction(payload.request,{...options,chosenOutput:payload.chosen})});
  let preparedOutput=null, preparingOutput=false;
  let active = null;
  let activeDone = null;
  let engineWork = null;
  let engineController = null;
  let engineActionName = null;
  let modelReady = null;
  let closed = false;
  let lastCheck = null;
  const check = () => { if (closed) throw error('OPENSCREEN_CLOSED', '视频处理已关闭'); checkStorage(); assertOpen(); };
  async function status() {
    check();
    const state = await engine.status();
    if (state.active && modelReady === null && !active && !engineWork) {
      try { await modelCacheFactory({profile:path.join(processingRoot,'.engine-profile')}).checkReady({version:state.active,signal:new AbortController().signal}); modelReady = true; }
      catch (e) { if (e.code === 'MODEL_NOT_READY') modelReady = false; else throw e; }
    }
    return { installed:!!state.active, version:state.active, availableVersion:RELEASE.version, previousVersion:state.previous, busy:!!active || !!state.busy || !!engineWork, latestVersion:lastCheck?.latest || null, updateReviewed:lastCheck?.reviewed ?? null, updateReason:lastCheck?.reason || null, modelReady };
  }
  async function engineAction(action) {
    check();
    if (!['status','check','install','upgrade','rollback','prepare-model','cancel-model','cancel-engine'].includes(action)) throw error('OPENSCREEN_ACTION', '不支持的操作');
    if (action === 'cancel-model' || action === 'cancel-engine') {
      if (engineWork && !(action === 'cancel-model' ? engineActionName === 'prepare-model' : ['install','upgrade'].includes(engineActionName))) throw error('OPENSCREEN_ACTION', '当前进行的操作与停止请求不匹配');
      engineController?.abort(); return {status:await status()};
    }
    if (action !== 'status') {
      if (engineWork) throw error('OPENSCREEN_BUSY', '引擎操作正在进行');
      engineActionName = action;
      engineWork = (async () => {
        if (action === 'check') lastCheck = await engine.checkUpdate();
        if (action === 'install') {
          engineController = new AbortController();
          try { await engine.install(RELEASE.version,{signal:engineController.signal}); } finally { engineController = null; }
        }
        if (action === 'upgrade') {
          engineController = new AbortController();
          try {
            lastCheck = await engine.checkUpdate(); engineController.signal.throwIfAborted();
            if (!lastCheck.reviewed) throw error('OPENSCREEN_UNREVIEWED', '发现的新版本尚未通过兼容性验证，当前版本保持不变。');
            await engine.install(lastCheck.latest,{signal:engineController.signal});
          } finally { engineController = null; }
        }
        if (action === 'rollback') await engine.rollback();
        if (action === 'prepare-model') {
          engineController = new AbortController();
          try { await engine.useEngine(async ({version}) => {
            const profile = path.join(processingRoot,'.engine-profile');
            privateChild(profile);
            await modelCacheFactory({profile}).prepare({version,signal:engineController.signal});
            engineController.signal.throwIfAborted(); check();
          }); modelReady = true; } finally { engineController = null; }
        }
      })();
      try { await engineWork; } finally { engineWork = null; engineActionName = null; }
    }
    return { status:await status() };
  }
  async function videoAction(request, {signal, guard=()=>{},chosenOutput} = {}) {
    check();
    if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).some(k => !['action','botId','recordingId','captions','annotation'].includes(k))) throw error('OPENSCREEN_REQUEST', '视频请求无效');
    if (request.action === 'listBots') return { bots:listBots().map(({id,name}) => ({id,name})) };
    if (request.action === 'listRecordings') return { recordings:recording.listRecordings(request.botId, { limit:50 }) };
    if (request.action === 'cancel') { if (active) active.abort(); return { canceled:!!active }; }
    if (request.action !== 'process' || typeof request.botId !== 'string' || typeof request.recordingId !== 'string' || typeof request.captions !== 'boolean' || typeof request.annotation !== 'string' || request.annotation.length > 200 || /[\x00-\x1f\x7f]/.test(request.annotation)) throw error('OPENSCREEN_REQUEST', '视频参数无效');
    if (active) throw error('OPENSCREEN_BUSY', '已有视频正在处理');
    const controller = new AbortController(); active = controller;
    const jobSignal = signal ? AbortSignal.any([signal,controller.signal]) : controller.signal;
    const checkJob = () => { check(); jobSignal.throwIfAborted(); guard(); };
    let finish;
    activeDone = new Promise(resolve => { finish = resolve; });
    let sourceFile, retainSource=false;
    try {
      const metadata = recording.getMetadata(request.botId, request.recordingId);
      if (metadata.scope) throw error('OPENSCREEN_SCOPE', '房间录屏暂不支持此操作');
      const duration = Math.min(180000, Math.floor(metadata.durationSeconds * 1000));
      if (!Number.isFinite(duration) || duration <= 0) throw error('OPENSCREEN_MEDIA', '录屏时长无效');
      const media = recording.readVideoForExport(request.botId, request.recordingId);
      checkJob();
      const runId = crypto.randomBytes(16).toString('hex');
      sourceFile = path.join(processingRoot, '.source-' + runId + '.mp4');
      fs.writeFileSync(sourceFile, media.bytes, { flag:'wx', mode:0o600 });
      const labels = request.annotation.trim() ? [{text:request.annotation.trim(),startMs:0,endMs:duration,x:10,y:10}] : [];
      const result = await engine.useEngine(async ({app,version}) => {
        if (request.captions) {
          const profile = path.join(processingRoot,'.engine-profile');
          privateChild(profile);
          try { await modelCacheFactory({profile}).checkReady({version,signal:jobSignal}); }
          catch (e) { if (e.code === 'MODEL_NOT_READY') { modelReady = false; throw error('MODEL_NOT_READY', '请先准备字幕模型'); } throw e; }
          modelReady = true;
          checkJob();
        }
        const processor = processorFactory({root:processingRoot, resolveAuthorizedMedia:async handle => {
          if (handle !== runId) throw error('OPENSCREEN_MEDIA', '录屏身份无效');
          checkJob();
          recording.getMetadata(request.botId, request.recordingId);
          return sourceFile;
        }, resolveVerifiedEngine:async () => path.join(app, 'Contents', 'MacOS', 'Openscreen'),
        resolveVerifiedMediaTools:async () => ({ffmpeg:path.join(app,'Contents','Resources','electron','native','bin','darwin-arm64','ffmpeg')}) });
        return processor.run({runId,mediaHandle:runId,captions:request.captions,annotations:labels,signal:jobSignal});
      });
      checkJob();
      recording.getMetadata(request.botId, request.recordingId);
      const chosen = chosenOutput === undefined ? await chooseOutput() : chosenOutput;
      checkJob();
      if (!chosen) return { canceled:true };
      if (!path.isAbsolute(chosen)) throw error('OPENSCREEN_OUTPUT', '保存位置无效');
      const resolvedOutput = path.join(fs.realpathSync(path.dirname(chosen)), path.basename(chosen));
      for (const protectedRoot of [processingRoot, recording.root]) {
        if (!protectedRoot) continue;
        const resolvedRoot = fs.realpathSync(protectedRoot);
        if (resolvedOutput === resolvedRoot || resolvedOutput.startsWith(resolvedRoot + path.sep)) throw error('OPENSCREEN_OUTPUT', '不能覆盖录屏或处理任务文件');
      }
      const output = fs.openSync(result.outputPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const temp = path.join(path.dirname(resolvedOutput), '.openbot-video-' + crypto.randomBytes(12).toString('hex'));
      try {
        const stat = fs.fstatSync(output);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size <= 0 || stat.size > 2*1024*1024*1024) throw error('OPENSCREEN_OUTPUT', '处理结果无效');
        const target = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
        try {
          const buffer = Buffer.allocUnsafe(1024 * 1024);
          let offset = 0;
          while (offset < stat.size) {
            jobSignal.throwIfAborted();
            const count = fs.readSync(output, buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
            if (!count) throw error('OPENSCREEN_OUTPUT', '处理结果读取不完整');
            let written = 0;
            while (written < count) written += fs.writeSync(target, buffer, written, count - written);
            offset += count;
          }
          const after = fs.fstatSync(output);
          if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw error('OPENSCREEN_OUTPUT', '处理结果在保存时发生变化');
          fs.fsyncSync(target);
        } finally { fs.closeSync(target); }
        checkJob();
        // Never overwrite a file that appeared after the save dialog closed.
        // A same-directory hard link provides an atomic no-replace publish.
        try { fs.linkSync(temp, resolvedOutput); }
        catch (e) { if (e.code === 'EEXIST') throw error('OPENSCREEN_EXISTS', '目标文件已存在，请选择一个新的文件名'); throw e; }
      } finally { fs.closeSync(output); try { fs.unlinkSync(temp); } catch (e) { if (e.code !== 'ENOENT') throw e; } }
      return { message:result.captions && !result.captionsGenerated ? '视频已保存，但未识别到语音字幕' : '视频已保存', captionCount:result.captionCount };
    } catch (e) { if(e.code==='ENGINE_STOP_UNKNOWN')retainSource=true;throw e; } finally {
      try { if (sourceFile && !retainSource) { try { fs.unlinkSync(sourceFile); } catch (e) { if (e.code !== 'ENOENT') throw e; } } }
      finally { active = null; finish(); activeDone = null; }
    }
  }
  return { engineAction, videoAction,
    async prepareOutput(scope,{signal}={}){check();signal?.throwIfAborted();if(preparedOutput||preparingOutput||active)throw error('OPENSCREEN_BUSY','已有视频正在处理');const canonical=require('./desktop-plugin-contract').canonical;preparingOutput=true;try{const selected=await chooseOutput();signal?.throwIfAborted();check();if(!selected)return null;const token=crypto.randomBytes(16).toString('hex');preparedOutput={scope:canonical(scope),chosen:selected,token};return token;}finally{preparingOutput=false;}},
    discardOutput(token){if(preparedOutput?.token===token)preparedOutput=null;},
    startJob:(request,identity)=>{const prepared=preparedOutput;preparedOutput=null;if(!prepared||prepared.scope!==require('./desktop-plugin-contract').canonical(identity.scope))throw error('OPENSCREEN_OUTPUT','保存授权不存在或已过期');return jobs.start({request,chosen:prepared.chosen},identity);}, jobStatus:(id,identity)=>jobs.status(id,identity), listJobs:identity=>jobs.list(identity), cancelJob:(id,identity)=>jobs.cancel(id,identity), drainJob:(id,identity)=>jobs.drain(id,identity), observeJob:(id,identity,callback)=>jobs.observe(id,identity,callback), isBusy:() => !!active || !!engineWork, async close() { closed = true; preparedOutput=null; active?.abort(); engineController?.abort(); const tasks=[jobs.close()];if(activeDone)tasks.push(activeDone);if(engineWork)tasks.push(engineWork);const results=await Promise.allSettled(tasks);const errors=results.filter(r=>r.status==='rejected').map(r=>r.reason);if(errors.length)throw new AggregateError(errors,'OpenScreen cleanup incomplete'); } };
}
module.exports = { createOpenScreenHost };
