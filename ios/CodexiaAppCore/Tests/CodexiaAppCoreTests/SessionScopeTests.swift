import CodexiaAppCore
import XCTest

final class SessionScopeTests: XCTestCase {
    func testKeysDifferByOwnerGenerationProjectAndDocument() {
        let generation = UUID()
        let session = SessionScope(ownerID: "owner-a", generation: generation)
        let base = DocumentScope(session: session, projectID: "p1", documentID: "d1")

        XCTAssertEqual(base, DocumentScope(session: SessionScope(ownerID: "owner-a", generation: generation),
                                           projectID: "p1", documentID: "d1"))
        let others = [
            DocumentScope(session: SessionScope(ownerID: "owner-b", generation: generation), projectID: "p1", documentID: "d1"),
            // The same owner signing in again.
            DocumentScope(session: SessionScope(ownerID: "owner-a"), projectID: "p1", documentID: "d1"),
            DocumentScope(session: session, projectID: "p2", documentID: "d1"),
            DocumentScope(session: session, projectID: "p1", documentID: "d2"),
        ]
        XCTAssertEqual(Set(others + [base]).count, others.count + 1)
    }
}
