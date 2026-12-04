#!/usr/bin/env python3
"""Validate public browser deployment data. No builds, network or secret output."""
from ipaddress import IPv4Address
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit


def validate(value):
    allowed = {'snapshot_url', 'snapshot_sha256', 'forwarder_url', 'capability',
               'transport', 'transports', 'webrtc_url', 'webrtc_peers', 'rtc_ice_policy', 'rtc_ice_servers'}
    if not isinstance(value, dict) or set(value) - allowed:
        raise ValueError('unexpected browser configuration fields')
    ordered = 'transports' in value
    order = value['transports'] if ordered else [value.get('transport', 'wss')]
    if (ordered and 'transport' in value or not isinstance(order, list) or not order
            or any(name not in ('wss', 'webrtc', 'webrtc-direct', 'raw', 'tor') for name in order)
            or len(order) != len(set(order))):
        raise ValueError('unsupported or duplicate browser transport')
    if 'webrtc_peers' in value and 'webrtc-direct' not in order:
        order = ['webrtc-direct' if name == 'webrtc' else name for name in order]
    url = value.get('snapshot_url')
    if (not isinstance(url, str) or len(url) > 4096 or not re.match(r'^https://[^/@?#]+(?:/|$)', url, re.I)
            or re.search(r'[\s\\?#\x00-\x1f\x7f]', url)):
        raise ValueError('public snapshot requires HTTPS without credentials, query or fragment')
    parsed = urlsplit(url)
    if not parsed.hostname or parsed.port == 0 or parsed.hostname in ('localhost', '127.0.0.1', '::1'):
        raise ValueError('expected a public snapshot host')
    if parsed.path.endswith('/latest.json'):
        if 'snapshot_sha256' in value:
            raise ValueError('a signed manifest cannot have a pinned digest')
    elif not isinstance(value.get('snapshot_sha256'), str) or not re.fullmatch('[a-fA-F0-9]{64}', value['snapshot_sha256']):
        raise ValueError('a snapshot archive requires a pinned digest')
    if 'webrtc_peers' in value or (not ordered and 'webrtc-direct' in order):
        if 'webrtc-direct' not in order:
            raise ValueError('WebRTC peers require direct WebRTC transport')
        peers = value.get('webrtc_peers')
        if not isinstance(peers, list) or not 1 <= len(peers) <= 64:
            raise ValueError('expected 1 to 64 WebRTC peers')
        seen = set()
        for peer in peers:
            if not isinstance(peer, dict) or set(peer) != {'ntcp2_address', 'signaling_url'}:
                raise ValueError('invalid WebRTC peer')
            address, url = peer['ntcp2_address'], peer['signaling_url']
            if not isinstance(address, str) or not isinstance(url, str) or len(url) > 4096:
                raise ValueError('invalid WebRTC peer')
            ip, _, port = address.partition(':')
            IPv4Address(ip)
            if not re.fullmatch('[1-9][0-9]{3,4}', port) or not 1024 <= int(port) <= 65535 or address in seen:
                raise ValueError('invalid or duplicate NTCP2 address')
            seen.add(address)
            parsed = urlsplit(url)
            if (parsed.scheme != 'wss' or not parsed.hostname or parsed.username is not None or parsed.password is not None
                    or '?' in url or '#' in url or parsed.hostname in ('localhost', '127.0.0.1', '::1')):
                raise ValueError('invalid public WebRTC signaling URL')
    forwarded = 'wss' in order or 'webrtc' in order
    endpoints = {}
    if 'webrtc_url' in value:
        if not ordered or 'webrtc' not in order or ('wss' not in order and 'forwarder_url' in value):
            raise ValueError('unexpected WebRTC forwarder URL')
        endpoints['/rtc'] = value['webrtc_url']
    if 'forwarder_url' in value or (not ordered and forwarded):
        if not forwarded:
            raise ValueError('unexpected forwarder URL')
        endpoints['/stream' if 'wss' in order else '/rtc'] = value.get('forwarder_url')
    for path, url in endpoints.items():
        if not isinstance(url, str) or len(url) > 4096:
            raise ValueError('missing or invalid forwarder URL')
        parsed = urlsplit(url)
        if parsed.scheme != 'wss' or not parsed.hostname or parsed.username or parsed.password or parsed.fragment or parsed.query:
            raise ValueError('public deployment requires WSS without credentials, query or fragment')
        if parsed.hostname in ('localhost', '127.0.0.1', '::1'):
            raise ValueError('loopback fixtures cannot be deployed')
        if parsed.path != path:
            raise ValueError('forwarder path does not match transport')
    if endpoints or 'capability' in value:
        token = value.get('capability')
        if not forwarded or not isinstance(token, str) or not re.fullmatch('[A-Za-z0-9_-]{43}', token):
            raise ValueError('invalid capability format')
    if '/rtc' in endpoints or 'webrtc_peers' in value:
        policy = value.get('rtc_ice_policy', 'relay' if '/rtc' in endpoints else 'all')
        servers = value.get('rtc_ice_servers', [])
        if policy not in ('relay', 'all') or not isinstance(servers, list) or len(servers) > 4:
            raise ValueError('invalid ICE configuration')
        turn = False
        for entry in servers:
            if not isinstance(entry, dict) or set(entry) - {'urls', 'username', 'credential'}:
                raise ValueError('invalid ICE server')
            urls = entry.get('urls')
            urls = [urls] if isinstance(urls, str) else urls
            if not isinstance(urls, list) or not 1 <= len(urls) <= 4:
                raise ValueError('invalid ICE URL list')
            for url in urls:
                if not isinstance(url, str) or len(url) > 2048 or not re.fullmatch(r'(turns?|stun):[^\s/@]+(?:\?transport=(udp|tcp))?', url):
                    raise ValueError('invalid ICE URL')
            for key in ('username', 'credential'):
                if key in entry and (not isinstance(entry[key], str) or not 1 <= len(entry[key]) <= 1024):
                    raise ValueError('invalid TURN credential')
            turn |= any(url.startswith(('turn:', 'turns:')) for url in urls) and bool(entry.get('username')) and bool(entry.get('credential'))
        if policy == 'relay' and not turn:
            raise ValueError('relay-only WebRTC requires TURN credentials')
    return value


if __name__ == '__main__':
    raw = os.environ.get('GIPNY_BROWSER_CONFIG_JSON', '')
    if not raw and os.environ.get('GIPNY_PAGES_BASE_URL'):
        base = os.environ['GIPNY_PAGES_BASE_URL'].rstrip('/')
        raw = json.dumps({'snapshot_url': base + '/app/snapshots/latest.json', 'transports': ['raw', 'tor']})
    if not raw:
        print('No public network configuration supplied; the WASM client opens with offline storage only.')
        raise SystemExit(0)
    if len(raw.encode()) > 65536:
        raise SystemExit('Browser configuration exceeds 64 KiB')
    try:
        value = validate(json.loads(raw))
    except (ValueError, TypeError, KeyError):
        raise SystemExit('Browser configuration rejected; review the documented public schema (values withheld).')
    Path(sys.argv[1]).write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')
    print('Validated public browser network configuration written.')
