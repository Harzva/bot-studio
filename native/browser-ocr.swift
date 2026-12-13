import CoreGraphics
import Foundation
import ImageIO
import PDFKit
import Vision

// Stdin is the only input. Never open paths or print recognized content on stderr.
let maxInputBytes = 16 * 1024 * 1024
let maxPixels = 32 * 1024 * 1024
let maxDimension = 16384
let maxBlocks = 256
let maxBlockText = 2048
let maxTotalText = 32768
let maxPdfPages = 300
let maxPdfOcrPages = 12
let maxPdfRasterDimension = 2200
let maxPdfPagePoints: CGFloat = 14400
let maxPdfText = 96000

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

func readInput(maxBytes: Int, invalidCode: String) -> Data {
    var data = Data()
    while true {
        let chunk = FileHandle.standardInput.readData(ofLength: min(65536, maxBytes + 1 - data.count))
        if chunk.isEmpty { break }
        data.append(chunk)
        if data.count > maxBytes { fail(invalidCode) }
    }
    return data
}

func writeOutput<T: Encodable>(_ result: T, maxBytes: Int = 512 * 1024) throws {
    let output = try JSONEncoder().encode(result)
    guard output.count < maxBytes else { fail("OCR_OUTPUT_LIMIT") }
    FileHandle.standardOutput.write(output)
    FileHandle.standardOutput.write(Data([10]))
}

func imageText(_ data: Data) throws {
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

    let recognized = try recognize(image)
    try writeOutput(Result(width: width, height: height, blocks: recognized.blocks))
}

func boundedText(_ value: String, at cap: Int) -> (text: String, limited: Bool) {
    var end = value.startIndex
    var remaining = cap
    while end < value.endIndex {
        let next = value.index(after: end)
        let length = value[end..<next].utf16.count
        if length > remaining { break }
        remaining -= length
        end = next
    }
    return (String(value[..<end]), end < value.endIndex)
}

func recognize(_ image: CGImage) throws -> (blocks: [Block], limited: Bool) {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    let supported = try request.supportedRecognitionLanguages()
    request.recognitionLanguages = ["en-US", "zh-Hans", "zh-Hant"].filter { supported.contains($0) }
    if #available(macOS 13.0, *) { request.automaticallyDetectsLanguage = true }
    try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])

    var blocks: [Block] = []
    var textLength = 0
    var limited = false
    for observation in request.results ?? [] {
        if blocks.count >= maxBlocks || textLength >= maxTotalText {
            limited = true
            break
        }
        guard let candidate = observation.topCandidates(1).first else { continue }
        // UTF-16 limits match JavaScript string length, including surrogate pairs.
        let clean = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
        let cap = min(maxBlockText, maxTotalText - textLength)
        let (text, truncated) = boundedText(clean, at: cap)
        limited = limited || truncated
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
    return (blocks, limited)
}

struct PdfTextPage: Encodable {
    let number: Int
    let text: String
    let ocr: Bool
}

struct PdfTextResult: Encodable {
    let pages: [PdfTextPage]
    let limited: Bool
}

func rasterize(_ page: CGPDFPage) -> CGImage? {
    let box = page.getBoxRect(.cropBox)
    guard [box.minX, box.minY, box.width, box.height].allSatisfy({ $0.isFinite }),
          box.width >= 1, box.height >= 1, box.width <= maxPdfPagePoints,
          box.height <= maxPdfPagePoints else { return nil }
    let swapped = page.rotationAngle % 180 != 0
    let scale = CGFloat(maxPdfRasterDimension) / max(box.width, box.height)
    let width = Int(((swapped ? box.height : box.width) * scale).rounded(.up))
    let height = Int(((swapped ? box.width : box.height) * scale).rounded(.up))
    guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                  bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                  bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
    let target = CGRect(x: 0, y: 0, width: width, height: height)
    context.setFillColor(gray: 1, alpha: 1)
    context.fill(target)
    context.concatenate(page.getDrawingTransform(.cropBox, rect: target, rotate: 0, preserveAspectRatio: true))
    context.drawPDFPage(page)
    return context.makeImage()
}

func pdfText(_ data: Data) throws {
    guard data.starts(with: "%PDF-".utf8), let document = PDFDocument(data: data),
          !document.isEncrypted, !document.isLocked, document.pageCount > 0 else {
        fail("OCR_INVALID_PDF")
    }
    let count = min(document.pageCount, maxPdfPages)
    var pages: [PdfTextPage] = []
    var ocrPages = 0
    var limited = document.pageCount > count
    var remainingText = maxPdfText
    let ocrDeadline = ProcessInfo.processInfo.systemUptime + 18
    for index in 0..<count {
        // Release rendered bitmap and Vision allocations between pages.
        let content: (text: String, ocr: Bool) = autoreleasepool {
            guard let page = document.page(at: index), remainingText > 0 else {
                limited = true
                return ("", false)
            }
            var raw = page.string ?? ""
            let needsRecognition = raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            if needsRecognition {
                guard ocrPages < maxPdfOcrPages, ProcessInfo.processInfo.systemUptime < ocrDeadline else {
                    limited = true
                    return ("", true)
                }
                ocrPages += 1
                guard let pageRef = page.pageRef, let image = rasterize(pageRef),
                      let recognized = try? recognize(image) else {
                    limited = true
                    return ("", true)
                }
                raw = recognized.blocks.map(\.text).joined(separator: "\n")
                limited = limited || recognized.limited
            }
            let (text, truncated) = boundedText(raw, at: remainingText)
            limited = limited || truncated
            remainingText -= text.utf16.count
            return (text, needsRecognition)
        }
        pages.append(PdfTextPage(number: index + 1, text: content.text, ocr: content.ocr))
    }
    try writeOutput(PdfTextResult(pages: pages, limited: limited), maxBytes: 768 * 1024)
}

func run() throws {
    switch Array(CommandLine.arguments.dropFirst()) {
    case []:
        try imageText(readInput(maxBytes: maxInputBytes, invalidCode: "OCR_INVALID_IMAGE"))
    case ["--pdf-text"]:
        try pdfText(readInput(maxBytes: maxInputBytes, invalidCode: "OCR_INVALID_PDF"))
    default:
        fail("OCR_INVALID_ARGUMENTS")
    }
}

do { try autoreleasepool { try run() } }
catch { fail("OCR_RECOGNITION_FAILED") }
