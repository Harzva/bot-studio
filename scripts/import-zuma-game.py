#!/usr/bin/env python3
"""Append only the pinned, frozen Zuma delivery; never recollect the seven games."""
from pathlib import Path, PurePosixPath
import gzip, hashlib, io, json, os, plistlib, subprocess, tarfile

SOURCE = Path('/Volumes/酷狼/构建产物/OpenBot-Games/20261022T153633Z-5da98336215d49cda6c4a4b3c856d405/zuma/0.1.0')
ARCHIVE = 'openbot-dsh-game-zuma-0.1.0.tgz'
SOURCE_SHA = '342301c3c26919310eed6ad84e78b6ff765f9dfd25b99da54a0df0cf05082d89'
REPO = Path(__file__).resolve().parents[1]
sha = lambda value: hashlib.sha256(value).hexdigest()
encode = lambda value: (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode()

ADAPTER = '''"use strict";
const engine=require('./upstream/engine.js');
function wrap(raw,botIds){
 const ended=['won','lost'].includes(raw.status);
 return {game:'zuma',botIds:[...botIds],current:0,turn:raw.tick,payload:raw,
  result:ended?{winnerBotIds:raw.status==='won'?[botIds[0]]:[],scores:{[botIds[0]]:raw.score},details:{status:raw.status,score:raw.score,tick:raw.tick}}:null};
}
function start(ids,seed=1){
 if(!Array.isArray(ids)||ids.length!==1||typeof ids[0]!=='string'||!ids[0])throw Error('Zuma requires one player');
 return wrap(engine.start(seed),ids);
}
function legalActions(state){return state.result?[]:engine.legalActions(state.payload);}
function observe(state){return {...engine.observe(state.payload),game:'zuma',currentBotId:state.result?null:state.botIds[0],result:structuredClone(state.result)};}
function apply(state,actionId){
 if(!legalActions(state).some(action=>action.id===actionId))throw Error('Illegal Zuma action');
 const raw=engine.step(state.payload,actionId);
 return {state:wrap(raw,state.botIds),event:{...raw.lastEvent,turn:raw.tick,actionId,botId:state.botIds[0]}};
}
function choose(state){return engine.choose(state.payload);}
module.exports={start,observe,legalActions,apply,choose};
'''

def main():
    dest = Path(os.environ['OPENBOT_LEGACY_GAME_OUTPUT'])
    if not dest.is_absolute() or not dest.is_dir() or dest.resolve() != dest or dest == REPO or REPO in dest.parents:
        raise RuntimeError('Set OPENBOT_LEGACY_GAME_OUTPUT to the physical predecessor-catalog scratch directory')
    volume = plistlib.loads(subprocess.check_output(['/usr/sbin/diskutil', 'info', '-plist', '/Volumes/酷狼']))
    if volume.get('VolumeUUID') != 'E5044FBA-A5A7-3437-8953-7D9124EB9EBC':
        raise RuntimeError('Expected 酷狼 volume is not mounted')
    def read(file):
        if file.is_symlink() or file.resolve() != file or not file.is_file():
            raise RuntimeError('Expected regular frozen file: ' + str(file))
        data = file.read_bytes()
        if file.read_bytes() != data: raise RuntimeError('Frozen source changed')
        return data
    archive = read(SOURCE / ARCHIVE)
    if len(archive) != 21354 or sha(archive) != SOURCE_SHA: raise RuntimeError('Frozen Zuma archive pin mismatch')
    manifest = read(SOURCE / 'manifest.json')
    pin = next(row for row in json.loads(manifest)['files'] if row['path'] == ARCHIVE)
    if pin['bytes'] != len(archive) or pin['sha256'] != SOURCE_SHA: raise RuntimeError('Delivery manifest mismatch')
    upstream = {}
    with tarfile.open(fileobj=io.BytesIO(archive), mode='r:gz') as tar:
        for member in tar:
            name = PurePosixPath(member.name)
            if not member.isfile() or not member.name.startswith('package/') or '..' in name.parts or name.is_absolute():
                raise RuntimeError('Unsafe upstream archive member')
            relative = str(name.relative_to('package'))
            if relative in upstream: raise RuntimeError('Duplicate upstream member')
            upstream[relative] = tar.extractfile(member).read()
    descriptor = json.loads(upstream['game.json'])
    if descriptor['gameId'] != 'zuma' or descriptor['rulesVersion'] != 'zuma/1': raise RuntimeError('Unexpected Zuma rules')
    catalog_file, inventory_file = dest / 'catalog.json', dest / 'sources/inventory.json'
    catalog_bytes, inventory_bytes = read(catalog_file), read(inventory_file)
    catalog, inventory = json.loads(catalog_bytes), json.loads(inventory_bytes)
    old_entries = [row for row in catalog['entries'] if row['id'] != 'zuma']
    old_inventory = [row for row in inventory if row['id'] != 'zuma']
    if len(old_entries) != 7 or len(old_inventory) != 7: raise RuntimeError('Expected seven frozen predecessor games')
    old_pins = {row['packageFile']: sha(read(dest / row['packageFile'])) for row in old_entries}
    if any(old_pins[row['packageFile']] != row['packageSha256'] for row in old_entries): raise RuntimeError('Predecessor package changed')
    provenance = {'sourceRoot': str(SOURCE), 'sourceArchive': ARCHIVE, 'sourceArchiveBytes': len(archive), 'sourceArchiveSha256': SOURCE_SHA,
                  'deliveryManifestSha256': sha(manifest), 'originalFiles': {name: sha(data) for name, data in sorted(upstream.items())},
                  'snapshot': 'fixed frozen delivery only; upstream bytes preserved; rules-preview adapter only'}
    files = {'upstream/' + name: data for name, data in upstream.items()}
    files.update({'adapter.cjs': ADAPTER.encode(), 'plugin.mjs': upstream['plugin.mjs'], 'LICENSE': upstream['LICENSE'],
                  'OPEN_SOURCE.md': upstream['OPEN_SOURCE.md'], 'delivery-manifest.json': manifest, 'provenance.json': encode(provenance),
                  'cordis.patch.yml': encode([{'insert': [{'id': 'openbot-game-zuma', 'name': './plugin.mjs'}]}]),
                  'package.json': encode({'name': '@openbot-games/zuma', 'version': '0.1.0', 'type': 'module', 'exports': './plugin.mjs', 'license': 'MIT',
                                         'dsh': {'bundle': {'patch': './cordis.patch.yml'}}, 'openbotGame': {'schema': 'openbot.game-package/1', 'descriptor': 'game.json', 'adapter': 'adapter.cjs'}}),
                  'game.json': encode({'schema': 'openbot.game-package/1', 'gameId': 'zuma', 'name': '祖玛·遗迹弹珠', 'version': '0.1.0', 'rulesVersion': 'zuma/1',
                                       'seats': {'min': 1, 'max': 1}, 'adapter': 'adapter.cjs', 'view': 'ui/view.json', 'license': 'MIT', 'controller': 'rules-baseline',
                                       'isolation': 'trusted-node-code-not-os-sandbox', 'upstreamUIIncluded': True}),
                  'ui/view.json': encode({'schema': 'openbot.game-view/1', 'renderer': 'host-rules-preview', 'gameId': 'zuma', 'standalone': None, 'futureCanvasResource': 'upstream/ui/index.html'}),
                  'README.md': '# 祖玛·遗迹弹珠\n\n本包仅接入市场单人规则试玩：每次合法动作推进原引擎一步；tick/status/score映射统一回放和结果。\n原引擎、DSH插件、Canvas资源及许可均按冻结交付字节保留于upstream/；宿主未接入可手动玩的Canvas窗口或fixed-step实时调度。\n原包SHA与逐文件摘要见provenance.json；八游戏市场规则试玩不代表原生三游戏大厅扩容。\n'.encode()})
    files['FILES.json'] = encode({name: {'bytes': len(data), 'sha256': sha(data)} for name, data in sorted(files.items())})
    content = io.BytesIO()
    with tarfile.open(fileobj=content, mode='w', format=tarfile.USTAR_FORMAT) as tar:
        for name, data in sorted(files.items()):
            info = tarfile.TarInfo('package/' + name); info.size = len(data); info.mode = 0o644; info.mtime = 0
            tar.addfile(info, io.BytesIO(data))
    compressed = io.BytesIO()
    with gzip.GzipFile(fileobj=compressed, mode='wb', filename='', mtime=0) as stream: stream.write(content.getvalue())
    package = compressed.getvalue()
    entry = {'id': 'zuma', 'name': '祖玛·遗迹弹珠', 'version': '0.1.0', 'rulesVersion': 'zuma/1', 'seats': {'min': 1, 'max': 1},
             'packageName': '@openbot-games/zuma', 'packageFile': 'packages/zuma-0.1.0.tgz', 'packageSha256': sha(package), 'downloadBytes': len(package),
             'installedBytes': sum(map(len, files.values())), 'files': len(files), 'icon': 'icons/zuma.svg', 'license': 'MIT', 'repository': None,
             'publication': 'local-catalog-unpublished', 'provenance': provenance}
    row = {'id': 'zuma', 'name': entry['name'], 'source': str(SOURCE / ARCHIVE), 'sourceArchiveSha256': SOURCE_SHA, 'package': 'zuma-0.1.0.tgz', 'sha256': sha(package), 'files': len(files)}
    def append_json(original, suffix, value, indent):
        if not original.endswith(suffix): raise RuntimeError('Unexpected JSON formatting; refusing to rewrite predecessor entries')
        item = '\n'.join(' ' * indent + line for line in json.dumps(value, ensure_ascii=False, indent=2).splitlines()).encode()
        return original[:-len(suffix)] + b',\n' + item + suffix
    new_catalog = append_json(catalog_bytes, b'\n  ]\n}\n', entry, 4) if len(catalog['entries']) == 7 else catalog_bytes
    new_inventory = append_json(inventory_bytes, b'\n]\n', row, 2) if len(inventory) == 7 else inventory_bytes
    if json.loads(new_catalog)['entries'] != old_entries + [entry] or json.loads(new_inventory) != old_inventory + [row]:
        raise RuntimeError('Existing Zuma entry differs; refusing to replace unrelated edits')
    package_file = dest / entry['packageFile']
    if package_file.exists() and read(package_file) != package: raise RuntimeError('Existing Zuma package differs')
    package_file.write_bytes(package)
    catalog_file.write_bytes(new_catalog); inventory_file.write_bytes(new_inventory)
    for name, digest in old_pins.items():
        if sha(read(dest / name)) != digest: raise RuntimeError('Predecessor bytes changed')
    print(json.dumps({'id': 'zuma', 'packageSha256': sha(package), 'bytes': len(package), 'originalEngineSha256': sha(upstream['engine.js']), 'oldPackagesUnchanged': old_pins}, ensure_ascii=False, indent=2))

if __name__ == '__main__': main()
