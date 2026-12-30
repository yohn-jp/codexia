import CodexiaAPI
import CodexiaEditor
import CodexiaTransport
import Foundation
import XCTest
@testable import CodexiaAppCore

final class LocalPersistenceTests: XCTestCase {
    private func makeStore(_ root: URL) throws -> LocalPersistence {
        try LocalPersistence(directory: root)
    }

    func testSnapshotGenerationScopeAndRebuildableSearchIndex() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = try makeStore(root)
        let owner = LocalPersistenceScope(authorID: "author", apiOrigin: "https://api.example.test", projectID: "project")
        let otherOwner = LocalPersistenceScope(authorID: "other", apiOrigin: "https://api.example.test", projectID: "project")

        let first = try await store.store(Data("first".utf8), scope: owner, kind: .document,
            resourceID: "document", serverRevisionID: "r1", searchTitle: "序章", searchText: "古い本文")
        let second = try await store.store(Data("second".utf8), scope: owner, kind: .document,
            resourceID: "document", serverRevisionID: "r2", searchTitle: "序章", searchText: "青い灯り")
        XCTAssertEqual(first, 1)
        XCTAssertEqual(second, 2)
        let active = try await store.snapshot(scope: owner, kind: .document, resourceID: "document")
        let other = try await store.snapshot(scope: otherOwner, kind: .document, resourceID: "document")
        let currentResults = try await store.search(scope: owner, query: "青い灯り")
        let replacedResults = try await store.search(scope: owner, query: "古い本文")
        XCTAssertEqual(active?.serverRevisionID, "r2")
        XCTAssertNil(other)
        XCTAssertTrue(currentResults.contains { $0.serverRevisionID == "r2" })
        XCTAssertTrue(replacedResults.isEmpty)

        try await store.rebuildSearchIndex(scope: owner)
        let rebuiltResults = try await store.search(scope: owner, query: "青い灯り")
        XCTAssertEqual(rebuiltResults.first?.serverRevisionID, "r2")
    }

    func testRemovingCachedResourcesDoesNotRemoveUnresolvedDraftAcrossReopen() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let origin = URL(string: "https://api.example.test")!
        let scope = LocalPersistenceScope(authorID: "author", apiOrigin: origin.absoluteString, projectID: "project")
        let firstStore = try makeStore(root)
        let firstCoordinator = try JournalSaveCoordinator(authorID: scope.authorID, apiOrigin: origin,
            projectID: scope.projectID, clientID: "ios-test", journal: firstStore.journal,
            api: APITransport(origin: origin).client)
        var editor = EditorState(documentID: "document", text: "原稿")
        editor.edit("原稿の未確定追記")
        let draft = try await firstCoordinator.protect(snapshot: editor.snapshot,
            baseRevisionID: "revision-1", baseText: "原稿")
        _ = try await firstStore.store(Data("cached".utf8), scope: scope, kind: .document,
            resourceID: "document", serverRevisionID: "revision-1")

        try await firstStore.removeSnapshots(scope: scope)

        let reopenedStore = try makeStore(root)
        let reopened = try JournalSaveCoordinator(authorID: scope.authorID, apiOrigin: origin,
            projectID: scope.projectID, clientID: "ios-test", journal: reopenedStore.journal,
            api: APITransport(origin: origin).client)
        let removedSnapshot = try await reopenedStore.snapshot(scope: scope, kind: .document, resourceID: "document")
        let recovered = try await reopened.recover(documentID: "document")
        XCTAssertNil(removedSnapshot)
        XCTAssertEqual(recovered?.operationID, draft.operationID)
        XCTAssertEqual(recovered?.text, "原稿の未確定追記")
    }

    #if os(Linux)
    func testDatabaseWriteFailureDoesNotAdvanceTheStoredGeneration() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: root.path)
            try? FileManager.default.removeItem(at: root)
        }
        let store = try makeStore(root)
        let scope = LocalPersistenceScope(authorID: "author", apiOrigin: "https://api.example.test", projectID: "project")
        _ = try await store.store(Data("first".utf8), scope: scope, kind: .outline, resourceID: "outline")
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: root.path)
        do {
            _ = try await store.store(Data("second".utf8), scope: scope, kind: .outline, resourceID: "outline")
            XCTFail("The SQLite transaction should fail when its journal cannot be created")
        } catch { }
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: root.path)
        let final = try await store.snapshot(scope: scope, kind: .outline, resourceID: "outline")
        XCTAssertEqual(final?.payload, Data("first".utf8))
    }
    #endif
}
