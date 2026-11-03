// Optional Apple Vision work over the exact returned PNG, never an independent screen read.
import Foundation
import Dispatch
import CoreGraphics
import ImageIO
import CryptoKit
#if canImport(Vision)
import Vision
#endif

struct ScreenshotOCROptions: Sendable {
    let includeOCR: Bool
    let observationNonce: String?
    init(_ params: RequestParameters) throws {
        includeOCR = try params.optionalBoolean("includeOCR") ?? false
        observationNonce = try params.optionalString("observationNonce")
        if includeOCR {
            _ = try RequestParameters.validatedObservationNonce(observationNonce)
            guard WindowOCR.supported else { throw NativeFailure(code: "UNSUPPORTED", message: "Apple Vision text recognition is unavailable") }
        } else if observationNonce != nil {
            throw RequestParameters.invalid("observationNonce requires includeOCR=true")
        }
    }
}

struct OCRLine: Sendable {
    let text: String
    let confidence: Double
    let bounds: WindowBounds
    var json: JSONValue {
        .object(["text": .string(text), "confidence": .number(confidence), "bounds": bounds.json])
    }
}

struct OCRProjection: Sendable {
    static let maxLines = 2048
    static let maxCharacters = 262_144
    let lines: [OCRLine]
    let truncated: Bool

    static func pixelBounds(normalized: CGRect, width: Int, height: Int) throws -> WindowBounds {
        let values = [normalized.minX, normalized.minY, normalized.width, normalized.height]
        guard width > 0, height > 0, values.allSatisfy({ $0.isFinite }), normalized.minX >= 0,
              normalized.minY >= 0, normalized.width > 0, normalized.height > 0,
              normalized.maxX <= 1.000_001, normalized.maxY <= 1.000_001 else {
            throw NativeFailure(code: "OCR_INVALID_RESULT", message: "OCR returned invalid image coordinates")
        }
        let x = min(1, normalized.minX)
        let top = max(0, 1 - normalized.maxY)
        return WindowBounds(x: x * Double(width), y: top * Double(height),
            width: (min(1, normalized.maxX) - x) * Double(width),
            height: (min(1, normalized.maxY) - normalized.minY) * Double(height))
    }

    static func bounded(_ lines: [OCRLine]) -> OCRProjection {
        var count = 0
        var result: [OCRLine] = []
        for line in lines {
            guard result.count < maxLines, line.text.count <= maxCharacters - count else {
                return OCRProjection(lines: result, truncated: true)
            }
            count += line.text.count
            result.append(line)
        }
        return OCRProjection(lines: result, truncated: false)
    }

    static func digest(_ bytes: Data) -> String { SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined() }

    func json(image: CapturedPNG, observationNonce: String, snapshotID: String?) -> JSONValue {
        var value: [String: JSONValue] = ["engine": .string("apple-vision"),
            "observationNonce": .string(observationNonce), "imageSha256": .string(Self.digest(image.bytes)),
            "coordinateSpace": .string("image-pixels"), "origin": .string("top-left"),
            "pixelWidth": .number(Double(image.width)), "pixelHeight": .number(Double(image.height)),
            "complete": .bool(!truncated), "truncated": .bool(truncated), "lines": .array(lines.map(\.json))]
        if let snapshotID { value["snapshotId"] = .string(snapshotID) }
        return .object(value)
    }
}

final class WindowOCR: @unchecked Sendable {
    static var supported: Bool {
        #if canImport(Vision)
        return NSClassFromString("VNRecognizeTextRequest") != nil
        #else
        return false
        #endif
    }
    static var capability: JSONValue {
        .object(["supported": .bool(supported), "engine": .string("apple-vision"), "optional": .bool(true),
            "coordinateSpace": .string("image-pixels"), "origin": .string("top-left"),
            "maxLines": .number(Double(OCRProjection.maxLines)), "maxCharacters": .number(Double(OCRProjection.maxCharacters))])
    }
    private let queue = DispatchQueue(label: "openbot.cua.ocr", qos: .userInitiated)
    private let lock = NSLock()
    private var cancelled = false
    #if canImport(Vision)
    private var request: VNRecognizeTextRequest?
    #endif

    func recognize(_ image: CapturedPNG, cancellation: CancellationLatch) async throws -> OCRProjection {
        guard Self.supported else { throw NativeFailure(code: "UNSUPPORTED", message: "Apple Vision text recognition is unavailable") }
        // One object per capture; no text or image survives its request.
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                queue.async { [self] in
                    do { continuation.resume(returning: try perform(image, cancellation: cancellation)) }
                    catch { continuation.resume(throwing: error) }
                }
            }
        } onCancel: { self.cancel() }
    }

    private func cancel() {
        lock.withLock {
            cancelled = true
            #if canImport(Vision)
            request?.cancel()
            #endif
        }
    }
    private func check(_ cancellation: CancellationLatch) throws {
        try cancellation.check()
        if lock.withLock({ cancelled }) { throw NativeFailure(code: "NATIVE_CANCELLED", message: "OCR cancelled; late text is discarded") }
    }
    private func perform(_ image: CapturedPNG, cancellation: CancellationLatch) throws -> OCRProjection {
        try check(cancellation)
        guard image.width > 0, image.height > 0, image.width <= 32768, image.height <= 32768,
              image.width <= 32_000_000 / image.height, image.bytes.count <= 24 * 1024 * 1024 else {
            throw NativeFailure(code: "OCR_IMAGE_LIMIT", message: "OCR image exceeds the bounded recognition size")
        }
        guard let source = CGImageSourceCreateWithData(image.bytes as CFData, nil),
              let decoded = CGImageSourceCreateImageAtIndex(source, 0, nil), decoded.width == image.width, decoded.height == image.height else {
            throw NativeFailure(code: "OCR_INVALID_IMAGE", message: "OCR input does not match the returned PNG dimensions")
        }
        #if canImport(Vision)
        let operation = VNRecognizeTextRequest()
        operation.recognitionLevel = .accurate
        operation.usesLanguageCorrection = false
        operation.automaticallyDetectsLanguage = true
        let languages = try operation.supportedRecognitionLanguages()
        let preferred = ["zh-Hans", "zh-Hant", "en-US"].filter { languages.contains($0) }
        if !preferred.isEmpty { operation.recognitionLanguages = preferred }
        lock.withLock { request = operation; if cancelled { operation.cancel() } }
        defer { lock.withLock { request = nil } }
        try check(cancellation)
        do { try VNImageRequestHandler(cgImage: decoded, orientation: .up).perform([operation]) }
        catch {
            try check(cancellation)
            throw NativeFailure(code: "OCR_FAILED", message: "Apple Vision text recognition failed")
        }
        try check(cancellation)
        var lines: [OCRLine] = []
        var characters = 0
        var truncated = false
        for observation in operation.results ?? [] {
            try check(cancellation)
            guard let candidate = observation.topCandidates(1).first else { truncated = true; continue }
            let text = candidate.string
            guard candidate.confidence.isFinite, (0...1).contains(candidate.confidence), !text.isEmpty else {
                truncated = true; continue
            }
            guard lines.count < OCRProjection.maxLines, text.count <= OCRProjection.maxCharacters - characters else {
                truncated = true; break
            }
            characters += text.count
            lines.append(OCRLine(text: text, confidence: Double(candidate.confidence),
                bounds: try OCRProjection.pixelBounds(normalized: observation.boundingBox, width: image.width, height: image.height)))
        }
        return OCRProjection(lines: lines, truncated: truncated)
        #else
        throw NativeFailure(code: "UNSUPPORTED", message: "Apple Vision text recognition is unavailable")
        #endif
    }
}
