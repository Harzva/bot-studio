'use strict';

// Local output authority. The signed worker requests a format and opaque IDs.
// Only the host chooses the executable, file descriptors, output and template.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {spawn,execFileSync} = require('node:child_process');
const {readPinnedPluginFile} = require('./plugin-pinned-file');
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = (message,code='MEDIA_EXPORT') => Object.assign(new Error(message),{code});
const workbenchPin = Object.freeze({bytes:12088,sha256:'8d33a5247049c75eb990675da1d80b5dd86a16a74396851bf965152dbb155728'});
const outputLimit = 64 * 1024 * 1024;
const stamp = stat => [stat.dev,stat.ino,stat.birthtimeNs,stat.ctimeNs,stat.mtimeNs,stat.size].join(':');
const selectedFile = (file,limit) => {
 const stat = fs.lstatSync(file,{bigint:true});
 if (!stat.isFile() || stat.nlink!==1n || stat.size>BigInt(limit) ||
     ![0,process.getuid()].includes(Number(stat.uid)) || (stat.mode & 0o6002n) ||
     fs.realpathSync(file)!==file) throw fail('本机文件身份不可用');
 return stat;
};
function mediaTool() {
 const dirs = [path.join(os.homedir(),'.local/bin'),'/opt/homebrew/bin','/usr/local/bin','/usr/bin'];
 const trusted = [...dirs,path.join(os.homedir(),'.local/share/ffmpeg'),'/opt/homebrew/Cellar/ffmpeg','/usr/local/Cellar/ffmpeg'];
 for (const dir of dirs) {
  try {
   const file = fs.realpathSync(path.join(dir,'ffmpeg'));
   const stat = selectedFile(file,256*1024*1024);
   fs.accessSync(file,fs.constants.X_OK);
   if (path.basename(file)!=='ffmpeg'||!trusted.some(root=>file.startsWith(root+path.sep))) continue;
   // Some macOS package managers ship group-writable binaries. In that
   // case require a valid on-disk code seal before presenting the local tool.
   if ((stat.mode & 0o020n)!==0n) {
    if(process.platform!=='darwin')continue;
    execFileSync('/usr/bin/codesign',['--verify','--strict',file],{stdio:'ignore',timeout:2000});
   }
   return {file,stamp:stamp(stat)};
  } catch { /* Check the next host-owned location, never project PATH. */ }
 }
 return null;
}
function harvisDirectory() {
 if(process.platform!=='darwin')return null;
 const home=os.homedir();
 for(const apps of [path.join(home,'Applications'),'/Applications']) {
  try {
   const info=path.join(apps,'HarvisBar.app/Contents/Info.plist');
   selectedFile(info,2*1024*1024);
   const read=(key,format='json')=>execFileSync('/usr/bin/plutil',['-extract',key,format,'-o','-',info],
     {timeout:1500,maxBuffer:512*1024,encoding:'utf8',stdio:['ignore','pipe','ignore']});
   if(read('CFBundleIdentifier','raw').trim()!=='local.harzva.harvisbar' ||
      !JSON.parse(read('CFBundleURLTypes')).some(v=>v.CFBundleURLSchemes?.includes('harvisbar')))continue;
   return path.join(home,'Library','Application Support','HarvisBar','Extensions');
  } catch { /* EdgeDeck and HarvisBar have distinct schemes and stores. */ }
 }
 return null;
}
function checkedDirectory(dir) {
 if(!path.isAbsolute(dir)||fs.realpathSync(dir)!==dir)throw fail('保存位置已变化');
 const stat=fs.lstatSync(dir,{bigint:true});
 if(!stat.isDirectory()||stat.uid!==BigInt(process.getuid())||(stat.mode&0o022n))throw fail('请选择本人拥有的非共享目录');
 return [stat.dev,stat.ino,stat.birthtimeNs].join(':');
}
async function render(tool,ticket,mode,check,signal) {
 const poster=mode==='poster';
 if(ticket.asset.kind==='audio'||(!poster&&ticket.asset.kind!=='video'))throw fail('封面适用于图片和视频，兼容视频仅适用于视频');
 if(!tool)throw fail('未找到可用的本机 FFmpeg','MEDIA_TOOL_MISSING');
 check();
 signal?.throwIfAborted();
 if(stamp(selectedFile(tool.file,256*1024*1024))!==tool.stamp)throw fail('FFmpeg 已变化，请重新确认');
 const fd=fs.openSync(ticket.file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try {
  const stat=fs.fstatSync(fd,{bigint:true});
  if(!stat.isFile()||stat.nlink!==1n||stat.uid!==BigInt(process.getuid())||stamp(stat)!==ticket.stamp)
   throw fail('素材已变化，请重新浏览');
  // A seekable inherited descriptor with no filename, network, playlist, or
  // arbitrary nested file protocols. Never pass worker arguments to FFmpeg.
  const args=['-nostdin','-hide_banner','-loglevel','error','-threads','1','-filter_threads','1',
    '-max_alloc','134217728','-protocol_whitelist','fd',
    '-format_whitelist','mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mxf,avi,png_pipe,jpeg_pipe,gif,gif_pipe,webp_pipe,tiff_pipe,bmp_pipe,ico',
    '-fd','3','-i','fd:','-map','0:v:0','-map_metadata','-1','-map_chapters','-1','-threads','1'];
  args.push(...(poster ? ['-an','-frames:v','1','-vf','scale=480:480:force_original_aspect_ratio=decrease,setsar=1',
    '-c:v','libwebp','-quality','76','-f','webp'] :
    ['-map','0:a:0?','-vf','scale=1280:1280:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1',
     '-c:v','libx264','-preset','veryfast','-crf','23','-pix_fmt','yuv420p','-c:a','aac',
     '-movflags','+frag_keyframe+empty_moov+default_base_moof','-f','mp4']), 'pipe:1');
  const bytes=await new Promise((resolve,reject)=>{
   const child=spawn(tool.file,args,{cwd:'/',env:{PATH:'/usr/bin:/bin',LANG:'C'},stdio:['ignore','pipe','ignore',fd]});
   const chunks=[];let total=0,error;
   function stop(reason) {error ||= reason; child.kill('SIGKILL');}
   const abort=()=>stop(fail('已停止导出','MEDIA_CANCELLED'));
   const timer=setTimeout(()=>stop(fail('转换超时，未发布文件','MEDIA_TIMEOUT')),poster?6000:24000);
   signal?.addEventListener('abort',abort,{once:true});
   child.on('error',()=>{error=fail('无法运行本机 FFmpeg');});
   child.stdout.on('error',()=>stop(fail('无法接收导出结果')));
   child.stdout.on('data',chunk=>{
    total+=chunk.length;
    if(total>(poster?1024*1024:outputLimit))return stop(fail('导出超出大小上限'));
    if(!error)chunks.push(chunk);
   });
   child.once('close',code=>{
    clearTimeout(timer);signal?.removeEventListener('abort',abort);
    if(error)return reject(error);
    if(code!==0||!total)return reject(fail('无法转换此素材，请检查格式和本机 FFmpeg','MEDIA_FORMAT'));
    resolve(Buffer.concat(chunks));
   });
  });
  check();
  if(stamp(fs.fstatSync(fd,{bigint:true}))!==ticket.stamp)throw fail('素材在导出时变化');
  if(poster ? bytes.toString('ascii',0,4)!=='RIFF'||bytes.toString('ascii',8,12)!=='WEBP'
            : bytes.toString('ascii',4,8)!=='ftyp')throw fail('无法核对导出格式');
  return bytes;
 } finally {fs.closeSync(fd);}
}

function writeNew(file,data,check) {
 const dir=path.dirname(file),identity=checkedDirectory(dir);
 const tmp=path.join(dir,'.bot-media-'+crypto.randomUUID());
 const fd=fs.openSync(tmp,'wx',0o600);
 const original=fs.fstatSync(fd,{bigint:true});
 try {
  fs.writeFileSync(fd,data);fs.fsyncSync(fd);
  check();
  const current=fs.lstatSync(tmp,{bigint:true});
  if(checkedDirectory(dir)!==identity||current.dev!==original.dev||current.ino!==original.ino||
     current.nlink!==1n||current.size!==BigInt(data.length))throw fail('输出位置已变化');
  try{fs.linkSync(tmp,file);}catch(error){
   if(error.code==='EEXIST')throw fail('同名文件已存在，请选择新名称','MEDIA_EXISTS');
   throw error;
  }
 }finally{
  fs.closeSync(fd);
  const stat=fs.lstatSync(tmp,{bigint:true,throwIfNoEntry:false});
  if(stat?.dev===original.dev&&stat.ino===original.ino)fs.unlinkSync(tmp);
 }
 const handle=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
 try{fs.fsyncSync(handle);}finally{fs.closeSync(handle);}
}

function registerSnapshot(base,html,title,check) {
 const id='project-media-'+sha(html).slice(0,20);
 const dir=path.join(base,id);
 const manifest=Buffer.from(JSON.stringify({id,name:title+' · 素材快照',subtitle:'离线封面与目录',
   version:'1.0.0',entry:'index.html',icon:'photo.on.rectangle.angled',pinTo:['tools'],actions:[]},null,2)+'\n');
 check();checkedDirectory(base);
 // A fresh extension contains only a sealed offline page and a declaration.
 // No runtime, shell command, URL action, port, or continuing filesystem grant.
 try {fs.mkdirSync(dir,{mode:0o700});} catch(error){
  if(error.code==='EEXIST')throw fail('扩展目录已存在，保留原有文件','MEDIA_EXISTS');
  throw error;
 }
 const identity=checkedDirectory(dir);
 const verify=()=>{check();if(checkedDirectory(dir)!==identity)throw fail('扩展目录已变化');};
 writeNew(path.join(dir,'index.html'),html,verify);
 verify();
 readPinnedPluginFile(path.join(dir,'index.html'),{bytes:html.length,sha256:sha(html)});
 writeNew(path.join(dir,'manifest.json'),manifest,verify);
 return {status:'registered',extensionId:id,url:'harvisbar://ext/open/'+id};
}

async function exportSelection({files,projectTitle,input,chooseMediaOutput,getBundle,check,signal,
  resolveHarvis=harvisDirectory}) {
 if (!files?.length || files.length>12)throw fail('请选择 1 到 12 项素材');
 const page=Boolean(input.target),harvis=input.target==='harvisbar';
 const ext=page?'html':input.mode==='poster'?'webp':'mp4';
 const tool=mediaTool();
 const base=harvis?resolveHarvis():null;
 if(harvis&&!base)throw fail('未检测到可用的 HarvisBar','HARVIS_UNAVAILABLE');
 const source=files[0].asset.name;
 const name=(page?'素材工作台':path.parse(source).name)+'-preview.'+ext;
 check();
 const selection=await chooseMediaOutput({name,ext,harvis,projectTitle,files:files.map(t=>[t.asset.source,t.asset.folder,t.asset.name].filter(Boolean).join(' · ')),
   executable:tool?.file||null,signal});
 if(!selection||(harvis&&selection!==true))return {status:'canceled'};
 check();signal?.throwIfAborted();
 if(!harvis&&(typeof selection!=='string'||!path.isAbsolute(selection)||path.extname(selection).toLowerCase()!=='.'+ext))
  throw fail('请选择正确的导出文件类型');
 const destination=harvis?base:path.dirname(selection);
 if(harvis&&!fs.existsSync(base)){
  checkedDirectory(path.dirname(base));
  fs.mkdirSync(base,{mode:0o700});
 }
 const expected=checkedDirectory(destination);
 const recheck=()=>{check();signal?.throwIfAborted();if(checkedDirectory(destination)!==expected)throw fail('保存目录已变化');};
 let data,posters=0;
 if(!page)data=await render(tool,files[0],input.mode,recheck,signal);
 else {
  const template=readPinnedPluginFile(path.join(getBundle(),'workbench.html'),workbenchPin).toString('utf8');
  if(template.split('<!--MEDIA_SNAPSHOT-->').length!==2)throw fail('素材工作台模板无效');
  const items=[];
  for(const ticket of files) {
   const {name,kind,folder,source,group,size}=ticket.asset;
   let preview=null;
   if(tool&&kind!=='audio'){
    try {
     const poster=await render(tool,ticket,'poster',recheck,signal);
     preview='data:image/webp;base64,'+poster.toString('base64');
     posters++;
    } catch(error) { if(error.code!=='MEDIA_FORMAT')throw error; }
   }
   items.push({name,kind,folder,source,group,size,preview});
  }
  const payload=JSON.stringify({projectTitle,items,createdAt:Date.now()}).replaceAll('<','\\u003c');
  data=Buffer.from(template.replace('<!--MEDIA_SNAPSHOT-->',()=>payload));
 }
 recheck();
 const receipt={bytes:data.length,sha256:sha(data),...(page?{items:files.length,posters}:{})};
 if(harvis){
  if(resolveHarvis()!==base)throw fail('HarvisBar 位置已变化');
  return {...receipt,...registerSnapshot(base,data,projectTitle,recheck)};
 }
 writeNew(selection,data,recheck);
 return {...receipt,status:'saved',name:path.basename(selection)};
}

module.exports={exportSelection,mediaTool,harvisDirectory};
