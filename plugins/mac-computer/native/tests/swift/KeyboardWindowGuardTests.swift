// These tests construct CGEvents but never send events to a process or desktop.
import CoreGraphics
import Foundation
import Testing
@testable import CuaNative

private func keyboardForeground(frontPID: Int32? = 123, systemFocusedPID: Int32? = 123,
    focused: UInt32? = 42, target: UInt32? = 42, targetPID: Int32? = 123,
    visible: Bool? = true, currentSpace: Bool? = true) -> ForegroundObservation {
    // A foreign overlay is above the target in global Z-order. It has no
    // keyboard focus and therefore cannot redefine the selected input window.
    ForegroundObservation(frontPID: frontPID, focusedWindowID: focused, frontWindowID: 999, frontWindowPID: 888,
        systemFocusedPID: systemFocusedPID, targetWindowID: target, targetWindowPID: targetPID,
        targetWindowIsOnScreen: visible, targetWindowOnCurrentSpace: currentSpace)
}

@Test func keyboardRejectsUnknownOrDifferentWindow() throws {
    try KeyboardWindowGuard.validate(expected: 42, focused: 42)
    #expect(throws: NativeFailure.self) { try KeyboardWindowGuard.validate(expected: 42, focused: nil) }
    #expect(throws: NativeFailure.self) { try KeyboardWindowGuard.validate(expected: 42, focused: 43) }
}

@Test func keyboardDoesNotPostWhenInitialWindowIsWrong() throws {
    var events = 0
    let keyboard = KeyboardInput(textEventInterval: 0, postEvent: { _, _ in events += 1 })
    do {
        try keyboard.typeText("private", to: 123, beforeEvent: {
            try KeyboardWindowGuard.validate(expected: 42, focused: 43)
        })
        Issue.record("Expected window rejection")
    } catch let error as NativeFailure {
        #expect(error.code == "WINDOW_CHANGED")
        #expect(error.inputDispatched == false)
    }
    #expect(events == 0)
}

@Test func unicodeDriftReleasesHeldKeyAndStopsFollowingScalars() throws {
    var focused: UInt32 = 42
    var events: [CGEventType] = []
    let keyboard = KeyboardInput(textEventInterval: 0, postEvent: { event, _ in
        events.append(event.type)
        focused = 43
    })
    do {
        try keyboard.typeText("中文", to: 123, beforeEvent: {
            try KeyboardWindowGuard.validate(expected: 42, focused: focused)
        })
        Issue.record("Expected mid-input window rejection")
    } catch let error as NativeFailure {
        #expect(error.code == "WINDOW_CHANGED")
        #expect(error.inputDispatched == true)
        #expect(error.responseValue["actionApplied"] == .null)
        #expect(error.responseValue["outcomeUnknown"] == .bool(true))
    }
    #expect(events == [.keyDown, .keyUp])
}

@Test func modifierDriftReleasesOnlyModifiersAlreadyPressed() throws {
    var focused: UInt32 = 42
    var events: [Int64] = []
    let keyboard = KeyboardInput(textEventInterval: 0, postEvent: { event, _ in
        events.append(event.getIntegerValueField(.keyboardEventKeycode))
        focused = 43
    })
    do {
        try keyboard.pressKey("a", modifiers: ["command", "shift"], to: 123, beforeEvent: {
            try KeyboardWindowGuard.validate(expected: 42, focused: focused)
        })
        Issue.record("Expected modifier window rejection")
    } catch let error as NativeFailure { #expect(error.inputDispatched == true) }
    #expect(events == [55, 55])
}

@Test func foregroundRequiresBothProcessAndExactWindowAndRejectsUnknowns() throws {
    let current = keyboardForeground()
    #expect(KeyboardWindowGuard.matchesForeground(expected: 42, pid: 123, observed: current))
    try KeyboardWindowGuard.requireForeground(expected: 42, pid: 123, observed: current)
    for observed in [
        keyboardForeground(frontPID: nil), keyboardForeground(frontPID: 999),
        keyboardForeground(systemFocusedPID: nil), keyboardForeground(systemFocusedPID: 999),
        keyboardForeground(target: nil), keyboardForeground(target: 43),
        keyboardForeground(targetPID: nil), keyboardForeground(targetPID: 999),
        keyboardForeground(visible: nil), keyboardForeground(visible: false),
        keyboardForeground(currentSpace: nil), keyboardForeground(currentSpace: false),
    ] {
        #expect(!KeyboardWindowGuard.matchesForeground(expected: 42, pid: 123, observed: observed))
        var events = 0
        let keyboard = KeyboardInput(textEventInterval: 0, postEvent: { _, _ in events += 1 })
        do {
            try keyboard.pressKey("a", modifiers: ["command"], to: 123, beforeEvent: {
                try KeyboardWindowGuard.requireForeground(expected: 42, pid: 123, observed: observed)
            })
            Issue.record("Background or unknown target admitted")
        } catch let failure as NativeFailure {
            #expect(failure.code == "FOREGROUND_REQUIRED")
            #expect(failure.inputDispatched == false)
            #expect(failure.responseValue["actionApplied"] == .bool(false))
            #expect(failure.responseValue["outcomeUnknown"] == .bool(false))
        }
        #expect(events == 0)
    }
    for focused in [nil, 43] as [UInt32?] {
        let observed = keyboardForeground(focused: focused)
        #expect(!KeyboardWindowGuard.matchesForeground(expected: 42, pid: 123, observed: observed))
        #expect(throws: NativeFailure.self) { try KeyboardWindowGuard.requireForeground(expected: 42, pid: 123, observed: observed) }
    }
}

@Test func losingForegroundReleasesModifierWithoutSendingMainKey() throws {
    var front: Int32? = 123
    var events: [Int64] = []
    let keyboard = KeyboardInput(textEventInterval: 0, postEvent: { event, _ in
        events.append(event.getIntegerValueField(.keyboardEventKeycode))
        front = 999
    })
    do {
        try keyboard.pressKey("a", modifiers: ["command"], to: 123, beforeEvent: {
            try KeyboardWindowGuard.requireForeground(expected: 42, pid: 123,
                observed: keyboardForeground(frontPID: front))
        })
        Issue.record("Foreground change admitted")
    } catch let failure as NativeFailure {
        #expect(failure.code == "FOREGROUND_REQUIRED")
        #expect(failure.inputDispatched == true)
        #expect(failure.responseValue["actionApplied"] == .null)
        #expect(failure.responseValue["outcomeUnknown"] == .bool(true))
    }
    #expect(events == [55, 55])
}

@Test func explicitWindowActivationAdmitsOnlyValidWindowIDs() throws {
    let request = try NativeRequest(data: Data(#"{"id":"activate","method":"activate","params":{"appHandle":"app","windowId":42}}"#.utf8))
    #expect(try RequestParameters(request).windowID() == 42)
    for value in ["null", "true", "0", "-1", "1.5", "4294967296", "\"42\""] {
        let request = try NativeRequest(data: Data("{\"id\":\"activate\",\"method\":\"activate\",\"params\":{\"appHandle\":\"app\",\"windowId\":\(value)}}".utf8))
        #expect(throws: NativeFailure.self) { try RequestParameters(request).windowID() }
    }
    let failure = NativeFailure(code: "FOREGROUND_REQUIRED", message: "fixture", actionDispatched: true)
    #expect(failure.responseValue["inputDispatched"] == .null)
    #expect(failure.responseValue["actionApplied"] == .null)
    #expect(failure.responseValue["outcomeUnknown"] == .bool(true))
}

@Test func foregroundDiagnosticsPreserveUnknownAndOnlyReportNumericScope() {
    let observed = ForegroundObservation(frontPID: nil, focusedWindowID: 42, frontWindowID: 44, frontWindowPID: 999)
    #expect(KeyboardWindowGuard.diagnostic(expected: 42, pid: 123, observed: observed)
        == "targetPid=123 targetWindowId=42 actualFrontPid=unknown actualFrontWindowPid=999 actualFrontWindowId=44 axFocusedWindowId=42 systemFocusedPid=unknown observedTargetWindowId=unknown targetWindowPid=unknown targetWindowIsOnScreen=unknown targetWindowOnCurrentSpace=unknown")
    let unknown = ForegroundObservation(frontPID: nil, focusedWindowID: nil, frontWindowID: nil, frontWindowPID: nil)
    #expect(KeyboardWindowGuard.diagnostic(expected: 42, pid: 123, observed: unknown)
        == "targetPid=123 targetWindowId=42 actualFrontPid=unknown actualFrontWindowPid=unknown actualFrontWindowId=unknown axFocusedWindowId=unknown systemFocusedPid=unknown observedTargetWindowId=unknown targetWindowPid=unknown targetWindowIsOnScreen=unknown targetWindowOnCurrentSpace=unknown")
}

@Test func foreignOverlayDoesNotRedirectTheVerifiedKeyboardReceiver() throws {
    let observed = keyboardForeground()
    var codes: [Int64] = []
    var flags: [CGEventFlags] = []
    let keyboard = KeyboardInput(textEventInterval: 0, postEvent: { event, _ in
        codes.append(event.getIntegerValueField(.keyboardEventKeycode)); flags.append(event.flags)
    })
    try keyboard.pressKey("a", modifiers: ["command"], to: 123, beforeEvent: {
        try KeyboardWindowGuard.requireForeground(expected: 42, pid: 123, observed: observed)
    })
    #expect(codes == [55, 0, 0, 55])
    #expect(flags[1].contains(.maskCommand))
    #expect(flags[2].contains(.maskCommand))
    #expect(!flags[3].contains(.maskCommand))
    #expect(observed.json["systemFocusedPid"] == .number(123))
    #expect(observed.json["targetWindowId"] == .number(42))
    #expect(observed.json["targetWindowIsOnScreen"] == .bool(true))
    #expect(observed.json["targetWindowOnCurrentSpace"] == .bool(true))
}

@Test func systemKeyboardReceiverDriftReleasesHeldModifier() throws {
    var receiver: Int32? = 123
    var codes: [Int64] = []
    let keyboard = KeyboardInput(textEventInterval: 0, postEvent: { event, _ in
        codes.append(event.getIntegerValueField(.keyboardEventKeycode)); receiver = 999
    })
    do {
        try keyboard.pressKey("a", modifiers: ["command"], to: 123, beforeEvent: {
            try KeyboardWindowGuard.requireForeground(expected: 42, pid: 123,
                observed: keyboardForeground(systemFocusedPID: receiver))
        })
        Issue.record("Changed system keyboard recipient admitted")
    } catch let failure as NativeFailure {
        #expect(failure.code == "FOREGROUND_REQUIRED")
        #expect(failure.inputDispatched == true)
        #expect(failure.responseValue["outcomeUnknown"] == .bool(true))
    }
    #expect(codes == [55, 55])
}
