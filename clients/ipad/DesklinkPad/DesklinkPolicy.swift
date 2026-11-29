import Foundation
import Security

enum DesklinkFailure: LocalizedError {
    case response, loggedOut, offline, signing, timeout, closed, unavailable
    case busy(replaceSession: String?)
    case request(phase: String, status: Int)
    case direct(String)

    static func http(status: Int, path: String, body: Data) -> Self {
        switch status {
        case 401, 403: return .loggedOut
        case 404: return .offline
        case 409 where path == "/api/desklink/offer":
            struct FailureResponse: Decodable {
                struct Detail: Decodable { let code: String; let replaceSession: UUID? }
                let error: Detail
            }
            if let detail = (try? JSONDecoder().decode(FailureResponse.self, from: body))?.error,
               detail.code == "already-exists" {
                return .busy(replaceSession: detail.replaceSession?.uuidString.lowercased())
            }
        case 502, 503, 504: return .unavailable
        default: break
        }
        let phase: String
        switch path {
        case "/api/desklink/ice-config": phase = "네트워크 설정"
        case "/api/desklink/offer": phase = "연결 요청"
        case "/api/desklink/state": phase = "연결 상태 확인"
        default: phase = "서버 요청"
        }
        return .request(phase: phase, status: status)
    }

    var errorDescription: String? {
        switch self {
        case .response: return "Desklink 응답을 확인할 수 없습니다."
        case .loggedOut: return "Google 계정으로 다시 로그인하세요."
        case .offline: return "호스트가 오프라인이거나 연결 요청이 만료됐습니다."
        case .signing: return "이 기기의 Keychain에 로그인 정보를 저장할 수 없습니다."
        case .timeout: return "연결 응답 시간이 초과됐습니다."
        case .closed: return "연결이 종료되었습니다."
        case .busy: return "호스트에서 다른 연결을 사용 중입니다. 그 연결을 종료한 뒤 다시 시도하세요."
        case .unavailable: return "연결 서버가 잠시 응답하지 않습니다."
        case let .request(phase, status): return "\(phase)에 실패했습니다. (HTTP \(status))"
        case let .direct(message): return "직접 연결 · " + String(message.prefix(160))
        }
    }
}

struct DesklinkOrigin: Equatable {
    let host: String
    let port: Int

    init?(_ components: URLComponents) {
        guard components.scheme?.lowercased() == "https",
              let host = components.host?.lowercased(), !host.isEmpty,
              components.user == nil, components.password == nil,
              (1...65535).contains(components.port ?? 443) else { return nil }
        self.host = host
        port = components.port ?? 443
    }

    func owns(_ url: URL) -> Bool {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return false }
        return DesklinkOrigin(components) == self
    }
}

enum DesklinkPolicy {
    static let home = URL(string: "https://desk.junhyuk.site/")!
    static let portal = URL(string: "https://word.junhyuk.site/desklink-auth/")!
    static let callbackScheme = "desklink-ipad-auth"
    static let homeOrigin = DesklinkOrigin(URLComponents(url: home, resolvingAgainstBaseURL: false)!)!
    static let portalOrigin = DesklinkOrigin(URLComponents(url: portal, resolvingAgainstBaseURL: false)!)!

    static func directAddress(_ input: String) -> URL? {
        let address = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard var components = URLComponents(string: address),
              DesklinkOrigin(components) != nil,
              components.percentEncodedPath.isEmpty || components.percentEncodedPath == "/",
              components.query == nil, components.fragment == nil else { return nil }
        components.percentEncodedPath = "/"
        return components.url
    }

    static func token(_ value: String?) -> Bool {
        guard let bytes = value?.utf8, bytes.count == 43 else { return false }
        return bytes.allSatisfy {
            (65...90).contains($0) || (97...122).contains($0) ||
            (48...57).contains($0) || $0 == 45 || $0 == 95
        }
    }

    static func randomState() -> String? {
        var bytes = [UInt8](repeating: 0, count: 32)
        let status = bytes.withUnsafeMutableBytes {
            SecRandomCopyBytes(kSecRandomDefault, $0.count, $0.baseAddress!)
        }
        guard status == errSecSuccess else { return nil }
        return Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func loginURL(from url: URL, state: String) -> URL? {
        guard portalOrigin.owns(url), url.path == portal.path, token(state),
              var components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.fragment == nil, let items = components.queryItems,
              let values = query(items, allowed: ["challenge", "switch"]),
              token(values["challenge"]), values["switch"] == nil || values["switch"] == "1"
        else { return nil }
        components.queryItems = items + [URLQueryItem(name: "ipad", value: state)]
        return components.url
    }

    static func exchangeCode(from url: URL, expectedState: String) -> String? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.scheme == callbackScheme, components.host == "callback",
              components.user == nil, components.password == nil, components.port == nil,
              components.path.isEmpty, components.fragment == nil,
              let items = components.queryItems,
              let values = query(items, allowed: ["code", "state"]),
              let code = values["code"], token(code), token(expectedState),
              values["state"] == expectedState else { return nil }
        return code
    }

    private static func query(_ items: [URLQueryItem], allowed: Set<String>) -> [String: String]? {
        var values: [String: String] = [:]
        for item in items {
            guard allowed.contains(item.name), values[item.name] == nil,
                  let value = item.value, !value.isEmpty else { return nil }
            values[item.name] = value
        }
        return values
    }

}
