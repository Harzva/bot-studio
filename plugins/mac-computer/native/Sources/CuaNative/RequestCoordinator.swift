// Each connection retains one request through reply delivery; desktop work uses the shared scheduler.
import Foundation
import AppKit
import Dispatch
import Darwin

@MainActor final class RequestCoordinator {
    private let configuration: HelperConfiguration
    private let cancellation: CancellationLatch
    private let worker: AXWorker
    private let capture: WindowCapture
    private var clipboard: ClipboardPaste?
    private let clipboardFactory: @MainActor () -> ClipboardPaste
    private let input: JSONLInput
    private let writer: JSONLWriter
    private let channel: SharedSocket
    private let scheduler: RequestScheduler
    private let onClose: @MainActor @Sendable () -> Void
    private let onFatal: @Sendable (NativeFailure, Double) -> Void
    private var deadline: NativeDeadline?
    private var active: UUID?
    private var operation: Task<Void, Never>?
    private var stopping = false
    private var requestControl: NativeRequestControl?
    private var activeRequestID: String?
    private var replying = false
    private var nextFrame: Data?
    private var nextCancelled = false

    init(configuration: HelperConfiguration, capture: WindowCapture, channel: SharedSocket,
         cancellation: CancellationLatch, scheduler: RequestScheduler, writer: JSONLWriter,
         onClose: @escaping @MainActor @Sendable () -> Void,
         onFatal: @escaping @Sendable (NativeFailure, Double) -> Void,
         worker: AXWorker? = nil, clipboardFactory: @escaping @MainActor () -> ClipboardPaste = { ClipboardPaste() }) {
        self.configuration = configuration
        self.capture = capture
        self.cancellation = cancellation
        self.channel = channel
        self.scheduler = scheduler
        self.onClose = onClose
        self.onFatal = onFatal
        self.clipboardFactory = clipboardFactory
        self.worker = worker ?? AXWorker(cancellation: cancellation, axTimeout: configuration.axTimeoutSeconds,
                          textEventInterval: configuration.textEventIntervalSeconds)
        input = JSONLInput(limit: configuration.maxRequestBytes, cancellation: cancellation, channel: channel)
        self.writer = writer
    }
    func start() {
        let latch = cancellation
        input.start(onFrame: { [weak self] frame in
            DispatchQueue.main.async { self?.receive(frame) }
        }, onEOF: { [weak self] in
            latch.cancel()
            DispatchQueue.main.async { self?.shutdown() }
        }, onFailure: { [weak self] failure in
            latch.cancel()
            DispatchQueue.main.async { self?.transportFailed(failure) }
        })
    }
    private func receive(_ data: Data) {
        guard !stopping else { return }
        if let control = try? JSONDecoder().decode(JSONValue.self, from: data).object,
           Set(control.keys) == ["type", "id"], control["type"] == .string("cancel"), let id = control["id"]?.string {
            if id == activeRequestID { cancelRequest(NativeFailure(code: "NATIVE_CANCELLED", message: "Native operation cancelled")) }
            if let nextFrame, (try? NativeRequest(data: nextFrame).id) == id { nextCancelled = true }
            return
        }
        if active != nil, replying, nextFrame == nil { nextFrame = data; return }
        guard active == nil else { transportFailed(NativeFailure(code: "NATIVE_PROTOCOL", message: "Concurrent helper request admission")); return }
        let token = UUID()
        active = token
        let parsed = try? NativeRequest(data: data)
        activeRequestID = parsed?.id
        let control = NativeRequestControl()
        requestControl = control
        let trace: ScreenshotTrace?
        if let parsed, ["screenshot", "passiveScreenshot"].contains(parsed.method) {
            let writer = self.writer
            trace = ScreenshotTrace(requestID: parsed.id, report: { writer.diagnostic($0) })
            trace?.mark("helper.received")
        } else { trace = nil }
        let seconds = configuration.operationTimeout(for: parsed?.method)
        let grace = configuration.shutdownGraceSeconds
        let axTimeout = Double(configuration.axTimeoutSeconds)
        let onFatal = self.onFatal
        let channel = self.channel
        deadline = NativeDeadline(seconds: seconds) {
            trace?.mark("helper.deadline", errorCode: "NATIVE_TIMEOUT")
            control.cancel(NativeFailure(code: "NATIVE_TIMEOUT", message: "Native operation exceeded its deadline"), grace: grace, axTimeout: axTimeout,
                unresponsive: {
                    onFatal(NativeFailure(code: "NATIVE_UNRESPONSIVE", message: "Native operation did not stop after cancellation"), grace)
                }, blockedReply: { channel.shutdown() })
        }
        operation = Task { [weak self] in
            guard let self else { return }
            defer { control.finish() }
            var requestID: JSONValue = .null
            var semanticRequest = false
            var semanticAttempted = false
            let response: JSONValue
            do {
                let request = try NativeRequest(data: data)
                requestID = .string(request.id)
                semanticRequest = request.method == "setSemanticText"
                if ["screenshot", "passiveScreenshot"].contains(request.method) { try self.capture.requireAvailable() }
                let result = try await self.scheduler.perform(cancellation: self.cancellation) {
                    control.startOperation()
                    return try await self.execute(request, trace: trace)
                }
                if semanticRequest { semanticAttempted = result["inputDispatched"] == .bool(true) }
                if let failure = control.failure {
                    throw NativeFailure(code: failure.code, message: failure.message, inputDispatched: semanticRequest ? semanticAttempted : failure.inputDispatched)
                }
                response = .object(["id": requestID, "result": result])
            } catch let error as NativeFailure {
                let original = control.failure.map { NativeFailure(code: $0.code, message: $0.message,
                    inputDispatched: error.inputDispatched, actionDispatched: error.actionDispatched) } ?? error
                let failure = semanticRequest ? AXSemanticTextInsertion.classifiedFailure(original, attempted: semanticAttempted) : original
                trace?.mark("helper.failed", errorCode: failure.code)
                response = .object(["id": requestID, "error": failure.responseValue])
            } catch {
                let failure = control.failure ?? NativeFailure(code: requestID == .null ? "INVALID_REQUEST" : "NATIVE_ERROR", message: error.localizedDescription)
                trace?.mark("helper.failed", errorCode: failure.code)
                response = .object(["id": requestID, "error": semanticRequest
                    ? NativeFailure(code: failure.code, message: failure.message, inputDispatched: semanticAttempted).responseValue
                    : .object(["code": .string(failure.code), "message": .string(failure.message)])])
            }
            control.finishOperation()
            guard !self.stopping, self.active == token else { return }
            self.replying = true
            do { try await self.writer.write(response, trace: trace) }
            catch let failure as NativeFailure {
                if failure.code == "NATIVE_RESPONSE_LIMIT" {
                    // The bounded writer rejects before emitting any bytes, so one small
                    // error frame can identify the limit before this helper is invalidated.
                    try? await self.writer.write(.object(["id": requestID, "error": .object([
                        "code": .string(failure.code), "message": .string(failure.message),
                    ])]))
                }
                self.transportFailed(failure)
                return
            }
            catch { self.transportFailed(NativeFailure(code: "NATIVE_IO", message: error.localizedDescription)); return }
            guard !self.stopping, self.active == token else { return }
            self.deadline?.cancel()
            self.deadline = nil
            self.active = nil
            self.activeRequestID = nil
            self.requestControl = nil
            self.operation = nil
            self.replying = false
            if let next = self.nextFrame {
                self.nextFrame = nil
                let cancelled = self.nextCancelled
                self.nextCancelled = false
                self.receive(next)
                if cancelled { self.cancelRequest(NativeFailure(code: "NATIVE_CANCELLED", message: "Native operation cancelled")) }
            }
        }
        if let operation { control.attach(operation) }
    }

    private func cancelRequest(_ failure: NativeFailure) {
        let grace = configuration.shutdownGraceSeconds
        let onFatal = self.onFatal
        let channel = self.channel
        requestControl?.cancel(failure, grace: grace, axTimeout: Double(configuration.axTimeoutSeconds), unresponsive: {
            onFatal(NativeFailure(code: "NATIVE_UNRESPONSIVE", message: "Native operation did not stop after cancellation"), grace)
        }, blockedReply: { channel.shutdown() })
    }
    private func execute(_ request: NativeRequest, trace: ScreenshotTrace?) async throws -> JSONValue {
        let params = try RequestParameters(request)
        if ["screenshot", "passiveScreenshot"].contains(request.method) { try capture.requireAvailable() }
        let requiresCatalog = ["getApp", "listApps", "findApps", "typeText", "pressKey"].contains(request.method)
        let catalog = requiresCatalog ? ApplicationCatalog.snapshot() : ApplicationCatalogSnapshot(applications: [], frontPID: nil)
        let result: JSONValue
        if request.method == "findApps" {
            result = .array(try ApplicationDiscovery.applications(matching: params.string("query"), exact: false,
                limit: params.integer("maxAppMatches", in: 1...1000), cancellation: cancellation).map { $0.json(catalog: catalog) })
        } else {
            var installed: InstalledApplication?
            if request.method == "getApp" {
                let selector = try params.string("selector")
                if !catalog.applications.contains(where: { $0.matches(selector) }) && Int32(selector) == nil {
                    installed = try ApplicationDiscovery.applications(matching: selector, exact: true, limit: 1,
                                                                       cancellation: cancellation).first
                }
            }
            trace?.mark("worker.begin")
            let outcome = try await worker.execute(request.method, params: params, catalog: catalog, installed: installed, trace: trace)
            trace?.mark("worker.end")
            switch outcome {
            case .result(let value): result = value
            case .capture(let target):
                let image = try await capture.capture(target, cancellation: cancellation, trace: trace,
                    timeoutSeconds: target.passive == nil ? nil : min(configuration.screenshotTimeoutSeconds, 5))
                let ocr: OCRProjection?
                if target.includeOCR {
                    trace?.mark("ocr.begin")
                    ocr = try await WindowOCR().recognize(image, cancellation: cancellation)
                    trace?.mark("ocr.end")
                } else { ocr = nil }
                result = try await worker.finishCapture(target, image: image, ocr: ocr, trace: trace)
            case .foreground(let plan): result = try await performForeground(plan, requestID: request.id)
            case .hover(let route, let point):
                let latch = cancellation
                try WindowPointerInput.hover(in: route, at: point, checkCancellation: { try latch.check() })
                result = AXWorker.hoverResult(route: "system-pointer", pointerMoved: true)
            case .paste(let plan):
                let clipboard = self.clipboard ?? clipboardFactory()
                self.clipboard = clipboard
                try await clipboard.perform(text: plan.text, format: plan.format, maxBytes: plan.maxBytes, readTimeout: plan.readTimeout,
                    checkCancellation: { try cancellation.check() }) { requireClipboard in
                    try await worker.performPaste(plan, beforeDispatch: requireClipboard)
                }
                result = AXWorker.actionResult
            case .launch(let plan):
                let pid = try await ApplicationDiscovery.launch(plan.application, cancellation: cancellation)
                result = try await worker.finishLaunch(plan, pid: pid)
            }
        }
        return result
    }
    private func performForeground(_ plan: ForegroundPlan, requestID: String) async throws -> JSONValue {
        let before = try await worker.foregroundObservation(plan)
        var raiseRequested = (plan.isRaise || plan.targetWindowID != nil) && AXWorker.shouldRaise(plan, before: before)
        var activationRequested = false
        var raiseUnsupported = false
        if !plan.isRaise || raiseRequested {
            if before.frontPID != plan.identity.pid {
                try cancellation.check()
                try ApplicationCatalog.activate(plan.identity)
                activationRequested = true
            }
        }
        if !plan.isRaise, plan.targetWindowID != nil, activationRequested, raiseRequested {
            // The activation request may already have selected the exact window.
            // Read once before considering a separate AXRaise; never repeat it.
            let afterActivation = try await worker.foregroundObservation(plan)
            raiseRequested = AXWorker.shouldRaise(plan, before: afterActivation)
        }
        if raiseRequested {
            do { try await worker.raise(plan) }
            catch let failure as NativeFailure {
                guard AXWorker.canConfirmUnsupportedActivationRaise(plan, failure: failure) else { throw failure }
                raiseUnsupported = true
            }
        }
        var after = try await worker.foregroundObservation(plan)
        if !plan.isRaise, let window = plan.targetWindowID {
            // Activation is asynchronous. Observe boundedly without repeating
            // either activation or AXRaise; unknown states never become success.
            for _ in 0..<20 {
                if KeyboardWindowGuard.matchesForeground(expected: window, pid: plan.identity.pid, observed: after) { break }
                try cancellation.check()
                try await Task.sleep(for: .milliseconds(50))
                after = try await worker.foregroundObservation(plan)
            }
            guard KeyboardWindowGuard.matchesForeground(expected: window, pid: plan.identity.pid, observed: after) else {
                throw NativeFailure(code: "FOREGROUND_REQUIRED", message: "Selected window could not be confirmed in the foreground after explicit activation; observe again before input. "
                    + "before=[\(KeyboardWindowGuard.diagnostic(expected: window, pid: plan.identity.pid, observed: before))] "
                    + "after=[\(KeyboardWindowGuard.diagnostic(expected: window, pid: plan.identity.pid, observed: after))]",
                                    actionDispatched: activationRequested || raiseRequested)
            }
        }
        return .object(["dispatched": .bool(true), "verified": .bool(false), "foreground": .object([
            "requestId": .string(requestID), "operation": .string(plan.isRaise ? "AXRaise" : "activate"),
            "targetPid": .number(Double(plan.identity.pid)), "targetWindowId": plan.targetWindowID.map { .number(Double($0)) } ?? .null,
            "before": before.json, "after": after.json, "activationRequested": .bool(activationRequested), "raiseRequested": .bool(raiseRequested),
            "raiseUnsupported": .bool(raiseUnsupported),
        ])])
    }
    private func transportFailed(_ failure: NativeFailure) {
        if let bytes = "\(failure.code): \(failure.message)\n".data(using: .utf8) { try? FileHandle.standardError.write(contentsOf: bytes) }
        shutdown()
    }
    func close() { shutdown() }

    private func shutdown() {
        guard !stopping else { return }
        stopping = true
        cancellation.cancel()
        deadline?.cancel()
        deadline = nil
        cancelRequest(NativeFailure(code: "NATIVE_CANCELLED", message: "Native client disconnected"))
        input.stop()
        do { try clipboard?.cancel() }
        catch { fputs("Clipboard restoration failed during shutdown: \(error.localizedDescription)\n", stderr) }
        active = nil
        let pending = operation
        operation = nil
        pending?.cancel()
        Task { [self] in
            await pending?.value
            deadline?.cancel()
            deadline = nil
            await worker.shutdown()
            onClose()
        }
    }
}
