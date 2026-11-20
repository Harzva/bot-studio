import ApplicationServices
import Foundation
import ImageIO
import Vision

struct OwnedWindow: Equatable {
    let id: Int
    let bounds: CGRect
    let name: String?
}

func ownedWindows(_ pid: Int) -> [OwnedWindow] {
    (CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] ?? [])
        .filter { $0[kCGWindowOwnerPID as String] as? Int == pid && $0[kCGWindowLayer as String] as? Int == 0 }
        .compactMap { item -> OwnedWindow? in
            guard let id = item[kCGWindowNumber as String] as? Int,
                  let bounds = item[kCGWindowBounds as String] as? [String: NSNumber],
                  let x = bounds["X"], let y = bounds["Y"], let w = bounds["Width"], let h = bounds["Height"]
            else { return nil }
            return OwnedWindow(id: id, bounds: CGRect(x: x.doubleValue, y: y.doubleValue,
                width: w.doubleValue, height: h.doubleValue), name: item[kCGWindowName as String] as? String)
        }
}

func normalized(_ value: String) -> String {
    value.folding(options: [.caseInsensitive, .widthInsensitive], locale: Locale(identifier: "zh-CN"))
        .filter { !$0.isWhitespace }
}

// Vision can insert a bar next to a slash at a wrapped line ending. Keep
// every ASCII letter and digit, and compare only these fixed disjoint IDs.
func actionIdentifier(_ value: String) -> String {
    String(value.lowercased().unicodeScalars.filter { scalar in
        (97...122).contains(scalar.value) || (48...57).contains(scalar.value)
    })
}

func aspectMatches(_ image: CGImage, _ rectangle: CGRect) -> Bool {
    abs(CGFloat(image.width) / rectangle.width - CGFloat(image.height) / rectangle.height) < 0.01
}

guard CommandLine.arguments.count == 5, let pid = Int(CommandLine.arguments[1]),
      pid > 1, AXIsProcessTrusted() else { exit(2) }
let expected = actionIdentifier(CommandLine.arguments[2])
let button = normalized(CommandLine.arguments[3])
let imageFile = URL(fileURLWithPath: CommandLine.arguments[4])
guard ["wemediaharzvamaterialslistmaterials", "wemediacommunityideaslistideas"].contains(expected),
      ["取消", "批准执行", "cancel", "approve"].contains(button) else { exit(2) }
let owned = ownedWindows(pid)
let roots = owned.filter { $0.name == "Bot Studio" && $0.bounds.width >= 800 && $0.bounds.height >= 600 }
guard roots.count == 1 else { print("waiting"); exit(0) }
let parent = roots[0]
let dialogs = owned.filter { $0.id != parent.id && ($0.name?.isEmpty ?? true) && parent.bounds.contains($0.bounds) &&
    $0.bounds.width >= 200 && $0.bounds.width < 700 && $0.bounds.height >= 150 && $0.bounds.height < 700 }
guard dialogs.count == 1 else { print("waiting"); exit(0) }
let dialog = dialogs[0]

let capture = Process()
capture.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
capture.arguments = ["-x", "-o", "-l", String(dialog.id), imageFile.path]
try capture.run()
capture.waitUntilExit()
guard capture.terminationStatus == 0, let source = CGImageSourceCreateWithURL(imageFile as CFURL, nil),
      let snapshot = CGImageSourceCreateImageAtIndex(source, 0, nil) else { print("waiting"); exit(0) }

let image: CGImage
if aspectMatches(snapshot, dialog.bounds) {
    image = snapshot
} else if aspectMatches(snapshot, parent.bounds) {
    let scale = CGFloat(snapshot.width) / parent.bounds.width
    let crop = dialog.bounds.offsetBy(dx: -parent.bounds.minX, dy: -parent.bounds.minY)
        .applying(CGAffineTransform(scaleX: scale, y: scale)).integral
    guard let cropped = snapshot.cropping(to: crop) else { print("waiting"); exit(0) }
    image = cropped
} else { print("waiting"); exit(0) }

let read = VNRecognizeTextRequest()
read.recognitionLevel = .accurate
read.recognitionLanguages = ["zh-Hans", "en-US"]
read.usesLanguageCorrection = false
try VNImageRequestHandler(cgImage: image).perform([read])
let lines = (read.results ?? []).compactMap { observation -> (String, CGRect)? in
    guard let text = observation.topCandidates(1).first?.string else { return nil }
    return (text, observation.boundingBox)
}.sorted {
    abs($0.1.midY - $1.1.midY) < 0.015 ? $0.1.minX < $1.1.minX : $0.1.midY > $1.1.midY
}
let rawMessage = lines.map { $0.0 }.joined()
let message = normalized(rawMessage)
guard (message.contains("允许在本机dsh工作台执行这项操作") || message.contains("allowthisactioninthelocaldshworkbench")),
      actionIdentifier(rawMessage).contains(expected) else { print("waiting"); exit(0) }
let buttons = lines.filter { normalized($0.0) == button && $0.1.midY < 0.3 }
guard buttons.count == 1 else { print("waiting"); exit(0) }
let hit = buttons[0].1
let point = CGPoint(x: dialog.bounds.minX + hit.midX * dialog.bounds.width,
                    y: dialog.bounds.minY + (1 - hit.midY) * dialog.bounds.height)
guard dialog.bounds.contains(point), ownedWindows(pid).contains(dialog), ownedWindows(pid).contains(parent) else {
    print("waiting"); exit(0)
}
var hitElement: AXUIElement?
let axResult = AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(pid_t(pid)),
    Float(point.x), Float(point.y), &hitElement)
func axString(_ element: AXUIElement, _ attribute: CFString) -> String? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute, &value) == .success else { return nil }
    return value as? String
}
var actualPID: pid_t = 0
guard axResult == .success, let element = hitElement,
      AXUIElementGetPid(element, &actualPID) == .success, actualPID == pid_t(pid),
      axString(element, kAXRoleAttribute as CFString) == "AXButton",
      axString(element, kAXTitleAttribute as CFString).map(normalized) == button,
      AXUIElementPerformAction(element, kAXPressAction as CFString) == .success else {
    print("waiting")
    exit(0)
}
print("clicked")
