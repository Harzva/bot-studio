# Mac Computer for Bot Studio

Optional desktop plugin for macOS 14+ and Bot Studio Host API 1.1.0 or newer. PI, DSH and Codex receive the same
`mac_computer` host tool. Installing the package does not enable control. Enable
it through Bot Studio's verified plugin management, then grant the responsible app
Accessibility and Screen Recording permission in macOS if needed.

Use `status`, `list`, then `observe` with an opaque target ID. Before keyboard
input, use `activate` to explicitly approve bringing that exact application
window to the foreground, then observe again. Activation clears all older
snapshots and does not automatically send or retry keyboard input. The host asks
for approval before activation, observation and each input. `click`, `type`, `key` and
`scroll` require a fresh snapshot; one input consumes it. Coordinates are pixels
of the returned window screenshot, including the title bar. Scroll amounts are
1–10 lines. A dispatch receipt is not confirmation of the application's effect;
observe again before continuing. `release`, Stop and turn completion close that
turn's native connection and release the shared Mac lease.

The host rejects stale window geometry, changed focus/content, unavailable
permissions, expired approvals and mismatched plugin generations. It does not
launch applications, implicitly activate other windows, inject global keyboard events or
automatically replay uncertain input. Keyboard delivery checks the exact target
foreground window before each event. Background keyboard delivery is refused.
Native app state can still change asynchronously;
inspect the returned result and fresh observation.

The isolated worker declares JSON operations only. The trusted Bot Studio host
owns app identities, approvals, images, native helper verification and cleanup.
It uses the pinned MIT DSH macOS helper, which adapts selected MIT Cua Driver
modules. See native provenance and notices. The DSH model runtime is not needed.

Build the native package with the repository's
`scripts/build-mac-computer-native.mjs`, copy the resulting helper to
`bin/dsh-cua-native`, then run `node scripts/build-manifest.cjs` in this package.
The manifest hashes that exact binary and records its actual architecture;
publish only through the host's signed plugin release process.
