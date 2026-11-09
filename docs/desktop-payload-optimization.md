# Desktop payload optimization

This change continues the compatible Zod deduplication at `00f720a`, based on
the installed native UI release 1.0.32. It preserves current executors and
offline runtimes. It does not install over the formal App or migrate profiles.

## Changes

- Five DSH command-line consumers now share the same Commander 15.0.0 package
  through npm's ordinary hoisted lock layout. The build-only Postject consumer
  retains its own 9.5.0. No dependency declaration or effective consumer version
  changes; four duplicate copies (829,472 bytes) are removed.
- Cloud deployment now materializes `vendor/` from the same versioned files
  shipped for desktop use, rather than embedding a second mirror under
  `cloud-resources/vendor/`. The source payload retains its old remote layout,
  complete file hashes and portable `file:vendor/*.tgz` dependencies. Missing,
  altered or linked input fails before upload. See `cloud-resource-dedupe.md`.
- Only the private Mac arm64 production snapshot omits Node 22.23.3's
  `include/` directory and node-pty 1.2.0-beta.15's five other-platform prebuild
  directories. This removes 83,110,229 bytes / 2,741 files. Source dependency
  installations and cloud npm installation retain their full packages.
- The omission policy pins exact npm versions, archive integrity, and both the
  removed and retained path/size/SHA inventories. Every input is checked before
  removal. Build metadata records the inventory; release validation rejects a
  missing runtime file, a rewritten manifest hiding it, extra ASAR entries or
  a physical native binding that would override the intended load path. The
  existing node-pty ASAR compatibility patch, Mac binding/helper, standalone
  Node binary, licenses and package metadata remain unchanged.

The policy intentionally has no broad `*.map`, `*.d.ts`, source, license or
arbitrary optional-dependency deletion rule. Updated package contents stop the
build for review. The Node headers are development inputs for building Node
addons, not used by the App's supported runtime/prebuilt plugin setup. This
does not introduce or claim a native source-addon compiler inside the App.

## Large components and installation boundaries

| Component | Current role | Decision |
| --- | --- | --- |
| Standalone Node executable, 112.9 MB | Default DSH, desktop plugins, native tool bridges | Keep in the App. Removing it would break existing execution without a reliable replacement. |
| LibreOffice engine, 153.2 MB | DSH Office conversion and document preview | Best future sidecar candidate. Current macOS loader requires its matching native package; no automatic runtime installer or Mac WASM fallback exists in this version. Keep until first-use setup, offline import, upgrade retention and DOCX/PPTX/XLSX behavior pass. |
| CUA executable/native SDK | Native computer control with pinned vendor signature | Remove its cloud duplicate only. A complete optional sidecar could use the existing desktop plugin delivery, but requires verified path/signature, existing-user migration, permissions, offline import and cancellation before removing bundled bytes. |
| Sherpa native runtime, 34.1 MB | Hardware speech plus DSH SenseVoice | Keep both consumers working. ASR/VAD/KWS models already live outside the App with SHA/size validation. Optionalizing the shared runtime needs the same preparation path for both consumers. |
| Playwright SDK, 13.4 MB | Cloud/Node browser and desktop benchmark features | Keep SDK. It does not bundle Chromium in this App; browser preparation is already external. |
| Screen/audio capture plugin | User-selected capture | Already installed separately through the existing plugin mechanism; release validation continues to reject bundling its implementation in the main App. |
| Local MLX TTS environment/model | Existing local voice option | Already prepared outside the App. Do not remove or relocate existing user model caches. |

Network-only first use would change offline behavior. This round therefore
does not turn an already working feature into a download requirement. It
reuses existing optional component mechanisms rather than adding another
installer or runtime owner.

## Validation

Focused tests cover real bundled Node execution and Mac PTY output/exit,
unchanged retained files, tampered inventories, links, missing runtime files,
and alternative native load paths. Cloud tests cover real tar payload files,
archive hash, portable local npm archives and invalid/missing layout rejection.
An independent reviewer reproduced two initial guard gaps and verified their
fixes with fresh/stale manifest and physical/ASAR counterexamples.

The final candidate must also pass the unchanged 500-file native UI baseline,
managed SanDisk build, source/dependency release checks, strict code signature,
actual packaged DSH/PTY execution and cloud payload verification. Candidate
measurements and precise verification results are recorded with the delivery
evidence; source tests do not imply full GUI or real-provider acceptance.
