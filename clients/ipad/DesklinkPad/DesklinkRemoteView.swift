import AVFoundation
import GameController
import SwiftUI
import UIKit
@preconcurrency import WebRTC

struct DesklinkRemoteView: View {
    let target: RemoteTarget
    @ObservedObject var directory: DesklinkDirectory
    @StateObject private var session: RemoteSession
    private let dismiss: () -> Void
    private let lockMouse: (Bool) -> Void
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("desklink.controls.side") private var left = false
    @AppStorage("desklink.controls.height") private var height = 0.5
    @State private var offset = CGSize.zero
    @State private var panel = false
    @State private var typing = false
    @State private var text = ""
    @State private var pad = false
    @State private var zoom: CGFloat = 1
    @State private var targetFPS = 60
    @State private var targetMbps = 12
    @FocusState private var textFocused: Bool
    private let palette = DesklinkPalette(dark: true)

    init(target: RemoteTarget, directory: DesklinkDirectory, close: @escaping () -> Void,
         lockMouse: @escaping (Bool) -> Void) {
        self.target = target
        self.directory = directory
        self.dismiss = close
        self.lockMouse = lockMouse
        _session = StateObject(wrappedValue: RemoteSession(target: target))
    }

    var body: some View {
        GeometryReader { screen in
            ZStack {
                Color.black
                if let track = session.track {
                    RemoteVideo(track: track, session: session, pad: pad,
                                allowed: !panel && scenePhase == .active && session.status == "연결됨",
                                zoom: $zoom)
                }
                if session.status != "연결됨" && !panel {
                    connectionStatus
                }
                if panel {
                    Color.black.opacity(0.01)
                        .contentShape(Rectangle())
                        .onTapGesture { panel = false; textFocused = false }
                    controlPanel
                        .frame(width: min(370, max(260, screen.size.width - 86)))
                        .frame(maxHeight: max(225, min(620, screen.size.height - 50)))
                        .padding(left ? .leading : .trailing, 62)
                        .frame(maxWidth: .infinity, alignment: left ? .leading : .trailing)
                        .transition(.opacity)
                }
                if session.track != nil { floating(in: screen.size) }
                if pad && !panel && session.status == "연결됨" {
                    HStack {
                        MouseButton(title: "좌클릭", flags: 0, session: session)
                        MouseButton(title: "우클릭", flags: 4, session: session)
                    }.padding().frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)
                }
                if scenePhase != .active { Color.black.accessibilityHidden(true) }
            }
            .foregroundStyle(.white)
            .tint(palette.blue)
        }
        .ignoresSafeArea(.container)
        .background(.black)
        .statusBarHidden(session.track != nil)
        .persistentSystemOverlays(session.track == nil ? .automatic : .hidden)
        .task { session.start(directory: directory) }
        .onDisappear { session.stop(); UIApplication.shared.isIdleTimerDisabled = false }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { session.release() }
            updateIdleTimer()
        }
        .onChange(of: session.status) { _, _ in updateIdleTimer() }
        .onChange(of: pad && !panel && scenePhase == .active && session.status == "연결됨", initial: true) {
            _, lock in lockMouse(lock)
        }
    }

    private func updateIdleTimer() {
        UIApplication.shared.isIdleTimerDisabled = scenePhase == .active && session.status == "연결됨"
    }

    private var connectionStatus: some View {
        VStack(spacing: 12) {
            if !session.failed { ProgressView() }
            Text(target.title).font(.headline).lineLimit(1)
            Text(session.status).multilineTextAlignment(.center)
            HStack {
                if session.failed {
                    Button("다시 연결") { session.start(directory: directory) }.buttonStyle(.borderedProminent)
                }
                Button(session.failed ? "닫기" : "연결 취소") { session.stop(); dismiss() }
                    .buttonStyle(.bordered)
            }
        }.padding(20).frame(maxWidth: 350).background(palette.card, in: RoundedRectangle(cornerRadius: 12))
    }

    private func floating(in size: CGSize) -> some View {
        let x: CGFloat = left ? 30 : size.width - 30
        let y = min(size.height - 30, max(30, size.height * height))
        return Button {
            session.release()
            withAnimation(.easeOut(duration: 0.16)) { panel.toggle() }
            if panel { session.tool("outputs") } else { textFocused = false }
        } label: {
            DesklinkMark().frame(width: 50, height: 50).contentShape(Rectangle())
        }.buttonStyle(.plain)
            .accessibilityLabel(panel ? "세션 설정 닫기" : "세션 설정")
            .keyboardShortcut("m", modifiers: [.command, .shift])
            .position(x: min(size.width - 25, max(25, x + offset.width)),
                      y: min(size.height - 25, max(25, y + offset.height)))
            .simultaneousGesture(DragGesture(minimumDistance: 8)
                .onChanged { offset = $0.translation }
                .onEnded {
                    let nextX = x + $0.translation.width
                    let nextY = y + $0.translation.height
                    left = nextX < size.width / 2
                    height = max(0, min(1, nextY / max(1, size.height)))
                    offset = .zero
                })
    }

    private var controlPanel: some View {
        VStack(spacing: 0) {
            HStack {
                VStack(alignment: .leading, spacing: 5) {
                    Text(target.title).font(.headline).lineLimit(1)
                    Text(session.status).font(.caption).foregroundStyle(palette.muted)
                }
                Spacer()
                Button { panel = false; textFocused = false } label: {
                    Image(systemName: "xmark").frame(width: 48, height: 48)
                }.keyboardShortcut(.cancelAction).accessibilityLabel("세션 설정 닫기")
            }.padding(.horizontal, 14)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    HStack {
                        if let fps = session.fps { Text(fps, format: .number.precision(.fractionLength(0))) + Text(" FPS") }
                        if let mbps = session.mbps { Text(mbps, format: .number.precision(.fractionLength(1))) + Text(" Mbps") }
                        if let rtt = session.rtt { Text(rtt, format: .number.precision(.fractionLength(0))) + Text(" ms RTT") }
                    }.font(.caption).monospacedDigit()
                    if let route = session.route {
                        Text("\(route) · \(Int(session.mediaSize.width)) × \(Int(session.mediaSize.height))")
                            .font(.caption).foregroundStyle(palette.muted)
                    }
                    Picker("마우스 조작", selection: $pad) {
                        Text("Windows 터치·펜").tag(false); Text("마우스 커서").tag(true)
                    }.pickerStyle(.segmented)
                    Slider(value: $zoom, in: 1...4, step: 0.1) { Text("화면 확대") }
                    HStack {
                        Button("화면 맞춤") { zoom = 1 }
                        Spacer()
                        Button(session.audioEnabled ? "소리 끄기" : "소리 켜기") { session.toggleSound() }
                    }
                    if !session.displays.isEmpty {
                        Menu("모니터 선택") {
                            ForEach(session.displays) { output in
                                Button("모니터 \(output.number) · \(output.width) × \(output.height)") {
                                    session.tool("select-output", text: output.id)
                                }
                            }
                        }
                    }
                    DisclosureGroup("화질 및 프레임") {
                        Picker("최대 FPS", selection: $targetFPS) {
                            ForEach([15, 30, 60, 120], id: \.self) { Text("\($0) FPS").tag($0) }
                        }
                        Picker("목표 비트레이트", selection: $targetMbps) {
                            ForEach([4, 8, 12, 18, 30], id: \.self) { Text("\($0) Mbps").tag($0) }
                        }
                    }
                    .onChange(of: targetFPS) { _, _ in session.quality(fps: targetFPS, mbps: targetMbps) }
                    .onChange(of: targetMbps) { _, _ in session.quality(fps: targetFPS, mbps: targetMbps) }
                    Toggle("가상 키보드", isOn: $typing)
                        .onChange(of: typing) { _, value in textFocused = value }
                    if typing {
                        HStack {
                            TextField("원격 PC에 입력할 텍스트", text: $text).textFieldStyle(.roundedBorder)
                                .focused($textFocused).onSubmit(sendText)
                            Button("입력", action: sendText).disabled(text.isEmpty)
                        }
                    }
                    HStack {
                        key("Esc", 0x01); key("Tab", 0x0F); key("Enter", 0x1C); key("Windows", 0x15B)
                    }
                    if let notice = session.toolNotice { Text(notice).font(.caption).foregroundStyle(.orange) }
                }.padding(14)
            }
            Divider()
            Button(role: .destructive) { session.stop(); dismiss() } label: {
                Label("연결 종료", systemImage: "power").frame(maxWidth: .infinity, minHeight: 48)
            }.buttonStyle(.plain).foregroundStyle(.red).padding(.horizontal, 12)
        }
        .background(palette.card, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(palette.line))
    }

    private func key(_ title: String, _ code: Int32) -> some View {
        Button(title) {
            session.send(3, x: code, flags: 1)
            session.send(3, x: code)
        }.buttonStyle(.bordered).controlSize(.small)
    }

    private func sendText() {
        session.typeText(text)
        text = ""
    }
}

private struct MouseButton: View {
    let title: String
    let flags: UInt8
    let session: RemoteSession
    @State private var down = false
    var body: some View {
        Text(title).padding(12).background(.thinMaterial, in: Capsule())
            .gesture(DragGesture(minimumDistance: 0).onChanged { _ in
                if !down { down = true; session.send(7, flags: flags | 1) }
            }.onEnded { _ in release() }).onDisappear { release() }
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { session.send(7, flags: flags | 1); session.send(7, flags: flags) }
    }
    private func release() {
        if down { down = false; session.send(7, flags: flags) }
    }
}

private struct RemoteVideo: UIViewRepresentable {
    let track: RTCVideoTrack
    let session: RemoteSession
    let pad: Bool
    let allowed: Bool
    @Binding var zoom: CGFloat

    func makeUIView(context: Context) -> TouchSurface {
        TouchSurface()
    }
    func updateUIView(_ view: TouchSurface, context: Context) {
        view.session = session
        view.selectTrack(track)
        view.pad = pad
        view.zoom = zoom
        view.changeZoom = { zoom = $0 }
        view.permitInput(allowed)
    }
    static func dismantleUIView(_ view: TouchSurface, coordinator: ()) {
        view.permitInput(false)
        view.selectTrack(nil)
    }
}

private final class TouchSurface: UIView, RTCVideoViewDelegate, UIGestureRecognizerDelegate {
    private let renderer = RTCMTLVideoView(frame: .zero)
    private var track: RTCVideoTrack?
    weak var session: RemoteSession?
    var pad = false {
        didSet {
            guard oldValue != pad else { return }
            resetInput()
            for gesture in padGestures { gesture.isEnabled = pad }
            updateMouse()
        }
    }
    var zoom: CGFloat = 1 { didSet { if oldValue != zoom { setNeedsLayout() } } }
    var changeZoom: ((CGFloat) -> Void)?
    private var enabled = false
    private var videoSize = CGSize.zero
    private var padLast = CGPoint.zero
    private var press = false
    private var held = Set<Int32>()
    private var pinchStart: CGFloat = 1
    private var padGestures: [UIGestureRecognizer] = []
    private var contacts: [UITouch: UInt8] = [:]
    private weak var mouse: GCMouseInput?

    init() {
        super.init(frame: .zero)
        clipsToBounds = true
        isMultipleTouchEnabled = true
        renderer.videoContentMode = .scaleAspectFit
        renderer.isUserInteractionEnabled = false
        renderer.delegate = self
        addSubview(renderer)
        let click = UITapGestureRecognizer(target: self, action: #selector(tap(_:)))
        click.numberOfTouchesRequired = 1
        let right = UITapGestureRecognizer(target: self, action: #selector(tap(_:)))
        right.numberOfTouchesRequired = 2
        click.require(toFail: right)
        let move = UIPanGestureRecognizer(target: self, action: #selector(drag(_:)))
        move.maximumNumberOfTouches = 1
        let scroll = UIPanGestureRecognizer(target: self, action: #selector(wheel(_:)))
        scroll.minimumNumberOfTouches = 2
        scroll.maximumNumberOfTouches = 2
        let pinch = UIPinchGestureRecognizer(target: self, action: #selector(scale(_:)))
        padGestures = [click, right, move, scroll, pinch]
        for gesture in padGestures {
            gesture.isEnabled = false
            gesture.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
            gesture.delegate = self
            addGestureRecognizer(gesture)
        }
        addGestureRecognizer(UIHoverGestureRecognizer(target: self, action: #selector(hover(_:))))
        NotificationCenter.default.addObserver(self, selector: #selector(updateMouse), name: .GCMouseDidConnect, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(updateMouse), name: .GCMouseDidDisconnect, object: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
    override var canBecomeFirstResponder: Bool { enabled }

    override func layoutSubviews() {
        super.layoutSubviews()
        renderer.transform = .identity
        renderer.frame = bounds
        renderer.transform = CGAffineTransform(scaleX: zoom, y: zoom)
    }

    func selectTrack(_ next: RTCVideoTrack?) {
        guard track !== next else { return }
        track?.remove(renderer)
        track = next
        next?.add(renderer)
    }

    func permitInput(_ value: Bool) {
        guard enabled != value else { return }
        enabled = value
        updateMouse()
        if value {
            becomeFirstResponder()
        } else {
            resetInput()
            resignFirstResponder()
        }
    }

    private func resetInput() {
        session?.release()
        contacts.removeAll()
        held.removeAll()
        press = false
    }

    @objc private func updateMouse() {
        let next = enabled && pad ? GCMouse.mice().first?.mouseInput : nil
        guard mouse !== next else { return }
        if let mouse {
            mouse.mouseMovedHandler = nil
            mouse.leftButton.pressedChangedHandler = nil
            mouse.rightButton?.pressedChangedHandler = nil
            mouse.middleButton?.pressedChangedHandler = nil
            session?.release()
        }
        mouse = next
        guard let next else { return }
        next.mouseMovedHandler = { [weak self] source, dx, dy in
            guard let self, self.mouse === source else { return }
            self.session?.send(6, x: Int32(dx.rounded()), y: Int32(-dy.rounded()))
        }
        let buttons: [GCControllerButtonInput?] = [next.leftButton, next.middleButton, next.rightButton]
        for (index, button) in buttons.enumerated() {
            button?.pressedChangedHandler = { [weak self, weak next] _, _, down in
                guard let self, let next, self.mouse === next else { return }
                self.session?.send(7, flags: UInt8(index * 2 + (down ? 1 : 0)))
            }
        }
    }

    nonisolated func videoView(_ videoView: RTCVideoRenderer, didChangeVideoSize size: CGSize) {
        Task { @MainActor [weak self] in
            guard let self, self.track != nil else { return }
            self.videoSize = size
            self.session?.rendered(size)
        }
    }

    private func point(_ point: CGPoint, captured: Bool = false) -> (Int32, Int32)? {
        guard videoSize.width > 0, videoSize.height > 0 else { return nil }
        let fitted = AVMakeRect(aspectRatio: videoSize, insideRect: bounds)
        let expanded = CGRect(x: bounds.midX - fitted.width * zoom / 2,
                              y: bounds.midY - fitted.height * zoom / 2,
                              width: fitted.width * zoom, height: fitted.height * zoom)
        if !captured && !press && !expanded.contains(point) { return nil }
        let x = Int32((max(0, min(1, (point.x - expanded.minX) / expanded.width)) * 65535).rounded())
        let y = Int32((max(0, min(1, (point.y - expanded.minY) / expanded.height)) * 65535).rounded())
        return (x, y)
    }

    @objc private func tap(_ gesture: UITapGestureRecognizer) {
        guard enabled else { return }
        becomeFirstResponder()
        let flags: UInt8 = gesture.numberOfTouchesRequired == 2 ? 4 : 0
        if pad {
            session?.send(7, flags: flags + 1)
            session?.send(7, flags: flags)
        } else if let (x, y) = point(gesture.location(in: self)) {
            session?.send(2, x: x, y: y, flags: flags + 1)
            session?.send(2, x: x, y: y, flags: flags)
        }
    }

    @objc private func drag(_ gesture: UIPanGestureRecognizer) {
        guard enabled else { return }
        let location = gesture.location(in: self)
        switch gesture.state {
        case .began:
            padLast = location
            if !pad, let (x, y) = point(location) {
                press = true
                session?.send(2, x: x, y: y, flags: 1)
            }
        case .changed:
            if pad {
                session?.send(6, x: Int32((location.x - padLast.x).rounded()), y: Int32((location.y - padLast.y).rounded()))
                padLast = location
            } else if press, let (x, y) = point(location) {
                session?.send(1, x: x, y: y)
            }
        case .ended, .cancelled, .failed:
            if press { session?.release(); press = false }
        default: break
        }
    }

    @objc private func wheel(_ gesture: UIPanGestureRecognizer) {
        guard enabled, gesture.state == .changed else { return }
        let delta = gesture.translation(in: self).y
        if abs(delta) >= 22 {
            session?.send(4, y: delta > 0 ? -120 : 120)
            gesture.setTranslation(.zero, in: self)
        }
    }

    @objc private func scale(_ gesture: UIPinchGestureRecognizer) {
        guard enabled else { return }
        if gesture.state == .began { pinchStart = zoom }
        if gesture.state == .changed { changeZoom?(max(1, min(4, pinchStart * gesture.scale))) }
    }

    @objc private func hover(_ gesture: UIHoverGestureRecognizer) {
        if enabled, !pad, let (x, y) = point(gesture.location(in: self)) { session?.send(1, x: x, y: y) }
    }

    private func nativeContact(_ touch: UITouch, phase: UInt8) {
        guard enabled, !pad, touch.type == .direct || touch.type == .pencil,
              let (x, y) = point(touch.location(in: self), captured: contacts[touch] != nil) else { return }
        if phase == 0 {
            guard let slot = (UInt8(0)..<10).first(where: { !contacts.values.contains($0) }) else { return }
            contacts[touch] = slot
        }
        guard let slot = contacts[touch] else { return }
        if touch.type == .pencil {
            let pressure = touch.maximumPossibleForce > 0 ? touch.force / touch.maximumPossibleForce : 0.5
            session?.send(13, x: x, y: y, flags: UInt8((min(1, max(0, pressure)) * 63).rounded()) * 4 + phase)
        } else {
            session?.send(8, x: x, y: y, flags: slot * 4 + phase)
        }
        if phase == 2 { contacts.removeValue(forKey: touch) }
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        super.touchesBegan(touches, with: event)
        for touch in touches { nativeContact(touch, phase: 0) }
        if enabled, !pad, let pointer = touches.first(where: { $0.type == .indirectPointer }),
           let (x, y) = point(pointer.location(in: self)) {
            press = true
            let flag: UInt8 = event?.buttonMask.contains(.secondary) == true ? 5 : 1
            session?.send(2, x: x, y: y, flags: flag)
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        super.touchesMoved(touches, with: event)
        for touch in touches { nativeContact(touch, phase: 1) }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        super.touchesEnded(touches, with: event)
        for touch in touches { nativeContact(touch, phase: 2) }
        if enabled, press, touches.contains(where: { $0.type == .indirectPointer }) { session?.release(); press = false }
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        super.touchesCancelled(touches, with: event)
        if press || !contacts.isEmpty { resetInput() }
    }

    private static let letters: [Int32] = [
        0x1E,0x30,0x2E,0x20,0x12,0x21,0x22,0x23,0x17,0x24,0x25,0x26,0x32,
        0x31,0x18,0x19,0x10,0x13,0x1F,0x14,0x16,0x2F,0x11,0x2D,0x15,0x2C
    ]
    private static let special: [Int:Int32] = [
        40:0x1C,41:0x01,42:0x0E,43:0x0F,44:0x39,45:0x0C,46:0x0D,47:0x1A,48:0x1B,
        49:0x2B,51:0x27,52:0x28,53:0x29,54:0x33,55:0x34,56:0x35,57:0x3A,
        76:0x153,79:0x14D,80:0x14B,81:0x150,82:0x148,
        224:0x1D,225:0x2A,226:0x38,227:0x15B,228:0x11D,229:0x36,230:0x138,231:0x15C
    ]

    private func code(_ press: UIPress) -> Int32? {
        guard let usage = press.key?.keyCode.rawValue else { return nil }
        if (4...29).contains(usage) { return Self.letters[usage - 4] }
        if (30...39).contains(usage) { return Int32(usage - 28) }
        if (58...67).contains(usage) { return Int32(usage - 58 + 0x3B) }
        if usage == 68 || usage == 69 { return Int32(usage - 68 + 0x57) }
        return Self.special[usage]
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        guard enabled else { super.pressesBegan(presses, with: event); return }
        for press in presses {
            if let code = code(press), held.insert(code).inserted { session?.send(3, x: code, flags: 1) }
        }
        let ignored = presses.filter { code($0) == nil }
        if !ignored.isEmpty { super.pressesBegan(ignored, with: event) }
    }

    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        for press in presses {
            if let code = code(press), held.remove(code) != nil { session?.send(3, x: code) }
        }
        let ignored = presses.filter { code($0) == nil }
        if !ignored.isEmpty { super.pressesEnded(ignored, with: event) }
    }

    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        held.removeAll()
        session?.release()
        super.pressesCancelled(presses, with: event)
    }
}
