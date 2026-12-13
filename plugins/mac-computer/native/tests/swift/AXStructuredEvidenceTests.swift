// Pure offline fixtures: AXUIElementCreateApplication creates local opaque
// references for nonexistent PIDs. No AX IPC, live app, helper, GUI or input runs.
import ApplicationServices
import Foundation
import Testing
@testable import CuaNative

private func structuredWrappedError(_ code: AXError) throws -> AXValue {
    var code = code
    return try #require(AXValueCreate(.axError, &code))
}
private func structuredRange(_ location: Int, _ length: Int) throws -> AXValue {
    var range = CFRange(location: location, length: length)
    return try #require(AXValueCreate(.cfRange, &range))
}
private func structuredFixture(_ children: [AXUIElement] = []) -> [String: CFTypeRef] {
    var point = CGPoint(x: 20, y: 30); var size = CGSize(width: 40, height: 50)
    return ["AXRole": "AXGroup" as CFString, "AXSubrole": "" as CFString, "AXTitle": "title" as CFString,
        "AXValue": "正文 👋" as CFString, "AXIdentifier": "fixture" as CFString,
        "AXPosition": AXValueCreate(.cgPoint, &point)!, "AXSize": AXValueCreate(.cgSize, &size)!,
        "AXTextInputMarkedRange": try! structuredRange(0, 0), "AXChildren": children as CFArray,
        "AXVisibleChildren": children as CFArray, "AXSheets": [] as CFArray, "AXFocused": kCFBooleanTrue,
        "AXEnabled": kCFBooleanTrue]
}
private func structuredRead(_ values: [String: CFTypeRef], names: [String], budget: AXStructuredBudget) throws -> [String: CFTypeRef] {
    _ = try budget.beginRead()
    return values.filter { names.contains($0.key) }
}
private func structuredCollect(_ session: AXStructuredSession = AXStructuredSession(), root: AXUIElement = AXUIElementCreateApplication(500_001),
                               maxNodes: Int = 400, maxDepth: Int = 30, maxReads: Int = 64,
                               values: (AXUIElement) throws -> [String: CFTypeRef] = { _ in structuredFixture() }) throws -> JSONValue {
    try session.collect(root: root, snapshotID: "snapshot", target: .object([:]), maxNodes: maxNodes, maxDepth: maxDepth,
        budget: AXStructuredBudget(maxReadCalls: maxReads, checkCancellation: {})) { element, names, budget in
            try structuredRead(values(element), names: names, budget: budget)
        }
}

@Test func structuredAXStatusDistinguishesAbsenceFromClearAndPreservesErrors() throws {
    for (code, status) in [(AXError.attributeUnsupported, "unsupported"), (.noValue, "no_value"), (.notImplemented, "not_implemented"), (.failure, "read_error")] {
        let attribute = try AXStructuredSession().decode(structuredWrappedError(code), name: "AXTextInputMarkedRange")
        #expect(attribute.status == status); #expect(attribute.value == nil); #expect(attribute.errorCode == code.rawValue)
    }
    for code in [AXError.apiDisabled, .cannotComplete, .invalidUIElement, .illegalArgument, .notEnoughPrecision, .actionUnsupported] {
        do { _ = try AXStructuredSession().decode(structuredWrappedError(code), name: "AXValue"); Issue.record("Swallowed dangerous AX error") }
        catch let failure as NativeFailure { #expect(failure.accessibilityError == code.rawValue) }
    }
    #expect(try AXStructuredSession().decode(structuredWrappedError(.success), name: "AXValue").status == "malformed")
    #expect(try AXStructuredSession().decode(nil, name: "AXValue").status == "malformed")
    #expect(try AXStructuredSession().decode(NSNull(), name: "AXValue").status == "malformed")
}
@Test func structuredAXRangesKeepExactCFIndexStringsAndUnknownSentinel() throws {
    let session = AXStructuredSession()
    for (location, length) in [(0, 0), (1, 3), (-1, 0), (Int.max, 0)] {
        let attribute = try session.decode(structuredRange(location, length), name: "AXTextInputMarkedRange")
        #expect(attribute.status == "value"); #expect(attribute.type == "range")
        #expect(attribute.value == .object(["location": .string(String(location)), "length": .string(String(length))]))
    }
    for (location, length) in [(-2, 0), (0, -1), (Int.max, 1)] {
        #expect(try session.decode(structuredRange(location, length), name: "AXTextInputMarkedRange").status == "malformed")
    }
    #expect(try session.decode("0,0" as CFString, name: "AXTextInputMarkedRange").status == "malformed")
    var point = CGPoint.zero
    #expect(try session.decode(AXValueCreate(.cgPoint, &point), name: "AXTextInputMarkedRange").status == "malformed")
}
@Test func structuredAXTypesRejectCoercionAndUnsafeNumbers() throws {
    let session = AXStructuredSession()
    #expect(try session.decode(kCFBooleanTrue, name: "AXRole").status == "malformed")
    #expect(try session.decode(NSNumber(value: 1), name: "AXFocused").status == "malformed")
    #expect(try session.decode("1" as CFString, name: "AXPosition").status == "malformed")
    #expect(try session.decode(["x"] as CFArray, name: "AXChildren").status == "malformed")
    #expect(try session.decode(NSNumber(value: Double.infinity), name: "AXValue").status == "malformed")
    #expect(try session.decode(NSNumber(value: Int64.max), name: "AXValue").status == "malformed")
    #expect(try session.decode(String(repeating: "x", count: 65_537) as CFString, name: "AXValue").status == "malformed")
    var negative = CGSize(width: -1, height: 1)
    #expect(try session.decode(AXValueCreate(.cgSize, &negative), name: "AXSize").status == "malformed")
}
@Test func structuredAXOpaqueIDsAreRetainedEqualScopedAndBounded() throws {
    let session = AXStructuredSession(capacity: 2)
    let first = AXUIElementCreateApplication(500_001), same = AXUIElementCreateApplication(500_001)
    #expect(try session.nodeID(first) == session.nodeID(same))
    #expect(try session.nodeID(first) != session.nodeID(AXUIElementCreateApplication(500_002)))
    #expect(session.retainedCount == 2)
    #expect(throws: NativeFailure.self) { try session.nodeID(AXUIElementCreateApplication(500_003)) }
    #expect(try AXStructuredSession().nodeID(first) != session.nodeID(first))
}
@Test func structuredAXHierarchyIncludesRootAndNonAddressableContainersWithoutSemanticFlags() throws {
    let root = AXUIElementCreateApplication(500_001), child = AXUIElementCreateApplication(500_002)
    let session = AXStructuredSession()
    let result = try structuredCollect(session, root: root) { element in
        var values = structuredFixture(CFEqual(element, root) ? [child] : [])
        // Missing optional IME on a container is retained, not a structural gap.
        values["AXTextInputMarkedRange"] = try structuredWrappedError(.attributeUnsupported)
        return values
    }
    #expect(result["sessionId"] == .string(NativeContinuousClock.sessionID))
    #expect(result["rootId"] == .string(try session.nodeID(root)))
    #expect(result["traversal"]["status"] == .string("complete"))
    #expect(result["traversal"]["readCalls"] == .number(4))
    guard case .array(let nodes) = result["nodes"] else { Issue.record("Missing nodes"); return }
    #expect(nodes.count == 2); #expect(nodes[0]["parentId"] == .null)
    #expect(nodes[1]["parentId"] == nodes[0]["id"])
    #expect(nodes[0]["children"] == nodes[0]["attributes"]["AXChildren"]["value"])
    #expect(nodes.allSatisfy { $0["visible"] == .null && $0["complete"] == .null })
}
@Test func structuredAXCycleSharedParentAndDuplicateEdgesStayIncomplete() throws {
    let root = AXUIElementCreateApplication(500_001), child = AXUIElementCreateApplication(500_002)
    let cycle = try structuredCollect(root: root) { element in structuredFixture(CFEqual(element, root) ? [child] : [root]) }
    #expect(cycle["traversal"]["status"] == .string("incomplete"))
    let duplicate = try structuredCollect(root: root) { element in structuredFixture(CFEqual(element, root) ? [child, child] : []) }
    #expect(duplicate["traversal"]["status"] == .string("incomplete"))
}
@Test func structuredAXUnavailableChildrenAndSheetsDoNotBecomeCompleteVisibility() throws {
    let unavailable = try structuredCollect { _ in var values = structuredFixture(); values["AXChildren"] = try structuredWrappedError(.noValue); return values }
    #expect(unavailable["traversal"]["status"] == .string("incomplete"))
    let sheet = AXUIElementCreateApplication(500_004)
    let result = try structuredCollect { _ in var values = structuredFixture(); values["AXSheets"] = [sheet] as CFArray; return values }
    #expect(result["traversal"]["status"] == .string("incomplete"))
    let unknown = try structuredCollect { _ in var values = structuredFixture(); values["AXSheets"] = try structuredWrappedError(.noValue); return values }
    #expect(unknown["nodes"] != .null)
    #expect(unknown["windowEvidence"] == .null) // Collector cannot grant window visibility.
}
@Test func structuredAXChangedChildrenAndUnresolvedVisibleEdgesStayIncomplete() throws {
    let root = AXUIElementCreateApplication(500_001), other = AXUIElementCreateApplication(500_002)
    var reads = 0
    let result = try AXStructuredSession().collect(root: root, snapshotID: "s", target: .null, maxNodes: 400, maxDepth: 30,
        budget: AXStructuredBudget(checkCancellation: {})) { _, names, budget in
        reads += 1
        return try structuredRead(structuredFixture(reads == 1 ? [] : [other]), names: names, budget: budget)
    }
    #expect(result["traversal"]["status"] == .string("incomplete"))
    let unresolved = try structuredCollect { _ in var values = structuredFixture(); values["AXVisibleChildren"] = [other] as CFArray; return values }
    #expect(unresolved["traversal"]["status"] == .string("incomplete"))
}
@Test func structuredAXLimitsDoNotSilentlyRaiseReadNodeOrDepthBudgets() throws {
    let root = AXUIElementCreateApplication(500_001), child = AXUIElementCreateApplication(500_002)
    for (maxNodes, depth) in [(1, 30), (400, 0)] {
        let result = try structuredCollect(root: root, maxNodes: maxNodes, maxDepth: depth) { element in structuredFixture(CFEqual(element, root) ? [child] : []) }
        #expect(result["traversal"]["status"] == .string("incomplete"))
    }
    #expect(throws: NativeFailure.self) { try structuredCollect(maxReads: 1) }
    let budget = AXStructuredBudget(maxReadCalls: 1_000, checkCancellation: {})
    #expect(budget.maxReadCalls == 64)
    for _ in 0..<64 { _ = try budget.beginRead() }
    #expect(throws: NativeFailure.self) { try budget.beginRead() }
}
@Test func structuredAXDeadlineAndCancellationCannotBecomeUnknownAttributes() throws {
    var now = 10.0
    let budget = AXStructuredBudget(seconds: 10, now: { now }, checkCancellation: {})
    now = 11
    #expect(throws: NativeFailure.self) { try budget.beginRead() }
    let latch = CancellationLatch(); latch.cancel()
    let cancelled = AXStructuredBudget(checkCancellation: { try latch.check() })
    do { _ = try cancelled.beginRead(); Issue.record("Cancellation ignored") }
    catch let failure as NativeFailure { #expect(failure.code == "NATIVE_CANCELLED") }
}
@Test func structuredAXOptionIsNativeOnlyAndOldGetStateParametersRemainValid() throws {
    #expect(NativeProtocol.fields["getState"]?.contains("includeStructuredEvidence") == true)
    let old = try NativeRequest(data: Data(#"{"id":"r","method":"getState","params":{"appHandle":"a"}}"#.utf8))
    #expect(try RequestParameters(old).optionalBoolean("includeStructuredEvidence") == nil)
}

@Test func structuredAXWindowEvidenceUsesCurrentMetadataAndRejectsUnknownForegroundOrOcclusion() throws {
    let owner = ProcessIdentity(pid: 500_001, startedSeconds: 1, startedMicroseconds: 2)
    let bounds = WindowBounds(x: 100, y: 100, width: 300, height: 200)
    let row = PassiveWindowRow(windowID: 7, pid: owner.pid, bounds: bounds, layer: 0, alpha: 1, isOnScreen: true)
    func observation(front: Int32? = owner.pid, onSpace: Bool? = true, rows: [PassiveWindowRow] = [row]) -> PassiveWindowObservation {
        PassiveWindowObservation(frontPID: front, rows: rows,
            window: WindowInfo(windowID: 7, pid: owner.pid, appName: "fixture", title: "fixture", bounds: bounds, isOnScreen: true, onCurrentSpace: onSpace),
            currentSpaceID: 4, currentSpaceType: 0, displayBounds: [WindowBounds(x: 0, y: 0, width: 1920, height: 1080)], authorizationID: String(repeating: "a", count: 64))
    }
    let evidence = try AXStructuredSession.verifiedWindowEvidence(observation(), owner: owner, windowID: 7)
    #expect(evidence["frontPid"] == .number(Double(owner.pid)))
    #expect(evidence["currentSpaceId"] == .string("4"))
    #expect(evidence["unoccluded"] == .bool(true))
    #expect(evidence["rows"] == .null)
    for value in [observation(front: nil), observation(front: 500_002), observation(onSpace: nil), observation(rows: [PassiveWindowRow(windowID: 8, pid: 500_002, bounds: bounds, layer: 1, alpha: 0.1, isOnScreen: true), row])] {
        #expect(throws: NativeFailure.self) { try AXStructuredSession.verifiedWindowEvidence(value, owner: owner, windowID: 7) }
    }
}
@Test func structuredAXStableObservationsKeepOpaqueIDsAndOnlySnapshotReceiptChanges() throws {
    let session = AXStructuredSession(), root = AXUIElementCreateApplication(500_001)
    func collect(_ snapshot: String) throws -> JSONValue {
        try session.collect(root: root, snapshotID: snapshot, target: .null, maxNodes: 400, maxDepth: 30,
            budget: AXStructuredBudget(checkCancellation: {})) { _, names, budget in
            try structuredRead(structuredFixture(), names: names, budget: budget)
        }
    }
    let first = try collect("A"), second = try collect("B")
    #expect(first["snapshotId"] != second["snapshotId"])
    var a = try #require(first.object), b = try #require(second.object)
    a.removeValue(forKey: "snapshotId"); b.removeValue(forKey: "snapshotId")
    #expect(a == b)
}
@Test func structuredAXAggregateTextAndHugeElementArraysAreBounded() throws {
    #expect(throws: NativeFailure.self) {
        try structuredCollect { _ in
            var values = structuredFixture()
            for name in ["AXRole", "AXSubrole", "AXTitle", "AXValue", "AXIdentifier"] { values[name] = String(repeating: "x", count: 65_536) as CFString }
            return values
        }
    }
    #expect(try AXStructuredSession().decode(Array(repeating: AXUIElementCreateApplication(500_001), count: 401) as CFArray, name: "AXChildren").status == "malformed")
}

@Test func structuredAXOwnerChecksRejectForeignUnknownAndReadFailuresWithoutEscape() throws {
    let root = AXUIElementCreateApplication(500_001), child = AXUIElementCreateApplication(500_002)
    func collect(_ owner: (AXUIElement, AXStructuredBudget) throws -> Int32) throws -> JSONValue {
        try AXStructuredSession().collect(root: root, snapshotID: "s", target: .null, maxNodes: 400, maxDepth: 30,
            budget: AXStructuredBudget(checkCancellation: {}), ownerPID: 500_001, readPID: owner) { element, names, budget in
            try structuredRead(structuredFixture(CFEqual(element, root) ? [child] : []), names: names, budget: budget)
        }
    }
    for foreignPID in [Int32(500_002), 0, -1] {
        #expect(throws: NativeFailure.self) { try collect { element, budget in _ = try budget.beginRead(); return CFEqual(element, root) ? 500_001 : foreignPID } }
    }
    do {
        _ = try collect { _, budget in _ = try budget.beginRead(); throw NativeFailure(code: "PERMISSION_DENIED", message: "fixture", accessibilityError: AXError.apiDisabled.rawValue) }
        Issue.record("Owner lookup error was swallowed")
    } catch let failure as NativeFailure { #expect(failure.code == "PERMISSION_DENIED") }
}
@Test func structuredAXOwnerChecksDeduplicatePerProjectionAndShareTheHardReadBudget() throws {
    let session = AXStructuredSession(), root = AXUIElementCreateApplication(500_001), child = AXUIElementCreateApplication(500_002)
    var ownerCalls = 0
    func collect(_ maxReads: Int) throws -> JSONValue {
        try session.collect(root: root, snapshotID: "s", target: .null, maxNodes: 400, maxDepth: 30,
            budget: AXStructuredBudget(maxReadCalls: maxReads, checkCancellation: {}), ownerPID: 500_001,
            readPID: { _, budget in _ = try budget.beginRead(); ownerCalls += 1; return 500_001 }) { element, names, budget in
            // child occurs in Children and VisibleChildren, plus postwalk reread.
            try structuredRead(structuredFixture(CFEqual(element, root) ? [child] : []), names: names, budget: budget)
        }
    }
    let first = try collect(64)
    #expect(ownerCalls == 2); #expect(first["traversal"]["readCalls"] == .number(6))
    _ = try collect(64)
    #expect(ownerCalls == 4) // Session retention never replaces this projection's verification.
    #expect(throws: NativeFailure.self) { try collect(5) }
}
