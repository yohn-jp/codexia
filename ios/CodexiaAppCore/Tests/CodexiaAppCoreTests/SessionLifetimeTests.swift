import CodexiaAppCore
@testable import CodexiaTransport
import Foundation
import XCTest

final class SessionLifetimeTests: XCTestCase {
    func testScopeChangesOnAccountSwitchAndSignInButNotOnReverification() {
        var lifetime = SessionLifetime()
        XCTAssertNil(lifetime.scope)
        XCTAssertFalse(lifetime.authenticate("owner-a"))
        let first = lifetime.scope
        XCTAssertFalse(lifetime.authenticate("owner-a"))
        XCTAssertEqual(lifetime.scope, first)

        XCTAssertTrue(lifetime.authenticate("owner-b"))
        XCTAssertNotEqual(lifetime.scope, first)

        lifetime.end()
        XCTAssertNil(lifetime.scope)
        XCTAssertFalse(lifetime.authenticate("owner-a"))
        XCTAssertNotEqual(lifetime.scope, first)
    }

    func testClosingStartsNoOperationAndTheLastEndSettles() {
        var lifetime = SessionLifetime()
        XCTAssertTrue(lifetime.beginOperation())
        XCTAssertTrue(lifetime.beginOperation())
        XCTAssertFalse(lifetime.endOperation())
        XCTAssertTrue(lifetime.endOperation())

        lifetime.beginClosing()
        XCTAssertFalse(lifetime.beginOperation())
        XCTAssertEqual(lifetime.activeOperations, 0)
        lifetime.endClosing()
        XCTAssertTrue(lifetime.beginOperation())
    }

    func testOnlyLapsedCredentialsRequireSignIn() {
        XCTAssertTrue(SessionLifetime.requiresSignIn(after: OAuthError.signInRequired))
        XCTAssertTrue(SessionLifetime.requiresSignIn(after: APIFailure(status: 401, code: nil)))
        let retryable: [any Error] = [
            URLError(.networkConnectionLost), OAuthError.sessionBusy, OAuthError.endpointRejected(status: 503),
            APIFailure(status: 403, code: nil),
        ]
        for error in retryable { XCTAssertFalse(SessionLifetime.requiresSignIn(after: error), "\(error)") }
    }
}
