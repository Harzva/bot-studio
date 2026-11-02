import Foundation
import ImageIO
import Vision

// Stdin is the only input. Never open paths or print recognized content on stderr.
let maxInputBytes = 16 * 1024 * 1024
let maxPixels = 32 * 1024 * 1024
let maxDimension = 16384
let maxBlocks = 256
let maxBlockText = 2048
let maxTotalText = 32768

func fail(_ code: String) -> Never {
    FileHandle.standardError.write(Data((code + "\n").utf8))
    exit(1)
}

struct Bounds: Encodable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}
struct Block: Encodable {
    let text: String
    let confidence: Float
    let bounds: Bounds
}
struct Result: Encodable {
    let engine = "apple-vision"
    let width: Int
    let height: Int
    let blocks: [Block]
}

func run() throws {
    guard CommandLine.arguments.count == 1 else { fail("OCR_INVALID_ARGUMENTS") }
    var data = Data()
    while true {
        let chunk = FileHandle.standardInput.readData(ofLength: min(65536, maxInputBytes + 1 - data.count))
        if chunk.isEmpty { break }
        data.append(chunk)
        if data.count > maxInputBytes { fail("OCR_INVALID_IMAGE") }
    }
    let pngSignature: [UInt8] = [137, 80, 78, 71, 13, 10, 26, 10]
    guard data.count >= 33, Array(data.prefix(8)) == pngSignature,
          let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
          CGImageSourceGetCount(source) == 1,
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = properties[kCGImagePropertyPixelWidth] as? Int,
          let height = properties[kCGImagePropertyPixelHeight] as? Int,
          width > 0, height > 0, width <= maxDimension, height <= maxDimension,
          width <= maxPixels / height,
          let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary),
          image.width == width, image.height == height else { fail("OCR_INVALID_IMAGE") }

    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    let supported = try request.supportedRecognitionLanguages()
    request.recognitionLanguages = ["en-US", "zh-Hans", "zh-Hant"].filter { supported.contains($0) }
    if #available(macOS 13.0, *) { request.automaticallyDetectsLanguage = true }
    try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])

    var blocks: [Block] = []
    var textLength = 0
    for observation in request.results ?? [] {
        if blocks.count >= maxBlocks || textLength >= maxTotalText { break }
        guard let candidate = observation.topCandidates(1).first else { continue }
        // UTF-16 limits match JavaScript string length, including surrogate pairs.
        let clean = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        let cap = min(maxBlockText, maxTotalText - textLength)
        var text = ""
        for character in clean {
            if text.utf16.count + String(character).utf16.count > cap { break }
            text.append(character)
        }
        if text.isEmpty { continue }
        let rect = observation.boundingBox
        let x = min(1, max(0, Double(rect.minX)))
        let y = min(1, max(0, 1 - Double(rect.maxY)))
        let right = min(1, max(x, Double(rect.maxX)))
        let bottom = min(1, max(y, 1 - Double(rect.minY)))
        guard [x, y, right, bottom].allSatisfy({ $0.isFinite }), right > x, bottom > y,
              candidate.confidence.isFinite else { continue }
        blocks.append(Block(text: text, confidence: min(1, max(0, candidate.confidence)),
                            bounds: Bounds(x: x, y: y, width: right - x, height: bottom - y)))
        textLength += text.utf16.count
    }
    let output = try JSONEncoder().encode(Result(width: width, height: height, blocks: blocks))
    guard output.count <= 512 * 1024 else { fail("OCR_OUTPUT_LIMIT") }
    FileHandle.standardOutput.write(output)
    FileHandle.standardOutput.write(Data([10]))
}

do { try autoreleasepool { try run() } }
catch { fail("OCR_RECOGNITION_FAILED") }
