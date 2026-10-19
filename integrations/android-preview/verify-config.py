#!/usr/bin/env python3
"""Check the preview's permission and transport policy before compiling it."""
from pathlib import Path
import sys
import xml.etree.ElementTree as ET

if sys.flags.optimize:
    raise SystemExit('Run configuration verification without Python assertion optimization.')

root = Path(__file__).resolve().parent
android = '{http://schemas.android.com/apk/res/android}'
manifest = ET.parse(root / 'AndroidManifest.xml').getroot()
assert manifest.attrib['package'] == 'com.openbot.preview'
assert manifest.attrib[android + 'versionCode'] == '1'
assert manifest.attrib[android + 'versionName'] == '0.9.2-dev.1'
assert android + 'sharedUserId' not in manifest.attrib
permissions = [item.attrib[android + 'name'] for item in manifest
               if item.tag.startswith('uses-permission')]
assert permissions == ['android.permission.INTERNET'], 'Unexpected Android permissions'
sdk = manifest.find('uses-sdk')
assert sdk.attrib[android + 'minSdkVersion'] == '26'
assert sdk.attrib[android + 'targetSdkVersion'] == '35'
app = manifest.find('application')
assert app.attrib[android + 'debuggable'] == 'true'
assert app.attrib[android + 'allowBackup'] == 'false'
assert app.attrib[android + 'usesCleartextTraffic'] == 'false'
assert app.attrib[android + 'networkSecurityConfig'] == '@xml/network_security_config'
assert [item.tag for item in app] == ['activity'], 'Preview must not add services or content providers'
assert app.find('activity').attrib[android + 'name'] == '.MainActivity'

network = ET.parse(root / 'res/xml/network_security_config.xml').getroot()
assert [item.tag for item in network] == ['base-config', 'domain-config', 'debug-overrides']
base = network.find('base-config')
assert base.attrib == {'cleartextTrafficPermitted': 'false'}
assert [item.attrib for item in base.findall('trust-anchors/certificates')] == [{'src': 'system'}]
local = network.find('domain-config')
assert local.attrib == {'cleartextTrafficPermitted': 'true'}
assert [item.tag for item in local] == ['domain', 'domain']
assert {item.text.strip() for item in local} == {'127.0.0.1', 'localhost'}
assert all(item.attrib == {'includeSubdomains': 'false'} for item in local)
debug = network.find('debug-overrides')
assert [item.attrib for item in debug.findall('trust-anchors/certificates')] == [{'src': 'user'}]
print('PASS: preview identity, SDK levels, sole INTERNET permission, no backup/services, and loopback-only HTTP policy')
