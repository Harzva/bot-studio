import Foundation
import CoreGraphics
import Testing
@testable import CuaNative

private let passiveOwner = ProcessIdentity(pid: 42, startedSeconds: 123, startedMicroseconds: 456)
private let passiveBounds = WindowBounds(x: 100, y: 100, width: 600, height: 400)
private let passiveAuth = String(repeating: "a", count: 64)
private func passiveRow(_ id: UInt32 = 7, pid: Int32 = 42, bounds: WindowBounds = passiveBounds, layer: Int = 0,
                        alpha: Double = 1, onScreen: Bool = true) -> PassiveWindowRow {
    PassiveWindowRow(windowID: id, pid: pid, bounds: bounds, layer: layer, alpha: alpha, isOnScreen: onScreen)
}
private func passiveObservation(front: Int32? = 42, bounds: WindowBounds = passiveBounds, onScreen: Bool = true,
    onSpace: Bool? = true, spaceID: UInt64? = 4, spaceType: Int? = 0, rows: [PassiveWindowRow]? = nil,
    authorization: String = passiveAuth, displayBounds: [WindowBounds] = [WindowBounds(x: 0, y: 0, width: 1920, height: 1080)]) -> PassiveWindowObservation {
    PassiveWindowObservation(frontPID: front, rows: rows ?? [passiveRow(bounds: bounds)],
        window: WindowInfo(windowID: 7, pid: 42, appName: "Fixture", title: "Fixture", bounds: bounds,
            isOnScreen: onScreen, onCurrentSpace: onSpace), currentSpaceID: spaceID, currentSpaceType: spaceType,
        displayBounds: displayBounds, authorizationID: authorization)
}
private func passiveRequest(_ fields: String = "") throws -> RequestParameters {
    try RequestParameters(NativeRequest(data: Data("{\"id\":\"read\",\"method\":\"passiveScreenshot\",\"params\":{\"appHandle\":\"fixture\",\"windowId\":7,\"includeOCR\":true,\"observationNonce\":\"host-run:nonce-1\"\(fields)}}".utf8)))
}

private final class PassiveFixture: @unchecked Sendable {
    private let lock = NSLock()
    private var observations: [PassiveWindowObservation]
    private var reads = 0
    private var boundaries: [NativeOperationBoundary: Int] = [:]
    private var owner = passiveOwner
    private var locked: Bool? = false
    private var permission = true
    private var axChecks = 0
    private var events: [String] = []
    private var clockMilliseconds: Double = 100
    private var afterObservation: (@Sendable () -> Void)?
    init(_ observations: [PassiveWindowObservation] = [passiveObservation(), passiveObservation()]) { self.observations = observations }
    var counts: [NativeOperationBoundary: Int] { lock.withLock { boundaries } }
    var readCount: Int { lock.withLock { reads } }
    var accessibilityChecks: Int { lock.withLock { axChecks } }
    var eventLog: [String] { lock.withLock { events } }
    var currentClock: Double { lock.withLock { clockMilliseconds } }
    func onObservation(_ hook: @escaping @Sendable () -> Void) { lock.withLock { afterObservation = hook } }
    func audit(_ event: NativeOperationBoundary) { lock.withLock { boundaries[event, default: 0] += 1 } }
    func accessibilityTrusted() -> Bool { lock.withLock { axChecks += 1 }; return true }
    func changeOwner() { lock.withLock { owner = ProcessIdentity(pid: 42, startedSeconds: 124, startedMicroseconds: 0) } }
    func denyScreenPermission() { lock.withLock { permission = false } }
    func lockSession() { lock.withLock { locked = true } }
    var environment: PassiveCaptureEnvironment {
        PassiveCaptureEnvironment(sessionLocked: { self.lock.withLock { self.events.append("session"); return self.locked } },
            requireScreenRecording: {
                guard self.lock.withLock({ self.events.append("permission"); return self.permission }) else { throw NativeFailure(code: "PERMISSION_DENIED", message: "fixture denied") }
            }, verifyOwner: { expected in
                guard self.lock.withLock({ self.events.append("verify"); return self.owner }) == expected else { throw NativeFailure(code: "STALE_APP", message: "fixture process replaced") }
            }, observe: { _, _ in
                let observation = self.lock.withLock {
                    self.events.append("observe")
                    let index = min(self.reads, self.observations.count - 1)
                    self.reads += 1
                    self.clockMilliseconds += 1000 // Prove the returned entry sample is not resampled after metadata work.
                    return (self.observations[index], self.afterObservation)
                }
                observation.1?()
                return observation.0
            }, continuousClock: {
                self.lock.withLock {
                    self.events.append("clock")
                    return .object(["source": .string("mach_continuous_time"), "includesSleep": .bool(true),
                        "continuousMilliseconds": .number(self.clockMilliseconds),
                        "bootId": .string("00000000-0000-0000-0000-000000000001"), "sessionId": .string("fixture-native-session")])
                }
            })
    }
    func worker(_ cancellation: CancellationLatch = CancellationLatch()) -> AXWorker {
        AXWorker(cancellation: cancellation, axTimeout: 1, textEventInterval: 0, passiveEnvironment: environment,
            accessibilityTrusted: accessibilityTrusted, audit: audit, initialTargets: ["fixture": passiveOwner],
            initialInputObservations: [NativeInputObservationSeed(appHandle: "fixture", windowID: 7, snapshotID: "active-original-snapshot", bounds: passiveBounds)])
    }
}

private func readinessRequest(nonce: String = "host-run:nonce-1") throws -> RequestParameters {
    let value: JSONValue = .object(["id": .string("probe"), "method": .string("passiveReadiness"),
        "params": .object(["appHandle": .string("fixture"), "windowId": .number(7), "observationNonce": .string(nonce)])])
    return try RequestParameters(NativeRequest(data: JSONEncoder().encode(value)))
}

@Test func passiveReadinessIsMetadataOnlyAndSamplesClockBeforeAllTargetWork() async throws {
    let overlap = passiveRow(8, pid: 77, bounds: WindowBounds(x: 110, y: 110, width: 20, height: 20), layer: 99)
    let cases = [(passiveObservation(), "READY"), (passiveObservation(front: 99), "FOREGROUND_REQUIRED"),
                 (passiveObservation(rows: [overlap, passiveRow()]), "OCCLUDED")]
    for (observation, reason) in cases {
        let fixture = PassiveFixture([observation])
        let worker = fixture.worker()
        let before = await worker.inputStateSummary()
        let outcome = try await worker.execute("passiveReadiness", params: readinessRequest(), catalog: ApplicationCatalogSnapshot(applications: [], frontPID: nil))
        // The actual worker outcome consumed by RequestCoordinator is .result, never its capture/OCR/foreground dispatch branch.
        guard case .result(let value) = outcome else { Issue.record("Readiness attempted a non-metadata operation"); continue }
        #expect(Set(try #require(value.object).keys) == ["kind", "mode", "inputEligible", "ready", "reason", "observationNonce", "target", "clock"])
        #expect(value["kind"] == .string("passive-readiness") && value["mode"] == .string("passive"))
        #expect(value["inputEligible"] == .bool(false) && value["ready"] == .bool(reason == "READY"))
        #expect(value["reason"] == .string(reason) && value["observationNonce"] == .string("host-run:nonce-1"))
        #expect(value["target"]["windowId"] == .number(7) && value["target"]["pid"] == .number(42))
        #expect(value["target"]["processBirth"] == .object(["seconds": .string("123"), "microseconds": .string("456")]))
        #expect(value["target"]["authorizationId"] == .string(passiveAuth))
        #expect(value["clock"]["source"] == .string("mach_continuous_time") && value["clock"]["includesSleep"] == .bool(true))
        #expect(value["clock"]["continuousMilliseconds"] == .number(100) && fixture.currentClock == 1100)
        #expect(value["clock"]["bootId"] == .string("00000000-0000-0000-0000-000000000001"))
        #expect(value["clock"]["sessionId"] == .string("fixture-native-session"))
        #expect(fixture.eventLog == ["clock", "session", "permission", "verify", "observe", "verify", "session", "permission"])
        #expect(fixture.counts.isEmpty && fixture.accessibilityChecks == 0)
        #expect(await worker.inputStateSummary() == before)
        await worker.shutdown()
    }
}

@Test func passiveReadinessDoesNotHideTerminalMetadataFailuresBehindWrongForeground() async throws {
    let invalids: [(PassiveWindowObservation, String)] = [
        (passiveObservation(front: 99, onSpace: false), "WINDOW_NOT_VISIBLE"),
        (passiveObservation(front: 99, spaceID: 0), "WINDOW_NOT_VISIBLE"),
        (passiveObservation(front: 99, spaceType: 4), "UNSUPPORTED"),
        (passiveObservation(front: 99, spaceType: nil), "UNSUPPORTED"),
        (passiveObservation(front: 99, rows: [passiveRow(pid: 43)]), "WINDOW_UNAVAILABLE"),
        (passiveObservation(front: 99, rows: [passiveRow(alpha: .nan)]), "VISIBILITY_UNKNOWN"),
        (passiveObservation(front: 99, authorization: "unknown"), "WINDOW_UNAVAILABLE"),
        (passiveObservation(front: nil), "VISIBILITY_UNKNOWN")]
    for (observation, code) in invalids {
        let fixture = PassiveFixture([observation])
        let worker = fixture.worker()
        let before = await worker.inputStateSummary()
        do {
            _ = try await worker.execute("passiveReadiness", params: readinessRequest(), catalog: ApplicationCatalogSnapshot(applications: [], frontPID: nil))
            Issue.record("Terminal metadata fault became a foreground wait")
        } catch let error as NativeFailure { #expect(error.code == code) }
        #expect(fixture.eventLog.contains("observe") && fixture.eventLog.filter { $0 == "verify" }.count == 2)
        #expect(fixture.counts.isEmpty && fixture.accessibilityChecks == 0)
        #expect(await worker.inputStateSummary() == before)
        await worker.shutdown()
    }
}

@Test func passiveReadinessRechecksProcessPermissionAndSessionAfterMetadataEvenWhileBackground() async throws {
    for fault in ["process", "permission", "lock", "cancel"] {
        let fixture = PassiveFixture([passiveObservation(front: 99)])
        let cancellation = CancellationLatch()
        if fault == "process" { fixture.onObservation { fixture.changeOwner() } }
        if fault == "permission" { fixture.onObservation { fixture.denyScreenPermission() } }
        if fault == "lock" { fixture.onObservation { fixture.lockSession() } }
        if fault == "cancel" { fixture.onObservation { cancellation.cancel() } }
        let worker = fixture.worker(cancellation)
        let before = await worker.inputStateSummary()
        do {
            _ = try await worker.execute("passiveReadiness", params: readinessRequest(), catalog: ApplicationCatalogSnapshot(applications: [], frontPID: nil))
            Issue.record("Revoked metadata probe returned a waiting receipt")
        } catch let error as NativeFailure {
            let expected = ["process": "STALE_APP", "permission": "PERMISSION_DENIED", "lock": "SESSION_LOCKED", "cancel": "NATIVE_CANCELLED"]
            #expect(error.code == expected[fault])
        }
        #expect(fixture.counts.isEmpty && fixture.accessibilityChecks == 0)
        #expect(await worker.inputStateSummary() == before)
        await worker.shutdown()
    }
}

@Test func passiveReadinessCorrelatesButDoesNotOwnOrConsumeCaptureApproval() async throws {
    let fixture = PassiveFixture()
    let worker = fixture.worker()
    for _ in 0..<2 {
        guard case .result(let result) = try await worker.execute("passiveReadiness", params: readinessRequest(), catalog: ApplicationCatalogSnapshot(applications: [], frontPID: nil)) else {
            Issue.record("Readiness created desktop work"); return
        }
        #expect(result["reason"] == .string("READY") && result["passiveObservationId"] == .null)
    }
    // Native correlation is deliberately not a duplicate approval store. The trusted host authorizes this one capture attempt.
    guard case .capture(let target) = try await worker.execute("passiveScreenshot", params: passiveRequest(), catalog: ApplicationCatalogSnapshot(applications: [], frontPID: nil)) else {
        Issue.record("Readiness consumed the host's capture nonce"); return
    }
    #expect(target.observationNonce == "host-run:nonce-1" && target.snapshotID == nil)
    #expect(fixture.counts.isEmpty)
    await worker.shutdown()
}

@Test func passiveReadinessProtocolRejectsExtraParametersAndMalformedNonce() async throws {
    #expect(!NativeProtocol.modelMethods.contains("passiveReadiness"))
    for name in ["includeOCR", "snapshotId", "passiveObservationId", "pid", "x"] {
        let source = "{\"id\":\"probe\",\"method\":\"passiveReadiness\",\"params\":{\"appHandle\":\"fixture\",\"windowId\":7,\"observationNonce\":\"nonce\",\"\(name)\":true}}"
        #expect(throws: NativeFailure.self) { _ = try RequestParameters(NativeRequest(data: Data(source.utf8))) }
    }
    for nonce in ["", "body text", String(repeating: "a", count: 129)] {
        let fixture = PassiveFixture()
        let worker = fixture.worker()
        do {
            _ = try await worker.execute("passiveReadiness", params: readinessRequest(nonce: nonce), catalog: ApplicationCatalogSnapshot(applications: [], frontPID: nil))
            Issue.record("Malformed readiness correlation token accepted")
        } catch let error as NativeFailure { #expect(error.code == "INVALID_ARGUMENT") }
        #expect(fixture.readCount == 0 && fixture.counts.isEmpty)
        await worker.shutdown()
    }
}

@Test(.timeLimit(.minutes(1))) func passiveCaptureUsesNoTargetAXInputForegroundOrActiveStateEvenWithAXPermissionEnabled() async throws {
    let fixture = PassiveFixture()
    let worker = fixture.worker()
    let before = await worker.inputStateSummary()
    let outcome = try await worker.execute("passiveScreenshot", params: passiveRequest(), catalog: ApplicationCatalogSnapshot(applications: [], frontPID: nil))
    guard case .capture(let target) = outcome else { Issue.record("Passive operation did not use the shared capture body"); return }
    #expect(target.passive != nil && target.snapshotID == nil && target.includeOCR)
    let png = try syntheticOCRPNG()
    let capture = WindowCapture { _, _, _, _, finish in finish(.success(png)) }
    let image = try await capture.capture(target, cancellation: CancellationLatch(), timeoutSeconds: 5)
    let ocr = try await WindowOCR().recognize(image, cancellation: CancellationLatch())
    let result = try await worker.finishCapture(target, image: image, ocr: ocr)
    #expect(result["mode"] == .string("passive"))
    #expect(result["inputEligible"] == .bool(false))
    #expect(result["passiveObservationId"] == .string("passive:host-run:nonce-1"))
    #expect(result["snapshotId"] == .null && result["tree"] == .null && result["ocr"]["snapshotId"] == .null)
    #expect(result["imageSha256"] == result["ocr"]["imageSha256"])
    #expect(result["provenance"]["authorizationId"] == .string(passiveAuth))
    #expect(result["provenance"]["processBirth"]["seconds"] == .string("123"))
    #expect(result["provenance"]["visibility"] == .string("frontmost-unoccluded-window"))
    #expect(ISO8601DateFormatter().date(from: try #require(result["capturedAt"].string)) != nil)
    #expect(await worker.inputStateSummary() == before)
    #expect(fixture.counts.isEmpty) // targetAX/input/foreground/inputStateWrite all remain zero.
    #expect(fixture.accessibilityChecks == 0) // The injected global AX permission would return true if consulted.
    #expect(fixture.readCount == 2)
    await worker.shutdown()
}

@Test func passiveVisibilityFailsClosedForFocusMinimizationSpacesOffscreenAndOcclusion() throws {
    let overlap = passiveRow(8, pid: 77, bounds: WindowBounds(x: 150, y: 120, width: 40, height: 30), layer: 99, alpha: 0.1)
    let invalids: [(PassiveWindowObservation, String)] = [
        (passiveObservation(front: nil), "FOREGROUND_REQUIRED"), (passiveObservation(front: 99), "FOREGROUND_REQUIRED"),
        (passiveObservation(onScreen: false), "WINDOW_NOT_VISIBLE"), (passiveObservation(onSpace: nil), "WINDOW_NOT_VISIBLE"),
        (passiveObservation(onSpace: false), "WINDOW_NOT_VISIBLE"), (passiveObservation(spaceID: nil), "WINDOW_NOT_VISIBLE"),
        (passiveObservation(spaceType: 4), "UNSUPPORTED"), (passiveObservation(spaceType: nil), "UNSUPPORTED"),
        (passiveObservation(bounds: WindowBounds(x: -100, y: 100, width: 600, height: 400)), "WINDOW_NOT_VISIBLE"),
        (passiveObservation(displayBounds: []), "WINDOW_NOT_VISIBLE"), (passiveObservation(rows: [overlap, passiveRow()]), "OCCLUDED"),
        (passiveObservation(rows: [passiveRow(), passiveRow()]), "WINDOW_UNAVAILABLE"),
        (passiveObservation(rows: [passiveRow(pid: 43)]), "WINDOW_UNAVAILABLE"),
        (passiveObservation(rows: [passiveRow(alpha: .nan)]), "VISIBILITY_UNKNOWN"),
        (passiveObservation(authorization: "unknown"), "WINDOW_UNAVAILABLE")]
    for (value, code) in invalids {
        do { try PassiveVisibility.validate(value, owner: passiveOwner, windowID: 7); Issue.record("Unsafe passive visibility accepted") }
        catch let failure as NativeFailure { #expect(failure.code == code) }
    }
    // Nonintersecting upper windows and lower intersecting windows do not reveal occluded target text.
    let upper = passiveRow(8, pid: 77, bounds: WindowBounds(x: 0, y: 0, width: 1920, height: 24), layer: 24)
    try PassiveVisibility.validate(passiveObservation(rows: [upper, passiveRow(), overlap]), owner: passiveOwner, windowID: 7)
}

@Test func passivePostflightRejectsWindowCollectionGeometrySpaceAndAuthorizationDrift() throws {
    let before = passiveObservation()
    let mutations = [passiveObservation(bounds: WindowBounds(x: 101, y: 100, width: 600, height: 400)),
        passiveObservation(spaceID: 5), passiveObservation(authorization: String(repeating: "b", count: 64)),
        passiveObservation(rows: [passiveRow(), passiveRow(8, pid: 77, bounds: WindowBounds(x: 0, y: 0, width: 20, height: 20))])]
    for after in mutations {
        do { try PassiveVisibility.unchanged(before: before, after: after, owner: passiveOwner, windowID: 7); Issue.record("Changed passive scope accepted") }
        catch let error as NativeFailure { #expect(error.code == "WINDOW_CHANGED") }
    }
}

@Test func passiveFailuresDoNotMutateOldInputStateOrTryAnActiveFallback() async throws {
    for fault in ["process", "permission", "lock", "cancel"] {
        let fixture = PassiveFixture()
        let cancellation = CancellationLatch()
        let worker = fixture.worker(cancellation)
        let before = await worker.inputStateSummary()
        guard case .capture(let target) = try await worker.execute("passiveScreenshot", params: passiveRequest(), catalog: ApplicationCatalogSnapshot(applications: [], frontPID: nil)) else {
            Issue.record("Expected passive capture"); continue
        }
        if fault == "process" { fixture.changeOwner() }
        if fault == "permission" { fixture.denyScreenPermission() }
        if fault == "lock" { fixture.lockSession() }
        if fault == "cancel" { cancellation.cancel() }
        do {
            _ = try await worker.finishCapture(target, image: CapturedPNG(bytes: Data([1]), width: 1, height: 1), ocr: OCRProjection(lines: [], truncated: false))
            Issue.record("Passive postflight fault returned an image")
        } catch let error as NativeFailure {
            #expect(["STALE_APP", "PERMISSION_DENIED", "SESSION_LOCKED", "NATIVE_CANCELLED"].contains(error.code))
        }
        #expect(await worker.inputStateSummary() == before)
        #expect(fixture.counts.isEmpty && fixture.accessibilityChecks == 0)
        await worker.shutdown()
    }
}

@Test func passiveAndActiveIdentifiersAreSeparateAndPassiveParamsAreFixed() throws {
    #expect(!NativeProtocol.modelMethods.contains("passiveScreenshot"))
    for extra in [",\"snapshotId\":\"active-original-snapshot\"", ",\"snapshotId\":\"passive:nonce\"", ",\"x\":1", ",\"pid\":42"] {
        #expect(throws: NativeFailure.self) { _ = try passiveRequest(extra) }
    }
    for method in ["click", "drag", "scroll", "screenshot", "hover", "setValue", "selectText", "performSecondaryAction"] {
        do {
            _ = try RequestParameters(NativeRequest(data: Data("{\"id\":\"input\",\"method\":\"\(method)\",\"params\":{\"snapshotId\":\"passive:host-run:nonce-1\"}}".utf8)))
            Issue.record("Passive ID accepted as an active snapshot")
        } catch let error as NativeFailure { #expect(error.code == "INVALID_ARGUMENT") }
    }
    #expect(AXWorker.passiveCapability["inputEligible"] == .bool(false))
    #expect(AXWorker.passiveCapability["captureTimeoutMs"] == .number(5000))
}

@Test func passiveSpaceTypeAndWindowMetadataRemainUnknownWhenMissingOrContradictory() throws {
    #expect(WindowSpaces.spaceType(4, displays: [["Spaces": [["ManagedSpaceID": 4, "type": 0]]]]) == 0)
    #expect(WindowSpaces.spaceType(4, displays: [["Current Space": ["id64": 4, "type": 4]]]) == 4)
    #expect(WindowSpaces.spaceType(4, displays: [["Spaces": [["ManagedSpaceID": 4, "type": 0]], "Current Space": ["id64": 4, "type": 4]]]) == nil)
    #expect(WindowSpaces.spaceType(4, displays: [["Spaces": [["ManagedSpaceID": 4]]]]) == nil)
    #expect(WindowSpaces.spaceType(4, displays: []) == nil)
    #expect(throws: NativeFailure.self) { _ = try NativePassivePlatform.parseRow([kCGWindowNumber as String: 7]) }
    let config = try HelperConfiguration(arguments: ["--timeout-ms", "30000", "--screenshot-timeout-ms", "5000"])
    #expect(config.operationTimeout(for: "passiveScreenshot") == 10)
    #expect(config.operationTimeout(for: "screenshot") == 5)
    #expect(config.operationTimeout(for: "getState") == 30)
}

private final class HeldPassiveCapture: @unchecked Sendable {
    private let lock = NSLock()
    private var finish: (@Sendable (Result<CapturedPNG, NativeFailure>) -> Void)?
    private var completed = false
    let starts: AsyncStream<Bool>.Continuation
    init(starts: AsyncStream<Bool>.Continuation) { self.starts = starts }
    func begin(_ finish: @escaping @Sendable (Result<CapturedPNG, NativeFailure>) -> Void) { lock.withLock { self.finish = finish }; starts.yield(true) }
    func release() { lock.withLock { finish }?(.success(CapturedPNG(bytes: Data([1]), width: 1, height: 1))) }
    func markCompleted() { lock.withLock { completed = true } }
    var isCompleted: Bool { lock.withLock { completed } }
}

@MainActor @Test(.timeLimit(.minutes(1))) func passiveCancellationAndCaptureTimeoutAwaitTheActualSystemCallback() async throws {
    for timeout in [false, true] {
        let fixture = PassiveFixture()
        let worker = fixture.worker()
        guard case .capture(let target) = try await worker.execute("passiveScreenshot", params: passiveRequest(), catalog: ApplicationCatalogSnapshot(applications: [], frontPID: nil)) else { Issue.record("Expected capture"); return }
        let (events, starts) = AsyncStream<Bool>.makeStream()
        let source = HeldPassiveCapture(starts: starts)
        let capture = WindowCapture { _, _, _, _, finish in source.begin(finish) }
        let scheduler = RequestScheduler()
        let latch = CancellationLatch()
        let first = Task {
            defer { source.markCompleted() }
            return try await scheduler.perform(cancellation: latch) {
                let image = try await capture.capture(target, cancellation: latch, timeoutSeconds: timeout ? 0.01 : nil)
                return .number(Double(image.width))
            }
        }
        var observed = events.makeAsyncIterator()
        #expect(await observed.next() == true)
        if !timeout { first.cancel() }
        try await Task.sleep(for: .milliseconds(40))
        #expect(!source.isCompleted)
        #expect(throws: NativeFailure.self) { try capture.requireAvailable() }
        source.release()
        do { _ = try await first.value; Issue.record("Cancelled passive capture returned a late image") }
        catch let error as NativeFailure { #expect(error.code == (timeout ? "NATIVE_TIMEOUT" : "NATIVE_CANCELLED")) }
        #expect(source.isCompleted)
        #expect(try await scheduler.perform(cancellation: latch) { .bool(true) } == .bool(true))
        try capture.requireAvailable()
        await worker.shutdown()
        starts.finish()
    }
}


@Test func passiveDegenerateNonTargetRowsRemainVisibleMetadataWithoutOccluding() throws {
    for width in [0.0, 30.0] {
        for height in [0.0, 40.0] where width == 0 || height == 0 {
            let row = passiveRow(8, pid: 77, bounds: WindowBounds(x: 200, y: 200, width: width, height: height), layer: 1001, alpha: 0)
            let value = passiveObservation(rows: [row, passiveRow()])
            try PassiveVisibility.validate(value, owner: passiveOwner, windowID: 7)
            #expect(try PassiveVisibility.readinessReason(value, owner: passiveOwner, windowID: 7) == "READY")
            #expect(value.rows.count == 2 && value.rows[0] == row)
            try PassiveVisibility.unchanged(before: value, after: value, owner: passiveOwner, windowID: 7)
            #expect(try PassiveVisibility.readinessReason(passiveObservation(front: 77, rows: value.rows), owner: passiveOwner, windowID: 7) == "FOREGROUND_REQUIRED")
        }
    }
    let positive = passiveRow(8, pid: 77, bounds: WindowBounds(x: 200, y: 200, width: 1, height: 1), layer: 1001, alpha: 0)
    #expect(try PassiveVisibility.readinessReason(passiveObservation(rows: [positive, passiveRow()]), owner: passiveOwner, windowID: 7) == "OCCLUDED")
}

@Test func passiveZeroAreaIntersectionBoundaryProperty() {
    let target = CGRect(x: 100, y: 100, width: 600, height: 400)
    // Interior, edges, corners and exterior: zero two-dimensional measure must
    // never intersect, regardless of which operand is degenerate.
    for x in [0.0, 100.0, 101.0, 400.0, 700.0, 701.0] {
        for y in [0.0, 100.0, 101.0, 300.0, 500.0, 501.0] {
            for size in [(0.0, 0.0), (0.0, 200.0), (200.0, 0.0)] {
                let degenerate = CGRect(x: x, y: y, width: size.0, height: size.1)
                #expect(!PassiveVisibility.hasPositiveAreaOverlap(degenerate, target))
                #expect(!PassiveVisibility.hasPositiveAreaOverlap(target, degenerate))
            }
        }
    }
    #expect(!PassiveVisibility.hasPositiveAreaOverlap(CGRect(x: 700, y: 100, width: 20, height: 20), target))
    #expect(PassiveVisibility.hasPositiveAreaOverlap(CGRect(x: 699, y: 100, width: 20, height: 20), target))
}

@Test func passiveTargetAndDisplaysNeverAcceptZeroArea() {
    for size in [(0.0, 0.0), (0.0, 400.0), (600.0, 0.0)] {
        let bounds = WindowBounds(x: 100, y: 100, width: size.0, height: size.1)
        for value in [passiveObservation(bounds: bounds), passiveObservation(displayBounds: [bounds])] {
            do { try PassiveVisibility.validate(value, owner: passiveOwner, windowID: 7); Issue.record("Zero target/display accepted") }
            catch let error as NativeFailure { #expect(error.code == "WINDOW_NOT_VISIBLE") }
            catch { Issue.record(error) }
        }
    }
}

@Test func passiveNonTargetInvalidNumericGeometryAndAlphaFailClosed() {
    let maximum = Double.greatestFiniteMagnitude
    let invalidBounds = [WindowBounds(x: 200, y: 200, width: -1, height: 0),
        WindowBounds(x: 200, y: 200, width: 0, height: -1), WindowBounds(x: .nan, y: 200, width: 0, height: 0),
        WindowBounds(x: 200, y: .infinity, width: 0, height: 0), WindowBounds(x: 200, y: 200, width: .infinity, height: 0),
        WindowBounds(x: 200, y: 200, width: 0, height: .nan), WindowBounds(x: maximum, y: 0, width: maximum, height: 0),
        WindowBounds(x: 0, y: maximum, width: 0, height: maximum)]
    var rows = invalidBounds.map { passiveRow(8, pid: 77, bounds: $0) }
    rows += [-1.0, 1.01, .nan, .infinity].map { passiveRow(8, pid: 77, bounds: WindowBounds(x: 200, y: 200, width: 0, height: 0), alpha: $0) }
    for row in rows {
        for front in [Int32(42), Int32(77)] {
            do { _ = try PassiveVisibility.readinessReason(passiveObservation(front: front, rows: [row, passiveRow()]), owner: passiveOwner, windowID: 7); Issue.record("Unknown geometry hidden by zero area or background") }
            catch let error as NativeFailure { #expect(error.code == "VISIBILITY_UNKNOWN") }
            catch { Issue.record(error) }
        }
    }
}

@Test func passiveDegenerateRowsParticipateInEveryPostflightEqualityField() throws {
    let zero = passiveRow(8, pid: 77, bounds: WindowBounds(x: 20, y: 20, width: 0, height: 0), layer: 1001)
    let before = passiveObservation(rows: [zero, passiveRow()])
    let changedRows = [
        [passiveRow(8, pid: 77, bounds: WindowBounds(x: 20.0000001, y: 20, width: 0, height: 0), layer: 1001), passiveRow()],
        [passiveRow(8, pid: 77, bounds: WindowBounds(x: 20, y: 20, width: 1, height: 1), layer: 1001), passiveRow()],
        [passiveRow(8, pid: 77, bounds: zero.bounds, layer: 1002), passiveRow()],
        [passiveRow(8, pid: 77, bounds: zero.bounds, layer: 1001, alpha: 0), passiveRow()],
        [passiveRow(8, pid: 78, bounds: zero.bounds, layer: 1001), passiveRow()],
        [passiveRow(9, pid: 77, bounds: zero.bounds, layer: 1001), passiveRow()],
        [passiveRow()], [zero, passiveRow(), passiveRow(9, pid: 77, bounds: zero.bounds)], [passiveRow(), zero]]
    for rows in changedRows {
        do { try PassiveVisibility.unchanged(before: before, after: passiveObservation(rows: rows), owner: passiveOwner, windowID: 7); Issue.record("Zero row drift ignored") }
        catch let error as NativeFailure { #expect(error.code == "WINDOW_CHANGED") }
    }
    let expanded = passiveRow(8, pid: 77, bounds: WindowBounds(x: 200, y: 200, width: 1, height: 1), layer: 1001, alpha: 0)
    do { try PassiveVisibility.unchanged(before: before, after: passiveObservation(rows: [expanded, passiveRow()]), owner: passiveOwner, windowID: 7); Issue.record("Expanded overlay returned image") }
    catch let error as NativeFailure { #expect(error.code == "OCCLUDED") }
}

@Test func passiveWindowServerRowsRequireCompleteTypedFiniteNonnegativeGeometry() throws {
    let valid: [String: Any] = [kCGWindowNumber as String: 8, kCGWindowOwnerPID as String: 77,
        kCGWindowLayer as String: 1001, kCGWindowAlpha as String: 1, kCGWindowIsOnscreen as String: true,
        kCGWindowBounds as String: ["X": 200, "Y": 200, "Width": 0, "Height": 0]]
    #expect(try NativePassivePlatform.parseRow(valid).bounds.width == 0)
    for key in ["X", "Y", "Width", "Height"] {
        for malformed in ([nil, NSNumber(value: true), NSNumber(value: Double.nan), NSNumber(value: Double.infinity)] as [NSNumber?]) {
            var row = valid, bounds: [String: NSNumber] = ["X": 200, "Y": 200, "Width": 0, "Height": 0]
            bounds[key] = malformed; row[kCGWindowBounds as String] = bounds
            #expect(throws: NativeFailure.self) { _ = try NativePassivePlatform.parseRow(row) }
        }
    }
    for key in [kCGWindowNumber as String, kCGWindowOwnerPID as String, kCGWindowLayer as String, kCGWindowAlpha as String, kCGWindowIsOnscreen as String] {
        var row = valid; row.removeValue(forKey: key)
        #expect(throws: NativeFailure.self) { _ = try NativePassivePlatform.parseRow(row) }
    }
    for bounds in ([["X": 0, "Y": 0, "Width": -1, "Height": 0],
        ["X": NSNumber(value: Double.greatestFiniteMagnitude), "Y": 0, "Width": NSNumber(value: Double.greatestFiniteMagnitude), "Height": 0],
        ["X": 0, "Y": NSNumber(value: Double.greatestFiniteMagnitude), "Width": 0, "Height": NSNumber(value: Double.greatestFiniteMagnitude)]] as [[String: NSNumber]]) {
        var row = valid; row[kCGWindowBounds as String] = bounds
        #expect(throws: NativeFailure.self) { _ = try NativePassivePlatform.parseRow(row) }
    }
}
