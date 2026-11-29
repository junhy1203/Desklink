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
    private var wantsLock = false
    private var actualLock = false
    private weak var mouse: GCMouseInput?
    private var displayLink: CADisplayLink?
    private var dx: Float = 0
    private var dy: Float = 0
    private var buttons = 0

    override var prefersPointerLocked: Bool { wantsLock }
    override var prefersStatusBarHidden: Bool { streaming }
    override var prefersHomeIndicatorAutoHidden: Bool { streaming }

    override func loadView() {
        let config = WKWebViewConfiguration()
        config.applicationNameForUserAgent = "DesklinkiPad/1.0"
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.isElementFullscreenEnabled = true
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
        case ("mouse", "value", "lock") where streaming:
            wantsLock = true
            setNeedsUpdateOfPrefersPointerLocked()
            mouseStateChanged()
        case ("mouse", "value", "unlock"): unlock()
        default: break
        }
    }

    private func dispatch(_ name: String, _ detail: Any) {
        guard let url = webView.url, allows(url), let data = try? JSONSerialization.data(withJSONObject: [name, detail]),
              let args = String(data: data, encoding: .utf8) else { return }
        webView.evaluateJavaScript("(([type, detail]) => window.dispatchEvent(new CustomEvent(type, {detail})))(" + args + ")")
    }

    private func setStreaming(_ active: Bool) {
        streaming = active
        if !active { unlock() }
        UIApplication.shared.isIdleTimerDisabled = active && UIApplication.shared.applicationState == .active
        setNeedsStatusBarAppearanceUpdate()
        setNeedsUpdateOfHomeIndicatorAutoHidden()
    }

    @objc private func resignActive() {
        unlock()
        UIApplication.shared.isIdleTimerDisabled = false
    }

    private func unlock() {
        if wantsLock { wantsLock = false; setNeedsUpdateOfPrefersPointerLocked() }
        mouseStateChanged()
    }

    @objc private func mouseStateChanged() {
        let locked = wantsLock && view.window?.windowScene?.pointerLockState?.isLocked == true
        if actualLock != locked {
            actualLock = locked
            dispatch("desklink:mouse-lock", locked)
            if !locked {
                if wantsLock { wantsLock = false; setNeedsUpdateOfPrefersPointerLocked() }
                dispatch("desklink:mouse", NSNull())
            }
        }
        let device = locked ? GCMouse.current : nil
        let next = device?.mouseInput
        if next === mouse { return }
        mouse?.mouseMovedHandler = nil
        mouse?.scroll.valueChangedHandler = nil
        mouse?.leftButton.pressedChangedHandler = nil
        mouse?.rightButton?.pressedChangedHandler = nil
        mouse?.middleButton?.pressedChangedHandler = nil
        displayLink?.invalidate()
        displayLink = nil
        mouse = next
        dx = 0; dy = 0; buttons = 0
        guard let next else { return }
        device?.handlerQueue = .main
        next.mouseMovedHandler = { [weak self] source, x, y in
            guard let self, self.mouse === source, x.isFinite, y.isFinite else { return }
            self.dx += x
            self.dy -= y
        }
        next.scroll.valueChangedHandler = { [weak self] _, _, y in
            guard let self, self.actualLock, y.isFinite else { return }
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
        let link = CADisplayLink(target: self, selector: #selector(flushMotion))
        link.add(to: .main, forMode: .common)
        displayLink = link
    }

    @objc private func flushMotion() {
        if abs(dx) >= 1 || abs(dy) >= 1 { sendMouse(wheel: 0) }
    }

    private func sendMouse(wheel: Int) {
        guard actualLock else { return }
        let x = Int(max(-2048, min(2048, dx)))
        let y = Int(max(-2048, min(2048, dy)))
        dx -= Float(x); dy -= Float(y)
        dispatch("desklink:mouse", [x, y, buttons, wheel])
    }
}
