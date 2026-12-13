'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const root=path.resolve(__dirname,'..');
const helpers=[['application-observer','lib/app-observation-macos.jxa'],['recording','native/recording-helper'],['demo-ax','native/demo-ax-helper'],['narration','helpers/narration.mjs']].map(([id,file])=>{
  const p=path.join(root,file),s=fs.lstatSync(p);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.size===0)throw new Error('Missing ordinary helper: '+file);
  return {id,path:file,sha256:crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')};
});
// The declarative API and asset ordering are reviewed source. Rebuild only
// version and byte pins from the standalone package.
const value=JSON.parse(fs.readFileSync(path.join(root,'desktop-plugin.json'),'utf8'));
if(value.schema!=='openbot.desktop-plugin/1'||value.id!=='desktop-capture')throw new Error('Unexpected desktop manifest');
value.version=require(path.join(root,'package.json')).version;value.nativeHelpers=helpers;
if(value.rendererAssets)for(const kind of ['scripts','styles']){
  value.rendererAssets[kind]=value.rendererAssets[kind].map(asset=>{
    if(!/^renderer\/[a-z0-9][a-z0-9._-]{0,94}$/.test(asset.path))throw new Error('Invalid renderer asset filename');
    const file=path.join(root,asset.path),stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||!stat.size)throw new Error('Missing ordinary renderer asset: '+asset.path);
    const bytes=fs.readFileSync(file);
    return {path:asset.path,bytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex')};
  });
}
fs.writeFileSync(path.join(root,'desktop-plugin.json'),JSON.stringify(value,null,2)+'\n');
