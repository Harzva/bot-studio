# Source provenance

This branch contains the OpenBot **0.10.17 native source preview**, prepared on top of the existing public `main`. It includes the native browser bridge, next-message browser selection, bilingual desktop UI, chat navigation improvements and the Linux desktop sidecar source. It is not a 1.0 release or a newly packaged desktop release.

## Reproducible runtime inputs

The application runtime inputs remain byte-identical to the reviewed development snapshot:

| Scope | Inputs | SHA-256 |
| --- | --- | --- |
| desktop-source-v1 | 266 | `60dff89125c418fef419a8e190ee4895f0865b6267b7ecb6dc67234cc7cc2a6f` |
| node-source-v1 | 139 | `9ce17dbdb55d7f472da9f7ca0939fa445f08789f3f9fcf3a0182044ab4ceb3d1` |

Compute these scopes with `src/build-fingerprint.js`. The five `desktop-runtime/` sidecar files are exported byte-identically and reviewed separately; the older desktop and Node fingerprint scopes do not cover that directory. Integration adapters and the frozen experimental Android shell retain their separate scope. No complete mobile or Hub release is implied.

The public website, its screenshots and deployment workflow, contributor instructions and runtime CI are retained from public `main`. Existing Node application authorizations, GitHub actions, Bot grants, audit and external-request deduplication remain connected. Docker deployment retains the passphrase, GitHub client ID and explicit integration flags. The desktop authorization panel and automatic token refresh remain unavailable.

## Validation

- Complete `npm test`, including 986 core cases and the additional suites. The browser suite retains one existing skip.
- 101 browser-bridge and UI choice tests; 43 UI-baseline tests. The guard is followed by real interaction and visual review.
- Application authorization tests and real shell subprocess fixtures cover the Node deployment flags. Linux-specific real-flock cases retain their platform skips on macOS.
- Actual isolated Electron: keyboard navigation, reading layout and motion; the same strict browser suite in development and in this public candidate. Normal pointer approval/deletion, cancellation, quotas, budgets, ordinary chat without browser MCP, durable terminal replies and stale-snapshot preservation are verified.

Browser acceptance uses an owned deterministic Codex-shaped CLI and a local test page. It exercises real Electron, IPC, the stdio MCP proxy, host policy and browser, without calling a live model or using a personal account. Claude/ACP adapters have protocol/unit coverage; this is not a live provider or Windows OS acceptance. The Mac host system desktop remains unconnected; Linux deployment requires explicit administrator configuration and per-Bot permission.

## Publication boundary

The tracked-file exporter is documented in [the export policy](scripts/PUBLIC-SOURCE-POLICY.md). Product guides omit internal receipt links; a small set of acceptance tests use portable paths or explicit owned-fixture inputs. No runtime permission check, assertion or browser action is removed by export.

Internal development commit history, worklogs, operational handoffs, private screenshots, credentials, personal conversations, installation backups and device/deployment receipts are excluded. This is a new public snapshot commit, preserving existing public history and release assets. No release binary, website deployment, production service change or local installation is performed by this source publication.
