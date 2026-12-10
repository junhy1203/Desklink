import AuthenticationServices
import GameController
import Security
import UIKit
import WebKit

@main
final class DesklinkApp: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = DesklinkScene.self
        return configuration
    }
}

private final class DesklinkScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = DesklinkBrowser()
        self.window = window
        window.makeKeyAndVisible()
    }
}

@MainActor
private final class ClipboardMessages: NSObject, WKScriptMessageHandlerWithReply {
    weak var browser: DesklinkBrowser?

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let browser else { replyHandler(nil, "클립보드 연결이 종료되었습니다."); return }
        browser.handleClipboard(message, reply: replyHandler)
    }
}

@MainActor
private final class ControlMessages: NSObject, WKScriptMessageHandler {
    weak var browser: DesklinkBrowser?

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        browser?.handleControl(message)
    }
}

@MainActor
private final class DesklinkBrowser: UIViewController, WKNavigationDelegate, WKUIDelegate,
    ASWebAuthenticationPresentationContextProviding {
    private let home: URL = {
        #if DEBUG && targetEnvironment(simulator)
        if let raw = ProcessInfo.processInfo.environment["DESKLINK_SIMULATOR_URL"],
           let url = URL(string: raw), url.scheme == "http", url.host == "127.0.0.1", url.port != nil {
            return url
        }
        #endif
        return DesklinkPolicy.home
    }()
    private var webView: WKWebView!
    private var directOrigin: DesklinkOrigin?
    private var authentication: ASWebAuthenticationSession?
    private var streaming = false
    private var pendingMouseLock: Date?
    private var directClipboardAllowed: Bool?
    private weak var clipboardPrompt: UIAlertController?
    private var wantsLock = false
    private var actualLock = false
    private var escapePressed = false
    private weak var escapeButton: GCControllerButtonInput?
    private weak var mouse: GCMouseInput?
    private var motionFlush: DispatchWorkItem?
    private var dx: Float = 0
    private var dy: Float = 0
    private var buttons = 0

    override var prefersPointerLocked: Bool { wantsLock }
    override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge { wantsLock ? .all : [] }
    override var prefersStatusBarHidden: Bool { streaming }
    override var prefersHomeIndicatorAutoHidden: Bool { streaming }

    override func loadView() {
        let config = WKWebViewConfiguration()
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        config.applicationNameForUserAgent = "DesklinkiPad/1.0 DesklinkNativeVersion/\(version)"
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.isElementFullscreenEnabled = true
        let clipboard = ClipboardMessages()
        clipboard.browser = self
        config.userContentController.addScriptMessageHandler(clipboard, contentWorld: .page, name: "desklinkClipboard")
        let controls = ControlMessages()
        controls.browser = self
        config.userContentController.add(controls, contentWorld: .page, name: "desklinkControl")
        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false
        view = webView
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(mouseStateChanged), name: UIPointerLockState.didChangeNotification, object: nil)
        center.addObserver(self, selector: #selector(mouseStateChanged), name: .GCMouseDidConnect, object: nil)
        center.addObserver(self, selector: #selector(mouseStateChanged), name: .GCMouseDidDisconnect, object: nil)
        center.addObserver(self, selector: #selector(mouseStateChanged), name: .GCKeyboardDidConnect, object: nil)
        center.addObserver(self, selector: #selector(mouseStateChanged), name: .GCKeyboardDidDisconnect, object: nil)
        center.addObserver(self, selector: #selector(resignActive), name: UIApplication.willResignActiveNotification, object: nil)
        Task {
            await migrateLogin()
            load(home)
        }
    }

    private func load(_ url: URL) {
        webView.load(URLRequest(url: url, cachePolicy: .reloadRevalidatingCacheData))
    }

    private func allows(_ url: URL) -> Bool {
        if DesklinkPolicy.homeOrigin.owns(url) || directOrigin?.owns(url) == true { return true }
        #if DEBUG && targetEnvironment(simulator)
        return home.scheme == "http" && url.scheme == "http" && url.host == home.host && url.port == home.port
        #else
        return false
        #endif
    }

    private func currentFrame(_ frame: WKFrameInfo) -> Bool {
        guard frame.isMainFrame, let url = frame.request.url else { return false }
        return allows(url)
    }

    fileprivate func handleControl(_ message: WKScriptMessage) {
        guard message.webView === webView, currentFrame(message.frameInfo),
              let command = message.body as? [String: String], let action = command["action"],
              let value = command["value"] else { return }
        switch (action, value) {
        case ("session", "open"): setStreaming(true)
        case ("session", "closed"): setStreaming(false)
        case ("mouse", "lock"): requestMouseLock()
        case ("mouse", "unlock"): pendingMouseLock = nil; unlock()
        default: break
        }
    }

    fileprivate func handleClipboard(_ message: WKScriptMessage, reply: (Any?, String?) -> Void) {
        guard streaming, message.webView === webView, currentFrame(message.frameInfo),
              view.window?.windowScene?.activationState == .foregroundActive,
              let request = message.body as? [String: Any], let action = request["action"] as? String else {
            reply(nil, "iPad 클립보드에 접근할 수 없습니다.")
            return
        }
        if let url = webView.url, directOrigin?.owns(url) == true, directClipboardAllowed != true {
            if directClipboardAllowed == nil && presentedViewController == nil {
                let alert = UIAlertController(title: "클립보드 연결",
                    message: "\(url.host ?? "") 연결에서 이 기기의 클립보드 접근을 허용할까요?", preferredStyle: .alert)
                alert.addAction(UIAlertAction(title: "거부", style: .cancel) { [weak self] _ in
                    if self?.streaming == true && self?.webView.url == url { self?.directClipboardAllowed = false }
                })
                alert.addAction(UIAlertAction(title: "허용", style: .default) { [weak self] _ in
                    if self?.streaming == true && self?.webView.url == url { self?.directClipboardAllowed = true }
                })
                clipboardPrompt = alert
                present(alert, animated: true)
            }
            reply(nil, "이 직접 연결의 클립보드 접근을 허용해 주세요.")
            return
        }
        let clipboard = UIPasteboard.general
        switch action {
        case "revision": reply(String(clipboard.changeCount), nil)
        case "read":
            if !clipboard.hasStrings { reply(NSNull(), nil) }
            else if let value = clipboard.string {
                if value.utf16.count <= 16384 { reply(value, nil) }
                else { reply(nil, "클립보드 텍스트가 너무 깁니다.") }
            }
            else { reply(nil, "iPad에서 붙여넣기 접근을 허용해 주세요.") }
        case "write":
            guard let text = request["text"] as? String, text.utf16.count <= 8192 else {
                reply(nil, "클립보드 텍스트가 너무 깁니다.")
                return
            }
            clipboard.string = text
            reply(String(clipboard.changeCount), nil)
        default: reply(nil, "지원되지 않는 클립보드 요청입니다.")
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if url.scheme == "desklink-app" {
            decisionHandler(.cancel)
            if currentFrame(action.sourceFrame), action.targetFrame?.isMainFrame == true { command(url) }
        } else if allows(url) && action.targetFrame != nil &&
                    !["zip", "apk"].contains(url.pathExtension.lowercased()) {
            if DesklinkPolicy.homeOrigin.owns(url) && action.targetFrame?.isMainFrame == true { directOrigin = nil }
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
            guard currentFrame(action.sourceFrame), action.targetFrame?.isMainFrame != false else { return }
            if DesklinkPolicy.portalOrigin.owns(url), url.path == DesklinkPolicy.portal.path,
               webView.url.map(DesklinkPolicy.homeOrigin.owns) == true {
                authorize(url)
            } else if action.navigationType == .linkActivated &&
                        (DesklinkPolicy.homeOrigin.owns(url) || DesklinkPolicy.portalOrigin.owns(url)) {
                UIApplication.shared.open(url)
            }
        }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) { setStreaming(false) }

    #if DEBUG && targetEnvironment(simulator)
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard home.scheme == "http", webView.url == home else { return }
        webView.evaluateJavaScript("""
            (() => {
                const start = setInterval(() => {
                    const input = document.querySelector('#invite');
                    if (!input || !input.form) return;
                    clearInterval(start);
                    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'simulator');
                    input.dispatchEvent(new Event('input', {bubbles: true}));
                    setTimeout(() => input.form.requestSubmit(), 50);
                }, 100);
                const canvas = Object.assign(document.createElement('canvas'), {width: 4, height: 4});
                const context = canvas.getContext('2d', {willReadFrequently: true});
                const check = setInterval(() => {
                    const video = document.querySelector('video');
                    if (!video || video.videoWidth !== 160 || video.readyState < 2 ||
                        !document.querySelector('[aria-label="세션 설정"]')) return;
                    context.drawImage(video, 0, 0, 4, 4);
                    const [r, g, b] = context.getImageData(2, 2, 1, 1).data;
                    if (g <= 120 || g <= r + 60 || g <= b + 60) return;
                    clearInterval(check);
                    fetch('/verified', {method: 'POST', body: 'first frame 160x96 RGB ' + [r,g,b].join(',')});
                }, 100);
            })();
            """)
    }
    #endif

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        setStreaming(false)
        if let url = webView.url, allows(url) { load(url) } else { load(home) }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (Bool) -> Void) {
        guard currentFrame(frame), presentedViewController == nil else { completionHandler(false); return }
        let alert = UIAlertController(title: "Desklink", message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "취소", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "확인", style: .default) { _ in completionHandler(true) })
        present(alert, animated: true)
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) { decisionHandler(.deny) }

    private func authorize(_ source: URL) {
        guard authentication == nil, let state = DesklinkPolicy.randomState(),
              let url = DesklinkPolicy.loginURL(from: source, state: state) else { return }
        let session = ASWebAuthenticationSession(url: url, callbackURLScheme: DesklinkPolicy.callbackScheme) {
            [weak self] callback, error in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.authentication = nil
                guard let callback, let code = DesklinkPolicy.exchangeCode(from: callback, expectedState: state),
                      let url = DesklinkPolicy.webLoginReturn(code: code),
                      self.webView.url.map(DesklinkPolicy.homeOrigin.owns) == true else {
                    if (error as? ASWebAuthenticationSessionError)?.code != .canceledLogin {
                        self.dispatch("desklink:feedback", "로그인 응답을 확인할 수 없습니다.")
                    }
                    return
                }
                self.load(url)
            }
        }
        session.presentationContextProvider = self
        authentication = session
        if !session.start() {
            authentication = nil
            dispatch("desklink:feedback", "Google 로그인 창을 열 수 없습니다.")
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        view.window ?? ASPresentationAnchor()
    }

    private func migrateLogin() async {
        let key: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Bundle.main.bundleIdentifier ?? "site.junhyuk.desklink.ipad",
            kSecAttrAccount as String: "Desklink session"]
        let query = key.merging([kSecReturnData as String: true]) { _, next in next }
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let data = result as? Data,
              let token = String(data: data, encoding: .utf8), DesklinkPolicy.token(token) else { return }
        let store = webView.configuration.websiteDataStore.httpCookieStore
        let name = "__Host-MS-desk"
        func isDeskCookie(_ cookie: HTTPCookie) -> Bool {
            cookie.name == name && cookie.domain == DesklinkPolicy.home.host && cookie.path == "/" &&
                cookie.isSecure && cookie.isHTTPOnly
        }
        if !(await store.allCookies()).contains(where: isDeskCookie),
           let cookie = HTTPCookie.cookies(withResponseHeaderFields:
                ["Set-Cookie": "\(name)=\(token); Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=28800"],
                for: DesklinkPolicy.home).first {
            await store.setCookie(cookie)
        }
        if (await store.allCookies()).contains(where: isDeskCookie) { SecItemDelete(key as CFDictionary) }
    }

    private func command(_ url: URL) {
        guard let input = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = input.queryItems, items.count == 1, let value = items[0].value,
              input.path.isEmpty, input.fragment == nil, input.user == nil, input.port == nil else { return }
        switch (input.host, items[0].name, value) {
        case ("direct", "address", _):
            guard webView.url.map(DesklinkPolicy.homeOrigin.owns) == true,
                  let destination = DesklinkPolicy.directAddress(value),
                  let components = URLComponents(url: destination, resolvingAgainstBaseURL: false) else {
                dispatch("desklink:feedback", "신뢰할 수 있는 HTTPS 호스트 주소를 입력하세요.")
                return
            }
            directOrigin = DesklinkOrigin(components)
            load(destination)
        case ("session", "value", "open"): setStreaming(true)
        case ("session", "value", "closed"): setStreaming(false)
        case ("mouse", "value", "lock"):
            requestMouseLock()
        case ("mouse", "value", "unlock"):
            pendingMouseLock = nil
            unlock()
        default: break
        }
    }

    private func requestMouseLock() {
        guard streaming else {
            pendingMouseLock = Date().addingTimeInterval(2)
            return
        }
        setMouseLockPreference(true)
        setNeedsUpdateOfPrefersPointerLocked()
        mouseStateChanged()
        if actualLock {
            dispatch("desklink:mouse-lock", true)
        } else {
            let reason = view.window?.windowScene?.activationState != .foregroundActive ? "inactive" :
                (connectedMouse() == nil ? "mouse" : "scene")
            dispatch("desklink:mouse-status", reason)
        }
    }

    private func dispatch(_ name: String, _ detail: Any) {
        guard let url = webView.url, allows(url), let data = try? JSONSerialization.data(withJSONObject: [name, detail]),
              let args = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("(([type, detail]) => window.dispatchEvent(new CustomEvent(type, {detail})))(" + args + ")")
    }

    private func setStreaming(_ active: Bool) {
        streaming = active
        if !active {
            directClipboardAllowed = nil
            clipboardPrompt?.dismiss(animated: false)
            clipboardPrompt = nil
            pendingMouseLock = nil
            unlock()
        } else if let pendingMouseLock {
            self.pendingMouseLock = nil
            if pendingMouseLock >= Date() {
                requestMouseLock()
            }
        }
        UIApplication.shared.isIdleTimerDisabled = active && UIApplication.shared.applicationState == .active
        setNeedsStatusBarAppearanceUpdate()
        setNeedsUpdateOfHomeIndicatorAutoHidden()
    }

    @objc private func resignActive() {
        unlock()
        UIApplication.shared.isIdleTimerDisabled = false
    }

    private func unlock() {
        setMouseLockPreference(false)
        mouseStateChanged()
    }

    private func setMouseLockPreference(_ value: Bool) {
        if !value { setEscapePressed(false, legacyTap: false) }
        guard wantsLock != value else { return }
        wantsLock = value
        setNeedsUpdateOfPrefersPointerLocked()
        setNeedsUpdateOfScreenEdgesDeferringSystemGestures()
    }

    private func setEscapePressed(_ down: Bool, legacyTap: Bool = true) {
        guard escapePressed != down else { return }
        escapePressed = down
        guard let url = webView.url, allows(url) else { return }
        let fallback = !down && legacyTap
        webView.evaluateJavaScript("""
            if (window.dispatchEvent(new CustomEvent('desklink:escape-key', {detail: \(down), cancelable: true})) && \(fallback)) {
                window.dispatchEvent(new Event('desklink:escape'));
            }
            """)
    }

    private func updateEscapeButton(locked: Bool) {
        let keyboard = locked ? GCKeyboard.coalesced : nil
        let button = keyboard?.keyboardInput?.button(forKeyCode: .escape)
        if escapeButton === button { return }
        escapeButton?.pressedChangedHandler = nil
        escapeButton = button
        setEscapePressed(false, legacyTap: false)
        keyboard?.handlerQueue = .main
        button?.pressedChangedHandler = { [weak self] input, _, pressed in
            guard let self, self.escapeButton === input, self.actualLock else { return }
            self.setEscapePressed(pressed)
        }
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var forwarded = presses
        if actualLock && presses.contains(where: { $0.key?.keyCode == .keyboardEscape }) {
            forwarded = Set(presses.filter { $0.key?.keyCode != .keyboardEscape })
            setEscapePressed(true)
        }
        guard !forwarded.isEmpty else { return }
        if streaming && forwarded.contains(where: {
            $0.key?.keyCode == .keyboardCapsLock || $0.key?.keyCode == .keyboardHangul
        }) {
            dispatch("desklink:hangul", true)
            if !actualLock { super.pressesBegan(forwarded, with: event) }
        } else {
            super.pressesBegan(forwarded, with: event)
        }
    }

    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let forwarded = finishEscapePress(presses, forward: true)
        if !forwarded.isEmpty { super.pressesEnded(forwarded, with: event) }
    }

    override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        let forwarded = finishEscapePress(presses, forward: false)
        if !forwarded.isEmpty { super.pressesCancelled(forwarded, with: event) }
    }

    private func finishEscapePress(_ presses: Set<UIPress>, forward: Bool) -> Set<UIPress> {
        guard actualLock, presses.contains(where: { $0.key?.keyCode == .keyboardEscape }) else { return presses }
        setEscapePressed(false, legacyTap: forward)
        return Set(presses.filter { $0.key?.keyCode != .keyboardEscape })
    }

    private func connectedMouse() -> GCMouse? {
        if let current = GCMouse.current, current.mouseInput != nil { return current }
        return GCMouse.mice().first(where: { $0.mouseInput != nil })
    }

    @objc private func mouseStateChanged() {
        let device = wantsLock ? connectedMouse() : nil
        let next = device?.mouseInput
        let locked = next != nil && view.window?.windowScene?.pointerLockState?.isLocked == true
        if actualLock != locked {
            actualLock = locked
            dispatch("desklink:mouse-lock", locked)
            if !locked {
                setMouseLockPreference(false)
            }
        }
        updateEscapeButton(locked: locked)
        let capturedInput = locked ? next : nil
        if capturedInput === mouse { return }
        if locked && buttons != 0 { dispatch("desklink:mouse", [0, 0, 0, 0]) }
        mouse?.mouseMovedHandler = nil
        mouse?.scroll.valueChangedHandler = nil
        mouse?.leftButton.pressedChangedHandler = nil
        mouse?.rightButton?.pressedChangedHandler = nil
        mouse?.middleButton?.pressedChangedHandler = nil
        motionFlush?.cancel()
        motionFlush = nil
        mouse = capturedInput
        dx = 0; dy = 0; buttons = 0
        guard let next = capturedInput else { return }
        device?.handlerQueue = .main
        next.mouseMovedHandler = { [weak self] source, x, y in
            guard let self, self.mouse === source, x.isFinite, y.isFinite else { return }
            self.dx += x
            self.dy -= y
            self.scheduleMotion()
        }
        next.scroll.valueChangedHandler = { [weak self, weak next] _, _, y in
            guard let self, let next, self.mouse === next, y.isFinite else { return }
            self.sendMouse(wheel: Int(max(-10, min(10, y)) * -120))
        }
        let inputs = [next.leftButton, next.rightButton, next.middleButton]
        for (index, button) in inputs.enumerated() {
            button?.pressedChangedHandler = { [weak self, weak next] _, _, down in
                guard let self, let next, self.mouse === next else { return }
                let mask = 1 << index
                if down { self.buttons |= mask } else { self.buttons &= ~mask }
                self.sendMouse(wheel: 0)
            }
        }
    }

    private func scheduleMotion() {
        guard motionFlush == nil, abs(dx) >= 1 || abs(dy) >= 1 else { return }
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.motionFlush = nil
            self.sendMouse(wheel: 0)
        }
        motionFlush = work
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(4), execute: work)
    }

    private func sendMouse(wheel: Int) {
        guard actualLock else { return }
        motionFlush?.cancel()
        motionFlush = nil
        // The web client splits large deltas into Windows-sized reports.
        // Send all pending motion with the edge so it cannot trail the click.
        let x = Int(max(-32768, min(32768, dx)))
        let y = Int(max(-32768, min(32768, dy)))
        dx = abs(dx) > 32768 ? 0 : dx - Float(x)
        dy = abs(dy) > 32768 ? 0 : dy - Float(y)
        dispatch("desklink:mouse", [x, y, buttons, wheel])
    }
}
