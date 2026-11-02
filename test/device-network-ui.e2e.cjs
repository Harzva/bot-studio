'use strict';
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
async function main(){
  const output=process.env.OPENBOT_UI_EVIDENCE;if(!output||!path.isAbsolute(output))throw Error('Set an owned evidence directory');
  fs.mkdirSync(output,{recursive:true});
  const root=path.resolve(__dirname,'..'),head=fs.readFileSync(path.join(root,'renderer/index.html'),'utf8').split('</head>')[0];
  const css=[...head.matchAll(/<link\b[^>]*href="([^"?]+\.css)"[^>]*>|<style[^>]*>([\s\S]*?)<\/style>/g)].map(m=>m[2]||fs.readFileSync(path.join(root,'renderer',m[1]),'utf8')).join('\n');
  const browser=await chromium.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
  const checks=[],errors=[];
  try{for(const theme of ['light','dark'])for(const width of [980,1440])for(const language of ['zh','en']){
    const variant=[theme,width,language].join('-'),en=language==='en';
    const page=await browser.newPage({viewport:{width,height:820},colorScheme:theme});page.on('pageerror',e=>errors.push(String(e)));
    await page.route('**/*',route=>route.abort());
    await page.setContent('<html lang="zh-CN"><head><style>'+css+'</style><style>body{font-family:system-ui;margin:0} :root{--bg:#fff;--bg-panel:#fafafa;--text:#222;--text-2:#555;--text-3:#777;--border:#ddd;--accent:#0866d5;--mac-control:#fff;--bg-hover:#eee;--mac-scrim:#0004}@media(prefers-color-scheme:dark){:root{--bg:#171a20;--bg-panel:#1d2128;--text:#eee;--text-2:#ccc;--text-3:#aaa;--border:#444;--accent:#78a5ff;--mac-control:#20252d;--bg-hover:#333}} </style></head><body></body></html>');
    await page.evaluate(language=>{
      window.OpenBotI18n={t:(zh,en)=>language==='en'?en:zh};
      window.fixture={calls:[],status:{ok:true,configured:true,signedIn:true,identityURL:'https://identity.example',nodeURL:'https://hub.example',user:{id:'owner',name:'Owner',email:'owner@example.com'},network:{available:true,localDeviceId:'local-device',devices:[{id:'local-device',name:'Mac',platform:'darwin',online:true,executor:false},{id:'nas-device',name:'NAS <script>alert(1)</script>',platform:'linux',online:true,executor:true},{id:'cloud-device',name:'Aliyun',platform:'linux',online:false,executor:true}]}}};
      window.bridge={humanTeam:async(action,input)=>{
        fixture.calls.push({action,input});
        if(action==='status')return structuredClone(fixture.status);
        if(action==='state')return {account:fixture.status.user,teams:[],members:[],rooms:[],departments:[],transfers:[]};
        if(action==='authCapabilities')return {ok:true,passwordLogin:false,emailLogin:true,emailBinding:false};
        if(action==='ssoProviders')return {ok:true,providers:[]};
        if(action==='networkRevoke'){fixture.status.network.devices.find(d=>d.id===input.deviceId).revoked=true;return {ok:true};}
        return {ok:true};
      }};
    },language);
    await page.addScriptTag({path:path.join(__dirname,'../renderer/openbot-human-team.js')});
    await page.evaluate(()=>{OpenBotHumanTeam.init({bridge});OpenBotHumanTeam.open();});
    await page.locator('.ht-account-menu > summary').click();
    await page.getByRole('button',{name:en?'My devices (3)':'我的设备 (3)',exact:true}).click();
    await page.getByText(en?'3 devices, 2 online':'共 3 台，2 台在线',{exact:true}).waitFor();
    assert.equal(await page.locator('[data-account-panel="devices"] li').count(),3);
    assert.equal(await page.locator('[data-account-panel="devices"] script').count(),0);
    await page.screenshot({path:path.join(output,'devices-'+variant+'.png')});
    assert.equal(await page.locator('[data-focus-key="account-back"]').evaluate(e=>e===document.activeElement),true);
    assert.equal(await page.locator('[data-account-panel="devices"]').evaluate(e=>e.scrollWidth<=e.clientWidth),true);
    await page.getByRole('button',{name:en?'Connect and import bots':'连接并导入 BOT',exact:true}).click();
    await page.waitForFunction(()=>fixture.calls.some(c=>c.action==='networkConnect'&&c.input.deviceId==='nas-device'));
    await page.locator('[data-action="revoke-device"][data-device-id="nas-device"]').click();
    assert.equal(await page.evaluate(()=>fixture.calls.filter(c=>c.action==='networkRevoke').length),0);
    await page.getByRole('button',{name:en?'Confirm revoking this device':'确认撤销此设备连接',exact:true}).click();
    await page.getByText(en?'2 devices, 1 online':'共 2 台，1 台在线',{exact:true}).waitFor();
    await page.evaluate(()=>{fixture.status.network={available:false,error:'HT_NETWORK_UNAVAILABLE'};});
    await page.getByRole('button',{name:en?'Refresh devices':'刷新设备',exact:true}).click();
    await page.getByText(en?'Device service is unavailable. Check that the team service has been upgraded.':'设备服务暂不可用，请检查团队服务是否已升级。',{exact:true}).waitFor();
    await page.keyboard.press('Escape');assert.equal(await page.locator('#human-team-dialog').getAttribute('aria-hidden'),'true');
    checks.push(variant+': count, online/offline, escaped name, focus/no overflow, connect, revoke, unavailable, Escape');await page.close();
  }
  assert.deepEqual(errors,[]);fs.writeFileSync(path.join(output,'result.json'),JSON.stringify({ok:true,checks,errors,kind:'source renderer with controlled bridge; not installed App'},null,2));console.log(JSON.stringify({ok:true,checks}));
  }finally{await browser.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
