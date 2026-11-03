// OpenBot local adaptation: per-event window checks with conservative outcomes.
import Foundation

enum KeyboardWindowGuard {
    // Safe diagnostics only: no titles, application names, text or AX content.
    static func diagnostic(expected: UInt32, pid: Int32, observed: ForegroundObservation) -> String {
        "targetPid=\(pid) targetWindowId=\(expected) actualFrontPid=\(observed.frontPID.map(String.init) ?? "unknown") "
            + "actualFrontWindowPid=\(observed.frontWindowPID.map(String.init) ?? "unknown") "
            + "actualFrontWindowId=\(observed.frontWindowID.map(String.init) ?? "unknown") "
            + "axFocusedWindowId=\(observed.focusedWindowID.map(String.init) ?? "unknown") "
            + "systemFocusedPid=\(observed.systemFocusedPID.map(String.init) ?? "unknown") "
            + "observedTargetWindowId=\(observed.targetWindowID.map(String.init) ?? "unknown") "
            + "targetWindowPid=\(observed.targetWindowPID.map(String.init) ?? "unknown") "
            + "targetWindowIsOnScreen=\(observed.targetWindowIsOnScreen.map(String.init) ?? "unknown") "
            + "targetWindowOnCurrentSpace=\(observed.targetWindowOnCurrentSpace.map(String.init) ?? "unknown")"
    }

    static func matchesForeground(expected: UInt32, pid: Int32, observed: ForegroundObservation) -> Bool {
        expected > 0 && pid > 0 && observed.frontPID == pid && observed.systemFocusedPID == pid
            && observed.targetWindowID == expected && observed.targetWindowPID == pid
            && observed.targetWindowIsOnScreen == true && observed.targetWindowOnCurrentSpace == true
            && observed.focusedWindowID == expected
    }

    static func requireForeground(expected: UInt32, pid: Int32, observed: ForegroundObservation) throws {
        guard expected > 0, pid > 0, observed.frontPID == pid, observed.systemFocusedPID == pid,
              observed.targetWindowID == expected, observed.targetWindowPID == pid,
              observed.targetWindowIsOnScreen == true, observed.targetWindowOnCurrentSpace == true else {
            throw NativeFailure(code: "FOREGROUND_REQUIRED",
                message: "Keyboard input requires the selected application and window in the foreground; explicitly activate that window with user approval, then observe again. "
                    + diagnostic(expected: expected, pid: pid, observed: observed))
        }
        try validate(expected: expected, focused: observed.focusedWindowID)
    }

    static func validate(expected: UInt32, focused: UInt32?) throws {
        guard expected > 0, focused == expected else {
            throw NativeFailure(code: "WINDOW_CHANGED", message: "Keyboard focus left the selected window; observe again")
        }
    }
}

final class KeyboardDispatchScope {
    private let validate: (Bool) throws -> Void
    private var dispatched = false
    init(validate: @escaping () throws -> Void) { self.validate = { _ in try validate() } }
    init(validateDispatch: @escaping (Bool) throws -> Void) { self.validate = validateDispatch }
    func check() throws {
        do { try validate(dispatched) }
        catch let failure as NativeFailure {
            throw NativeFailure(code: failure.code, message: failure.message,
                                accessibilityError: failure.accessibilityError, inputDispatched: dispatched)
        }
    }
    func post(_ action: () -> Void) {
        dispatched = true
        action()
    }
}
