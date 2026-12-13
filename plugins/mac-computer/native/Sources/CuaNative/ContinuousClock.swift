// Read-only, sleep-inclusive clock. Boot identity owns continuity; helper identity is diagnostic.
import Foundation
import Darwin

enum NativeContinuousClock {
    static let sessionID = UUID().uuidString.lowercased()

    static func bootIdentity() -> String? {
        var size = 0
        guard sysctlbyname("kern.bootsessionuuid", nil, &size, nil, 0) == 0, size > 1, size < 256 else { return nil }
        var bytes = [CChar](repeating: 0, count: size)
        guard sysctlbyname("kern.bootsessionuuid", &bytes, &size, nil, 0) == 0,
              let value = UUID(uuidString: String(decoding: bytes.prefix(while: { $0 != 0 }).map { UInt8(bitPattern: $0) }, as: UTF8.self)) else { return nil }
        return value.uuidString.lowercased()
    }

    static func milliseconds(ticks: UInt64, numerator: UInt32, denominator: UInt32) -> Double? {
        guard numerator > 0, denominator > 0 else { return nil }
        // Convert before multiplication to avoid overflowing a UInt64 nanosecond intermediate.
        let value = Double(ticks) * Double(numerator) / Double(denominator) / 1_000_000
        return value.isFinite && value >= 0 && value <= 9_007_199_254_740_991 ? value : nil
    }

    static func sample() throws -> JSONValue {
        var timebase = mach_timebase_info_data_t()
        guard mach_timebase_info(&timebase) == KERN_SUCCESS, let bootID = bootIdentity(),
              let milliseconds = milliseconds(ticks: mach_continuous_time(), numerator: timebase.numer, denominator: timebase.denom) else {
            throw NativeFailure(code: "UNSUPPORTED", message: "Sleep-inclusive native clock and boot identity are unavailable")
        }
        return .object(["source": .string("mach_continuous_time"), "includesSleep": .bool(true),
            "continuousMilliseconds": .number(milliseconds), "bootId": .string(bootID), "sessionId": .string(sessionID)])
    }
}
