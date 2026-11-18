import Foundation
import AppKit
import ApplicationServices
import CoreGraphics
import ScreenCaptureKit
import Vision
import ImageIO
import UniformTypeIdentifiers
import Darwin

struct RpaStep: Decodable {
    let op: String
    let url: String?
    let waitMs: Int?
    let timeoutMs: Int?
    let role: String?
    let title: String?
    let titleContains: String?
    let descContains: String?
    let identifierContains: String?
    let clickCenter: Bool?
    let occurrence: Int?
    let textEquals: String?
    let textContains: String?
    let text: String?
    let replaceAll: Bool?
    let key: String?
    let modifiers: [String]?
    let allowQuit: Bool?
}

struct RpaRequest: Decodable {
    let mode: String
    let bundleId: String?
    let step: RpaStep?
}

struct AppBundleMeta {
    let bundleId: String
    let name: String
    let path: String
    let urlSchemes: [String]
    let scriptable: Bool
}

struct AxNodeInfo {
    let role: String
    let subrole: String
    let title: String
    let desc: String
    let identifier: String
    let value: String
    let x: Int
    let y: Int
    let w: Int
    let h: Int
    let cx: Int
    let cy: Int
    let element: AXUIElement
}

struct OcrHit {
    let text: String
    let wid: CGWindowID
    let x: Int
    let y: Int
    let w: Int
    let h: Int
    let cx: Int
    let cy: Int
    let confidence: Float
}

func emit(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj) {
        FileHandle.standardOutput.write(data + Data([10]))
        fflush(stdout)
    }
}

func failOut(_ code: String, _ message: String) -> Never {
    emit(["ok": false, "code": code, "error": message])
    Darwin._exit(1)
}

func bundlePriority(_ bundleId: String) -> Int {
    let lower = bundleId.lowercased()
    if lower.contains("tencent.meeting") || lower.contains("tencent.voov") || lower.contains("wemeet") { return 0 }
    if lower.contains("feishu") || lower.contains("lark") || lower.contains("wework") || lower.contains("xinwechat") { return 1 }
    if lower.contains("calculator") || lower.contains("textedit") || lower.contains("notes") { return 2 }
    if lower.contains("chrome") || lower.contains("safari") || lower.contains("edge") { return 3 }
    return 10
}

func readBundleMeta(at appUrl: URL) -> AppBundleMeta? {
    let plistUrl = appUrl.appendingPathComponent("Contents/Info.plist")
    guard let data = try? Data(contentsOf: plistUrl),
          let dict = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil) as? [String: Any],
          let bundleId = (dict["CFBundleIdentifier"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
          !bundleId.isEmpty else {
        return nil
    }
    let display = (dict["CFBundleDisplayName"] as? String)
        ?? (dict["CFBundleName"] as? String)
        ?? appUrl.deletingPathExtension().lastPathComponent
    var schemes: [String] = []
    if let urlTypes = dict["CFBundleURLTypes"] as? [[String: Any]] {
        for row in urlTypes {
            if let list = row["CFBundleURLSchemes"] as? [String] {
                for s in list where !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    let clean = s.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !schemes.contains(where: { $0.caseInsensitiveCompare(clean) == .orderedSame }) {
                        schemes.append(clean)
                    }
                }
            }
        }
    }
    let scriptable = (dict["OSAScriptingDefinition"] as? String)?.isEmpty == false
        || (dict["NSAppleScriptEnabled"] as? Bool) == true
        || (dict["NSAppleScriptEnabled"] as? String)?.lowercased() == "yes"
    return AppBundleMeta(bundleId: bundleId, name: display, path: appUrl.path, urlSchemes: schemes, scriptable: scriptable)
}

func resolveBundleMeta(_ bundleId: String) -> AppBundleMeta? {
    for app in NSRunningApplication.runningApplications(withBundleIdentifier: bundleId) {
        if let url = app.bundleURL, let meta = readBundleMeta(at: url) {
            return meta
        }
    }
    if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId),
       let meta = readBundleMeta(at: url) {
        return meta
    }
    return nil
}

func runningApp(for bundleId: String) -> NSRunningApplication? {
    let candidates = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).filter { !$0.isTerminated }
    return candidates.first(where: { $0.activationPolicy == .regular }) ?? candidates.first
}

func runListApps() {
    var byId: [String: [String: Any]] = [:]
    var priorityMap: [String: Int] = [:]

    for app in NSWorkspace.shared.runningApplications where !app.isTerminated {
        guard app.activationPolicy == .regular, let bundleId = app.bundleIdentifier, !bundleId.isEmpty else { continue }
        let meta = app.bundleURL.flatMap { readBundleMeta(at: $0) }
        byId[bundleId] = [
            "bundleId": bundleId,
            "name": meta?.name ?? app.localizedName ?? bundleId,
            "path": meta?.path ?? app.bundleURL?.path ?? "",
            "running": true,
            "pid": Int(app.processIdentifier),
            "urlSchemes": meta?.urlSchemes ?? [],
            "scriptable": meta?.scriptable ?? false
        ]
        priorityMap[bundleId] = bundlePriority(bundleId)
    }

    let roots = [
        "/Applications",
        "/System/Applications",
        "/System/Applications/Utilities",
        (NSHomeDirectory() as NSString).appendingPathComponent("Applications")
    ]
    let fm = FileManager.default
    func scanDir(_ dirPath: String, depth: Int) {
        guard let items = try? fm.contentsOfDirectory(at: URL(fileURLWithPath: dirPath), includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) else { return }
        for item in items {
            if item.pathExtension.lowercased() == "app" {
                if let meta = readBundleMeta(at: item), byId[meta.bundleId] == nil {
                    byId[meta.bundleId] = [
                        "bundleId": meta.bundleId,
                        "name": meta.name,
                        "path": meta.path,
                        "running": false,
                        "pid": NSNull(),
                        "urlSchemes": meta.urlSchemes,
                        "scriptable": meta.scriptable
                    ]
                    priorityMap[meta.bundleId] = bundlePriority(meta.bundleId) + 20
                }
            } else if depth == 0 {
                var isDir: ObjCBool = false
                if fm.fileExists(atPath: item.path, isDirectory: &isDir), isDir.boolValue {
                    scanDir(item.path, depth: 1)
                }
            }
        }
    }
    for r in roots { scanDir(r, depth: 0) }

    let sorted = byId.values.sorted { a, b in
        let idA = (a["bundleId"] as? String) ?? ""
        let idB = (b["bundleId"] as? String) ?? ""
        let pA = priorityMap[idA] ?? 99
        let pB = priorityMap[idB] ?? 99
        if pA != pB { return pA < pB }
        return ((a["name"] as? String) ?? idA) < ((b["name"] as? String) ?? idB)
    }

    emit([
        "ok": true,
        "axPermission": AXIsProcessTrusted(),
        "screenPermission": CGPreflightScreenCaptureAccess(),
        "apps": Array(sorted.prefix(160))
    ])
}

func axString(_ el: AXUIElement, _ attr: String) -> String {
    var ref: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success, let ref else { return "" }
    if let s = ref as? String { return s }
    if let n = ref as? NSNumber { return n.stringValue }
    return ""
}

func axFrame(_ el: AXUIElement) -> CGRect? {
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
          AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
          let p = posRef, let s = sizeRef else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    if AXValueGetValue(p as! AXValue, .cgPoint, &pt) && AXValueGetValue(s as! AXValue, .cgSize, &sz) {
        return CGRect(origin: pt, size: sz)
    }
    return nil
}

func windowsForPid(_ pid: pid_t) -> [[String: Any]] {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    var out: [[String: Any]] = []
    for row in list {
        guard let ownerPid = row[kCGWindowOwnerPID as String] as? Int32, ownerPid == pid,
              let wid = row[kCGWindowNumber as String] as? CGWindowID,
              let bounds = row[kCGWindowBounds as String] as? [String: CGFloat] else { continue }
        let x = Int(bounds["X"] ?? 0)
        let y = Int(bounds["Y"] ?? 0)
        let w = Int(bounds["Width"] ?? 0)
        let h = Int(bounds["Height"] ?? 0)
        if w < 12 || h < 12 { continue }
        let title = (row[kCGWindowName as String] as? String) ?? ""
        let layer = (row[kCGWindowLayer as String] as? Int) ?? 0
        out.append(["wid": Int(wid), "x": x, "y": y, "w": w, "h": h, "title": title, "layer": layer])
    }
    return out
}

func collectAxNodes(_ pid: pid_t, maxNodes: Int = 180) -> [AxNodeInfo] {
    guard AXIsProcessTrusted() else { return [] }
    let appEl = AXUIElementCreateApplication(pid)
    var results: [AxNodeInfo] = []
    var queue: [(AXUIElement, Int)] = []

    var winsRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winsRef) == .success,
       let wins = winsRef as? [AXUIElement] {
        for w in wins { queue.append((w, 0)) }
    }
    var menuRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(appEl, kAXMenuBarAttribute as CFString, &menuRef) == .success, let mb = menuRef {
        queue.append((mb as! AXUIElement, 0))
    }

    var visited = 0
    let maxVisited = 650
    var idx = 0
    while idx < queue.count && visited < maxVisited && results.count < maxNodes {
        let (el, depth) = queue[idx]
        idx += 1
        visited += 1

        let role = axString(el, kAXRoleAttribute)
        let subrole = axString(el, kAXSubroleAttribute)
        let title = axString(el, kAXTitleAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
        let desc = axString(el, kAXDescriptionAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
        let ident = axString(el, kAXIdentifierAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
        let val = axString(el, kAXValueAttribute).trimmingCharacters(in: .whitespacesAndNewlines)
        let rect = axFrame(el) ?? .zero

        let interactiveRoles = ["AXButton", "AXCheckBox", "AXRadioButton", "AXTextField", "AXTextArea",
                                "AXSearchField", "AXMenuButton", "AXPopUpButton", "AXComboBox",
                                "AXMenuItem", "AXTabGroup", "AXLink", "AXSlider"]
        let isInteresting = interactiveRoles.contains(role) || !title.isEmpty || !desc.isEmpty || !val.isEmpty
        if isInteresting && (depth > 0 || !title.isEmpty) {
            let cleanVal = val.count > 120 ? String(val.prefix(120)) : val
            let x = Int(rect.origin.x), y = Int(rect.origin.y), w = Int(rect.size.width), h = Int(rect.size.height)
            results.append(AxNodeInfo(
                role: role, subrole: subrole, title: title, desc: desc,
                identifier: ident, value: cleanVal,
                x: x, y: y, w: w, h: h,
                cx: w > 0 ? x + w / 2 : 0, cy: h > 0 ? y + h / 2 : 0,
                element: el
            ))
        }
        if depth < 8 {
            var chRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &chRef) == .success,
               let children = chRef as? [AXUIElement] {
                for child in children.prefix(48) {
                    queue.append((child, depth + 1))
                }
            }
        }
    }
    return results
}

func captureWindowImageSC(_ wid: CGWindowID, width: Int, height: Int) -> CGImage? {
    let sem = DispatchSemaphore(value: 0)
    var captured: CGImage?
    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            if let scWin = content.windows.first(where: { $0.windowID == wid }) {
                let filter = SCContentFilter(desktopIndependentWindow: scWin)
                let cfg = SCStreamConfiguration()
                cfg.width = max(width * 2, 120)
                cfg.height = max(height * 2, 120)
                cfg.showsCursor = false
                captured = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
            }
        } catch {}
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 4.0)
    return captured
}

func runOcrOnWindows(_ windows: [[String: Any]], maxWindows: Int = 2) -> [OcrHit] {
    guard CGPreflightScreenCaptureAccess() else { return [] }
    let candidates = windows.sorted {
        let a0 = (($0["w"] as? Int) ?? 0) * (($0["h"] as? Int) ?? 0)
        let a1 = (($1["w"] as? Int) ?? 0) * (($1["h"] as? Int) ?? 0)
        return a0 > a1
    }.prefix(maxWindows)

    var hits: [OcrHit] = []
    for win in candidates {
        guard let widInt = win["wid"] as? Int,
              let wx = win["x"] as? Int, let wy = win["y"] as? Int,
              let ww = win["w"] as? Int, let wh = win["h"] as? Int,
              ww > 20, wh > 20 else { continue }
        let wid = CGWindowID(widInt)
        guard let img = captureWindowImageSC(wid, width: ww, height: wh) else { continue }
        let req = VNRecognizeTextRequest()
        req.recognitionLevel = .accurate
        req.recognitionLanguages = ["zh-Hans", "en-US"]
        req.usesLanguageCorrection = true
        let handler = VNImageRequestHandler(cgImage: img, options: [:])
        do {
            try handler.perform([req])
            for obs in req.results ?? [] {
                guard let top = obs.topCandidates(1).first else { continue }
                let str = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
                if str.isEmpty { continue }
                let b = obs.boundingBox
                let bx = Int(Double(wx) + b.origin.x * Double(ww))
                let by = Int(Double(wy) + (1.0 - b.origin.y - b.height) * Double(wh))
                let bw = max(1, Int(b.width * Double(ww)))
                let bh = max(1, Int(b.height * Double(wh)))
                hits.append(OcrHit(
                    text: str, wid: wid, x: bx, y: by, w: bw, h: bh,
                    cx: bx + bw / 2, cy: by + bh / 2, confidence: top.confidence
                ))
            }
        } catch { continue }
    }
    return hits
}

func serializeAx(_ nodes: [AxNodeInfo]) -> [[String: Any]] {
    nodes.map { n in
        [
            "role": n.role, "subrole": n.subrole, "title": n.title,
            "desc": n.desc, "identifier": n.identifier, "value": n.value,
            "x": n.x, "y": n.y, "w": n.w, "h": n.h, "cx": n.cx, "cy": n.cy
        ]
    }
}

func serializeOcr(_ hits: [OcrHit]) -> [[String: Any]] {
    hits.map { h in
        [
            "text": h.text, "wid": Int(h.wid), "x": h.x, "y": h.y, "w": h.w, "h": h.h,
            "cx": h.cx, "cy": h.cy, "confidence": Double(h.confidence)
        ]
    }
}

func runInspect(_ bundleId: String) {
    let meta = resolveBundleMeta(bundleId)
    let app = runningApp(for: bundleId)
    if meta == nil && app == nil {
        failOut("APP_NOT_FOUND", "Target app is not installed or running: \(bundleId)")
    }
    let name = meta?.name ?? app?.localizedName ?? bundleId
    let appPath = meta?.path ?? app?.bundleURL?.path ?? ""
    let schemes = meta?.urlSchemes ?? []
    let scriptable = meta?.scriptable ?? false
    let pid = app.map { Int($0.processIdentifier) }
    let frontmost = isBundleFrontmost(bundleId, pid: app?.processIdentifier)

    var wins: [[String: Any]] = []
    var axNodes: [AxNodeInfo] = []
    var ocrHits: [OcrHit] = []
    if let rPid = app?.processIdentifier {
        wins = windowsForPid(rPid)
        axNodes = collectAxNodes(rPid)
        ocrHits = runOcrOnWindows(wins)
    }

    emit([
        "ok": true,
        "bundleId": bundleId,
        "name": name,
        "path": appPath,
        "running": app != nil,
        "pid": pid as Any,
        "frontmost": frontmost,
        "urlSchemes": schemes,
        "scriptable": scriptable,
        "windows": wins,
        "axElements": serializeAx(axNodes),
        "ocrLines": serializeOcr(ocrHits)
    ])
}

func isBundleFrontmost(_ bundleId: String, pid: pid_t? = nil) -> Bool {
    _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.025))
    if NSWorkspace.shared.frontmostApplication?.bundleIdentifier == bundleId {
        return true
    }
    if let resolvedPid = pid ?? runningApp(for: bundleId)?.processIdentifier {
        let axApp = AXUIElementCreateApplication(resolvedPid)
        var frontVal: CFTypeRef?
        if AXUIElementCopyAttributeValue(axApp, kAXFrontmostAttribute as CFString, &frontVal) == .success,
           let flag = frontVal as? Bool, flag {
            return true
        }
        if let app = NSRunningApplication(processIdentifier: resolvedPid), app.isActive {
            return true
        }
    }
    return false
}

@discardableResult
func activateBundle(_ bundleId: String, waitMs: Int = 2000) -> NSRunningApplication? {
    guard let app = runningApp(for: bundleId) else { return nil }
    app.unhide()
    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetAttributeValue(axApp, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    var winsVal: CFTypeRef?
    if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winsVal) == .success,
       let wins = winsVal as? [AXUIElement], let firstWin = wins.first {
        AXUIElementPerformAction(firstWin, kAXRaiseAction as CFString)
    }
    app.activate(options: [.activateAllWindows])

    let totalWaitSec = Double(waitMs) / 1000.0
    let coopDeadline = Date().addingTimeInterval(min(totalWaitSec, 0.45))
    while Date() < coopDeadline {
        if isBundleFrontmost(bundleId, pid: app.processIdentifier) {
            return app
        }
        usleep(35_000)
    }

    if let appUrl = app.bundleURL ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) {
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = true
        cfg.addsToRecentItems = false
        let sem = DispatchSemaphore(value: 0)
        NSWorkspace.shared.openApplication(at: appUrl, configuration: cfg) { _, _ in
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 1.0)
    }

    let deadline = Date().addingTimeInterval(totalWaitSec)
    while Date() < deadline {
        if isBundleFrontmost(bundleId, pid: app.processIdentifier) {
            return app
        }
        usleep(40_000)
    }
    return isBundleFrontmost(bundleId, pid: app.processIdentifier) ? app : nil
}

func pointInAppWindows(_ pid: pid_t, _ pt: CGPoint) -> Bool {
    let wins = windowsForPid(pid)
    for w in wins {
        guard let x = w["x"] as? Int, let y = w["y"] as? Int,
              let width = w["w"] as? Int, let height = w["h"] as? Int else { continue }
        let rect = CGRect(x: x, y: y, width: width, height: height)
        if rect.contains(pt) { return true }
    }
    return false
}

func postMouseClick(_ pt: CGPoint) {
    let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left)
    let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)
    down?.post(tap: .cghidEventTap)
    usleep(45_000)
    up?.post(tap: .cghidEventTap)
}

func keyCodeForName(_ raw: String) -> CGKeyCode? {
    switch raw.lowercased() {
    case "a": return 0
    case "s": return 1
    case "d": return 2
    case "f": return 3
    case "h": return 4
    case "g": return 5
    case "z": return 6
    case "x": return 7
    case "c": return 8
    case "v": return 9
    case "b": return 11
    case "q": return 12
    case "w": return 13
    case "e": return 14
    case "r": return 15
    case "y": return 16
    case "t": return 17
    case "1": return 18
    case "2": return 19
    case "3": return 20
    case "4": return 21
    case "6": return 22
    case "5": return 23
    case "=": return 24
    case "9": return 25
    case "7": return 26
    case "-": return 27
    case "8": return 28
    case "0": return 29
    case "]": return 30
    case "o": return 31
    case "u": return 32
    case "[": return 33
    case "i": return 34
    case "p": return 35
    case "enter", "return": return 36
    case "l": return 37
    case "j": return 38
    case "k": return 40
    case ",": return 43
    case "/": return 44
    case "n": return 45
    case "m": return 46
    case ".": return 47
    case "tab": return 48
    case "space": return 49
    case "backspace", "delete": return 51
    case "escape", "esc": return 53
    case "left": return 123
    case "right": return 124
    case "down": return 125
    case "up": return 126
    case "*": return 67
    case "+": return 69
    case "clear": return 71
    default: return nil
    }
}

func postKey(_ code: CGKeyCode, flags: CGEventFlags = []) {
    let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true)
    let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false)
    down?.flags = flags
    up?.flags = flags
    down?.post(tap: .cghidEventTap)
    usleep(35_000)
    up?.post(tap: .cghidEventTap)
}

func runExecStep(_ bundleId: String, _ step: RpaStep) {
    switch step.op {
    case "launch":
        if let existing = runningApp(for: bundleId) {
            let wins = windowsForPid(existing.processIdentifier)
            emit(["ok": true, "op": "launch", "bundleId": bundleId, "pid": Int(existing.processIdentifier), "alreadyRunning": true, "windowsCount": wins.count])
            return
        }
        guard let appUrl = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) else {
            failOut("APP_NOT_FOUND", "Cannot locate installed app for \(bundleId)")
        }
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = true
        let sem = DispatchSemaphore(value: 0)
        var launchErr: Error?
        var launchedApp: NSRunningApplication?
        NSWorkspace.shared.openApplication(at: appUrl, configuration: cfg) { app, err in
            launchedApp = app
            launchErr = err
            sem.signal()
        }
        let timeoutSec = Double(min(max(step.timeoutMs ?? 6000, 1000), 15000)) / 1000.0
        _ = sem.wait(timeout: .now() + timeoutSec)
        if let launchErr {
            failOut("LAUNCH_FAILED", launchErr.localizedDescription)
        }
        let pollDeadline = Date().addingTimeInterval(min(timeoutSec, 5.0))
        while Date() < pollDeadline {
            if let live = launchedApp ?? runningApp(for: bundleId) {
                let wins = windowsForPid(live.processIdentifier)
                if !wins.isEmpty {
                    emit(["ok": true, "op": "launch", "bundleId": bundleId, "pid": Int(live.processIdentifier), "alreadyRunning": false, "windowsCount": wins.count])
                    return
                }
            }
            usleep(120_000)
        }
        if let live = launchedApp ?? runningApp(for: bundleId) {
            emit(["ok": true, "op": "launch", "bundleId": bundleId, "pid": Int(live.processIdentifier), "alreadyRunning": false, "windowsCount": windowsForPid(live.processIdentifier).count])
            return
        }
        failOut("LAUNCH_TIMEOUT", "App did not start within timeout: \(bundleId)")

    case "open_url":
        guard let rawUrl = step.url?.trimmingCharacters(in: .whitespacesAndNewlines),
              let url = URL(string: rawUrl), let scheme = url.scheme, !scheme.isEmpty else {
            failOut("INVALID_URL", "Invalid URL argument")
        }
        guard let meta = resolveBundleMeta(bundleId) else {
            failOut("APP_NOT_FOUND", "Bound app metadata unavailable: \(bundleId)")
        }
        let owned = meta.urlSchemes.contains { $0.caseInsensitiveCompare(scheme) == .orderedSame }
        guard owned else {
            failOut("SCHEME_NOT_OWNED_BY_APP", "URL scheme '\(scheme)' is not declared in \(bundleId) Info.plist")
        }
        let opened = NSWorkspace.shared.open(url)
        guard opened else {
            failOut("OPEN_URL_FAILED", "Failed to open URL via Workspace: \(scheme)://")
        }
        let w = min(max(step.waitMs ?? 600, 0), 5000)
        if w > 0 { usleep(UInt32(w) * 1000) }
        emit(["ok": true, "op": "open_url", "bundleId": bundleId, "scheme": scheme])

    case "activate":
        guard let app = activateBundle(bundleId, waitMs: min(max(step.timeoutMs ?? 1500, 300), 5000)) else {
            failOut("FOCUS_MISMATCH", "Could not activate bound app \(bundleId)")
        }
        emit(["ok": true, "op": "activate", "bundleId": bundleId, "pid": Int(app.processIdentifier)])

    case "ax_press":
        guard let app = activateBundle(bundleId) else {
            failOut("FOCUS_MISMATCH", "Bound app \(bundleId) is not frontmost or not running")
        }
        usleep(120_000)
        let nodes = collectAxNodes(app.processIdentifier, maxNodes: 220)
        let matches = nodes.filter { n in
            if let r = step.role, !r.isEmpty, n.role != r { return false }
            if let t = step.title, !t.isEmpty, n.title != t { return false }
            if let tc = step.titleContains, !tc.isEmpty, !n.title.localizedCaseInsensitiveContains(tc) { return false }
            if let dc = step.descContains, !dc.isEmpty, !n.desc.localizedCaseInsensitiveContains(dc) { return false }
            if let ic = step.identifierContains, !ic.isEmpty, !n.identifier.localizedCaseInsensitiveContains(ic) { return false }
            return true
        }
        let occ = max(0, step.occurrence ?? 0)
        guard occ < matches.count else {
            failOut("AX_TARGET_NOT_FOUND", "No AX element matched query in \(bundleId)")
        }
        let target = matches[occ]
        if step.clickCenter == true {
            guard target.w > 0, target.h > 0 else {
                failOut("AX_TARGET_NO_FRAME", "Matched AX element has empty frame")
            }
            let pt = CGPoint(x: target.cx, y: target.cy)
            guard isBundleFrontmost(bundleId, pid: app.processIdentifier),
                  pointInAppWindows(app.processIdentifier, pt) else {
                failOut("POINT_OUTSIDE_APP_WINDOW", "Target coordinate is not inside an active window of \(bundleId)")
            }
            postMouseClick(pt)
            emit(["ok": true, "op": "ax_press", "method": "center_click", "title": target.title, "identifier": target.identifier, "x": target.cx, "y": target.cy])
            return
        }
        let axErr = AXUIElementPerformAction(target.element, kAXPressAction as CFString)
        if axErr == .success {
            emit(["ok": true, "op": "ax_press", "method": "ax_press", "title": target.title, "identifier": target.identifier, "x": target.cx, "y": target.cy])
            return
        }
        if step.clickCenter != false && target.w > 0 && target.h > 0 {
            let pt = CGPoint(x: target.cx, y: target.cy)
            guard isBundleFrontmost(bundleId, pid: app.processIdentifier),
                  pointInAppWindows(app.processIdentifier, pt) else {
                failOut("AX_PRESS_FAILED", "AXPress failed (\(axErr.rawValue)) and point is outside \(bundleId) windows")
            }
            postMouseClick(pt)
            emit(["ok": true, "op": "ax_press", "method": "fallback_click", "title": target.title, "identifier": target.identifier, "x": target.cx, "y": target.cy])
            return
        }
        failOut("AX_PRESS_FAILED", "AXPress returned error \(axErr.rawValue)")

    case "ocr_click":
        guard let app = activateBundle(bundleId) else {
            failOut("FOCUS_MISMATCH", "Bound app \(bundleId) is not frontmost or not running")
        }
        usleep(160_000)
        let wins = windowsForPid(app.processIdentifier)
        let hits = runOcrOnWindows(wins, maxWindows: 3)
        let matches = hits.filter { h in
            if let eq = step.textEquals, !eq.isEmpty, h.text != eq { return false }
            if let sub = step.textContains, !sub.isEmpty, !h.text.localizedCaseInsensitiveContains(sub) { return false }
            return (step.textEquals?.isEmpty == false) || (step.textContains?.isEmpty == false)
        }
        let occ = max(0, step.occurrence ?? 0)
        guard occ < matches.count else {
            failOut("OCR_TEXT_NOT_FOUND", "No visible OCR text matched in \(bundleId)")
        }
        let target = matches[occ]
        let pt = CGPoint(x: target.cx, y: target.cy)
        guard isBundleFrontmost(bundleId, pid: app.processIdentifier),
              pointInAppWindows(app.processIdentifier, pt) else {
            failOut("POINT_OUTSIDE_APP_WINDOW", "Matched OCR coordinate is not inside \(bundleId) windows")
        }
        postMouseClick(pt)
        emit(["ok": true, "op": "ocr_click", "matchedText": target.text, "x": target.cx, "y": target.cy])

    case "type_text":
        guard let txt = step.text else {
            failOut("INVALID_STEP", "type_text requires text")
        }
        guard let app = activateBundle(bundleId) else {
            failOut("FOCUS_MISMATCH", "Bound app \(bundleId) failed focus verification before typing")
        }
        usleep(100_000)
        guard isBundleFrontmost(bundleId, pid: app.processIdentifier) else {
            failOut("FOCUS_MISMATCH", "Frontmost app changed before typing into \(bundleId)")
        }
        let pb = NSPasteboard.general
        let savedItems: [[(NSPasteboard.PasteboardType, Data)]] = (pb.pasteboardItems ?? []).map { item in
            item.types.compactMap { t in item.data(forType: t).map { (t, $0) } }
        }
        pb.clearContents()
        pb.setString(txt, forType: .string)
        if step.replaceAll == true {
            postKey(0, flags: .maskCommand) // Cmd+A
            usleep(60_000)
        }
        postKey(9, flags: .maskCommand) // Cmd+V
        usleep(180_000)
        if !savedItems.isEmpty {
            pb.clearContents()
            let restored = savedItems.compactMap { pairs -> NSPasteboardItem? in
                guard !pairs.isEmpty else { return nil }
                let item = NSPasteboardItem()
                for (t, d) in pairs { item.setData(d, forType: t) }
                return item
            }
            if !restored.isEmpty { pb.writeObjects(restored) }
        }
        emit(["ok": true, "op": "type_text", "chars": txt.count])

    case "key_shortcut":
        guard let keyName = step.key, let code = keyCodeForName(keyName) else {
            failOut("INVALID_KEY", "Unsupported key name: \(step.key ?? "")")
        }
        var flags: CGEventFlags = []
        let mods = (step.modifiers ?? []).map { $0.lowercased() }
        for m in mods {
            switch m {
            case "cmd", "command": flags.insert(.maskCommand)
            case "shift": flags.insert(.maskShift)
            case "alt", "option": flags.insert(.maskAlternate)
            case "ctrl", "control": flags.insert(.maskControl)
            default: failOut("INVALID_MODIFIER", "Unsupported modifier: \(m)")
            }
        }
        if flags.contains(.maskCommand) && keyName.lowercased() == "q" && step.allowQuit != true {
            failOut("QUIT_BLOCKED", "Command+Q is blocked unless allowQuit=true")
        }
        guard let app = activateBundle(bundleId),
              isBundleFrontmost(bundleId, pid: app.processIdentifier) else {
            failOut("FOCUS_MISMATCH", "Bound app \(bundleId) is not frontmost before key shortcut")
        }
        usleep(80_000)
        postKey(code, flags: flags)
        emit(["ok": true, "op": "key_shortcut", "key": keyName, "modifiers": mods])

    default:
        failOut("UNKNOWN_STEP_OP", "Unsupported step operation: \(step.op)")
    }
}

@main
struct AppRpaHelperMain {
    static func main() {
        guard #available(macOS 15.0, *) else {
            failOut("UNSUPPORTED_OS", "macOS 15.0 or newer required")
        }
        guard CommandLine.arguments.count == 2, CommandLine.arguments[1].utf8.count <= 32768 else {
            failOut("INVALID_ARGS", "Expected single JSON argument <= 32768 bytes")
        }
        do {
            let req = try JSONDecoder().decode(RpaRequest.self, from: Data(CommandLine.arguments[1].utf8))
            switch req.mode {
            case "list_apps":
                runListApps()
            case "inspect":
                guard let bid = req.bundleId?.trimmingCharacters(in: .whitespacesAndNewlines), !bid.isEmpty else {
                    failOut("INVALID_ARGS", "inspect requires bundleId")
                }
                runInspect(bid)
            case "exec_step":
                guard let bid = req.bundleId?.trimmingCharacters(in: .whitespacesAndNewlines), !bid.isEmpty, let step = req.step else {
                    failOut("INVALID_ARGS", "exec_step requires bundleId and step")
                }
                runExecStep(bid, step)
            default:
                failOut("INVALID_MODE", "Unknown mode: \(req.mode)")
            }
            Darwin._exit(0)
        } catch {
            failOut("INVALID_JSON", error.localizedDescription)
        }
    }
}
