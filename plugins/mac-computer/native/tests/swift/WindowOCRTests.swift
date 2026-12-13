import Foundation
import CoreGraphics
import CoreText
import ImageIO
import UniformTypeIdentifiers
import Testing
@testable import CuaNative

private func screenshotOptions(_ fields: String) throws -> ScreenshotOCROptions {
    let data = Data("{\"id\":\"ocr\",\"method\":\"screenshot\",\"params\":{\"appHandle\":\"fixture\",\"windowId\":1\(fields)}}".utf8)
    return try ScreenshotOCROptions(RequestParameters(NativeRequest(data: data)))
}

@Test func screenshotOCRIsExplicitAndRequiresBoundedOpaqueObservationNonce() throws {
    #expect(try screenshotOptions("").includeOCR == false)
    #expect(try screenshotOptions(",\"includeOCR\":false").includeOCR == false)
    for fields in [",\"includeOCR\":true", ",\"includeOCR\":1", ",\"includeOCR\":true,\"observationNonce\":\"\"",
                   ",\"includeOCR\":true,\"observationNonce\":\"private body\"", ",\"observationNonce\":\"nonce\"",
                   ",\"includeOCR\":true,\"observationNonce\":\"" + String(repeating: "a", count: 129) + "\""] {
        do { _ = try screenshotOptions(fields); Issue.record("Invalid OCR option accepted") }
        catch let error as NativeFailure { #expect(error.code == "INVALID_ARGUMENT") }
    }
    if WindowOCR.supported {
        let options = try screenshotOptions(",\"includeOCR\":true,\"observationNonce\":\"host:run_1-2.3\",\"snapshotId\":\"native-snapshot\"")
        #expect(options.includeOCR)
        #expect(options.observationNonce == "host:run_1-2.3")
    }
}

@Test func ocrCoordinatesUseTopLeftPixelsAndRejectInvalidBoxes() throws {
    let box = try OCRProjection.pixelBounds(normalized: CGRect(x: 0.25, y: 0.50, width: 0.5, height: 0.25), width: 800, height: 400)
    #expect(box == WindowBounds(x: 200, y: 100, width: 400, height: 100))
    for rect in [CGRect(x: -0.1, y: 0, width: 0.1, height: 0.1), CGRect(x: 0, y: 0, width: 1.1, height: 0.1),
                 CGRect(x: 0, y: 0, width: 0, height: 0.1), CGRect(x: CGFloat.infinity, y: 0, width: 1, height: 1)] {
        do { _ = try OCRProjection.pixelBounds(normalized: rect, width: 800, height: 400); Issue.record("Invalid OCR box accepted") }
        catch let error as NativeFailure { #expect(error.code == "OCR_INVALID_RESULT") }
    }
}

@Test func ocrReceiptBindsOnlyExactImageAndCorrelationWithoutClaimingTextCertainty() throws {
    let image = CapturedPNG(bytes: Data("abc".utf8), width: 10, height: 20)
    let line = OCRLine(text: "Exact text", confidence: 0.95, bounds: WindowBounds(x: 1, y: 2, width: 3, height: 4))
    let complete = OCRProjection.bounded([line])
    let receipt = complete.json(image: image, observationNonce: "host-observation", snapshotID: "native-snapshot")
    #expect(receipt["imageSha256"] == .string("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"))
    #expect(receipt["observationNonce"] == .string("host-observation"))
    #expect(receipt["snapshotId"] == .string("native-snapshot"))
    #expect(receipt["origin"] == .string("top-left"))
    #expect(receipt["complete"] == .bool(true))
    #expect(OCRProjection.bounded(Array(repeating: line, count: OCRProjection.maxLines + 1)).truncated)
    #expect(OCRProjection.bounded([OCRLine(text: String(repeating: "a", count: OCRProjection.maxCharacters + 1), confidence: 1, bounds: line.bounds)]).truncated)
    #expect(OCRProjection.digest(Data("abd".utf8)) != OCRProjection.digest(image.bytes))
    #expect(complete.json(image: image, observationNonce: "other", snapshotID: nil)["snapshotId"] == .null)
}

func syntheticOCRPNG() throws -> CapturedPNG {
    let width = 1200, height = 240
    let context = try #require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    context.setFillColor(CGColor(gray: 1, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
    let font = CTFontCreateWithName("Helvetica" as CFString, 64, nil)
    let string = NSAttributedString(string: "OPENBOT OCR 12345", attributes: [
        NSAttributedString.Key(kCTFontAttributeName as String): font,
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 0, alpha: 1)])
    context.textPosition = CGPoint(x: 40, y: 100)
    CTLineDraw(CTLineCreateWithAttributedString(string), context)
    let image = try #require(context.makeImage())
    let bytes = NSMutableData()
    let destination = try #require(CGImageDestinationCreateWithData(bytes as CFMutableData, UTType.png.identifier as CFString, 1, nil))
    CGImageDestinationAddImage(destination, image, nil)
    #expect(CGImageDestinationFinalize(destination))
    return CapturedPNG(bytes: Data(referencing: bytes), width: width, height: height)
}

@Test(.timeLimit(.minutes(1))) func optionalVisionRecognizesSyntheticPNGWithoutReadingDesktop() async throws {
    guard WindowOCR.supported else { return }
    let image = try syntheticOCRPNG()
    let result = try await WindowOCR().recognize(image, cancellation: CancellationLatch())
    #expect(!result.truncated)
    #expect(result.lines.contains { $0.text == "OPENBOT OCR 12345" })
    for line in result.lines {
        #expect((0...1).contains(line.confidence))
        #expect(line.bounds.x >= 0 && line.bounds.y >= 0)
        #expect(line.bounds.x + line.bounds.width <= Double(image.width))
        #expect(line.bounds.y + line.bounds.height <= Double(image.height))
    }
}

@Test func ocrRejectsInvalidImagesAndCancelledRequests() async throws {
    guard WindowOCR.supported else { return }
    for image in [CapturedPNG(bytes: Data([1, 2, 3]), width: 1, height: 1),
                  CapturedPNG(bytes: Data(), width: 32768, height: 32768),
                  CapturedPNG(bytes: try syntheticOCRPNG().bytes, width: 1, height: 1)] {
        do { _ = try await WindowOCR().recognize(image, cancellation: CancellationLatch()); Issue.record("Invalid image accepted") }
        catch let error as NativeFailure { #expect(["OCR_INVALID_IMAGE", "OCR_IMAGE_LIMIT"].contains(error.code)) }
    }
    let cancelled = CancellationLatch()
    cancelled.cancel()
    do { _ = try await WindowOCR().recognize(try syntheticOCRPNG(), cancellation: cancelled); Issue.record("Cancelled OCR returned text") }
    catch let error as NativeFailure { #expect(error.code == "NATIVE_CANCELLED") }
}
