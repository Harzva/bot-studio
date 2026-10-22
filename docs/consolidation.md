# OpenBot 0.12.3 desktop consolidation

This is the 0.12.3 desktop source, extending the merged 0.12.0 release candidate with message copying, a resizable avatar sidebar and settings back navigation. Package, installation and deployment acceptance are recorded separately; the version number alone does not identify an accepted build.

The candidate combines the native desktop's supervisor permissions and restart handling, Feishu connections, BOT API/MCP and existing local human/AI handoff with the executor router, the unified BOT/project/file workspace, project collaboration and DSH/Magpie support. Existing profiles must retain their permissions and data.

The default main role is “主 BOT” in Chinese and “Memory BOT” in English. One label editor supports global bilingual defaults and per-BOT overrides; names do not grant permissions. Subtle gold and silver avatar badges identify the main BOT and a workspace's group lead. Curved hierarchy connections and a combined handoff list clarify existing relationships. Repeated navigation and installation controls are consolidated without removing stop, authorization or error actions.

Acceptance is recorded at three separate levels: source tests, isolated desktop interactions and the exact packaged application. Final UI selection and package acceptance remain required before replacing an installed application. Independent candidate test results do not establish that their combination passes.

## Platforms

The desktop candidate targets macOS arm64. Its local package uses ad-hoc signing and is not notarized. An Intel macOS package has not been verified.

Windows has an Electron client scaffold and packaging configuration, but no verified EXE. A physical Windows 11 PC has passed nine scoped Node HTTP and headless Chrome checks with Mac coordination, including authorization, idempotency, task results and disconnect recovery. These checks used an owned synthetic model and do not certify the Windows desktop client UI. Android has two distinct lines: a Java preview with debug APKs and historical USB task evidence, and a Kotlin client scaffold without a verified APK. The Java preview's LAN pairing checks do not establish a full LAN model task or validate the Kotlin client. iOS currently has a PWA direction, without a native application package or device acceptance. PWA and mini-program clients also require independent Hub integration and device checks.

Cloud Node, Hub, the documentation website and desktop applications have separate release artifacts. Their versions must be recorded together without treating a website deployment as a client or runtime upgrade.

Human email registration, cross-device login and authenticated digital-BOT takeover are a separate milestone. Existing local handoff is not a multi-user identity service. See [workspace and human-team boundaries](workspaces-and-human-teams.md).

## Portable acceptance inputs

Public test exports use an isolated temporary acceptance root for historical package fixtures and retain package identity checks. Real-account CLI checks require explicit `OPENBOT_NATIVE_LOCAL_CODEX` and `OPENBOT_NATIVE_LOCAL_CLAUDE` executable paths. Optional market checks require a separately reviewed Awesome Bot checkout via `AWESOME_REPO`. Never use a real user profile as an acceptance fixture.
