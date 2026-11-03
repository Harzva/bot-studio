# Personal runtime and secure connection integration

This integration is based on 736883c and narrowly adopts personal-memory and broker changes from ea5760d1/7f77c7b7 plus the enrolled route prototype. It does not change live credentials, deploy services, modify NAS configuration, or enable a recipient by default. Unrelated synthetic ledger experiments and server deployment/bootstrap scripts remain in the upstream owner tree.

## Personal memory, attention and outbound

Versioned personal memory persists revision/digest provenance. Delete, revise and clear invalidate summaries and pending model-derived output. Desktop native, external, AGUI, queued tasks, API tools and file/asset boundaries use the guarded result paths. Native dependency wrappers preserve the memory guard object.

The existing Data/sync settings gain Messages and reminders. The owner configures an exact recipient ID and HTTPS endpoint (owned loopback HTTP is allowed for fixtures); the default list is empty. Persisting configuration or a reminder requires a native owner confirmation. A model can only invoke `outbound_deliver` / `outbound_status` through the actual `desktopToolContext` actor/run binder. Before sending, the native owner sees the exact Bot, run, destination, operation ID and content; the current output guard is checked both before and after approval. Scope checks, revisioned grants, opaque session handles and durable operation deduplication remain host-owned. SafeStorage encrypts the local authorization-store key; unavailable/basic-text storage fails closed. Revocation and unknown outcomes do not claim a second send occurred.

First-party reminders persist their authored content and occurrence identity, rebind source authority at startup, and appear in the owner inbox. Only a due, authorized occurrence can notify. This is a local reminder service; it does not use the outbound network channel.

## GitHub and OpenBao

The existing Apps GitHub account surface uses host-only account authorization actions. Runtime calls bind actual desktop Bot/run identity. GitHub OAuth, broker pairing, per-Bot permissions, activation, revoke and disconnected cleanup remain distinct states. Credentials never enter renderer projection or model/tool arguments.

The personal harzva SSH tunnel now carries runtime and admin through two private Unix sockets rather than a released/reserved loopback TCP port. A logical loopback endpoint remains only as a stored session identity for compatibility. Runtime requests must use the owned socket inode in a 0700 directory; the code refuses foreign sockets. Synthetic fakeSSH tests verify that an unrelated occupied TCP listener sees no credentials. This is local source integration; no real GitHub OAuth or personal harzva/OpenBao service was contacted or deployed by this task.

## Enrolled LAN priority

The Data/sync preference affects only subsequent new enrolled connections. Off preserves enrollment order. On orders all LAN candidates before mesh candidates. Existing live leases keep their selection; saving failures roll back the switch and disk preference. The actual Python proxy falls back only on TCP connection failure. SSH authentication, host-key, machine, TLS or NodeID failures never retry another route or downgrade to plaintext.

Owner enrollment imports a private, bounded JSON file selected by the native file dialog and explicitly confirms identities. Shape:

```json
{
  "nodeConfigId": "existing-node-id",
  "target": "enrolled-host",
  "hostKeyAlias": "verified-known-host-alias",
  "machine": "64 lowercase hex SHA-256 of the verified /etc/machine-id bytes",
  "nodeId": "verified-openbot-node-id",
  "routes": [{"kind":"mesh","host":"100.64.0.10","port":22},{"kind":"lan","host":"192.168.1.10","port":22}],
  "sshUser": "owner",
  "identityFile": "/absolute/owner-selected/private-key",
  "knownHostsFile": "/absolute/owner-selected/known-hosts",
  "remotePort": 17890,
  "tls": {"ca":"PEM certificate or CA chain","serverName":"verified.service.name","pins":["64 lowercase hex SHA-256 of service SPKI DER"]}
}
```

All example names/addresses are illustrative. Enrollment does not read a real private key; an explicit Connect takes bounded, owned, non-symlink snapshots into a receipt-owned private short TMP. SSH uses no user/system config, no agent forwarding, strict host checking, an exact machine check and a private Unix forward. HTTPS over that forward validates CA, DNS name and one/two pinned service keys before bearer headers; the actual NodeID is then bound. Per-node logical origins and leases fence stale clients on reconnect, enrollment changes or token changes. Old remote pools drain before replacing the transport. Cleanup waits for the child and removes only receipt-owned files; uncertain cleanup is retained and reported.

On the Node side, `node node/index.js serve --tls-config /private/config.json` accepts exactly `certFile` and `keyFile` (absolute owned files) and listens with TLS on loopback. A requested TLS mode never falls back to HTTP. Existing legacy/direct and account-device connections retain their existing separate behavior; only explicitly enrolled nodes use this new route path. No real NAS enrollment has been performed.

## Evidence and remaining acceptance

- `evidence/runtime-final-focused-r6.log`: 528/528 focused production and boundary tests, no skip/cancel.
- `evidence/runtime-main-wiring.log`: actual main route drain/order and native-window approval invalidation.
- `evidence/runtime-security-r5.log`: 20/20 tunnel/owner/actual TLS lease cases.
- `evidence/lan-policy-real-proxy.log`: 8/8 actual Python and owned local sockets, order/fallback/cancellation.
- `evidence/runtime-owner-ui-r4.log`: actual renderer modules backed by real local Config and owner services; persistence, failure rollback, owner cancellation, reminder reopen/revoke. Minimal page fixture, headless Chromium; no Electron/native window.
- `evidence/github-headless-r3/verification.json`: full production renderer, synthetic account bridge, authorization/per-Bot grant/revoke/outage/mobile isolation.

Prior failed fixture runs remain beside successful results. Final all-19 merge, UI-baseline review, packaged isolated profile acceptance and independent visual review remain the release owner's work. Live harzva/GitHub OAuth and real NAS SSH/TLS acceptance require separate authorized service work; local fixture results are not evidence of those services being configured or verified.
