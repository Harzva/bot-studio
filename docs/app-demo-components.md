> Historical component checkpoint. Current public release, runtime acceptance and remaining integration work are recorded in [app-demo-host.md](app-demo-host.md). Hashes/test counts below describe the original checkpoint, not the final release.

# Optional demo components

Base inspected: `7fb619612b9f949c08fa53fe4922d0320e404320` in this isolated tree. This is component preparation, not main-Bot registration, plugin admission, installation or actual OS/media acceptance. No parent-owned host/package/manager/main files were changed by this component task.

`plugins/desktop-capture/demo/index.mjs` exports exactly:

```js
AXClient, createAXAdapters, validateTarget,
createRunner, validatePlan, hashPlan,
createFilePersistence, createRecordingAdapter,
segmentsFromDirector, exportNarration, discoverTools
```

All imports are relative within `demo/` or Node builtins; there are no runtime package dependencies or research/run paths in production modules. Import only defines the API: no helper process, recording, permission request, TTS, directory creation or user-data read occurs. `new AXClient({binary})` explicitly starts a helper; `discoverTools()` explicitly probes installed executables; `createFilePersistence({root})` explicitly accesses an existing private host directory. These are trusted host capabilities, not model-supplied executable/path configuration.

The host must bind existing Bot/task/turn identity, validated selected target (bundleId/pid/processBirth/windowId), real AX locators, permission/lease guard, visible nonmodal Stop, private output root and its **one existing AppRecording**. `createRecordingAdapter` supports source `app` through trusted `resolveOwnRecordingTarget` for this host PID; external `application` uses trusted `resolveRecordingTarget`/targetId. No recorder, Bot database or queue is constructed. Director unknown effects/identity changes pause without replay; persisted interrupted state does not resume actions. Narration keeps two-stage mix/mux and no-overwrite publication; the private compose stage is not exported here.

New lifecycle method only in the copied action module:

```js
client.close(); // original synchronous fence + owned SIGTERM semantics retained
const receipt = await client.closeAndWait({timeoutMs:5000});
// {status:'closed', evidence:{pid,code,signal,exitObserved,closeObserved,
//   physicalExitConfirmed,noProcessSpawned,...}}
```

It observes the same child from construction, waits for its `close`/stdio closure with recorded `exit`, never restarts/replays, and throws `AXProtocolError` code `AX_CLEANUP_UNCONFIRMED` with actual evidence when physical exit/closure is not confirmed by the bounded deadline (integer1–15000ms). A failed spawn can be cleaned only when its close event confirms no PID was created; this is explicit `noProcessSpawned`, not a fabricated native exit. A timeout does not unfence or clear host recording/ownership locks. The host should await this method during exact cleanup rather than treating synchronous `close()` as an exit receipt.

Source provenance root: `/Users/mac/WorkBuddy/2026-10-18-01-38-45/research/app-demo-20261022`. Only production modules/header were adopted; test/live/controller/config/report/package/build scripts were not copied. The compile-time formatter checks already present inside the exact Swift source remain unchanged, and are not executed by the packaged binary or this test task.

| Destination relative to plugin | Accepted source relative to research root | Source SHA256 | Adaptation |
| --- | --- | --- | --- |
| `demo/director/index.mjs` | `director-next/index.mjs` | `00386860fd5f53add749b81c08023b6f50373aae8c338153eea8258256412a01` | Byte-identical. |
| `demo/action/index.mjs` | `action-next/index.mjs` | `29ac32d8c1dbfb1f7581ef6722c0a9ceecab1e5391668ebb46183baf8ffd015a` | Only added async closure observation; source SHA differs. |
| `demo/action/LibprocBridge.h` | `action-next/native/LibprocBridge.h` | `b0d5c59a2820d88b615f2c9992fbb3ce774f5144d92e8de1defd436d23df1fac` | Byte-identical. |
| `demo/adapters/index.mjs` | `demo-adapters-next/index.mjs` | `d3a75519ab9f624c7f02d65ad13e4f8c82d211e454bb9228f0a4d18083499686` | Byte-identical. |
| `demo/adapters/persistence.mjs` | `demo-adapters-next/persistence.mjs` | `b7118a57879d9443994e38e104b57e929ea0151c56a9a6a1be76a30d68ef4efa` | Byte-identical. |
| `demo/adapters/recording.mjs` | `demo-adapters-next/recording.mjs` | `83eaf29fdd685ad8a9f2a66e9411cbc87369f58c006f888583a4c9334345cf4b` | Byte-identical. |
| `demo/narration/index.mjs` | `narration-next/index.mjs` | `838f3d4fc1f17a1f4d017ff565aa958d2418cfffced1c18e6de83d33b725ad37` | Byte-identical. |
| `demo/narration/process.mjs` | `narration-next/process.mjs` | `1f57849ba678657d50abb1535104c736ef4f426613dfcb2f37d282ce2667944d` | Byte-identical. |
| `native/demo-ax.swift` | `action-next/native/AXHelper.swift` | `70ef0a80073b037ff65700ca6ee7fa75ab691d8a4bc9dff3d3f3e8a936df5589` | Byte-identical. |

The native binary is a byte-exact copy of `/Volumes/酷狼/构建产物/OpenBot/demo-ax-runs/depth-4ez6b4dn/demo-ax-helper`, SHA256 **`cc5c1cf8d7ee4a933a0ac59073579ff0c01da6dc10d1a3fa469f2bd3ad0d17d6`**. Its build snapshot `source/AXHelper.swift` matches this `native/demo-ax.swift` SHA `70ef0a80073b037ff65700ca6ee7fa75ab691d8a4bc9dff3d3f3e8a936df5589`. Bridge header is `demo/action/LibprocBridge.h`. No recompilation, AX launch, TCC change or native action occurred here. Final exact-version admission, package inclusion and helper chmod remain the parent owner’s work; no binary installation/publication was performed.

Focused command (no install):

```sh
node --test --test-reporter=spec plugins/desktop-capture/test/demo-components.test.mjs
```

Result: **7pass/0fail/0skip**, 2484.567ms. Verified recursively self-contained dependencies/exact exports/helper hash; fresh import under process/write/user-read denial; strict target/plan validation; deterministic director success/unknown/no replay; own-source adapter with an injected exact recorder; and two actual **Node fixture child** exit/timeout lifecycle checks. Node children prove process cleanup only, not actual AX actions or capture. Fixture output: `/Volumes/酷狼/构建产物/OpenBot/app-demo-components/tests-j2Zzig`. No media/TTS or full product suite was repeated.
