// A same-app foreground process is insufficient to skip raising a different window.
import Testing
import ApplicationServices
@testable import CuaNative

private func plan(window: UInt32? = 7, role: String? = "AXWindow", main: Bool? = true,
                  minimized: Bool? = false) -> ForegroundPlan {
    ForegroundPlan(appHandle: "app", identity: ProcessIdentity(pid: 42, startedSeconds: 1, startedMicroseconds: 0),
                   snapshotID: "snapshot", index: 0, targetWindowID: window, role: role, main: main, minimized: minimized)
}

@Test func onlySkipsRaisingTheExactFocusedMainFrontWindow() {
    let current = ForegroundObservation(frontPID: 42, focusedWindowID: 7, frontWindowID: 7, frontWindowPID: 42)
    #expect(!AXWorker.shouldRaise(plan(), before: current))
    for requested in [plan(window: nil), plan(window: 8), plan(role: "AXSheet"), plan(main: nil),
                      plan(main: false), plan(minimized: nil), plan(minimized: true)] {
        #expect(AXWorker.shouldRaise(requested, before: current))
    }
    for observed in [
        ForegroundObservation(frontPID: nil, focusedWindowID: 7, frontWindowID: 7, frontWindowPID: 42),
        ForegroundObservation(frontPID: 99, focusedWindowID: 7, frontWindowID: 7, frontWindowPID: 42),
        ForegroundObservation(frontPID: 42, focusedWindowID: nil, frontWindowID: 7, frontWindowPID: 42),
        ForegroundObservation(frontPID: 42, focusedWindowID: 8, frontWindowID: 7, frontWindowPID: 42),
        ForegroundObservation(frontPID: 42, focusedWindowID: 7, frontWindowID: nil, frontWindowPID: 42),
        ForegroundObservation(frontPID: 42, focusedWindowID: 7, frontWindowID: 8, frontWindowPID: 42),
        ForegroundObservation(frontPID: 42, focusedWindowID: 7, frontWindowID: 7, frontWindowPID: nil),
        ForegroundObservation(frontPID: 42, focusedWindowID: 7, frontWindowID: 7, frontWindowPID: 99),
    ] {
        #expect(AXWorker.shouldRaise(plan(), before: observed))
    }
}

@Test func preservesUnknownForegroundValuesAndDispatchOnlyResult() {
    let observed = ForegroundObservation(frontPID: nil, focusedWindowID: nil, frontWindowID: nil, frontWindowPID: nil)
    #expect(observed.json == .object(["frontPid": .null, "focusedWindowId": .null, "frontWindowId": .null, "frontWindowPid": .null,
        "systemFocusedPid": .null, "targetWindowId": .null, "targetWindowPid": .null,
        "targetWindowIsOnScreen": .null, "targetWindowOnCurrentSpace": .null]))
    #expect(AXWorker.actionResult == .object(["dispatched": .bool(true), "verified": .bool(false)]))
}

@Test func normalizesOnlyTheObservedAXActionName() {
    #expect(AXWorker.actionKey("AXRaise") == AXWorker.actionKey("raise"))
    #expect(AXWorker.actionKey("AXZoomWindow") == AXWorker.actionKey("zoom window"))
    #expect(AXWorker.actionKey("AXRaise") != AXWorker.actionKey("AXPress"))
}

private func activatePlan(window: UInt32? = 7) -> ForegroundPlan {
    ForegroundPlan(appHandle: "app", identity: ProcessIdentity(pid: 42, startedSeconds: 1, startedMicroseconds: 0),
        snapshotID: nil, index: nil, targetWindowID: window, role: nil, main: nil, minimized: nil)
}

private func activationObservation(front: Int32? = 42, receiver: Int32? = 42, focused: UInt32? = 7,
    window: UInt32? = 7, owner: Int32? = 42, visible: Bool? = true, currentSpace: Bool? = true) -> ForegroundObservation {
    ForegroundObservation(frontPID: front, focusedWindowID: focused, frontWindowID: 99, frontWindowPID: 999,
        systemFocusedPID: receiver, targetWindowID: window, targetWindowPID: owner,
        targetWindowIsOnScreen: visible, targetWindowOnCurrentSpace: currentSpace)
}

@Test func exactActivationSkipsRedundantRaiseOnlyWithAllStrongEvidence() {
    // Scoped activate has no AX snapshot role/main metadata. That absence does
    // not require another AXRaise when keyboard ownership is already confirmed.
    #expect(!AXWorker.shouldRaise(activatePlan(), before: activationObservation()))
    for observed in [
        activationObservation(front: nil), activationObservation(front: 99),
        activationObservation(receiver: nil), activationObservation(receiver: 99),
        activationObservation(focused: nil), activationObservation(focused: 8),
        activationObservation(window: nil), activationObservation(window: 8),
        activationObservation(owner: nil), activationObservation(owner: 99),
        activationObservation(visible: nil), activationObservation(visible: false),
        activationObservation(currentSpace: nil), activationObservation(currentSpace: false),
    ] { #expect(AXWorker.shouldRaise(activatePlan(), before: observed)) }
    #expect(AXWorker.shouldRaise(activatePlan(window: nil), before: activationObservation()))
    // An explicit AXRaise retains the upstream role/main/ordering rules.
    #expect(AXWorker.shouldRaise(plan(role: nil, main: nil, minimized: nil), before: activationObservation()))
}

@Test func unsupportedActivateRaiseAllowsOnlyReadOnlyExactPostflight() {
    for error in [AXError.attributeUnsupported, .actionUnsupported, .notImplemented] {
        #expect(AXAccess.isUnsupportedRaiseError(error))
        let failure = NativeFailure(code: "AX_RAISE_UNSUPPORTED", message: "fixture", accessibilityError: error.rawValue)
        #expect(AXWorker.canConfirmUnsupportedActivationRaise(activatePlan(), failure: failure))
        #expect(!AXWorker.canConfirmUnsupportedActivationRaise(plan(), failure: failure))
        #expect(!AXWorker.canConfirmUnsupportedActivationRaise(activatePlan(window: nil), failure: failure))
        // Unsupported preparation/attribute reads are not an action result.
        #expect(!AXWorker.canConfirmUnsupportedActivationRaise(activatePlan(),
            failure: NativeFailure(code: "NATIVE_ERROR", message: "prepare", accessibilityError: error.rawValue)))
    }
    for error in [AXError.success, .failure, .cannotComplete, .invalidUIElement, .apiDisabled] {
        #expect(!AXAccess.isUnsupportedRaiseError(error))
        #expect(!AXWorker.canConfirmUnsupportedActivationRaise(activatePlan(),
            failure: NativeFailure(code: "AX_RAISE_UNSUPPORTED", message: "fixture", accessibilityError: error.rawValue)))
    }
    #expect(KeyboardWindowGuard.matchesForeground(expected: 7, pid: 42, observed: activationObservation()))
    #expect(!KeyboardWindowGuard.matchesForeground(expected: 7, pid: 42, observed: activationObservation(focused: 8)))
    #expect(!KeyboardWindowGuard.matchesForeground(expected: 7, pid: 42, observed: activationObservation(receiver: nil)))
}
