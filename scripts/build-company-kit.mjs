#!/usr/bin/env node
// Immutable runtime closure for either a central Mac or a cloud business node.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),out=process.argv[2];
if(!out||!path.isAbsolute(out)||fs.existsSync(out))throw Error('Pass a new absolute output directory');
const files=['LICENSE','node/human-team.js','src/human-team-server.js','src/mika-relay-hub.js','src/human-team-execution-protocol.js','src/human-team-core.js','src/human-team-collaboration.js','src/device-network-hub.js','src/device-network-protocol.js','src/human-team-principal.js','src/node-instance-lock.js','src/unified-thread-store.js',
  ...['team-space-host.js','team-bot-market.js','team-bot-read-relay.js','team-cli-adapter.js','team-cli-file-fence.js'].map(f=>'src/'+f),
  ...['package.json','package-lock.json','PROVENANCE.json','TEAMAI-LICENSE.txt'].map(f=>'integrations/teamai/'+f),
  ...['index.mjs','cli.mjs','employees.mjs','manage-employees.mjs','smtp.mjs','agently.mjs','sso-config.mjs','sso-provider.mjs','sso-bridge.mjs','sso-page.mjs','.npmrc','package.json','package-lock.json'].map(f=>'services/team-identity/'+f),
  'deploy/company/Caddyfile.example','deploy/company/identity.env.example','docs/company-pilot.md','docs/team-sso-lan.md','docs/team-employees-lan.md',
  ...['identity.env.example','Caddyfile.example','bootstrap-admin.example.json'].map(f=>'deploy/company/employees/'+f),
  ...['keycloak-compose.yaml','keycloak.env.example','openbot-realm.json','sso.json.example','Caddyfile.lan.example'].map(f=>'deploy/company/sso/'+f)];
function addTree(relative){for(const e of fs.readdirSync(path.join(root,relative),{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const name=relative+'/'+e.name;if(e.isSymbolicLink())throw Error('Symlink in runtime closure');if(e.isDirectory())addTree(name);else files.push(name);}}
addTree('vendor/zhitro-wave');fs.mkdirSync(out,{mode:0o700});
const hashes={};for(const file of files.sort()){const bytes=fs.readFileSync(path.join(root,file));hashes[file]=crypto.createHash('sha256').update(bytes).digest('hex');const target=path.join(out,file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,bytes);}
const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json')));
const ws=JSON.parse(fs.readFileSync(path.join(root,'package-lock.json'))).packages['node_modules/ws'];
if(!ws?.version || !ws.integrity?.startsWith('sha512-') || Object.keys(ws.dependencies || {}).length) throw Error('Review the locked company relay dependencies');
const metadata={name:'openbot-company-node',version:pkg.version,engines:{node:'>=22.19.0'},dependencies:{ws:ws.version}};
const install='npm ci --ignore-scripts --engine-strict --no-audit --no-fund';
const scripts={'install:identity':install+' && '+install+' --prefix services/team-identity','team:install':'npm ci --prefix integrations/teamai --ignore-scripts --no-audit --no-fund',start:'node node/human-team.js'};
const lockfile={name:metadata.name,version:metadata.version,lockfileVersion:3,requires:true,packages:{'':metadata,'node_modules/ws':ws}};
for(const [name,doc] of [['package.json',{...metadata,private:true,scripts}],['package-lock.json',lockfile]]){
  const bytes=JSON.stringify(doc,null,2)+'\n';
  fs.writeFileSync(path.join(out,name),bytes);
  hashes[name]=crypto.createHash('sha256').update(bytes).digest('hex');
}
fs.writeFileSync(path.join(out,'MANIFEST.json'),JSON.stringify({schema:1,version:pkg.version,files:hashes,scope:'team business node; employee password, optional email/OIDC identity; LAN and Keycloak examples; no credentials or employee data'},null,2)+'\n');
// macOS copyfile metadata is not part of the portable runtime closure.
const archive=out+'.tar.gz';execFileSync('/usr/bin/tar',['-czf',archive,'-C',path.dirname(out),path.basename(out)],{env:{...process.env,COPYFILE_DISABLE:'1'}});
console.log(JSON.stringify({archive,sha256:crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex'),fileCount:files.length}));
