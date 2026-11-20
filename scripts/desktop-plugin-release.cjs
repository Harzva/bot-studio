'use strict';
// Offline release preparation. This command never publishes or changes a user's
// installed plugins. Private signing material stays outside the repository.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {canonical,CATALOG_SCHEMA,validateManifest,verifyCatalog,validateRelease}=require('../src/desktop-plugin-contract');
const {fingerprintBundle}=require('../vendor/dsh-magpie-openbot/src/bundle-fingerprint');
const {readPinnedPluginFile}=require('../src/plugin-pinned-file');
function privateKey(file){
  const s=fs.lstatSync(file);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.mode&0o077||s.uid!==process.getuid())throw new Error('Signing key must be an owned private regular file');
  return crypto.createPrivateKey(fs.readFileSync(file));
}
function writeNew(file,value){fs.writeFileSync(file,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});}
function pack(directory,output,urlPrefix){
  directory=fs.realpathSync(directory);output=fs.realpathSync(output);
  const pkg=JSON.parse(fs.readFileSync(path.join(directory,'package.json'))),manifest=validateManifest(JSON.parse(fs.readFileSync(path.join(directory,'desktop-plugin.json'))));
  if(pkg.version!==manifest.version)throw new Error('Package and manifest versions differ');
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'dpr-'));
  try{
    const packed=JSON.parse(execFileSync('npm',['pack','--ignore-scripts','--json','--pack-destination',tmp],{cwd:directory,encoding:'utf8',maxBuffer:1024*1024}));
    if(packed.length!==1||path.basename(packed[0].filename)!==packed[0].filename)throw new Error('Unexpected package result');
    const staged=path.join(tmp,packed[0].filename),file=path.join(output,packed[0].filename);
    if(fs.existsSync(file)||fs.existsSync(file+'.release.json'))throw new Error('A prepared version already exists; do not overwrite immutable artifacts');
    // npm's own archive from a locally reviewed source tree, not an untrusted download.
    execFileSync('tar',['-xzf',staged,'-C',tmp]);const bundle=path.join(tmp,'package'),bytes=fs.readFileSync(staged);
    const actual=validateManifest(JSON.parse(fs.readFileSync(path.join(bundle,'desktop-plugin.json'))));
    if(canonical(actual)!==canonical(manifest))throw new Error('Packed manifest differs');
    for(const helper of manifest.nativeHelpers){const s=fs.lstatSync(path.join(bundle,helper.path));if(!s.isFile()||s.isSymbolicLink()||crypto.createHash('sha256').update(fs.readFileSync(path.join(bundle,helper.path))).digest('hex')!==helper.sha256)throw new Error('Packed helper differs');}
    if (manifest.rendererAssets) {
      for (const asset of [...manifest.rendererAssets.styles, ...manifest.rendererAssets.scripts]) {
        readPinnedPluginFile(path.join(bundle, asset.path), asset);
      }
    }
    const release=validateRelease({manifest,packageName:pkg.name,artifact:{url:urlPrefix.replace(/\/$/,'')+'/'+path.basename(file),bytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex'),bundleSha256:fingerprintBundle(bundle).sha256}});
    fs.copyFileSync(staged,file,fs.constants.COPYFILE_EXCL);writeNew(file+'.release.json',release);return {file,release};
  }finally{fs.rmSync(tmp,{recursive:true,force:true});}
}
function sign({keyFile,trustFile,sequence,releaseFiles,output,lifetimeDays=30}){
  if(!Number.isSafeInteger(sequence)||sequence<1||!Number.isInteger(lifetimeDays)||lifetimeDays<1||lifetimeDays>31)throw new Error('Invalid catalog sequence or lifetime');
  const trust=JSON.parse(fs.readFileSync(trustFile)),key=privateKey(keyFile),publicKey=crypto.createPublicKey(key).export({type:'spki',format:'pem'});
  const record=trust.keys.find(k=>k.publicKey===publicKey);if(!record)throw new Error('Private key does not match host trust');
  const now=Date.now(),envelope={schema:CATALOG_SCHEMA,keyId:record.id,payload:{publisher:record.publisher,channel:'stable',sequence,issuedAt:now-1000,expiresAt:now+lifetimeDays*86400000,
    releases:releaseFiles.map(f=>validateRelease(JSON.parse(fs.readFileSync(f)))),minimumVersions:{},revocations:[]}};
  envelope.signature=crypto.sign(null,Buffer.from(canonical(envelope)),key).toString('base64');verifyCatalog(envelope,{keys:trust.keys});writeNew(output,envelope);
  return {file:output,publisher:record.publisher,sequence,expiresAt:envelope.payload.expiresAt,releases:envelope.payload.releases.map(r=>r.manifest.id+'@'+r.manifest.version)};
}
if(require.main===module){
  try{
    const [operation,...args]=process.argv.slice(2);let result;
    if(operation==='pack'&&args.length===3)result=pack(...args);
    else if(operation==='sign'&&args.length>=5){const [keyFile,trustFile,sequence,output,...releaseFiles]=args;result=sign({keyFile,trustFile,sequence:Number(sequence),output,releaseFiles});}
    else throw new Error('Usage: desktop-plugin-release.cjs pack SOURCE OUTPUT URL_PREFIX | sign KEY TRUST SEQUENCE OUTPUT RELEASE_JSON...');
    process.stdout.write(JSON.stringify(result,null,2)+'\n');
  }catch(e){process.stderr.write(e.message+'\n');process.exitCode=1;}
}
module.exports={pack,sign};
