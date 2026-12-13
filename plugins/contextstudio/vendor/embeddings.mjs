import {sha,str} from './context-protocol.mjs';

export function vector(raw){
 if(!Array.isArray(raw)||raw.length<2||raw.length>4096||raw.some(x=>typeof x!=='number'||!Number.isFinite(x)))throw Error('Invalid embedding vector');
 const norm=Math.hypot(...raw);if(!Number.isFinite(norm)||norm<=0)throw Error('Invalid embedding norm');
 return raw.map(x=>x/norm);
}
export function cosine(a,b){if(a.length!==b.length)return null;let sum=0;for(let i=0;i<a.length;i++)sum+=a[i]*b[i];return sum;}
export function createLocalEmbedder({url,model}){
 const u=new URL(url);
 if(u.protocol!=='http:'||!['127.0.0.1','[::1]'].includes(u.hostname)||!u.port||u.username||u.password||u.pathname!=='/v1/embeddings'||u.search||u.hash)throw Error('Embedding endpoint must be an explicitly configured loopback HTTP /v1/embeddings URL');
 model=str(model,200,'embedding model');
 return {
  key:sha([u.href,model]),model,
  async embed(inputs){
   if(!Array.isArray(inputs)||!inputs.length||inputs.length>16||inputs.some(t=>typeof t!=='string'||t.length>16000))throw Error('Invalid embedding request');
   const res=await fetch(u,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify({model,input:inputs}),signal:AbortSignal.timeout(30000)});
   if(!res.ok)throw Error('Local embedding service returned HTTP '+res.status);
   const reader=res.body.getReader();let n=0;const chunks=[];
   try{for(;;){const {done,value}=await reader.read();if(done)break;n+=value.length;if(n>4*1024*1024)throw Error('Embedding response exceeds limit');chunks.push(value);}}finally{await reader.cancel().catch(()=>{});}
   const data=JSON.parse(Buffer.concat(chunks).toString('utf8')).data;
   if(!Array.isArray(data)||data.length!==inputs.length)throw Error('Invalid embedding response count');
   const out=Array(inputs.length);
   for(const item of data){if(!Number.isSafeInteger(item.index)||item.index<0||item.index>=out.length||out[item.index])throw Error('Invalid embedding response index');out[item.index]=vector(item.embedding);}
   if(out.some(x=>!x||x.length!==out[0].length))throw Error('Inconsistent embedding dimensions');
   return out;
  }
 };
}
