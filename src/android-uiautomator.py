#!/usr/bin/env python3
"""Fixed Unicode text worker. Install uiautomator2==3.5.0 in a dedicated venv.
Official APIs: https://github.com/openatx/uiautomator2/tree/3.5.0
No eval, arbitrary Python, shell, clipboard, send_keys or action retries.
"""
import sys
import json
import re
import os
import importlib.metadata
import xml.etree.ElementTree as ET


def main():
    request = json.loads(sys.stdin.buffer.read(65537))
    if importlib.metadata.version('uiautomator2') != '3.5.0':
        raise RuntimeError('Install the pinned uiautomator2==3.5.0 environment')
    if request.get('action') != 'type' or not isinstance(request.get('text'), str) or len(request['text']) > 1000:
        raise ValueError('Invalid fixed worker request')
    def live():
        if request.get('stopPath') and os.path.exists(request['stopPath']):
            raise RuntimeError('Phone lease stopped before dispatch')
    live()
    import uiautomator2 as u2
    device = u2.connect_usb(request['serial'])
    live()
    device.settings['wait_timeout'] = 0
    # The host checks the tree before spawning; verify again after connecting the service.
    root = ET.fromstring(device.dump_hierarchy(compressed=False))
    live()
    nodes = list(root.iter('node'))
    index = request['elementIndex']
    if not isinstance(index, int) or index < 0 or index > 5000:
        raise ValueError('Text target disappeared')
    expected = request['target']
    identity_keys = ('resource-id', 'class', 'package', 'bounds', 'text', 'content-desc')
    candidates = [(i, n) for i, n in enumerate(nodes) if all(n.get(k, '') == expected.get(k, '') for k in identity_keys)]
    if len(candidates) != 1:
        raise ValueError('Text target changed or ambiguous')
    index, node = candidates[0]
    if any(re.search(r'确认订单|提交订单|立即支付|确认支付|收银台|订单结算|支付方式|checkout|place.?order|payment.?method', ' '.join(n.attrib.values()), re.I) for n in nodes):
        raise ValueError('Checkout boundary')
    if any(n.get('package') not in ('', expected['package'], 'com.android.systemui') for n in nodes):
        raise ValueError('Unrelated overlay')
    for key in ('resource-id', 'class', 'package', 'bounds', 'text', 'content-desc'):
        if node.get(key, '') != expected.get(key, ''):
            raise ValueError('Text target changed')
    if node.get('password') == 'true' or not node.get('class', '').endswith(('EditText', 'AutoCompleteTextView', 'MultiAutoCompleteTextView')):
        raise ValueError('Unsafe text target')
    # app_current() may pick a secondary virtual display on Huawei devices.
    # Match the host's physical/default display and owner-user policy exactly.
    def verify_foreground():
        live()
        policy = device.shell(['dumpsys', 'window', 'policy']).output
        live()
        if (re.search(r'(?:mShowingLockscreen|isStatusBarKeyguard|mKeyguardShowing|showingLockscreen)=true', policy)
                or re.search(r'KeyguardServiceDelegate[\s\S]{0,1500}?\bshowing=true', policy)
                or re.search(r'KeyguardStateMonitor[\s\S]{0,1500}?\bmIsShowing=true', policy)):
            raise ValueError('Phone is locked')
        focus = device.shell(['dumpsys', 'window', 'displays']).output
        blocks = re.split(r'(?=Display: mDisplayId=)', focus)
        default_display = next((block for block in blocks if re.match(r'Display: mDisplayId=0(?:\s|$)', block)), '')
        current = re.search(r'mCurrentFocus=Window\{[^\n]*?\su(\d+)\s([\w.]+)/', default_display)
        if not current or current.group(1) != '0' or current.group(2) != expected['package']:
            raise ValueError('Default-display foreground changed')
        live()
    verify_foreground()
    # XML serializes null text/description/resource-id as empty strings. Sending
    # those as UiSelector constraints excludes null AccessibilityNodeInfo values.
    # Keep exact XML identity checks above; omit only empty transport constraints.
    fields = {'className': 'class', 'packageName': 'package',
              'resourceId': 'resource-id', 'text': 'text', 'description': 'content-desc'}
    selector = {key: node.get(attribute) for key, attribute in fields.items() if node.get(attribute)}
    if not selector.get('className') or not selector.get('packageName'):
        raise ValueError('Unsafe text target')
    transport_matches = [candidate for candidate in nodes
                         if all(candidate.get(fields[key], '') == value for key, value in selector.items())]
    if len(transport_matches) != 1:
        raise ValueError('Text transport selector ambiguous')
    target = device(**selector)
    # Public set_text uses jsonrpc_call, which transparently restarts and retries
    # HTTPError/UiAutomationNotConnectedError in 3.5.0. Mutations must NEVER replay.
    # This version-pinned transport sends exactly one setText request.
    from uiautomator2.core import _jsonrpc_call
    live()
    count = _jsonrpc_call(device._dev, device._device_server_port, 'count', [target.selector], 10, False)
    live()
    if type(count) is not int or count != 1:
        raise ValueError('Text transport selector ambiguous')
    verify_foreground()
    _jsonrpc_call(device._dev, device._device_server_port, 'setText', [target.selector, request['text']], 10, False)
    print(json.dumps({'ok': True}))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # RPC exception strings can contain selectors or the requested text.
        # Only our fixed diagnostics are safe to return to the model/UI.
        safe_messages = {
            'Install the pinned uiautomator2==3.5.0 environment',
            'Invalid fixed worker request', 'Phone lease stopped before dispatch',
            'Text target disappeared', 'Text target changed or ambiguous',
            'Checkout boundary', 'Unrelated overlay', 'Text target changed',
            'Unsafe text target', 'Default-display foreground changed', 'Text transport selector ambiguous', 'Phone is locked',
        }
        message = str(error) if str(error) in safe_messages else 'Phone text operation failed'
        print(json.dumps({'error': type(error).__name__, 'message': message}), file=sys.stderr)
        sys.exit(1)
