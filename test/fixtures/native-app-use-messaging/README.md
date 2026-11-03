# Controlled native messaging fixture v16

This is a real AppKit application prepared for a future, separately coordinated
native AX → driver → qualifier → service acceptance run. Building and signing it
is not evidence that its AX attributes, IME, OCR, input or send workflow work.
It is excluded from the production registry. It has no control server, remote API,
plugin, direct send endpoint or oracle-reading code.

`Fixture.swift` draws and exposes the same retained native views. `profile.cjs` is
an immutable test-only declaration with its own bundle/profile identity; it imports
no synthetic raw data, fake computer, helper hash, identity digest or source tuple.
A future coordinator must compute and independently review the actual helper,
qualifier/profile and signed installation tuple before test-only admission.

## Compile only

Run `./build.sh --output-root NEW_ABSOLUTE_DIRECTORY` from this directory. The
script refuses an existing output directory, compiles for arm64/macOS 14+, stages
`NativeMessagingFixture.app`, signs ad hoc, and runs static plist/signature/link
checks. It never opens, launches, registers, kills or activates any application.
For this preparation, the coordinator explicitly selected a unique internal-disk
scratch below `/Users/mac/Library/Caches/OpenBot/build-runs/`; TMPDIR and module
caches apply only to the compilation command. No global developer-directory or
TMPDIR settings are changed. No external dependencies are installed.

Do not run the App until the parent has obtained its future GUI reservation and
visual review. Future launch arguments are exactly:

```
--scenario empty|draft|ime --result-dir EXISTING_EMPTY_OWNED_ABSOLUTE_DIRECTORY
```

The directory must already exist, have the current UID as owner, be empty and have
no symlink component. The application creates only `oracle.jsonl` there using
exclusive creation, `O_NOFOLLOW` and mode 0600. Unknown/additional arguments fail.
Normal Quit/closing the window flushes and closes the oracle. The oracle is an
independent actual NSTextInputClient-state log for acceptance comparison only;
it must never be read by the driver or qualifier or used to grant input authority.

## AX declaration and actual layout

| Identifier | Role | Parent | Source |
|---|---|---|---|
| root | AXWindow | none | actual opaque NSWindow and window frame |
| account-region | AXToolbar | root | actual native region |
| account | AXStaticText | account-region | drawn `fixture-alice`, AXValue only |
| conversation-region | AXToolbar | root | native region, AXValue `private` |
| conversation | AXStaticText | conversation-region | drawn `fixture-bob`, AXValue only |
| messages | AXGroup | root | actual native message region |
| composer | AXTextArea | root | actual editable NSTextView value/input state |

Every bubble is an actual retained AXGroup view with two actual static-text child
views: `<bubble-id>-text` and `<bubble-id>-ownership`. The ownership label draws and
exports `outgoing`. Their positive-area frames do not overlap. Parent frames
contain their children; root regions and message siblings are separated by gaps.
The fixed-size opaque window starts with two bubbles and accepts at most one new
bubble, so the declared hierarchy has 13 nodes initially and 16 after submission.
Text that cannot fit wholly in the next actual bubble label is refused rather
than truncated. No existing bubble view is recycled or assigned a runtime raw ID.
Raw IDs remain the helper's own AX-reference/session identities.

Children follow the actual subview hierarchy. VisibleChildren includes only
actual nonhidden children wholly inside their actual visibleRect while the
window is visible and not minimized. This reports view inclusion, not external
window occlusion: the unchanged native metadata/occlusion fences must still pass.
The fixture window exposes its four actual content regions as its semantic AX
children; window chrome is outside this controlled content declaration.
`AXSheets` on the window reports its actual `NSWindow.sheets`; non-window views
own no sheets and export an empty list. Runtime AX export remains unverified.

The native bridge's **64-read budget applies to incremental structured raw/owner
AX reads**. The existing legacy tree projection also runs in the same getState
and remains under the original request deadline and the common stricter budget
clock; this is not a claim that all AX API calls together number at most 64.
Unique owner verification plus full-attribute/post-children batches usually cost
three incremental reads per node, giving at most 21 complete raw nodes. This
fixture keeps 16 or fewer and does not change any core budget or qualifier.

## Actual composition and Enter contract

The SDK declares `NSAccessibilityTextInputMarkedRangeAttribute`, but its Swift
overlay lacks the expected static member. `FixtureBridge.m` returns that exact
public SDK constant, avoiding a guessed raw attribute string. The legacy public
`accessibilityAttributeNames`/`accessibilityAttributeValue` methods expose it
because this SDK has no corresponding modern NSAccessibility protocol property.
Those methods are deprecated and produce expected compile warnings. Whether
AppKit actually exports them through cross-process AX batch reads must be tested.
Off-main-thread marked-range requests return no value rather than reading UI
state from the wrong actor.

This fixture-only range contract reads the actual text input client:

- `hasMarkedText() == true`: return the actual `markedRange()` as NSValue.
- `hasMarkedText() == false`: explicitly return `{0, 0}`.

The oracle separately records actual `hasMarkedText` and actual markedRange;
its ordinary no-mark sentinel can therefore differ from the fixture AX clear
contract. NoValue/unsupported/malformed/error must remain unknown in the bridge.
This explicit fixture behavior is not a commercial-App or WeChat claim.

The `draft` scenario initializes an actual unsent NSTextView string. The `ime`
scenario calls the actual `setMarkedText` client method at startup. After startup,
text input uses AppKit normally. A received plain Enter refuses marked, empty,
full-capacity or nonfitting content. Otherwise it adds exactly one visible bubble
from the current complete string and clears the actual composer. Existing bubbles
stay intact. Standard line-break commands retain normal AppKit behavior.

Future acceptance must independently compare the oracle with public AX for empty,
draft and real marked/clear transitions, then exercise the actual signed helper,
OCR, driver, qualifier and service. It must include cancellation/revocation,
identity/focus drift, repeated commit, multiline/emoji/spacing, exact new-bubble
proof and cleanup. No GUI, AX, IME, OCR, service, production-WeChat or installed-App
acceptance is claimed by this preparation.
