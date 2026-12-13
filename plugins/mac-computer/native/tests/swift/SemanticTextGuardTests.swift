// Native event construction only; no helper process, desktop events, AX attribute requests or GUI.
import Foundation
import ApplicationServices
import Testing
@testable import CuaNative

private func textState() -> JSONValue {
    .object(["role": .string("AXTextArea"), "subrole": .null, "identifier": .string("owned-text"),
        "bounds": .array([.number(10), .number(20), .number(600), .number(1000)]),
        "focused": .bool(true), "enabled": .null, "enabledAvailability": .string("unsupported"),
        "valueWritable": .bool(true), "selectionWritable": .bool(true), "valueComplete": .bool(true),
        "value": .string("a😀b"), "selectedRange": .array([.number(1), .number(2)]), "selectedText": .string("😀")])
}
private func replacing(_ state: JSONValue, _ key: String, _ value: JSONValue) -> JSONValue {
    var fields = state.object!; fields[key] = value; return .object(fields)
}
@Test func semanticTextRejectsEveryFirstEventPreconditionMutationWithoutInput() throws {
    let expected = textState()
    #expect(SemanticTextGuard.eligible(expected))
    let changes: [(String, JSONValue)] = [
        ("value", .string("z😀b")), ("selectedText", .string("different")),
        ("selectedRange", .array([.number(0), .number(1)])), ("identifier", .string("replaced")),
        ("role", .string("AXCanvas")), ("subrole", .string("AXSecureTextField")),
        ("bounds", .array([.number(11), .number(20), .number(600), .number(1000)])),
        ("focused", .bool(false)), ("enabled", .bool(false)), ("enabledAvailability", .string("unavailable")),
        ("valueWritable", .bool(false)), ("selectionWritable", .bool(false)), ("valueComplete", .bool(false))]
    for (key, value) in changes {
        var events = 0
        let keyboard = KeyboardInput(textEventInterval: 0, postEvent: { _, _ in events += 1 })
        do { try keyboard.typeText("x", to: 123, beforeEventState: { dispatched in
            try SemanticTextGuard.validate(expected: expected, current: replacing(expected, key, value), dispatched: dispatched)
        }); Issue.record("Unexpected semantic dispatch: \(key)") }
        catch let failure as NativeFailure { #expect(failure.inputDispatched == false) }
        #expect(events == 0)
    }
}
@Test func semanticTextFullComparisonRemainsUntilActualFirstPost() throws {
    var checks = 0, events = 0
    let expected = textState(), keyboard = KeyboardInput(textEventInterval: 0, postEvent: { _, _ in events += 1 })
    do { try keyboard.typeText("x", to: 123, beforeEventState: { dispatched in
        checks += 1
        // Inject a value change after admission/check but before the very first post.
        let current = checks < 3 ? expected : replacing(expected, "value", .string("z😀b"))
        try SemanticTextGuard.validate(expected: expected, current: current, dispatched: dispatched)
    }); Issue.record("Race was not rejected") }
    catch let failure as NativeFailure { #expect(failure.inputDispatched == false) }
    #expect(checks == 3); #expect(events == 0)
}
@Test func semanticTextAllowsSelfContentChangesButStopsFollowingDownEventsOnFocusLoss() throws {
    let expected = textState(); var events = 0, down = 0
    let keyboard = KeyboardInput(textEventInterval: 0, postEvent: { event, _ in
        events += 1; if event.type == .keyDown { down += 1 }
    })
    do { try keyboard.typeText("xy", to: 123, beforeEventState: { dispatched in
        var fields = expected.object!
        if dispatched { fields["value"] = .null; fields["selectedRange"] = .null; fields["selectedText"] = .null; fields["valueComplete"] = .bool(false) }
        if events >= 2 { fields["focused"] = .bool(false) }
        try SemanticTextGuard.validate(expected: expected, current: .object(fields), dispatched: dispatched)
    }); Issue.record("Focus loss was not rejected") }
    catch let failure as NativeFailure { #expect(failure.inputDispatched == true) }
    #expect(down == 1); #expect(events == 2)
}
@Test func semanticTextRejectsControlFormatAndShortcutInputs() throws {
    for text in ["\n", "\r", "\t", "\u{0000}", "\u{007f}", "\u{0085}", "\u{200d}", "\u{2028}", "\u{2029}", ""] {
        #expect(throws: NativeFailure.self) { try SemanticTextGuard.validateInsertion(text) }
    }
    try SemanticTextGuard.validateInsertion("owned😀text")
    for key in ["tab", "return", "save", "a", "home", "delete"] { #expect(throws: NativeFailure.self) { try SemanticTextGuard.validateKey(key, modifiers: []) } }
    for modifier in ["command", "control", "shift", "option", "fn"] { #expect(throws: NativeFailure.self) { try SemanticTextGuard.validateKey("left", modifiers: [modifier]) } }
    try SemanticTextGuard.validateKey("left", modifiers: []); try SemanticTextGuard.validateKey("right", modifiers: [])
}
@Test func semanticTextRejectsMalformedAndIncompleteUTF16Selection() {
    for range in [JSONValue.array([.number(2), .number(1)]), .array([.number(-1), .number(0)]), .array([.number(0.5), .number(1)]), .array([.number(100), .number(1)]), .null] {
        #expect(!SemanticTextGuard.eligible(replacing(textState(), "selectedRange", range)))
    }
    #expect(!SemanticTextGuard.eligible(replacing(textState(), "enabledAvailability", .string("reported"))))
    let reported = replacing(replacing(textState(), "enabled", .bool(true)), "enabledAvailability", .string("reported"))
    #expect(SemanticTextGuard.eligible(reported))
}
private let owner = ProcessIdentity(pid: 123, startedSeconds: 1, startedMicroseconds: 2)
private func nativeSnapshot(_ id: String, at: UInt64 = 1, referencePID: Int32 = 123) -> NativeSnapshot {
    NativeSnapshot(id: id, scope: SnapshotScope(appHandle: "owned", windowID: 42),
        elements: [2: AXUIElementCreateApplication(referencePID)], semanticText: [2: textState()],
        windowBounds: WindowBounds(x: 0, y: 0, width: 800, height: 600), capturedAtNanoseconds: at,
        owner: owner, executablePath: "/owned/executable")
}
@Test func semanticSnapshotsKeepOriginalReferenceAndConsumeOnceIncludingRefusals() throws {
    let cache = SemanticTextSnapshotCache(now: { 2 })
    let original = nativeSnapshot("original"); cache.record(original, truncated: false)
    let fresh = nativeSnapshot("fresh", referencePID: 124)
    cache.record(fresh, truncated: false)
    let restored = try cache.consume("original", appHandle: "owned", windowID: 42, owner: owner)
    #expect(CFEqual(restored.elements[2]!, original.elements[2]!))
    #expect(!CFEqual(restored.elements[2]!, fresh.elements[2]!))
    #expect(throws: NativeFailure.self) { try cache.consume("original", appHandle: "owned", windowID: 42, owner: owner) }
    #expect(throws: NativeFailure.self) { try cache.consume("fresh", appHandle: "foreign", windowID: 42, owner: owner) }
    #expect(throws: NativeFailure.self) { try cache.consume("fresh", appHandle: "owned", windowID: 42, owner: owner) }
}
@Test func semanticSnapshotsEnforceBoundTTLWindowOwnerAndExplicitClear() throws {
    var clock: UInt64 = 2
    let cache = SemanticTextSnapshotCache(now: { clock })
    for index in 0..<33 { cache.record(nativeSnapshot("s\(index)"), truncated: false) }
    #expect(cache.count == 32)
    #expect(throws: NativeFailure.self) { try cache.consume("s0", appHandle: "owned", windowID: 42, owner: owner) }
    clock = 60_000_000_002
    #expect(throws: NativeFailure.self) { try cache.consume("s1", appHandle: "owned", windowID: 42, owner: owner) }
    cache.clear(); #expect(cache.count == 0)
    cache.record(nativeSnapshot("truncated"), truncated: true); #expect(cache.count == 0)
    cache.record(nativeSnapshot("closed"), truncated: false); cache.forgetClosedWindows(appHandle: "owned", retaining: []); #expect(cache.count == 0)
    cache.record(nativeSnapshot("forgotten"), truncated: false); cache.forget(appHandle: "owned"); #expect(cache.count == 0)
}
@Test func semanticTextRequiresEveryKnownFieldAndRejectsUnknownKeys() {
    let expected = textState()
    for key in SemanticTextGuard.geometryFields + SemanticTextGuard.contentFields {
        var fields = expected.object!; fields.removeValue(forKey: key)
        #expect(!SemanticTextGuard.eligible(.object(fields)))
        if SemanticTextGuard.geometryFields.contains(key) { #expect(!SemanticTextGuard.geometryEligible(.object(fields))) }
    }
    var fields = expected.object!; fields["untrusted"] = .bool(true)
    #expect(!SemanticTextGuard.eligible(.object(fields)))
}
@Test func semanticTextUsesExactUTF16InsteadOfSwiftCanonicalStringEquivalence() throws {
    var fields = textState().object!
    fields["value"] = .string("é"); fields["selectedRange"] = .array([.number(0), .number(1)]); fields["selectedText"] = .string("é")
    let expected = JSONValue.object(fields)
    #expect(SemanticTextGuard.eligible(expected))
    fields["selectedText"] = .string("e\u{0301}")
    #expect(!SemanticTextGuard.eligible(.object(fields)))
    let changedIdentifier = replacing(expected, "identifier", .string("é"))
    let equivalentIdentifier = replacing(expected, "identifier", .string("e\u{0301}"))
    #expect(changedIdentifier == equivalentIdentifier) // Existing generic JSONValue semantics are unchanged.
    #expect(throws: NativeFailure.self) { try SemanticTextGuard.validate(expected: changedIdentifier, current: equivalentIdentifier, dispatched: false) }
    #expect(throws: NativeFailure.self) { try SemanticTextGuard.validate(expected: changedIdentifier, current: equivalentIdentifier, dispatched: true) }
    fields["value"] = .string("e\u{0301}"); fields["selectedRange"] = .array([.number(0), .number(2)]); fields["selectedText"] = .string("e\u{0301}")
    #expect(SemanticTextGuard.eligible(.object(fields)))
    #expect(throws: NativeFailure.self) { try SemanticTextGuard.validate(expected: expected, current: .object(fields), dispatched: false) }
}
@Test func semanticTextValidatesRawCFUTF16BeforeBridgeRepairAndBoundsValues() throws {
    for units: [UniChar] in [[0x61, 0xD800, 0x62], [0xDC00], [0xD800]] {
        let raw = try #require(CFStringCreateWithCharacters(nil, units, units.count))
        #expect(throws: NativeFailure.self) { try SemanticTextGuard.checkedString(raw) }
    }
    let valid: [UniChar] = [0x61, 0xD83D, 0xDE00, 0x62]
    let raw = try #require(CFStringCreateWithCharacters(nil, valid, valid.count))
    #expect(try SemanticTextGuard.checkedString(raw)?.utf16.elementsEqual(valid) == true)
    #expect(throws: NativeFailure.self) { try SemanticTextGuard.checkedString(raw, maxUnits: 3) }
    let composed = try #require(try SemanticTextGuard.checkedString("é" as CFString))
    let decomposed = try #require(try SemanticTextGuard.checkedString("e\u{0301}" as CFString))
    #expect(!composed.utf16.elementsEqual(decomposed.utf16))
    #expect(!SemanticTextGuard.eligible(replacing(textState(), "value", .string(String(repeating: "x", count: 200_001)))))
    #expect(!SemanticTextGuard.eligible(replacing(textState(), "identifier", .string(String(repeating: "x", count: 4097)))))
}
@Test func semanticSnapshotsRejectDifferentWindowOwnerAndClockRollback() throws {
    let cache = SemanticTextSnapshotCache(now: { 2 })
    cache.record(nativeSnapshot("owner"), truncated: false)
    #expect(throws: NativeFailure.self) { try cache.consume("owner", appHandle: "owned", windowID: 42, owner: ProcessIdentity(pid: 123, startedSeconds: 2, startedMicroseconds: 2)) }
    #expect(throws: NativeFailure.self) { try cache.consume("owner", appHandle: "owned", windowID: 42, owner: owner) }
    cache.record(nativeSnapshot("window"), truncated: false)
    #expect(throws: NativeFailure.self) { try cache.consume("window", appHandle: "owned", windowID: 43, owner: owner) }
    #expect(throws: NativeFailure.self) { try cache.consume("window", appHandle: "owned", windowID: 42, owner: owner) }
    let rollback = SemanticTextSnapshotCache(now: { 0 }); rollback.record(nativeSnapshot("clock"), truncated: false)
    #expect(throws: NativeFailure.self) { try rollback.consume("clock", appHandle: "owned", windowID: 42, owner: owner) }
    let boundary = SemanticTextSnapshotCache(now: { 60_000_000_001 }); boundary.record(nativeSnapshot("max"), truncated: false)
    _ = try boundary.consume("max", appHandle: "owned", windowID: 42, owner: owner)
}

@Test func semanticTextStructuredModeRevokesOldComputerTextSnapshotsWithoutMintingAnother() throws {
    let cache = SemanticTextSnapshotCache(now: { 2 })
    cache.record(nativeSnapshot("old-computer"), truncated: false)
    #expect(cache.count == 1)
    cache.record(nativeSnapshot("structured-app-use"), truncated: false, structured: true)
    #expect(cache.count == 0)
    for id in ["old-computer", "structured-app-use"] {
        #expect(throws: NativeFailure.self) { try cache.consume(id, appHandle: "owned", windowID: 42, owner: owner) }
    }
    cache.record(nativeSnapshot("new-computer"), truncated: false)
    _ = try cache.consume("new-computer", appHandle: "owned", windowID: 42, owner: owner)
    #expect(cache.count == 0)
}
