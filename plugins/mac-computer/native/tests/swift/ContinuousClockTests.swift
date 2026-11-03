import Foundation
import Darwin
import AppKit
import Testing
@testable import CuaNative

@Test func continuousClockConversionAvoidsIntegerOverflowAndRejectsInvalidTimebase() {
    #expect(NativeContinuousClock.milliseconds(ticks: 24_000_000, numerator: 125, denominator: 3) == 1000)
    #expect(NativeContinuousClock.milliseconds(ticks: 0, numerator: 1, denominator: 1) == 0)
    #expect(NativeContinuousClock.milliseconds(ticks: UInt64.max, numerator: 1, denominator: 1) != nil)
    #expect(NativeContinuousClock.milliseconds(ticks: UInt64.max, numerator: UInt32.max, denominator: 1) == nil)
    #expect(NativeContinuousClock.milliseconds(ticks: 1, numerator: 0, denominator: 1) == nil)
    #expect(NativeContinuousClock.milliseconds(ticks: 1, numerator: 1, denominator: 0) == nil)
}

private final class ClockOnlyFixture: @unchecked Sendable {
    private let lock = NSLock()
    private var events: [String] = []
    private var milliseconds: Double = 1000
    private let locked: Bool?
    init(locked: Bool?) { self.locked = locked }
    var eventLog: [String] { lock.withLock { events } }
    func record(_ value: String) { lock.withLock { events.append(value) } }
    func audit(_ value: NativeOperationBoundary) { record("boundary:\(value)") }
    var environment: PassiveCaptureEnvironment {
        PassiveCaptureEnvironment(sessionLocked: { self.record("session"); return self.locked },
            requireScreenRecording: { self.record("screen-permission"); throw NativeFailure(code: "PERMISSION_DENIED", message: "fixture denied") },
            verifyOwner: { _ in self.record("owner"); throw NativeFailure(code: "STALE_APP", message: "No clock target") },
            observe: { _, _ in self.record("capture-metadata"); throw NativeFailure(code: "NATIVE_ERROR", message: "No clock window") },
            continuousClock: {
                self.lock.withLock {
                    self.events.append("clock")
                    defer { self.milliseconds += 600_000 } // Simulated sleep-sized advance, not actual suspend acceptance.
                    return .object(["source": .string("mach_continuous_time"), "includesSleep": .bool(true),
                        "continuousMilliseconds": .number(self.milliseconds), "bootId": .string("fixture-boot"), "sessionId": .string("fixture-session")])
                }
            })
    }
    func worker(cancellation: CancellationLatch = CancellationLatch(), seeded: Bool = false) -> AXWorker {
        let seeds = seeded ? [NativeInputObservationSeed(appHandle: "active-fixture", windowID: 7, snapshotID: "active-snapshot",
            bounds: WindowBounds(x: 1, y: 2, width: 600, height: 400))] : []
        return AXWorker(cancellation: cancellation, axTimeout: 1, textEventInterval: 0, passiveEnvironment: environment,
            accessibilityTrusted: { self.record("accessibility-permission"); return false }, audit: audit, initialInputObservations: seeds)
    }
}

private func clockOnlyParams() throws -> RequestParameters {
    try RequestParameters(NativeRequest(data: Data(#"{"id":"clock","method":"getContinuousClock","params":{}}"#.utf8)))
}

@Test func clockOnlyBypassesSessionPermissionsAndInputResetEvenWithExistingActiveState() async throws {
    for locked in [true, false, nil] as [Bool?] {
        let fixture = ClockOnlyFixture(locked: locked)
        let worker = fixture.worker(seeded: true)
        let before = await worker.inputStateSummary()
        var samples: [JSONValue] = []
        for _ in 0..<2 {
            guard case .result(let sample) = try await worker.execute("getContinuousClock", params: clockOnlyParams(),
                catalog: ApplicationCatalogSnapshot(applications: [], frontPID: nil)) else {
                Issue.record("Clock entered a target operation"); continue
            }
            samples.append(sample)
        }
        #expect(samples.count == 2)
        #expect(samples[0]["continuousMilliseconds"] == .number(1000))
        #expect(samples[1]["continuousMilliseconds"] == .number(601000))
        #expect(samples[0]["bootId"] == samples[1]["bootId"])
        #expect(samples[0]["sessionId"] == samples[1]["sessionId"])
        #expect(fixture.eventLog == ["clock", "clock"])
        #expect(await worker.inputStateSummary() == before)
        // Existing active state still has its original cleanup; only a never-active worker skips it.
        await worker.shutdown()
        #expect(fixture.eventLog == ["clock", "clock", "boundary:inputStateWrite"])
        #expect(await worker.inputStateSummary()["snapshots"] == .array([]))
        #expect(await worker.inputStateSummary()["bounds"] == .object([:]))
        await worker.shutdown()
        #expect(fixture.eventLog.count == 3)
    }
}

@Test func clockOnlyCancellationAndUnavailableClockNeverProbeSessionOrPermissions() async throws {
    let fixture = ClockOnlyFixture(locked: true)
    let cancellation = CancellationLatch()
    let worker = fixture.worker(cancellation: cancellation)
    cancellation.cancel()
    do {
        _ = try await worker.execute("getContinuousClock", params: clockOnlyParams(), catalog: ApplicationCatalogSnapshot(applications: [], frontPID: nil))
        Issue.record("Cancelled clock succeeded")
    } catch let error as NativeFailure { #expect(error.code == "NATIVE_CANCELLED") }
    await worker.shutdown()
    #expect(fixture.eventLog.isEmpty)

    var environment = fixture.environment
    environment.continuousClock = { fixture.record("clock-unavailable"); throw NativeFailure(code: "UNSUPPORTED", message: "fixture unavailable") }
    let unsupported = AXWorker(cancellation: CancellationLatch(), axTimeout: 1, textEventInterval: 0,
        passiveEnvironment: environment, accessibilityTrusted: { fixture.record("ax"); return false }, audit: fixture.audit)
    do {
        _ = try await unsupported.execute("getContinuousClock", params: clockOnlyParams(), catalog: ApplicationCatalogSnapshot(applications: [], frontPID: nil))
        Issue.record("Unavailable clock succeeded")
    } catch let error as NativeFailure { #expect(error.code == "UNSUPPORTED") }
    await unsupported.shutdown()
    #expect(fixture.eventLog == ["clock-unavailable"])
}

@Test func ordinaryLockedSessionStillInvalidatesActiveInputObservations() async throws {
    let fixture = ClockOnlyFixture(locked: true)
    let worker = fixture.worker(seeded: true)
    let params = try RequestParameters(NativeRequest(data: Data(#"{"id":"apps","method":"listApps","params":{}}"#.utf8)))
    _ = try await worker.execute("listApps", params: params, catalog: ApplicationCatalogSnapshot(applications: [], frontPID: nil))
    #expect(fixture.eventLog == ["session", "boundary:inputStateWrite"])
    #expect(await worker.inputStateSummary()["snapshots"] == .array([]))
    #expect(await worker.inputStateSummary()["bounds"] == .object([:]))
    await worker.shutdown()
    #expect(fixture.eventLog == ["session", "boundary:inputStateWrite"])
}

@Test(.timeLimit(.minutes(1))) @MainActor func clockOnlySocketLifecycleHasNoClipboardSessionAXCaptureOrInputCleanup() async throws {
    for requestCount in [0, 2] {
        var descriptors: [Int32] = [0, 0]
        guard socketpair(AF_UNIX, SOCK_STREAM, 0, &descriptors) == 0 else { throw SharedSocket.failure("Creating clock fixture socketpair") }
        let channel = SharedSocket(descriptor: descriptors[0]), peer = SharedSocket(descriptor: descriptors[1])
        defer { channel.shutdown(); peer.shutdown() }
        let fixture = ClockOnlyFixture(locked: true)
        let cancellation = CancellationLatch()
        let worker = fixture.worker(cancellation: cancellation)
        let configuration = try HelperConfiguration(arguments: ["--timeout-ms", "1000", "--shutdown-grace-ms", "1000"])
        let coordinator = RequestCoordinator(configuration: configuration,
            capture: WindowCapture(start: { _, _, _, _, finish in
                fixture.record("capture"); finish(.failure(NativeFailure(code: "NATIVE_ERROR", message: "No clock capture")))
            }), channel: channel, cancellation: cancellation, scheduler: RequestScheduler(),
            writer: JSONLWriter(limit: 4096, channel: channel, writeTimeout: 1),
            onClose: { fixture.record("connection-closed"); channel.shutdown() },
            onFatal: { _, _ in fixture.record("fatal") }, worker: worker,
            clipboardFactory: { fixture.record("clipboard-created"); return ClipboardPaste(pasteboard: NSPasteboard.withUniqueName()) })
        #expect(fixture.eventLog.isEmpty)
        coordinator.start()
        let samples = try await Task.detached { () throws -> [JSONValue] in
            var samples: [JSONValue] = []
            for index in 0..<requestCount {
                let data = Data("{\"id\":\"clock-\(index)\",\"method\":\"getContinuousClock\",\"params\":{}}\n".utf8)
                try peer.write(data, timeout: 1)
                let reply = try JSONDecoder().decode(JSONValue.self, from: peer.readHello(timeout: 2))
                #expect(reply["id"] == .string("clock-\(index)"))
                samples.append(reply["result"])
            }
            #expect(Darwin.shutdown(peer.descriptor, SHUT_WR) == 0)
            var item = pollfd(fd: peer.descriptor, events: Int16(POLLIN), revents: 0)
            #expect(poll(&item, 1, 2000) == 1)
            var byte = [UInt8](repeating: 0, count: 1)
            #expect(try byte.withUnsafeMutableBytes { try peer.read(into: $0) } == 0)
            return samples
        }.value
        #expect(samples.count == requestCount)
        #expect(fixture.eventLog == Array(repeating: "clock", count: requestCount) + ["connection-closed"])
        #expect(cancellation.isCancelled)
        #expect(await worker.inputStateSummary()["snapshots"] == .array([]))
        do {
            _ = try await worker.execute("getContinuousClock", params: clockOnlyParams(), catalog: ApplicationCatalogSnapshot(applications: [], frontPID: nil))
            Issue.record("Disconnected clock worker remained open")
        } catch let error as NativeFailure { #expect(error.code == "NATIVE_CANCELLED" || error.code == "NATIVE_CLOSED") }
        coordinator.close()
        #expect(fixture.eventLog == Array(repeating: "clock", count: requestCount) + ["connection-closed"])
    }
}

@Test func continuousClockWireIsReadOnlyBootScopedAndMonotonic() throws {
    let request = try NativeRequest(data: Data(#"{"id":"clock","method":"getContinuousClock","params":{}}"#.utf8))
    _ = try RequestParameters(request)
    #expect(!NativeProtocol.modelMethods.contains("getContinuousClock"))
    let first = try NativeContinuousClock.sample()
    let second = try NativeContinuousClock.sample()
    #expect(first["source"] == .string("mach_continuous_time"))
    #expect(first["includesSleep"] == .bool(true))
    #expect(first["bootId"] == second["bootId"])
    #expect(UUID(uuidString: try #require(first["bootId"].string)) != nil)
    #expect(first["sessionId"] == .string(NativeContinuousClock.sessionID))
    #expect(try #require(second["continuousMilliseconds"].number) >= #require(first["continuousMilliseconds"].number))
    do {
        _ = try RequestParameters(NativeRequest(data: Data(#"{"id":"clock","method":"getContinuousClock","params":{"deadline":600}}"#.utf8)))
        Issue.record("Clock accepted a caller controlled clock/deadline")
    } catch let error as NativeFailure { #expect(error.code == "INVALID_ARGUMENT") }
}
