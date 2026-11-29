import AuthenticationServices
import CryptoKit
import Foundation
import Security
import SwiftUI
import UIKit

struct DesklinkDevice: Identifiable, Decodable {
    let id: String
    let name: String
    let os: String?
    let online: Bool
    let favorite: Bool?
}

struct DesklinkAccount: Decodable {
    let uid: String
    let email: String
}

enum DesklinkFailure: LocalizedError {
    case response, loggedOut, rejected, offline, signing, timeout, closed

    var errorDescription: String? {
        switch self {
        case .response: return "Desklink 응답을 확인할 수 없습니다."
        case .loggedOut: return "Google 계정으로 다시 로그인하세요."
        case .rejected: return "호스트 또는 서버가 요청을 거부했습니다."
        case .offline: return "호스트가 오프라인이거나 연결 요청이 만료됐습니다."
        case .signing: return "이 기기의 Keychain에 로그인 정보를 저장할 수 없습니다."
        case .timeout: return "연결 응답 시간이 초과됐습니다."
        case .closed: return "연결이 종료되었습니다."
        }
    }
}

private final class ExactOriginDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

private enum DesklinkKeychain {
    static var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Bundle.main.bundleIdentifier ?? "site.junhyuk.desklink.ipad",
            kSecAttrAccount as String: "Desklink session"
        ]
    }

    static func load() -> String? {
        var request = query
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(request as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data, let value = String(data: data, encoding: .utf8),
              DesklinkPolicy.token(value) else { return nil }
        return value
    }

    static func save(_ value: String) throws {
        let data = Data(value.utf8)
        let metadata: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]
        let updated = SecItemUpdate(query as CFDictionary, metadata as CFDictionary)
        if updated == errSecSuccess { return }
        guard updated == errSecItemNotFound else { throw DesklinkFailure.signing }
        let entry = query.merging(metadata) { _, value in value }
        guard SecItemAdd(entry as CFDictionary, nil) == errSecSuccess else { throw DesklinkFailure.signing }
    }

    static func remove() {
        SecItemDelete(query as CFDictionary)
    }
}

@MainActor
final class DesklinkDirectory: NSObject, ObservableObject, ASWebAuthenticationPresentationContextProviding {
    @Published private(set) var account: DesklinkAccount?
    @Published private(set) var devices: [DesklinkDevice] = []
    @Published private(set) var loading = false
    @Published private(set) var authenticating = false
    @Published var notice: String?
    private let transport: URLSession
    private var token = DesklinkKeychain.load()
    private var csrf: String?
    private var authentication: ASWebAuthenticationSession?
    private var revision = 0
    private let origin = "https://desk.junhyuk.site"

    override init() {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 10
        transport = URLSession(configuration: config, delegate: ExactOriginDelegate(), delegateQueue: nil)
        super.init()
    }

    func refresh() async {
        if loading || authenticating { return }
        guard token != nil else { return }
        loading = true
        let expected = revision
        defer { if expected == revision { loading = false } }
        do {
            struct Bootstrap: Decodable { let user: DesklinkAccount?; let csrf: String? }
            let (data, _) = try await request("/api/desk-auth/session")
            let bootstrap = try JSONDecoder().decode(Bootstrap.self, from: data)
            guard expected == revision else { return }
            guard let user = bootstrap.user, let proof = bootstrap.csrf else {
                forgetLocalAccount()
                return
            }
            account = user
            csrf = proof
            try await refreshDevices(expected: expected)
        } catch is CancellationError {} catch {
            if expected == revision { notice = error.localizedDescription }
        }
    }

    private func refreshDevices(expected: Int) async throws {
        struct Listing: Decodable { let devices: [DesklinkDevice] }
        let result: Listing = try await call("list", [:])
        if expected == revision { devices = result.devices }
    }

    func setFavorite(_ device: DesklinkDevice) async {
        let expected = revision
        do {
            _ = try await send("favorite", ["device": device.id, "favorite": !(device.favorite ?? false)])
            try await refreshDevices(expected: expected)
        } catch { if expected == revision { notice = error.localizedDescription } }
    }

    func signIn() {
        guard authentication == nil,
              let verifier = DesklinkPolicy.randomState(), let state = DesklinkPolicy.randomState() else { return }
        let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        var login = URLComponents(url: DesklinkPolicy.portal, resolvingAgainstBaseURL: false)!
        login.queryItems = [URLQueryItem(name: "challenge", value: challenge)]
        if account != nil { login.queryItems?.append(URLQueryItem(name: "switch", value: "1")) }
        guard let source = login.url, let url = DesklinkPolicy.loginURL(from: source, state: state) else { return }
        revision += 1
        let expected = revision
        loading = false
        authenticating = true
        notice = nil
        let session = ASWebAuthenticationSession(url: url, callbackURLScheme: DesklinkPolicy.callbackScheme) {
            [weak self] callback, error in
            Task { @MainActor [weak self] in
                guard let self, self.revision == expected else { return }
                self.authentication = nil
                guard let callback, let code = DesklinkPolicy.exchangeCode(from: callback, expectedState: state) else {
                    self.authenticating = false
                    if (error as? ASWebAuthenticationSessionError)?.code != .canceledLogin {
                        self.notice = "로그인 응답을 확인할 수 없습니다."
                    }
                    return
                }
                await self.completeLogin(code: code, verifier: verifier, expected: expected)
            }
        }
        session.presentationContextProvider = self
        authentication = session
        if !session.start() {
            authentication = nil
            authenticating = false
            notice = "시스템 로그인 창을 열 수 없습니다."
        }
    }

    private func completeLogin(code: String, verifier: String, expected: Int) async {
        defer { if expected == revision { authenticating = false } }
        do {
            struct Login: Decodable { let user: DesklinkAccount; let csrf: String }
            let (data, response) = try await request("/api/desk-auth/exchange", body: ["code": code, "verifier": verifier])
            let result = try JSONDecoder().decode(Login.self, from: data)
            guard expected == revision else { return }
            guard let cookie = response.value(forHTTPHeaderField: "Set-Cookie").flatMap({
                HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": $0], for: DesklinkPolicy.home)
                    .first { $0.name == "__Host-MS-desk" && $0.isSecure && $0.path == "/" }
            }), DesklinkPolicy.token(cookie.value) else { throw DesklinkFailure.response }
            try DesklinkKeychain.save(cookie.value)
            devices = []
            token = cookie.value
            csrf = result.csrf
            account = result.user
            try await refreshDevices(expected: expected)
        } catch { if expected == revision { notice = error.localizedDescription } }
    }

    func signOut() async {
        revision += 1
        let expected = revision
        authentication?.cancel()
        authentication = nil
        authenticating = true
        defer { if expected == revision { authenticating = false } }
        var revoked = false
        do {
            _ = try await request("/api/desk-auth/logout", body: [:], authenticated: true)
            revoked = true
        } catch {}
        guard expected == revision else { return }
        forgetLocalAccount()
        notice = revoked ? nil : "이 iPad에서 로그아웃했습니다. 서버 세션 폐기는 확인하지 못했습니다."
    }

    private func forgetLocalAccount() {
        DesklinkKeychain.remove()
        token = nil
        csrf = nil
        account = nil
        devices = []
        loading = false
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows).first(where: \.isKeyWindow) ?? ASPresentationAnchor()
    }

    func call<Result: Decodable>(_ action: String, _ body: [String: Any]) async throws -> Result {
        try JSONDecoder().decode(Result.self, from: await send(action, body))
    }

    func send(_ action: String, _ body: [String: Any]) async throws -> Data {
        guard ["list","favorite","offer","state","close","ice-config"].contains(action) else {
            throw DesklinkFailure.response
        }
        return try await request("/api/desklink/" + action, body: body, authenticated: true).0
    }

    private func request(_ path: String, body: [String: Any]? = nil,
                         authenticated: Bool = false) async throws -> (Data, HTTPURLResponse) {
        let url = URL(string: origin + path)!
        var request = URLRequest(url: url)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        if let token { request.setValue("__Host-MS-desk=" + token, forHTTPHeaderField: "Cookie") }
        if let body {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue(origin, forHTTPHeaderField: "Origin")
            if authenticated {
                guard let csrf, token != nil else { throw DesklinkFailure.loggedOut }
                request.setValue(csrf, forHTTPHeaderField: "X-MultiServer-CSRF")
            }
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, response) = try await transport.data(for: request)
        guard let response = response as? HTTPURLResponse, let returned = response.url,
              DesklinkPolicy.homeOrigin.owns(returned), data.count <= 512 * 1024 else { throw DesklinkFailure.response }
        switch response.statusCode {
        case 200...299: return (data, response)
        case 401, 403: throw DesklinkFailure.loggedOut
        case 404: throw DesklinkFailure.offline
        default: throw DesklinkFailure.rejected
        }
    }
}
