// Explicit semantic keyboard input. Immutable AX facts, never a pixel-failure fallback.
import Foundation

enum SemanticTextGuard {
    static let keys: Set<String> = ["left", "right"]
    static let geometryFields = ["role", "subrole", "identifier", "bounds", "enabled", "enabledAvailability", "valueWritable", "selectionWritable", "focused"]
    // Validate raw CF UTF-16 before Swift bridging can repair malformed surrogates.
    static func checkedString(_ raw: CFTypeRef?, maxUnits: Int = 200_000) throws -> String? {
        guard let raw else { return nil }
        guard CFGetTypeID(raw) == CFStringGetTypeID() else { throw stale() }
        let string = unsafeDowncast(raw, to: CFString.self), length = CFStringGetLength(string)
        guard length >= 0, length <= maxUnits else { throw stale() }
        var units = [UniChar](repeating: 0, count: length)
        if length > 0 { CFStringGetCharacters(string, CFRange(location: 0, length: length), &units) }
        var index = 0
        while index < units.count {
            if (0xD800...0xDBFF).contains(units[index]) {
                guard index + 1 < units.count, (0xDC00...0xDFFF).contains(units[index + 1]) else { throw stale() }
                index += 2
            } else {
                guard !(0xDC00...0xDFFF).contains(units[index]) else { throw stale() }
                index += 1
            }
        }
        let result = String(decoding: units, as: UTF16.self)
        guard result.utf16.elementsEqual(units) else { throw stale() }
        return result
    }
    static let contentFields = ["valueComplete", "value", "selectedRange", "selectedText"]
    static func exact(_ a: JSONValue, _ b: JSONValue) -> Bool {
        switch (a, b) {
        case (.string(let a), .string(let b)): return a.utf16.elementsEqual(b.utf16)
        case (.array(let a), .array(let b)): return a.count == b.count && zip(a, b).allSatisfy(exact)
        case (.object(let a), .object(let b)):
            return a.count == b.count && a.allSatisfy { key, value in b[key].map { exact(value, $0) } ?? false }
        case (.null, .null): return true
        case (.bool(let a), .bool(let b)): return a == b
        case (.number(let a), .number(let b)): return a == b
        default: return false
        }
    }
    static func geometryEligible(_ state: JSONValue) -> Bool {
        guard let fields = state.object, Set(geometryFields).isSubset(of: Set(fields.keys)),
              Set(fields.keys).isSubset(of: Set(geometryFields + contentFields)), ["AXTextArea", "AXTextField"].contains(state["role"].string ?? ""),
              state["subrole"] == .null, state["focused"] == .bool(true),
              state["valueWritable"] == .bool(true), state["selectionWritable"] == .bool(true),
              state["enabled"] == .bool(true) && state["enabledAvailability"] == .string("reported")
                || state["enabled"] == .null && state["enabledAvailability"] == .string("unsupported"),
              case .array(let bounds) = state["bounds"], bounds.count == 4,
              bounds.allSatisfy({ $0.number?.isFinite == true }), bounds[2].number! > 0, bounds[3].number! > 0,
              fields["identifier"] != nil, state["identifier"] == .null || (state["identifier"].string.map { $0.utf16.count <= 4096 } ?? false) else { return false }
        return true
    }
    static func eligible(_ state: JSONValue) -> Bool {
        guard geometryEligible(state), Set(state.object!.keys) == Set(geometryFields + contentFields), state["valueComplete"] == .bool(true),
              let value = state["value"].string, let selected = state["selectedText"].string, value.utf16.count <= 200_000, selected.utf16.count <= 200_000,
              case .array(let range) = state["selectedRange"], range.count == 2,
              let locationValue = range[0].number, let lengthValue = range[1].number,
              let location = Int(exactly: locationValue), let length = Int(exactly: lengthValue), location >= 0, length >= 0,
              location <= value.utf16.count, length <= value.utf16.count - location,
              utf16Boundary(value, offset: location), utf16Boundary(value, offset: location + length),
              Array(value.utf16)[location..<(location + length)].elementsEqual(selected.utf16) else { return false }
        return true
    }
    private static func utf16Boundary(_ value: String, offset: Int) -> Bool {
        let units = Array(value.utf16)
        guard offset > 0, offset < units.count else { return true }
        return !(0xD800...0xDBFF).contains(units[offset - 1]) || !(0xDC00...0xDFFF).contains(units[offset])
    }
    static func validate(expected: JSONValue, current: JSONValue, dispatched: Bool) throws {
        guard eligible(expected) else { throw stale() }
        if !dispatched { guard eligible(current), exact(expected, current) else { throw stale() } }
        else {
            guard geometryEligible(current) else { throw stale() }
            for field in geometryFields where !exact(expected[field], current[field]) { throw stale() }
        }
    }
    static func validateInsertion(_ text: String) throws {
        guard !text.isEmpty, text.utf16.count <= 4096,
              !text.unicodeScalars.contains(where: { [.control, .format, .lineSeparator, .paragraphSeparator].contains($0.properties.generalCategory) }) else {
            throw NativeFailure(code: "INVALID_ARGUMENT", message: "semanticText only accepts non-control, non-format, single-line text", inputDispatched: false)
        }
    }
    static func validateKey(_ key: String, modifiers: [String]) throws {
        guard keys.contains(key.lowercased()), modifiers.isEmpty else { throw NativeFailure(code: "INVALID_ARGUMENT", message: "semanticText only accepts left/right without modifiers", inputDispatched: false) }
    }
    static func stale() -> NativeFailure { NativeFailure(code: "SEMANTIC_TEXT_STALE", message: "Focused native text target changed; observe again", inputDispatched: false) }
}
