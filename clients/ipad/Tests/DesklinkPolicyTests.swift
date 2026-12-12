import Foundation
import XCTest
@testable import DesklinkPolicy

final class DesklinkPolicyTests: XCTestCase {
    private let state = String(repeating: "a", count: 43)
    private let code = String(repeating: "b", count: 43)

    func testDirectAddressRequiresAnUnambiguousHTTPSOrigin() {
        XCTAssertEqual(DesklinkPolicy.directAddress(" https://host.example:8180 ")?.absoluteString,
                       "https://host.example:8180/")
        for input in ["http://host.example", "https://name@host.example", "https://host.example/login",
                      "https://host.example/?code=123", "https://host.example/#fragment", "https://host.example:65536"] {
            XCTAssertNil(DesklinkPolicy.directAddress(input), input)
        }
    }

    func testSSOEntryUsesOnlyConfiguredBridge() {
        let exact = URL(string: "https://word.junhyuk.site/desklink-auth/?challenge=\(code)&switch=1")!
        XCTAssertEqual(DesklinkPolicy.loginURL(from: exact, state: state)?.absoluteString,
                       exact.absoluteString + "&ipad=\(state)")
        let direct = URL(string: "https://desk.junhyuk.site/api/desk-auth/start?desk_challenge=\(code)&signup=1&mode=desk-bridge")!
        XCTAssertEqual(DesklinkPolicy.loginURL(from: direct, state: state)?.absoluteString,
                       direct.absoluteString + "&desk_ipad=\(state)")
        for input in ["https://word.junhyuk.site.example/desklink-auth/?challenge=\(code)",
                      exact.absoluteString + "&challenge=\(state)", exact.absoluteString + "&ipad=\(state)",
                      direct.absoluteString + "&desk_ipad=\(state)", direct.absoluteString + "&desk_ipad_handoff=1",
                      direct.absoluteString + "&returnTo=external",
                      "https://word.junhyuk.site/desklink-auth/other?challenge=\(code)"] {
            XCTAssertNil(DesklinkPolicy.loginURL(from: URL(string: input)!, state: state))
        }
    }

    func testOAuthCallbackRequiresExactStateAndSingleUseCodeFormat() {
        let exact = "desklink-ipad-auth://callback?code=\(code)&state=\(state)"
        XCTAssertEqual(DesklinkPolicy.exchangeCode(from: URL(string: exact)!, expectedState: state), code)
        for input in [exact + "#fragment", exact + "&state=\(state)", exact + "&returnTo=other",
                      "desklink-ipad-auth://callback.evil?code=\(code)&state=\(state)",
                      "desklink-ipad-auth://callback?code=mismatch&state=\(state)",
                      "desklink-ipad-auth://callback?code=\(code)&state=\(code)"] {
            XCTAssertNil(DesklinkPolicy.exchangeCode(from: URL(string: input)!, expectedState: state))
        }
    }

    func testNativeHandoffUsesTheHashedProofOnlyOnTheDirectBridge() {
        let challenge = DesklinkPolicy.handoffChallenge(state)
        XCTAssertEqual(challenge, "ZtNPunH49FD35FWYhT5Tv8I7vRKQJ8uxMaL0_9eHjNA")
        let direct = URL(string: "https://desk.junhyuk.site/api/desk-auth/start?desk_challenge=\(code)&signup=1&mode=desk-bridge")!
        XCTAssertEqual(DesklinkPolicy.loginURL(from: direct, state: challenge, serverHandoff: true)?.absoluteString,
                       direct.absoluteString + "&desk_ipad=\(challenge)&desk_ipad_handoff=1")
        let legacy = URL(string: "https://word.junhyuk.site/desklink-auth/?challenge=\(code)")!
        XCTAssertNil(DesklinkPolicy.loginURL(from: legacy, state: challenge, serverHandoff: true))
    }

    func testSystemRandomStateHasExpectedEncoding() throws {
        let first = try XCTUnwrap(DesklinkPolicy.randomState())
        let second = try XCTUnwrap(DesklinkPolicy.randomState())
        XCTAssertTrue(DesklinkPolicy.token(first))
        XCTAssertTrue(DesklinkPolicy.token(second))
        XCTAssertNotEqual(first, second)
    }

    func testWebLoginReturnsOnlyToDeskOriginWithOneTimeCode() {
        let result = DesklinkPolicy.webLoginReturn(code: code)
        XCTAssertEqual(result?.absoluteString, "https://desk.junhyuk.site/?code=" + code)
        XCTAssertNil(DesklinkPolicy.webLoginReturn(code: "invalid&redirect=https://example.test"))
    }
}
