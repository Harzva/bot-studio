'use strict';
// Compare deterministic audit evidence; pixel hashes are evidence, not a visual verdict.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const [before,after,output]=process.argv.slice(2).map(value=>path.resolve(value));
if(!before||!after||!output)throw Error('Usage: node test/semantic-settings-compare.cjs BEFORE AFTER OUTPUT.json');
const states=['global-general','global-model','global-apps','global-data','bot-basic','bot-expanded'];
const results=states.map(state=>{
  const read=dir=>JSON.parse(fs.readFileSync(path.join(dir,state+'.controls.json'),'utf8'));
  const old=read(before),next=read(after),byId=new Map(next.filter(c=>c.id).map(c=>[c.id,c]));
  const differences=[];
  for(const control of old.filter(c=>c.id)){
    const actual=byId.get(control.id);
    if(!actual){differences.push({id:control.id,missing:true});continue;}
    const delta=Object.fromEntries(['x','y','width','height'].map(key=>[key,actual.geometry[key]-control.geometry[key]]));
    if(Object.values(delta).some(value=>Math.abs(value)>1))differences.push({id:control.id,delta,before:control.geometry,after:actual.geometry});
  }
  const hash=dir=>crypto.createHash('sha256').update(fs.readFileSync(path.join(dir,state+'.png'))).digest('hex');
  return {state,comparedNamedControls:old.filter(c=>c.id).length,geometryWithinOnePixel:!differences.length,differences,screenshotsByteIdentical:hash(before)===hash(after)};
});
const report={before,after,scope:'ID-bearing renderer controls in six identical pre-interaction states; geometry tolerance 1 CSS pixel. Screenshot byte hash is not visual acceptance.',results};
fs.writeFileSync(output,JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report,null,2));
process.exitCode=results.every(state=>state.geometryWithinOnePixel)?0:1;
