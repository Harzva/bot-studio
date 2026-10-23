# App demo host lifecycle verification

Run from the candidate source with the existing dependency tree read-only:

```sh
NODE_PATH=/Users/mac/WorkBuddy/2026-10-18-01-38-45/work/native-full-integration/node_modules node --test --test-reporter=tap test/app-demo-host.test.js
```

The suite checks the mounted 酷狼 UUID before creating any fixtures. Each test owns and removes one `case-*` directory under `/Volumes/酷狼/构建产物/OpenBot/app-demo-host-tests/`; it never removes the shared parent. Test runs may keep their own logs under that parent.

The host, Store, AppRecording, director, file persistence, recording adapter, director-to-narration segment calculation, and private artifact publication are actual candidate modules. AX responses, native recorder sessions, tool discovery, and narration export are controlled fakes. The MP4/JPEG header fixtures and exported film text are synthetic and are **not playable-media, capture, microphone, audio mixing, speech, timing synchronization, real native child, or installed App evidence**. No AX binary, Electron capture permission, `say`, FFmpeg, real application action, canonical App, user profile, or production service executes.

Coverage includes both own-window and explicitly selected external-window workflows; exact Bot/turn/target/director hash and approval refs; durable state readback; no action or recording before approval; immutable single-use contracts; persisted-plan tampering; foreign Bot/turn; missing approval; unseen, protected and unknown-security controls; Stop while inspection/action/export is pending; helper-work draining; exact recording cleanup; prevention of file publication after cancellation, turn revocation and plugin replacement; stale cleanup isolation from a subsequent Bot recorder; and retained host/native fences until physical cleanup retry succeeds.

The host suite validates the trusted host approval contract. Full policy/UI approval admission is exercised separately by the tools/policy suites. It does not claim that a tool caller can manufacture a policy approval.

The initial fixture-only failure omitted native audio sample metadata and was rejected by the real director because adapter evidence contained undefined values. The fixture was corrected to supply the native result shape; no product assertion was weakened.

The final full run passed 14/14 against the controlled-start implementation; log and receipt: `/Volumes/酷狼/构建产物/OpenBot/app-demo-host-tests/host-run-6eyfy6ak/`. A subsequent targeted run passed 3/3 after adding the fifteenth preflight test and same-promise assertions to the action/export Stop cases. Thus all 15 current cases have passed; this is not a claim of one combined 15-case invocation.

The controlled-start regressions distinguish a cancelled pending start whose exact private reservation is physically closed (host becomes available) from a truly uncertain native start (both recorder and host remain fenced until exact backend cleanup succeeds). The real `AppRecording.startControlled` capability captures the reservation before awaiting native-ready; neither tests nor host adopt a mutable global active recording as cleanup authority. Known permission preflight failure starts no native work and leaves no fence.

Three additional native-control contract cases passed (3/3, no full-suite rerun): `/Volumes/酷狼/构建产物/OpenBot/app-demo-host-tests/host-controls-620bmuu6/test.log` and sibling `receipt.json`. The suite now contains 18 cases; the latest three specifically verify snapshot-derived labels rather than model narration, referenced-ID deduplication and exclusion of unreferenced controls, role/title/description caps, frozen control entries, SHA coverage and exact persisted readback, rejection of changed saved labels, redaction of condition-only secure/unknown controls, the AXDescription read/status/string requirements, continued refusal to act on a protected control, and rejection of oversized pretty JSON before creating `plan.json`. The size fixture keeps the incoming model draft under 65536 bytes and exceeds the saved 131072-byte limit through native metadata, exercising the distinct persisted-size boundary.
