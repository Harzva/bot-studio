# Local application control with Cua

OpenBot integrates the official Cua Driver 0.38.0 through `@trycua/cua-driver` and its private embedded host. This candidate supports macOS arm64. It preserves the existing DSH Mac tools and browser tools.

In a local native-agent Bot, enable tools (or use an eligible workspace binding), choose **Local apps (CUA)** in the chat input toolbar, enable it for the next message, then send the task. The choice clears after sending. The first execution verifies the bundled runtime and actual macOS permissions. This first integration exposes CUA only through the explicit native computer-use turn; ordinary/API Bot tool loops do not receive it.

CUA operates existing local application windows, including the user's signed-in browser window. It does not copy cookies, grant existing-profile CDP access, restart the browser, or replace remote browser profiles. The separate browser mode retains its existing isolated browser behavior.

Use structured browser or application tools when available; use actual accessibility elements for native windows; use screenshots and pixel actions when a useful element tree is absent. These routes complement each other. An unsuccessful or uncertain action must not silently switch strategies or replay. Pixel keyboard input uses one official focus-and-keyboard call, an explicit delivery mode, a fresh screenshot/geometry check and a one-use OpenBot observation. Its capture identity is not atomically consumed by the upstream keyboard API, and OpenBot does not claim otherwise.

Every window observation and input goes through the host's approval and scope checks. Approval identifies the application, window and complete action. The official driver and legacy backend share one computer lease inside this OpenBot host. Cancellation revokes the turn, stops its owned driver, and confirms physical exit before releasing control; failed cleanup fences further input. The host persists content-free driver exit receipts separately from action results. A CUA native turn defaults to a bounded ten-minute execution budget, including approval waiting; observations still expire after sixty seconds and are never refreshed by approval. Input acknowledgements are not business completion. Re-observe to check the result. OpenBot requests native-size PNG frames to avoid the upstream 0.38.0 thumbnail focus-precheck mismatch, and proves both axes against the reported backing scale. PNGs are limited to 4 MiB. When a native frame cannot be proved, a same-snapshot AX observation can remain usable with an explicit degradation reason, while pixel input stays unavailable; there is no automatic resize fallback. `list.query` filters application names.

The official channel is private to the host, with an allowlist of window operations. Models cannot choose executable paths, raw sockets, PIDs, sessions, lifecycle methods or arbitrary scripts. This is a tool boundary, not an OS sandbox against an unrestricted process running as the same user.

## Reproducible distribution

Run the project's managed macOS build entry. `scripts/prepare-cua-runtime.js` verifies the existing binary or downloads the fixed official release into that build's scratch directory, checks the archive and binary SHA-256 and the original Cua signing identity, then places the runtime in `vendor/cua-driver/`. The binary is excluded from Git. The build unpacks executable/native modules and preserves their bytes and original signatures. No global installer or automatic updater is used; embedded telemetry and update checks are disabled.

Upstream source: https://github.com/trycua/cua/tree/85e2b1318bd77ccf3cfa88ccdf875a4bb7eaed19

Driver and SDK: MIT; Node compatibility runtime and @ubjs components: MPL-2.0. See `vendor/cua-driver/` notices and `THIRD_PARTY_LICENSES.txt` for corresponding sources. The unrelated Nightly OpenBot application is not included.

`yb2460/harness-anything` is a complementary collection of application-specific tools. Its WPS/Office integration directly uses Windows COM objects; that is a different interface from CUA's general window/accessibility/pixel control, not a replacement for it. No harness-anything code or Windows COM support is bundled by this change.
