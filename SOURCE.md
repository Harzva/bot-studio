# Source provenance

This snapshot consolidates OpenBot **0.12.0 developer preview** on the existing public history. The native desktop combines supervisor permission and recovery handling, Feishu connections, BOT API/MCP, teams, the executor router, the unified BOT/project/file workspace, project collaboration, and DSH/Magpie support.

The public checkout matches the actual candidate's runtime inputs byte for byte:

| Build scope | Inputs | SHA-256 |
| --- | --- | --- |
| Desktop, including three Feishu transport files | 413 | `dcec77f19c765a9163df938fd4101b029f2d7ee23aa080086eb0692063212194` |
| Node | 213 | `086a4ae96d3134ec539e3ffe93c9d752a7e9a401cc834444353956ed8a7bee8d` |

The legacy exporter desktop scope covers 410 inputs; the three Feishu transport files are additionally covered by its integration manifest and the current build fingerprint. Desktop sidecar files also have a separate byte-identity manifest. Guides omit private operational receipts. Acceptance-only paths are made portable without changing application runtime, permission checks, or test assertions. The credential-free supervisor role template is included with its tests.

Source tests, actual isolated Mac package tests, and UI review are distinct checks. Browser/model/channel protocol fixtures do not establish access to real provider accounts. Mac arm64 packaging uses ad-hoc signing and is not notarized; Intel Mac, Windows, Android, iOS, and mini-program releases need independent package/device acceptance. The two Android code lines must not share claimed device results. Desktop-pet and other unfinished parallel designs are not part of this release.

Website **0.1.15** includes the actual 0.12.0 renderer with synthetic demo data. The published static snapshot is frozen and hash-verified; GitHub Pages and the self-hosted website use the same files. Its narrow-screen desktop preview does not certify a native mobile application. Website download cards refer only to already published release assets.

Private Git history, personal data, credentials, backups, local execution controls, and internal conversation/audit records are excluded. Existing public agent instructions, runtime CI, historical release assets and unrelated public-only files are preserved. See [consolidation scope](docs/consolidation.md) for platform limits.
