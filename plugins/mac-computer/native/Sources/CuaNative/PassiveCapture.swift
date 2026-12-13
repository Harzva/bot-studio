// A CG/WindowServer-only read path. No AX, activation or action-snapshot capability enters this boundary.
import Foundation
import CoreGraphics

struct PassiveWindowRow: Sendable, Equatable {
    let windowID: UInt32
    let pid: Int32
    let bounds: WindowBounds
    let layer: Int
    let alpha: Double
    let isOnScreen: Bool
}

struct PassiveWindowObservation: Sendable, Equatable {
    let frontPID: Int32?
    let rows: [PassiveWindowRow] // CG front-to-back order, including every layer.
    let window: WindowInfo
    let currentSpaceID: UInt64?
    let currentSpaceType: Int?
    let displayBounds: [WindowBounds]
    let authorizationID: String

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.frontPID == rhs.frontPID && lhs.rows == rhs.rows && lhs.window.windowID == rhs.window.windowID
            && lhs.window.pid == rhs.window.pid && lhs.window.bounds == rhs.window.bounds
            && lhs.window.isOnScreen == rhs.window.isOnScreen && lhs.window.onCurrentSpace == rhs.window.onCurrentSpace
            && lhs.currentSpaceID == rhs.currentSpaceID && lhs.currentSpaceType == rhs.currentSpaceType
            && lhs.displayBounds == rhs.displayBounds && lhs.authorizationID == rhs.authorizationID
    }
}

struct PassiveCaptureEnvironment: Sendable {
    var sessionLocked: @Sendable () -> Bool? = { NativePlatform.sessionLocked() }
    var requireScreenRecording: @Sendable () throws -> Void = { try NativePlatform.requireScreenRecording() }
    var verifyOwner: @Sendable (ProcessIdentity) throws -> Void = { try NativePlatform.verify($0) }
    var observe: @Sendable (ProcessIdentity, UInt32) throws -> PassiveWindowObservation = NativePassivePlatform.observe
    var continuousClock: @Sendable () throws -> JSONValue = { try NativeContinuousClock.sample() }
    static let system = PassiveCaptureEnvironment()
}

struct PassiveCaptureIdentity: Sendable {
    let observation: PassiveWindowObservation
    let observationNonce: String
}

// Internal dependency-injection instrumentation, never exposed through the wire protocol.
enum NativeOperationBoundary: Sendable, Hashable { case targetAX, input, foreground, inputStateWrite }
struct NativeInputObservationSeed: Sendable {
    let appHandle: String
    let windowID: UInt32
    let snapshotID: String
    let bounds: WindowBounds
}

enum PassiveVisibility {
    private static func rectangle(_ value: WindowBounds, allowZeroArea: Bool = false) -> CGRect? {
        guard value.x.isFinite, value.y.isFinite, value.width.isFinite, value.height.isFinite,
              value.width >= 0, value.height >= 0,
              (allowZeroArea || (value.width > 0 && value.height > 0)),
              (value.x + value.width).isFinite, (value.y + value.height).isFinite else { return nil }
        return CGRect(x: value.x, y: value.y, width: value.width, height: value.height)
    }

    static func hasPositiveAreaOverlap(_ first: CGRect, _ second: CGRect) -> Bool {
        // A line/point inside the other rectangle can satisfy both strict edge
        // inequalities. Explicit positive dimensions are required before them.
        guard first.width > 0, first.height > 0, second.width > 0, second.height > 0 else { return false }
        return max(first.minX, second.minX) < min(first.maxX, second.maxX)
            && max(first.minY, second.minY) < min(first.maxY, second.maxY)
    }

    private static func validateMetadata(_ value: PassiveWindowObservation, owner: ProcessIdentity, windowID: UInt32) throws {
        guard value.window.windowID == windowID, value.window.pid == owner.pid else {
            throw NativeFailure(code: "WINDOW_UNAVAILABLE", message: "Passive target window identity changed")
        }
        guard value.window.isOnScreen, value.window.onCurrentSpace == true, let spaceID = value.currentSpaceID, spaceID > 0 else {
            throw NativeFailure(code: "WINDOW_NOT_VISIBLE", message: "Passive target must be on-screen in its current Space; hidden or minimized windows are unavailable")
        }
        guard value.currentSpaceType == 0 else {
            throw NativeFailure(code: "UNSUPPORTED", message: "Passive reading requires a verified ordinary Space; fullscreen or unknown Spaces are unsupported")
        }
        guard let target = rectangle(value.window.bounds), !value.displayBounds.isEmpty,
              value.displayBounds.contains(where: { rectangle($0)?.contains(target) == true }) else {
            throw NativeFailure(code: "WINDOW_NOT_VISIBLE", message: "Passive target must fit entirely inside one active display")
        }
        guard value.authorizationID.utf8.count == 64, value.authorizationID.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
              let position = value.rows.firstIndex(where: { $0.windowID == windowID }),
              value.rows.filter({ $0.windowID == windowID }).count == 1,
              value.rows[position].pid == owner.pid, value.rows[position].bounds == value.window.bounds,
              value.rows[position].isOnScreen, value.rows[position].layer == 0 else {
            throw NativeFailure(code: "WINDOW_UNAVAILABLE", message: "Passive window or executable provenance is unavailable")
        }
        for row in value.rows {
            guard row.pid > 0, row.windowID > 0,
                  rectangle(row.bounds, allowZeroArea: row.windowID != windowID) != nil,
                  row.alpha.isFinite, (0...1).contains(row.alpha) else {
                throw NativeFailure(code: "VISIBILITY_UNKNOWN", message: "Visible-window geometry is incomplete")
            }
        }
    }

    private static func requireUnoccluded(_ value: PassiveWindowObservation) throws {
        // Metadata validation has already proved these two values; do not infer readiness from missing data.
        guard let target = rectangle(value.window.bounds), let position = value.rows.firstIndex(where: { $0.windowID == value.window.windowID }) else {
            throw NativeFailure(code: "VISIBILITY_UNKNOWN", message: "Passive target geometry is unknown")
        }
        for row in value.rows[..<position] where row.isOnScreen {
            guard let rect = rectangle(row.bounds, allowZeroArea: true) else { throw NativeFailure(code: "VISIBILITY_UNKNOWN", message: "Upper window geometry is unknown") }
            // Positive-area overlap rejects every layer, PID and alpha, including translucent/unknown-purpose overlays.
            if hasPositiveAreaOverlap(rect, target) {
                throw NativeFailure(code: "OCCLUDED", message: "Another visible window overlaps the selected passive target")
            }
        }
    }

    static func validate(_ value: PassiveWindowObservation, owner: ProcessIdentity, windowID: UInt32) throws {
        try validateMetadata(value, owner: owner, windowID: windowID)
        guard value.frontPID == owner.pid else {
            throw NativeFailure(code: "FOREGROUND_REQUIRED", message: "Passive reading requires the selected application already in front")
        }
        try requireUnoccluded(value)
    }

    static func readinessReason(_ value: PassiveWindowObservation, owner: ProcessIdentity, windowID: UInt32) throws -> String {
        // Identity, Space, geometry and every visible row must be valid even while the user has another app in front.
        try validateMetadata(value, owner: owner, windowID: windowID)
        guard let front = value.frontPID, front > 0 else {
            throw NativeFailure(code: "VISIBILITY_UNKNOWN", message: "Cannot identify the current foreground application")
        }
        if front != owner.pid { return "FOREGROUND_REQUIRED" }
        do { try requireUnoccluded(value) }
        catch let failure as NativeFailure where failure.code == "OCCLUDED" { return "OCCLUDED" }
        return "READY"
    }

    static func unchanged(before: PassiveWindowObservation, after: PassiveWindowObservation, owner: ProcessIdentity, windowID: UInt32) throws {
        try validate(after, owner: owner, windowID: windowID)
        guard before == after else {
            throw NativeFailure(code: "WINDOW_CHANGED", message: "Passive window, executable, Space or visible-window ordering changed during capture")
        }
    }
}

enum NativePassivePlatform {
    static func observe(_ owner: ProcessIdentity, _ windowID: UInt32) throws -> PassiveWindowObservation {
        try NativePlatform.verify(owner)
        guard let raw = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            throw NativeFailure(code: "VISIBILITY_UNKNOWN", message: "Cannot read the visible WindowServer ordering")
        }
        let rows = try raw.map(parseRow)
        guard let row = rows.first(where: { $0.windowID == windowID }), row.pid == owner.pid else {
            throw NativeFailure(code: "WINDOW_UNAVAILABLE", message: "Selected passive window is not currently on-screen")
        }
        let spaces = WindowSpaces()
        let membership = spaces.memberships(windowIDs: [windowID])[windowID]
        let front = spaces.frontPID()
        let type = membership?.currentSpaceID.flatMap { spaces.spaceType($0) }
        guard let executable = NativePlatform.executablePath(owner.pid) else {
            throw NativeFailure(code: "APP_UNAVAILABLE", message: "Cannot identify passive application executable")
        }
        let authorization = try ApplicationAuthorization.describe(owner, name: "", expectedExecutablePath: executable)
        var displayIDs = [CGDirectDisplayID](repeating: 0, count: 32)
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(UInt32(displayIDs.count), &displayIDs, &count) == .success,
              count > 0, Int(count) < displayIDs.count else {
            throw NativeFailure(code: "VISIBILITY_UNKNOWN", message: "Cannot verify active display geometry")
        }
        let displays = displayIDs.prefix(Int(count)).map { display in
            let rect = CGDisplayBounds(display)
            return WindowBounds(x: rect.minX, y: rect.minY, width: rect.width, height: rect.height)
        }
        try NativePlatform.verify(owner)
        return PassiveWindowObservation(frontPID: front, rows: rows,
            window: WindowInfo(windowID: row.windowID, pid: row.pid, appName: "", title: "", bounds: row.bounds,
                isOnScreen: row.isOnScreen, onCurrentSpace: membership?.onCurrentSpace),
            currentSpaceID: membership?.currentSpaceID, currentSpaceType: type, displayBounds: displays,
            authorizationID: authorization["id"].string ?? "")
    }

    static func parseRow(_ row: [String: Any]) throws -> PassiveWindowRow {
        func number(_ key: String) -> NSNumber? {
            guard let value = row[key] as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID() else { return nil }
            return value
        }
        func coordinate(_ values: [String: NSNumber], _ key: String) -> Double? {
            guard let value = values[key], CFGetTypeID(value) != CFBooleanGetTypeID(), value.doubleValue.isFinite else { return nil }
            return value.doubleValue
        }
        guard let id = number(kCGWindowNumber as String).flatMap({ UInt32(exactly: $0.doubleValue) }), id > 0,
              let pid = number(kCGWindowOwnerPID as String).flatMap({ Int32(exactly: $0.doubleValue) }), pid > 0,
              let layer = number(kCGWindowLayer as String).flatMap({ Int(exactly: $0.doubleValue) }),
              let alpha = number(kCGWindowAlpha as String)?.doubleValue, alpha.isFinite, (0...1).contains(alpha),
              let onScreenRaw = row[kCGWindowIsOnscreen as String], CFGetTypeID(onScreenRaw as CFTypeRef) == CFBooleanGetTypeID(),
              let onScreen = onScreenRaw as? Bool, let values = row[kCGWindowBounds as String] as? [String: NSNumber],
              let x = coordinate(values, "X"), let y = coordinate(values, "Y"),
              let width = coordinate(values, "Width"), let height = coordinate(values, "Height"),
              width >= 0, height >= 0, (x + width).isFinite, (y + height).isFinite else {
            throw NativeFailure(code: "VISIBILITY_UNKNOWN", message: "WindowServer returned incomplete visible-window metadata")
        }
        return PassiveWindowRow(windowID: id, pid: pid, bounds: WindowBounds(x: x, y: y, width: width, height: height),
            layer: layer, alpha: alpha, isOnScreen: onScreen)
    }
}
