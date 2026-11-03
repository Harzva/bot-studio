// Pure provider fixtures only: no AX IPC, helper/App launch, keyboard or clipboard.
import Foundation
import ApplicationServices
import Testing
@testable import CuaNative

private func semanticValue(_ type: String, _ value: JSONValue) -> JSONValue { .object(["status": .string("value"), "type": .string(type), "value": value]) }
private func semanticAttributes(_ role: String, value: String = "", title: String = "fixture") -> [String: JSONValue] {
    ["AXRole": semanticValue("string", .string(role)), "AXTitle": semanticValue("string", .string(title)),
     "AXValue": semanticValue("string", .string(value)), "AXEnabled": semanticValue("boolean", .bool(true)),
     "AXFocused": semanticValue("boolean", .bool(true)),
     "AXPosition": semanticValue("point", .object(["x": .number(10), "y": .number(20)])),
     "AXSize": semanticValue("size", .object(["width": .number(30), "height": .number(40)])),
     "AXTextInputMarkedRange": semanticValue("range", .object(["location": .string("0"), "length": .string("0")]))]
}
private func semanticParams(_ change: (inout [String: JSONValue]) -> Void = { _ in }) throws -> RequestParameters {
    var values: [String: JSONValue] = ["appHandle": .string("app"), "snapshotId": .string("exact-capture"), "expectedWindowId": .number(77),
        "composerNodeId": .string("composer"), "text": .string("body\nwith\tcontrols\r\n👋e\u{301}"), "dispatchBudgetMs": .number(1000),
        "identityAnchors": .array(zip(["account", "conversation", "type"], ["account", "conversation", "type"]).map { kind, id in
            .object(["kind": .string(kind), "nodeId": .string(id), "attribute": .string("AXValue")]) })]
    change(&values)
    let envelope: JSONValue = .object(["id": .string("r"), "method": .string("setSemanticText"), "params": .object(values)])
    return try RequestParameters(NativeRequest(data: JSONEncoder().encode(envelope)))
}
private final class SemanticFixture {
    let root = AXUIElementCreateApplication(500_001), composer = AXUIElementCreateApplication(500_002)
    let refs = [AXUIElementCreateApplication(500_003), AXUIElementCreateApplication(500_004), AXUIElementCreateApplication(500_005)]
    lazy var capture = AXSemanticCapture(snapshotID: "exact-capture", referenceSessionID: "fixture-session", scope: SnapshotScope(appHandle: "app", windowID: 77),
        owner: ProcessIdentity(pid: 42, startedSeconds: 1, startedMicroseconds: 2), authorizationID: String(repeating: "a", count: 64),
        bounds: WindowBounds(x: 10, y: 20, width: 30, height: 40), rootID: "root", nodes: nodes)
    lazy var nodes: [String: AXSemanticCapturedNode] = [
        "root": AXSemanticCapturedNode(element: root, attributes: semanticAttributes("AXWindow")),
        "composer": AXSemanticCapturedNode(element: composer, attributes: semanticAttributes("AXTextArea")),
        "account": AXSemanticCapturedNode(element: refs[0], attributes: semanticAttributes("AXStaticText", value: "fixture-account")),
        "conversation": AXSemanticCapturedNode(element: refs[1], attributes: semanticAttributes("AXStaticText", value: "fixture-conversation")),
        "type": AXSemanticCapturedNode(element: refs[2], attributes: semanticAttributes("AXToolbar", value: "private"))]
    var writes: [String] = [], ownerPID: Int32 = 42, focusWrong = false, windowWrong = false, writable = true
    var targetFailure: NativeFailure?, setterFailure: NativeFailure?, postFailure: NativeFailure?
    var attributeChange: ((String, inout [String: JSONValue]) -> Void)?
    var targetChecks = 0, clock = 0.0, cancel = false, expireBeforeSetter = false
    func id(_ ref: AXUIElement) -> String { nodes.first(where: { CFEqual($0.value.element, ref) })!.key }
    func budget(reads: Int = 48) -> AXStructuredBudget {
        AXStructuredBudget(maxReadCalls: reads, seconds: 1, now: { self.clock }, checkCancellation: {
            if self.cancel { throw NativeFailure(code: "NATIVE_CANCELLED", message: "fixture cancelled") }
        })
    }
    var hooks: AXSemanticTextHooks {
        AXSemanticTextHooks(target: { _, budget in
            try budget.check(); self.targetChecks += 1
            if let failure = self.targetFailure { throw failure }
            if self.targetChecks > 1, let failure = self.postFailure { throw failure }
        }, owner: { _, budget in _ = try budget.beginRead(); return self.ownerPID },
           window: { _, budget in _ = try budget.beginRead(); return self.windowWrong ? self.composer : self.root },
           focus: { _, budget in _ = try budget.beginRead(); return AXSemanticFocus(window: self.root, element: self.focusWrong ? self.refs[0] : self.composer, systemPID: self.ownerPID) },
           read: { ref, names, budget in
               _ = try budget.beginRead(); let id = self.id(ref)
               var values = self.nodes[id]!.attributes; self.attributeChange?(id, &values)
               return values.filter { names.contains($0.key) }
           }, writable: { _, budget in _ = try budget.beginRead(); if self.expireBeforeSetter { self.clock = 1 }; return self.writable },
           setLiteral: { _, text, budget, begin in
               _ = try budget.beginRead(); begin(); self.writes.append(text)
               if let failure = self.setterFailure { throw failure }
           })
    }
    func insert(_ request: AXSemanticTextRequest? = nil, published: String? = "exact-capture", budget: AXStructuredBudget? = nil) throws -> JSONValue {
        try AXSemanticTextInsertion.insert(request ?? AXSemanticTextRequest(semanticParams()), capture: capture,
            publishedSnapshotID: published, budget: budget ?? self.budget(), hooks: hooks)
    }
}

@Test func semanticSetterLiteralPreservesLFCRTabEmojiAndCombiningScalars() throws {
    let fixture = SemanticFixture(), request = try AXSemanticTextRequest(semanticParams())
    let result = try fixture.insert(request)
    #expect(fixture.writes == [request.text]); #expect(fixture.writes[0].utf8.elementsEqual(request.text.utf8)); #expect(fixture.capture.consumed)
    #expect(result == AXSemanticTextInsertion.result)
    #expect(result["inputDispatched"] == .bool(true)); #expect(result["verified"] == .bool(false))
}
@Test func semanticSetterRejectsOldMissingAndReplacedSnapshotsWithoutLatestFallback() throws {
    for published: String? in [nil, "newer-capture"] {
        let fixture = SemanticFixture()
        do { _ = try fixture.insert(published: published); Issue.record("Stale snapshot admitted") }
        catch let failure as NativeFailure { #expect(failure.inputDispatched == false) }
        #expect(fixture.writes.isEmpty)
    }
    let fixture = SemanticFixture(), request = try AXSemanticTextRequest(semanticParams { $0["snapshotId"] = .string("old") })
    #expect(throws: NativeFailure.self) { try fixture.insert(request) }; #expect(fixture.writes.isEmpty)
}
@Test func semanticSetterConsumesAttemptEvenWhenRecipientPreflightRefuses() throws {
    let fixture = SemanticFixture(); fixture.focusWrong = true
    #expect(throws: NativeFailure.self) { try fixture.insert() }; fixture.focusWrong = false
    #expect(throws: NativeFailure.self) { try fixture.insert() }; #expect(fixture.writes.isEmpty)
}
@Test func semanticSetterRejectsScopeComposerAndMixedCaptureAnchorReferences() throws {
    for (field, value) in [("appHandle", JSONValue.string("foreign")), ("expectedWindowId", .number(78)), ("composerNodeId", .string("foreign-ref"))] {
        let fixture = SemanticFixture(), request = try AXSemanticTextRequest(semanticParams { $0[field] = value })
        #expect(throws: NativeFailure.self) { try fixture.insert(request) }; #expect(fixture.writes.isEmpty)
    }
    let fixture = SemanticFixture(), request = try AXSemanticTextRequest(semanticParams { values in
        guard case .array(var anchors) = values["identityAnchors"]! else { return }
        anchors[1] = .object(["kind": .string("conversation"), "nodeId": .string("other-capture:conversation"), "attribute": .string("AXValue")]); values["identityAnchors"] = .array(anchors)
    })
    #expect(throws: NativeFailure.self) { try fixture.insert(request) }; #expect(fixture.writes.isEmpty)
}
@Test func semanticSetterAnchorOrderShapeAndExactSevenWireFieldsAreStrict() throws {
    for change: (inout [String: JSONValue]) -> Void in [
        { $0["extra"] = .bool(true) }, { $0["identityAnchors"] = .array([]) },
        { values in if case .array(let anchors) = values["identityAnchors"]! { values["identityAnchors"] = .array(anchors.reversed()) } },
        { values in if case .array(var anchors) = values["identityAnchors"]! { anchors[0] = .object(["kind": .string("account"), "nodeId": .string("account"), "attribute": .string("AXIdentifier")]); values["identityAnchors"] = .array(anchors) } }
    ] { #expect(throws: NativeFailure.self) { try AXSemanticTextRequest(semanticParams(change)) } }
    #expect(!NativeProtocol.modelMethods.contains("setSemanticText"))
}
@Test func semanticSetterRejectsInvalidOrExpiredBudgetsBeforeAnySetter() throws {
    for value in [JSONValue.number(0), .number(-1), .number(1001), .number(0.5), .string("10"), .string("NaN"), .null] {
        #expect(throws: NativeFailure.self) { try AXSemanticTextRequest(semanticParams { $0["dispatchBudgetMs"] = value }) }
    }
    let fixture = SemanticFixture(); fixture.expireBeforeSetter = true
    do { _ = try fixture.insert(); Issue.record("Expired input admitted") }
    catch let failure as NativeFailure { #expect(failure.inputDispatched == false) }
    #expect(fixture.writes.isEmpty)
    let denied = SemanticFixture(); #expect(throws: NativeFailure.self) { try denied.insert(budget: denied.budget(reads: 1)) }; #expect(denied.writes.isEmpty)
}
@Test func semanticSetterRefusesFocusOwnerWindowAndPermissionDriftWithoutWrites() throws {
    for mode in 0..<4 {
        let fixture = SemanticFixture()
        if mode == 0 { fixture.focusWrong = true }; if mode == 1 { fixture.ownerPID = 99 }; if mode == 2 { fixture.windowWrong = true }
        if mode == 3 { fixture.targetFailure = NativeFailure(code: "PERMISSION_DENIED", message: "fixture permission lost") }
        do { _ = try fixture.insert(); Issue.record("Recipient drift admitted") }
        catch let failure as NativeFailure { #expect(failure.inputDispatched == false) }
        #expect(fixture.writes.isEmpty)
    }
}
@Test func semanticSetterRefusesDraftDisabledUnknownOrActiveCompositionAndNonSettableValue() throws {
    for mode in 0..<5 {
        let fixture = SemanticFixture()
        fixture.attributeChange = { id, values in
            guard id == "composer" else { return }
            if mode == 0 { values["AXValue"] = semanticValue("string", .string("draft")) }
            if mode == 1 { values["AXEnabled"] = semanticValue("boolean", .bool(false)) }
            if mode == 2 { values["AXTextInputMarkedRange"] = .object(["status": .string("no_value")]) }
            if mode == 3 { values["AXTextInputMarkedRange"] = semanticValue("range", .object(["location": .string("0"), "length": .string("1")])) }
        }
        if mode == 4 { fixture.writable = false }
        #expect(throws: NativeFailure.self) { try fixture.insert() }; #expect(fixture.writes.isEmpty)
    }
}
@Test func semanticSetterRefusesSameWindowSameComposerConversationOrTitleOrGeometryDrift() throws {
    for mode in 0..<3 {
        let fixture = SemanticFixture()
        fixture.attributeChange = { id, values in
            if mode == 0 && id == "conversation" { values["AXValue"] = semanticValue("string", .string("different conversation")) }
            if mode == 1 && id == "root" { values["AXTitle"] = semanticValue("string", .string("different title")) }
            if mode == 2 && id == "composer" { values["AXPosition"] = semanticValue("point", .object(["x": .number(11), "y": .number(20)])) }
        }
        #expect(throws: NativeFailure.self) { try fixture.insert() }; #expect(fixture.writes.isEmpty)
    }
}
@Test func semanticSetterMutationLatchPreservesUnknownForErrorsCancellationAndPostflight() throws {
    for mode in 0..<3 {
        let fixture = SemanticFixture()
        if mode == 0 { fixture.setterFailure = NativeFailure(code: "NATIVE_ERROR", message: "cannot complete", accessibilityError: AXError.cannotComplete.rawValue) }
        if mode == 1 { fixture.postFailure = NativeFailure(code: "NATIVE_CANCELLED", message: "cancelled after setter") }
        if mode == 2 { fixture.postFailure = NativeFailure(code: "WINDOW_CHANGED", message: "recipient changed") }
        do { _ = try fixture.insert(); Issue.record("Uncertain setter accepted") }
        catch let failure as NativeFailure {
            #expect(failure.inputDispatched == true); #expect(failure.responseValue["actionApplied"] == .null); #expect(failure.responseValue["outcomeUnknown"] == .bool(true))
        }
        #expect(fixture.writes.count == 1)
    }
    let late = AXSemanticTextInsertion.classifiedFailure(NativeFailure(code: "NATIVE_CANCELLED", message: "late", inputDispatched: false), attempted: true)
    #expect(late.inputDispatched == true)
}
@Test func semanticSetterDuplicateAttemptDoesNotWriteAgainAndRejectsNulOrOversizedText() throws {
    let fixture = SemanticFixture(); _ = try fixture.insert()
    #expect(throws: NativeFailure.self) { try fixture.insert() }; #expect(fixture.writes.count == 1)
    for text in ["", "x\0y", String(repeating: "x", count: 4097)] {
        #expect(throws: NativeFailure.self) { try AXSemanticTextRequest(semanticParams { $0["text"] = .string(text) }) }
    }
}

@Test func semanticSetterCaptureAdmitsOnlyCurrentSessionMembersAndCompleteProvenance() throws {
    let session = AXStructuredSession(), root = AXUIElementCreateApplication(510_001)
    let rootID = try session.nodeID(root), owner = ProcessIdentity(pid: 42, startedSeconds: 1, startedMicroseconds: 2)
    let scope = SnapshotScope(appHandle: "app", windowID: 77), bounds = WindowBounds(x: 10, y: 20, width: 30, height: 40), auth = String(repeating: "a", count: 64)
    func envelope(_ snapshot: String, nodeID: String = rootID, complete: Bool = true) -> JSONValue {
        .object(["schema": .number(1), "sessionId": .string(NativeContinuousClock.sessionID), "snapshotId": .string(snapshot), "rootId": .string(rootID),
            "target": .object(["appHandle": .string("app"), "pid": .number(42), "processBirth": .object(["seconds": .string("1"), "microseconds": .string("2")]), "windowId": .number(77)]),
            "windowEvidence": .object(["authorizationId": .string(auth), "bounds": bounds.json]),
            "traversal": .object(["status": .string(complete ? "complete" : "incomplete")]),
            "nodes": .array([.object(["id": .string(nodeID), "attributes": .object(semanticAttributes("AXWindow"))])])])
    }
    let a = try session.semanticCapture(envelope: envelope("A"), scope: scope, owner: owner, authorizationID: auth, bounds: bounds)
    let b = try session.semanticCapture(envelope: envelope("B"), scope: scope, owner: owner, authorizationID: auth, bounds: bounds)
    #expect(a.snapshotID != b.snapshotID); #expect(a.referenceSessionID == session.id && b.referenceSessionID == session.id); #expect(CFEqual(a.nodes[rootID]!.element, b.nodes[rootID]!.element))
    #expect(try session.nodeID(root) == rootID)
    for raw in [envelope("C", nodeID: "foreign-session:node:0"), envelope("C", complete: false)] {
        #expect(throws: NativeFailure.self) { try session.semanticCapture(envelope: raw, scope: scope, owner: owner, authorizationID: auth, bounds: bounds) }
    }
    #expect(throws: NativeFailure.self) { try session.semanticCapture(envelope: envelope("C"), scope: scope, owner: ProcessIdentity(pid: 99, startedSeconds: 1, startedMicroseconds: 2), authorizationID: auth, bounds: bounds) }
}
@Test func semanticSetterLateClassificationNeverDowngradesAttemptedOrKnownInput() {
    let attempted = AXSemanticTextInsertion.classifiedFailure(NativeFailure(code: "NATIVE_TIMEOUT", message: "late", inputDispatched: false), attempted: true)
    let preserved = AXSemanticTextInsertion.classifiedFailure(NativeFailure(code: "NATIVE_CANCELLED", message: "after", inputDispatched: true), attempted: false)
    let before = AXSemanticTextInsertion.classifiedFailure(NativeFailure(code: "INVALID_ARGUMENT", message: "before"), attempted: false)
    #expect(attempted.inputDispatched == true); #expect(preserved.inputDispatched == true)
    #expect(before.responseValue["inputDispatched"] == .bool(false)); #expect(before.responseValue["actionApplied"] == .bool(false))
    #expect(before.responseValue["outcomeUnknown"] == .bool(false))
}

@Test func semanticSetterRejectsMalformedTypedAttributesInsteadOfEquatingUnknownValues() throws {
    for malformed in [semanticValue("string", .null), semanticValue("string", .number(1))] {
        let fixture = SemanticFixture()
        fixture.attributeChange = { id, values in if id == "account" { values["AXValue"] = malformed } }
        #expect(throws: NativeFailure.self) { try fixture.insert() }; #expect(fixture.writes.isEmpty)
    }
    #expect(throws: NativeFailure.self) {
        try AXSemanticTextInsertion.value(["AXTextInputMarkedRange": semanticValue("range", .object(["location": .string("00"), "length": .string("0")]))], "AXTextInputMarkedRange", type: "range")
    }
}

@Test func semanticSetterIdentityComparisonsAreExactBytesWithoutNFCFallback() throws {
    #expect("e\u{301}" == "é") // Deliberate Swift canonical-equivalence trap.
    #expect(!AXSemanticTextInsertion.exactString(.string("e\u{301}"), .string("é")))
    for name in ["AXValue", "AXTitle"] {
        let fixture = SemanticFixture(), id = name == "AXValue" ? "conversation" : "root"
        let prior = fixture.nodes[id]!
        var captured = prior.attributes; captured[name] = semanticValue("string", .string("é"))
        fixture.nodes[id] = AXSemanticCapturedNode(element: prior.element, attributes: captured)
        fixture.attributeChange = { currentID, values in
            if currentID == id { values[name] = semanticValue("string", .string("e\u{301}")) }
        }
        #expect(throws: NativeFailure.self) { try fixture.insert() }; #expect(fixture.writes.isEmpty)
    }
}
