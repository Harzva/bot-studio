// Exact-capture, one-attempt literal AXValue insertion. No keyboard/clipboard path.
import Foundation
import ApplicationServices

struct AXSemanticAnchor {
    let kind: String
    let nodeID: String
    let attribute: String
}
struct AXSemanticTextRequest {
    let appHandle: String
    let snapshotID: String
    let windowID: UInt32
    let composerID: String
    let anchors: [AXSemanticAnchor]
    let text: String
    let dispatchBudgetMs: Int
    init(_ params: RequestParameters) throws {
        appHandle = try params.string("appHandle"); snapshotID = try params.string("snapshotId")
        windowID = UInt32(try params.integer("expectedWindowId", in: 1...Int(UInt32.max)))
        composerID = try params.string("composerNodeId"); text = try params.string("text")
        dispatchBudgetMs = try params.integer("dispatchBudgetMs", in: 1...1000)
        guard !appHandle.isEmpty, appHandle.utf8.count <= 256, !snapshotID.isEmpty, snapshotID.utf8.count <= 256,
              !composerID.isEmpty, composerID.utf8.count <= 160, !text.isEmpty,
              text.utf16.count <= 4096, text.utf8.count <= 16_384, !text.contains("\0"),
              let anchorsRaw = params.values["identityAnchors"], case .array(let values) = anchorsRaw, values.count == 3 else {
            throw RequestParameters.invalid("Semantic insertion requires bounded literal text and exactly three anchors")
        }
        anchors = try zip(values, ["account", "conversation", "type"]).map { value, kind in
            guard let raw = value.object, Set(raw.keys) == ["kind", "nodeId", "attribute"],
                  raw["kind"]?.string == kind, let node = raw["nodeId"]?.string, !node.isEmpty, node.utf8.count <= 160,
                  let attribute = raw["attribute"]?.string, ["AXValue", "AXTitle"].contains(attribute) else {
                throw RequestParameters.invalid("Semantic anchors must be ordered account/conversation/type with exact references")
            }
            return AXSemanticAnchor(kind: kind, nodeID: node, attribute: attribute)
        }
        guard Set(anchors.map(\.nodeID)).count == 3 else { throw RequestParameters.invalid("Semantic identity anchors must be distinct") }
    }
}
struct AXSemanticCapturedNode {
    let element: AXUIElement
    let attributes: [String: JSONValue]
}
final class AXSemanticCapture {
    let snapshotID: String
    let referenceSessionID: String
    let helperSessionID = NativeContinuousClock.sessionID
    let scope: SnapshotScope
    let owner: ProcessIdentity
    let authorizationID: String
    let bounds: WindowBounds
    let rootID: String
    let nodes: [String: AXSemanticCapturedNode]
    private(set) var consumed = false
    init(snapshotID: String, referenceSessionID: String, scope: SnapshotScope, owner: ProcessIdentity, authorizationID: String, bounds: WindowBounds,
         rootID: String, nodes: [String: AXSemanticCapturedNode]) {
        self.snapshotID = snapshotID; self.referenceSessionID = referenceSessionID; self.scope = scope; self.owner = owner; self.authorizationID = authorizationID
        self.bounds = bounds; self.rootID = rootID; self.nodes = nodes
    }
    func consume() throws {
        guard !consumed else { throw NativeFailure(code: "STALE_SNAPSHOT", message: "Semantic capture was already attempted") }
        consumed = true
    }
}
struct AXSemanticFocus {
    let window: AXUIElement
    let element: AXUIElement
    let systemPID: Int32
}
struct AXSemanticTextHooks {
    let target: (AXSemanticCapture, AXStructuredBudget) throws -> Void
    let owner: (AXUIElement, AXStructuredBudget) throws -> Int32
    let window: (AXUIElement, AXStructuredBudget) throws -> AXUIElement
    let focus: (Int32, AXStructuredBudget) throws -> AXSemanticFocus
    let read: (AXUIElement, [String], AXStructuredBudget) throws -> [String: JSONValue]
    let writable: (AXUIElement, AXStructuredBudget) throws -> Bool
    let setLiteral: (AXUIElement, String, AXStructuredBudget, () -> Void) throws -> Void
}

enum AXSemanticTextInsertion {
    static let capability: JSONValue = .object(["supported": .bool(true), "hostOnly": .bool(true), "schema": .number(1), "kind": .string("ax-value-empty-v1")])
    static let result: JSONValue = .object(["dispatched": .bool(true), "verified": .bool(false), "inputDispatched": .bool(true), "outcomeUnknown": .bool(true), "kind": .string("ax-value-empty-v1")])
    static func value(_ attributes: [String: JSONValue], _ name: String, type: String) throws -> JSONValue {
        guard let raw = attributes[name], raw["status"] == .string("value"), raw["type"] == .string(type), raw.object?["value"] != nil else {
            throw NativeFailure(code: "UNSUPPORTED", message: "Semantic insertion requires known typed \(name)")
        }
        let result = raw["value"]
        switch (type, result) {
        case ("string", .string), ("boolean", .bool): return result
        case ("point", .object(let values)):
            guard Set(values.keys) == ["x", "y"], values.values.allSatisfy({ $0.number?.isFinite == true }) else { break }
            return result
        case ("size", .object(let values)):
            guard Set(values.keys) == ["width", "height"], values.values.allSatisfy({ ($0.number ?? 0) > 0 && $0.number?.isFinite == true }) else { break }
            return result
        case ("range", .object(let values)):
            guard Set(values.keys) == ["location", "length"], let locationText = values["location"]?.string,
                  let lengthText = values["length"]?.string, let location = Int64(locationText), let length = Int64(lengthText),
                  String(location) == locationText, String(length) == lengthText, location >= -1, length >= 0,
                  location < 0 || !location.addingReportingOverflow(length).overflow else { break }
            return result
        default: break
        }
        throw NativeFailure(code: "UNSUPPORTED", message: "Semantic insertion rejected malformed typed \(name)")
    }
    static func exactString(_ left: JSONValue, _ right: JSONValue) -> Bool {
        guard case .string(let a) = left, case .string(let b) = right else { return false }
        return a.utf8.elementsEqual(b.utf8) // Swift String == normalizes canonical equivalents; identity anchors must not.
    }
    static func classifiedFailure(_ failure: NativeFailure, attempted: Bool) -> NativeFailure {
        NativeFailure(code: failure.code, message: failure.message, accessibilityError: failure.accessibilityError,
                      inputDispatched: attempted || failure.inputDispatched == true)
    }
    static func fail(_ message: String) -> NativeFailure { NativeFailure(code: "STALE_SNAPSHOT", message: message) }
    static func insert(_ request: AXSemanticTextRequest, capture: AXSemanticCapture, publishedSnapshotID: String?, budget: AXStructuredBudget,
                       hooks: AXSemanticTextHooks) throws -> JSONValue {
        var attempted = false
        do {
            try budget.check()
            guard capture.snapshotID == request.snapshotID, publishedSnapshotID == request.snapshotID,
                  capture.scope == SnapshotScope(appHandle: request.appHandle, windowID: request.windowID),
                  let root = capture.nodes[capture.rootID], let composer = capture.nodes[request.composerID], request.composerID != capture.rootID else {
                throw fail("Semantic input requires its exact current published capture")
            }
            try capture.consume() // All attempts consume this admission; there is no retry path.
            guard try value(root.attributes, "AXRole", type: "string") == .string("AXWindow"),
                  try value(composer.attributes, "AXRole", type: "string") == .string("AXTextArea"),
                  try value(composer.attributes, "AXValue", type: "string") == .string(""),
                  try value(composer.attributes, "AXEnabled", type: "boolean") == .bool(true),
                  try value(composer.attributes, "AXFocused", type: "boolean") == .bool(true),
                  try value(composer.attributes, "AXTextInputMarkedRange", type: "range") == .object(["location": .string("0"), "length": .string("0")]) else {
                throw fail("Captured composer is not focused, enabled, empty and known-clear")
            }
            let title = try value(root.attributes, "AXTitle", type: "string")
            let anchors = try request.anchors.map { anchor -> (AXSemanticAnchor, AXSemanticCapturedNode, JSONValue) in
                guard let node = capture.nodes[anchor.nodeID], anchor.nodeID != capture.rootID, anchor.nodeID != request.composerID else {
                    throw fail("Identity anchor is not a member of this exact capture")
                }
                return (anchor, node, try value(node.attributes, anchor.attribute, type: "string"))
            }
            func geometry(_ actual: [String: JSONValue], _ expected: [String: JSONValue]) throws {
                guard try value(actual, "AXPosition", type: "point") == value(expected, "AXPosition", type: "point"),
                      try value(actual, "AXSize", type: "size") == value(expected, "AXSize", type: "size") else { throw fail("Semantic node geometry changed") }
            }
            func recipient(afterWrite: Bool) throws {
                try budget.check(); try hooks.target(capture, budget); try budget.check()
                var checked: [AXUIElement] = []
                for node in [root, composer] + anchors.map({ $0.1 }) {
                    if checked.contains(where: { CFEqual($0, node.element) }) { continue }
                    guard try hooks.owner(node.element, budget) == capture.owner.pid else { throw fail("Semantic reference owner changed") }
                    checked.append(node.element)
                    if !CFEqual(node.element, root.element), !CFEqual(try hooks.window(node.element, budget), root.element) { throw fail("Semantic reference left the exact window") }
                }
                let focus = try hooks.focus(capture.owner.pid, budget)
                guard focus.systemPID == capture.owner.pid, CFEqual(focus.window, root.element), CFEqual(focus.element, composer.element) else { throw fail("Semantic keyboard recipient changed") }
                let currentRoot = try hooks.read(root.element, ["AXRole", "AXTitle", "AXPosition", "AXSize"], budget)
                guard try value(currentRoot, "AXRole", type: "string") == .string("AXWindow"), exactString(try value(currentRoot, "AXTitle", type: "string"), title) else { throw fail("Semantic window title changed") }
                try geometry(currentRoot, root.attributes)
                let currentComposer = try hooks.read(composer.element, ["AXRole", "AXValue", "AXFocused", "AXEnabled", "AXTextInputMarkedRange", "AXPosition", "AXSize"], budget)
                guard try value(currentComposer, "AXRole", type: "string") == .string("AXTextArea"),
                      try value(currentComposer, "AXEnabled", type: "boolean") == .bool(true), try value(currentComposer, "AXFocused", type: "boolean") == .bool(true),
                      try value(currentComposer, "AXTextInputMarkedRange", type: "range") == .object(["location": .string("0"), "length": .string("0")]) else { throw fail("Semantic composer is disabled, unfocused or composition is unknown/active") }
                if !afterWrite, try value(currentComposer, "AXValue", type: "string") != .string("") { throw fail("Semantic composer contains a draft") }
                try geometry(currentComposer, composer.attributes)
                for (anchor, node, expected) in anchors {
                    let current = try hooks.read(node.element, [anchor.attribute, "AXRole", "AXPosition", "AXSize"], budget)
                    guard exactString(try value(current, anchor.attribute, type: "string"), expected),
                          try value(current, "AXRole", type: "string") == value(node.attributes, "AXRole", type: "string") else { throw fail("Semantic identity anchor changed") }
                    try geometry(current, node.attributes)
                }
                try budget.check()
            }
            try recipient(afterWrite: false)
            guard try hooks.writable(composer.element, budget) else { throw NativeFailure(code: "UNSUPPORTED", message: "Semantic AXValue is not settable") }
            try budget.check()
            try hooks.setLiteral(composer.element, request.text, budget, { attempted = true })
            guard attempted else { throw NativeFailure(code: "NATIVE_ERROR", message: "Literal setter did not record its mutation boundary") }
            try recipient(afterWrite: true)
            try budget.check()
            return result
        } catch let failure as NativeFailure {
            throw classifiedFailure(failure, attempted: attempted)
        } catch {
            throw NativeFailure(code: "NATIVE_ERROR", message: error.localizedDescription, inputDispatched: attempted)
        }
    }
}
