'use strict';

// Compare each freshly rebuilt mark to a stable reference at its exact
// coordinates. An image can be complete in the DOM and blank in the compositor.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {chromium} = require('playwright-core');

const out = process.env.OPENBOT_UI_EVIDENCE;
assert(out && path.isAbsolute(out), 'Use a dedicated absolute evidence directory');
fs.mkdirSync(out, {recursive:true, mode:0o700});
const root = path.resolve(__dirname,'../renderer');
const source = pathToFileURL(root+path.sep).href.replace(/"/g,'%22');
const pageFile = path.join(out,'brand-comparison.html');
fs.writeFileSync(pageFile, `<!doctype html><meta charset="utf-8">
<base href="${source}">
<link rel="stylesheet" href="openbot-agent-brand.css">
<script src="openbot-agent-brand.js"></script>
<style>
  * { box-sizing:border-box; }
  body { margin:0; background:rgb(227,231,237); }
  html[data-theme=dark] body { background:rgb(44,48,54); }
  section { display:grid; grid-template-columns:repeat(11,36px); grid-auto-rows:36px; place-items:center; }
</style>
<section id="steady"></section><section id="live"></section>`, {mode:0o600});

async function exercise(browser,theme) {
  const context = await browser.newContext({colorScheme:theme,deviceScaleFactor:1,viewport:{width:396,height:252}});
  const page = await context.newPage();
  const issues = [];
  page.on('pageerror', e=>issues.push(e.message));
  page.on('request', r=>{ if (!r.url().startsWith('file:')) issues.push('non-local asset'); });
  try {
    await page.goto(pathToFileURL(pageFile).href);
    const refs = await page.evaluate(async theme=>{
      const api = window.OpenBotAgentBrand;
      document.documentElement.dataset.theme = theme;
      const clients = ['chatbox','cherry-studio','feishu','weixin','clawbot','wechat-kf','telegram','mcp','studio'];
      const ids = [...api.brands,'generic',...clients];
      const steady = document.getElementById('steady'), live = document.getElementById('live');
      function draw(section) {
        section.replaceChildren(...ids.map(id=>clients.includes(id)
          ? api.createClientMark(document,id,{size:24}) : api.createLogo(document,id,{size:24})));
      }
      draw(steady);
      draw(live);
      await Promise.all([...document.images].map(i=>i.decode()));
      const info = [...steady.children].map((el,i)=>{
        const r=el.getBoundingClientRect(), other=live.children[i].getBoundingClientRect();
        if (el.dataset.brand!==ids[i] || r.width!==24 || r.height!==24 || other.x!==r.x ||
            other.width!==r.width || other.height!==r.height || other.bottom>innerHeight)
          throw Error('Unexpected mark or geometry '+ids[i]+' '+JSON.stringify([r,other]));
        return {id:ids[i], x:r.x, y:r.y, live:other.y};
      });
      const inverted = new Set(theme === 'dark'
        ? ['openai','grok','opencode','cursor-agent','goose','cline','hermes'] : []);
      const paint = [...steady.children].map((el,i)=>({id:ids[i],filter:getComputedStyle(el.querySelector('img')).filter}));
      const unexpectedPaint = paint.filter(entry=>entry.filter!==(inverted.has(entry.id)?'invert(1)':'none'));
      if (unexpectedPaint.length) throw Error('Theme-specific brand paint mismatch '+JSON.stringify(unexpectedPaint));
      window.redrawn = 0;
      const animate=()=>{
        draw(live);
        window.redrawn++;
        window.frame = requestAnimationFrame(animate);
      };
      window.startRedraw=()=>{ window.frame=requestAnimationFrame(animate); };
      return info;
    },theme);
    // The same vector can rasterize differently at another position, even
    // with integral coordinates. Preserve the first fully loaded frame.
    const baseline=await page.screenshot();
    fs.writeFileSync(path.join(out,theme+'-reference.png'),baseline);
    await page.evaluate(async data=>{
      const image=await createImageBitmap(new Blob([Uint8Array.from(atob(data),c=>c.charCodeAt(0))],{type:'image/png'}));
      const canvas=document.createElement('canvas');
      canvas.width=image.width; canvas.height=image.height;
      window.reference=canvas.getContext('2d',{willReadFrequently:true});
      window.reference.drawImage(image,0,0);
      image.close();
      window.startRedraw();
    },baseline.toString('base64'));
    const frames=[];
    for (let i=0;i<12;i++) {
      const revision = await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>resolve(window.redrawn))));
      assert(revision>0 && (!frames.length || revision>frames.at(-1).revision),'must rebuild between captures');
      // Do not pause redraws, wait for individual images, or retry a failed frame.
      const shot = await page.screenshot();
      const file = theme+'-'+String(i+1).padStart(2,'0')+'.png';
      fs.writeFileSync(path.join(out,file),shot);
      const result = await page.evaluate(async ({data,refs})=>{
        const png=await createImageBitmap(new Blob([Uint8Array.from(atob(data),c=>c.charCodeAt(0))],{type:'image/png'}));
        const canvas=document.createElement('canvas');
        canvas.width=png.width; canvas.height=png.height;
        const ctx=canvas.getContext('2d',{willReadFrequently:true});
        ctx.drawImage(png,0,0); png.close();
        const bg=ctx.getImageData(0,0,1,1).data;
        return refs.map(({id,x,y,live})=>{
          const a=window.reference.getImageData(x,live,24,24).data, b=ctx.getImageData(x,live,24,24).data;
          const fixed=ctx.getImageData(x,y,24,24).data;
          let foreground=0, stable=0, diff=0;
          for(let j=0;j<a.length;j+=4) {
            if (Math.max(...[0,1,2].map(c=>Math.abs(a[j+c]-bg[c])))>12) foreground++;
            if (Math.max(...[0,1,2].map(c=>Math.abs(fixed[j+c]-bg[c])))>12) stable++;
            if (Math.max(...[0,1,2].map(c=>Math.abs(a[j+c]-b[j+c])))>2) diff++;
          }
          return {id,foreground,stable,diff};
        });
      },{data:shot.toString('base64'),refs});
      const failed=result.filter(m=>m.foreground<5 || m.stable<5 || m.diff>0);
      frames.push({revision,file,result});
      fs.writeFileSync(path.join(out,theme+'.json'),JSON.stringify(frames,null,2));
      assert.deepEqual(failed,[],theme+' frame '+i+' '+JSON.stringify(failed));
    }
    await page.evaluate(()=>cancelAnimationFrame(window.frame));
    assert.deepEqual(issues,[]);
    console.log('PASS',theme,refs.length,'local marks matched in all',frames.length,'consecutive captures');
  } finally { await context.close(); }
}

async function exerciseDarkAlias(browser,mode) {
  const context=await browser.newContext({colorScheme:'dark',deviceScaleFactor:1,viewport:{width:396,height:252}});
  const page=await context.newPage();
  const issues=[];
  page.on('pageerror',e=>issues.push(e.message));
  page.on('request',r=>{if(!r.url().startsWith('file:'))issues.push('non-local asset');});
  try {
    await page.goto(pathToFileURL(pageFile).href);
    const results=await page.evaluate(async mode=>{
      const api=window.OpenBotAgentBrand;
      document.documentElement.removeAttribute('data-theme');
      if(mode==='body-dark')document.body.classList.add('dark');
      const ids=[...api.brands,'generic'];
      const steady=document.getElementById('steady');
      steady.replaceChildren(...ids.map(id=>api.createLogo(document,id,{size:24})));
      await Promise.all([...document.images].map(i=>i.decode()));
      return [...steady.children].map((el,i)=>({id:ids[i],filter:getComputedStyle(el.querySelector('img')).filter,loaded:el.querySelector('img').naturalWidth>0}));
    },mode);
    const inverted=new Set(['openai','grok','opencode','cursor-agent','goose','cline','hermes']);
    const failed=results.filter(entry=>entry.filter!==(inverted.has(entry.id)?'invert(1)':'none')||!entry.loaded);
    assert.deepEqual(failed,[],mode+' dark alias must invert monochrome assets only');
    await page.screenshot({path:path.join(out,mode+'-theme-reference.png')});
    assert.deepEqual(issues,[]);
    console.log('PASS',mode,'dark theme resolves',results.length,'brand marks with color preserved');
  } finally { await context.close(); }
}

(async()=>{
  const browser=await chromium.launch({executablePath:process.env.OPENBOT_TEST_CHROMIUM,
    args:['--disable-background-networking','--no-first-run']});
  try {
    await exercise(browser,'light');
    await exercise(browser,'dark');
    await exerciseDarkAlias(browser,'system-dark');
    await exerciseDarkAlias(browser,'body-dark');
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
