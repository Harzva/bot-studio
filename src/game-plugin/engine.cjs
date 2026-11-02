'use strict';

// Pure, deterministic rules. No accounts, files, model calls or hidden timers.
// Rules for the two pinned card games live here; additional games live under
// games/<game-id>/ and only join through the same four-function contract.
const hosted = require('./games/index.cjs');
const hostedGame = game => (typeof game === 'string' && Object.hasOwn(hosted, game) ? hosted[game] : null);
const clone = value => structuredClone(value);
function fail(message) { throw Object.assign(new Error(message), { code: 'GAME_ILLEGAL_ACTION' }); }
function shuffle(size, seed) {
  let x = seed >>> 0 || 1;
  const cards = Array.from({ length: size }, (_, i) => i);
  for (let i = size - 1; i > 0; i--) {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    const j = (x >>> 0) % (i + 1); [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  return cards;
}
const rank = card => card < 52 ? Math.floor(card / 4) + 3 : card - 36;
const pokerLabel = card => card < 52 ? ['♠','♥','♣','♦'][card % 4] + ({11:'J',12:'Q',13:'K',14:'A',15:'2'}[rank(card)] || rank(card)) : card === 52 ? '小王' : '大王';
const tileRank = tile => Math.floor(tile / 4);
const tileLabel = tile => {
  const r = tileRank(tile);
  return r < 27 ? (r % 9 + 1) + ['万','筒','条'][Math.floor(r / 9)] : ['东','南','西','北','中','发','白'][r - 27];
};
function groups(cards, fn = rank) {
  const map = new Map();
  [...cards].sort((a,b) => a-b).forEach(c => { const r = fn(c); if (!map.has(r)) map.set(r, []); map.get(r).push(c); });
  return map;
}
const consecutive = values => values.length > 0 && values.at(-1) < 15 && values.every((r,i) => i === 0 || r === values[i-1] + 1);
function pokerPattern(cards) {
  if (!Array.isArray(cards) || !cards.length || new Set(cards).size !== cards.length || cards.some(c => !Number.isInteger(c) || c < 0 || c > 53)) return null;
  const g = groups(cards), keys = [...g.keys()], n = cards.length;
  const result = (type, high, span=1) => ({type,high,span,size:n});
  if (n === 2 && g.has(16) && g.has(17)) return result('rocket',17);
  if (g.size === 1 && n <= 4) return result(['','single','pair','triple','bomb'][n],keys[0]);
  const triple = keys.find(r => g.get(r).length === 3);
  if (n === 4 && triple !== undefined) return result('triple-single',triple);
  if (n === 5 && triple !== undefined && g.size === 2) return result('triple-pair',triple);
  if (n >= 5 && g.size === n && consecutive(keys)) return result('straight',keys.at(-1),n);
  if (n >= 6 && n % 2 === 0 && [...g.values()].every(v => v.length === 2) && consecutive(keys)) return result('pair-run',keys.at(-1),g.size);
  if (n >= 6 && n % 3 === 0 && [...g.values()].every(v => v.length === 3) && consecutive(keys)) return result('triple-run',keys.at(-1),g.size);
  // Airplane wings exclude core ranks. Single wings may form pairs, but
  // cannot themselves contain a triple; this variant is pinned in RULES.md.
  for (const [type,unit] of [['airplane-single',4],['airplane-pair',5]]) {
    const k=n/unit;
    if (!Number.isInteger(k) || k < 2) continue;
    for (let low=3;low+k-1<=14;low++) {
      const core=Array.from({length:k},(_,i)=>low+i);
      if (!core.every(r=>g.get(r)?.length===3)) continue;
      const rest=keys.filter(r=>!core.includes(r));
      if (type==='airplane-single' ? rest.reduce((s,r)=>s+g.get(r).length,0)===k && rest.every(r=>g.get(r).length<=2)
        : rest.length===k && rest.every(r=>g.get(r).length===2)) return result(type,core.at(-1),k);
    }
  }
  const four=keys.find(r=>g.get(r).length===4);
  if (four !== undefined && n===6) return result('four-singles',four);
  if (four !== undefined && n===8 && keys.length===3 && keys.filter(r=>r!==four).every(r=>g.get(r).length===2)) return result('four-pairs',four);
  return null;
}
function beats(a,b) {
  if (!a) return false;
  if (!b) return true;
  if (a.type==='rocket') return b.type!=='rocket';
  if (b.type==='rocket') return false;
  if (a.type==='bomb' && b.type!=='bomb') return true;
  return a.type===b.type && a.size===b.size && a.span===b.span && a.high>b.high;
}
function combinations(items,n,visit,start=0,chosen=[]) {
  if (chosen.length===n) {visit(chosen);return;}
  for (let i=start;i<=items.length-(n-chosen.length);i++) combinations(items,n,visit,i+1,[...chosen,items[i]]);
}
function pokerMoves(hand,last) {
  const g=groups(hand), keys=[...g.keys()], found=new Map();
  function add(cards) {
    const p=pokerPattern(cards); if (!beats(p,last)) return;
    const sorted=[...cards].sort((a,b)=>a-b), signature=sorted.map(rank).join(',');
    if (!found.has(signature)) found.set(signature,{type:'play',cards:sorted,pattern:p,label:sorted.map(pokerLabel).join(' ')});
  }
  for (const r of keys) for(let n=1;n<=g.get(r).length;n++) add(g.get(r).slice(0,n));
  if(g.has(16)&&g.has(17)) add([g.get(16)[0],g.get(17)[0]]);
  for(let unit=1;unit<=3;unit++) for(let low=3;low<=14;low++) for(let high=low;high<=14;high++) {
    const ks=Array.from({length:high-low+1},(_,i)=>low+i);
    if(!ks.every(r=>(g.get(r)?.length||0)>=unit)) break;
    if(ks.length<({1:5,2:3,3:2}[unit])) continue;
    add(ks.flatMap(r=>g.get(r).slice(0,unit)));
  }
  const cores=[];
  for(const r of keys) if(g.get(r).length>=3) cores.push([r]);
  for(let low=3;low<14;low++) for(let high=low+1;high<=14;high++) {
    const ks=Array.from({length:high-low+1},(_,i)=>low+i);
    if(ks.every(r=>(g.get(r)?.length||0)>=3)) cores.push(ks);else break;
  }
  for(const ks of cores) {
    const core=ks.flatMap(r=>g.get(r).slice(0,3)), rest=keys.filter(r=>!ks.includes(r));
    const singles=rest.flatMap(r=>g.get(r).slice(0,2));
    if(core.length+ks.length<=hand.length) combinations(singles,ks.length,w=>add([...core,...w]));
    combinations(rest.filter(r=>g.get(r).length>=2),ks.length,w=>add([...core,...w.flatMap(r=>g.get(r).slice(0,2))]));
  }
  for(const r of keys) if(g.get(r).length===4) {
    const rest=keys.filter(k=>k!==r);
    combinations(rest.flatMap(k=>g.get(k)),2,w=>add([...g.get(r),...w]));
    combinations(rest.filter(k=>g.get(k).length>=2),2,w=>add([...g.get(r),...w.flatMap(k=>g.get(k).slice(0,2))]));
  }
  return [...found.values()].sort((a,b)=>a.pattern.high-b.pattern.high||b.cards.length-a.cards.length);
}
function mahjongWin(hand,meldCount=0) {
  if(hand.length!==14-meldCount*3) return false;
  const counts=Array(34).fill(0);hand.forEach(c=>counts[tileRank(c)]++);
  if(!meldCount && counts.filter(n=>n===2).length===7) return true;
  const sets=() => {
    const r=counts.findIndex(n=>n>0);if(r<0)return true;
    if(counts[r]>=3){counts[r]-=3;const ok=sets();counts[r]+=3;if(ok)return true;}
    if(r<27&&r%9<=6&&counts[r+1]>0&&counts[r+2]>0){counts[r]--;counts[r+1]--;counts[r+2]--;const ok=sets();counts[r]++;counts[r+1]++;counts[r+2]++;if(ok)return true;}
    return false;
  };
  for(let r=0;r<34;r++)if(counts[r]>=2){counts[r]-=2;const ok=sets();counts[r]+=2;if(ok)return true;}
  return false;
}
function start(game,botIds,seed,dealer=0) {
  const plugin=hostedGame(game);
  if(plugin)return plugin.create(botIds,seed,dealer);
  const size=game==='doudizhu'?3:game==='mahjong'?4:0;
  if(botIds.length!==size||new Set(botIds).size!==size)fail('对局人数不正确');
  const deck=shuffle(game==='doudizhu'?54:136,seed);
  const s={game,botIds:[...botIds],seed,dealer:dealer%size,turn:0,current:dealer%size,phase:game==='doudizhu'?'bid':'discard',hands:botIds.map(()=>[]),result:null};
  if(game==='doudizhu'){
    for(let i=0;i<51;i++)s.hands[i%3].push(deck[i]);
    Object.assign(s,{bottom:deck.slice(51),bids:[],landlord:null,last:null,passes:0,multiplier:1,played:[],playCounts:[0,0,0]});
  }else{
    for(let i=0;i<52;i++)s.hands[i%4].push(deck[i]);
    Object.assign(s,{wall:deck.slice(52),melds:[[],[],[],[]],discards:[],claims:[],claimIndex:0});
    s.hands[s.current].push(s.wall.shift());
  }
  s.hands.forEach(h=>h.sort((a,b)=>a-b));return s;
}
function rawActions(s) {
  const plugin=hostedGame(s.game);
  if(plugin)return plugin.actions(s);
  if(s.result)return [];
  if(s.game==='doudizhu') {
    if(s.phase==='bid') return [0,1,2,3].filter(n=>n===0||n>Math.max(0,...s.bids.map(b=>b.amount))).map(amount=>({type:'bid',amount,label:amount?'叫 '+amount+' 分':'不叫'}));
    const actions=pokerMoves(s.hands[s.current],s.last?.pattern);
    if(s.last)actions.push({type:'pass',label:'不出'});return actions;
  }
  if(s.phase==='claim')return [...s.claims[s.claimIndex].actions,{type:'pass',label:'过'}];
  const hand=s.hands[s.current], g=groups(hand,tileRank), actions=[];
  if(mahjongWin(hand,s.melds[s.current].length))actions.push({type:'hu',label:'自摸'});
  if(s.wall.length)for(const cards of g.values())if(cards.length===4)actions.push({type:'kong',cards,label:'暗杠 '+tileLabel(cards[0])});
  for(const cards of g.values())actions.push({type:'discard',card:cards[0],label:'打 '+tileLabel(cards[0])});
  return actions;
}
const legalActions = s => rawActions(s).map((action,i)=>action.id?action:{...action,id:'a'+i});
function settle(s,winner,from=null) {
  let winnerBotIds,scores;
  if(s.game==='doudizhu') {
    const landlordWon=winner===s.landlord;
    const spring=landlordWon ? s.playCounts.every((n,i)=>i===s.landlord||n===0) : s.playCounts[s.landlord]<=1;
    if(spring)s.multiplier*=2;
    const unit=Math.max(1,...s.bids.map(b=>b.amount))*s.multiplier;
    winnerBotIds=s.botIds.filter((_,i)=>landlordWon?i===s.landlord:i!==s.landlord);
    scores=Object.fromEntries(s.botIds.map((id,i)=>[id,(i===s.landlord?2:-1)*unit*(landlordWon?1:-1)]));
  }else{
    winnerBotIds=winner===null?[]:[s.botIds[winner]];
    scores=Object.fromEntries(s.botIds.map((id,i)=>[id,winner===null?0:from===null?(i===winner?3:-1):i===winner?1:i===from?-1:0]));
  }
  s.phase='finished';s.result={winnerBotIds,scores,reason:winner===null?'wall-empty':s.game==='doudizhu'?'hand-empty':from===null?'self-draw':'discard-win'};
}
function draw(s,seat) {
  s.claims=[];s.claimIndex=0;s.current=seat;s.phase='discard';
  if(!s.wall.length){settle(s,null);return;}
  s.hands[seat].push(s.wall.shift());s.hands[seat].sort((a,b)=>a-b);
}
function claimQueue(s,tile,from) {
  const hu=[],meld=[],chow=[];
  for(let delta=1;delta<=3;delta++){
    const seat=(from+delta)%4,hand=s.hands[seat],same=hand.filter(c=>tileRank(c)===tileRank(tile));
    if(mahjongWin([...hand,tile],s.melds[seat].length))hu.push({seat,actions:[{type:'hu',label:'胡 '+tileLabel(tile)}]});
    const actions=[];
    if(same.length>=3&&s.wall.length)actions.push({type:'kong',cards:same.slice(0,3),label:'明杠 '+tileLabel(tile)});
    if(same.length>=2)actions.push({type:'pung',cards:same.slice(0,2),label:'碰 '+tileLabel(tile)});
    if(actions.length)meld.push({seat,actions});
    const r=tileRank(tile),g=groups(hand,tileRank),seq=[];
    if(delta===1&&r<27)for(let low=r-2;low<=r;low++){
      const ks=[low,low+1,low+2];
      if(low<0||Math.floor(low/9)!==Math.floor(r/9)||Math.floor((low+2)/9)!==Math.floor(r/9))continue;
      const other=ks.filter(k=>k!==r);
      if(other.every(k=>g.has(k)))seq.push({type:'chow',cards:other.map(k=>g.get(k)[0]),label:'吃 '+ks.map(k=>tileLabel(k*4)).join(' ')});
    }
    if(seq.length)chow.push({seat,actions:seq});
  }
  return [...hu,...meld,...chow];
}
function apply(s,actionId) {
  const action=legalActions(s).find(a=>a.id===actionId);if(!action)fail('动作已失效或不合法');
  const plugin=hostedGame(s.game);
  if(plugin)return plugin.apply(s,action);
  const n=clone(s),seat=n.current; n.turn++;
  const remove=cards=>{for(const card of cards){const i=n.hands[seat].indexOf(card);if(i<0)fail('牌不属于当前玩家');n.hands[seat].splice(i,1);}};
  if(n.game==='doudizhu'){
    if(action.type==='bid'){
      n.bids.push({seat,amount:action.amount});
      if(action.amount===3||n.bids.length===3){
        const best=n.bids.reduce((a,b)=>b.amount>a.amount?b:a,n.bids[0]);
        n.landlord=best.amount?best.seat:n.dealer;n.current=n.landlord;n.hands[n.landlord].push(...n.bottom);n.hands[n.landlord].sort((a,b)=>a-b);n.phase='play';
      }else n.current=(seat+1)%3;
    }else if(action.type==='pass'){
      n.passes++;n.current=(seat+1)%3;if(n.passes===2){n.current=n.last.seat;n.last=null;n.passes=0;}
    }else{
      remove(action.cards);n.played.push(...action.cards);n.playCounts[seat]++;n.last={seat,cards:action.cards,pattern:action.pattern};n.passes=0;
      if(['bomb','rocket'].includes(action.pattern.type))n.multiplier*=2;
      if(!n.hands[seat].length)settle(n,seat);else n.current=(seat+1)%3;
    }
  }else if(n.phase==='claim'){
    const {tile,from}=n.pending;
    if(action.type==='pass'){
      n.claimIndex++;if(n.claimIndex===n.claims.length)draw(n,(from+1)%4);else n.current=n.claims[n.claimIndex].seat;
    }else if(action.type==='hu') {n.hands[seat].push(tile);n.discards.pop();settle(n,seat,from);}
    else {remove(action.cards);n.discards.pop();n.melds[seat].push({type:action.type,cards:[...action.cards,tile],from});n.claims=[];n.phase='discard';if(action.type==='kong')draw(n,seat);}
  }else if(action.type==='hu')settle(n,seat);
  else if(action.type==='kong'){remove(action.cards);n.melds[seat].push({type:'concealed-kong',cards:action.cards,from:seat});draw(n,seat);}
  else{
    remove([action.card]);n.discards.push({seat,tile:action.card});n.pending={tile:action.card,from:seat};
    n.claims=claimQueue(n,action.card,seat);n.claimIndex=0;
    if(n.claims.length){n.phase='claim';n.current=n.claims[0].seat;}else draw(n,(seat+1)%4);
  }
  return {state:n,event:{turn:n.turn,botId:s.botIds[seat],type:action.type,label:action.label,actionId}};
}
function observe(s,botId,{reveal=false}={}) {
  const plugin=hostedGame(s.game);
  if(plugin)return plugin.observe(s,botId,{reveal});
  const labels=s.game==='doudizhu'?pokerLabel:tileLabel;
  return {game:s.game,turn:s.turn,phase:s.phase,currentBotId:s.botIds[s.current],
    players:s.botIds.map((id,i)=>({botId:id,count:s.hands[i].length,role:s.game==='doudizhu'?(s.landlord===null?'':i===s.landlord?'landlord':'farmer'):['east','south','west','north'][(i-s.dealer+4)%4],
      ...(reveal||id===botId?{hand:s.hands[i].map(labels)}:{}),
      ...(s.game==='mahjong'?{melds:s.melds[i].map(m=>({type:m.type,cards:m.type==='concealed-kong'&&!reveal&&id!==botId?['■','■','■','■']:m.cards.map(labels)}))}: {})})),
    ...(s.game==='doudizhu'?{lastPlay:s.last?{botId:s.botIds[s.last.seat],cards:s.last.cards.map(labels),label:s.last.pattern.type}:null,bids:s.bids.map(b=>({botId:s.botIds[b.seat],amount:b.amount})),bottom:s.landlord!==null?s.bottom.map(labels):[],multiplier:s.multiplier}
      :{wallRemaining:s.wall.length,discards:s.discards.map(d=>({botId:s.botIds[d.seat],tile:labels(d.tile)})),pending:s.phase==='claim'?{botId:s.botIds[s.pending.from],tile:labels(s.pending.tile)}:null}),
    result:clone(s.result)};
}
function choose(s) {
  const actions=legalActions(s);
  const plugin=hostedGame(s.game);
  if(plugin)return plugin.choose(s,actions);
  const hand=s.hands[s.current];
  if(s.game==='doudizhu'){
    if(s.phase==='bid'){
      const strong=hand.filter(c=>rank(c)>=15).length+groups(hand).size/10;
      return (strong>3?actions.at(-1):actions[0]).id;
    }
    const win=actions.find(a=>a.cards?.length===hand.length);if(win)return win.id;
    if(s.last&&s.current!==s.landlord&&s.last.seat!==s.landlord)return actions.find(a=>a.type==='pass').id;
    return [...actions].sort((a,b)=>{
      const score=x=>x.type==='pass'?10000:(['bomb','rocket'].includes(x.pattern.type)?1000:0)-x.cards.length*10+x.pattern.high;
      return score(a)-score(b);
    })[0].id;
  }
  const win=actions.find(a=>a.type==='hu');if(win)return win.id;
  if(s.phase==='claim')return (actions.find(a=>a.type==='pung'||a.type==='kong')||actions.find(a=>a.type==='chow')||actions.at(-1)).id;
  const kong=actions.find(a=>a.type==='kong');if(kong)return kong.id;
  const g=groups(hand,tileRank),score=c=>{
    const r=tileRank(c);let value=(g.get(r).length-1)*4;
    if(r<27)for(const d of [-2,-1,1,2])if(Math.floor((r+d)/9)===Math.floor(r/9)&&g.has(r+d))value+=3-Math.abs(d);
    return value;
  };
  return actions.filter(a=>a.type==='discard').sort((a,b)=>score(a.card)-score(b.card)||tileRank(b.card)-tileRank(a.card))[0].id;
}
module.exports={start,legalActions,apply,observe,choose,pokerPattern,beats,mahjongWin,pokerLabel,tileLabel,rank};
