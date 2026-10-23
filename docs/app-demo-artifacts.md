# Trusted demo artifact publication

`src/app-demo-artifacts.js` exports the asynchronous `publishDemoArtifacts` host bridge and `LIMITS`. It reuses Store's Bot Space, `safeName`, Space path checks and file-viewer resolution; its no-replace temporary-file/link pattern follows `browser-task-files`. `Store.writeFile` is unsuitable here because it writes text and replaces an existing file. No encoder, second media store or database is added.

```js
const { publishDemoArtifacts } = require('./src/app-demo-artifacts');
const receipt = await publishDemoArtifacts({
  store, botId, runId,
  sourceRoot: path.join(store.workDir(botId), 'app-demos', runId),
  artifacts: [
    { kind: 'film', path: path.join(sourceRoot, 'export', 'film.mp4'), sha256: verifiedFilmHash },
    { kind: 'captions', path: path.join(sourceRoot, 'export', 'captions.srt'), sha256: verifiedSrtHash }
  ],
  guard: ({ botId, runId }) => assertCurrentCompletedDemoAuthority(botId, runId),
  signal, // optional AbortSignal
  presentFile: (botId, name) => existingHostPresentFile(botId, name) // optional, may be async
});
```

These objects come from the trusted main host, never model/renderer arguments. The host must verify successful film completion, playable media and authoritative expected hashes beforehand. `guard` is mandatory, called before work and across every asynchronous I/O/callback boundary. It must validate current run/Bot authority and throw or return `false`/`{ok:false}` on cancellation, revocation or stale ownership. The identity passed to it is frozen. The bridge additionally checks the Bot still exists in persisted Store at initial entry, each commit and presentation. It does not choose the active Bot or grant access from a tool-supplied path.

The source root must exactly equal the fixed Bot/run directory above, be canonical, current-user owned and private0700. A run ID uses 1–80 ASCII letters/digits/underscore/hyphen and starts alphanumeric. Both source files must be strict descendants with exact basenames `film.mp4` and `captions.srt`; all directory components must be real directories. Files must be current-user ordinary files with one link, no symlinks or group/world write permission, nonempty and within existing viewer import limits (film200MiB, SRT512KiB). Opening uses `O_NOFOLLOW`; descriptor/path identity, size, timestamps and full streaming SHA are checked. Root and destination identity are rechecked across asynchronous boundaries. This rejects a swapped root, linked path, cross-Bot directory or modified source. Raw AppRecording media stays in its existing store and is not published here.

Both files are staged; source streaming hashes and a full staged-output readback SHA are checked before either becomes public. Each deterministic safe output name includes the run and a Bot/run digest. Publication uses atomic `linkSync`, which refuses existing files or symlinks even for identical bytes. There is no automatic retry/deduplication. Temp files are private, bounded and cleaned; sources are preserved. Each published file is checked through `fileViewer.resolveSpaceFile` and ordinary-file identity before its card is returned. Existing callback convention is `presentFile(botId, name)`; the main host may instead omit it and use returned `cards` for its existing notification path. The bridge does not mutate `bot.files` or messages: the existing presentation/UI persistence path owns that behavior.

The result is `{ok, botId, runId, receipts, cards, code?, message?}`. `cards` contains only `{botId, name, kind}` usable by existing `file:card`, never absolute paths. Each receipt includes `artifact`, safe `name`, `sha256`, `bytes`, `published`, `verified` and `presentation` (`not-requested`, `unknown`, `acknowledged`). A failure **does not undo publication**: inspect these flags before offering a retry. `unknown` means the callback was entered and may already have sent a card before failing. Cancellation before any commit publishes nothing; cancellation after a card preserves its receipt and stops later commits. A published-but-unverified receipt means a post-commit check failed; no card is offered for it. Error messages are deliberately generic so filesystem paths are not exposed.

The destination is exclusively `store.ensureSpace(botId) === store.spaceDir(botId)`. Its path must be canonical with no linked components, owned by the current user and not group/world writable; its inode and permissions are rechecked at asynchronous boundaries. This uses the real Bot Space and cannot select an arbitrary output directory.

The current host viewer classifies MP4 as `video` and SRT as `text` (the SRT mapping was added concurrently by its separate owner). This module always reports the actual resolved kind and does not modify the viewer. It does not prove codec/playback, audiovisual quality, main-Bot entry integration or rendered file cards. Main-host integration and actual media playback remain parent acceptance work. This in-process bridge does not defend against a malicious same-user process modifying files after delivery; the existing viewer rechecks access when opening.

Run `node --test --test-reporter=spec test/app-demo-artifacts.test.js`. Tests verify the mounted 酷狼 UUID before using new owned directories beneath `/Volumes/酷狼/构建产物/OpenBot/app-demo-artifacts-fixtures/`; they clean only their own fixture directory. The film bytes are explicitly **synthetic filesystem fixtures, not real video evidence**. Tests cover Bot/run binding, strict paths/links/permissions/size/hash, cancellation and source mutation across awaits, atomic no-overwrite, concurrent publication, partial receipts and uncertain presentation. No App, capture, AX, camera or real home is accessed.
