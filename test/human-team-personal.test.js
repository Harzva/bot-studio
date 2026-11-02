const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require('node:path').join(__dirname, '../renderer/openbot-human-team.js'), 'utf8');

function extract(name, nextName) {
  const start = source.indexOf('  function ' + name + '(');
  const end = source.indexOf('  function ' + nextName + '(', start + 1);
  assert.notEqual(start, -1, 'missing function ' + name);
  assert.notEqual(end, -1, 'missing function boundary after ' + name);
  return source.slice(start, end);
}

function lifecycleFixture() {
  const context = {
    Promise,
    setInterval: () => 1,
    clearInterval: () => {},
    callQueue: [],
    root: {
      document: { activeElement: null },
      clearTimeout: () => {},
      setTimeout: (callback) => callback(),
      OpenBotCompanyData: { mount: () => {} }
    }
  };
  vm.createContext(context);
  vm.runInContext(`
    var initialized=true, open=false, lifeEpoch=1, statusEpoch=0, stateEpoch=0, messageEpoch=0;
    var catalogEpoch=0, catalogLoading=false, actionBusy=false, stateLoading=false, messageLoading=false;
    var personalMode=true, accountPanel='', authMode='employee', model={status:null,state:null,messages:null};
    var dom={overlay:{hidden:true,setAttribute:function(){}},close:{focus:function(){}}};
    var focusBefore=null, pollTimer=null, pushRefreshTimer=null, activePane='team', selectedRoomId='', composing=false;
    function live(ticket){return open && ticket===lifeEpoch;}
    function setBusy(value){actionBusy=!!value;}
    function setStatus(){}
    function render(){}
    function resetSSOProviders(){}
    function cancelSSOFlow(){return Promise.resolve();}
    function refreshAll(){return Promise.resolve(null);}
    function refreshState(){return Promise.resolve(null);}
    function refreshMessages(){return Promise.resolve(null);}
    function poll(){}
    function call(){var item=callQueue.shift();if(!item)throw new Error('No queued action');return item.promise;}
    ${extract('mutate', 'sendCode')}
    ${extract('openDialog', 'closeDialog')}
    ${extract('closeDialog', 'init')}
    this.api={
      mutate:mutate,openDialog:openDialog,closeDialog:closeDialog,
      enqueue:function(item){callQueue.push(item);},
      isBusy:function(){return actionBusy;},
      isOpen:function(){return open;},
      epoch:function(){return lifeEpoch;}
    };
  `, context);
  return context.api;
}

test('personal mode opens on devices and refresh avoids team state and SSO collections', async () => {
  const personalContext = {};
  vm.runInNewContext(`
    var personalMode=true, accountPanel='', stateReads=0, messageReads=0, renderCount=0;
    var open=true, lifeEpoch=7, model={status:{signedIn:true,user:{id:'account-1'}},state:{teams:[{id:'legacy-team'}]}};
    function live(ticket){return open && ticket===lifeEpoch;}
    function refreshStatus(){return Promise.resolve(model.status);}
    function refreshState(){stateReads++;return Promise.resolve(null);}
    function refreshMessages(){messageReads++;return Promise.resolve(null);}
    function render(){renderCount++;}
    function setStatus(){}
    function safeError(){return '';}
    ${extract('refreshAll', 'poll')}
    ${extract('renderMain', 'renderTeamApp')}
    function connectionMarkup(){return 'service-settings|';}
    function renderAccountPanel(){return '<devices-page>';}
    function renderTeamApp(){throw new Error('personal mode must not render a team');}
    this.api={
      refresh:function(){return refreshAll(7,true);},
      render:function(){return renderMain();},
      panel:function(){return accountPanel;},
      reads:function(){return [stateReads,messageReads];},
      renders:function(){return renderCount;}
    };
  `, personalContext);
  const personalMode = personalContext.api;
  const status = await personalMode.refresh();
  assert.equal(status.signedIn, true);
  assert.equal(personalMode.panel(), 'devices');
  assert.equal(Array.from(personalMode.reads()).join(','), '0,0');
  assert.ok(personalMode.renders() > 0);
  assert.equal(personalMode.render(), 'service-settings|<devices-page>');
});

test('closing and reopening clears old busy state without letting a late action clear a newer one', async () => {
  const api = lifecycleFixture();
  const deferred = () => {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
  };

  api.openDialog();
  const oldAction = deferred();
  api.enqueue(oldAction);
  const oldRun = api.mutate('networkConnect', { deviceId: 'nas' }, 'connected');
  assert.equal(api.isBusy(), true);

  api.closeDialog();
  assert.equal(api.isBusy(), false);
  const closedEpoch = api.epoch();
  api.openDialog();
  assert.ok(api.epoch() > closedEpoch);
  assert.equal(api.isBusy(), false);

  const newAction = deferred();
  api.enqueue(newAction);
  const newRun = api.mutate('networkConnect', { deviceId: 'nas' }, 'connected');
  assert.equal(api.isBusy(), true, 'a new action can start after reopening');

  oldAction.resolve({ ok: true });
  await oldRun;
  assert.equal(api.isBusy(), true, 'the stale completion must not clear the newer action busy state');

  newAction.resolve({ ok: true });
  await newRun;
  assert.equal(api.isBusy(), false);
});

test('personal network errors use account and Bot readiness wording', () => {
  const errorContext = {};
  vm.runInNewContext(`
    var personalMode=true;
    function tr(zh){return zh;}
    ${extract('safeError', 'call')}
    this.format=function(code){return safeError({code:code});};
  `, errorContext);
  const errors = errorContext.format;
  assert.equal(errors('HT_NETWORK_NO_READY_BOTS'), '设备已连接，但还没有可以执行任务的 BOT；请先在目标设备配置模型。');
  assert.equal(errors('HT_SSO_CANCELLED'), '本次账号操作已取消，请重试。');
  assert.match(errors('HT_TEMPORARY_PASSWORD_EXPIRED'), /OpenBot/);
  assert.doesNotMatch(errors('HT_TEMPORARY_PASSWORD_EXPIRED'), /团队管理员/);
});

test('personal login only shows available methods and one password submit action', () => {
  const context = {};
  vm.runInNewContext(`
    var personalMode=true, authMode='employee';
    var authCapabilities={passwordLogin:true,emailLogin:false};
    var authCapabilitiesError='', authCapabilitiesLoading=false;
    var model={status:{configured:true}};
    function tr(zh){return zh;}
    function esc(value){return String(value).replace(/[&<>"']/g,'');}
    function inputValue(){return '';}
    function emailAuthForm(){return '<email-form>';}
    function ssoMarkup(){return '<company-sign-in>';}
    ${extract('authModeMarkup', 'employeeAuthForm')}
    ${extract('employeeAuthForm', 'emailAuthForm')}
    ${extract('authMarkup', 'accountPanelHeading')}
    this.api={render:authMarkup,setEmail:function(value){authCapabilities.emailLogin=value;}};
  `, context);
  const markup = context.api.render();
  assert.match(markup, /name="password"[^>]+minlength="8"/);
  assert.equal((markup.match(/data-submit/g) || []).length, 1);
  assert.doesNotMatch(markup, /ht-auth-mode|disabled/);
  assert.doesNotMatch(markup, /使用 OpenBot 账号和密码登录/);
  context.api.setEmail(true);
  const twoMethods = context.api.render();
  assert.match(twoMethods, /账号和密码/);
  assert.match(twoMethods, /邮箱验证码/);
  assert.doesNotMatch(twoMethods, /disabled/);
});
