# Optional Office document engine

LibreOffice supplies the native layout engine for the bundled DSH LibreOffice Kit: Word/PowerPoint/Excel to PDF and page images, plus spreadsheet formula recalculation. These operations need a document layout/calculation engine; a ZIP/XML document writer alone does not render an Office file. Standard OpenBot chat uses the minimal DSH SDK, and the existing native file viewer does not directly call LibreOffice. Neither ordinary chat nor creating a DOCX requires installing this component. This change preserves the upstream Office CLI and in-process PDF conversion API; it does not claim a new native Office preview feature.

DSH `0.2.2-rc.5` uses LibreOffice Kit `0.2.3`. The managed Mac build verifies and omits both the native arm64 engine and the WASM engine pulled into the dependency tree by the new kit. The bundled API, CLI and editor resolvers use the verified native component store. Their exact bytes are patched only in the private build snapshot. A mismatched kit, lockfile, file inventory or patch fails the build.

## Install or import

Open Settings → App connections → Office documents. Choose **Download and install**, **Import offline package**, or **Retain from older App**. Installation is explicit; resolving a missing engine never downloads in the background. The UI shows progress and cancellation. Ready means archive/inventory/signature validation and a native DOCX-to-PDF conversion have completed. A failed/cancelled operation does not publish an incomplete component.

For a disconnected Mac, download this exact upstream package on a connected machine, transfer the `.tgz` file, then import it through the native file chooser:

- [Native arm64 package 0.2.3](https://registry.npmjs.org/@deepseek-ai/libreoffice-kit-darwin-arm64/-/libreoffice-kit-darwin-arm64-0.2.3.tgz).
- Archive size is `69748594` bytes (about 69.7 MB).
- SHA-256 is `f3024baecb2d564552362676b70f5718d157e603f45acf61d0139e84c334ea68`.
- The installed engine has 801 files and `161344653` logical bytes (about 161.3 MB).

The importer independently verifies the fixed size, SHA-256/SHA-512 and every expected file, permission and native signature. It rejects links, extra files, unsupported archive entries and changed inputs. The renderer cannot supply a filesystem path. Imported older Apps must contain this exact compatible engine; arbitrary LibreOffice downloads are not accepted.

Components live in a private sibling of the selected profile:

```
<profile-parent>/.openbot-components/<SHA256(canonical-profile-path)[0:32]>/office/
  versions/0.2.3-f3024baecb2d5645/node_modules/@deepseek-ai/libreoffice-kit-darwin-arm64/
```

The store is outside the App and the profile archive tree. Same-profile App updates reuse an installed engine with the same pin. Each profile can hold both `0.1.5` and `0.2.3` side by side, so a rollback can still use the older engine. If Office was already ready, prepare the verified `0.2.3` component before switching Apps to keep conversion available. A corrupt version or interrupted install lock is preserved and blocks replacement. Manual recovery must first check that no consumer or install owns it.

## First upgrade from an App that bundles the engine

The installer must run this hook **before replacing or removing the old App**, with the actual existing selected profile (a missing profile is rejected to catch a mistyped upgrade target). This source repository does not implement the external canonical-App installer; installers integrating this candidate must consume the JSON success receipt and stop unless `readyForAppReplacement` is true. Installing a new bundle alone cannot copy an engine that was already deleted.

```bash
node scripts/preserve-office-runtime.js \
  --from-app /absolute/old/OpenBot.app \
  --profile /absolute/selected/profile --check

node scripts/preserve-office-runtime.js \
  --from-app /absolute/old/OpenBot.app \
  --profile /absolute/selected/profile
```

`--check` is read-only. `canPreserveOffline: true` is only a plan; it does not authorize replacement. The mutating command copies and verifies the old engine, runs a real conversion, publishes atomically and returns `readyForAppReplacement: true`. It does not alter or replace either App or the profile. A ready store is reused. When the old App no longer has the engine, an already-ready store is sufficient. If pre-swap preservation was missed, retain the old App/backup and use **Retain from older App**, or import/download the fixed archive before Office conversion.

## Command-line and in-process consumers

Use the packaged standalone Node (not Electron) and the physical unpacked entry:

```bash
"$APP/Contents/Resources/app.asar.unpacked/node_modules/node-bin-darwin-arm64/bin/node" \
  "$APP/Contents/Resources/app.asar.unpacked/bin/openbot-office.cjs" \
  --profile /absolute/selected/profile capabilities --json
```

The wrapper forwards the pinned kit's `convert`, `render` and `recalculate` arguments, forwards termination, and removes ambient Node injection variables in the child. A direct upstream CLI can set `OPENBOT_OFFICE_RUNTIME_HOME` to the exact component root; the wrapper is preferred for profile selection. In-process Electron consumers share the exact physical resolver configured at App startup. Standalone upstream API consumers use the same explicit root or default profile mapping. Missing/invalid components fail with an actionable Settings message.

## Acceptance boundary

Browser UI tests use the complete renderer with a synthetic bridge and do not prove native IPC, native file choosing or actual conversion. Source manager tests, real download/import/conversion, packaged CLI/API parity, native App restart, signature and release checks are recorded separately in the round-3 evidence. No formal App update or real user data migration is performed by this development task.

The 2026-11-10 signed candidate was also exercised through its actual Electron download action (one uncached pinned HTTPS GET, HTTP 200, 67,261,855 bytes), offline import, virtual/physical in-process API paths, normal shutdown and same-profile restart. Seven CLI conversion/render/recalculation outputs matched the prior engine's decoded content. Independent DSH PDF-preview and archive audits passed. The integrating installer still must execute the first-upgrade pre-swap hook; a tested candidate is not a formal installation receipt.
