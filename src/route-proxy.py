#!/usr/bin/env python3
"""Private OpenSSH ProxyCommand used by the isolated OpenBot route candidate."""
import ipaddress
import json
import os
import sys
import relay


def main():
    try:
        raw = os.environ.pop('OPENBOT_SSH_ROUTE_V1')
        if len(raw) > 4096:
            raise ValueError('route input too long')
        routes = json.loads(raw)
        if not isinstance(routes, list) or not 1 <= len(routes) <= 8:
            raise ValueError('invalid route count')
        endpoints = []
        seen = set()
        for route in routes:
            if not isinstance(route, dict) or set(route) != {'kind', 'host', 'port'} or route['kind'] not in ('lan', 'mesh'):
                raise ValueError('invalid route')
            ip = str(ipaddress.ip_address(route['host']))
            port = route['port']
            if type(port) is not int or not 1 <= port <= 65535 or (ip, port) in seen:
                raise ValueError('invalid port or duplicate route')
            seen.add((ip, port))
            endpoints.append((route['kind'], (ip, port)))
        sock = relay.connect(endpoints, 1.5, 5.0)
        return relay.relay(sock)
    except (KeyError, TypeError, ValueError, OSError, json.JSONDecodeError) as exc:
        print('OpenBot SSH route failed: ' + str(exc), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
