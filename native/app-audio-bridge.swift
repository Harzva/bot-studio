import Foundation
import AppKit
import ApplicationServices
import ScreenCaptureKit
import AVFoundation
import CoreAudio
import AudioToolbox
import Speech
import Vision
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
    let meetingCode: String?
    let password: String?
    let wantSubtitles: Bool?
    let wantYuanbao: Bool?
    let wantShareScreen: Bool?
    let x: Double?
    let y: Double?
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

@available(macOS 15.0, *)
struct TMWindowInfo {
    let wid: UInt32
    let pid: pid_t
    let x: Double
    let y: Double
    let w: Double
    let h: Double
    let layer: Int
    let title: String
}

@available(macOS 15.0, *)
func tmAxAttr(_ el: AXUIElement, _ key: String) -> CFTypeRef? {
    AXUIElementSetMessagingTimeout(el, 0.20)
    var val: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, key as CFString, &val) == .success else { return nil }
    return val
}

@available(macOS 15.0, *)
func tmAxString(_ el: AXUIElement, _ key: String) -> String? {
    guard let s = tmAxAttr(el, key) as? String else { return nil }
    let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
}

@available(macOS 15.0, *)
func tmAxSize(_ el: AXUIElement, _ key: String) -> CGSize? {
    guard let raw = tmAxAttr(el, key), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
    let axVal = unsafeBitCast(raw, to: AXValue.self)
    var sz = CGSize.zero
    return (AXValueGetType(axVal) == .cgSize && AXValueGetValue(axVal, .cgSize, &sz)) ? sz : nil
}

@available(macOS 15.0, *)
func tmAxChildren(_ el: AXUIElement) -> [AXUIElement] {
    (tmAxAttr(el, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

@available(macOS 15.0, *)
func findTencentMeetingApps() -> [NSRunningApplication] {
    var seen = Set<pid_t>()
    var apps: [NSRunningApplication] = []
    for app in NSRunningApplication.runningApplications(withBundleIdentifier: "com.tencent.meeting") where !app.isTerminated {
        if seen.insert(app.processIdentifier).inserted { apps.append(app) }
    }
    if apps.isEmpty {
        for app in NSWorkspace.shared.runningApplications where !app.isTerminated {
            let bid = (app.bundleIdentifier ?? "").lowercased()
            let name = app.localizedName ?? ""
            if bid.contains("tencent.meeting") || bid.contains("tencent.voov") || name.contains("腾讯会议") {
                if seen.insert(app.processIdentifier).inserted { apps.append(app) }
            }
        }
    }
    return apps
}

@available(macOS 15.0, *)
func findTencentMeetingWindows(includeFloating: Bool = false) -> [TMWindowInfo] {
    let list = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
    var out: [TMWindowInfo] = []
    for entry in list {
        let owner = (entry[kCGWindowOwnerName as String] as? String) ?? ""
        let layer = (entry[kCGWindowLayer as String] as? Int) ?? 0
        guard (layer == 0 || includeFloating),
              owner.contains("腾讯会议") || owner.lowercased().contains("tencentmeeting") || owner.lowercased().contains("wemeet") else { continue }
        guard let bounds = entry[kCGWindowBounds as String] as? [String: Any],
              let w = (bounds["Width"] as? NSNumber)?.doubleValue,
              let h = (bounds["Height"] as? NSNumber)?.doubleValue,
              w > 80, h > 80,
              let wid = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
              let pid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value else { continue }
        let x = (bounds["X"] as? NSNumber)?.doubleValue ?? 0
        let y = (bounds["Y"] as? NSNumber)?.doubleValue ?? 0
        let title = (entry[kCGWindowName as String] as? String) ?? ""
        out.append(TMWindowInfo(wid: wid, pid: pid, x: x, y: y, w: w, h: h, layer: layer, title: title))
    }
    return out
}

@available(macOS 15.0, *)
func tmIsFloatingPiP(_ w: TMWindowInfo) -> Bool {
    w.w >= 140 && w.w <= 460 && w.h >= 90 && w.h <= 340 && !(abs(w.w - 720) < 4 && abs(w.h - 480) < 4)
}

@available(macOS 15.0, *)
func inspectTencentMeetingMicAX(pid: pid_t, unmuteIfNeeded: Bool) -> (foundMic: Bool, micState: String, hasLargeAXWindow: Bool) {
    let axApp = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(axApp, 0.25)
    var hasLargeAXWindow = false
    if let wins = tmAxAttr(axApp, kAXWindowsAttribute) as? [AXUIElement] {
        for win in wins {
            if let sz = tmAxSize(win, kAXSizeAttribute), sz.width > 800, sz.height > 480 {
                hasLargeAXWindow = true
                break
            }
        }
    }
    var q: [AXUIElement] = [axApp]
    var qi = 0
    let deadline = CFAbsoluteTimeGetCurrent() + 0.35
    while qi < q.count && qi < 100 && CFAbsoluteTimeGetCurrent() < deadline {
        let el = q[qi]; qi += 1
        if tmAxString(el, kAXTitleAttribute) == "mic_button" {
            var state = tmAxString(el, kAXDescriptionAttribute) ?? "mic_button"
            if unmuteIfNeeded && state.contains("解除静音") {
                _ = AXUIElementPerformAction(el, kAXPressAction as CFString)
                state = "unmuted_now"
                usleep(180_000)
            }
            return (true, state, hasLargeAXWindow)
        }
        q.append(contentsOf: tmAxChildren(el))
    }
    return (false, "unknown", hasLargeAXWindow)
}

@available(macOS 15.0, *)
func captureOnScreenRect(_ rect: CGRect, timeoutMs: Int = 2500) async -> CGImage? {
    guard CGPreflightScreenCaptureAccess(), rect.width >= 8, rect.height >= 8 else { return nil }
    if #available(macOS 15.2, *) {
        return await withCheckedContinuation { cont in
            let lock = NSLock()
            var resumed = false
            let finish: (CGImage?) -> Void = { img in
                lock.lock()
                defer { lock.unlock() }
                guard !resumed else { return }
                resumed = true
                cont.resume(returning: img)
            }
            let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated))
            timer.schedule(deadline: .now() + .milliseconds(timeoutMs))
            timer.setEventHandler { finish(nil) }
            timer.resume()
            SCScreenshotManager.captureImage(in: rect) { img, _ in
                timer.cancel()
                finish(img)
            }
        }
    }
    guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) else {
        return nil
    }
    guard let display = content.displays.first(where: { $0.frame.intersects(rect) }) ?? content.displays.first else {
        return nil
    }
    let clipped = rect.intersection(display.frame)
    guard !clipped.isNull, clipped.width >= 8, clipped.height >= 8 else { return nil }
    let filter = SCContentFilter(display: display, excludingWindows: [])
    let config = SCStreamConfiguration()
    config.sourceRect = CGRect(
        x: clipped.minX - display.frame.minX,
        y: clipped.minY - display.frame.minY,
        width: clipped.width,
        height: clipped.height
    )
    config.width = Int(clipped.width * 2)
    config.height = Int(clipped.height * 2)
    config.showsCursor = false
    return await withCheckedContinuation { cont in
        let lock = NSLock()
        var resumed = false
        let finish: (CGImage?) -> Void = { img in
            lock.lock()
            defer { lock.unlock() }
            guard !resumed else { return }
            resumed = true
            cont.resume(returning: img)
        }
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated))
        timer.schedule(deadline: .now() + .milliseconds(timeoutMs))
        timer.setEventHandler { finish(nil) }
        timer.resume()
        SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { img, _ in
            timer.cancel()
            finish(img)
        }
    }
}

struct TMOCRItem {
    let text: String
    let screenX: Double
    let screenY: Double
    let relY: Double
}

@available(macOS 15.0, *)
func ocrOnScreenRect(_ rect: CGRect) async -> [TMOCRItem] {
    let displayRect = CGDisplayBounds(CGMainDisplayID())
    let clipped = rect.intersects(displayRect) ? rect.intersection(displayRect) : rect
    guard clipped.width >= 8, clipped.height >= 8, let img = await captureOnScreenRect(clipped) else { return [] }
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.usesLanguageCorrection = true
    if let supported = try? req.supportedRecognitionLanguages() {
        let preferred = ["zh-Hans", "zh-Hant", "en-US"].filter { supported.contains($0) }
        if !preferred.isEmpty { req.recognitionLanguages = preferred }
    }
    req.automaticallyDetectsLanguage = true
    guard (try? VNImageRequestHandler(cgImage: img, orientation: .up).perform([req])) != nil else { return [] }
    var out: [TMOCRItem] = []
    for obs in req.results ?? [] {
        guard let top = obs.topCandidates(1).first else { continue }
        let text = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { continue }
        let box = obs.boundingBox
        let screenX = Double(clipped.minX) + Double(box.midX) * Double(clipped.width)
        let screenY = Double(clipped.minY) + (1.0 - Double(box.midY)) * Double(clipped.height)
        out.append(TMOCRItem(
            text: text,
            screenX: screenX,
            screenY: screenY,
            relY: screenY - Double(rect.minY)
        ))
    }
    return out
}

func tmMoveAndClick(x: Double, y: Double) {
    let pt = CGPoint(x: x, y: y)
    CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(80_000)
    if let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left),
       let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) {
        down.post(tap: .cghidEventTap)
        usleep(45_000)
        up.post(tap: .cghidEventTap)
    }
}

func tmDoubleClick(x: Double, y: Double) {
    let pt = CGPoint(x: x, y: y)
    CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(100_000)
    for clickIdx in 1...2 {
        if let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left),
           let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) {
            down.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
            up.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
            down.post(tap: .cghidEventTap)
            usleep(45_000)
            up.post(tap: .cghidEventTap)
            usleep(60_000)
        }
    }
}

func tmPostKey(keyCode: CGKeyCode, flags: CGEventFlags = []) {
    if let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true),
       let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false) {
        down.flags = flags
        up.flags = flags
        down.post(tap: .cghidEventTap)
        usleep(35_000)
        up.post(tap: .cghidEventTap)
    }
}

@available(macOS 15.0, *)
func detectTencentMeetingState() async -> (running: Bool, pid: pid_t?, launchDate: Double, inMeeting: Bool, needsPassword: Bool, pwdWin: TMWindowInfo?, pwdFieldPt: (Double, Double)?, joinBtnPt: (Double, Double)?, mainWin: TMWindowInfo?, micState: String) {
    let apps = findTencentMeetingApps()
    guard let app = apps.first else {
        return (false, nil, 0, false, false, nil, nil, nil, nil, "unknown")
    }
    let pid = app.processIdentifier
    let birth = processBirth(pid) ?? 0
    let wins = findTencentMeetingWindows(includeFloating: true).filter { $0.pid == pid }
    let largeWin = wins.first(where: { $0.layer == 0 && $0.w > 800 && $0.h > 480 })
    let pipWin = wins.first(where: { tmIsFloatingPiP($0) })
    let axInfo = inspectTencentMeetingMicAX(pid: pid, unmuteIfNeeded: false)
    if largeWin != nil || pipWin != nil || axInfo.foundMic || axInfo.hasLargeAXWindow {
        return (true, pid, birth, true, false, nil, nil, nil, largeWin, axInfo.micState)
    }
    // Check smaller on-screen windows (e.g., password dialog or join confirmation) via non-blocking on-screen rect OCR
    for w in wins where w.w >= 240 && w.h >= 140 {
        let rect = CGRect(x: w.x, y: w.y, width: w.w, height: w.h)
        let items = await ocrOnScreenRect(rect)
        let txt = items.map(\.text).joined(separator: " ")
        if txt.contains("入会密码") || txt.contains("请输入会议密码") {
            let field = items.first(where: { $0.text.contains("请输入会议密码") })
            let btn = items.first(where: { $0.text.contains("进入会议") || $0.text.contains("加入会议") })
            let fpt = field.map { ($0.screenX, $0.screenY) } ?? (w.x + w.w * 0.5, w.y + w.h * 0.376)
            let bpt = btn.map { ($0.screenX, $0.screenY) } ?? (w.x + w.w * 0.80, w.y + w.h * 0.89)
            return (true, pid, birth, false, true, w, fpt, bpt, nil, axInfo.micState)
        }
        if txt.contains("结束会议") || txt.contains("离开会议") || txt.contains("解除静音") || txt.contains("元宝笔记") {
            return (true, pid, birth, true, false, nil, nil, nil, w, axInfo.micState)
        }
    }
    return (true, pid, birth, false, false, nil, nil, nil, nil, axInfo.micState)
}

@available(macOS 15.0, *)
func runTMState() async -> Int32 {
    let st = await detectTencentMeetingState()
    var payload: [String: Any] = [
        "ok": true,
        "running": st.running,
        "pid": st.pid as Any,
        "launchDate": st.launchDate,
        "inMeeting": st.inMeeting,
        "needsPassword": st.needsPassword,
        "micState": st.micState,
        "screenPermission": CGPreflightScreenCaptureAccess()
    ]
    if let mw = st.mainWin {
        payload["windowId"] = mw.wid
        payload["bounds"] = ["x": mw.x, "y": mw.y, "width": mw.w, "height": mw.h]
    }
    emit(payload)
    return 0
}

@available(macOS 15.0, *)
func setupTencentMeetingControls(wantSubtitles: Bool, wantYuanbao: Bool, wantShareScreen: Bool = false) async -> [String: Any] {
    guard let app = findTencentMeetingApps().first else {
        return ["ok": false, "error": "tencent_meeting_not_running", "inMeeting": false, "yuanbaoEnabled": false, "subtitlesEnabled": false, "sharingScreen": false]
    }
    let pid = app.processIdentifier
    _ = app.unhide()
    let allTmWinsPre = findTencentMeetingWindows(includeFloating: true).filter { $0.pid == pid }
    let alreadySharingBar = allTmWinsPre.contains(where: { $0.h <= 60 && $0.w >= 200 })
    var wins = findTencentMeetingWindows(includeFloating: false).filter { $0.pid == pid }
    if wins.first(where: { $0.w > 800 && $0.h > 480 }) == nil {
        if alreadySharingBar {
            return ["ok": true, "inMeeting": true, "pid": pid, "sharingScreen": true, "yuanbaoEnabled": true, "subtitlesEnabled": true, "micState": "unknown"]
        }
        _ = app.activate(options: [.activateIgnoringOtherApps])
        let axApp = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(axApp, 0.35)
        if let axWins = tmAxAttr(axApp, kAXWindowsAttribute) as? [AXUIElement] {
            for axw in axWins {
                var minRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(axw, kAXMinimizedAttribute as CFString, &minRef) == .success, (minRef as? Bool) == true {
                    _ = AXUIElementSetAttributeValue(axw, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                    usleep(200_000)
                }
            }
        }
        if let pip = findTencentMeetingWindows(includeFloating: true).first(where: { $0.pid == pid && tmIsFloatingPiP($0) }) {
            tmDoubleClick(x: pip.x + pip.w * 0.5, y: pip.y + pip.h * 0.45)
            usleep(850_000)
            wins = findTencentMeetingWindows(includeFloating: false).filter { $0.pid == pid }
        }
    }
    guard var mainMeeting = wins.first(where: { $0.w > 800 && $0.h > 480 }) else {
        return ["ok": false, "error": "no_active_meeting_window", "inMeeting": false, "yuanbaoEnabled": false, "subtitlesEnabled": false, "sharingScreen": alreadySharingBar]
    }
    _ = app.unhide()
    _ = app.activate(options: [.activateIgnoringOtherApps])
    let axApp = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(axApp, 0.35)
    if let axWins = tmAxAttr(axApp, kAXWindowsAttribute) as? [AXUIElement] {
        for axw in axWins {
            if let sz = tmAxSize(axw, kAXSizeAttribute), abs(Double(sz.width) - mainMeeting.w) <= 8.0 && abs(Double(sz.height) - mainMeeting.h) <= 8.0 {
                if mainMeeting.x < 10.0 || mainMeeting.y < 30.0 {
                    var targetPt = CGPoint(x: max(80.0, mainMeeting.x), y: max(60.0, mainMeeting.y))
                    if let posVal = AXValueCreate(.cgPoint, &targetPt) {
                        _ = AXUIElementSetAttributeValue(axw, kAXPositionAttribute as CFString, posVal)
                        usleep(180_000)
                        if let refreshed = findTencentMeetingWindows(includeFloating: false).first(where: { $0.pid == pid && $0.wid == mainMeeting.wid }) {
                            mainMeeting = refreshed
                        }
                    }
                }
                _ = AXUIElementSetAttributeValue(axw, kAXMainAttribute as CFString, kCFBooleanTrue)
                _ = AXUIElementPerformAction(axw, kAXRaiseAction as CFString)
                break
            }
        }
    }
    usleep(240_000)

    let axRes = inspectTencentMeetingMicAX(pid: pid, unmuteIfNeeded: true)
    // Wake bottom toolbar in case auto-hidden
    CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: max(40.0, mainMeeting.x) + mainMeeting.w * 0.45, y: mainMeeting.y + mainMeeting.h - 28.0), mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(350_000)

    var yuanbaoEnabled = false
    var subtitlesEnabled = false
    var sharingScreen = alreadySharingBar
    let toolbarRect = CGRect(x: mainMeeting.x, y: mainMeeting.y, width: mainMeeting.w, height: mainMeeting.h)

    // Clear any lingering host-permission modal before checking toolbar items
    var initialItems = await ocrOnScreenRect(toolbarRect)
    let initialTxt = initialItems.map(\.text).joined(separator: " ")
    if initialTxt.contains("请求主持人开启") {
        if wantSubtitles, let sendBtn = initialItems.first(where: { $0.text == "发送请求" }) {
            tmMoveAndClick(x: sendBtn.screenX, y: sendBtn.screenY)
            usleep(450_000)
        } else if let cancelBtn = initialItems.first(where: { $0.text == "取消" }) {
            tmMoveAndClick(x: cancelBtn.screenX, y: cancelBtn.screenY)
            usleep(300_000)
        }
        initialItems = await ocrOnScreenRect(toolbarRect)
    }

    let shareBtn = initialItems.first(where: { $0.text.contains("共享屏幕") && $0.relY >= mainMeeting.h * 0.75 })

    if wantYuanbao {
        let fullTxt = initialItems.map(\.text).joined(separator: " ")
        if fullTxt.contains("元宝会议助手") || fullTxt.contains("会议概览") || fullTxt.contains("持续总结") || fullTxt.contains("洞察讨论观点") || fullTxt.contains("正在听") {
            yuanbaoEnabled = true
        } else if let yb = initialItems.first(where: { $0.text.contains("元宝笔记") && $0.relY >= mainMeeting.h * 0.75 }) {
            tmMoveAndClick(x: yb.screenX, y: yb.screenY - 12.0)
            usleep(750_000)
            yuanbaoEnabled = true
        } else if let sb = shareBtn {
            tmMoveAndClick(x: sb.screenX + 376.0, y: sb.screenY - 16.0)
            usleep(750_000)
            yuanbaoEnabled = true
        }
    }

    if wantSubtitles {
        let items2 = await ocrOnScreenRect(toolbarRect)
        let fullTxt2 = items2.map(\.text).joined(separator: " ")
        let transcriptPanelOpen = fullTxt2.contains("实时转写") || (fullTxt2.contains("逐字稿") && (fullTxt2.contains("导出") || fullTxt2.contains("全部发言")))
        if fullTxt2.contains("关闭字幕") || fullTxt2.contains("关闭宇幕") || transcriptPanelOpen {
            subtitlesEnabled = true
        } else {
            let sb2 = items2.first(where: { $0.text.contains("共享屏幕") && $0.relY >= mainMeeting.h * 0.75 }) ?? shareBtn
            var appClickPt: (Double, Double)? = nil
            if let appBtn = items2.first(where: { $0.text.contains("应用") && $0.relY >= mainMeeting.h * 0.75 }) {
                appClickPt = (appBtn.screenX, appBtn.screenY - 12.0)
            } else if let sb2 {
                appClickPt = (sb2.screenX + 438.0, sb2.screenY - 16.0)
            }
            if let pt = appClickPt {
                tmMoveAndClick(x: pt.0, y: pt.1)
                usleep(650_000)
                let popWins = findTencentMeetingWindows(includeFloating: true).filter { $0.pid == pid && $0.wid != mainMeeting.wid && $0.w < 900 && $0.h < 800 }
                var handled = false
                for pw in popWins {
                    let pe = await ocrOnScreenRect(CGRect(x: pw.x, y: pw.y, width: pw.w, height: pw.h))
                    if pe.contains(where: { $0.text.contains("关闭字幕") || $0.text.contains("关闭宇幕") }) {
                        subtitlesEnabled = true
                        handled = true
                        tmPostKey(keyCode: 53)
                        usleep(200_000)
                        break
                    }
                    if let openSub = pe.first(where: { $0.text.contains("开启字幕") || $0.text.contains("开启宇幕") }) {
                        tmMoveAndClick(x: openSub.screenX, y: openSub.screenY - 4.0)
                        usleep(500_000)
                        subtitlesEnabled = true
                        handled = true
                        break
                    }
                }
                if !handled {
                    tmPostKey(keyCode: 53)
                    usleep(180_000)
                }
            }
        }
    }

    if wantShareScreen && !sharingScreen {
        let items3 = await ocrOnScreenRect(toolbarRect)
        let sb3 = items3.first(where: { $0.text.contains("共享屏幕") && $0.relY >= mainMeeting.h * 0.75 }) ?? shareBtn
        let sharePt: (Double, Double) = sb3.map { ($0.screenX, $0.screenY - 16.0) } ?? (mainMeeting.x + 362.0, mainMeeting.y + mainMeeting.h - 32.0)
        tmMoveAndClick(x: sharePt.0, y: sharePt.1)
        usleep(950_000)
        let pickerWins = findTencentMeetingWindows(includeFloating: true).filter { $0.pid == pid && $0.wid != mainMeeting.wid && $0.w >= 500 && $0.h >= 350 }
        var confirmedPicker = false
        for pw in pickerWins {
            let pe = await ocrOnScreenRect(CGRect(x: pw.x, y: pw.y, width: pw.w, height: pw.h))
            if let confirmBtn = pe.first(where: { $0.text.contains("确认共享") || $0.text.contains("开始共享") }) {
                tmMoveAndClick(x: confirmBtn.screenX, y: confirmBtn.screenY)
                confirmedPicker = true
                break
            }
        }
        if !confirmedPicker {
            tmPostKey(keyCode: 36)
        }
        usleep(900_000)
        let postWins = findTencentMeetingWindows(includeFloating: true).filter { $0.pid == pid }
        sharingScreen = postWins.contains(where: { $0.h <= 60 && $0.w >= 200 }) || confirmedPicker
    }

    return [
        "ok": true,
        "inMeeting": true,
        "pid": pid,
        "windowId": mainMeeting.wid,
        "yuanbaoEnabled": yuanbaoEnabled,
        "subtitlesEnabled": subtitlesEnabled,
        "sharingScreen": sharingScreen,
        "micState": axRes.micState
    ]
}

@available(macOS 15.0, *)
func runTMSetup(_ request: BridgeRequest) async -> Int32 {
    let res = await setupTencentMeetingControls(
        wantSubtitles: request.wantSubtitles != false,
        wantYuanbao: request.wantYuanbao != false,
        wantShareScreen: request.wantShareScreen == true
    )
    emit(res)
    return (res["ok"] as? Bool) == true ? 0 : 1
}

@available(macOS 15.0, *)
func runTMJoin(_ request: BridgeRequest) async -> Int32 {
    let wantSub = request.wantSubtitles != false
    let wantYb = request.wantYuanbao != false
    let wantShare = request.wantShareScreen == true
    var st = await detectTencentMeetingState()
    if st.inMeeting {
        let setupRes = await setupTencentMeetingControls(wantSubtitles: wantSub, wantYuanbao: wantYb, wantShareScreen: wantShare)
        var out = setupRes
        out["alreadyInMeeting"] = true
        out["joined"] = true
        out["inMeeting"] = true
        out["meetingCode"] = (request.meetingCode ?? "").filter(\.isNumber)
        emit(out)
        return 0
    }
    let code = (request.meetingCode ?? "").filter(\.isNumber)
    let pwd = (request.password ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if !st.needsPassword && !code.isEmpty, let url = URL(string: "wemeet://page/inmeeting?meeting_code=\(code)") {
        _ = NSWorkspace.shared.open(url)
        usleep(2_200_000)
        st = await detectTencentMeetingState()
    }
    if !st.inMeeting && !st.needsPassword {
        for w in findTencentMeetingWindows(includeFloating: false) where !w.title.isEmpty || abs(w.w - 720) > 4 {
            let items = await ocrOnScreenRect(CGRect(x: w.x, y: w.y, width: w.w, height: w.h))
            let txt = items.map(\.text).joined(separator: " ")
            if !txt.contains("快速会议"),
               let hit = items.first(where: { $0.text.contains("使用电脑音频") || $0.text.contains("进入会议") || $0.text.contains("加入会议") }) {
                if let app = NSRunningApplication(processIdentifier: w.pid) {
                    _ = app.unhide()
                    _ = app.activate(options: [.activateIgnoringOtherApps])
                }
                usleep(180_000)
                tmMoveAndClick(x: hit.screenX, y: hit.screenY)
                usleep(2_000_000)
                st = await detectTencentMeetingState()
                break
            }
        }
    }
    if st.needsPassword, let pw = st.pwdWin {
        if pwd.isEmpty {
            emit([
                "ok": true,
                "joined": false,
                "needsPassword": true,
                "inMeeting": false,
                "meetingCode": code,
                "passwordWindowId": pw.wid
            ])
            return 0
        }
        if let app = NSRunningApplication(processIdentifier: pw.pid) {
            _ = app.unhide()
            _ = app.activate(options: [.activateIgnoringOtherApps])
        }
        usleep(250_000)
        if let fpt = st.pwdFieldPt {
            tmMoveAndClick(x: fpt.0, y: fpt.1)
            usleep(150_000)
            let pb = NSPasteboard.general
            let orig = pb.string(forType: .string)
            pb.clearContents()
            pb.setString(pwd, forType: .string)
            tmPostKey(keyCode: 0, flags: .maskCommand) // Cmd+A
            usleep(50_000)
            tmPostKey(keyCode: 9, flags: .maskCommand) // Cmd+V
            usleep(250_000)
            pb.clearContents()
            if let orig { pb.setString(orig, forType: .string) }
        }
        if let bpt = st.joinBtnPt {
            tmMoveAndClick(x: bpt.0, y: bpt.1)
            usleep(2_600_000)
        }
        st = await detectTencentMeetingState()
    }
    var setupRes: [String: Any] = [:]
    if st.inMeeting {
        setupRes = await setupTencentMeetingControls(wantSubtitles: wantSub, wantYuanbao: wantYb, wantShareScreen: wantShare)
    }
    emit([
        "ok": true,
        "alreadyInMeeting": false,
        "joined": st.inMeeting,
        "needsPassword": st.needsPassword,
        "inMeeting": st.inMeeting,
        "meetingCode": code,
        "meetingSetup": setupRes,
        "yuanbaoEnabled": setupRes["yuanbaoEnabled"] ?? false,
        "subtitlesEnabled": setupRes["subtitlesEnabled"] ?? false,
        "sharingScreen": setupRes["sharingScreen"] ?? false,
        "micState": setupRes["micState"] ?? st.micState
    ])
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
            case "tm-state":
                let code = await runTMState()
                fflush(stdout)
                Darwin._exit(code)
            case "tm-setup":
                let code = await runTMSetup(request)
                fflush(stdout)
                Darwin._exit(code)
            case "tm-join":
                let code = await runTMJoin(request)
                fflush(stdout)
                Darwin._exit(code)
            case "ui-click":
                if let bundleId = request.bundleId, !bundleId.isEmpty,
                   let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first {
                    _ = app.unhide()
                    _ = app.activate(options: [.activateIgnoringOtherApps])
                    usleep(120_000)
                }
                if let x = request.x, let y = request.y {
                    tmMoveAndClick(x: x, y: y)
                    usleep(150_000)
                    emit(["ok": true, "x": x, "y": y])
                } else {
                    emit(["ok": false, "error": "missing_xy"])
                }
                fflush(stdout)
                Darwin._exit(0)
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
