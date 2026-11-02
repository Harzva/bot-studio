# Desktop sidecar protocol 1

One non-root shared-host supervisor manages multiple runtimes. Each runtime owns
one Bot's X display, private application/browser home, and Unix socket. A socket
is a routing endpoint, not a VM/container. Node and the supervisor read the same
operator-owned mapping. Model and renderer requests cannot choose addresses.

The OS, software and configured workspace are shared. Each display has its own
Xauthority, D-Bus session, temporary directory and Chrome user-data-dir. These
are session/lifecycle boundaries, not hostile-code or same-UID security isolation.
No public desktop TCP listener, VNC or CDP endpoint is added. GUI process
environments do not inherit Node/API credentials or SSH agents.

`GET /health` returns `ok`, `protocol:1`, `available`, `botId`, `runtimeId`,
`ready`, `sessionId`, `runtimeGeneration`, `viewport`, `width`, `height` and
`capabilities`. `available` describes the installed runtime; product capability
publication additionally requires OpenBot acceptance. `ready` describes a live
session.

All POST bodies require the exact `botId`. Except `/open`, they require the live
`sessionId`. Input endpoints additionally require the current
`runtimeGeneration`. Runtime identity is generated per Bot runtime; session identity
changes on close/reopen. An endpoint's response includes these identities.

| Endpoint | Additional fields | Result |
| --- | --- | --- |
| `/open` | optional `requestId` | Lazily starts Xvfb, private D-Bus and xfwm4; existing session is reused |
| `/capture` | — | Full 1280×820 PNG `dataUrl`, `mimeType`, dimensions |
| `/act` | `runtimeGeneration`, `requestId`, `action` | Bounded click, type, key or scroll |
| `/launch` | `runtimeGeneration`, `requestId`, `app` | Fixed `editor`, `files`, or `browser` |
| `/reset-input` (alias `/invalidate`) | `runtimeGeneration` | Invalidates immediately, cancels/drains old input, clears keys/clipboard, returns new generation |
| `/close` | `runtimeGeneration` | Invalidates and drains, terminates only processes owned by this desktop session |
| `/files` | — | Up to 1000 flat regular files under the configured shared workspace |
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
the Node built-in browser profile is not copied or opened concurrently. Profiles persist after desktop close/reopen.
