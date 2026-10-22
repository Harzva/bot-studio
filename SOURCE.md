# Source provenance

This snapshot carries the OpenBot **0.12.3 desktop UI patch** on the merged 0.12.0 consolidation. Product commit: `47c39b2700c801e70c7fbf4705c20395f5b5e9eb`; reviewed UI freeze: `d1ae653`.

| Runtime scope | Inputs | SHA-256 |
| --- | --- | --- |
| Desktop, including Feishu transport | 418 | `ac326f3788b749774d290f6fce274881a7a3b3d986c5bfde3973498f56f77604` |
| Node inputs in this source snapshot | 214 | `96023b893fe7943149b513476c41622409071672fcf19d7299547757c360e3f9` |

Runtime inputs match the reviewed local source byte for byte. Acceptance-only portability changes do not change runtime behavior. The patch adds persisted request-ID copy, a resizable avatar sidebar, and settings back navigation. It excludes independent JEV and classifier candidates.

The cloud Node deployment remains **0.12.0**, source `285c4218b46a3512161448f94c6a19bb6a2654e2d373167ba24a6c5bee4045de`. The new Node input digest above reflects package metadata changes; this desktop patch does not claim a new cloud deployment.

Website **0.1.16** uses the reviewed immutable artifact, source commit `3d8877b64f25caffc24a4004876be06667708970`, artifact SHA-256 `ec4139c78ec928afa52e2544db567cf5c53db89d747b80804715c34999fc8008`, publication manifest SHA-256 `052d6bf702cc20b3c84d140e6924ae9c1761165c845f56c93b8f3141c667d204`. GitHub Pages and the self-hosted website use these same static files.

Mac arm64 is a release candidate with ad-hoc signing and no notarization. There is no verified Windows EXE, Android Kotlin APK, or iOS IPA for this release. Human email registration, cross-device login and authenticated takeover are deferred. Local browser, model and channel fixtures do not certify real provider accounts. Website previews do not establish native mobile device acceptance.

Private Git history, credentials, personal data, local execution service controls, backups, and internal audit/conversation records are excluded. Existing public agent instructions, runtime CI, publication workflow, history, tags and unrelated public-only files are preserved.
