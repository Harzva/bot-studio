#!/usr/bin/env python3
"""OpenSSH ProxyCommand: try ordered LAN IPs, then ordered mesh IPs.

This program selects a TCP stream only. OpenSSH must verify the same pinned
host key on every route. Once connected, it never retries or replays data.
"""
import argparse
import errno
import ipaddress
import os
import select
import socket
import sys
import time

NETWORK_ERRORS = {errno.ECONNREFUSED, errno.ETIMEDOUT, errno.EHOSTUNREACH,
                  errno.ENETUNREACH, errno.EHOSTDOWN, errno.ENETDOWN,
                  errno.EADDRNOTAVAIL, errno.ECONNRESET}


def endpoint(value):
    try:
        host, port = value.rsplit(':', 1)
        host = host.strip('[]')
        address = ipaddress.ip_address(host)
        port = int(port)
        if not 1 <= port <= 65535:
            raise ValueError('port out of range')
        return str(address), port
    except ValueError as exc:
        raise argparse.ArgumentTypeError('expected literal IP:port, IPv6 as [IP]:port') from exc


def connect(candidates, timeout, total_timeout):
    failures = []
    deadline = time.monotonic() + total_timeout
    for index, (kind, (host, port)) in enumerate(candidates):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        try:
            # Reserve time for later candidates, including the mesh path.
            budget = min(timeout, remaining / (len(candidates) - index))
            sock = socket.create_connection((host, port), timeout=budget)
            sock.settimeout(None)
            print('smart-ssh: connected via ' + kind, file=sys.stderr, flush=True)
            return sock
        except OSError as exc:
            if not isinstance(exc, TimeoutError) and exc.errno not in NETWORK_ERRORS:
                raise
            failures.append(kind + ': ' + str(exc))
    raise OSError('; '.join(failures) or 'connection deadline expired')


def relay(sock):
    # A remote read EOF is a half-close: drain buffered output, close stdout so
    # ssh sees EOF, and continue sending input until stdin itself closes.
    upstream = bytearray()
    downstream = bytearray()
    input_open = output_open = remote_open = True
    write_shutdown = False
    sock.setblocking(False)
    os.set_blocking(0, False)
    os.set_blocking(1, False)
    try:
        while input_open or upstream or remote_open or downstream:
            if not remote_open and not downstream and output_open:
                os.close(1)
                output_open = False
            if not input_open and not upstream and not write_shutdown:
                sock.shutdown(socket.SHUT_WR)
                write_shutdown = True
            reads = ([0] if input_open and len(upstream) < 262144 else [])
            if remote_open and len(downstream) < 262144:
                reads.append(sock)
            writes = ([sock] if upstream else [])
            if downstream:
                writes.append(1)
            readable, writable, _ = select.select(reads, writes, [])
            if 0 in readable:
                chunk = os.read(0, 65536)
                if chunk:
                    upstream.extend(chunk)
                else:
                    input_open = False
            if sock in readable:
                chunk = sock.recv(65536)
                if chunk:
                    downstream.extend(chunk)
                else:
                    remote_open = False
            if sock in writable:
                sent = sock.send(upstream)
                if not sent:
                    raise OSError('socket write returned zero')
                del upstream[:sent]
            if 1 in writable:
                written = os.write(1, downstream)
                if not written:
                    raise OSError('stdout write returned zero')
                del downstream[:written]
    finally:
        sock.close()
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--lan', type=endpoint, action='append', default=[])
    parser.add_argument('--mesh', type=endpoint, action='append', default=[])
    parser.add_argument('--timeout', type=float, default=1.5, help='per-address TCP timeout in seconds')
    parser.add_argument('--total-timeout', type=float, default=5.0, help='total connection deadline in seconds')
    args = parser.parse_args()
    if (not args.lan or not args.mesh or len(args.lan) + len(args.mesh) > 8
            or not 0.05 <= args.timeout <= 10 or not 0.05 <= args.total_timeout <= 20):
        parser.error('require LAN and mesh, at most 8 addresses, timeout 0.05..10 and total timeout 0.05..20')
    try:
        sock = connect([('LAN', ep) for ep in args.lan] + [('mesh', ep) for ep in args.mesh], args.timeout, args.total_timeout)
    except OSError as exc:
        print('smart-ssh: connection failed: ' + str(exc), file=sys.stderr)
        return 1
    try:
        return relay(sock)
    except OSError as exc:
        print('smart-ssh: transport ended: ' + str(exc), file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
