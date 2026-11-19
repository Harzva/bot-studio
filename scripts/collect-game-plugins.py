#!/usr/bin/env python3
"""Freeze known game outputs; never modify their source worktrees."""
from pathlib import Path
import gzip, hashlib, io, json, subprocess, tarfile, os

ROOT = Path(os.environ['OPENBOT_GAME_SOURCE_WORKSPACE']).resolve()
if not ROOT.is_dir(): raise RuntimeError('Set OPENBOT_GAME_SOURCE_WORKSPACE to the source workspace')
DEST = Path(os.environ['OPENBOT_LEGACY_GAME_OUTPUT'])
if not DEST.is_absolute() or not DEST.is_dir() or DEST.resolve() != DEST:
    raise RuntimeError('Set OPENBOT_LEGACY_GAME_OUTPUT to an existing physical scratch directory')
REPO = Path(__file__).resolve().parents[1]
if DEST == REPO or REPO in DEST.parents:
    raise RuntimeError('Historical collectors may not overwrite the application source or release catalog')
for name in ('packages', 'icons', 'sources'):
    (DEST / name).mkdir(exist_ok=True)

def digest(data): return hashlib.sha256(data).hexdigest()
def read(root, rel):
    p = root / rel
    if p.is_symlink() or not p.is_file(): raise RuntimeError('Not a regular source: '+str(p))
    a = p.read_bytes()
    if p.read_bytes() != a: raise RuntimeError('Source changed: '+str(p))
    return a
def tree(root, prefix):
    folder = root / prefix
    if not folder.exists(): return {}
    return {str(p.relative_to(folder)): read(folder, str(p.relative_to(folder)))
            for p in sorted(folder.rglob('*')) if p.is_file() and not p.is_symlink()}
def git(root, *args): return subprocess.check_output(['git', *args], cwd=root, text=True).strip()

space = ROOT / 'work/native-game-space'
common = read(space, 'src/game-plugin/engine.cjs')
plugin = read(space, 'src/game-plugin/plugin.mjs')
license = read(space, 'LICENSE')
specs = [
 ('doudizhu',space,'src/game-plugin/games/doudizhu/game.json','core',3,3,['poker'],'斗地主'),
 ('mahjong',space,'src/game-plugin/games/mahjong/game.json','core',4,4,['mahjong'],'麻将'),
 ('sealed-bid',space,'src/game-plugin/games/sealed-bid/game.json','raw',2,6,['lots'],'暗标拍卖会'),
 ('caravan',ROOT/'work/native-caravan-space','src/game-plugin/games/caravan/game.json','raw',3,5,['caravan'],'驿路通商'),
 ('lantern-watch',ROOT/'work/native-game-quire','src/game-plugin/games/lantern-watch/game.json','raw',3,6,['towers'],'灯塔守夜'),
 ('rails',ROOT/'work/native-game-rails','src/game-rails/game.json','rails',2,4,['rails'],'铁道计划'),
 ('magictower',space,'plugins/magic-tower/game.json','tower',1,1,[],'魔塔·救公主'),
]

adapter = r'''"use strict";
const e=require('./engine/engine.cjs');
const gameId=__GAME__, kind=__KIND__, min=__MIN__, max=__MAX__;
const policy=kind==='tower'?require('./engine/policy-baseline.cjs'):null;
function result(raw,ids){
 if(!raw)return null;
 if(kind!=='tower')return structuredClone(raw);
 return {winnerBotIds:raw.win?[ids[0]]:[],scores:{[ids[0]]:raw.win?1:0},details:structuredClone(raw)};
}
function wrap(raw,ids){return {game:gameId,botIds:[...ids],current:raw.current??0,turn:raw.turn||0,payload:raw,result:result(raw.result,ids)};}
function start(ids,seed=1){
 if(!Array.isArray(ids)||ids.length<min||ids.length>max||new Set(ids).size!==ids.length)throw Error('Invalid seat count');
 const raw=kind==='core'||kind==='rails'?e.start(gameId,ids,seed):kind==='tower'?e.start(seed):e.create(ids,seed,0);
 return wrap(raw,ids);
}
function legalActions(s){
 if(s.result)return [];
 const list=kind==='raw'?e.actions(s.payload):e.legalActions(s.payload);
 return list.map((a,i)=>({...a,id:kind==='raw'?(a.id??'a'+i):a.id}));
}
function apply(s,id){
 const action=legalActions(s).find(a=>a.id===id);if(!action)throw Error('Illegal action');
 const r=e.apply(s.payload,kind==='raw'?action:id);
 return {state:wrap(r.state,s.botIds),event:{...r.event,actionId:id,botId:s.botIds[s.current]}};
}
function observe(s,id){return {...e.observe(s.payload,id),game:gameId,currentBotId:s.result?null:s.botIds[s.current],result:s.result};}
function choose(s){const list=legalActions(s);return kind==='tower'?policy.choose(s.payload):kind==='raw'?e.choose(s.payload,list):e.choose(s.payload);}
module.exports={start,legalActions,apply,observe,choose};
'''
entries=[]
inventory=[]
for game,root,descfile,kind,minseats,maxseats,assets,name in specs:
    desc=json.loads(read(root,descfile))
    rules=desc['rulesVersion']
    files={}
    originals={}
    def add_source(src, target):
        value=read(root,src);files[target]=value;originals[src]=digest(value)
    add_source(descfile,'upstream-game.json')
    if kind=='core':
        files['engine/engine.cjs']=common
        originals['src/game-plugin/engine.cjs']=digest(common)
        files['engine/games/index.cjs']=b"module.exports={};\n"
    else:
        folder=str(Path(descfile).parent)
        for rel,value in tree(root,folder).items():
            if '/' not in rel and rel.endswith('.cjs'):
                files['engine/'+rel]=value;originals[folder+'/'+rel]=digest(value)
    files['adapter.cjs']=adapter.replace('__GAME__',json.dumps(game)).replace('__KIND__',json.dumps(kind)).replace('__MIN__',str(minseats)).replace('__MAX__',str(maxseats)).encode()
    for asset in assets:
        for rel,value in tree(root,'renderer/assets/game/'+asset).items():files['assets/'+asset+'/'+rel]=value
    if kind=='tower':
        for folder in ('ui','assets'):
            for rel,value in tree(root,'plugins/magic-tower/'+folder).items():files[folder+'/'+rel]=value
    iconfile='plugins/magic-tower/assets/icon.svg' if kind=='tower' else 'renderer/assets/game/icons/'+game+'.svg'
    icon=read(root,iconfile);files['assets/icon.svg']=icon
    (DEST/'icons'/f'{game}.svg').write_bytes(icon)
    for licensing in ('renderer/assets/game/LICENSES.md','README.md'):
        if (root/licensing).exists():files['UPSTREAM-'+Path(licensing).name]=read(root,licensing)
    provenance={'sourceRoot':'workspace:'+str(root.relative_to(ROOT)),'head':git(root,'rev-parse','HEAD'),'sourceDirty':bool(git(root,'status','--porcelain')),'originalFiles':originals,'snapshot':'stable two-read per file; independent copy, source not modified'}
    descriptor={'schema':'openbot.game-package/1','gameId':game,'name':name,'version':'0.1.0','rulesVersion':rules,'seats':{'min':minseats,'max':maxseats},'adapter':'adapter.cjs','view':'ui/view.json','license':'MIT','controller':'rules-baseline','isolation':'trusted-node-code-not-os-sandbox','upstreamUIIncluded':kind=='tower'}
    files['game.json']=(json.dumps(descriptor,ensure_ascii=False,indent=2)+'\n').encode()
    files['ui/view.json']=json.dumps({'schema':'openbot.game-view/1','renderer':'host-rules-preview','gameId':game,'assets':'assets/','standalone': 'ui/index.html' if kind=='tower' else None}).encode()
    files['package.json']=json.dumps({'name':'@openbot-games/'+game,'version':'0.1.0','type':'module','exports':'./plugin.mjs','license':'MIT','dsh':{'bundle':{'patch':'./cordis.patch.yml'}},'openbotGame':{'schema':'openbot.game-package/1','descriptor':'game.json','adapter':'adapter.cjs'}}).encode()
    files['plugin.mjs']=plugin
    files['cordis.patch.yml']=json.dumps([{'insert':[{'id':'openbot-game-'+game,'name':'./plugin.mjs'}]}]).encode()
    files['LICENSE']=license
    files['provenance.json']=(json.dumps(provenance,ensure_ascii=False,indent=2)+'\n').encode()
    files['README.md']=(f'# {name}\n\n独立游戏插件 @openbot-games/{game}@0.1.0。\n\n安装只复制和校验文件，不自动执行代码或授予BOT权限。宿主通过 adapter.cjs 加载固定规则，plugin.mjs 为 DSH 单回合动作工具。\n本包的统一视图是规则试玩器；原生专用牌桌没有被整树覆盖。\n规则版本：{rules}；人数：{minseats}–{maxseats}。\n来源与快照见 provenance.json，许可随包。尚未公开发布仓库；不包含用户资料、账号或API密钥。\n').encode()
    manifest={n:{'bytes':len(v),'sha256':digest(v)} for n,v in sorted(files.items())}
    files['FILES.json']=json.dumps(manifest,ensure_ascii=False,indent=2).encode()
    content=io.BytesIO()
    with tarfile.open(fileobj=content,mode='w',format=tarfile.USTAR_FORMAT) as tar:
        for n,b in sorted(files.items()):
            info=tarfile.TarInfo('package/'+n);info.size=len(b);info.mode=0o644;info.mtime=0
            tar.addfile(info,io.BytesIO(b))
    archive=gzip.compress(content.getvalue(),mtime=0)
    package=f'{game}-0.1.0.tgz'
    (DEST/'packages'/package).write_bytes(archive)
    entries.append({'id':game,'name':name,'version':'0.1.0','rulesVersion':rules,'seats':descriptor['seats'],'packageName':'@openbot-games/'+game,'packageFile':'packages/'+package,'packageSha256':digest(archive),'downloadBytes':len(archive),'installedBytes':sum(map(len,files.values())),'files':len(files),'icon':'icons/'+game+'.svg','license':'MIT','repository':None,'publication':'local-catalog-unpublished','provenance':provenance})
    inventory.append({'id':game,'name':name,'source':'workspace:'+str((root/descfile).relative_to(ROOT)),'sourceDirty':provenance['sourceDirty'],'package':package,'sha256':digest(archive),'files':len(files)})
(DEST/'catalog.json').write_text(json.dumps({'schema':'openbot.game-market/1','version':1,'entries':entries},ensure_ascii=False,indent=2)+'\n')
(DEST/'sources'/'inventory.json').write_text(json.dumps(inventory,ensure_ascii=False,indent=2)+'\n')
print(json.dumps(inventory,ensure_ascii=False,indent=2))
