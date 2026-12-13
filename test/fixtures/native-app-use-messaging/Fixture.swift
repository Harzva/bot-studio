// Controlled AppKit fixture only. No driver, helper, oracle-reading, network or control server.
import AppKit
import ApplicationServices
import Darwin

private let markedAttribute = NSAccessibility.Attribute(rawValue: FixtureMarkedRangeAttribute())
private let sheetsAttribute = NSAccessibility.Attribute(rawValue: "AXSheets")

struct Options {
    let scenario: String
    let resultDirectory: URL
    init() throws {
        let arguments = Array(CommandLine.arguments.dropFirst())
        guard arguments.count == 4, arguments[0] == "--scenario", ["empty", "draft", "ime"].contains(arguments[1]),
              arguments[2] == "--result-dir", arguments[3].hasPrefix("/") else { throw FixtureError.usage }
        let url = URL(fileURLWithPath: arguments[3], isDirectory: true).standardizedFileURL
        let values = try url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        guard values.isDirectory == true, values.isSymbolicLink != true,
              (attributes[.ownerAccountID] as? NSNumber)?.uint32Value == getuid(),
              try FileManager.default.contentsOfDirectory(atPath: url.path).isEmpty,
              url.resolvingSymlinksInPath().path == url.path else { throw FixtureError.resultDirectory }
        scenario = arguments[1]; resultDirectory = url
    }
}
enum FixtureError: Error { case usage, resultDirectory, oracleCreation }

@MainActor final class Oracle {
    private let handle: FileHandle
    private var sequence = 0
    private var failed = false
    init(directory: URL) throws {
        let url = directory.appendingPathComponent("oracle.jsonl")
        let fd = Darwin.open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, S_IRUSR | S_IWUSR)
        guard fd >= 0 else { throw FixtureError.oracleCreation }
        handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    }
    func record(_ event: String, composer: ComposerView?, details: [String: Any] = [:]) {
        guard !failed else { return }
        sequence += 1
        var value: [String: Any] = ["schema": 1, "sequence": sequence, "event": event, "fixtureOnly": true,
            "pid": ProcessInfo.processInfo.processIdentifier, "details": details]
        if let composer {
            let range = composer.markedRange()
            value["actualTextInputState"] = ["text": composer.string, "hasMarkedText": composer.hasMarkedText(),
                "markedRange": ["location": String(range.location), "length": String(range.length)],
                "selectedRange": ["location": String(composer.selectedRange().location), "length": String(composer.selectedRange().length)],
                "isFirstResponder": composer.window?.firstResponder === composer]
        }
        do {
            var data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes])
            data.append(0x0A); try handle.write(contentsOf: data); try handle.synchronize()
        } catch { failed = true; fputs("Fixture oracle write failed\n", stderr); NSApp.terminate(nil) }
    }
    func finish(_ composer: ComposerView?) { record("normal_exit", composer: composer); try? handle.synchronize(); try? handle.close() }
}

@MainActor private func screenFrame(_ view: NSView) -> NSRect {
    guard let window = view.window else { return .zero }
    return window.convertToScreen(view.convert(view.bounds, to: nil))
}
@MainActor private func visiblyContained(_ view: NSView) -> Bool {
    guard let window = view.window, window.isVisible, !window.isMiniaturized, !view.isHiddenOrHasHiddenAncestor,
          view.bounds.width > 0, view.bounds.height > 0 else { return false }
    let visible = view.visibleRect
    // A partially clipped child does not receive whole-node visibility evidence.
    return visible.contains(view.bounds)
}
@MainActor private func visibleChildren(_ view: NSView) -> [Any] {
    view.subviews.filter { $0.isAccessibilityElement() && visiblyContained($0) }
}

@MainActor class EvidenceView: NSView {
    let axIdentifier: String
    let axRole: NSAccessibility.Role
    var value: String?
    var fillColor = NSColor(calibratedWhite: 0.96, alpha: 1)
    init(_ identifier: String, role: NSAccessibility.Role, frame: NSRect, value: String? = nil) {
        axIdentifier = identifier; axRole = role; self.value = value
        super.init(frame: frame)
    }
    required init?(coder: NSCoder) { fatalError("Fixture does not decode archives") }
    override var isFlipped: Bool { true }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { axRole }
    override func accessibilityIdentifier() -> String { axIdentifier }
    override func accessibilityValue() -> Any? { value }
    override func accessibilityFrame() -> NSRect { screenFrame(self) }
    override func accessibilityParent() -> Any? { superview is FixtureContent ? window : superview }
    override func accessibilityChildren() -> [Any]? { subviews.filter { $0.isAccessibilityElement() } }
    override func accessibilityVisibleChildren() -> [Any]? { visibleChildren(self) }
    override func accessibilityAttributeNames() -> [NSAccessibility.Attribute] {
        var names = super.accessibilityAttributeNames()
        if !names.contains(sheetsAttribute) { names.append(sheetsAttribute) }
        return names
    }
    override func accessibilityAttributeValue(_ attribute: NSAccessibility.Attribute) -> Any? {
        if attribute == sheetsAttribute { return [] as [Any] } // Non-window views own no sheets.
        return super.accessibilityAttributeValue(attribute)
    }
    override func draw(_ dirtyRect: NSRect) { fillColor.setFill(); bounds.fill() }
}

@MainActor final class LabelView: EvidenceView {
    let labelText: String
    static let font = NSFont.systemFont(ofSize: 20)
    static var textAttributes: [NSAttributedString.Key: Any] { [.font: font, .foregroundColor: NSColor.black] }
    init(_ identifier: String, text: String, frame: NSRect) {
        labelText = text
        super.init(identifier, role: .staticText, frame: frame, value: text)
        fillColor = .clear
    }
    required init?(coder: NSCoder) { fatalError("Fixture does not decode archives") }
    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        (labelText as NSString).draw(with: bounds, options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: Self.textAttributes)
    }
    func fitsCompletely() -> Bool {
        let measured = (labelText as NSString).boundingRect(with: NSSize(width: bounds.width, height: .greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: Self.textAttributes)
        return ceil(measured.height) <= bounds.height
    }
}
@MainActor final class FixtureContent: NSView {
    override var isFlipped: Bool { true }
    override func isAccessibilityElement() -> Bool { false }
    override func draw(_ dirtyRect: NSRect) { NSColor.white.setFill(); bounds.fill() }
}

@MainActor final class FixtureWindow: NSWindow {
    override func accessibilityIdentifier() -> String { "root" }
    override func accessibilityRole() -> NSAccessibility.Role? { .window }
    override func accessibilityChildren() -> [Any]? { contentView?.subviews.filter { $0.isAccessibilityElement() } ?? [] }
    override func accessibilityVisibleChildren() -> [Any]? { contentView.map(visibleChildren) ?? [] }
    override func accessibilityAttributeNames() -> [NSAccessibility.Attribute] {
        var names = super.accessibilityAttributeNames()
        if !names.contains(sheetsAttribute) { names.append(sheetsAttribute) }
        return names
    }
    override func accessibilityAttributeValue(_ attribute: NSAccessibility.Attribute) -> Any? {
        if attribute == sheetsAttribute {
            guard Thread.isMainThread else { return nil }
            return MainActor.assumeIsolated { sheets }
        }
        return super.accessibilityAttributeValue(attribute)
    }
}

@MainActor final class ComposerView: NSTextView {
    weak var oracle: Oracle?
    var submit: ((String) -> Bool)?
    override func accessibilityIdentifier() -> String { "composer" }
    override func accessibilityRole() -> NSAccessibility.Role? { .textArea }
    override func accessibilityChildren() -> [Any]? { [] }
    override func accessibilityVisibleChildren() -> [Any]? { [] }
    override func accessibilityParent() -> Any? { window }
    override func accessibilityFrame() -> NSRect { screenFrame(self) }
    override func accessibilityAttributeNames() -> [NSAccessibility.Attribute] {
        var names = super.accessibilityAttributeNames()
        for name in [markedAttribute, sheetsAttribute] where !names.contains(name) { names.append(name) }
        return names
    }
    // Fixture-only compatibility surface for this SDK's public marked-range
    // attribute (no corresponding modern NSAccessibility protocol property).
    // Its actual cross-process AX export is a future runtime acceptance gate.
    override func accessibilityAttributeValue(_ attribute: NSAccessibility.Attribute) -> Any? {
        if attribute == markedAttribute {
            guard Thread.isMainThread else { return nil }
            let actual: NSRange = MainActor.assumeIsolated {
                hasMarkedText() ? markedRange() : NSRange(location: 0, length: 0)
            }
            return NSValue(range: actual)
        }
        if attribute == sheetsAttribute { return [] as [Any] }
        return super.accessibilityAttributeValue(attribute)
    }
    override func didChangeText() { super.didChangeText(); oracle?.record("did_change_text", composer: self) }
    override func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
        oracle?.record("set_marked_text", composer: self)
    }
    override func unmarkText() { super.unmarkText(); oracle?.record("unmark_text", composer: self) }
    override func doCommand(by selector: Selector) {
        if selector == #selector(NSResponder.insertNewline(_:)) {
            oracle?.record("enter_received", composer: self)
            guard !hasMarkedText() else { oracle?.record("enter_refused_composition", composer: self); return }
            guard !string.isEmpty else { oracle?.record("enter_refused_empty", composer: self); return }
            guard submit?(string) == true else { oracle?.record("enter_refused_capacity_or_layout", composer: self); return }
            string = ""; setSelectedRange(NSRange(location: 0, length: 0)); didChangeText()
            oracle?.record("enter_committed_to_visible_bubble", composer: self)
            return
        }
        super.doCommand(by: selector)
    }
}

@MainActor final class FixtureApplication: NSObject, NSApplicationDelegate, NSWindowDelegate {
    let options: Options
    let oracle: Oracle
    private var fixtureWindow: FixtureWindow!
    private var composer: ComposerView!
    private var messages: EvidenceView!
    private var bubbleViews: [EvidenceView] = [] // Retain identity for the process lifetime.
    private var submitted = false
    init(options: Options) throws { self.options = options; oracle = try Oracle(directory: options.resultDirectory); super.init() }
    func applicationDidFinishLaunching(_ notification: Notification) {
        let content = FixtureContent(frame: NSRect(x: 0, y: 0, width: 820, height: 680))
        fixtureWindow = FixtureWindow(contentRect: content.frame, styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        fixtureWindow.title = "Controlled semantic messaging fixture v16"
        fixtureWindow.contentView = content; fixtureWindow.delegate = self; fixtureWindow.isReleasedWhenClosed = false
        fixtureWindow.isOpaque = true; fixtureWindow.backgroundColor = .white; fixtureWindow.appearance = NSAppearance(named: .aqua)
        let account = EvidenceView("account-region", role: .toolbar, frame: NSRect(x: 20, y: 20, width: 780, height: 54))
        account.addSubview(LabelView("account", text: "fixture-alice", frame: NSRect(x: 16, y: 15, width: 748, height: 28)))
        content.addSubview(account)
        let conversation = EvidenceView("conversation-region", role: .toolbar, frame: NSRect(x: 20, y: 88, width: 780, height: 54), value: "private")
        conversation.addSubview(LabelView("conversation", text: "fixture-bob", frame: NSRect(x: 16, y: 15, width: 748, height: 28)))
        content.addSubview(conversation)
        messages = EvidenceView("messages", role: .group, frame: NSRect(x: 20, y: 158, width: 780, height: 330))
        messages.fillColor = .white; content.addSubview(messages)
        _ = addBubble("Fixture message one", identifier: "bubble:initial-1")
        _ = addBubble("Fixture message two", identifier: "bubble:initial-2")
        composer = ComposerView(frame: NSRect(x: 20, y: 510, width: 780, height: 145))
        composer.oracle = oracle; composer.isRichText = false; composer.isEditable = true; composer.isSelectable = true
        composer.font = LabelView.font; composer.textColor = .black; composer.backgroundColor = NSColor(calibratedWhite: 0.94, alpha: 1)
        composer.textContainerInset = NSSize(width: 12, height: 12); composer.isVerticallyResizable = false; composer.isHorizontallyResizable = false
        composer.textContainer?.widthTracksTextView = true; composer.textContainer?.heightTracksTextView = true
        composer.isAutomaticQuoteSubstitutionEnabled = false; composer.isAutomaticDashSubstitutionEnabled = false
        composer.isAutomaticTextReplacementEnabled = false; composer.isContinuousSpellCheckingEnabled = false
        composer.submit = { [weak self] text in
            guard let self, !self.submitted, self.addBubble(text, identifier: "bubble:submitted-1") else { return false }
            self.submitted = true; return true
        }
        content.addSubview(composer)
        if options.scenario == "draft" { composer.string = "Unsent fixture draft" }
        fixtureWindow.center(); fixtureWindow.makeKeyAndOrderFront(nil); fixtureWindow.makeFirstResponder(composer)
        if options.scenario == "ime" { composer.setMarkedText("组词", selectedRange: NSRange(location: 2, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0)) }
        oracle.record("ready", composer: composer, details: ["scenario": options.scenario, "initialBubbleCount": 2, "profileId": "native-appkit-messaging-fixture-v16"])
    }
    private func addBubble(_ text: String, identifier: String) -> Bool {
        guard bubbleViews.count < 3 else { return false }
        let bubble = EvidenceView(identifier, role: .group, frame: NSRect(x: 8, y: 8 + bubbleViews.count * 106, width: 764, height: 96))
        let label = LabelView(identifier + "-text", text: text, frame: NSRect(x: 12, y: 12, width: 624, height: 72))
        guard label.fitsCompletely() else { return false }
        let ownership = LabelView(identifier + "-ownership", text: "outgoing", frame: NSRect(x: 650, y: 36, width: 104, height: 28))
        bubble.addSubview(label); bubble.addSubview(ownership); messages.addSubview(bubble); bubbleViews.append(bubble)
        NSAccessibility.post(element: messages as Any, notification: .layoutChanged)
        return true
    }
    func windowWillClose(_ notification: Notification) { NSApp.terminate(nil) }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) { oracle.finish(composer) }
}

@main struct Main {
    @MainActor static func main() {
        do {
            let options = try Options()
            let app = NSApplication.shared
            let delegate = try FixtureApplication(options: options)
            app.setActivationPolicy(.regular); app.delegate = delegate
            let menu = NSMenu(); let appMenu = NSMenu(); let entry = NSMenuItem(); entry.submenu = appMenu; menu.addItem(entry)
            appMenu.addItem(withTitle: "Quit Native Messaging Fixture", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
            app.mainMenu = menu
            withExtendedLifetime(delegate) { app.run() }
        } catch {
            fputs("Usage: NativeMessagingFixture --scenario empty|draft|ime --result-dir EXISTING_EMPTY_OWNED_ABSOLUTE_DIRECTORY\n", stderr)
            exit(64)
        }
    }
}
