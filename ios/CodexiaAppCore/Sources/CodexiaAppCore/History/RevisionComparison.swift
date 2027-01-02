import CodexiaAPI
import CodexiaTransport
import Foundation

/// A history version against the version the server currently holds, both verified to belong to the
/// requested manuscript. Comparing only reads.
public struct RevisionComparison: Sendable, Equatable {
    public struct Version: Sendable, Equatable {
        public let id: String
        public let authorID: String
        public let createdAt: Date
    }

    public struct Line: Sendable, Equatable, Identifiable {
        public enum Change: Sendable, Equatable { case unchanged, onlyInSelected, onlyInCurrent }
        public let id: Int
        public let change: Change
        public let text: String
    }

    /// Most changed lines, both sides together, that are compared. The standard difference grows with
    /// their square and cannot be interrupted once it has started.
    public static let changedLineLimit = 6_000

    public let title: String
    public let selected: Version
    public let current: Version
    /// The two texts are the same byte for byte.
    public let hasSameText: Bool
    /// Empty when the texts are the same. Nil when more lines changed than `changedLineLimit`.
    public let lines: [Line]?

    public var isSameRevision: Bool { selected.id == current.id }

    /// `current` is a read without a revision, `selected` a read of the history entry `summary`.
    /// Revisions never change, so the difference of `previous` is kept for the same two revisions.
    public init(current: Components.Schemas.PersistenceDocumentGetResponse,
                selected: Components.Schemas.PersistenceDocumentGetResponse,
                summary: Components.Schemas.PersistenceDocumentRevisionSummary,
                projectID: String, documentID: String, reusing previous: RevisionComparison? = nil) throws {
        func verified(_ response: Components.Schemas.PersistenceDocumentGetResponse)
            throws -> (version: Version, markdown: String, sha256: String) {
            guard let revision = response.revision else { throw RevisionComparisonFailure.notFetched }
            guard response.document.id == documentID, response.document.projectId == projectID,
                  revision.documentId == documentID, revision.projectId == projectID,
                  !revision.id.isEmpty, !revision.authorId.isEmpty else { throw RevisionComparisonFailure.mismatch }
            return (Version(id: revision.id, authorID: revision.authorId, createdAt: revision.createdAt),
                    revision.markdown, revision.sha256)
        }
        let head = try verified(current)
        let past = try verified(selected)
        guard head.version.id == current.document.headRevisionId,
              summary.documentId == documentID, summary.projectId == projectID,
              past.version.id == summary.id, past.version.authorID == summary.authorId,
              past.sha256 == summary.sha256 else { throw RevisionComparisonFailure.mismatch }
        title = current.document.title
        self.current = head.version
        self.selected = past.version
        if let previous, previous.current.id == head.version.id, previous.selected.id == past.version.id {
            hasSameText = previous.hasSameText
            lines = previous.lines
        } else {
            // Bytes, not `String` equality, which treats differently encoded characters as equal.
            hasSameText = past.markdown.utf8.elementsEqual(head.markdown.utf8)
            lines = hasSameText ? [] : Self.lines(from: past.markdown, to: head.markdown)
        }
    }

    private static func lines(from old: String, to new: String) -> [Line]? {
        func split(_ text: String) -> [String] {
            text.utf8.split(separator: UInt8(ascii: "\n"), omittingEmptySubsequences: false)
                .map { String(decoding: $0, as: UTF8.self) }
        }
        let before = split(old), after = split(new)
        func same(_ left: String, _ right: String) -> Bool { left.utf8.elementsEqual(right.utf8) }
        // Only the span between the common start and end is compared.
        let shorter = min(before.count, after.count)
        var start = 0, end = 0
        while start < shorter, same(before[start], after[start]) { start += 1 }
        while end < shorter - start, same(before[before.count - 1 - end], after[after.count - 1 - end]) { end += 1 }
        let oldSpan = Array(before[start..<before.count - end]), newSpan = Array(after[start..<after.count - end])
        guard oldSpan.count + newSpan.count <= changedLineLimit else { return nil }
        var removed = Set<Int>(), inserted = Set<Int>()
        for change in newSpan.difference(from: oldSpan, by: same) {
            switch change {
            case .remove(let offset, _, _): removed.insert(offset)
            case .insert(let offset, _, _): inserted.insert(offset)
            }
        }
        var result: [Line] = []
        var i = 0, j = 0
        func append(_ change: Line.Change, _ text: String) {
            result.append(Line(id: result.count, change: change, text: text))
        }
        for line in before[..<start] { append(.unchanged, line) }
        while i < oldSpan.count || j < newSpan.count {
            if removed.contains(i) {
                append(.onlyInSelected, oldSpan[i])
                i += 1
            } else if inserted.contains(j) {
                append(.onlyInCurrent, newSpan[j])
                j += 1
            } else {
                append(.unchanged, newSpan[j])
                i += 1
                j += 1
            }
        }
        for line in before[(before.count - end)...] { append(.unchanged, line) }
        return result
    }
}

/// Builds comparisons off the caller's actor, one at a time, so repeated reads never compare in parallel.
public actor RevisionComparisonBuilder {
    private var last: RevisionComparison?

    public init() {}

    /// A request cancelled before its turn does no work. A running difference is not stopped: the caller
    /// discards its result.
    public func build(current: Components.Schemas.PersistenceDocumentGetResponse,
                      selected: Components.Schemas.PersistenceDocumentGetResponse,
                      summary: Components.Schemas.PersistenceDocumentRevisionSummary,
                      projectID: String, documentID: String) throws -> RevisionComparison {
        try Task.checkCancellation()
        let comparison = try RevisionComparison(current: current, selected: selected, summary: summary,
                                                projectID: projectID, documentID: documentID, reusing: last)
        last = comparison
        return comparison
    }
}

/// Why no comparison can be shown.
public enum RevisionComparisonFailure: Error, Equatable, Sendable {
    /// The sign-in is over.
    case signInRequired
    /// The account may no longer read the work.
    case permissionDenied
    /// A version was not read: it is gone, the response carried none, or there is no connection.
    case notFetched
    /// The response does not belong to the requested manuscript and revision.
    case mismatch
    case failed(status: Int?)

    public init(_ error: any Error) {
        let cause = APIFailure.unwrap(error)
        if let failure = cause as? RevisionComparisonFailure {
            self = failure
        } else if SessionLifetime.requiresSignIn(after: cause) {
            self = .signInRequired
        } else if let failure = cause as? APIFailure {
            switch failure.status {
            case 403: self = .permissionDenied
            case 404: self = .notFetched
            default: self = .failed(status: failure.status)
            }
        } else if cause is URLError {
            self = .notFetched
        } else {
            self = .failed(status: nil)
        }
    }
}

/// What the comparison screen shows. Only the newest read may settle it.
public struct RevisionComparisonLoad: Sendable, Equatable {
    public enum Phase: Sendable, Equatable {
        case loading
        case loaded(RevisionComparison)
        case failed(RevisionComparisonFailure)
    }

    public private(set) var phase = Phase.loading
    private var generation = 0

    public init() {}

    /// A shown comparison stays while it is read again. The returned ticket supersedes earlier ones.
    public mutating func begin() -> Int {
        if case .failed = phase { phase = .loading }
        generation += 1
        return generation
    }

    /// A failure withdraws a shown comparison: its "current" version can no longer be vouched for.
    public mutating func finish(_ ticket: Int, _ result: Result<RevisionComparison, RevisionComparisonFailure>) {
        guard ticket == generation else { return }
        switch result {
        case .success(let comparison): phase = .loaded(comparison)
        case .failure(let failure): phase = .failed(failure)
        }
    }
}
