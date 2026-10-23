'use strict';
const {isWorkKind}=require('./protocol.cjs');
// Conservative offline indexing, not a capability/employee performance evaluator.
const VOCABULARY=[
  {tag:'需求分析',terms:['需求','requirements','scope']},
  {tag:'资料研究',terms:['资料来源','引用','research','citation','来源']},
  {tag:'软件开发',terms:['代码','编程','javascript','python','typescript']},
  {tag:'测试验收',terms:['测试','验收','test','validation']},
  {tag:'方案写作',terms:['方案','文档','写作','proposal','document']}
];
function suggestProfile(records){
  const observed=[],evidence=[];
  for(const skill of VOCABULARY){
    const matches=[];
    for(const record of records){
      const message=record.messages.find(m=>skill.terms.some(term=>m.text.toLowerCase().includes(term.toLowerCase())));
      if(message){const lower=message.text.toLowerCase(),position=Math.min(...skill.terms.map(term=>lower.indexOf(term.toLowerCase())).filter(index=>index>=0)),start=Math.max(0,position-60);matches.push({recordId:record.id,messageId:message.id,quote:message.text.slice(start,start+160),kind:record.kind});}
    }
    if(matches.length){
      observed.push({tag:skill.tag,evidenceLevel:'mentioned-not-verified',sourceCount:matches.length,sourceKinds:[...new Set(matches.map(match=>match.kind))].sort()});
      // Keep one exact excerpt from each available source category, rather than losing reports behind chats.
      for(const work of [false,true]){const first=matches.find(match=>isWorkKind(match.kind)===work);if(first&&!evidence.some(e=>e.recordId===first.recordId&&e.messageId===first.messageId))evidence.push({recordId:first.recordId,messageId:first.messageId,quote:first.quote});}
    }
  }
  const workRecords=records.filter(record=>isWorkKind(record.kind)).length;
  return {method:'offline-keyword-evidence-v2',modelUsed:false,sourceSummary:{agentRecords:records.length-workRecords,workRecords,total:records.length},observed,
    proposal:observed.length?{kind:'work-profile',payload:{title:'待本人确认的工作技能线索',summary:'所选工作资料中出现：'+observed.map(s=>s.tag).join('、')+'。仅表示资料提及，不证明熟练度、成功交付或绩效。',tags:observed.map(s=>s.tag),steps:['本人核对来源与技能线索','补充已完成案例与验收证据','由业务负责人确定可复用范围'],output:'待确认的工作技能线索及来源',validation:'本人确认；能力等级和可执行技能另需实际测试'},evidence}:null};
}
module.exports={suggestProfile};
