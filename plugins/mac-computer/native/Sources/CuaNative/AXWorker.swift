// Actor-owned native identities, scoped AX snapshots and synchronous desktop operations.
import Foundation
import Dispatch
import ApplicationServices

final class NativeSerialExecutor: SerialExecutor {
    private let queue = DispatchQueue(label: "dsh.cua.ax")
    func enqueue(_ job: consuming ExecutorJob) {
        let unowned = UnownedJob(job)
        let executor = asUnownedSerialExecutor()
        queue.async { unowned.runSynchronously(on: executor) }
    }
    func checkIsolated() { dispatchPrecondition(condition: .onQueue(queue)) }
}

struct SnapshotScope: Hashable { let appHandle: String; let windowID: UInt32? }
struct NativeSnapshot {
    let id: String
    let scope: SnapshotScope
    let elements: [Int: AXUIElement]
    let semanticText: [Int: JSONValue]
    let windowBounds: WindowBounds?
    let capturedAtNanoseconds: UInt64
    let owner: ProcessIdentity
    let executablePath: String?
}
struct CaptureTarget: Sendable {
    let appHandle: String
    let process: ProcessIdentity
    let window: WindowInfo
    var includeOCR = false
    var observationNonce: String? = nil
    var snapshotID: String? = nil
    var passive: PassiveCaptureIdentity? = nil
}
struct ForegroundPlan: Sendable {
    let appHandle: String
    let identity: ProcessIdentity
    let snapshotID: String?
    let index: Int?
    let targetWindowID: UInt32?
    let role: String?
    let main: Bool?
    let minimized: Bool?
    var isRaise: Bool { index != nil }
}
struct ForegroundObservation: Sendable {
    let frontPID: Int32?
    let focusedWindowID: UInt32?
    let frontWindowID: UInt32?
    let frontWindowPID: Int32?
    let systemFocusedPID: Int32?
    let targetWindowID: UInt32?
    let targetWindowPID: Int32?
    let targetWindowIsOnScreen: Bool?
    let targetWindowOnCurrentSpace: Bool?
    init(frontPID: Int32?, focusedWindowID: UInt32?, frontWindowID: UInt32?, frontWindowPID: Int32?,
         systemFocusedPID: Int32? = nil, targetWindowID: UInt32? = nil, targetWindowPID: Int32? = nil,
         targetWindowIsOnScreen: Bool? = nil, targetWindowOnCurrentSpace: Bool? = nil) {
        self.frontPID = frontPID; self.focusedWindowID = focusedWindowID
        self.frontWindowID = frontWindowID; self.frontWindowPID = frontWindowPID
        self.systemFocusedPID = systemFocusedPID; self.targetWindowID = targetWindowID
        self.targetWindowPID = targetWindowPID; self.targetWindowIsOnScreen = targetWindowIsOnScreen
        self.targetWindowOnCurrentSpace = targetWindowOnCurrentSpace
    }
    var json: JSONValue {
        .object(["frontPid": frontPID.map { .number(Double($0)) } ?? .null,
                 "focusedWindowId": focusedWindowID.map { .number(Double($0)) } ?? .null,
                 "frontWindowId": frontWindowID.map { .number(Double($0)) } ?? .null,
                 "frontWindowPid": frontWindowPID.map { .number(Double($0)) } ?? .null,
                 "systemFocusedPid": systemFocusedPID.map { .number(Double($0)) } ?? .null,
                 "targetWindowId": targetWindowID.map { .number(Double($0)) } ?? .null,
                 "targetWindowPid": targetWindowPID.map { .number(Double($0)) } ?? .null,
                 "targetWindowIsOnScreen": targetWindowIsOnScreen.map(JSONValue.bool) ?? .null,
                 "targetWindowOnCurrentSpace": targetWindowOnCurrentSpace.map(JSONValue.bool) ?? .null])
    }
}
struct PastePlan: Sendable {
    let handle: String
    let text: String
    let format: String
    let maxBytes: Int
    let readTimeout: Duration
    let maxElements: Int
    let maxDepth: Int
}
struct ApplicationLaunch: Sendable {
    let handle: String
    let application: InstalledApplication
    let authorization: JSONValue
}
private enum ApplicationTarget {
    case running(ProcessIdentity)
    case pending(InstalledApplication, JSONValue)
}
enum DriverOutcome: Sendable { case result(JSONValue), capture(CaptureTarget), foreground(ForegroundPlan), launch(ApplicationLaunch), paste(PastePlan), hover(WindowRoute, WindowPoint) }

actor AXWorker {
    nonisolated let executor = NativeSerialExecutor()
    nonisolated var unownedExecutor: UnownedSerialExecutor { executor.asUnownedSerialExecutor() }
    private let namespace = UUID().uuidString
    private var generation: UInt64 = 0
    private var targets: [String: ApplicationTarget] = [:]
    private var snapshots: [SnapshotScope: NativeSnapshot] = [:]
    private let semanticSnapshots = SemanticTextSnapshotCache()
    private var structuredSession: AXStructuredSession?
    private var structuredScope: SnapshotScope?
    private var semanticCapture: AXSemanticCapture?
    private var observedWindowBounds: [String: [UInt32: WindowBounds]] = [:]
    private let cancellation: CancellationLatch
    private let axTimeout: Float
    private let textEventInterval: Double
    private var access: AXAccess?
    private var keyboard: KeyboardInput?
    private var pointer: WindowPointerInput?
    private var hovers: [String: AXHover] = [:]
    private var closed = false
    private let passiveEnvironment: PassiveCaptureEnvironment
    private let accessibilityTrusted: @Sendable () -> Bool
    private let audit: @Sendable (NativeOperationBoundary) -> Void

    init(cancellation: CancellationLatch, axTimeout: Float, textEventInterval: Double,
         passiveEnvironment: PassiveCaptureEnvironment = .system,
         accessibilityTrusted: @escaping @Sendable () -> Bool = { AXIsProcessTrusted() },
         audit: @escaping @Sendable (NativeOperationBoundary) -> Void = { _ in },
         initialTargets: [String: ProcessIdentity] = [:], initialInputObservations: [NativeInputObservationSeed] = []) {
        self.cancellation = cancellation
        self.axTimeout = axTimeout
        self.textEventInterval = textEventInterval
        self.passiveEnvironment = passiveEnvironment
        self.accessibilityTrusted = accessibilityTrusted
        self.audit = audit
        targets = initialTargets.mapValues { .running($0) }
        for seed in initialInputObservations {
            let scope = SnapshotScope(appHandle: seed.appHandle, windowID: seed.windowID)
            snapshots[scope] = NativeSnapshot(id: seed.snapshotID, scope: scope, elements: [:], semanticText: [:], windowBounds: seed.bounds, capturedAtNanoseconds: 0, owner: ProcessIdentity(pid: -1, startedSeconds: 0, startedMicroseconds: 0), executablePath: nil)
            observedWindowBounds[seed.appHandle, default: [:]][seed.windowID] = seed.bounds
        }
    }
    private func identifier(_ kind: String) throws -> String {
        guard generation < UInt64.max else { throw NativeFailure(code: "NATIVE_ERROR", message: "Native identity space exhausted") }
        generation += 1
        return "\(namespace):\(kind):\(generation)"
    }
    private func ax() -> AXAccess {
        audit(.targetAX)
        if let access { return access }
        let created = AXAccess(timeout: axTimeout, cancellation: cancellation)
        access = created
        return created
    }
    private func inputs() -> (KeyboardInput, WindowPointerInput) {
        audit(.input)
        if let keyboard, let pointer { return (keyboard, pointer) }
        let poster = PIDEventPoster()
        let latch = cancellation
        let key = KeyboardInput(poster: poster, textEventInterval: textEventInterval, checkCancellation: { try latch.check() })
        let mouse = WindowPointerInput(poster: poster, checkCancellation: { try latch.check() })
        keyboard = key; pointer = mouse
        return (key, mouse)
    }
    private func observeSession() -> Bool? {
        let state = passiveEnvironment.sessionLocked()
        if state != false { audit(.inputStateWrite); snapshots.removeAll(); semanticSnapshots.clear(); observedWindowBounds.removeAll(); structuredSession = nil; structuredScope = nil; semanticCapture = nil }
        return state
    }
    private func forget(_ handle: String) {
        if structuredScope?.appHandle == handle { structuredSession = nil; structuredScope = nil; semanticCapture = nil }
        audit(.inputStateWrite)
        hovers.removeValue(forKey: handle)
        targets.removeValue(forKey: handle)
        snapshots = snapshots.filter { $0.key.appHandle != handle }
        semanticSnapshots.forget(appHandle: handle)
        observedWindowBounds.removeValue(forKey: handle)
    }
    func validateIdentity(_ handle: String) throws -> ProcessIdentity {
        guard !closed else { throw NativeFailure(code: "STALE_APP", message: "Helper is closing; acquire fresh application handles") }
        guard case .running(let identity)? = targets[handle] else { throw NativeFailure(code: "STALE_APP", message: "Application handle expired; call getApp again") }
        do { try NativePlatform.verify(identity) }
        catch { forget(handle); throw error }
        return identity
    }
    private func acquire(_ identity: ProcessIdentity) throws -> String {
        if let old = targets.first(where: { if case .running(let value) = $0.value { return value.pid == identity.pid }; return false }) {
            if case .running(let value) = old.value, value == identity { return old.key }
            forget(old.key)
        }
        let id = try identifier("app")
        targets[id] = .running(identity)
        return id
    }
    private func snapshot(_ handle: String, _ id: String) throws -> NativeSnapshot {
        guard let result = snapshots.values.first(where: { $0.scope.appHandle == handle && $0.id == id }) else {
            throw NativeFailure(code: "STALE_SNAPSHOT", message: "Snapshot expired; read fresh getAXState")
        }
        return result
    }
    private func element(_ handle: String, _ params: RequestParameters) throws -> AXUIElement {
        let value = try snapshot(handle, params.string("snapshotId"))
        let index = try params.integer("elementIndex", in: 0...Int.max)
        guard let element = value.elements[index] else { throw RequestParameters.invalid("elementIndex is absent from the selected snapshot") }
        return element
    }
    private func coordinateSnapshot(_ handle: String, _ params: RequestParameters, _ windowID: UInt32) throws {
        guard let id = try params.optionalString("snapshotId") else { return }
        let value = try snapshot(handle, id)
        guard value.scope.windowID == nil || value.scope.windowID == windowID else {
            throw NativeFailure(code: "STALE_SNAPSHOT", message: "Snapshot belongs to another window")
        }
    }
    private func coordinateWindow(_ identity: ProcessIdentity, _ windowID: UInt32, trace: ScreenshotTrace? = nil) throws -> WindowInfo {
        try WindowGeometry.resolve(owner: identity, windowID: windowID, readWindow: { pid, id in
            trace?.mark("window-info.begin")
            let window = try NativePlatform.ownedWindow(pid, id)
            trace?.mark("window-info.end")
            return window
        }) {
            // Capture without Accessibility permission retains its CG/SCK checks.
            guard accessibilityTrusted() else { return nil }
            trace?.mark("ax-geometry.begin")
            let bounds = try ax().windowBounds(windowID, owner: identity)
            trace?.mark("ax-geometry.end")
            return bounds
        }
    }
    private func observedCoordinateWindow(_ handle: String, _ identity: ProcessIdentity, _ windowID: UInt32) throws -> WindowInfo {
        let window = try coordinateWindow(identity, windowID)
        try WindowGeometry.validateObservedSize(observed: observedWindowBounds[handle]?[windowID], current: window.bounds)
        return window
    }
    static func actionKey(_ value: String) -> String {
        let name = AXTextFormatter.actionName(value)
        return name.filter { !$0.isWhitespace }.lowercased()
    }
    static func resolveAction(_ requested: String, names: [String]) throws -> String {
        if names.contains(requested) { return requested }
        let matches = names.filter { actionKey($0) == actionKey(requested) }
        guard matches.count == 1, let action = matches.first else {
            throw NativeFailure(code: "NATIVE_ERROR", message: "Action is missing or ambiguous; read details=true and use its complete name")
        }
        return action
    }
    static var actionResult: JSONValue { .object(["dispatched": .bool(true), "verified": .bool(false)]) }

    // Only observation failures allow a fresh read. Input failures can follow
    // partial effects and keep their original classification.
    static func observationFailure(_ failure: NativeFailure) -> NativeFailure {
        guard failure.accessibilityError == AXError.invalidUIElement.rawValue else { return failure }
        return NativeFailure(code: "STALE_SNAPSHOT",
                             message: "Accessibility tree changed during observation; read fresh getAXState",
                             accessibilityError: failure.accessibilityError)
    }

    func execute(_ method: String, params: RequestParameters, catalog: ApplicationCatalogSnapshot, installed: InstalledApplication? = nil,
                 trace: ScreenshotTrace? = nil) throws -> DriverOutcome {
        if method == "setSemanticText" { return .result(try executeSemanticText(params)) }
        do { return try executeOperation(method, params: params, catalog: catalog, installed: installed, trace: trace) }
        catch {
            if !["getContinuousClock", "passiveReadiness", "passiveScreenshot"].contains(method) {
                structuredSession = nil; structuredScope = nil; semanticCapture = nil
            }
            throw error
        }
    }
    private func executeSemanticText(_ params: RequestParameters) throws -> JSONValue {
        var succeeded = false
        defer { if !succeeded { structuredSession = nil; structuredScope = nil; semanticCapture = nil } }
        do {
            let request = try AXSemanticTextRequest(params)
            let budget = AXStructuredBudget(maxReadCalls: 48, seconds: Double(request.dispatchBudgetMs) / 1000,
                maximumAXTimeout: axTimeout, checkCancellation: { try self.cancellation.check() })
            try budget.check()
            guard !closed else { throw NativeFailure(code: "NATIVE_CLOSED", message: "Helper is closing") }
            let identity = try validateIdentity(request.appHandle)
            try NativePlatform.requireUnlocked(observeSession()); try NativePlatform.requireAccessibility()
            guard let capture = semanticCapture, let session = structuredSession, identity == capture.owner,
                  structuredScope == capture.scope, capture.referenceSessionID == session.id,
                  capture.helperSessionID == NativeContinuousClock.sessionID else { throw NativeFailure(code: "STALE_SNAPSHOT", message: "No exact current semantic capture is retained") }
            let hooks = AXSemanticTextHooks(target: { capture, budget in
                try budget.check()
                guard try self.validateIdentity(request.appHandle) == capture.owner else { throw NativeFailure(code: "STALE_APP", message: "Semantic process incarnation changed") }
                try NativePlatform.requireUnlocked(self.observeSession()); try NativePlatform.requireAccessibility()
                let current = try self.passiveEnvironment.observe(capture.owner, request.windowID)
                try PassiveVisibility.validate(current, owner: capture.owner, windowID: request.windowID)
                guard current.authorizationID == capture.authorizationID, current.window.bounds == capture.bounds,
                      let root = capture.nodes[capture.rootID], try self.ax().semanticWindowID(root.element, budget: budget) == request.windowID else {
                    throw NativeFailure(code: "STALE_SNAPSHOT", message: "Semantic window provenance changed")
                }
                try budget.check()
            }, owner: { try AXStructuredSession.systemOwnerPID($0, budget: $1) },
               window: { try self.ax().semanticElement($0, name: "AXWindow", budget: $1) },
               focus: { try self.ax().semanticFocus($0, budget: $1) },
               read: { element, names, budget in
                   let raw = try self.ax().structuredBatch(element, names: names, budget: budget)
                   return try Dictionary(uniqueKeysWithValues: names.map { name in (name, try session.decode(raw[name], name: name).json) })
               }, writable: { try self.ax().semanticWritable($0, budget: $1) },
               setLiteral: { try self.ax().semanticSetLiteral($0, text: $1, budget: $2, beginMutation: $3) })
            let result = try AXSemanticTextInsertion.insert(request, capture: capture, publishedSnapshotID: snapshots[capture.scope]?.id, budget: budget, hooks: hooks)
            semanticCapture = nil // One attempt; same-scope identity session survives successful insertion.
            succeeded = true
            return result
        } catch let failure as NativeFailure {
            throw NativeFailure(code: failure.code, message: failure.message, accessibilityError: failure.accessibilityError,
                                inputDispatched: failure.inputDispatched ?? false)
        } catch { throw NativeFailure(code: "NATIVE_ERROR", message: error.localizedDescription, inputDispatched: false) }
    }
    private func executeOperation(_ method: String, params: RequestParameters, catalog: ApplicationCatalogSnapshot, installed: InstalledApplication? = nil,
                 trace: ScreenshotTrace? = nil) throws -> DriverOutcome {
        try cancellation.check()
        guard !closed else { throw NativeFailure(code: "NATIVE_CLOSED", message: "Helper is closing") }
        // Dispatch before observeSession/validateIdentity: those active helpers can mutate input state on failure.
        if method == "getContinuousClock" { return .result(try passiveEnvironment.continuousClock()) }
        if method == "passiveReadiness" { return .result(try passiveReadiness(params)) }
        if method == "passiveScreenshot" { return .capture(try preparePassiveCapture(params)) }
        let locked = observeSession()
        if method == "getCapabilities" {
            let clock = try? NativeContinuousClock.sample()
            return .result(.object(["platform": .string("macos"), "permissions": .object([
                "accessibility": .bool(accessibilityTrusted()), "screenRecording": .bool(CGPreflightScreenCaptureAccess())]),
                "sessionLocked": locked.map(JSONValue.bool) ?? .null,
                "semanticTextInput": .object(["version": .number(1), "keys": .array([.string("left"), .string("right")]), "modifiers": .array([])]),
                "features": .object(["ocr": WindowOCR.capability,
                    "structuredAXEvidence": .object(["schema": .number(1), "supported": .bool(true), "hostOnly": .bool(true)]),
                    "semanticTextInsertion": AXSemanticTextInsertion.capability,
                    "passiveScreenshot": Self.passiveCapability,
                    "passiveReadiness": .object(["supported": .bool(clock != nil), "hostOnly": .bool(true), "inputEligible": .bool(false), "noPixels": .bool(true)]),
                    "continuousClock": .object(["supported": .bool(clock != nil), "source": .string("mach_continuous_time"), "includesSleep": .bool(true)])]),
                "continuousClock": clock ?? .null,
                "methods": .array(NativeProtocol.modelMethods.map(JSONValue.string)), "coordinateSpace": .string("window-points"), "browser": .bool(false)]))
        }
        if method == "listApps" { return .result(.array(catalog.applications.filter { $0.regular && $0.name != nil }.map(\.json))) }
        try NativePlatform.requireUnlocked(locked)
        if method == "getApp" {
            let selector = try params.string("selector")
            let matches = catalog.applications.filter { $0.matches(selector) }
            if matches.isEmpty, let installed {
                let authorization = try ApplicationAuthorization.describeInstalled(installed)
                let previous = targets.filter { if case .pending(let app, _) = $0.value { return app.path == installed.path }; return false }
                if let same = previous.first(where: { if case .pending(_, let value) = $0.value { return value == authorization }; return false }) {
                    return .result(pendingApplication(installed, handle: same.key, authorization: authorization))
                }
                for (handle, _) in previous { forget(handle) }
                let handle = try identifier("app")
                targets[handle] = .pending(installed, authorization)
                return .result(pendingApplication(installed, handle: handle, authorization: authorization))
            }
            guard !matches.isEmpty else { throw NativeFailure(code: "APP_UNAVAILABLE", message: "No running or installed application matches selector") }
            guard matches.count == 1, let app = matches.first else { throw NativeFailure(code: "AMBIGUOUS_APP", message: "Select an exact PID from listApps") }
            let identity = try NativePlatform.identity(app.pid)
            let authorization = try ApplicationAuthorization.describe(identity, name: app.name ?? selector, expectedExecutablePath: app.executablePath)
            let handle = try acquire(identity)
            var response = app.json.object ?? [:]
            response["appHandle"] = .string(handle)
            response["authorization"] = authorization
            return .result(.object(response))
        }
        let handle = try params.string("appHandle")
        if method == "launchApp" {
            guard case .pending(let app, let authorization)? = targets[handle] else {
                throw NativeFailure(code: "STALE_APP", message: "Pending application selection expired; call getApp again")
            }
            guard try ApplicationAuthorization.describeInstalled(app) == authorization else {
                forget(handle)
                throw NativeFailure(code: "STALE_APP", message: "Application executable changed before launch; select it again")
            }
            return .launch(ApplicationLaunch(handle: handle, application: app, authorization: authorization))
        }
        let identity = try validateIdentity(handle)
        if method == "listWindows" {
            let windows = NativePlatform.windows().filter { $0.pid == identity.pid }
            // Remove closed window scopes using the current WindowServer identity set.
            let ids = Set(windows.map(\.windowID))
            if structuredScope?.appHandle == handle, let id = structuredScope?.windowID, !ids.contains(id) {
                structuredSession = nil; structuredScope = nil; semanticCapture = nil
            }
            audit(.inputStateWrite)
            snapshots = snapshots.filter { key, _ in key.appHandle != handle || (key.windowID.map { ids.contains($0) } ?? true) }
            semanticSnapshots.forgetClosedWindows(appHandle: handle, retaining: ids)
            observedWindowBounds[handle] = observedWindowBounds[handle]?.filter { ids.contains($0.key) }
            return .result(.array(windows.map(\.json)))
        }
        if method == "getState" {
            semanticCapture = nil // Any capture replacement immediately revokes old input admission.
            audit(.inputStateWrite)
            let windowID = try params.optionalWindowID()
            if structuredScope != SnapshotScope(appHandle: handle, windowID: windowID) { structuredSession = nil; structuredScope = nil }
            snapshots.removeValue(forKey: SnapshotScope(appHandle: handle, windowID: windowID))
            if let windowID { observedWindowBounds[handle]?.removeValue(forKey: windowID) }
            else { observedWindowBounds.removeValue(forKey: handle) }
        }
        if method != "screenshot" { try NativePlatform.requireAccessibility() }
        switch method {
        case "show":
            audit(.foreground)
            let windowID = try params.optionalWindowID()
            if let windowID { _ = try NativePlatform.ownedWindow(identity.pid, windowID) }
            let beforePID = NativePlatform.frontPID()
            let beforeWindow = NativePlatform.windows().first { $0.isOnScreen }?.windowID
            let restored = try ax().restoreWindow(windowID, owner: identity)
            _ = try validateIdentity(handle)
            try NativePlatform.requireUnlocked(observeSession())
            let afterPID = NativePlatform.frontPID()
            let afterWindow = NativePlatform.windows().first { $0.isOnScreen }?.windowID
            let changed: JSONValue
            if let beforePID, let afterPID, let beforeWindow, let afterWindow {
                changed = .bool(beforePID != afterPID || beforeWindow != afterWindow)
            } else { changed = .null }
            return .result(.object(["dispatched": .bool(true), "verified": .bool(false),
                "windowId": restored.map { .number(Double($0)) } ?? .null, "foregroundChanged": changed]))
        case "activate":
            audit(.foreground)
            let window = try params.optionalWindowID()
            if let window { _ = try NativePlatform.ownedWindow(identity.pid, window) }
            return .foreground(ForegroundPlan(appHandle: handle, identity: identity, snapshotID: nil, index: nil, targetWindowID: window, role: nil, main: nil, minimized: nil))
        case "getState":
            let structured = try params.optionalBoolean("includeStructuredEvidence") ?? false
            var structuredSucceeded = !structured
            defer { if !structuredSucceeded { structuredSession = nil; structuredScope = nil; semanticCapture = nil } }
            let structuredBudget = structured ? AXStructuredBudget(maximumAXTimeout: axTimeout, checkCancellation: { try self.cancellation.check() }) : nil
            let window = try params.optionalWindowID()
            let structuredIncludesMenus = structured ? (try params.optionalBoolean("includeMenus") == true) : false
            if structured && (window == nil || structuredIncludesMenus) {
                throw RequestParameters.invalid("Structured AX evidence requires an exact windowId and excludes menus")
            }
            if let window { _ = try NativePlatform.ownedWindow(identity.pid, window) }
            var structuredWindowBefore: PassiveWindowObservation?
            if let structuredBudget, let window {
                try structuredBudget.check()
                let before = try passiveEnvironment.observe(identity, window)
                try PassiveVisibility.validate(before, owner: identity, windowID: window)
                try structuredBudget.check()
                structuredWindowBefore = before
            }
            let projection: AXProjection
            do {
                projection = try ax().project(identity: identity, windowID: window,
                    maxElements: structured ? min(400, try params.integer("maxElements", in: 1...10000)) : params.integer("maxElements", in: 1...10000),
                    maxDepth: structured ? min(30, try params.integer("maxDepth", in: 1...100)) : params.integer("maxDepth", in: 1...100),
                    includeMenus: params.optionalBoolean("includeMenus") ?? false, details: params.optionalBoolean("details") ?? false,
                    structuredBudget: structuredBudget)
            } catch let failure as NativeFailure {
                if structured { structuredSession = nil; structuredScope = nil; semanticCapture = nil }
                throw Self.observationFailure(failure)
            }
            _ = try validateIdentity(handle)
            try NativePlatform.requireUnlocked(observeSession())
            try NativePlatform.requireAccessibility()
            if let window { _ = try NativePlatform.ownedWindow(identity.pid, window) }
            try cancellation.check()
            let observedWindows = NativePlatform.windows().filter { $0.pid == identity.pid }
            let id = try identifier("snapshot")
            audit(.inputStateWrite)
            let scope = SnapshotScope(appHandle: handle, windowID: window)
            var structuredEvidence: JSONValue?
            var pendingSemanticCapture: AXSemanticCapture?
            if let structuredBudget, let window {
                guard let root = projection.structuredRoot else {
                    structuredSession = nil; structuredScope = nil; semanticCapture = nil
                    throw NativeFailure(code: "UNSUPPORTED", message: "Structured AX evidence requires one unambiguous selected window root")
                }
                if structuredScope != scope || structuredSession == nil { structuredSession = AXStructuredSession(); structuredScope = scope }
                guard let session = structuredSession else { throw NativeFailure(code: "NATIVE_ERROR", message: "Structured AX session unavailable") }
                do {
                    let target: JSONValue = .object(["appHandle": .string(handle), "pid": .number(Double(identity.pid)),
                        "processBirth": .object(["seconds": .string(String(identity.startedSeconds)), "microseconds": .string(String(identity.startedMicroseconds))]),
                        "windowId": .number(Double(window))])
                    guard let before = structuredWindowBefore else { throw NativeFailure(code: "VISIBILITY_UNKNOWN", message: "Structured AX window provenance missing") }
                    structuredEvidence = try session.collect(root: root, snapshotID: id, target: target,
                        windowEvidence: AXStructuredSession.verifiedWindowEvidence(before, owner: identity, windowID: window),
                        maxNodes: params.integer("maxElements", in: 1...10000), maxDepth: params.integer("maxDepth", in: 1...100),
                        budget: structuredBudget, initialReasons: projection.structuredAmbiguity ? ["ambiguous_window_root"] : [], ownerPID: identity.pid,
                        read: { try self.ax().structuredBatch($0, names: $1, budget: $2) })
                    _ = try validateIdentity(handle)
                    try NativePlatform.requireUnlocked(observeSession())
                    try NativePlatform.requireAccessibility()
                    _ = try NativePlatform.ownedWindow(identity.pid, window)
                    try structuredBudget.check()
                    let after = try passiveEnvironment.observe(identity, window)
                    try PassiveVisibility.unchanged(before: before, after: after, owner: identity, windowID: window)
                    if let evidence = structuredEvidence, evidence["traversal"]["status"] == .string("complete") {
                        pendingSemanticCapture = try session.semanticCapture(envelope: evidence, scope: scope, owner: identity,
                            authorizationID: before.authorizationID, bounds: before.window.bounds)
                    } else { structuredSession = nil; structuredScope = nil; semanticCapture = nil }
                    try structuredBudget.check()
                    try cancellation.check()
                } catch {
                    structuredSession = nil; structuredScope = nil; semanticCapture = nil
                    if let failure = error as? NativeFailure { throw Self.observationFailure(failure) }
                    throw error
                }
            }
            let nativeSnapshot = NativeSnapshot(id: id, scope: scope, elements: projection.indexed,
                semanticText: projection.semanticText, windowBounds: observedWindows.first(where: { $0.windowID == window })?.bounds, capturedAtNanoseconds: DispatchTime.now().uptimeNanoseconds, owner: identity, executablePath: NativePlatform.executablePath(identity.pid))
            snapshots[scope] = nativeSnapshot
            semanticSnapshots.record(nativeSnapshot, truncated: projection.truncated, structured: structuredBudget != nil)
            semanticCapture = pendingSemanticCapture // Independent structured-mode authority.
            for observed in observedWindows where window == nil || observed.windowID == window {
                observedWindowBounds[handle, default: [:]][observed.windowID] = observed.bounds
            }
            var response: [String: JSONValue] = ["appHandle": .string(handle), "pid": .number(Double(identity.pid)),
                "windowId": window.map { .number(Double($0)) } ?? .null,
                "focusedWindowId": projection.focusedWindowID.map { .number(Double($0)) } ?? .null,
                "snapshotId": .string(id), "tree": .string(projection.tree), "elements": .array(projection.elements),
                "windows": .array(observedWindows.map(\.json)), "truncated": .bool(projection.truncated)]
            if let structuredEvidence { response["structuredEvidence"] = structuredEvidence }
            structuredSucceeded = true
            return .result(.object(response))
        case "screenshot":
            let ocr = try ScreenshotOCROptions(params)
            let windowID = try params.windowID()
            try coordinateSnapshot(handle, params, windowID)
            trace?.mark("screen-permission.begin")
            try NativePlatform.requireScreenRecording()
            trace?.mark("screen-permission.end")
            trace?.mark("geometry.before.begin")
            let window = try coordinateWindow(identity, windowID, trace: trace)
            trace?.mark("geometry.before.end")
            return .capture(CaptureTarget(appHandle: handle, process: identity, window: window,
                includeOCR: ocr.includeOCR, observationNonce: ocr.observationNonce, snapshotID: try params.optionalString("snapshotId")))
        case "paste":
            return .paste(PastePlan(handle: handle, text: try params.string("text"), format: try params.optionalString("format") ?? "text",
                                   maxBytes: try params.integer("maxClipboardBytes", in: 1024...Int.max),
                                   readTimeout: .milliseconds(try params.integer("pasteReadTimeoutMs", in: 1...2147483647)),
                                   maxElements: try params.integer("maxElements", in: 1...10000), maxDepth: try params.integer("maxDepth", in: 1...100)))
        case "typeText", "pressKey":
            // OpenBot local patch: keyboard requests are pinned to one observed
            // foreground native window. Check on this actor before each input event, never
            // activate a different window or silently route into a system panel.
            let expected = UInt32(try params.integer("expectedWindowId", in: 1...Int(UInt32.max)))
            let access = ax()
            let checkTarget = {
                try NativePlatform.verify(identity)
                _ = try NativePlatform.ownedWindow(identity.pid, expected)
                let recipient = try access.keyboardRecipient(identity, catalog: catalog)
                guard recipient == identity else {
                    throw NativeFailure(code: "WINDOW_CHANGED", message: "Keyboard recipient left the selected process")
                }
                try KeyboardWindowGuard.requireForeground(expected: expected, pid: identity.pid,
                    observed: Self.observeKeyboardForeground(identity, targetWindowID: expected, access: access))
            }
            var semanticCheck: (Bool) throws -> Void = { _ in }
            if let raw = params.values["semanticText"] {
                guard let object = raw.object, Set(object.keys) == ["snapshotId", "elementIndex"],
                      let snapshotID = object["snapshotId"]?.string, let number = object["elementIndex"]?.number,
                      let index = Int(exactly: number), index >= 0 else { throw RequestParameters.invalid("Invalid semanticText snapshot/index") }
                let snapshot = try semanticSnapshots.consume(snapshotID, appHandle: handle, windowID: expected, owner: identity)
                guard let reference = snapshot.elements[index],
                      let original = snapshot.semanticText[index], SemanticTextGuard.eligible(original),
                      let originalWindow = snapshot.windowBounds else { throw SemanticTextGuard.stale() }
                if method == "typeText" { try SemanticTextGuard.validateInsertion(params.string("text")) }
                else { try SemanticTextGuard.validateKey(params.string("key"), modifiers: params.modifiers()) }
                semanticCheck = { dispatched in
                    try NativePlatform.requireUnlocked(NativePlatform.sessionLocked())
                    try NativePlatform.requireAccessibility()
                    let now = DispatchTime.now().uptimeNanoseconds
                    guard snapshot.executablePath != nil, NativePlatform.executablePath(identity.pid) == snapshot.executablePath,
                          now >= snapshot.capturedAtNanoseconds, now - snapshot.capturedAtNanoseconds <= 60_000_000_000 else { throw SemanticTextGuard.stale() }
                    let window = try NativePlatform.ownedWindow(identity.pid, expected)
                    guard window.bounds == originalWindow,
                          try access.enclosingWindow(reference, owner: identity).windowID == expected else { throw SemanticTextGuard.stale() }
                    let current = try access.semanticTextObservation(reference, owner: identity, includeContent: !dispatched)
                    try SemanticTextGuard.validate(expected: original, current: current, dispatched: dispatched)
                }
            }
            if method == "typeText" { try inputs().0.typeText(params.string("text"), to: identity.pid, beforeEvent: checkTarget, beforeEventState: semanticCheck) }
            else { try inputs().0.pressKey(params.string("key"), modifiers: params.modifiers(), to: identity.pid, beforeEvent: checkTarget, beforeEventState: semanticCheck) }
        case "setValue": try ax().setValue(element(handle, params), params.string("value"))
        case "selectText":
            try ax().selectText(element(handle, params), text: params.string("text"), prefix: params.optionalString("prefix"),
                                suffix: params.optionalString("suffix"), mode: params.optionalString("selectionType") ?? "text")
        case "performSecondaryAction":
            let selected = try element(handle, params)
            let requested = try params.string("action")
            let action = try Self.resolveAction(requested, names: ax().actions(selected))
            if action == "AXRaise" {
                try ax().requireEnabled(selected)
                return .foreground(ForegroundPlan(appHandle: handle, identity: identity, snapshotID: try params.string("snapshotId"),
                    index: try params.integer("elementIndex", in: 0...Int.max), targetWindowID: try ax().windowID(selected),
                    role: try ax().string(selected, "AXRole"), main: try ax().boolean(selected, "AXMain"), minimized: try ax().boolean(selected, "AXMinimized")))
            }
            try ax().perform(selected, action)
        case "click", "hover":
            let button = try params.optionalString("mouseButton") ?? "left"
            let count = params.contains("clickCount") ? try params.integer("clickCount", in: 1...2) : 1
            guard button == "left" || (["right", "middle"].contains(button) && count == 1) else { throw RequestParameters.invalid("Unsupported mouse button or click count") }
            let modifiers = try params.modifiers()
            let window: WindowInfo
            let point: WindowPoint
            var hoverElement: AXUIElement?
            if params.contains("elementIndex") {
                guard !params.contains("x"), !params.contains("y"), !params.contains("windowId") else { throw RequestParameters.invalid("Element and coordinate targets cannot be combined") }
                let selected = try element(handle, params)
                hoverElement = selected
                if method == "click" {
                    let names = try ax().actions(selected)
                    let action: String? = !modifiers.isEmpty ? nil : button == "right" && names.contains("AXShowMenu") ? "AXShowMenu"
                        : (button == "left" && count == 1 ? (names.contains("AXPress") ? "AXPress" : names.contains("AXPick") ? "AXPick" : nil) : nil)
                    if let action {
                        try ax().perform(selected, action)
                        return .result(Self.actionResult)
                    }
                    try ax().requireEnabled(selected)
                }
                guard let bounds = try ax().bounds(selected), bounds.width > 0, bounds.height > 0 else { throw NativeFailure(code: "NATIVE_ERROR", message: "Element has no pointer bounds") }
                window = try ax().enclosingWindow(selected, owner: identity)
                point = WindowPoint(x: bounds.x + bounds.width / 2 - window.bounds.x, y: bounds.y + bounds.height / 2 - window.bounds.y)
            } else {
                let id = try params.windowID()
                try coordinateSnapshot(handle, params, id)
                window = try observedCoordinateWindow(handle, identity, id)
                point = try params.point()
            }
            let route = WindowRoute(owner: identity, windowID: window.windowID, bounds: window.bounds)
            if method == "hover" {
                try WindowPointerInput.validate(point, in: route)
                if hoverElement == nil {
                    hoverElement = try ax().element(at: CGPoint(x: window.bounds.x + point.x, y: window.bounds.y + point.y), owner: identity)
                    if let hit = hoverElement, try ax().windowID(hit) != window.windowID { hoverElement = nil }
                }
                let hover = hovers[handle] ?? AXHover()
                hovers[handle] = hover
                if try hover.move(to: hoverElement, in: route, access: ax()) {
                    return .result(Self.hoverResult(route: "accessibility", pointerMoved: false))
                }
                return .hover(route, point)
            }
            try inputs().1.click(in: route, at: point, button: button, count: count, modifiers: modifiers)
        case "scroll", "drag":
            let id = try params.windowID()
            try coordinateSnapshot(handle, params, id)
            let window = try observedCoordinateWindow(handle, identity, id)
            let route = WindowRoute(owner: identity, windowID: id, bounds: window.bounds)
            if method == "scroll" {
                let dx = params.contains("deltaLinesX") ? try params.integer("deltaLinesX", in: -10...10) : 0
                let dy = params.contains("deltaLinesY") ? try params.integer("deltaLinesY", in: -10...10) : 0
                try inputs().1.scroll(in: route, at: params.point(), deltaLinesX: Int32(dx), deltaLinesY: Int32(dy))
            } else {
                try inputs().1.drag(in: route, from: params.point("fromX", "fromY"), to: params.point("toX", "toY"),
                    durationMs: params.integer("durationMs", in: 1...5000), steps: params.integer("steps", in: 1...240),
                                      button: params.optionalString("mouseButton") ?? "left", modifiers: params.modifiers())
            }
        default: throw NativeFailure(code: "UNSUPPORTED", message: method)
        }
        return .result(Self.actionResult)
    }

    func performPaste(_ plan: PastePlan, beforeDispatch: @MainActor @Sendable () throws -> Void) async throws {
        let identity = try validateIdentity(plan.handle)
        let command = try ax().pasteCommand(identity.pid, maxElements: plan.maxElements, maxDepth: plan.maxDepth)
        try await beforeDispatch()
        try cancellation.check()
        _ = try validateIdentity(plan.handle)
        try NativePlatform.requireUnlocked(observeSession())
        try ax().perform(command, "AXPress")
    }

    private func pendingApplication(_ app: InstalledApplication, handle: String, authorization: JSONValue) -> JSONValue {
        var value: [String: JSONValue] = ["appHandle": .string(handle), "pid": .null, "name": .string(app.name), "authorization": authorization]
        if let bundleID = app.bundleID { value["bundleId"] = .string(bundleID) }
        return .object(value)
    }
    func finishLaunch(_ plan: ApplicationLaunch, pid: Int32) throws -> JSONValue {
        try cancellation.check()
        guard case .pending(let app, let original)? = targets[plan.handle], app == plan.application, original == plan.authorization,
              try ApplicationAuthorization.describeInstalled(app) == original else {
            forget(plan.handle)
            throw NativeFailure(code: "STALE_APP", message: "Application selection changed during launch")
        }
        let identity = try NativePlatform.identity(pid)
        let actual = try ApplicationAuthorization.describe(identity, name: app.name, expectedExecutablePath: app.executablePath)
        if original["persistable"] == .bool(true), actual["id"] != original["id"] {
            forget(plan.handle)
            throw NativeFailure(code: "STALE_APP", message: "Launched application does not match the approved signing identity")
        }
        targets[plan.handle] = .running(identity)
        var value: [String: JSONValue] = ["appHandle": .string(plan.handle), "pid": .number(Double(pid)), "name": .string(app.name)]
        if let bundleID = app.bundleID { value["bundleId"] = .string(bundleID) }
        return .object(value)
    }

    func foregroundObservation(_ plan: ForegroundPlan) throws -> ForegroundObservation {
        _ = try validateIdentity(plan.appHandle)
        try NativePlatform.requireUnlocked(observeSession())
        return try Self.observeKeyboardForeground(plan.identity, targetWindowID: plan.targetWindowID, access: ax())
    }
    private static func observeKeyboardForeground(_ identity: ProcessIdentity, targetWindowID: UInt32?, access: AXAccess) throws -> ForegroundObservation {
        let systemFocusedPID = try access.focusedApplicationPID()
        let focusedWindowID = try access.focusedWindowID(identity.pid)
        let windows = NativePlatform.windows()
        let top = windows.first { $0.isOnScreen }
        let target = targetWindowID.flatMap { id in windows.first { $0.windowID == id } }
        return ForegroundObservation(frontPID: NativePlatform.frontPID(), focusedWindowID: focusedWindowID,
            frontWindowID: top?.windowID, frontWindowPID: top?.pid, systemFocusedPID: systemFocusedPID,
            targetWindowID: target?.windowID, targetWindowPID: target?.pid,
            targetWindowIsOnScreen: target?.isOnScreen, targetWindowOnCurrentSpace: target?.onCurrentSpace)
    }
    static func shouldRaise(_ plan: ForegroundPlan, before: ForegroundObservation) -> Bool {
        guard let id = plan.targetWindowID else { return true }
        if !plan.isRaise {
            return !KeyboardWindowGuard.matchesForeground(expected: id, pid: plan.identity.pid, observed: before)
        }
        return !(plan.role == "AXWindow" && plan.main == true && plan.minimized == false && before.frontPID == plan.identity.pid
                 && before.focusedWindowID == id && before.frontWindowID == id && before.frontWindowPID == plan.identity.pid)
    }
    static func canConfirmUnsupportedActivationRaise(_ plan: ForegroundPlan, failure: NativeFailure) -> Bool {
        !plan.isRaise && plan.targetWindowID != nil && failure.code == "AX_RAISE_UNSUPPORTED"
            && [AXError.attributeUnsupported.rawValue, AXError.actionUnsupported.rawValue,
                AXError.notImplemented.rawValue].contains(failure.accessibilityError ?? 0)
    }
    func raise(_ plan: ForegroundPlan) throws {
        audit(.foreground)
        _ = try validateIdentity(plan.appHandle)
        try NativePlatform.requireUnlocked(observeSession())
        try NativePlatform.requireAccessibility()
        if !plan.isRaise, let window = plan.targetWindowID {
            try ax().raiseWindow(window, owner: plan.identity)
            return
        }
        guard let id = plan.snapshotID, let index = plan.index, let element = try snapshot(plan.appHandle, id).elements[index] else {
            throw NativeFailure(code: "STALE_SNAPSHOT", message: "Raise target is no longer available")
        }
        try ax().perform(element, "AXRaise")
    }
    func finishCapture(_ target: CaptureTarget, image: CapturedPNG, ocr: OCRProjection? = nil, trace: ScreenshotTrace? = nil) throws -> JSONValue {
        if target.passive != nil { return try finishPassiveCapture(target, image: image, ocr: ocr) }
        trace?.mark("postflight.begin")
        try cancellation.check()
        let identity = try validateIdentity(target.appHandle)
        guard identity == target.process else { throw NativeFailure(code: "STALE_APP", message: "Capture process identity changed") }
        if let snapshotID = target.snapshotID {
            let current = try snapshot(target.appHandle, snapshotID)
            guard current.scope.windowID == nil || current.scope.windowID == target.window.windowID else {
                throw NativeFailure(code: "STALE_SNAPSHOT", message: "Capture snapshot belongs to another window")
            }
        }
        try NativePlatform.requireUnlocked(observeSession())
        try NativePlatform.requireScreenRecording()
        trace?.mark("geometry.after.begin")
        let after = try coordinateWindow(identity, target.window.windowID, trace: trace)
        trace?.mark("geometry.after.end")
        guard after.bounds == target.window.bounds else { throw NativeFailure(code: "WINDOW_CHANGED", message: "Window moved or resized during capture; observe again") }
        audit(.inputStateWrite)
        observedWindowBounds[target.appHandle, default: [:]][after.windowID] = after.bounds
        trace?.mark("base64.begin")
        let encoded = image.bytes.base64EncodedString()
        trace?.mark("base64.end")
        trace?.mark("postflight.end")
        var result: [String: JSONValue] = ["mimeType": .string("image/png"), "data": .string(encoded),
            "pixelWidth": .number(Double(image.width)), "pixelHeight": .number(Double(image.height)), "bounds": after.bounds.json,
            "coordinateSpace": .string("window-points"), "windowId": .number(Double(after.windowID)),
            "imageSha256": .string(OCRProjection.digest(image.bytes))]
        if target.includeOCR {
            guard let ocr, let nonce = target.observationNonce else {
                throw NativeFailure(code: "OCR_FAILED", message: "Requested OCR has no complete native receipt")
            }
            result["observationNonce"] = .string(nonce)
            result["ocr"] = ocr.json(image: image, observationNonce: nonce, snapshotID: target.snapshotID)
        }
        return .object(result)
    }
    static var passiveCapability: JSONValue {
        .object(["supported": .bool(WindowOCR.supported), "hostOnly": .bool(true), "requiresOCR": .bool(true),
            "inputEligible": .bool(false), "requiresFrontmost": .bool(true), "requiresUnoccluded": .bool(true),
            "scope": .string("currently-visible-window-only"), "maxDurationMs": .number(10_000), "captureTimeoutMs": .number(5_000)])
    }
    private func passiveOwner(_ handle: String) throws -> ProcessIdentity {
        guard !closed, case .running(let owner)? = targets[handle] else {
            throw NativeFailure(code: "STALE_APP", message: "Passive application handle expired; select the running application again")
        }
        try passiveEnvironment.verifyOwner(owner)
        return owner
    }
    private func passiveReadiness(_ params: RequestParameters) throws -> JSONValue {
        // Sample at method entry, before permission/signature/CG work. The host's initial t0 must include this work.
        let clock = try passiveEnvironment.continuousClock()
        let nonce = try RequestParameters.validatedObservationNonce(params.optionalString("observationNonce"))
        let handle = try params.string("appHandle")
        let windowID = try params.windowID()
        try NativePlatform.requireUnlocked(passiveEnvironment.sessionLocked())
        try passiveEnvironment.requireScreenRecording()
        let owner = try passiveOwner(handle)
        let observation = try passiveEnvironment.observe(owner, windowID)
        try passiveEnvironment.verifyOwner(owner)
        try NativePlatform.requireUnlocked(passiveEnvironment.sessionLocked())
        try passiveEnvironment.requireScreenRecording()
        try cancellation.check()
        let reason = try PassiveVisibility.readinessReason(observation, owner: owner, windowID: windowID)
        return .object(["kind": .string("passive-readiness"), "mode": .string("passive"), "inputEligible": .bool(false),
            "ready": .bool(reason == "READY"), "reason": .string(reason), "observationNonce": .string(nonce),
            "target": .object(["windowId": .number(Double(windowID)), "pid": .number(Double(owner.pid)),
                "processBirth": .object(["seconds": .string(String(owner.startedSeconds)), "microseconds": .string(String(owner.startedMicroseconds))]),
                "authorizationId": .string(observation.authorizationID)]), "clock": clock])
    }
    private func preparePassiveCapture(_ params: RequestParameters) throws -> CaptureTarget {
        guard try params.optionalBoolean("includeOCR") == true else {
            throw RequestParameters.invalid("passiveScreenshot requires includeOCR=true")
        }
        let options = try ScreenshotOCROptions(params)
        let nonce = try params.string("observationNonce")
        let handle = try params.string("appHandle")
        let windowID = try params.windowID()
        try NativePlatform.requireUnlocked(passiveEnvironment.sessionLocked())
        try passiveEnvironment.requireScreenRecording()
        let owner = try passiveOwner(handle)
        let before = try passiveEnvironment.observe(owner, windowID)
        try passiveEnvironment.verifyOwner(owner)
        try cancellation.check()
        try PassiveVisibility.validate(before, owner: owner, windowID: windowID)
        return CaptureTarget(appHandle: handle, process: owner, window: before.window,
            includeOCR: options.includeOCR, observationNonce: nonce, snapshotID: nil,
            passive: PassiveCaptureIdentity(observation: before, observationNonce: nonce))
    }
    private func finishPassiveCapture(_ target: CaptureTarget, image: CapturedPNG, ocr: OCRProjection?) throws -> JSONValue {
        try cancellation.check()
        guard let passive = target.passive, target.snapshotID == nil, target.includeOCR, let ocr,
              target.observationNonce == passive.observationNonce else {
            throw NativeFailure(code: "INVALID_REQUEST", message: "Passive capture has no isolated OCR receipt")
        }
        try NativePlatform.requireUnlocked(passiveEnvironment.sessionLocked())
        try passiveEnvironment.requireScreenRecording()
        let owner = try passiveOwner(target.appHandle)
        guard owner == target.process else { throw NativeFailure(code: "STALE_APP", message: "Passive process birth changed") }
        let after = try passiveEnvironment.observe(owner, target.window.windowID)
        try passiveEnvironment.verifyOwner(owner)
        try PassiveVisibility.unchanged(before: passive.observation, after: after, owner: owner, windowID: target.window.windowID)
        try cancellation.check()
        let digest = OCRProjection.digest(image.bytes)
        let provenance: JSONValue = .object(["source": .string("cg-window+sck"),
            "windowId": .number(Double(after.window.windowID)), "pid": .number(Double(owner.pid)),
            "processBirth": .object(["seconds": .string(String(owner.startedSeconds)), "microseconds": .string(String(owner.startedMicroseconds))]),
            "authorizationId": .string(after.authorizationID), "frontPid": .number(Double(owner.pid)),
            "onCurrentSpace": .bool(true), "isOnScreen": .bool(true), "spaceType": .number(0),
            "currentSpaceId": .string(String(after.currentSpaceID ?? 0)), "visibility": .string("frontmost-unoccluded-window"),
            "occlusionCheck": .string("conservative-cg-rectangles"), "scope": .string("currently-visible-window-only")])
        return .object(["mimeType": .string("image/png"), "data": .string(image.bytes.base64EncodedString()),
            "pixelWidth": .number(Double(image.width)), "pixelHeight": .number(Double(image.height)), "bounds": after.window.bounds.json,
            "coordinateSpace": .string("window-points"), "windowId": .number(Double(after.window.windowID)),
            "imageSha256": .string(digest), "observationNonce": .string(passive.observationNonce),
            "ocr": ocr.json(image: image, observationNonce: passive.observationNonce, snapshotID: nil),
            "mode": .string("passive"), "inputEligible": .bool(false),
            "passiveObservationId": .string("passive:" + passive.observationNonce), "provenance": provenance,
            "capturedAt": .string(ISO8601DateFormatter().string(from: Date()))])
    }
    static func hoverResult(route: String, pointerMoved: Bool) -> JSONValue {
        .object(["dispatched": .bool(true), "verified": .bool(false), "hoverRoute": .string(route), "systemPointerMoved": .bool(pointerMoved)])
    }
    func inputStateSummary() -> JSONValue {
        .object(["generation": .string(String(generation)), "snapshots": .array(snapshots.values.map { .string($0.id) }.sorted { ($0.string ?? "") < ($1.string ?? "") }),
            "bounds": .object(observedWindowBounds.reduce(into: [:]) { result, pair in
                result[pair.key] = .object(pair.value.reduce(into: [:]) { $0[String($1.key)] = $1.value.json })
            })])
    }
    func shutdown() {
        guard !closed else { return }
        closed = true
        // A clock-only connection never owns input observations or input resources.
        // Keep its EOF path free of input cleanup while preserving active cleanup.
        if !snapshots.isEmpty || !observedWindowBounds.isEmpty || !hovers.isEmpty || access != nil || keyboard != nil || pointer != nil || structuredSession != nil {
            audit(.inputStateWrite)
            snapshots.removeAll(); semanticSnapshots.clear(); observedWindowBounds.removeAll(); hovers.removeAll()
            access = nil; keyboard = nil; pointer = nil; structuredSession = nil; structuredScope = nil; semanticCapture = nil
        }
        if !targets.isEmpty { targets.removeAll() }
    }
}
