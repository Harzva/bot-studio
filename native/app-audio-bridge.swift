import Foundation
import AppKit
import ScreenCaptureKit
import AVFoundation
import CoreAudio
import AudioToolbox
import Speech
import Darwin

struct BridgeRequest: Decodable {
    let mode: String
    let pid: Int32?
    let bundleId: String?
    let launchDate: Double?
    let nativeTranscribe: Bool?
    let locale: String?
    let deviceUid: String?
    let sampleRate: Double?
}

let outputLock = NSLock()
func emit(_ value: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: value) else { return }
    outputLock.lock()
    FileHandle.standardOutput.write(data + Data([10]))
    outputLock.unlock()
}

func failError(_ message: String) -> NSError {
    NSError(domain: "BotStudioAudioBridge", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
}

func processBirth(_ pid: Int32) -> Double? {
    var info = proc_bsdinfo()
    let count = Int32(MemoryLayout<proc_bsdinfo>.size)
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, count) == count,
          info.pbi_pid == UInt32(pid) else { return nil }
    return Double(info.pbi_start_tvsec) + Double(info.pbi_start_tvusec) / 1_000_000.0
}

func stringProperty(objectId: AudioObjectID, selector: AudioObjectPropertySelector, scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> String? {
    var address = AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    var cfString: CFString?
    var size = UInt32(MemoryLayout<CFString?>.size)
    let status = withUnsafeMutablePointer(to: &cfString) { ptr in
        AudioObjectGetPropertyData(objectId, &address, 0, nil, &size, ptr)
    }
    guard status == noErr, let cfString else { return nil }
    return cfString as String
}

func outputStreamChannelCount(deviceId: AudioDeviceID) -> Int {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreamConfiguration,
        mScope: kAudioObjectPropertyScopeOutput,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(deviceId, &address, 0, nil, &size) == noErr, size > 0 else { return 0 }
    let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { raw.deallocate() }
    guard AudioObjectGetPropertyData(deviceId, &address, 0, nil, &size, raw) == noErr else { return 0 }
    let list = raw.assumingMemoryBound(to: AudioBufferList.self)
    let buffers = UnsafeMutableAudioBufferListPointer(list)
    var channels = 0
    for buffer in buffers { channels += Int(buffer.mNumberChannels) }
    return channels
}

func enumerateOutputDevices() -> [(id: AudioDeviceID, uid: String, name: String, isVirtual: Bool)] {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDevices,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr, size > 0 else { return [] }
    let count = Int(size) / MemoryLayout<AudioDeviceID>.size
    var ids = [AudioDeviceID](repeating: 0, count: count)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &ids) == noErr else { return [] }
    var results: [(AudioDeviceID, String, String, Bool)] = []
    for deviceId in ids {
        guard outputStreamChannelCount(deviceId: deviceId) > 0,
              let uid = stringProperty(objectId: deviceId, selector: kAudioDevicePropertyDeviceUID),
              let name = stringProperty(objectId: deviceId, selector: kAudioObjectPropertyName) else { continue }
        let lower = (name + " " + uid).lowercased()
        let isVirtual = lower.contains("blackhole") || lower.contains("loopback") || lower.contains("aggregate") || lower.contains("multi-output") || lower.contains("vb-cable") || lower.contains("soundflower") || lower.contains("virtual") || lower.contains("wemeet")
        results.append((deviceId, uid, name, isVirtual))
    }
    return results
}

func speechPermissionString() -> String {
    switch SFSpeechRecognizer.authorizationStatus() {
    case .authorized: return "granted"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "not-determined"
    @unknown default: return "unknown"
    }
}

func appPriority(_ bundleId: String) -> Int {
    let lower = bundleId.lowercased()
    if lower.contains("tencent.meeting") || lower.contains("tencent.voov") || lower.contains("wemeet") { return 0 }
    if lower.contains("feishu") || lower.contains("lark") || lower.contains("wework") { return 1 }
    if lower.contains("zoom") || lower.contains("teams") || lower.contains("dingtalk") { return 2 }
    if lower.contains("chrome") || lower.contains("safari") || lower.contains("edge") || lower.contains("arc") { return 3 }
    return 10
}

final class OnceListEmitter: @unchecked Sendable {
    private let lock = NSLock()
    private var emitted = false

    func emitOnce(_ value: [String: Any]) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !emitted else { return false }
        emitted = true
        emit(value)
        fflush(stdout)
        return true
    }
}

func workspaceAppsFallback(selfPid: pid_t) -> [[String: Any]] {
    var rows: [[String: Any]] = []
    for app in NSWorkspace.shared.runningApplications {
        let pid = app.processIdentifier
        if pid == selfPid || app.isTerminated || app.activationPolicy != .regular { continue }
        let bundleId = app.bundleIdentifier ?? ""
        if bundleId.isEmpty { continue }
        rows.append([
            "pid": pid,
            "bundleId": bundleId,
            "name": app.localizedName ?? bundleId,
            "launchDate": processBirth(pid) ?? 0,
            "windowCount": 0,
            "priority": appPriority(bundleId)
        ])
    }
    return rows
}

@available(macOS 15.0, *)
func runList() async {
    let screenGranted = CGPreflightScreenCaptureAccess()
    let selfPid = ProcessInfo.processInfo.processIdentifier
    let emitter = OnceListEmitter()
    let watchdog = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated))
    watchdog.schedule(deadline: .now() + .milliseconds(3800))
    watchdog.setEventHandler {
        var fallbackApps = workspaceAppsFallback(selfPid: selfPid)
        fallbackApps.sort {
            let p0 = ($0["priority"] as? Int) ?? 10
            let p1 = ($1["priority"] as? Int) ?? 10
            if p0 != p1 { return p0 < p1 }
            return (($0["name"] as? String) ?? "") < (($1["name"] as? String) ?? "")
        }
        let cleaned = fallbackApps.map { row -> [String: Any] in
            var copy = row
            copy.removeValue(forKey: "priority")
            return copy
        }
        let devices = enumerateOutputDevices().map { row -> [String: Any] in
            ["uid": row.uid, "name": row.name, "isVirtual": row.isVirtual]
        }
        if emitter.emitOnce([
            "ok": true,
            "apps": cleaned,
            "outputDevices": devices,
            "screenPermission": screenGranted,
            "speechPermission": speechPermissionString(),
            "fallback": true
        ]) {
            Darwin._exit(0)
        }
    }
    watchdog.resume()

    var apps: [[String: Any]] = []
    if screenGranted, let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) {
        var windowMap: [pid_t: [UInt32]] = [:]
        for w in content.windows {
            if let pid = w.owningApplication?.processID {
                windowMap[pid, default: []].append(w.windowID)
            }
        }
        var seen = Set<pid_t>()
        for app in content.applications {
            let pid = app.processID
            if pid == selfPid || seen.contains(pid) { continue }
            let bundleId = app.bundleIdentifier
            if bundleId.isEmpty { continue }
            let running = NSRunningApplication(processIdentifier: pid)
            if running?.activationPolicy == .prohibited { continue }
            seen.insert(pid)
            apps.append([
                "pid": pid,
                "bundleId": bundleId,
                "name": app.applicationName.isEmpty ? (running?.localizedName ?? bundleId) : app.applicationName,
                "launchDate": processBirth(pid) ?? 0,
                "windowCount": windowMap[pid]?.count ?? 0,
                "priority": appPriority(bundleId)
            ])
        }
    } else {
        apps = workspaceAppsFallback(selfPid: selfPid)
    }
    apps.sort {
        let p0 = ($0["priority"] as? Int) ?? 10
        let p1 = ($1["priority"] as? Int) ?? 10
        if p0 != p1 { return p0 < p1 }
        return (($0["name"] as? String) ?? "") < (($1["name"] as? String) ?? "")
    }
    let cleanedApps = apps.map { row -> [String: Any] in
        var copy = row
        copy.removeValue(forKey: "priority")
        return copy
    }
    let devices = enumerateOutputDevices().map { row -> [String: Any] in
        ["uid": row.uid, "name": row.name, "isVirtual": row.isVirtual]
    }
    watchdog.cancel()
    _ = emitter.emitOnce([
        "ok": true,
        "apps": cleanedApps,
        "outputDevices": devices,
        "screenPermission": screenGranted,
        "speechPermission": speechPermissionString()
    ])
}

@available(macOS 15.0, *)
final class AudioStreamCapture: NSObject, SCStreamDelegate, SCStreamOutput, @unchecked Sendable {
    let request: BridgeRequest
    let targetFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
    let audioQueue = DispatchQueue(label: "botstudio.audio.bridge.capture")
    var converter: AVAudioConverter?
    var converterInputDesc: AudioStreamBasicDescription?
    var pcmBuffer = Data()
    let frameBytes = 1920 // 960 samples * 2 bytes (60ms @ 16kHz mono s16le)
    var stream: SCStream?
    var watchdog: DispatchSourceTimer?
    var signalSources: [DispatchSourceSignal] = []
    var speechRecognizer: SFSpeechRecognizer?
    var speechRequest: SFSpeechAudioBufferRecognitionRequest?
    var speechTask: SFSpeechRecognitionTask?
    var speechRotateAt = Date()
    var lastPartialText = ""
    var stopped = false
    var completion: ((Int32) -> Void)?

    init(_ request: BridgeRequest) {
        self.request = request
        super.init()
    }

    func validateTarget() throws {
        guard let pid = request.pid, pid > 0, let bundle = request.bundleId, !bundle.isEmpty else {
            throw failError("缺少目标应用进程信息")
        }
        guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
              (app.bundleIdentifier ?? "") == bundle else {
            throw failError("所选会议应用已退出或身份已改变")
        }
        if let expectedBirth = request.launchDate, expectedBirth > 0, let actualBirth = processBirth(pid) {
            if abs(actualBirth - expectedBirth) > 0.05 {
                throw failError("所选会议应用进程已重启")
            }
        }
    }

    func setupSpeechIfNeeded() {
        guard request.nativeTranscribe == true else { return }
        guard SFSpeechRecognizer.authorizationStatus() == .authorized else { return }
        let localeId = (request.locale?.isEmpty == false) ? request.locale! : "zh-CN"
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeId)), recognizer.isAvailable else { return }
        self.speechRecognizer = recognizer
        startSpeechTask()
    }

    func startSpeechTask() {
        speechTask?.cancel()
        speechRequest?.endAudio()
        speechTask = nil
        speechRequest = nil
        lastPartialText = ""
        guard let recognizer = speechRecognizer, !stopped else { return }
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        if recognizer.supportsOnDeviceRecognition {
            req.requiresOnDeviceRecognition = true
        }
        speechRequest = req
        speechRotateAt = Date().addingTimeInterval(50)
        speechTask = recognizer.recognitionTask(with: req) { [weak self] result, error in
            guard let self, !self.stopped else { return }
            if let result {
                let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty && (result.isFinal || text != self.lastPartialText) {
                    self.lastPartialText = text
                    emit(["type": "apple-transcript", "text": text, "isFinal": result.isFinal])
                }
                if result.isFinal {
                    self.audioQueue.async { self.startSpeechTask() }
                }
            } else if error != nil {
                self.audioQueue.async {
                    if !self.stopped { self.startSpeechTask() }
                }
            }
        }
    }

    func start() async -> Int32 {
        guard CGPreflightScreenCaptureAccess() else {
            emit(["type": "error", "code": "SCREEN_PERMISSION_REQUIRED", "message": "请在系统设置中允许 Bot Studio 录制屏幕与系统音频"])
            return 1
        }
        do {
            try validateTarget()
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            guard let display = content.displays.first else {
                throw failError("未找到可用显示器以建立单应用音频通道")
            }
            guard let targetApp = content.applications.first(where: { $0.processID == request.pid && $0.bundleIdentifier == request.bundleId }) else {
                throw failError("未能找到目标会议应用实例")
            }
            let filter = SCContentFilter(display: display, including: [targetApp], exceptingWindows: [])
            let config = SCStreamConfiguration()
            config.capturesAudio = true
            config.excludesCurrentProcessAudio = true
            config.captureMicrophone = false
            config.sampleRate = 16000
            config.channelCount = 1
            config.width = 2
            config.height = 2
            config.minimumFrameInterval = CMTime(value: 1, timescale: 1)
            config.queueDepth = 4
            let stream = SCStream(filter: filter, configuration: config, delegate: self)
            self.stream = stream
            try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: audioQueue)
            setupSpeechIfNeeded()
            installControl()
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                stream.startCapture { err in
                    if let err { cont.resume(throwing: err) } else { cont.resume() }
                }
            }
            emit(["type": "started", "pid": targetApp.processID, "bundleId": targetApp.bundleIdentifier, "name": targetApp.applicationName])
            return await withCheckedContinuation { cont in
                self.completion = { code in cont.resume(returning: code) }
            }
        } catch {
            emit(["type": "error", "code": "AUDIO_BRIDGE_CAPTURE_FAILED", "message": error.localizedDescription])
            return 1
        }
    }

    func installControl() {
        DispatchQueue.global(qos: .utility).async { [weak self] in
            var buf = Data()
            while let self, !self.stopped {
                let chunk = FileHandle.standardInput.availableData
                if chunk.isEmpty {
                    self.stop(reason: "parent-eof", exitCode: 0)
                    return
                }
                buf.append(chunk)
                while let nl = buf.firstIndex(of: 10) {
                    let line = String(data: buf[..<nl], encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    buf.removeSubrange(...nl)
                    if line == "stop" {
                        self.stop(reason: "manual", exitCode: 0)
                        return
                    }
                }
            }
        }
        for sig in [SIGTERM, SIGINT, SIGHUP] {
            signal(sig, SIG_IGN)
            let src = DispatchSource.makeSignalSource(signal: sig, queue: audioQueue)
            src.setEventHandler { [weak self] in self?.stop(reason: "signal", exitCode: 0) }
            src.resume()
            signalSources.append(src)
        }
        let timer = DispatchSource.makeTimerSource(queue: audioQueue)
        timer.schedule(deadline: .now() + .milliseconds(500), repeating: .milliseconds(500))
        timer.setEventHandler { [weak self] in
            guard let self, !self.stopped else { return }
            do {
                try self.validateTarget()
                if self.speechRecognizer != nil && Date() >= self.speechRotateAt {
                    self.speechTask?.finish()
                }
            } catch {
                self.stop(reason: "target-lost", exitCode: 0)
            }
        }
        timer.resume()
        watchdog = timer
    }

    func stop(reason: String, exitCode: Int32) {
        audioQueue.async { [weak self] in
            guard let self, !self.stopped else { return }
            self.stopped = true
            self.watchdog?.cancel()
            self.watchdog = nil
            self.signalSources.forEach { $0.cancel() }
            self.signalSources.removeAll()
            self.speechRequest?.endAudio()
            self.speechTask?.cancel()
            self.speechRequest = nil
            self.speechTask = nil
            self.pcmBuffer.resetBytes(in: 0..<self.pcmBuffer.count)
            self.pcmBuffer.removeAll(keepingCapacity: false)
            let finish = {
                emit(["type": "stopped", "reason": reason])
                self.completion?(exitCode)
                self.completion = nil
            }
            if let stream = self.stream {
                self.stream = nil
                stream.stopCapture { _ in finish() }
            } else {
                finish()
            }
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        stop(reason: "stream-error", exitCode: 0)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of outputType: SCStreamOutputType) {
        guard outputType == .audio, !stopped,
              CMSampleBufferIsValid(sampleBuffer), CMSampleBufferDataIsReady(sampleBuffer),
              let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(formatDesc) else { return }
        let frameCount = CMSampleBufferGetNumSamples(sampleBuffer)
        guard frameCount > 0 else { return }
        var asbd = asbdPtr.pointee
        guard let inFormat = AVAudioFormat(streamDescription: &asbd) else { return }
        if converter == nil || converterInputDesc?.mSampleRate != asbd.mSampleRate || converterInputDesc?.mChannelsPerFrame != asbd.mChannelsPerFrame || converterInputDesc?.mFormatFlags != asbd.mFormatFlags {
            converter = AVAudioConverter(from: inFormat, to: targetFormat)
            converterInputDesc = asbd
        }
        guard let converter else { return }
        guard let inBuffer = AVAudioPCMBuffer(pcmFormat: inFormat, frameCapacity: AVAudioFrameCount(frameCount)) else { return }
        inBuffer.frameLength = AVAudioFrameCount(frameCount)
        let copyStatus = CMSampleBufferCopyPCMDataIntoAudioBufferList(
            sampleBuffer,
            at: 0,
            frameCount: Int32(frameCount),
            into: inBuffer.mutableAudioBufferList
        )
        guard copyStatus == noErr else { return }

        let outCapacity = AVAudioFrameCount(ceil(Double(frameCount) * (targetFormat.sampleRate / max(1, inFormat.sampleRate)))) + 64
        guard let outBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outCapacity) else { return }
        var provided = false
        var convError: NSError?
        converter.convert(to: outBuffer, error: &convError) { _, outStatus in
            if provided {
                outStatus.pointee = .noDataNow
                return nil
            }
            provided = true
            outStatus.pointee = .haveData
            return inBuffer
        }
        guard convError == nil, outBuffer.frameLength > 0 else { return }
        if let speechRequest {
            speechRequest.append(outBuffer)
        }
        guard let chPtr = outBuffer.int16ChannelData?[0] else { return }
        let byteLen = Int(outBuffer.frameLength) * 2
        pcmBuffer.append(UnsafeBufferPointer(start: UnsafeRawPointer(chPtr).assumingMemoryBound(to: UInt8.self), count: byteLen))
        while pcmBuffer.count >= frameBytes {
            var frame = pcmBuffer.subdata(in: 0..<frameBytes)
            pcmBuffer.removeSubrange(0..<frameBytes)
            var sumSq: Double = 0
            frame.withUnsafeBytes { raw in
                let samples = raw.bindMemory(to: Int16.self)
                for s in samples {
                    let f = Double(s) / 32768.0
                    sumSq += f * f
                }
            }
            let rms = sqrt(sumSq / 960.0)
            emit(["type": "pcm", "b64": frame.base64EncodedString(), "rms": rms])
            frame.resetBytes(in: 0..<frame.count)
        }
    }
}

final class PcmRingBuffer {
    private let lock = NSLock()
    private var data = Data()
    private let maxBytes: Int
    var eof = false
    var totalReadBytes: Int = 0

    init(maxBytes: Int = 480_000) {
        self.maxBytes = maxBytes
    }

    func canAppend(_ count: Int) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return data.count + count <= maxBytes
    }

    func append(_ chunk: Data) {
        lock.lock()
        data.append(chunk)
        lock.unlock()
    }

    func markEof() {
        lock.lock()
        eof = true
        lock.unlock()
    }

    func isDrained() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return eof && data.isEmpty
    }

    func read(into dest: UnsafeMutablePointer<UInt8>, count: Int) -> Int {
        lock.lock()
        defer { lock.unlock() }
        let avail = min(count, data.count)
        if avail > 0 {
            data.copyBytes(to: dest, count: avail)
            data.removeSubrange(0..<avail)
            totalReadBytes += avail
        }
        return avail
    }
}

final class PlayContext {
    let ring = PcmRingBuffer()
    var unit: AudioComponentInstance?
    var stopped = false
    let lock = NSLock()

    func stopUnit() {
        lock.lock()
        let u = unit
        stopped = true
        unit = nil
        lock.unlock()
        if let u {
            AudioOutputUnitStop(u)
            AudioUnitReset(u, kAudioUnitScope_Global, 0)
            AudioUnitUninitialize(u)
            AudioComponentInstanceDispose(u)
        }
    }
}

let playRenderCallback: AURenderCallback = { inRefCon, _, _, _, inNumberFrames, ioData in
    let ctx = Unmanaged<PlayContext>.fromOpaque(inRefCon).takeUnretainedValue()
    guard let ioData else { return noErr }
    let bufList = UnsafeMutableAudioBufferListPointer(ioData)
    let bytesWanted = Int(inNumberFrames) * 2
    guard let first = bufList.first, let mData = first.mData else { return noErr }
    let dst = mData.assumingMemoryBound(to: UInt8.self)
    let got = ctx.ring.read(into: dst, count: bytesWanted)
    if got < bytesWanted {
        memset(dst.advanced(by: got), 0, bytesWanted - got)
    }
    bufList[0].mDataByteSize = UInt32(bytesWanted)
    return noErr
}

func runPlay(_ request: BridgeRequest) -> Int32 {
    let rate = request.sampleRate ?? 24000
    guard rate >= 8000 && rate <= 48000 else {
        emit(["ok": false, "error": "采样率无效"])
        return 1
    }
    let hasSpecificDevice = !(request.deviceUid ?? "").isEmpty
    var targetDeviceId: AudioDeviceID = 0
    if let uid = request.deviceUid, !uid.isEmpty {
        guard let found = enumerateOutputDevices().first(where: { $0.uid == uid }) else {
            emit(["ok": false, "error": "未找到指定的虚拟麦克风或音频输出设备"])
            return 1
        }
        targetDeviceId = found.id
    }

    var desc = AudioComponentDescription(
        componentType: kAudioUnitType_Output,
        componentSubType: hasSpecificDevice ? kAudioUnitSubType_HALOutput : kAudioUnitSubType_DefaultOutput,
        componentManufacturer: kAudioUnitManufacturer_Apple,
        componentFlags: 0,
        componentFlagsMask: 0
    )
    guard let comp = AudioComponentFindNext(nil, &desc) else {
        emit(["ok": false, "error": "无法创建音频输出组件"])
        return 1
    }
    var unit: AudioComponentInstance?
    guard AudioComponentInstanceNew(comp, &unit) == noErr, let audioUnit = unit else {
        emit(["ok": false, "error": "无法初始化音频输出组件"])
        return 1
    }

    if hasSpecificDevice {
        var dev = targetDeviceId
        let status = AudioUnitSetProperty(
            audioUnit,
            kAudioOutputUnitProperty_CurrentDevice,
            kAudioUnitScope_Global,
            0,
            &dev,
            UInt32(MemoryLayout<AudioDeviceID>.size)
        )
        if status != noErr {
            AudioComponentInstanceDispose(audioUnit)
            emit(["ok": false, "error": "无法绑定目标音频输出设备"])
            return 1
        }
    }

    var asbd = AudioStreamBasicDescription(
        mSampleRate: rate,
        mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
        mBytesPerPacket: 2,
        mFramesPerPacket: 1,
        mBytesPerFrame: 2,
        mChannelsPerFrame: 1,
        mBitsPerChannel: 16,
        mReserved: 0
    )
    let fmtStatus = AudioUnitSetProperty(
        audioUnit,
        kAudioUnitProperty_StreamFormat,
        kAudioUnitScope_Input,
        0,
        &asbd,
        UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    )
    if fmtStatus != noErr {
        AudioComponentInstanceDispose(audioUnit)
        emit(["ok": false, "error": "无法配置音频输出格式"])
        return 1
    }

    let ctx = PlayContext()
    ctx.unit = audioUnit
    var cbStruct = AURenderCallbackStruct(
        inputProc: playRenderCallback,
        inputProcRefCon: Unmanaged.passUnretained(ctx).toOpaque()
    )
    let cbStatus = AudioUnitSetProperty(
        audioUnit,
        kAudioUnitProperty_SetRenderCallback,
        kAudioUnitScope_Input,
        0,
        &cbStruct,
        UInt32(MemoryLayout<AURenderCallbackStruct>.size)
    )
    if cbStatus != noErr || AudioUnitInitialize(audioUnit) != noErr || AudioOutputUnitStart(audioUnit) != noErr {
        ctx.stopUnit()
        emit(["ok": false, "error": "无法启动音频输出单元"])
        return 1
    }

    var sigSources: [DispatchSourceSignal] = []
    for sig in [SIGTERM, SIGINT, SIGHUP] {
        signal(sig, SIG_IGN)
        let src = DispatchSource.makeSignalSource(signal: sig, queue: DispatchQueue.global(qos: .userInteractive))
        src.setEventHandler {
            ctx.stopUnit()
            emit(["ok": true, "interrupted": true, "playedBytes": ctx.ring.totalReadBytes])
            fflush(stdout)
            Darwin._exit(0)
        }
        src.resume()
        sigSources.append(src)
    }

    while true {
        let data = FileHandle.standardInput.readData(ofLength: 4096)
        if data.isEmpty {
            ctx.ring.markEof()
            break
        }
        while !ctx.ring.canAppend(data.count) {
            usleep(10_000)
        }
        ctx.ring.append(data)
    }

    while !ctx.ring.isDrained() {
        usleep(15_000)
    }
    usleep(40_000)
    sigSources.forEach { $0.cancel() }
    ctx.stopUnit()
    emit(["ok": true, "playedBytes": ctx.ring.totalReadBytes])
    return 0
}

@main struct AppAudioBridgeMain {
    static func main() async {
        guard #available(macOS 15.0, *) else {
            emit(["ok": false, "error": "单应用音频通道需要 macOS 15 或更高版本"])
            fflush(stdout)
            Darwin._exit(1)
        }
        guard CommandLine.arguments.count == 2, CommandLine.arguments[1].utf8.count < 8192 else {
            emit(["ok": false, "error": "参数无效"])
            fflush(stdout)
            Darwin._exit(1)
        }
        do {
            let request = try JSONDecoder().decode(BridgeRequest.self, from: Data(CommandLine.arguments[1].utf8))
            switch request.mode {
            case "list":
                await runList()
                fflush(stdout)
                Darwin._exit(0)
            case "capture":
                let cap = AudioStreamCapture(request)
                let code = await cap.start()
                fflush(stdout)
                Darwin._exit(code)
            case "play":
                let code = runPlay(request)
                fflush(stdout)
                Darwin._exit(code)
            default:
                emit(["ok": false, "error": "未知工作模式"])
                fflush(stdout)
                Darwin._exit(1)
            }
        } catch {
            emit(["ok": false, "error": error.localizedDescription])
            fflush(stdout)
            Darwin._exit(1)
        }
    }
}
