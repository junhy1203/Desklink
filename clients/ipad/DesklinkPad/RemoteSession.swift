import AVFoundation
import AudioToolbox
import Foundation
import SwiftUI
@preconcurrency import WebRTC

enum RemoteTarget: Identifiable {
    case cloud(DesklinkDevice)
    case local(URL, invite: String)
    #if DEBUG && targetEnvironment(simulator)
    case simulatorLoopback
    #endif

    var id: String {
        switch self {
        case .cloud(let device): return device.id
        case .local(let url, _): return url.absoluteString
        #if DEBUG && targetEnvironment(simulator)
        case .simulatorLoopback: return "simulator-loopback"
        #endif
        }
    }
    var title: String {
        switch self {
        case .cloud(let device): return device.name
        case .local(let url, _): return url.host ?? "Windows"
        #if DEBUG && targetEnvironment(simulator)
        case .simulatorLoopback: return "Simulator loopback"
        #endif
        }
    }
}

private struct SignalDescription: Codable {
    let type: String
    let sdp: String
}

private struct SignalCandidate: Codable, Hashable {
    let candidate: String
    let sdpMid: String?
    let sdpMLineIndex: Int32?
    var payload: [String: Any] {
        var result: [String: Any] = ["candidate": candidate]
        if let sdpMid { result["sdpMid"] = sdpMid }
        if let sdpMLineIndex { result["sdpMLineIndex"] = sdpMLineIndex }
        return result
    }
}

private struct CloudSignalState: Decodable {
    let answer: SignalDescription?
    let candidates: [SignalCandidate]?
}

private struct DirectSignalState: Decodable {
    let answer: SignalDescription?
    let pending: String?
    let error: String?
}

private struct IceResponse: Decodable {
    struct Server: Decodable {
        let urls: [String]
        let username: String?
        let credential: String?
    }
    let iceServers: [Server]
}

struct RemoteDisplay: Identifiable, Decodable {
    let id: String
    let number: Int
    let width: Int
    let height: Int
}

private final class DirectSocketDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

// The default WebRTC device uses VoiceProcessingIO and enables its microphone
// bus during playout initialization. Desklink only plays audio from the host.
private final class PlaybackAudioDevice: NSObject, RTCAudioDevice {
    private var delegate: RTCAudioDeviceDelegate?
    private var unit: AUAudioUnit?
    private let session = AVAudioSession.sharedInstance()

    let deviceInputSampleRate = 48_000.0
    let inputIOBufferDuration = 0.01
    let inputNumberOfChannels = 1
    let inputLatency = 0.0
    let deviceOutputSampleRate = 48_000.0
    let outputNumberOfChannels = 2
    var outputIOBufferDuration: TimeInterval { max(0.01, session.ioBufferDuration) }
    var outputLatency: TimeInterval { session.outputLatency }
    var isInitialized: Bool { delegate != nil }
    var isPlayoutInitialized: Bool { unit != nil }
    private(set) var isPlaying = false
    let isRecordingInitialized = false
    let isRecording = false

    func initialize(with delegate: RTCAudioDeviceDelegate) -> Bool {
        self.delegate = delegate
        return true
    }

    func initializePlayout() -> Bool {
        if unit != nil { return true }
        guard let delegate, let format = AVAudioFormat(commonFormat: .pcmFormatInt16,
            sampleRate: deviceOutputSampleRate, channels: 2, interleaved: true) else { return false }
        do {
            let component = AudioComponentDescription(componentType: kAudioUnitType_Output,
                componentSubType: kAudioUnitSubType_RemoteIO, componentManufacturer: kAudioUnitManufacturer_Apple,
                componentFlags: 0, componentFlagsMask: 0)
            let output = try AUAudioUnit(componentDescription: component)
            output.isInputEnabled = false
            output.isOutputEnabled = true
            try output.inputBusses[0].setFormat(format)
            let pull = delegate.getPlayoutData
            output.outputProvider = { flags, timestamp, frameCount, bus, buffers in
                pull(flags, timestamp, bus, frameCount, buffers)
            }
            unit = output
            return true
        } catch { return false }
    }

    func startPlayout() -> Bool {
        if isPlaying { return true }
        guard let unit else { return false }
        do {
            try session.setCategory(.playback, mode: .default, options: .mixWithOthers)
            try session.setActive(true)
            try unit.allocateRenderResources()
            try unit.startHardware()
            isPlaying = true
            return true
        } catch {
            if unit.renderResourcesAllocated { unit.deallocateRenderResources() }
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
            return false
        }
    }

    func stopPlayout() -> Bool {
        guard isPlaying, let unit else { return true }
        unit.stopHardware()
        unit.deallocateRenderResources()
        delegate?.notifyAudioOutputInterrupted()
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        isPlaying = false
        return true
    }

    func initializeRecording() -> Bool { false }
    func startRecording() -> Bool { false }
    func stopRecording() -> Bool { true }

    func terminateDevice() -> Bool {
        _ = stopPlayout()
        unit = nil
        delegate = nil
        return true
    }
}

@MainActor
final class RemoteSession: NSObject, ObservableObject {
    private static let factory: RTCPeerConnectionFactory = {
        RTCInitializeSSL()
        return RTCPeerConnectionFactory(encoderFactory: RTCDefaultVideoEncoderFactory(),
                                        decoderFactory: RTCDefaultVideoDecoderFactory(),
                                        audioDevice: PlaybackAudioDevice())
    }()

    @Published private(set) var status = "연결 준비 중"
    @Published private(set) var failed = false
    @Published private(set) var replaceSession: String?
    @Published private(set) var track: RTCVideoTrack?
    @Published var mediaSize = CGSize.zero
    @Published private(set) var fps: Double?
    @Published private(set) var mbps: Double?
    @Published private(set) var rtt: Double?
    @Published private(set) var route: String?
    @Published private(set) var displays: [RemoteDisplay] = []
    @Published var toolNotice: String?
    @Published private(set) var audioEnabled = false
    private var peer: RTCPeerConnection?
    private var control: RTCDataChannel?
    private var motion: RTCDataChannel?
    private var tuning: RTCDataChannel?
    private var tools: RTCDataChannel?
    private var sound: RTCDataChannel?
    private var socketTransport: URLSession?
    private var socket: URLSessionWebSocketTask?
    private var work: Task<Void, Never>?
    private var pendingClose: Task<Void, Never>?
    private var stats: Task<Void, Never>?
    private var recovery: Task<Void, Never>?
    private var firstFrameDeadline: Task<Void, Never>?
    private var cloudSession: String?
    private var candidates: [SignalCandidate] = []
    private var received = Set<SignalCandidate>()
    private var generation = 0
    private var sequence: UInt32 = 0
    private var pendingPointer: (x: Int32, y: Int32)?
    private var toolID = 0
    private var receivedVideo = false
    private var targetFPS = 60
    private var targetMbps = 12
    private var sentFPS = 0
    private var sentMbps = 0
    private var lastStats: (frames: Double, bytes: Double, collected: Date)?
    private var directory: DesklinkDirectory?
    private let target: RemoteTarget

    init(target: RemoteTarget) { self.target = target }

    func start(directory: DesklinkDirectory, replacing: String? = nil) {
        stop()
        self.directory = directory
        status = "연결 준비 중"
        failed = false
        replaceSession = nil
        sequence = 0
        candidates = []
        received = []
        let expected = generation
        let previousClose = pendingClose
        work = Task { [weak self] in
            guard let self else { return }
            do {
                await previousClose?.value
                try Task.checkCancellation()
                self.pendingClose = nil
                try await self.connect(directory: directory, replacing: replacing, generation: expected)
            } catch is CancellationError {
            } catch let error as DesklinkFailure {
                guard self.generation == expected else { return }
                self.fail(error.localizedDescription)
                if case let .busy(replaceSession) = error { self.replaceSession = replaceSession }
            } catch {
                if self.generation == expected { self.fail(error.localizedDescription) }
            }
        }
    }

    private func connect(directory: DesklinkDirectory, replacing: String?, generation expected: Int) async throws {
        let config = RTCConfiguration()
        config.sdpSemantics = .unifiedPlan
        if case .cloud(let device) = target {
            let ice: IceResponse = try await directory.call("ice-config", ["device": device.id])
            config.iceServers = ice.iceServers.map { RTCIceServer(urlStrings: $0.urls, username: $0.username, credential: $0.credential) }
        }
        guard generation == expected else { throw CancellationError() }
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        let factory = Self.factory
        guard let pc = factory.peerConnection(with: config, constraints: constraints, delegate: self)
        else { throw DesklinkFailure.response }
        peer = pc
        let receive = RTCRtpTransceiverInit()
        receive.direction = .recvOnly
        guard let video = pc.addTransceiver(of: .video, init: receive) else { throw DesklinkFailure.response }
        let capabilities = factory.rtpReceiverCapabilities(forKind: "video").codecs
        let h264 = capabilities.filter {
            $0.name.uppercased() == "H264" && $0.parameters["packetization-mode"] == "1"
        }
        guard !h264.isEmpty else { throw DesklinkFailure.response }
        let recoveryCodecs = capabilities.filter { ["RTX", "RED", "ULPFEC"].contains($0.name.uppercased()) }
        video.setCodecPreferences(h264 + recoveryCodecs)
        _ = pc.addTransceiver(of: .audio, init: receive)
        control = channel(pc, name: "control")
        motion = channel(pc, name: "motion", reliable: false)
        tuning = channel(pc, name: "quality")
        tools = channel(pc, name: "session-tools")
        sound = channel(pc, name: "sound")
        guard control != nil, motion != nil else { throw DesklinkFailure.response }
        let offer: RTCSessionDescription = try await withCheckedThrowingContinuation { continuation in
            pc.offer(for: constraints) { @Sendable description, error in
                if let description { continuation.resume(returning: description) }
                else { continuation.resume(throwing: error ?? DesklinkFailure.response) }
            }
        }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            pc.setLocalDescription(offer) { @Sendable error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
        guard generation == expected else { throw CancellationError() }
        switch target {
        case .cloud(let device):
            try await connectCloud(directory, pc: pc, device: device, replacing: replacing, generation: expected)
        case .local(let url, let invite): try await connectDirect(pc: pc, url: url, invite: invite, generation: expected)
        #if DEBUG && targetEnvironment(simulator)
        case .simulatorLoopback: try await simulatorLoopback(pc)
        #endif
        }
    }

    private func channel(_ pc: RTCPeerConnection, name: String, reliable: Bool = true) -> RTCDataChannel? {
        let config = RTCDataChannelConfiguration()
        if !reliable {
            config.isOrdered = false
            config.maxRetransmits = 0
        }
        let channel = pc.dataChannel(forLabel: name, configuration: config)
        channel?.delegate = self
        return channel
    }

    private var quality: [String: Any] {
        ["fps": targetFPS, "mbps": targetMbps, "preset": 2, "width": 0, "height": 0, "hideCursor": false]
    }

    private var offerQuality: [String: Any] {
        sentFPS = targetFPS
        sentMbps = targetMbps
        return quality
    }

    private func connectCloud(_ directory: DesklinkDirectory, pc: RTCPeerConnection, device: DesklinkDevice, replacing: String?,
                              generation expected: Int) async throws {
        guard let sdp = pc.localDescription?.sdp else { throw DesklinkFailure.response }
        struct OfferResponse: Decodable { let session: String }
        var request: [String: Any] = [
            "device": device.id, "offer": ["version": 1, "trickle": true, "SDP": ["type": "offer", "sdp": sdp], "quality": offerQuality]
        ]
        if let replacing { request["replace"] = replacing }
        let retryUntil = Date().addingTimeInterval(25)
        var offer: OfferResponse
        while true {
            try Task.checkCancellation()
            do {
                offer = try await directory.call("offer", request)
                break
            } catch DesklinkFailure.busy(let replaceSession) where replaceSession == nil && Date() < retryUntil {
                status = "이전 연결이 종료되기를 기다리는 중"
                try await Task.sleep(nanoseconds: 1_500_000_000)
            } catch DesklinkFailure.unavailable where Date() < retryUntil {
                status = "연결 서버 응답을 다시 기다리는 중"
                try await Task.sleep(nanoseconds: 1_500_000_000)
            }
        }
        guard generation == expected else {
            _ = try? await directory.send("close", ["session": offer.session])
            throw CancellationError()
        }
        cloudSession = offer.session
        status = "호스트 승인 대기"
        var start = 0, answered = false
        let deadline = Date().addingTimeInterval(55)
        var lastSuccess = Date()
        while generation == expected {
            try Task.checkCancellation()
            if !answered && Date() > deadline { throw DesklinkFailure.timeout }
            let batch = candidates.dropFirst(start).map(\.payload)
            let signal: CloudSignalState
            do {
                signal = try await directory.call("state", ["session": offer.session, "candidates": batch])
                lastSuccess = Date()
            } catch let error as URLError where Date().timeIntervalSince(lastSuccess) < 8 && error.code != .cancelled {
                try await Task.sleep(nanoseconds: 650_000_000)
                continue
            } catch DesklinkFailure.unavailable where Date().timeIntervalSince(lastSuccess) < 8 {
                try await Task.sleep(nanoseconds: 650_000_000)
                continue
            }
            guard generation == expected else { throw CancellationError() }
            start += batch.count
            if let answer = signal.answer, !answered {
                try await apply(answer, pc: pc)
                answered = true
            }
            if answered {
                for c in signal.candidates ?? [] where !c.candidate.isEmpty && received.insert(c).inserted {
                    let candidate = RTCIceCandidate(sdp: c.candidate, sdpMLineIndex: c.sdpMLineIndex ?? 0, sdpMid: c.sdpMid)
                    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                        pc.add(candidate, completionHandler: { @Sendable _ in continuation.resume() })
                    }
                }
            }
            try await Task.sleep(nanoseconds: receivedVideo ? 2_000_000_000 : 350_000_000)
        }
    }

    private func connectDirect(pc: RTCPeerConnection, url: URL, invite: String, generation expected: Int) async throws {
        let deadline = Date().addingTimeInterval(6)
        while pc.iceGatheringState != .complete && Date() < deadline {
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        guard generation == expected, pc.iceGatheringState == .complete,
              let sdp = pc.localDescription?.sdp else { throw DesklinkFailure.timeout }
        var target = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        target.scheme = "wss"
        target.path = "/session"
        guard let endpoint = target.url else { throw DesklinkFailure.response }
        var request = URLRequest(url: endpoint)
        request.setValue(String(url.absoluteString.dropLast()), forHTTPHeaderField: "Origin")
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.timeoutIntervalForRequest = 55
        let transport = URLSession(configuration: config, delegate: DirectSocketDelegate(), delegateQueue: nil)
        socketTransport = transport
        let socket = transport.webSocketTask(with: request)
        socket.maximumMessageSize = 256 * 1024
        self.socket = socket
        socket.resume()
        let data = try JSONSerialization.data(withJSONObject: [
            "version": 1, "code": invite, "SDP": ["type": "offer", "sdp": sdp], "quality": offerQuality
        ])
        try await socket.send(.string(String(decoding: data, as: UTF8.self)))
        status = "호스트 승인 대기"
        var answered = false
        while generation == expected {
            let message = try await socket.receive()
            guard generation == expected else { throw CancellationError() }
            guard case .string(let text) = message else { throw DesklinkFailure.response }
            let signal = try JSONDecoder().decode(DirectSignalState.self, from: Data(text.utf8))
            if let error = signal.error { throw DesklinkFailure.direct(error) }
            if let pending = signal.pending { status = "호스트 승인 대기 · " + String(pending.prefix(16)) }
            if let answer = signal.answer, !answered {
                try await apply(answer, pc: pc)
                answered = true
            }
        }
    }

    private func apply(_ description: SignalDescription, pc: RTCPeerConnection) async throws {
        guard description.type == "answer", description.sdp.utf8.count <= 128 * 1024 else { throw DesklinkFailure.response }
        status = "호스트 응답 처리 중"
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            pc.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: description.sdp)) { @Sendable error in
                if let error { continuation.resume(throwing: error) } else { continuation.resume() }
            }
        }
        guard peer === pc, !Task.isCancelled else { throw CancellationError() }
        waitForFirstFrame()
    }

    func stop() {
        release()
        generation += 1
        work?.cancel()
        stats?.cancel()
        recovery?.cancel()
        firstFrameDeadline?.cancel()
        work = nil
        stats = nil
        recovery = nil
        firstFrameDeadline = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        socketTransport?.invalidateAndCancel()
        socketTransport = nil
        control?.close()
        motion?.close()
        tools?.close()
        tuning?.close()
        sound?.close()
        peer?.close()
        peer = nil
        control = nil; motion = nil; tools = nil; tuning = nil; sound = nil
        pendingPointer = nil
        track = nil
        receivedVideo = false
        mediaSize = .zero
        fps = nil; mbps = nil; rtt = nil; route = nil; lastStats = nil
        audioEnabled = false
        displays = []
        toolNotice = nil
        if let id = cloudSession, let directory {
            cloudSession = nil
            pendingClose = Task { _ = try? await directory.send("close", ["session": id]) }
        }
    }

    private func fail(_ reason: String) {
        stop()
        failed = true
        status = reason
    }

    func rendered(_ size: CGSize) {
        guard size.width > 0, size.height > 0 else { return }
        mediaSize = size
        receivedVideo = true
        #if DEBUG && targetEnvironment(simulator)
        if case .simulatorLoopback = target {
            let path = FileManager.default.temporaryDirectory.appendingPathComponent("desklink-first-frame")
            try? Data("first frame \(Int(size.width))x\(Int(size.height))\n".utf8).write(to: path, options: .atomic)
        }
        #endif
        firstFrameDeadline?.cancel()
        firstFrameDeadline = nil
        if let state = peer?.iceConnectionState, state == .connected || state == .completed {
            status = "연결됨"
        }
    }

    private func waitForFirstFrame() {
        guard !receivedVideo else { return }
        firstFrameDeadline = Task { [weak self] in
            do {
                var refreshed = false
                for second in 1...20 {
                    try await Task.sleep(nanoseconds: 1_000_000_000)
                    guard let self, !self.receivedVideo else { return }
                    if second >= 5 && !refreshed && self.sendQuality(refresh: true) {
                        refreshed = true
                        self.status = "첫 화면 다시 요청 중"
                    }
                }
                guard let self, !self.receivedVideo else { return }
                let reason = (self.lastStats?.frames ?? 0) > 0 ? "영상은 수신됐지만 화면에 표시할 수 없습니다." :
                    (self.lastStats?.bytes ?? 0) > 0 ? "호스트 영상을 디코딩할 수 없습니다." :
                    "호스트에서 영상이 도착하지 않았습니다."
                self.fail(reason)
            } catch { return }
        }
    }

    private func beginRecovery() {
        status = "네트워크 재연결 중"
        guard recovery == nil else { return }
        recovery = Task { [weak self] in
            do {
                try await Task.sleep(nanoseconds: 8_000_000_000)
            } catch { return }
            self?.fail("호스트와 연결을 복구할 수 없습니다.")
        }
    }

    private func startStatistics() {
        guard stats == nil else { return }
        stats = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            while !Task.isCancelled, let self, let peer = self.peer {
                let report: RTCStatisticsReport = await withCheckedContinuation { continuation in
                    peer.statistics(completionHandler: { @Sendable report in continuation.resume(returning: report) })
                }
                guard !Task.isCancelled, self.peer === peer else { return }
                self.record(report)
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
    }

    private func record(_ report: RTCStatisticsReport) {
        let all = report.statistics
        if let pairID = all.values.first(where: { $0.type == "transport" })?.values["selectedCandidatePairId"] as? String,
           let pair = all[pairID] {
            rtt = (pair.values["currentRoundTripTime"] as? NSNumber).map { $0.doubleValue * 1000 }
            let ids = [pair.values["localCandidateId"], pair.values["remoteCandidateId"]].compactMap { $0 as? String }
            let types = ids.compactMap { all[$0]?.values["candidateType"] as? String }
            if types.count == 2 { route = types.contains("relay") ? "중계 연결" : "직접 연결" }
        }
        guard let inbound = all.values.first(where: {
            $0.type == "inbound-rtp" && ($0.values["kind"] as? String == "video")
        }), let frames = inbound.values["framesDecoded"] as? NSNumber,
           let bytes = inbound.values["bytesReceived"] as? NSNumber else { return }
        let now = Date()
        if let lastStats {
            let seconds = now.timeIntervalSince(lastStats.collected)
            if seconds > 0, frames.doubleValue >= lastStats.frames, bytes.doubleValue >= lastStats.bytes {
                fps = (frames.doubleValue - lastStats.frames) / seconds
                mbps = (bytes.doubleValue - lastStats.bytes) * 8 / (seconds * 1_000_000)
            }
        }
        lastStats = (frames.doubleValue, bytes.doubleValue, now)
    }

    func send(_ op: UInt8, x: Int32 = 0, y: Int32 = 0, flags: UInt8 = 0) {
        let channel = op == 1 ? motion : control
        if op == 1 || op == 2 || op == 5 { pendingPointer = nil }
        guard let channel, channel.readyState == .open, channel.bufferedAmount < 65536 else { return }
        if op == 1 && channel.bufferedAmount > 64 {
            pendingPointer = (x, y)
            return
        }
        sequence &+= 1
        var packet = Data([1,op,flags,0])
        func append(_ value: UInt32) {
            var bits = value.littleEndian
            withUnsafeBytes(of: &bits) { packet.append(contentsOf: $0) }
        }
        append(sequence)
        append(UInt32(bitPattern: x))
        append(UInt32(bitPattern: y))
        _ = channel.sendData(RTCDataBuffer(data: packet, isBinary: true))
    }

    func release() { send(5) }
    func typeText(_ text: String) { for unit in text.utf16.prefix(512) { send(9, x: Int32(unit)) } }

    func quality(fps: Int, mbps: Int) {
        targetFPS = fps
        targetMbps = mbps
        if fps != sentFPS || mbps != sentMbps { _ = sendQuality() }
    }

    private func sendQuality(refresh: Bool = false) -> Bool {
        var payload = quality
        payload["refresh"] = refresh
        guard let tuning, tuning.readyState == .open,
              let data = try? JSONSerialization.data(withJSONObject: payload),
              tuning.sendData(RTCDataBuffer(data: data, isBinary: false)) else { return false }
        sentFPS = targetFPS
        sentMbps = targetMbps
        return true
    }

    func toggleSound() {
        guard let sound, sound.readyState == .open else { return }
        let next = !audioEnabled
        if sound.sendData(RTCDataBuffer(data: Data((next ? "on" : "off").utf8), isBinary: false)) {
            audioEnabled = next
        }
    }

    func tool(_ action: String, text: String = "") {
        guard let tools, tools.readyState == .open else { return }
        toolID += 1
        let value: [String: Any] = ["id":toolID,"action":action,"text":text,"enabled":false]
        if let data = try? JSONSerialization.data(withJSONObject: value) {
            _ = tools.sendData(RTCDataBuffer(data: data, isBinary: false))
        }
    }
}

#if DEBUG && targetEnvironment(simulator)
extension RemoteSession {
    private func simulatorLoopback(_ receiver: RTCPeerConnection) async throws {
        simulatorPhase("starting sender")
        let config = RTCConfiguration()
        config.sdpSemantics = .unifiedPlan
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        guard let sender = Self.factory.peerConnection(with: config, constraints: constraints, delegate: nil)
        else { throw DesklinkFailure.response }
        defer { sender.close() }
        let source = Self.factory.videoSource()
        let capturer = RTCVideoCapturer(delegate: source)
        let track = Self.factory.videoTrack(with: source, trackId: "simulator-video")
        _ = sender.add(track, streamIds: ["simulator"])
        let audio = Self.factory.audioTrack(withTrackId: "simulator-audio")
        _ = sender.add(audio, streamIds: ["simulator"])

        let offer = try await gatheredDescription(receiver)
        simulatorPhase("applying offer")
        try await sender.setRemoteDescription(offer)
        let answer = try await sender.answer(for: constraints)
        try await sender.setLocalDescription(answer)
        let gathered = try await gatheredDescription(sender)
        simulatorPhase("applying answer")
        try await apply(SignalDescription(type: "answer", sdp: gathered.sdp), pc: receiver)
        simulatorPhase("feeding frames")

        var pixel: CVPixelBuffer?
        guard CVPixelBufferCreate(nil, 320, 180, kCVPixelFormatType_32BGRA, nil, &pixel) == kCVReturnSuccess,
              let pixel else { throw DesklinkFailure.response }
        CVPixelBufferLockBaseAddress(pixel, [])
        if let pixels = CVPixelBufferGetBaseAddress(pixel) {
            memset(pixels, 176, CVPixelBufferGetDataSize(pixel))
        }
        CVPixelBufferUnlockBaseAddress(pixel, [])
        let buffer = RTCCVPixelBuffer(pixelBuffer: pixel)
        while !Task.isCancelled {
            let frame = RTCVideoFrame(buffer: buffer, rotation: ._0,
                                      timeStampNs: Int64(ProcessInfo.processInfo.systemUptime * 1_000_000_000))
            source.capturer(capturer, didCapture: frame)
            try await Task.sleep(nanoseconds: 33_000_000)
        }
    }

    private func simulatorPhase(_ message: String) {
        let path = FileManager.default.temporaryDirectory.appendingPathComponent("desklink-connection-phase")
        try? Data(message.utf8).write(to: path, options: .atomic)
    }

    private func gatheredDescription(_ peer: RTCPeerConnection) async throws -> RTCSessionDescription {
        for _ in 0..<50 {
            if peer.iceGatheringState == .complete, let description = peer.localDescription { return description }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        throw DesklinkFailure.timeout
    }
}
#endif

extension RemoteSession: RTCPeerConnectionDelegate, RTCDataChannelDelegate {
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange state: RTCSignalingState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    nonisolated func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange state: RTCIceGatheringState) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}
    nonisolated func peerConnection(_ pc: RTCPeerConnection, didChange state: RTCIceConnectionState) {
        Task { @MainActor [weak self] in
            guard let self, self.peer === pc else { return }
            switch state {
            case .failed, .closed: self.fail("호스트와 연결이 끊겼습니다.")
            case .disconnected: self.beginRecovery()
            case .connected, .completed:
                self.recovery?.cancel()
                self.recovery = nil
                self.status = self.receivedVideo ? "연결됨" : "영상 수신 대기"
                self.startStatistics()
            default: break
            }
        }
    }
    nonisolated func peerConnection(_ pc: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        Task { @MainActor [weak self] in
            guard let self, self.peer === pc, self.candidates.count < 64 else { return }
            self.candidates.append(SignalCandidate(candidate: candidate.sdp, sdpMid: candidate.sdpMid, sdpMLineIndex: candidate.sdpMLineIndex))
        }
    }
    nonisolated func peerConnection(_ pc: RTCPeerConnection, didAdd receiver: RTCRtpReceiver, streams: [RTCMediaStream]) {
        Task { @MainActor [weak self] in
            guard let self, self.peer === pc, self.track == nil, let video = receiver.track as? RTCVideoTrack else { return }
            self.track = video
        }
    }
    nonisolated func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        Task { @MainActor [weak self] in
            guard let self, self.tuning === dataChannel, dataChannel.readyState == .open else { return }
            self.quality(fps: self.targetFPS, mbps: self.targetMbps)
        }
    }
    nonisolated func dataChannel(_ channel: RTCDataChannel, didChangeBufferedAmount amount: UInt64) {
        guard channel.label == "motion" else { return }
        Task { @MainActor [weak self] in
            guard let self, self.motion === channel, channel.bufferedAmount <= 64,
                  let point = self.pendingPointer else { return }
            self.send(1, x: point.x, y: point.y)
        }
    }
    nonisolated func dataChannel(_ channel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        guard !buffer.isBinary, buffer.data.count <= 65536 else { return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            if self.control === channel {
                switch String(decoding: buffer.data, as: UTF8.self) {
                case "touch-injected": self.toolNotice = "Windows 네이티브 터치 수신 확인"
                case "pen-injected": self.toolNotice = "Windows 네이티브 펜 수신 확인"
                case "touch-error", "pen-error": self.toolNotice = "Windows에서 입력을 처리하지 못했습니다."
                default: break
                }
                return
            }
            if self.sound === channel && String(decoding: buffer.data, as: UTF8.self) == "unavailable" {
                self.audioEnabled = false
                self.toolNotice = "호스트 오디오를 사용할 수 없습니다."
            }
            guard self.tools === channel else { return }
            struct Response: Decodable { let action: String; let ok: Bool; let text: String }
            struct Outputs: Decodable { let outputs: [RemoteDisplay] }
            guard let reply = try? JSONDecoder().decode(Response.self, from: buffer.data) else { return }
            if !reply.ok { self.toolNotice = "호스트에서 이 요청을 처리하지 못했습니다."; return }
            if ["outputs","select-output"].contains(reply.action),
               let outputs = try? JSONDecoder().decode(Outputs.self, from: Data(reply.text.utf8)) {
                self.displays = outputs.outputs
            }
        }
    }
}
