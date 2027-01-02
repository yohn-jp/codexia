import CodexiaAPI
import CodexiaAppCore
@testable import CodexiaTransport
import Foundation
import XCTest

final class RevisionComparisonTests: XCTestCase {
    private typealias Response = Components.Schemas.PersistenceDocumentGetResponse
    private typealias Summary = Components.Schemas.PersistenceDocumentRevisionSummary

    private let date = Date(timeIntervalSince1970: 0)

    private func response(_ id: String, _ markdown: String, head: String = "new", project: String = "p",
                          document: String = "d", author: String = "author") -> Response {
        Response(
            document: .init(id: document, projectId: project, parentId: nil, kind: "scene", title: "灯台の朝",
                            orderKey: "a", headRevisionId: head, version: 2, createdAt: date, updatedAt: date),
            revision: .init(id: id, projectId: project, documentId: document, parentRevisionId: nil,
                            markdown: markdown, sha256: "sha-\(id)", authorId: author, createdAt: date),
            projectVersion: 1)
    }

    private func summary(_ id: String, author: String = "author") -> Summary {
        Summary(id: id, projectId: "p", documentId: "d", parentRevisionId: nil, preview: "",
                sha256: "sha-\(id)", authorId: author, createdAt: date)
    }

    private func compare(_ current: Response, _ selected: Response, _ summary: Summary) throws -> RevisionComparison {
        try RevisionComparison(current: current, selected: selected, summary: summary, projectID: "p", documentID: "d")
    }

    func testLinesKeepBothSidesOfAChange() throws {
        let comparison = try compare(response("new", "一\n三\n四"), response("old", "一\n二\n三"), summary("old"))
        XCTAssertEqual(comparison.lines?.map(\.change), [.unchanged, .onlyInSelected, .unchanged, .onlyInCurrent])
        XCTAssertEqual(comparison.lines?.map(\.text), ["一", "二", "三", "四"])
        XCTAssertFalse(comparison.isSameRevision)
        XCTAssertFalse(comparison.hasSameText)
        XCTAssertEqual(comparison.title, "灯台の朝")
    }

    func testSameRevisionAndSameTextAreDistinct() throws {
        let same = try compare(response("new", "本文"), response("new", "本文"), summary("new"))
        XCTAssertTrue(same.isSameRevision)
        XCTAssertTrue(same.hasSameText)
        let restored = try compare(response("new", "本文"), response("old", "本文"), summary("old"))
        XCTAssertFalse(restored.isSameRevision)
        XCTAssertTrue(restored.hasSameText)
    }

    func testDifferentlyEncodedTextIsADifference() throws {
        let comparison = try compare(response("new", "か\u{3099}"), response("old", "が"), summary("old"))
        XCTAssertFalse(comparison.hasSameText)
        XCTAssertEqual(comparison.lines?.map(\.change), [.onlyInSelected, .onlyInCurrent])
    }

    func testResponsesForAnotherWorkDocumentRevisionOrAuthorAreRefused() {
        let current = response("new", "現在")
        let selected = response("old", "履歴")
        let refused: [(Response, Response, Summary)] = [
            (response("new", "現在", project: "other"), selected, summary("old")),
            (current, response("old", "履歴", document: "other"), summary("old")),
            (response("stale", "現在"), selected, summary("old")),
            (current, response("another", "履歴"), summary("old")),
            (current, selected, summary("old", author: "someone-else")),
            (response("new", "現在", author: ""), selected, summary("old")),
        ]
        for (current, selected, summary) in refused {
            XCTAssertThrowsError(try compare(current, selected, summary)) {
                XCTAssertEqual($0 as? RevisionComparisonFailure, .mismatch)
            }
        }
        var empty = selected
        empty.revision = nil
        XCTAssertThrowsError(try compare(current, empty, summary("old"))) {
            XCTAssertEqual($0 as? RevisionComparisonFailure, .notFetched)
        }
    }

    func testFailuresKeepPermissionMissingAndServerErrorsApart() {
        let cases: [(any Error, RevisionComparisonFailure)] = [
            (OAuthError.signInRequired, .signInRequired),
            (APIFailure(status: 401, code: nil), .signInRequired),
            (APIFailure(status: 403, code: nil), .permissionDenied),
            (APIFailure(status: 404, code: nil), .notFetched),
            (URLError(.notConnectedToInternet), .notFetched),
            (APIFailure(status: 500, code: nil), .failed(status: 500)),
        ]
        for (error, expected) in cases { XCTAssertEqual(RevisionComparisonFailure(error), expected, "\(error)") }
    }

    func testOnlyTheChangedSpanCountsAgainstTheLimit() throws {
        let limit = RevisionComparison.changedLineLimit
        let common = (0..<limit).map(String.init).joined(separator: "\n")
        let small = try compare(response("new", common + "\n追記\n末尾"), response("old", common + "\n末尾"),
                                summary("old"))
        XCTAssertEqual(small.lines?.count, limit + 2)
        XCTAssertEqual(small.lines?.filter { $0.change == .onlyInCurrent }.map(\.text), ["追記"])

        let rewritten = (0...limit / 2).map { "改\($0)" }.joined(separator: "\n")
        let original = (0...limit / 2).map { "旧\($0)" }.joined(separator: "\n")
        let large = try compare(response("new", rewritten), response("old", original), summary("old"))
        XCTAssertNil(large.lines)
        XCTAssertFalse(large.hasSameText)
    }

    func testTheSameTwoRevisionsAreNotComparedAgain() throws {
        let first = try compare(response("new", "現在"), response("old", "履歴"), summary("old"))
        // Revisions never change; other text under the same ids shows that no difference was taken.
        let again = try RevisionComparison(
            current: response("new", "別"), selected: response("old", "別々"), summary: summary("old"),
            projectID: "p", documentID: "d", reusing: first)
        XCTAssertEqual(again.lines, first.lines)
    }

    func testACancelledRequestIsNotBuilt() async {
        let builder = RevisionComparisonBuilder()
        let current = response("new", "現在"), selected = response("old", "履歴"), entry = summary("old")
        let request = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await builder.build(current: current, selected: selected, summary: entry,
                                           projectID: "p", documentID: "d")
        }
        do {
            _ = try await request.value
            XCTFail("A cancelled request was built")
        } catch {
            XCTAssertTrue(error is CancellationError, "\(error)")
        }
    }

    func testOnlyTheNewestReadSettlesTheScreen() throws {
        let comparison = try compare(response("new", "現在"), response("old", "履歴"), summary("old"))
        var load = RevisionComparisonLoad()
        let first = load.begin()
        let second = load.begin()
        load.finish(second, .success(comparison))
        load.finish(first, .failure(.permissionDenied))
        XCTAssertEqual(load.phase, .loaded(comparison))

        let refresh = load.begin()
        XCTAssertEqual(load.phase, .loaded(comparison))
        load.finish(refresh, .failure(.permissionDenied))
        XCTAssertEqual(load.phase, .failed(.permissionDenied))
        _ = load.begin()
        XCTAssertEqual(load.phase, .loading)
    }
}
