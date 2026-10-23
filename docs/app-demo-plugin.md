> Historical component checkpoint. Current public release, runtime acceptance and remaining integration work are recorded in [app-demo-host.md](app-demo-host.md). Hashes/test counts below describe the original checkpoint, not the final release.

# Optional desktop demo components

The candidate plugin manifest is `@openbot/dsh-desktop-capture@0.2.0`. Its package includes the pure `demo/**/*.mjs` modules, `demo/action/LibprocBridge.h`, `native/demo-ax.swift` and `native/demo-ax-helper`, alongside the existing capture backend/helper. The released0.1.1 archive and trusted catalog are unchanged by this work. Creating a new trusted0.2.0 archive/catalog and real App integration remain separate parent work; this is not a release or live demo acceptance.

## Trusted catalog admission

`DesktopCapturePluginManager` accepts an exact catalog `version` of `0.1.1` or `0.2.0`; ranges and other versions are rejected. Status, receipt checks, package manifest checks, runtime fingerprinting and local bundle installation all use `this.release.version`. For0.2.0 the trusted catalog additionally requires:

```js
demoHelper: { relativePath: 'native/demo-ax-helper', sha256: exactLowercaseSha256 }
```

The existing `helper` remains exactly `native/recording-helper`. Both hashes and the full tree digest are checked before admission. All admitted files remain0400 except these exact pinned helper paths, which are changed to0500. No other file may be executable. The0.1.1 admission path permits only the recording helper executable; it does not gain demo authority by containing similarly named files.

An installed0.1.1 receipt does not match a new0.2.0 catalog. Startup reports failure/not admitted, no new backend is enabled, and no automatic migration/deletion occurs. The user must explicitly import/download the exact new catalog archive. A successful explicit import may create a new bundle while preserving the old tree. Existing0.1.1 behavior with its matching catalog is retained.

## Host lifecycle and lazy API

```js
const backend = plugin.createHostCapture({
  electron, getWindow, getRecordingWindow,
  isDemoBusy: () => appDemoHost?.busy,
  closeDemo: () => appDemoHost?.close()
});
// Main host only; this is not a model tool or renderer API.
const { components, helperPath, capture, guard } = await manager.demoRuntime();
```

`backend.loadDemoComponents()` imports `./demo/index.mjs` on explicit demand and returns `{components, helperPath}`. Import/enable do not create an AX client, inspect permission, enumerate TTS voices, discover media tools or start native processes. Importing the definitions exposes capabilities only; the trusted host must separately validate target identity, consent, plan, lifecycle and actual native work. No callable model path is added.

`backend.busy` includes the injected demo lifecycle (including export), pending screenshot/lazy operations and native recording/capture fences. Disable/uninstall reject busy work. `backend.close()` marks the backend closing, awaits `closeDemo()` first, then drains screenshot/lazy operations and closes recording/capture. Concurrent close calls share one attempt. A `closeDemo` rejection keeps the instance and does not claim recording/capture closed; a later close may retry the same instance. New screenshot/lazy work on this closing backend is rejected. The host's `closeDemo` must only drain its own AX/director/export lifecycle and must **not** close the plugin recursively. Since host close is terminal, the main host recreates it after a successful disable/reenable.

`manager.demoRuntime()` requires an enabled0.2.0 instance and the expected capability. Before and after the lazy await it verifies the same instance, receipt, state and catalog; persisted enabled/bundle identity; the complete immutable tree and both helper hashes; and helper execute permissions. The loader must return the exact pinned helper path and required component exports. The returned `capture` is **the current `instance.capture` MacAppCapture**, with `listApplications`/`resolveRecordingTarget`; it is not a second recorder or the full plugin backend. Existing AppRecording is injected separately.

The returned synchronous `guard()` repeats these identity/state/integrity checks and throws on shutdown, disable/re-enable, replacement or tampering. It is a main-host capability, not serializable authorization. Use it at host dispatch/async boundaries; it performs a full bounded tree/hash check and therefore has filesystem cost. A stale result is never silently rebound to a new plugin instance. Absolute helper paths stay inside trusted host code and must not be returned to a model. Calling demoRuntime on0.1.1 fails with `CAPTURE_PLUGIN_DEMO_UNAVAILABLE`; screenshot/recording compatibility remains intact.

## Offline verification

```sh
NODE_PATH=/Users/mac/WorkBuddy/2026-10-18-01-38-45/work/native-app-observation/node_modules \
node --test --test-reporter=spec test/app-demo-plugin.test.js test/desktop-capture-plugin-manager.test.js
```

The new tests verify 酷狼 UUID `E5044FBA-A5A7-3437-8953-7D9124EB9EBC` before creating private owned fixtures below `/Volumes/酷狼/构建产物/OpenBot/app-demo-plugin-fixtures/`. They install synthetic tiny bundles and inert helper bytes through the existing real DSH admission/runtime, verify deferred component loading and same-instance guards, exact version/pin/mode checks, busy export, close failure/retry, asynchronous state changes and explicit upgrade behavior. A guarded import test denies child-process and Electron permission access while loading the actual candidate definitions. These are component tests; they do not execute native AX/capture, TTS/media tools or an App and do not prove real media or visible demo outcomes. Legacy manager tests are also run with their existing isolated fixtures. No real home, canonical App, public archive or catalog is modified.
