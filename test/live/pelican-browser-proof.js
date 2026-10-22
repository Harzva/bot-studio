'use strict';
const fs=require('fs'),path=require('path');
const { chromium }=require('playwright-core');

async function pelicanBrowserProof({url,evidence,label}) {
  fs.mkdirSync(evidence,{recursive:true});
  const report={label,checks:[],errors:[],screenshots:[],ok:false};
  const browser=await chromium.launch({headless:true,executablePath:process.env.OPENBOT_CHROME||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
  const check=async(name,fn)=>{try{const detail=await fn();report.checks.push({name,ok:true,detail});}catch(e){report.checks.push({name,ok:false,error:e.message.slice(0,500)});}};
  const context=await browser.newContext({viewport:{width:1200,height:900}});
  const page=await context.newPage();
  page.on('pageerror',e=>report.errors.push(e.message));
  const transforms=()=>page.evaluate(()=>Object.fromEntries(['rear-wheel','front-wheel','crank','ground'].map(id=>{
    const node=document.querySelector('[data-testid="'+id+'"]');return[id,node?getComputedStyle(node).transform:null];})));
  try{
    await page.goto(url,{waitUntil:'networkidle',timeout:15000});
    await check('SVG语义结构与鹈鹕/车轮/脚踏/地面标记存在',async()=>{
      for(const id of ['pelican','rear-wheel','front-wheel','crank','ground','pause'])if(await page.locator('[data-testid="'+id+'"]').count()!==1)throw Error('缺少唯一标记 '+id);
      if(!(await page.locator('svg').count()))throw Error('没有SVG');
      return await page.title();
    });
    for(let i=0;i<3;i++){
      if(i)await page.waitForTimeout(350);
      const file=path.join(evidence,label+'-desktop-'+i+'.png');await page.screenshot({path:file,fullPage:true});report.screenshots.push(file);
    }
    await check('两个车轮、脚踏与地面实际运动',async()=>{
      const before=await transforms();await page.waitForTimeout(300);const after=await transforms();
      for(const id of Object.keys(before))if(!before[id]||before[id]===after[id])throw Error(id+'的computed transform没有变化');
      return{before,after};
    });
    await check('空格键暂停与继续，暂停后视觉变换稳定',async()=>{
      const button=page.locator('[data-testid="pause"]');await button.focus();await page.keyboard.press('Space');await page.waitForTimeout(100);
      const before=await transforms();await page.waitForTimeout(350);const after=await transforms();
      if(JSON.stringify(before)!==JSON.stringify(after))throw Error('暂停后仍然运动');
      await page.keyboard.press('Space');await page.waitForTimeout(250);const resumed=await transforms();
      if(JSON.stringify(resumed)===JSON.stringify(after))throw Error('继续后没有恢复运动');return{before,after,resumed};
    });
    await check('手机宽度不横向溢出、主图可见',async()=>{
      await page.setViewportSize({width:390,height:844});await page.waitForTimeout(100);
      const dimensions=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,width:innerWidth,svg:document.querySelector('svg')?.getBoundingClientRect().toJSON()}));
      if(dimensions.scroll>dimensions.width+1||!dimensions.svg||dimensions.svg.width<100)throw Error(JSON.stringify(dimensions));
      const file=path.join(evidence,label+'-mobile.png');await page.screenshot({path:file,fullPage:true});report.screenshots.push(file);return dimensions;
    });
    await check('减少动态效果时默认静止',async()=>{
      const reduce=await browser.newContext({viewport:{width:1200,height:900},reducedMotion:'reduce'});const tab=await reduce.newPage();
      try{await tab.goto(url,{waitUntil:'networkidle'});const states=()=>tab.evaluate(()=>({
        animations:Array.from(document.getAnimations()).map(a=>({state:a.playState,time:a.currentTime})),
        transforms:Object.fromEntries(['rear-wheel','front-wheel','crank','ground'].map(id=>{
          const node=document.querySelector('[data-testid="'+id+'"]');return[id,node?getComputedStyle(node).transform:null];}))
      }));
      const before=await states();await tab.waitForTimeout(300);const after=await states();
      if(before.animations.some((a,i)=>a.state==='running'&&a.time!==after.animations[i]?.time)||
        Object.values(before.transforms).some(value=>!value)||JSON.stringify(before.transforms)!==JSON.stringify(after.transforms))throw Error('reduce模式仍默认运行动画');
      return{before,after};}finally{await reduce.close();}
    });
  }catch(e){report.errors.push(e.message);}
  finally{await browser.close();}
  report.ok=report.checks.length===5&&report.checks.every(x=>x.ok)&&!report.errors.length;
  fs.writeFileSync(path.join(evidence,label+'-browser.json'),JSON.stringify(report,null,2));
  return report;
}
module.exports={pelicanBrowserProof};
