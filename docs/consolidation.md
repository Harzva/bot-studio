# OpenBot 0.12.0 consolidation candidate

This is the 0.12.0 release-candidate source. Package, installation and deployment acceptance are recorded separately; the version number alone does not identify an accepted build.

The candidate combines the native desktop's supervisor permissions and restart handling, Feishu connections, BOT API/MCP and existing local human/AI handoff with the executor router, the unified BOT/project/file workspace, project collaboration and DSH/Magpie support. Existing profiles must retain their permissions and data.

The default main role is “主 BOT” in Chinese and “Memory BOT” in English. One label editor supports global bilingual defaults and per-BOT overrides; names do not grant permissions. Subtle gold and silver avatar badges identify the main BOT and a workspace's group lead. Curved hierarchy connections and a combined handoff list clarify existing relationships. Repeated navigation and installation controls are consolidated without removing stop, authorization or error actions.

The integration is being checked at three separate levels: source tests, isolated desktop interactions and the exact packaged application. Final UI selection and package acceptance remain required before replacing an installed application. Independent candidate test results do not establish that their combination passes.

Desktop pet and BOT bar experiments remain separate pending designs. WorkBuddy integration, real Magpie account verification and additional live channel accounts are not demonstrated by local protocol fixtures.

## Platforms

The desktop candidate targets macOS arm64. Its local package uses ad-hoc signing and is not notarized. An Intel macOS package has not been verified.

Windows has an Electron client scaffold and packaging configuration, but no verified EXE or Windows device result. Android has two distinct lines: a Java preview with debug APKs and historical USB task evidence, and a Kotlin client scaffold without a verified APK. The Java preview's LAN pairing checks do not establish a full LAN model task or validate the Kotlin client. iOS currently has a PWA direction, without a native application package or device acceptance. PWA and mini-program clients also require independent Hub integration and device checks.

Cloud Node, Hub, the documentation website and desktop applications have separate release artifacts. Their versions must be recorded together without treating a website deployment as a client or runtime upgrade.

Human email registration, cross-device login and authenticated digital-BOT takeover are a separate milestone. Existing local handoff is not a multi-user identity service. See [workspace and human-team boundaries](workspaces-and-human-teams.md).

## Portable acceptance inputs

Public test exports use an isolated temporary acceptance root for historical package fixtures and retain package identity checks. Real-account CLI checks require explicit `OPENBOT_NATIVE_LOCAL_CODEX` and `OPENBOT_NATIVE_LOCAL_CLAUDE` executable paths. Optional market checks require a separately reviewed Awesome Bot checkout via `AWESOME_REPO`. Never use a real user profile as an acceptance fixture.
