# Source provenance

This accepted source snapshot contains OpenBot **0.10.9 developer preview**. It is based on the existing public default branch and preserves its published commit history and release tags. It is not a 1.0 release.

The desktop and Node runtime inputs are copied byte-identically from the reviewed development snapshot:

| Scope | Inputs | SHA-256 |
| --- | --- | --- |
| desktop-source-v1 | 224 | `68ed638352341ad43a3cdbec18c8e558f7c908e28cbef4c0fddff8135e689ebe` |
| node-source-v1 | 113 | `ff2d727f24b575593b4663a5cde1cae06de39197397b4e993c0e29be01a9a523` |

The snapshot includes build helpers, synthetic tests, optional MCP/channel adapters and the experimental Android shell and phone web client. The independent Hub implementation is not bundled. Its reviewed integration inputs are recorded separately from the runtime scopes:

| Scope | Inputs | Exported SHA-256 |
| --- | --- | --- |
| integration-source-v1 | 19 | `10f37331a6712183ddc01bb47747a722c7df259fab3fbccdafa4f4d7918361d3` |

Integration executable code, resources and locks remain byte-identical; its Android guide omits private device receipts. Product guides omit private receipt links. A small set of acceptance tests use portable canonical paths or explicitly supplied private VM inputs; application runtime and permission checks are unchanged.

Internal operational history, personal data, credentials, installation backups, private device and deployment receipts, and unreviewed screenshots are excluded. Their private commit history is not imported into the public branch.

The existing public agent instructions, runtime CI workflow, product website and historical release assets are retained. Android and Hub previews have separate coverage and do not become a complete mobile release through this source update.

The live self-hosted Node → primary Bot → GitHub profile path has been verified, including a completed call audited under the trusted Bot identity. A subsequent restart retained the connection, grants, audit and result history; resubmitting the same external request returned the saved result without another provider call. This validates the profile read only.

This is an accepted source preview, with no new packaged desktop or mobile binary. The desktop authorization panel and automatic token refresh remain unavailable. UI baseline checks pass, while the complete native UI E2E keyboard-navigation assertion is still unresolved. Mac preview packages use ad-hoc signing and are not Apple notarized.
