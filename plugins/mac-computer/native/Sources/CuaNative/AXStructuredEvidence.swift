// Host-only raw AX facts. No model proof, visibility inference or semantic completeness.
import Foundation
import ApplicationServices

final class AXStructuredBudget {
    private static let origin = ContinuousClock.now
    static func continuousSeconds() -> TimeInterval {
        let elapsed = origin.duration(to: ContinuousClock.now).components
        return Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1_000_000_000_000_000_000
    }
    let maxReadCalls: Int
    let maximumAXTimeout: Float
    private(set) var readCalls = 0
    private let deadline: TimeInterval
    private let now: () -> TimeInterval
    private let checkCancellation: () throws -> Void
    init(maxReadCalls: Int = 64, seconds: Double = 1, maximumAXTimeout: Float = 1, now: @escaping () -> TimeInterval = AXStructuredBudget.continuousSeconds,
         checkCancellation: @escaping () throws -> Void) {
        self.maxReadCalls = min(64, max(0, maxReadCalls)); self.now = now
        self.maximumAXTimeout = maximumAXTimeout.isFinite && maximumAXTimeout > 0 ? min(1, maximumAXTimeout) : 0.001
        self.deadline = now() + min(1, max(0, seconds))
        self.checkCancellation = checkCancellation
    }
    func check() throws {
        try checkCancellation()
        guard now() < deadline else { throw NativeFailure(code: "UNSUPPORTED", message: "Structured AX observation deadline exhausted") }
    }
    func remainingTimeout() throws -> Float {
        try check()
        let remaining = deadline - now()
        guard remaining > 0 else { throw NativeFailure(code: "UNSUPPORTED", message: "Structured AX observation deadline exhausted") }
        return min(maximumAXTimeout, Float(remaining))
    }
    func beginRead() throws -> Float {
        try check()
        guard readCalls < maxReadCalls else { throw NativeFailure(code: "UNSUPPORTED", message: "Structured AX read budget exhausted") }
        readCalls += 1
        return try remainingTimeout()
    }
}

struct AXStructuredAttribute {
    let status: String
    var type: String? = nil
    var value: JSONValue? = nil
    var errorCode: Int32? = nil
    var elements: [AXUIElement]? = nil
    var json: JSONValue {
        var result: [String: JSONValue] = ["status": .string(status)]
        if let type { result["type"] = .string(type) }
        if let value { result["value"] = value }
        if let errorCode { result["errorCode"] = .number(Double(errorCode)) }
        return .object(result)
    }
}

// The same retained references remain comparable only in this exact worker/window
// scope. IDs are not AXIdentifier, CFHash, text, or a cross-process identity.
final class AXStructuredSession {
    static let names = ["AXRole", "AXSubrole", "AXTitle", "AXValue", "AXIdentifier", "AXPosition", "AXSize",
                        "AXTextInputMarkedRange", "AXVisibleChildren", "AXChildren", "AXSheets", "AXFocused", "AXEnabled"]
    let id = UUID().uuidString.lowercased()
    private var references: [AXUIElement] = []
    private var keyedReferences: [String: AXUIElement] = [:]
    private let capacity: Int
    init(capacity: Int = 400) { self.capacity = min(400, max(1, capacity)) }
    var retainedCount: Int { references.count }
    func nodeID(_ element: AXUIElement) throws -> String {
        if let index = references.firstIndex(where: { CFEqual($0, element) }) { return "\(id):node:\(index)" }
        guard references.count < capacity else { throw NativeFailure(code: "UNSUPPORTED", message: "Structured AX retained identity capacity exhausted") }
        let index = references.count
        references.append(element)
        let key = "\(id):node:\(index)"
        keyedReferences[key] = element
        return key
    }
    func semanticCapture(envelope: JSONValue, scope: SnapshotScope, owner: ProcessIdentity,
                         authorizationID: String, bounds: WindowBounds) throws -> AXSemanticCapture {
        let expectedTarget: JSONValue = .object(["appHandle": .string(scope.appHandle), "pid": .number(Double(owner.pid)),
            "processBirth": .object(["seconds": .string(String(owner.startedSeconds)), "microseconds": .string(String(owner.startedMicroseconds))]),
            "windowId": scope.windowID.map { .number(Double($0)) } ?? .null])
        guard scope.windowID != nil, envelope["schema"] == .number(1), envelope["sessionId"] == .string(NativeContinuousClock.sessionID),
              envelope["target"] == expectedTarget, envelope["windowEvidence"]["authorizationId"] == .string(authorizationID),
              envelope["windowEvidence"]["bounds"] == bounds.json,
              envelope["traversal"]["status"] == .string("complete"), let snapshotID = envelope["snapshotId"].string,
              let rootID = envelope["rootId"].string, case .array(let rawNodes) = envelope["nodes"], rawNodes.count <= 400 else {
            throw NativeFailure(code: "UNSUPPORTED", message: "Only a complete structured capture can admit semantic input")
        }
        var nodes: [String: AXSemanticCapturedNode] = [:]
        for raw in rawNodes {
            guard let nodeID = raw["id"].string, let attributes = raw["attributes"].object,
                  let element = keyedReferences[nodeID], nodes[nodeID] == nil else { throw NativeFailure(code: "STALE_SNAPSHOT", message: "Structured capture membership is unavailable") }
            nodes[nodeID] = AXSemanticCapturedNode(element: element, attributes: attributes)
        }
        guard nodes[rootID] != nil else { throw NativeFailure(code: "STALE_SNAPSHOT", message: "Structured root reference is unavailable") }
        return AXSemanticCapture(snapshotID: snapshotID, referenceSessionID: id, scope: scope, owner: owner, authorizationID: authorizationID, bounds: bounds, rootID: rootID, nodes: nodes)
    }
    static func errorAttribute(_ error: AXError) throws -> AXStructuredAttribute {
        switch error {
        case .attributeUnsupported: return AXStructuredAttribute(status: "unsupported", errorCode: error.rawValue)
        case .noValue: return AXStructuredAttribute(status: "no_value", errorCode: error.rawValue)
        case .notImplemented: return AXStructuredAttribute(status: "not_implemented", errorCode: error.rawValue)
        case .failure: return AXStructuredAttribute(status: "read_error", errorCode: error.rawValue)
        default:
            throw NativeFailure(code: error == .apiDisabled ? "PERMISSION_DENIED" : "NATIVE_ERROR",
                                message: "Structured Accessibility read failed with error \(error.rawValue)", accessibilityError: error.rawValue)
        }
    }
    func decode(_ raw: CFTypeRef?, name: String) throws -> AXStructuredAttribute {
        let malformed = AXStructuredAttribute(status: "malformed")
        guard let raw else { return malformed }
        let cfType = CFGetTypeID(raw)
        if cfType == AXValueGetTypeID() {
            let wrapped = unsafeDowncast(raw, to: AXValue.self)
            if AXValueGetType(wrapped) == .axError {
                var error = AXError.success
                guard AXValueGetValue(wrapped, .axError, &error), error != .success else { return malformed }
                return try Self.errorAttribute(error)
            }
        }
        if ["AXChildren", "AXVisibleChildren", "AXSheets"].contains(name) {
            guard cfType == CFArrayGetTypeID(), let array = raw as? [AnyObject], array.count <= 400 else { return malformed }
            var elements: [AXUIElement] = []
            for value in array {
                guard CFGetTypeID(value) == AXUIElementGetTypeID() else { return malformed }
                elements.append(unsafeDowncast(value, to: AXUIElement.self))
            }
            let ids = try elements.map(nodeID)
            return AXStructuredAttribute(status: "value", type: "element_array", value: .array(ids.map(JSONValue.string)), elements: elements)
        }
        if name == "AXPosition" || name == "AXSize" || name == "AXTextInputMarkedRange" {
            guard cfType == AXValueGetTypeID() else { return malformed }
            let wrapped = unsafeDowncast(raw, to: AXValue.self)
            if name == "AXPosition" {
                var point = CGPoint.zero
                guard AXValueGetType(wrapped) == .cgPoint, AXValueGetValue(wrapped, .cgPoint, &point), point.x.isFinite, point.y.isFinite else { return malformed }
                return AXStructuredAttribute(status: "value", type: "point", value: .object(["x": .number(point.x), "y": .number(point.y)]))
            }
            if name == "AXSize" {
                var size = CGSize.zero
                guard AXValueGetType(wrapped) == .cgSize, AXValueGetValue(wrapped, .cgSize, &size), size.width.isFinite, size.height.isFinite, size.width >= 0, size.height >= 0 else { return malformed }
                return AXStructuredAttribute(status: "value", type: "size", value: .object(["width": .number(size.width), "height": .number(size.height)]))
            }
            var range = CFRange()
            guard AXValueGetType(wrapped) == .cfRange, AXValueGetValue(wrapped, .cfRange, &range),
                  range.location >= -1, range.length >= 0 else { return malformed }
            if range.location >= 0 && range.location.addingReportingOverflow(range.length).overflow { return malformed }
            // A preserved -1 sentinel is not a clear-composition assertion.
            return AXStructuredAttribute(status: "value", type: "range", value: .object(["location": .string(String(range.location)), "length": .string(String(range.length))]))
        }
        if name == "AXFocused" || name == "AXEnabled" {
            guard cfType == CFBooleanGetTypeID(), let value = raw as? NSNumber else { return malformed }
            return AXStructuredAttribute(status: "value", type: "boolean", value: .bool(value.boolValue))
        }
        if cfType == CFStringGetTypeID(), let text = raw as? String {
            guard text.utf8.count <= 65_536 else { return malformed }
            return AXStructuredAttribute(status: "value", type: "string", value: .string(text))
        }
        if name == "AXValue", let number = raw as? NSNumber {
            if cfType == CFBooleanGetTypeID() { return AXStructuredAttribute(status: "value", type: "boolean", value: .bool(number.boolValue)) }
            if cfType == CFNumberGetTypeID(), number.doubleValue.isFinite, abs(number.doubleValue) <= 9_007_199_254_740_991 {
                return AXStructuredAttribute(status: "value", type: "number", value: .number(number.doubleValue))
            }
        }
        return malformed
    }
    static func systemOwnerPID(_ element: AXUIElement, budget: AXStructuredBudget) throws -> Int32 {
        let remaining = try budget.beginRead()
        let prepared = AXUIElementSetMessagingTimeout(element, remaining)
        guard prepared == .success else { throw NativeFailure(code: prepared == .apiDisabled ? "PERMISSION_DENIED" : "NATIVE_ERROR", message: "Cannot set structured owner-read timeout", accessibilityError: prepared.rawValue) }
        var pid: pid_t = 0
        let error = AXUIElementGetPid(element, &pid)
        try budget.check()
        guard error == .success, pid > 0 else { throw NativeFailure(code: error == .apiDisabled ? "PERMISSION_DENIED" : "NATIVE_ERROR", message: "Cannot verify structured AX reference owner", accessibilityError: error.rawValue) }
        return pid
    }
    // This projection is used only after PassiveVisibility.validate/unchanged.
    // Do not expose other applications' rows or invent per-node visibility.
    static func verifiedWindowEvidence(_ observation: PassiveWindowObservation, owner: ProcessIdentity, windowID: UInt32) throws -> JSONValue {
        try PassiveVisibility.validate(observation, owner: owner, windowID: windowID)
        return .object(["source": .string("cg-window-space-authorization"), "status": .string("verified"),
            "frontPid": observation.frontPID.map { .number(Double($0)) } ?? .null,
            "pid": .number(Double(observation.window.pid)), "windowId": .number(Double(observation.window.windowID)),
            "bounds": observation.window.bounds.json, "currentSpaceId": observation.currentSpaceID.map { .string(String($0)) } ?? .null,
            "currentSpaceType": observation.currentSpaceType.map { .number(Double($0)) } ?? .null,
            "onScreen": .bool(observation.window.isOnScreen), "onCurrentSpace": observation.window.onCurrentSpace.map(JSONValue.bool) ?? .null,
            "authorizationId": .string(observation.authorizationID), "unoccluded": .bool(true),
            "occlusionCheck": .string("conservative-cg-rectangles")])
    }
    func collect(root: AXUIElement, snapshotID: String, target: JSONValue, windowEvidence: JSONValue = .null, maxNodes: Int, maxDepth: Int,
                 budget: AXStructuredBudget, initialReasons: [String] = [], ownerPID: Int32? = nil,
                 readPID: (AXUIElement, AXStructuredBudget) throws -> Int32 = AXStructuredSession.systemOwnerPID,
                 read: (AXUIElement, [String], AXStructuredBudget) throws -> [String: CFTypeRef]) throws -> JSONValue {
        let limit = min(400, max(1, maxNodes)); let depthLimit = min(30, max(0, maxDepth))
        var reasons = initialReasons
        func reason(_ text: String) { if !reasons.contains(text) { reasons.append(text) } }
        var nodes: [JSONValue] = []
        var seen: Set<String> = []
        var totalTextBytes = 0
        var referencedIDs: Set<String> = []
        var ownerChecked: Set<String> = []
        func requireOwner(_ element: AXUIElement) throws {
            guard let ownerPID else { return } // Pure collector fixtures inject ownership explicitly when testing it.
            let reference = try nodeID(element)
            guard !ownerChecked.contains(reference) else { return }
            let actualPID = try readPID(element, budget)
            guard actualPID == ownerPID else { throw NativeFailure(code: "WINDOW_UNAVAILABLE", message: "Structured AX subtree contains a cross-process reference") }
            ownerChecked.insert(reference)
        }
        func walk(_ element: AXUIElement, parentID: String?, depth: Int) throws {
            try budget.check()
            let node = try nodeID(element)
            guard !seen.contains(node) else { reason("cycle_or_shared_parent"); return }
            guard nodes.count < limit else { reason("node_limit"); return }
            guard depth <= depthLimit else { reason("depth_limit"); return }
            seen.insert(node)
            try requireOwner(element)
            let values = try read(element, Self.names, budget)
            var attributes: [String: AXStructuredAttribute] = [:]
            for name in Self.names {
                let attribute = try decode(values[name], name: name)
                attributes[name] = attribute
                if case .string(let text)? = attribute.value { totalTextBytes += text.utf8.count }
                if let elements = attribute.elements {
                    for ref in elements { try requireOwner(ref); referencedIDs.insert(try nodeID(ref)) }
                }
            }
            guard totalTextBytes <= 262_144 else { throw NativeFailure(code: "UNSUPPORTED", message: "Structured AX text budget exhausted") }
            let children = attributes["AXChildren"]?.elements ?? []
            let childIDs = try children.map(nodeID)
            if Set(childIDs).count != childIDs.count { reason("duplicate_children") }
            if attributes["AXChildren"]?.status != "value" { reason("children_unavailable") }
            if attributes["AXRole"]?.status != "value" { reason("role_unavailable") }
            if attributes["AXRole"]?.value == .string("AXSheet") { reason("sheet_present") }
            if let sheets = attributes["AXSheets"]?.elements, !sheets.isEmpty { reason("sheet_present") }

            let visibleIDs = try (attributes["AXVisibleChildren"]?.elements ?? []).map(nodeID)
            if visibleIDs.contains(where: { !childIDs.contains($0) }) { reason("visible_child_outside_children") }
            // Retain reported order even when a graph edge is rejected. A partial
            // subtree remains explicitly incomplete and cannot be qualified.
            nodes.append(.object(["id": .string(node), "parentId": parentID.map(JSONValue.string) ?? .null,
                "children": .array(childIDs.map(JSONValue.string)), "attributes": .object(attributes.mapValues(\.json))]))
            for child in children { try walk(child, parentID: node, depth: depth + 1) }
            let afterRaw = try read(element, ["AXChildren"], budget)
            let after = try decode(afterRaw["AXChildren"], name: "AXChildren")
            for ref in after.elements ?? [] { try requireOwner(ref) }
            if after.json != attributes["AXChildren"]?.json { reason("children_changed") }
        }
        try walk(root, parentID: nil, depth: 0)
        try budget.check()
        if !referencedIDs.isSubset(of: seen) { reason("unresolved_reference") }
        let result: JSONValue = .object(["schema": .number(1), "snapshotId": .string(snapshotID), "target": target,
            "windowEvidence": windowEvidence, "sessionId": .string(NativeContinuousClock.sessionID), "rootId": .string(try nodeID(root)), "nodes": .array(nodes),
            "traversal": .object(["status": .string(reasons.isEmpty ? "complete" : "incomplete"), "nodeCount": .number(Double(nodes.count)),
                "maxNodes": .number(Double(limit)), "maxDepth": .number(Double(depthLimit)), "readCalls": .number(Double(budget.readCalls)),
                "maxReadCalls": .number(Double(budget.maxReadCalls)), "reasons": .array(reasons.map(JSONValue.string))])])
        guard try JSONEncoder().encode(result).count <= 1_048_576 else { throw NativeFailure(code: "UNSUPPORTED", message: "Structured AX envelope byte budget exhausted") }
        return result
    }
}
