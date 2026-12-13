'use strict';
// Only the identity/model network boundary is synthetic. Login, IPC, account
// projection, callback server, secure storage and Bot execution are real code.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { app, BrowserWindow, shell, dialog, session } = require('electron');
const root = path.resolve(__dirname, '../..');
const run = fs.realpathSync(process.env.OPENBOT_LOGIN_TEST);
assert.equal(path.dirname(run), fs.realpathSync(process.env.OPENBOT_LOGIN_OUTPUT));
assert.match(path.basename(run), /^plan-window-[A-Za-z0-9]{6}$/);
assert.equal(fs.lstatSync(run).mode & 0o077, 0);
const dir = name => {
  const dest = path.join(run, name);
  assert.equal(fs.realpathSync(dest), dest);
  assert.equal(fs.lstatSync(dest).mode & 0o077, 0);
  return dest;
};
assert.equal(process.env.OPENBOT_USERDATA, dir('profile'));
assert.equal(process.env.CODEX_HOME, dir('empty-codex'));
assert.equal(process.env.OPENBOT_NO_FOREGROUND, '1');
assert.equal(process.env.OPENBOT_DISABLE_BG_DISCOVERY, '1');
const originalHome = process.env.HOME;
const home = process.env.HOME = dir('empty-home');
app.setPath('home', home);
app.setPath('appData', home);
app.setPath('userData', dir('profile'));
app.setPath('sessionData', dir('web-cache'));
app.setAppPath(root);
app.setName(require('../../package.json').productName);
app.disableHardwareAcceleration();
app.dock?.hide();
for (const flag of ['password-store','use-mock-keychain']) {
  app.commandLine.removeSwitch(flag);
  assert.equal(app.commandLine.hasSwitch(flag),false);
}
app.whenReady().then(() => {
  try {
    process.env.HOME = originalHome;
    assert(require('electron').safeStorage.isEncryptionAvailable());
  } finally { process.env.HOME = home; }
  // The session cache must live outside the user profile during the first
  // schema pass. Reading defaultSession can itself create a SQLite file.
  session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']}, (_details, done) => done({cancel:true}));
});
BrowserWindow.prototype.show = BrowserWindow.prototype.showInactive = () => {};
dialog.showOpenDialog = async () => ({canceled:true,filePaths:[]});
dialog.showMessageBox = async (w,opts) => {diagnostic((opts || w)?.message); return {response:opts?.cancelId ?? 1};};
function diagnostic(s){ fs.appendFileSync(path.join(run,'boot.log'),String(s).slice(0,350)+'\n'); }
process.on('uncaughtExceptionMonitor',err=>diagnostic(err.stack));
dialog.showErrorBox = (title,message) => { diagnostic(title); diagnostic(message); };

const keys = crypto.generateKeyPairSync('rsa', {modulusLength:2048});
const publicKey = { ...keys.publicKey.export({format:'jwk'}), kid:'offline', alg:'RS256', use:'sig' };
const issuer = 'https://auth.openai.com';
const api = 'https://api.openai.com/v1';
const signIn = issuer + '/api/accounts/authorize';
const exchange = issuer + '/api/accounts/oauth/token';
const revoke = issuer + '/api/accounts/oauth/revoke';
const jwks = issuer + '/.well-known/jwks.json';
const stats = global.__planWindow = {browser:0,exchanges:0,models:0,requests:0,revocations:0,reads:0};
let authorization;
const localFetch = global.fetch;
global.fetch = async () => { throw Error('Offline only'); };
shell.openExternal = async raw => {
  const url = new URL(raw);
  assert.equal(url.origin + url.pathname,signIn);
  assert.equal(url.searchParams.get('agent_name_hint'),'Bot Studio');
  assert.equal(url.searchParams.get('client_id'),'dynamic_agent_client');
  authorization = url.searchParams;
  stats.browser++;
};
global.__finishPlanSignIn = async decline => {
  assert(authorization);
  const callback = new URL(authorization.get('redirect_uri'));
  assert.equal(callback.protocol,'http:');
  assert.equal(callback.hostname,'127.0.0.1');
  assert.equal(callback.pathname,'/auth/callback');
  callback.searchParams.set('state', authorization.get('state'));
  if (decline) callback.searchParams.set('error','access_denied');
  else {
    callback.searchParams.set('code','offline-code');
    callback.searchParams.set('client_id','oaiapp_offline-'+stats.browser);
  }
  const result = await localFetch(callback, {redirect:'error'});
  const html = await result.text();
  assert.equal(result.status,200);
  assert.match(html,/<title>Bot Studio<\/title>/);
  assert(!html.includes(authorization.get('state')));
  return html.includes('Signed in.');
};
const json = value => new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}});
require('../../src/network').fetchNetwork = async (url, init = {}) => {
  assert.equal(init.redirect,'error');
  if (url === issuer + '/.well-known/openid-configuration') {
    return json({issuer,authorization_endpoint:signIn,token_endpoint:exchange,jwks_uri:jwks,revocation_endpoint:revoke});
  }
  if (url === jwks) return json({keys:[publicKey]});
  if (url === exchange) {
    const form = init.body;
    assert.equal(form.get('code'),'offline-code');
    assert.equal(crypto.createHash('sha256').update(form.get('code_verifier')).digest('base64url'),authorization.get('code_challenge'));
    const { SignJWT } = await import('jose');
    const now = Math.floor(Date.now()/1000);
    const idToken = await new SignJWT({sub:'local-test',iss:issuer,aud:form.get('client_id'),nonce:authorization.get('nonce'),email:'studio@example.test',iat:now,exp:now+3600})
      .setProtectedHeader({alg:'RS256',kid:'offline'}).sign(keys.privateKey);
    stats.exchanges++;
    return json({access_token:'offline-synthetic',refresh_token:'offline-refresh',id_token:idToken,token_type:'Bearer',expires_in:3600,scope:authorization.get('scope')});
  }
  if (url === api + '/models') {
    stats.models++;
    return json({models:[{slug:'local-chat',display_name:'Studio · 测试模型',visibility:'list'},{slug:'hidden',visibility:'hidden'}]});
  }
  if (url === api + '/responses') {
    assert.equal(JSON.parse(init.body).model,'local-chat');
    const output = [{type:'message',status:'completed',role:'assistant',content:[{type:'output_text',text:'本机登录测试回复 ' + (++stats.requests)}]}];
    return new Response('data: '+JSON.stringify({type:'response.completed',response:{status:'completed',model:'local-chat',output,usage:{input_tokens:10,output_tokens:1}}})+'\n\n',{headers:{'content-type':'text/event-stream'}});
  }
  if (url === revoke) { stats.revocations++; return new Response(null,{status:200}); }
  throw Error('Offline account test does not support other network requests');
};
const {ChatGPTPlanHost} = require('../../src/chatgpt-plan-host');
const read = ChatGPTPlanHost.prototype.directAccounts;
ChatGPTPlanHost.prototype.directAccounts = async function() {
  stats.reads++;
  assert.equal(this.directory,dir('profile')+'.chatgpt-plan');
  return read.call(this);
};
try { require(path.join(root,'main.js')); diagnostic('started'); } catch (e) { diagnostic(e.stack); throw e; }
