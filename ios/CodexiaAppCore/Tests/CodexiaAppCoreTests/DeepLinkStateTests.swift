import CodexiaAppCore
import XCTest

final class DeepLinkStateTests: XCTestCase {
    private var state = DeepLinkState()
    private let session = DeepLinkState.Session.active(SessionScope(ownerID: "owner-a"))

    func testLinkHeldDuringRestoreIsFollowedOnce() throws {
        XCTAssertEqual(state.handle(.received(projectID: "a"), session: .restoring), .nothing)
        let request = try requestID(state.handle(.evaluate, session: session))
        // A second evaluation does not protect the same request twice.
        XCTAssertEqual(state.handle(.evaluate, session: session), .nothing)
        XCTAssertEqual(finish(request), .navigate(projectID: "a"))
        XCTAssertEqual(finish(request), .nothing)
        XCTAssertEqual(state.handle(.evaluate, session: session), .nothing)
    }

    func testLatestLinkWinsWhileEarlierProtectionIsRunning() throws {
        let first = try requestID(state.handle(.received(projectID: "a"), session: session))
        let second = try requestID(state.handle(.received(projectID: "b"), session: session))
        XCTAssertEqual(finish(first), .nothing)
        XCTAssertEqual(finish(second), .navigate(projectID: "b"))
        XCTAssertEqual(finish(first), .nothing)
    }

    func testClosedSessionDoesNotTakeOrOverwriteALink() throws {
        XCTAssertEqual(state.handle(.received(projectID: "a"), session: .closed), .nothing)
        XCTAssertEqual(state.handle(.evaluate, session: session), .nothing)

        XCTAssertEqual(state.handle(.received(projectID: "b"), session: .restoring), .nothing)
        XCTAssertEqual(state.handle(.received(projectID: "c"), session: .closed), .nothing)
        let request = try requestID(state.handle(.evaluate, session: session))
        XCTAssertEqual(finish(request), .navigate(projectID: "b"))
    }

    func testSavingAndComposingHoldTheLinkUntilOperationsSettle() throws {
        var request = try requestID(state.handle(.received(projectID: "a"), session: session))
        XCTAssertEqual(finish(request, busy: true), .hold(.busy))
        request = try requestID(state.handle(.operationsSettled, session: session))
        XCTAssertEqual(finish(request, .composing), .hold(.composing))
        request = try requestID(state.handle(.operationsSettled, session: session))
        XCTAssertEqual(finish(request), .navigate(projectID: "a"))
        XCTAssertEqual(state.handle(.operationsSettled, session: session), .nothing)
    }

    func testFailedProtectionWaitsForTheLinkToBeReceivedAgain() throws {
        let request = try requestID(state.handle(.received(projectID: "a"), session: session))
        XCTAssertEqual(finish(request, .failed), .hold(.protectionFailed))
        XCTAssertEqual(state.handle(.operationsSettled, session: session), .nothing)
        XCTAssertEqual(state.handle(.evaluate, session: session), .nothing)
        let retry = try requestID(state.handle(.received(projectID: "a"), session: session))
        XCTAssertEqual(finish(retry), .navigate(projectID: "a"))
    }

    func testDiscardAndNewSignInIgnoreLateProtection() throws {
        let discarded = try requestID(state.handle(.received(projectID: "a"), session: session))
        XCTAssertEqual(state.handle(.discard, session: .closed), .nothing)
        XCTAssertEqual(finish(discarded), .nothing)
        XCTAssertEqual(state.handle(.evaluate, session: session), .nothing)

        // The same owner signing in again is another session.
        let stale = try requestID(state.handle(.received(projectID: "b"), session: session))
        let next = DeepLinkState.Session.active(SessionScope(ownerID: "owner-a"))
        XCTAssertEqual(state.handle(.protectionFinished(requestID: stale, .protected, busy: false), session: next), .nothing)
    }

    func testReprotectionDoesNotAcceptAnEarlierAnswer() throws {
        let first = try requestID(state.handle(.received(projectID: "a"), session: session))
        XCTAssertEqual(finish(first, busy: true), .hold(.busy))
        let second = try requestID(state.handle(.operationsSettled, session: session))
        XCTAssertNotEqual(first, second)
        XCTAssertEqual(finish(first), .nothing)
        XCTAssertEqual(finish(second), .navigate(projectID: "a"))
    }

    func testPendingLinkOfAnEarlierSignInIsDropped() throws {
        let request = try requestID(state.handle(.received(projectID: "a"), session: session))
        XCTAssertEqual(finish(request, busy: true), .hold(.busy))
        let next = DeepLinkState.Session.active(SessionScope(ownerID: "owner-a"))
        XCTAssertEqual(state.handle(.operationsSettled, session: next), .nothing)
        XCTAssertEqual(state.handle(.evaluate, session: session), .nothing)
    }

    private func finish(_ request: UUID, _ protection: DeepLinkState.Protection = .protected,
                        busy: Bool = false) -> DeepLinkState.Effect {
        state.handle(.protectionFinished(requestID: request, protection, busy: busy), session: session)
    }

    private func requestID(_ effect: DeepLinkState.Effect) throws -> UUID {
        guard case .protect(let id) = effect else {
            XCTFail("expected a protection request, got \(effect)")
            throw CancellationError()
        }
        return id
    }
}
