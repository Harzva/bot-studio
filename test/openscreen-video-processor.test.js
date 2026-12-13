'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const { createOpenScreenVideoProcessor } = require('../src/openscreen-video-processor');
// The caller supplies explicitly verified executables; no workstation or
// ephemeral candidate path is assumed. Missing tools are reported as skips.
const generator = process.env.OPENSCREEN_TEST_MEDIA_GENERATOR;
const ffmpeg = process.env.OPENSCREEN_TEST_FFMPEG;
const toolsMissing = !generator || !ffmpeg;
const mediaTest = (name, fn) => test(name,{skip:toolsMissing ? 'Set OPENSCREEN_TEST_FFMPEG and OPENSCREEN_TEST_MEDIA_GENERATOR to verified executable paths' : false},fn);

async function fixture(t, behavior = 'success') {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'openbot-postprocess-'));
  t.after(() => fs.rm(base,{recursive:true,force:true}));
  const root = path.join(base,'root'); await fs.mkdir(root,{mode:0o700});
  const source = path.join(base,'source.mp4');
  execFileSync(generator,['-hide_banner','-loglevel','error','-f','lavfi','-i','color=c=black:s=64x64:r=10:d=1','-f','lavfi','-i','sine=frequency=440:duration=1','-shortest','-c:v','libx264','-c:a','aac',source]);
  const engine = path.join(base,'engine');
  const count = behavior === 'zero' ? 0 : 2;
  const output = behavior === 'invalid-output' ? 'printf "not video" > "$5"' : behavior === 'silent-output' ? `"${ffmpeg}" -v error -i "$(/usr/bin/dirname "$3")/input.mp4" -map 0:v:0 -c copy "$5"` : '/bin/cp "$(/usr/bin/dirname "$3")/input.mp4" "$5"';
  const body = behavior === 'hang' ? '/bin/sleep 30' : behavior === 'bad' ? 'printf "not-json\\n"' : behavior === 'fail' ? 'printf "{\\"event\\":\\"done\\",\\"success\\":false}\\n"; exit 1' : `if [ "$2" = export ]; then ${output}; fi\nprintf "{\\"event\\":\\"progress\\",\\"percentage\\":50}\\n"\nprintf "{\\"event\\":\\"done\\",\\"success\\":true,\\"captionCount\\":${count}}\\n"`;
  await fs.writeFile(engine, `#!/bin/sh\n${body}\n`, {mode:0o700});
  let authorizations = 0;
  const processor = createOpenScreenVideoProcessor({root, resolveAuthorizedMedia:async handle => { authorizations++; assert.equal(handle,'capture1'); return source; }, resolveVerifiedEngine:async()=>engine, resolveVerifiedMediaTools:async()=>({ffmpeg}), timeoutMs:3000});
  return {base,root,source,engine,processor,get authorizations(){return authorizations;}};
}

mediaTest('copies the authorized recording and runs captions and export with a private project', async t => {
  const f = await fixture(t), progress=[];
  const before=crypto.createHash('sha256').update(await fs.readFile(f.source)).digest('hex');
  const result = await f.processor.run({runId:'job1',mediaHandle:'capture1',annotations:[{text:'Test label',startMs:0,endMs:1000,x:10,y:20}],onProgress:e=>progress.push(e)});
  assert.equal(crypto.createHash('sha256').update(await fs.readFile(f.source)).digest('hex'),before);
  assert.equal(crypto.createHash('sha256').update(await fs.readFile(result.outputPath)).digest('hex'),before);
  assert.equal(result.captionCount,2);
  const project = JSON.parse(await fs.readFile(result.projectPath,'utf8'));
  assert.equal(project.media.screenVideoPath,path.join(f.root,'job1','input.mp4'));
  assert.equal(project.editor.annotationRegions[0].textContent,'Test label');
  assert.deepEqual(progress.map(p=>p.phase),['captions','export']);
  assert.equal(f.authorizations,1);
  await assert.rejects(f.processor.run({runId:'job1',mediaHandle:'capture1'}),{code:'RUN_EXISTS'});
  assert.equal(f.authorizations,1);
});

mediaTest('prevents concurrent jobs and cancels the running process without replay', async t => {
  const f = await fixture(t,'hang'); const controller = new AbortController();
  const active = f.processor.run({runId:'job1',mediaHandle:'capture1',signal:controller.signal});
  for(let i=0;i<100;i++){try{await fs.access(path.join(f.root,'job1','project.openscreen'));break;}catch{await new Promise(r=>setTimeout(r,10));}}
  await assert.rejects(f.processor.run({runId:'job2',mediaHandle:'capture1'}),{code:'BUSY'});
  controller.abort(); await assert.rejects(active,{code:'CANCELLED'});
  await assert.rejects(f.processor.run({runId:'job1',mediaHandle:'capture1'}),{code:'RUN_EXISTS'});
  assert.equal(JSON.parse(await fs.readFile(path.join(f.root,'job1','failed.json'),'utf8')).code,'CANCELLED');
});

mediaTest('does not claim success for malformed output or engine failure', async t => {
  for (const [behavior,code] of [['bad','ENGINE_PROTOCOL'],['fail','ENGINE_FAILED']]) {
    await t.test(behavior,async t => { const f=await fixture(t,behavior); await assert.rejects(f.processor.run({runId:'job1',mediaHandle:'capture1'}),{code}); await assert.rejects(fs.access(path.join(f.root,'job1','completed.json'))); });
  }
});

mediaTest('rejects unapproved and linked media and unsafe parameters', async t => {
  const f=await fixture(t);
  await assert.rejects(f.processor.run({runId:'../outside',mediaHandle:'capture1'}),{code:'INVALID_REQUEST'});
  await assert.rejects(f.processor.run({runId:'job1',mediaHandle:'capture1',annotations:[{text:'x',startMs:0,endMs:2,x:0,y:0,extra:'x'}]}),{code:'INVALID_ANNOTATION'});
  await fs.unlink(f.source); await fs.symlink('/etc/hosts',f.source);
  await assert.rejects(f.processor.run({runId:'job2',mediaHandle:'capture1'}),{code:'INVALID_MEDIA'});
});

mediaTest('refuses media not granted by the host and does not start the engine', async t => {
  const f=await fixture(t); let engineCalls=0;
  const processor=createOpenScreenVideoProcessor({root:f.root, resolveAuthorizedMedia:async()=>null, resolveVerifiedEngine:async()=>{engineCalls++;return f.engine;},resolveVerifiedMediaTools:async()=>({ffmpeg})});
  await assert.rejects(processor.run({runId:'denied',mediaHandle:'capture1'}),{code:'MEDIA_NOT_AUTHORIZED'});
  assert.equal(engineCalls,0);
  await assert.rejects(fs.access(path.join(f.root,'denied','project.openscreen')));
});

mediaTest('rejects invalid video bytes even when engine reports success', async t => {
  const f=await fixture(t,'invalid-output');
  await assert.rejects(f.processor.run({runId:'invalid',mediaHandle:'capture1'}),{code:'MEDIA_VALIDATION_FAILED'});
  await assert.rejects(fs.access(path.join(f.root,'invalid','completed.json')));
});

mediaTest('reports zero captions instead of claiming captions were generated', async t => {
  const f=await fixture(t,'zero');
  const result=await f.processor.run({runId:'empty',mediaHandle:'capture1'});
  assert.equal(result.captionCount,0);
  assert.equal(result.captionsGenerated,false);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.root,'empty','completed.json'),'utf8')).captionCount,0);
});

mediaTest('rejects output which drops the input audio track', async t => {
  const f=await fixture(t,'silent-output');
  await assert.rejects(f.processor.run({runId:'silent',mediaHandle:'capture1'}),{code:'MEDIA_VALIDATION_FAILED'});
  await assert.rejects(fs.access(path.join(f.root,'silent','completed.json')));
});

mediaTest('rejects corrupted input before the OpenScreen engine is run', async t => {
  const f=await fixture(t); await fs.writeFile(f.source,'not media');
  await assert.rejects(f.processor.run({runId:'corrupt',mediaHandle:'capture1'}),{code:'MEDIA_VALIDATION_FAILED'});
  await assert.rejects(fs.access(path.join(f.root,'corrupt','completed.json')));
});

mediaTest('rejects an MP4 whose container parses but video packets are damaged', async t => {
  const f=await fixture(t); const bytes=await fs.readFile(f.source);
  const marker=bytes.indexOf(Buffer.from('mdat')); assert.ok(marker>0);
  const boxSize=bytes.readUInt32BE(marker-4); assert.ok(boxSize>16 && marker-4+boxSize<=bytes.length);
  bytes.fill(0,marker+4,marker-4+boxSize); await fs.writeFile(f.source,bytes);
  await assert.rejects(f.processor.run({runId:'damaged',mediaHandle:'capture1'}),{code:'MEDIA_VALIDATION_FAILED'});
  await assert.rejects(fs.access(path.join(f.root,'damaged','completed.json')));
});

mediaTest('rejects a public processing root', async t => {
  const f=await fixture(t); await fs.chmod(f.root,0o755);
  await assert.rejects(f.processor.run({runId:'job1',mediaHandle:'capture1'}),{code:'UNSAFE_ROOT'});
  assert.equal(f.authorizations,0);
});
