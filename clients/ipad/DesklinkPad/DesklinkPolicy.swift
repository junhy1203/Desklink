import CryptoKit
import Foundation
import Security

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
    static let portal = URL(string: "https://desk.junhyuk.site/api/desk-auth/start")!
    static let ipadHandoff = URL(string: "https://desk.junhyuk.site/api/desk-auth/ipad-handoff")!
    static let legacyPortal = URL(string: "https://word.junhyuk.site/desklink-auth/")!
    static let callbackScheme = "desklink-ipad-auth"
    static let failedLoginCallback = URL(string: "desklink-ipad-auth://callback/failed")!
    static let homeOrigin = DesklinkOrigin(URLComponents(url: home, resolvingAgainstBaseURL: false)!)!
    static let portalOrigin = DesklinkOrigin(URLComponents(url: portal, resolvingAgainstBaseURL: false)!)!
    static let legacyPortalOrigin = DesklinkOrigin(URLComponents(url: legacyPortal, resolvingAgainstBaseURL: false)!)!

    static func isLoginPortal(_ url: URL) -> Bool {
        (portalOrigin.owns(url) && url.path == portal.path) || (legacyPortalOrigin.owns(url) && url.path == legacyPortal.path)
    }

    static func webLoginReturn(code: String) -> URL? {
        guard token(code), var result = URLComponents(url: home, resolvingAgainstBaseURL: false) else { return nil }
        result.queryItems = [URLQueryItem(name: "code", value: code)]
        return result.url
    }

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
        return base64URL(Data(bytes))
    }

    static func handoffChallenge(_ proof: String) -> String {
        base64URL(Data(SHA256.hash(data: Data(proof.utf8))))
    }

    private static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func loginURL(from url: URL, state: String, serverHandoff: Bool = false) -> URL? {
        let direct = portalOrigin.owns(url)
        let challenge = direct ? "desk_challenge" : "challenge"
        let switchKey = direct ? "desk_switch" : "switch"
        guard isLoginPortal(url), token(state), !serverHandoff || direct,
              var components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.fragment == nil, let items = components.queryItems,
              let values = query(items, allowed: direct ? [challenge, switchKey, "signup", "mode"] : [challenge, switchKey]),
              token(values[challenge]), values[switchKey] == nil || values[switchKey] == "1",
              !direct || (values["signup"] == "1" && values["mode"] == "desk-bridge")
        else { return nil }
        components.queryItems = items + [URLQueryItem(name: direct ? "desk_ipad" : "ipad", value: state)]
        if serverHandoff { components.queryItems?.append(URLQueryItem(name: "desk_ipad_handoff", value: "1")) }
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
