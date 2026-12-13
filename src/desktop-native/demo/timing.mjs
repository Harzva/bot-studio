// Host-owned validation of approved steps and actual capture timing.
const ensure=(ok,message)=>{if(!ok)throw new TypeError(message);};
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const exact=(x,allowed)=>{ensure(object(x),'Expected object');ensure(Object.keys(x).every(k=>allowed.includes(k)),'Unknown field');};
const text=(x,max=4000)=>typeof x==='string'&&x.trim()&&x.length<=max&&!/[\x00-\x1f\x7f]/.test(x);
export function validateSegments(segments) {
  ensure(Array.isArray(segments)&&segments.length>=1&&segments.length<=30,'Expected 1–30 segments');
  let previous=0;const ids=new Set();
  return segments.map(s=>{
    exact(s,['id','text','startMs','endMs']);
    ensure(text(s.id,128)&&!ids.has(s.id),'Invalid or duplicate segment id');ids.add(s.id);
    ensure(text(s.text)&&!s.text.includes('[[')&&!s.text.includes(']]')&&!s.text.includes('-->'),'Narration must be plain single-line text');
    ensure(Number.isInteger(s.startMs)&&Number.isInteger(s.endMs)&&s.startMs>=previous&&s.endMs>s.startMs&&s.endMs<=180000,'Invalid, overlapping or unordered segment time');
    previous=s.endMs;return {...s};
  });
}
// Uses actual verified windows, never inferred pauses or synthetic timings.
export function segmentsFromDirector(state) {
  ensure(state?.schemaVersion===1&&state.status==='completed'&&state.capture?.status==='stopped','Director run/capture must be completed/stopped');
  ensure(state.capture.publishable!==false&&(!state.capture.mediaState||state.capture.mediaState==='complete'),'Partial or unusable capture cannot be narrated as a completed demo');
  ensure(Number.isFinite(state.capture.readyAt)&&Array.isArray(state.timeline),'Missing capture clock or timeline');
  ensure(object(state.binding)&&text(state.binding.planId,128)&&text(state.binding.planHash,128),'Missing director binding');
  const segments=state.timeline.map(s=>{
    ensure(s.status==='verified'&&Number.isFinite(s.startedAt)&&Number.isFinite(s.verifiedAt),'Unverified director step');
    const completedAt=s.completedAt??s.verifiedAt;
    ensure(Number.isFinite(completedAt)&&completedAt>=s.verifiedAt,'Invalid director completion timestamp');
    return {id:s.stepId,text:s.narration,startMs:Math.ceil(s.startedAt-state.capture.readyAt),endMs:Math.floor(completedAt-state.capture.readyAt)};
  });
  return {segments:validateSegments(segments),binding:structuredClone(state.binding)};
}
