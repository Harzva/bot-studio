# Source provenance

This public snapshot consolidates OpenBot **0.12.0 release candidate** on the existing public history. Runtime/UI freeze commit: `3d8877b64f25caffc24a4004876be06667708970`.

Acceptance-only harness alignment: `425cf146658cf55a97541376f95c7a8fac34746d`; runtime bytes remain identical to the freeze above.

| Runtime scope | Inputs | SHA-256 |
| --- | --- | --- |
| Current desktop build, including three Feishu transport files | 415 | `cf13ae9dfed260451ef45a57ec8fd473865e906129e3283afc6278fea0f55333` |
| Legacy exporter desktop scope | 412 | `595152e739db89eb03c0f7fd340e71662c486ffac941cf539fca28b06546be6a` |
| Node | 214 | `285c4218b46a3512161448f94c6a19bb6a2654e2d373167ba24a6c5bee4045de` |

The current desktop fingerprint includes three Feishu files beyond the legacy exporter desktop scope. The integration and desktop sidecar manifests additionally verify their respective byte identity. Public runtime inputs match the reviewed source byte for byte; acceptance-only portability changes do not change runtime behavior.

Website **0.1.16** uses the reviewed immutable artifact, source commit `3d8877b64f25caffc24a4004876be06667708970`, artifact SHA-256 `ec4139c78ec928afa52e2544db567cf5c53db89d747b80804715c34999fc8008`, publication manifest SHA-256 `052d6bf702cc20b3c84d140e6924ae9c1761165c845f56c93b8f3141c667d204`. GitHub Pages and the self-hosted website use these same static files.

Mac arm64 is a release candidate with ad-hoc signing and no notarization. There is no verified Windows EXE, Android Kotlin APK, or iOS IPA for this release. Human email registration, cross-device login and authenticated takeover are deferred. Local browser, model and channel fixtures do not certify real provider accounts. Website previews do not establish native mobile device acceptance.

Private Git history, credentials, personal data, local execution service controls, backups, and internal audit/conversation records are excluded. Existing public agent instructions, runtime CI, publication workflow, history, tags and unrelated public-only files are preserved.
