'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {mediaTool,exportSelection}=require('../src/project-media-exports');
const digest=b=>crypto.createHash('sha256').update(b).digest('hex');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGI5NycBAAAA//8cH0x+AAAABklEQVQDAAQWAc8za82bAAAAAElFTkSuQmCC','base64');
function fixture(t) {
 const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'media-exports-')));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const file=path.join(root,'image.png');
 fs.writeFileSync(file,png);
 const ticket=(source,kind)=>{
  const stat=fs.lstatSync(source,{bigint:true});
  const stamp=[stat.dev,stat.ino,stat.birthtimeNs,stat.ctimeNs,stat.mtimeNs,stat.size].join(':');
  return {file:source,stamp,asset:{kind,name:path.basename(source),folder:'Group',size:Number(stat.size)}};
 };
 const defaults={files:[ticket(file,'image')],projectTitle:'Safe </script> title',getBundle:()=>path.resolve(__dirname,'../plugins/project-media'),
  signal:new AbortController().signal,check(){},resolveHarvis:()=>root};
 const run=(input,output,options={})=>exportSelection({...defaults,chooseMediaOutput:async()=>output,input,...options});
 return {file,ticket,root,run};
}
test('isolated FFmpeg poster and portable video use source descriptors, preserving originals and refusing collisions',async t=>{
 const {file,ticket,root,run}=fixture(t),tool=mediaTool();
 const poster=path.join(root,'cover.webp'),portable=path.join(root,'portable.mp4');
 if(!tool){
  await assert.rejects(run({mode:'poster'},poster),{code:'MEDIA_TOOL_MISSING'});
  assert.equal(fs.existsSync(poster),false);
  return;
 }
 const receipt=await run({mode:'poster'},poster);
 assert.equal(receipt.sha256,digest(fs.readFileSync(poster)));
 assert.equal(receipt.status,'saved');
 assert.equal(fs.readFileSync(poster).toString('ascii',8,12),'WEBP');
 assert.equal(fs.statSync(poster).mode&0o777,0o600);
 assert.deepEqual(fs.readFileSync(file),png);
 fs.writeFileSync(poster,'user edits');
 await assert.rejects(run({mode:'poster'},poster),{code:'MEDIA_EXISTS'});
 assert.equal(fs.readFileSync(poster,'utf8'),'user edits');
 const clip=path.join(root,'input.mov');
 execFileSync(tool.file,['-nostdin','-loglevel','error','-f','lavfi','-i','color=green:s=96x54:r=5:d=0.4',
  '-f','lavfi','-i','sine=frequency=500:duration=0.4','-threads','1','-c:v','libx264','-c:a','aac',clip],{timeout:8000});
 const before=digest(fs.readFileSync(clip));
 const video=await run({mode:'portable'},portable,{files:[ticket(clip,'video')]});
 assert.equal(video.sha256,digest(fs.readFileSync(portable)));
 assert.equal(before,digest(fs.readFileSync(clip)));
 const probe=path.join(path.dirname(tool.file),'ffprobe');
 if(fs.existsSync(probe)){
  const result=JSON.parse(execFileSync(probe,['-v','error','-show_entries','stream=codec_name','-of','json',portable],{encoding:'utf8'}));
  assert.deepEqual(result.streams.map(s=>s.codec_name),['h264','aac']);
 }
});
test('cancel, changed file, revoked selection, unsupported kind and redirected output leave no exported asset',async t=>{
 const {file,ticket,root,run}=fixture(t),output=path.join(root,'example.webp');
 assert.equal((await run({mode:'poster'},null)).status,'canceled');
 let ok=true;
 await assert.rejects(run({mode:'poster'},output,{chooseMediaOutput:async()=>{ok=false;return output;},check(){if(!ok)throw Error('revoked');}}),/revoked/);
 await assert.rejects(run({mode:'poster'},path.join(root,'wrong.html')));
 await assert.rejects(run({mode:'portable'},path.join(root,'clip.mp4')));
 const controller=new AbortController();controller.abort();
 await assert.rejects(run({mode:'poster'},output,{signal:controller.signal}));
 const redirect=path.join(root,'alias');fs.symlinkSync(root,redirect,'dir');
 await assert.rejects(run({mode:'poster'},path.join(redirect,'output.webp')));
 const old=ticket(file,'image');fs.renameSync(file,file+'.old');fs.writeFileSync(file,png);
 await assert.rejects(run({mode:'poster'},output,{files:[old]}));
 assert.equal(fs.existsSync(output),false);
 assert.equal(fs.existsSync(path.join(root,'output.webp')),false);
});
test('static HTML and isolated HarvisBar exports are sealed, escaped and do not retain any authority',async t=>{
 const {root,run}=fixture(t);
 const html=path.join(root,'offline.html');
 const receipt=await run({target:'html'},html);
 const source=fs.readFileSync(html,'utf8');
 assert.equal(receipt.status,'saved');
 assert.equal(receipt.sha256,digest(Buffer.from(source)));
 assert.equal(receipt.posters,mediaTool()?1:0);
 assert.equal(source.includes(root),false);
 assert.equal(source.includes('Safe </script> title'),false);
 assert.equal(source.includes('<!--MEDIA_SNAPSHOT-->'),false);
 assert.equal(source.includes('Safe \\u003c/script> title'),true);
 await assert.rejects(run({target:'html'},html),{code:'MEDIA_EXISTS'});
 const original=Buffer.from(source);
 const badTemplate=path.join(root,'altered');fs.mkdirSync(badTemplate);
 fs.writeFileSync(path.join(badTemplate,'workbench.html'),'tampered');
 await assert.rejects(run({target:'html'},path.join(root,'tampered.html'),{getBundle:()=>badTemplate}));
 assert.equal(fs.existsSync(path.join(root,'tampered.html')),false);
 assert.deepEqual(fs.readFileSync(html),original);
 const canceled=await run({target:'harvisbar'},false);
 assert.equal(canceled.status,'canceled');assert.equal(fs.readdirSync(root).some(p=>p.startsWith('project-media-')),false);
 await assert.rejects(run({target:'harvisbar'},true,{resolveHarvis:()=>null}),{code:'HARVIS_UNAVAILABLE'});
 const registration=await run({target:'harvisbar'},true);
 assert.equal(registration.status,'registered');
 const directory=path.join(root,registration.extensionId);
 assert.deepEqual(fs.readdirSync(directory).sort(),['index.html','manifest.json']);
 const manifest=JSON.parse(fs.readFileSync(path.join(directory,'manifest.json')));
 assert.equal(manifest.entry,'index.html');assert.deepEqual(manifest.actions,[]);
 assert.equal(registration.url,'harvisbar://ext/open/'+manifest.id);
 assert.equal(registration.sha256,digest(fs.readFileSync(path.join(directory,'index.html'))));
});
