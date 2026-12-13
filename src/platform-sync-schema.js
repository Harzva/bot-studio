'use strict';
const KINDS=Object.freeze(['setting','bot','chat','message','task']);
const invalid=()=>{throw Object.assign(new Error('Invalid portable account record'),{code:'SYNC_INVALID_RECORD'});};
const plain=v=>v&&Object.getPrototypeOf(v)===Object.prototype;
const id=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(v);
function keys(p,required,optional=[]){if(!plain(p)||required.some(k=>!Object.hasOwn(p,k))||Reflect.ownKeys(p).some(k=>typeof k!=='string'||![...required,...optional].includes(k)||!Object.hasOwn(Object.getOwnPropertyDescriptor(p,k),'value')))invalid();}
function text(v,max=400){if(typeof v!=='string'||v.length>max||v.includes('\0'))invalid();}
function time(v){if(!Number.isSafeInteger(v)||v<0)invalid();}
const PREFERENCES=Object.freeze({theme:v=>['system','light','dark'].includes(v),language:v=>['system','zh-CN','en'].includes(v),chatFontSize:v=>[13,14,15,16,18,20].includes(v)});
function validateRecordId(kind,entityId){if(!KINDS.includes(kind)||!id(entityId)||(kind==='setting'&&!Object.hasOwn(PREFERENCES,entityId)))invalid();return true;}
function validateRecord(kind,entityId,payload){
 validateRecordId(kind,entityId);const p=payload;
 if(kind==='setting'){keys(p,['key','value']);if(!Object.hasOwn(PREFERENCES,p.key)||!PREFERENCES[p.key](p.value)||entityId!==p.key)invalid();}
 if(kind==='bot'){keys(p,['name'],['description','persona','avatarId']);text(p.name,120);for(const k of ['description','persona'])if(p[k]!==undefined)text(p[k],10000);if(p.avatarId!==undefined)text(p.avatarId,120);}
 if(kind==='chat'){keys(p,['title','createdAt'],['botId']);text(p.title,200);time(p.createdAt);if(p.botId!==undefined&&!id(p.botId))invalid();}
 if(kind==='message'){keys(p,['chatId','role','text','createdAt']);if(!id(p.chatId)||!['user','assistant'].includes(p.role))invalid();text(p.text,48000);time(p.createdAt);}
 if(kind==='task'){keys(p,['title','status','createdAt','updatedAt'],['summary','botId','hostLabel']);text(p.title,300);if(!['queued','running','waiting','completed','failed','canceled','interrupted','unknown'].includes(p.status))invalid();time(p.createdAt);time(p.updatedAt);if(p.summary!==undefined)text(p.summary,16000);if(p.botId!==undefined&&!id(p.botId))invalid();if(p.hostLabel!==undefined)text(p.hostLabel,120);}
 return true;
}
module.exports={KINDS,PREFERENCES,validateRecord,validateRecordId};
