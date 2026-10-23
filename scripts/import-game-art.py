#!/usr/bin/env python3
"""Import local CC0 motifs/cards and compose MIT tile bodies, without rasterization."""
import argparse
import hashlib
import json
from pathlib import Path
import xml.etree.ElementTree as ET
import zipfile
import re
from copy import deepcopy

SVG = 'http://www.w3.org/2000/svg'
XLINK = 'http://www.w3.org/1999/xlink'
ET.register_namespace('', SVG)
ET.register_namespace('xlink', XLINK)
root = Path(__file__).resolve().parent.parent
dest = root / 'renderer/assets/game'
digest = lambda b: hashlib.sha256(b).hexdigest()


def vector_only(data):
    node = ET.fromstring(data)
    if node.tag != '{%s}svg' % SVG or 'viewBox' not in node.attrib:
        raise ValueError('SVG root and viewBox required')
    for parent in node.iter():
        for child in list(parent):
            if not child.tag.startswith('{%s}' % SVG) or child.tag.split('}')[-1] in ['metadata', 'namedview']:
                parent.remove(child)
    for item in node.iter():
        tag = item.tag.split('}')[-1]
        if tag in ['script', 'foreignObject', 'image', 'text', 'set'] or tag.startswith('animate'):
            raise ValueError('Only static vector artwork is admitted')
        for key, value in list(item.attrib.items()):
            if key.startswith('{') and not key.startswith('{%s}' % XLINK):
                del item.attrib[key]
                continue
            if key.lower().startswith('on') or (key.split('}')[-1] == 'href' and not value.startswith('#')):
                raise ValueError('External resources and handlers are not allowed')
            if '@import' in value or 'url(http' in value or 'data:image' in value:
                raise ValueError('External or raster resources are not allowed')
        for value in list(item.attrib.values()) + [item.text or '']:
            if '@import' in value or '@font-face' in value or any(not u.strip(' \t\r\n\'"').startswith('#') for u in re.findall(r'url\(\s*([^)]*)\)', value, re.I)):
                raise ValueError('Only internal SVG resource references are allowed')
    return ET.tostring(node, encoding='utf-8', xml_declaration=True) + b'\n'


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--mahjong', required=True, type=Path)
    parser.add_argument('--poker-zip', required=True, type=Path)
    args = parser.parse_args()
    templates = {name: (root / 'scripts/game-art-templates' / name).read_bytes()
                 for name in ['mahjong-face-surface.svg', 'mahjong-back.svg', 'poker-back.svg']}
    manifest = {'schema': 1, 'format': 'svg', 'license': 'CC0-1.0 AND MIT', 'method': 'reviewed vector import and tile-body composition, no raster wrapper',
                'templates': {name: {'sha256': digest(raw), 'license': 'MIT'} for name, raw in templates.items()},
                'sources': {
                    'mahjong': {'author': 'FluffyStuff', 'url': 'https://github.com/FluffyStuff/riichi-mahjong-tiles',
                                'commit': '26e127ba2117f45cdce5ea0225748cc0cfad3169', 'license': 'CC0-1.0'},
                    'poker': {'author': 'Adrian Kennard (RevK)', 'url': 'https://www.me.uk/cards/',
                              'generator': 'https://www.me.uk/cards/makeadeck.cgi', 'license': 'CC0-1.0',
                              'archiveSha256': digest(args.poker_zip.read_bytes()),
                              'options': {'size': 'poker', 'ace': 'Fancy', 'back': 'Diamond', 'backcolour': '#244b43',
                                          'frontcolour': '#ffffff', 'value': '0', 'super': '0', 'pip': '1', 'ace1': '', 'ace2': '', 'qr': ''}}}, 'files': {}}

    def save(kind, name, raw):
        sanitized = vector_only(raw)
        recipe = None
        if kind == 'mahjong':
            recipe = 'mahjong-back.svg' if name == 'Back.svg' else 'mahjong-face-surface.svg'
            surface = ET.fromstring(vector_only(templates[recipe]))
            if name == 'Back.svg':
                sanitized = vector_only(ET.tostring(surface))
            else:
                face = ET.fromstring(sanitized)
                for index, child in enumerate(list(surface)):
                    face.insert(index, deepcopy(child))
                sanitized = vector_only(ET.tostring(face))
        elif kind == 'poker' and name == '1B.svg':
            recipe = 'poker-back.svg'
            sanitized = vector_only(templates[recipe])
        file = dest / kind / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(sanitized)
        manifest['files'][kind + '/' + name] = {'sourceSha256': digest(raw), 'sha256': digest(sanitized), 'bytes': len(sanitized)}
        manifest['files'][kind + '/' + name]['license'] = ('MIT' if name in ['Back.svg', '1B.svg'] else 'CC0-1.0 AND MIT') if recipe else 'CC0-1.0'
        if recipe:
            manifest['files'][kind + '/' + name]['template'] = recipe

    for name in [f'{suit}{n}.svg' for suit in ['Man', 'Pin', 'Sou'] for n in range(1, 10)] + [f'{n}.svg' for n in ['Ton', 'Nan', 'Shaa', 'Pei', 'Chun', 'Hatsu', 'Haku', 'Back']]:
        save('mahjong', name, (args.mahjong / 'Regular' / name).read_bytes())
    with zipfile.ZipFile(args.poker_zip) as archive:
        for name in [f'{rank}{suit}.svg' for suit in 'SHCD' for rank in ['2','3','4','5','6','7','8','9','T','J','Q','K','A']] + ['1J.svg', '2J.svg', '1B.svg']:
            save('poker', name, archive.read(name))
    dest.mkdir(parents=True, exist_ok=True)
    (dest / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n')
    (dest / 'LICENSES.md').write_text('''# Game SVG artwork sources

Mahjong: FluffyStuff, riichi-mahjong-tiles, commit 26e127ba2117f45cdce5ea0225748cc0cfad3169.
https://github.com/FluffyStuff/riichi-mahjong-tiles
Upstream LICENSE.md dedicates all artwork to the public domain under CC0 1.0.
34 face motifs. Editor-specific metadata/elements are removed without rasterization.
The original plain red back is replaced by an original OpenBot green back.

Mahjong bodies and back: Copyright (c) 2026 OpenBot contributors, MIT License.
Templates: scripts/game-art-templates/mahjong-face-surface.svg and mahjong-back.svg.
Each of the 34 motifs is composed over the complete ivory/green vector body;
Back.svg is the complete original green/porcelain vector back. All 35 stand alone.

Poker: Adrian Kennard (RevK), https://www.me.uk/cards/ .
Artwork generated by the author's public SVG deck generator, standard poker/normal pips/Goodall-style courts/Diamond back.
The author explicitly dedicates these designs to CC0 1.0. Generator software is separate; no GPL generator code is shipped.
54 files: 52 standard faces and monochrome/colorful Jokers. No Alteran artwork is included.
The original fine Diamond back is replaced by an original OpenBot green/ivory vector back
that remains recognizable at native table size. Template scripts/game-art-templates/poker-back.svg,
Copyright (c) 2026 OpenBot contributors, MIT License. The complete deck contains 55 files.
Two additional standalone game icons in icons/ are original OpenBot MIT artwork.

CC0 1.0: https://creativecommons.org/publicdomain/zero/1.0/ .
Adaptations: local filenames unchanged, editor metadata and editor-specific attributes removed, static vector-only validation.
No raster images, webfonts, scripts, external links or network resources are embedded.
Full source and imported file digests and deck options are in manifest.json.
\n## MIT License for original OpenBot tile bodies and back\n\n''' + (root / 'LICENSE').read_text())
    print(json.dumps({'ok': True, 'svgFiles': len(manifest['files']), 'bytes': sum(f['bytes'] for f in manifest['files'].values())}))


if __name__ == '__main__':
    main()
