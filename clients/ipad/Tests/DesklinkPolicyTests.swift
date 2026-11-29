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
        for input in ["https://word.junhyuk.site.example/desklink-auth/?challenge=\(code)",
                      exact.absoluteString + "&challenge=\(state)", exact.absoluteString + "&ipad=\(state)",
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

    func testSystemRandomStateHasExpectedEncoding() throws {
        let first = try XCTUnwrap(DesklinkPolicy.randomState())
        let second = try XCTUnwrap(DesklinkPolicy.randomState())
        XCTAssertTrue(DesklinkPolicy.token(first))
        XCTAssertTrue(DesklinkPolicy.token(second))
        XCTAssertNotEqual(first, second)
    }

    func testOnlyExistingOfferConflictIsRetriedAsBusy() {
        let busy = Data(#"{"error":{"code":"already-exists","message":"device busy"}}"#.utf8)
        let other = Data(#"{"error":{"code":"aborted"}}"#.utf8)
        let offer = "/api/desklink/offer"
        guard case .busy(nil) = DesklinkFailure.http(status: 409, path: offer, body: busy)
        else { return XCTFail("Device busy must be retriable") }
        let replace = Data(#"{"error":{"code":"already-exists","replaceSession":"6e6068ab-d0b9-420c-8269-29faee9ecc98"}}"#.utf8)
        guard case let .busy(session) = DesklinkFailure.http(status: 409, path: offer, body: replace)
        else { return XCTFail("Device busy must retain the replacement ID") }
        XCTAssertEqual(session, "6e6068ab-d0b9-420c-8269-29faee9ecc98")
        for (path, body) in [(offer, other), ("/api/desklink/state", busy), (offer, Data())] {
            guard case .request(_, 409) = DesklinkFailure.http(status: 409, path: path, body: body)
            else { return XCTFail("Unrelated conflict must retain its request status") }
        }
    }

    func testSignalingErrorsPreserveStageAndDistinguishTemporaryOutage() {
        let path = "/api/desklink/state"
        guard case .unavailable = DesklinkFailure.http(status: 503, path: path, body: Data())
        else { return XCTFail("A temporary outage must be retriable") }
        XCTAssertEqual(DesklinkFailure.http(status: 429, path: path, body: Data()).errorDescription,
                       "연결 상태 확인에 실패했습니다. (HTTP 429)")
    }
}
