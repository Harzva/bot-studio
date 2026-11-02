# WorkBuddy credential bootstrap

This component is adapted from BytePioneer-AI/codex-host, `packages/adapters/workbuddy/src/credential-bootstrap.ts`, retrieved 2026-10-31.

Source: https://github.com/BytePioneer-AI/codex-host/blob/main/packages/adapters/workbuddy/src/credential-bootstrap.ts

License: GNU Lesser General Public License version 3 (LICENSE), incorporating GNU GPL version 3 (COPYING). UPSTREAM.ts preserves the retrieved source. This component and its OpenBot modifications remain LGPL-3.0. The surrounding OpenBot code has its own license.

OpenBot modifications require the native storage binding and field encryption, and clean the temporary IPC directory on SIGTERM/SIGINT while bootstrap is pending. The reusable component ships as editable CommonJS source; OpenBot reads it at launch and passes its source into the selected WorkBuddy Electron process. It does not return native keys or login tokens to OpenBot.

To replace this component, modify preload.cjs with an interface-compatible exported JavaScript string and rebuild OpenBot through its documented managed build entry. The build includes these license texts, corresponding component source and application source. No restriction is imposed on modifying this LGPL component or reverse-engineering it to debug modifications.

