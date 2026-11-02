#!/usr/bin/env node
'use strict';
// A persistent, isolated local preview; never reads or installs the real App.
const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process');
const root=path.resolve(__dirname,'..'),home=path.join(root,'.game-space-lab');
fs.mkdirSync(home,{recursive:true,mode:0o700});
const file=path.join(home,'bots.json');
if(!fs.existsSync(file)){
  const bots=['peek','orbit','wink','sprout'].map((avatar,i)=>({id:'game_bot_'+(i+1),name:'游戏 BOT '+(i+1),avatar,harness:'dsh',executionLocation:'local',toolsEnabled:false,model:'',providerId:'',agent:null,messages:[],memory:{profile:'',journal:[]},skills:[],files:[],createdAt:Date.now()}));
  fs.writeFileSync(file,JSON.stringify({version:3,bots,primaryBotId:bots[0].id,activeId:bots[0].id,botMode:'all',view:'chat',shared:{skills:[],files:[]}},null,2),{mode:0o600});
}
const env={...process.env};
for(const key of Object.keys(env))if(/^(?:OPENBOT_|GROKBOT_)/.test(key)||/API_KEY|TOKEN|SECRET|PASSWORD/.test(key)||['ELECTRON_RUN_AS_NODE','NODE_OPTIONS','CODEX_HOME','CLAUDE_CONFIG_DIR','KIMI_HOME'].includes(key))delete env[key];
const privateHome=path.join(home,'user-home');fs.mkdirSync(privateHome,{recursive:true,mode:0o700});
Object.assign(env,{OPENBOT_USERDATA:home,HOME:privateHome});
console.log('OpenBot 游戏实验空间：'+home+'\n打开「更多 → 游戏空间」，选择 3 或 4 个演示 BOT 创建大厅。');
const child=spawn(require('electron'),[root],{cwd:root,env,stdio:'inherit'});
child.on('exit',code=>{process.exitCode=code||0;});
