'use strict';
const {fail,fields,id,clean,hash}=require('./protocol.cjs');
const consoleId=teamId=>'console_'+hash(['openbot.team-console/1',teamId]).slice(0,40);
function normalizeConsole(input){
  fields(input,['schema','title','stewardName','workspaceRefs','pages'],['schema','title','stewardName','workspaceRefs','pages']);
  if(input.schema!=='openbot.team-console/1')fail('ZW_CONSOLE_SCHEMA');
  if(!Array.isArray(input.workspaceRefs)||input.workspaceRefs.length>100)fail('ZW_CONSOLE_WORKSPACES');
  const seen=new Set(),workspaceRefs=input.workspaceRefs.map(ref=>{
    fields(ref,['id','name'],['id','name']);id(ref.id);if(seen.has(ref.id))fail('ZW_CONSOLE_WORKSPACES');seen.add(ref.id);return {id:ref.id,name:clean(ref.name,120)};
  });
  fields(input.pages,['displayEntry','adminEntry'],['displayEntry','adminEntry']);
  const entry=value=>{if(typeof value!=='string'||value.length>200||!/^([a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.html$/.test(value))fail('ZW_CONSOLE_ENTRY');return value;};
  const pages={displayEntry:entry(input.pages.displayEntry),adminEntry:entry(input.pages.adminEntry)};
  if(pages.displayEntry===pages.adminEntry)fail('ZW_CONSOLE_ENTRY');
  return {schema:input.schema,title:clean(input.title,120),stewardName:clean(input.stewardName,120),workspaceRefs,pages};
}
function consoleView(teamId,row,reviewer){
  const config=row?JSON.parse(row.body):null;
  return {ok:true,console:{id:consoleId(teamId),teamId,version:row?.version||0,status:row?'configured-not-mounted':'unconfigured',
    title:config?.title||'团队总控台',cardinality:'one-per-team',
    entry:{path:'/teams/'+encodeURIComponent(teamId)+'/console/',implemented:false},
    pages:config?.pages||{displayEntry:'index.html',adminEntry:'admin.html'},pageFormat:'custom-html',
    workspaceRefs:reviewer?(config?.workspaceRefs||[]):[],workspaceRefsStatus:'declarations-only-native-authority-not-connected',workspaceRefsVisible:reviewer,
    steward:{roleId:'team-console-steward',name:config?.stewardName||'总控台管家BOT',responsibilities:['display-page','admin-page','console-configuration','preview-validation','version-release-and-rollback'],botId:null,bindingStatus:'unbound',executionEnabled:false},
    access:{teamMembershipRequired:true,canConfigure:reviewer,workspacePermissions:'existing-host-authority',backendPermissions:'server-authorized-actions'},
    updatedAt:config?.updatedAt||null}};
}
module.exports={normalizeConsole,consoleView,consoleId};
