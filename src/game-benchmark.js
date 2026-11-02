'use strict';
// Synthetic examples and local completed rounds are deliberately separate pools.
const {registry}=require('./game-registry');
const SCHEMA='openbot.game-benchmark/1';
const logo=id=>'assets/agent-logos/'+id+'.svg';
const GAMES=registry.benchmarkGames();
const LOCAL_GAMES=Object.fromEntries(GAMES.map(game=>[game.id,game]));
const USERS=['林舟','苏禾','陈墨','许安','周棠','江眠','顾星','鹿鸣'].map((name,i)=>({id:'demo-user-'+i,name:name+'（模拟）',avatar:['peek','orbit','wink','sprout','pebble','luma','nook','pal-bubble'][i],color:['#bf713e','#7b718d','#548d80','#828951'][i%4],logo:''}));
const HARNESSES=[['dsh','DSH'],['codex','Codex CLI'],['claude','Claude Code'],['opencode','OpenCode']].map(([id,name])=>({id:'demo-harness-'+id,name:name+'（模拟）',logo:logo(id)}));
const MODELS=[['codex','GPT 系列'],['claude','Claude 系列'],['gemini','Gemini 系列'],['qwen','Qwen 系列'],['kimi','Kimi 系列']].map(([id,name])=>({id:'demo-model-'+id,name:name+'（模拟）',logo:logo(id)}));
// Every registered game gets the same number of simulated rounds, so switching
// the filter changes the sample size in a declared, predictable way.
const DEMO_SEATS={doudizhu:3,mahjong:4,'sealed-bid':4};
const DEMO_PER_GAME=80;
function demoRecords(){
  let seed=0x1f04a972;
  const random=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/0x100000000;};
  const records=[];
  GAMES.forEach((game,gameIndex)=>{
    const gameId=game.id,seats=DEMO_SEATS[gameId]||4;
    for(let n=0;n<DEMO_PER_GAME;n++){
      const i=gameIndex*DEMO_PER_GAME+n;
      const draw=gameId==='mahjong'?i%13===0:gameId==='sealed-bid'?i%19===0:false;
      const win=Math.floor(random()*seats);
      const landlord=n%3,landlordWon=win===landlord;
      const participants=Array.from({length:seats},(_,s)=>{
        const won=!draw&&(gameId==='doudizhu'?(landlordWon?s===landlord:s!==landlord):s===win);
        const score=draw?0:gameId==='doudizhu'?(s===landlord?(won?2:-2):(won?1:-1))
          :gameId==='mahjong'?(won?seats-1:-1)
            :(won?9+s:(2+s)%5);
        return {botId:'demo-seat-'+s,user:USERS[(i+s*3)%USERS.length],harness:HARNESSES[(i+s)%HARNESSES.length],model:MODELS[(i*2+s)%MODELS.length],
          outcome:draw?'draw':won?'win':'loss',score};
      });
      records.push({id:'demo-round-'+i,game:gameId,rulesVersion:LOCAL_GAMES[gameId].rulesVersion,source:'demo',participants});
    }
  });
  return records;
}
function modelLogo(id){
  if(/claude/i.test(id))return logo('claude');if(/gemini/i.test(id))return logo('gemini');
  if(/qwen/i.test(id))return logo('qwen');if(/kimi/i.test(id))return logo('kimi');
  if(/gpt|o[134]-|openai/i.test(id))return logo('codex');return logo('generic');
}
function localRecords(halls){
  const records=[];
  for(const hall of halls)for(const round of hall.rounds){
    if(!round.result)continue;
    const winners=new Set(round.result.winnerBotIds||[]),draw=winners.size===0,drawn=new Set(round.result.drawBotIds||[]);
    const participants=hall.botIds.map(botId=>{
      // Rank actual game runtime, not the Bot's unrelated chat harness setting.
      const events=round.events.filter(e=>e.botId===botId);
      const proven=events.length>0&&events.every(e=>e.evidence?.engine==='dsh'&&e.evidence?.pluginCalls===1);
      const modelIds=new Set(events.map(e=>e.evidence?.modelId).filter(Boolean));
      const modelId=proven&&hall.controller==='model'&&modelIds.size===1&&events.every(e=>e.evidence?.modelId)?[...modelIds][0]:null;
      return {botId,user:{id:'local-user',name:'本机用户',avatar:'peek',color:'#7b718d',logo:''},
        harness:proven?{id:'dsh',name:'DSH',logo:logo('dsh')}:null,
        model:modelId?{id:modelId,name:modelId,logo:modelLogo(modelId)}:null,
        outcome:draw?(drawn.size&&!drawn.has(botId)?'loss':'draw'):winners.has(botId)?'win':'loss',score:round.result.scores?.[botId]||0};
    });
    records.push({id:round.id,game:hall.game,rulesVersion:LOCAL_GAMES[hall.game]?.rulesVersion||'unknown',source:'local',communication:hall.communication||'silent',participants});
  }
  return records;
}
function standings(records,{source='demo',game='all',dimension='users',communication='silent'}={}){
  if(!['silent','table-talk'].includes(communication)||!['demo','local'].includes(source)||!['users','harnesses','models'].includes(dimension)||!(game==='all'||LOCAL_GAMES[game]))
    throw Object.assign(new Error('未知排行榜筛选'),{code:'GAME_BAD_BENCHMARK'});
  const selected=records.filter(r=>r.source===source&&(r.communication||'silent')===communication&&(game==='all'||r.game===game)),groups=new Map(),key={users:'user',harnesses:'harness',models:'model'}[dimension];
  const seen=new Set();let participations=0,excluded=0;
  for(const record of selected){
    if(seen.has(record.id))continue;seen.add(record.id);
    for(const seat of record.participants){
      if(!['win','loss','draw'].includes(seat.outcome))continue;
      participations++;const entity=seat[key];if(!entity?.id){excluded++;continue;}
      let row=groups.get(entity.id);if(!row){row={...entity,played:0,wins:0,losses:0,draws:0,score:0};groups.set(entity.id,row);}
      row.played++;row[{win:'wins',loss:'losses',draw:'draws'}[seat.outcome]]++;row.score+=seat.score||0;
    }
  }
  const rows=[...groups.values()];
  // Compare exact ratios first; round only when formatting in the UI.
  rows.sort((a,b)=>b.wins*a.played-a.wins*b.played||b.wins-a.wins||b.played-a.played||a.id.localeCompare(b.id,'en'));
  return {schema:SCHEMA,source,isSimulation:source==='demo',game,dimension,communication,matches:seen.size,participations,excluded,
    rows:rows.map((r,i)=>({...r,rank:i+1,winRate:r.wins/r.played})),games:GAMES,
    rules:{denominator:'participations',aggregate:'micro',draws:'included-in-denominator',ties:'wins,played,id'}};
}
const DEMO=demoRecords();
module.exports={SCHEMA,GAMES,demoRecords,localRecords,standings,benchmark:(halls,query={})=>standings(query.source==='local'?localRecords(halls):DEMO,query)};
