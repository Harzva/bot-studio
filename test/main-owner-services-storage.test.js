'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),vm=require('node:vm');
const {QuietNotifications}=require('../src/quiet-notifications');
test('actual main owner-services factory keeps recipient state and encryption material inside the archived profile',async t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'owner-storage-')),source=fs.readFileSync(path.join(__dirname,'../main.js'),'utf8');
 let host;const notices=new QuietNotifications({dir:path.join(home,'notifications'),send(){throw Error('No notification is due');}});
 t.after(async()=>{await host?.close();notices.close?.();fs.rmSync(home,{recursive:true,force:true});});
 const context={path,app:{getPath:name=>{assert.equal(name,'userData');return home;}},personalOwnerServicesHost:null,
  require:name=>require('../'+name.slice(2)),safeStorage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()},
  botById:id=>id==='owned'?{id}:null,assertExecutionOpen(){},quietNotifications:notices,desktopTools:{guardMemoryOutput:()=>({blocked:false})},ownerApproval:async()=>true,uiText:(zh,en)=>en};
 vm.createContext(context);vm.runInContext(source.slice(source.indexOf('function personalOwnerServices()'),source.indexOf('function outboundForRun(')),context);host=context.personalOwnerServices();
 assert.equal((await host.ownerAction({action:'configure',input:{recipients:[{id:'owned',url:'http://127.0.0.1:9/never-sent'}]}})).ok,true);
 assert.equal((await host.ownerAction({action:'state'})).recipients.length,1);
 assert.equal(fs.existsSync(home+'.owner-services'),false);
 for(const name of ['owner-services.json','owner-services.key'])assert.equal(fs.statSync(path.join(home,'owner-services',name)).isFile(),true,name+' belongs to the same profile archive');
 await host.close();context.personalOwnerServicesHost=null;host=context.personalOwnerServices();
 assert.equal((await host.ownerAction({action:'state'})).recipients[0].id,'owned');
});
