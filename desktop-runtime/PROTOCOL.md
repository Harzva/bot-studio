# Desktop sidecar protocol 1

One non-root sidecar owns exactly one Bot's Linux desktop. The trusted operator
mounts its private Unix socket directory into the Node service; Node must not
accept runtime addresses from model or renderer input. No public TCP listener,
VNC server, host display, Docker socket, Node home or model credentials are
present. GUI applications are mutually trusted within this one Bot container.
Bot isolation is the container boundary, not X11 display numbers.

`GET /health` returns `ok`, `protocol:1`, `available`, `botId`, `runtimeId`,
`ready`, `sessionId`, `runtimeGeneration`, `viewport`, `width`, `height` and
`capabilities`. `available` describes the installed runtime; product capability
publication additionally requires OpenBot acceptance. `ready` describes a live
session.

All POST bodies require the exact `botId`. Except `/open`, they require the live
`sessionId`. Input endpoints additionally require the current
`runtimeGeneration`. Runtime identity is generated per process; session identity
changes on close/reopen. An endpoint's response includes these identities.

| Endpoint | Additional fields | Result |
| --- | --- | --- |
| `/open` | optional `requestId` | Lazily starts X11, desktop panel and file manager; existing session is reused |
| `/capture` | — | Full 1280×820 PNG `dataUrl`, `mimeType`, dimensions |
| `/act` | `runtimeGeneration`, `requestId`, `action` | Bounded click, type, key or scroll |
| `/launch` | `runtimeGeneration`, `requestId`, `app` | Fixed `editor`, `files`, or `browser` |
| `/reset-input` (alias `/invalidate`) | `runtimeGeneration` | Invalidates immediately, cancels/drains old input, clears keys/clipboard, returns new generation |
| `/close` | `runtimeGeneration` | Invalidates and drains, kills the desktop's process groups |
| `/files` | — | Up to 1000 flat regular files under `/home/desktop/Workspace` |
| `/file/read` | `name` | At most 1 MiB, `dataBase64`, size and SHA-256 |
| `/file/write` | `runtimeGeneration`, `requestId`, `name`, `dataBase64` | Imports at most 1 MiB using exclusive create; never overwrites |

Input `requestId` is 8–100 ASCII letters, digits, underscores or hyphens. Repeated
identical requests return the original promise/receipt without replay. Reusing an
ID for another operation fails. The map is bounded at 10000 entries and then
rejects new inputs until a new session; it never evicts an old ID to permit replay.
Input receipts distinguish `actionOutcome:applied|not-applied|unknown`.
`actionApplied:true` with `unknown` means dispatch began and must not be retried;
the driver must observe again. Physical OS event delivery cannot prove that a
target application's business operation completed.

`/reset-input` increments generation before queueing cleanup. Queued old input
fails at its final dispatch check, and running input processes are interrupted
and drained before reset returns. Closing similarly invalidates before cleanup.
The Node driver also enforces its own observation, actor lease, generation,
permission and action ledger. This internal protocol does not replace those
checks.

UTF-8 text uses clipboard paste, not a full interactive Chinese IME. See
`protocol.js` for the explicit key list. Requests cannot supply programs, argv,
environment variables, filesystem paths, browser debugging ports or arbitrary
shell commands. The browser is a GUI Chromium process with its own profile;
first-batch browser cookies and profiles are not copied.
