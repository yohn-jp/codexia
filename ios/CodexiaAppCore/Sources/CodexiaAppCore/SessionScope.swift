import Foundation

/// One signed-in period of one owner. A later sign-in gets a new generation, also for the same owner.
/// The value lives only in memory; it is not part of any persisted key.
public struct SessionScope: Sendable, Hashable {
    public let ownerID: String
    public let generation: UUID

    public init(ownerID: String, generation: UUID = UUID()) {
        self.ownerID = ownerID
        self.generation = generation
    }
}

/// One manuscript as one session sees it.
public struct DocumentScope: Sendable, Hashable {
    public let session: SessionScope
    public let projectID: String
    public let documentID: String

    public init(session: SessionScope, projectID: String, documentID: String) {
        self.session = session
        self.projectID = projectID
        self.documentID = documentID
    }
}
