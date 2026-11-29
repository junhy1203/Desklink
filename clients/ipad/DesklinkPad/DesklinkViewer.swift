import AuthenticationServices
import UIKit
import WebKit

private final class ViewerMessageRelay: NSObject, WKScriptMessageHandler {
    weak var viewer: DesklinkViewer?

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        viewer?.receive(message)
    }
}

final class DesklinkViewer: UIViewController, WKNavigationDelegate, WKUIDelegate,
                            ASWebAuthenticationPresentationContextProviding {
    private let background = UIColor(red: 11 / 255, green: 15 / 255, blue: 23 / 255, alpha: 1)
    private let canvas = UIView()
    private let toolbar = UIToolbar()
    private let privacyCover = UIView()
    private let relay = ViewerMessageRelay()
    private let world = WKContentWorld.world(name: "DesklinkViewer")
    private var browser: WKWebView?
    private var entry = DesklinkPolicy.home
    private var origin = DesklinkPolicy.homeOrigin
    private var cloud = true
    private var viewing = false
    private var active = false
    private var selectedTheme = "dark"
    private var systemStyle: UIUserInterfaceStyle = .unspecified
    private var normalConstraints: [NSLayoutConstraint] = []
    private var immersiveConstraints: [NSLayoutConstraint] = []
    private var authSession: ASWebAuthenticationSession?
    private var pendingState: String?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = background
        systemStyle = traitCollection.userInterfaceStyle
        relay.viewer = self
        canvas.translatesAutoresizingMaskIntoConstraints = false
        toolbar.translatesAutoresizingMaskIntoConstraints = false
        privacyCover.translatesAutoresizingMaskIntoConstraints = false
        privacyCover.backgroundColor = background
        privacyCover.isHidden = true
        view.addSubview(canvas)
        view.addSubview(toolbar)
        view.addSubview(privacyCover)
        let safe = view.safeAreaLayoutGuide
        normalConstraints = [
            canvas.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            canvas.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            canvas.topAnchor.constraint(equalTo: safe.topAnchor),
            canvas.bottomAnchor.constraint(equalTo: toolbar.topAnchor)
        ]
        immersiveConstraints = [
            canvas.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            canvas.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            canvas.topAnchor.constraint(equalTo: view.topAnchor),
            canvas.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ]
        NSLayoutConstraint.activate([
            toolbar.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            toolbar.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
            toolbar.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
            toolbar.heightAnchor.constraint(equalToConstant: 50),
            privacyCover.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            privacyCover.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            privacyCover.topAnchor.constraint(equalTo: view.topAnchor),
            privacyCover.bottomAnchor.constraint(equalTo: view.bottomAnchor)
        ])
        NSLayoutConstraint.activate(normalConstraints)
        show(DesklinkPolicy.home, cloud: true)
    }

    private func show(_ url: URL, cloud: Bool) {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let origin = DesklinkOrigin(parts) else { return }
        stopAuthentication()
        browser?.stopLoading()
        browser?.configuration.userContentController.removeScriptMessageHandler(forName: "viewer", contentWorld: world)
        browser?.removeFromSuperview()
        self.cloud = cloud
        self.origin = origin
        entry = url
        updateViewing(false)
        updateToolbar()

        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = cloud ? .default() : .nonPersistent()
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.applicationNameForUserAgent = "DesklinkIPad/1.0"
        configuration.userContentController.add(relay, contentWorld: world, name: "viewer")
        let observer = """
        (() => {
          let previous = "";
          const sync = () => {
            const remote = Boolean(document.querySelector(".stage:not([hidden])"));
            const theme = document.documentElement.dataset.theme || "dark";
            const state = String(remote) + theme;
            if (state === previous) return;
            previous = state;
            window.webkit.messageHandlers.viewer.postMessage({remote, theme});
          };
          new MutationObserver(sync).observe(document.documentElement, {
            subtree: true, childList: true, attributes: true, attributeFilter: ["hidden", "data-theme"]
          });
          sync();
        })();
        """
        configuration.userContentController.addUserScript(WKUserScript(
            source: observer, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: world
        ))
        let browser = WKWebView(frame: .zero, configuration: configuration)
        browser.translatesAutoresizingMaskIntoConstraints = false
        browser.isOpaque = false
        browser.backgroundColor = background
        browser.scrollView.contentInsetAdjustmentBehavior = .never
        browser.allowsBackForwardNavigationGestures = false
        browser.navigationDelegate = self
        browser.uiDelegate = self
        canvas.addSubview(browser)
        NSLayoutConstraint.activate([
            browser.leadingAnchor.constraint(equalTo: canvas.leadingAnchor),
            browser.trailingAnchor.constraint(equalTo: canvas.trailingAnchor),
            browser.topAnchor.constraint(equalTo: canvas.topAnchor),
            browser.bottomAnchor.constraint(equalTo: canvas.bottomAnchor)
        ])
        self.browser = browser
        browser.load(URLRequest(url: entry))
    }

    func receive(_ message: WKScriptMessage) {
        guard message.webView === browser, message.frameInfo.isMainFrame,
              let source = message.frameInfo.request.url, origin.owns(source),
              let state = message.body as? [String: Any],
              let remote = state["remote"] as? Bool,
              let theme = state["theme"] as? String,
              ["dark", "light", "system"].contains(theme) else { return }
        selectedTheme = theme
        updateViewerTheme()
        updateViewing(remote)
    }

    private func updateViewerTheme() {
        overrideUserInterfaceStyle = selectedTheme == "system" ? .unspecified : selectedTheme == "light" ? .light : .dark
        view.backgroundColor = prefersLight ? UIColor(red: 245 / 255, green: 247 / 255, blue: 251 / 255, alpha: 1) : background
        updateToolbar()
        setNeedsStatusBarAppearanceUpdate()
    }

    private var prefersLight: Bool {
        selectedTheme == "light" || (selectedTheme == "system" && systemStyle == .light)
    }

    private func updateViewing(_ value: Bool) {
        if viewing != value {
            viewing = value
            NSLayoutConstraint.deactivate(value ? normalConstraints : immersiveConstraints)
            NSLayoutConstraint.activate(value ? immersiveConstraints : normalConstraints)
            toolbar.isHidden = value
            setNeedsStatusBarAppearanceUpdate()
            setNeedsUpdateOfHomeIndicatorAutoHidden()
        }
        UIApplication.shared.isIdleTimerDisabled = active && viewing
    }

    override var prefersStatusBarHidden: Bool { viewing }
    override var preferredStatusBarStyle: UIStatusBarStyle { prefersLight ? .darkContent : .lightContent }
    override var prefersHomeIndicatorAutoHidden: Bool { viewing }

    override func traitCollectionDidChange(_ old: UITraitCollection?) {
        super.traitCollectionDidChange(old)
        if selectedTheme == "system" {
            systemStyle = view.window?.windowScene?.traitCollection.userInterfaceStyle ?? traitCollection.userInterfaceStyle
            updateViewerTheme()
        }
    }

    func foreground(_ value: Bool) {
        active = value
        UIApplication.shared.isIdleTimerDisabled = active && viewing
        guard isViewLoaded else { return }
        privacyCover.isHidden = value
    }

    func tearDown() {
        foreground(false)
        stopAuthentication()
        browser?.stopLoading()
        browser?.removeFromSuperview()
        browser = nil
    }

    private func updateToolbar() {
        let appearance = UIToolbarAppearance()
        appearance.configureWithOpaqueBackground()
        appearance.backgroundColor = prefersLight ? .white : UIColor(red: 16 / 255, green: 23 / 255, blue: 34 / 255, alpha: 1)
        toolbar.standardAppearance = appearance
        toolbar.scrollEdgeAppearance = appearance
        toolbar.tintColor = UIColor(red: 59 / 255, green: 130 / 255, blue: 246 / 255, alpha: 1)
        let direct = UIAction(title: "호스트 직접 연결", image: UIImage(systemName: "link")) { [weak self] _ in
            self?.openDirectSettings()
        }
        let menu = UIBarButtonItem(title: "고급 연결", image: UIImage(systemName: "ellipsis.circle"),
                                   primaryAction: nil, menu: UIMenu(children: [direct]))
        menu.accessibilityLabel = "고급 연결"
        var items: [UIBarButtonItem] = []
        if !cloud {
            items.append(UIBarButtonItem(title: "내 컴퓨터", primaryAction: UIAction { [weak self] _ in
                self?.show(DesklinkPolicy.home, cloud: true)
            }, menu: nil))
        }
        items.append(UIBarButtonItem(systemItem: .flexibleSpace))
        items.append(menu)
        toolbar.items = items
    }

    private func openDirectSettings(initialAddress: String? = nil, invalid: Bool = false) {
        let dialog = UIAlertController(title: "호스트 직접 연결",
            message: invalid ? "주소를 확인하고 신뢰하는 HTTPS 호스트를 입력하세요." :
                "신뢰하는 Windows 호스트의 HTTPS 주소를 입력하세요.", preferredStyle: .alert)
        dialog.addTextField {
            $0.placeholder = "https://호스트:포트"
            $0.text = initialAddress
            $0.keyboardType = .URL
            $0.autocorrectionType = .no
            $0.autocapitalizationType = .none
            $0.spellCheckingType = .no
        }
        dialog.addAction(UIAlertAction(title: "취소", style: .cancel))
        dialog.addAction(UIAlertAction(title: "호스트 열기", style: .default) { [weak self, weak dialog] _ in
            let input = dialog?.textFields?.first?.text ?? ""
            guard let url = DesklinkPolicy.directAddress(input) else {
                DispatchQueue.main.async { [weak self] in self?.openDirectSettings(initialAddress: input, invalid: true) }
                return
            }
            self?.show(url, cloud: DesklinkPolicy.homeOrigin.owns(url))
        })
        present(dialog, animated: true)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard webView === browser, let url = action.request.url,
              action.targetFrame?.isMainFrame != false else {
            decisionHandler(.cancel)
            return
        }
        if action.targetFrame != nil && origin.owns(url) && url.path == "/" {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        handleExternalNavigation(action, url: url)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if webView === browser, action.targetFrame == nil, let url = action.request.url {
            handleExternalNavigation(action, url: url)
        }
        return nil
    }

    private func handleExternalNavigation(_ action: WKNavigationAction, url: URL) {
        guard cloud, action.sourceFrame.isMainFrame,
              let source = action.sourceFrame.request.url, origin.owns(source) else { return }
        if DesklinkPolicy.portalOrigin.owns(url) && url.path == DesklinkPolicy.portal.path {
            beginAuthentication(url)
        } else if action.navigationType == .linkActivated && DesklinkPolicy.allowsExternalLink(url) {
            UIApplication.shared.open(url)
        }
    }

    private func beginAuthentication(_ url: URL) {
        guard authSession == nil, let window = view.window,
              let state = DesklinkPolicy.randomState(),
              let loginURL = DesklinkPolicy.loginURL(from: url, state: state) else { return }
        pendingState = state
        let session = ASWebAuthenticationSession(url: loginURL, callbackURLScheme: DesklinkPolicy.callbackScheme) {
            [weak self] callback, error in
            DispatchQueue.main.async { [weak self] in
                guard let self, self.pendingState == state else { return }
                self.pendingState = nil
                self.authSession = nil
                guard let callback, let exchange = DesklinkPolicy.exchangeURL(from: callback, expectedState: state) else {
                    let cancelled = (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin
                    if !cancelled { self.showNotice("로그인 응답을 확인할 수 없습니다. 다시 시도하세요.") }
                    return
                }
                // Keep this WebView alive so the original Desk PKCE verifier stays in its sessionStorage.
                var request = URLRequest(url: exchange, cachePolicy: .reloadIgnoringLocalCacheData)
                request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
                self.browser?.load(request)
            }
        }
        session.presentationContextProvider = self
        authSession = session
        if !session.start() {
            stopAuthentication()
            if window.isKeyWindow { showNotice("시스템 로그인 창을 열 수 없습니다.") }
        }
    }

    private func stopAuthentication() {
        pendingState = nil
        authSession?.cancel()
        authSession = nil
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        view.window ?? ASPresentationAnchor()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard webView === browser, (error as NSError).code != NSURLErrorCancelled else { return }
        showNotice("서버에 연결할 수 없습니다. 네트워크와 HTTPS 인증서를 확인하세요.", retry: true)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        self.webView(webView, didFailProvisionalNavigation: navigation, withError: error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard webView === browser else { return }
        updateViewing(false)
        showNotice("화면이 종료되었습니다. 새로고침 후 다시 연결하세요.", retry: true)
    }

    private func showNotice(_ message: String, retry: Bool = false) {
        guard presentedViewController == nil, view.window != nil else { return }
        let dialog = UIAlertController(title: "Desklink", message: message, preferredStyle: .alert)
        dialog.addAction(UIAlertAction(title: "닫기", style: .cancel))
        if retry {
            dialog.addAction(UIAlertAction(title: "다시 시도", style: .default) { [weak self] _ in
                guard let self else { return }
                self.browser?.load(URLRequest(url: self.entry))
            })
        }
        present(dialog, animated: true)
    }
}
