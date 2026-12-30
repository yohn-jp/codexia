import CodexiaAPI
import CodexiaEditor
import CodexiaTransport
import Foundation
import HTTPTypes
import OpenAPIRuntime
import XCTest
@testable import CodexiaAppCore

private enum ReceiptWriteFailure: Error { case failed }

private actor ReceiptRetryTransport: ClientTransport {
    private var payload: Data
    private var operationIDs: [String] = []

    init(payload: Data) { self.payload = payload }

    func send(_ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String)
        async throws -> (HTTPResponse, HTTPBody?) {
        operationIDs.append(request.headerFields[HTTPField.Name("Idempotency-Key")!] ?? "")
        var fields = HTTPFields()
        fields[.contentType] = "application/json"
        return (.init(status: .ok, headerFields: fields), HTTPBody(payload))
    }

    func recordedOperationIDs() -> [String] { operationIDs }
    func setPayload(_ payload: Data) { self.payload = payload }
}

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
            resourceID: "document", serverRevisionID: "r1", serverProjectVersion: 1,
            searchTitle: "序章", searchText: "古い本文")
        let second = try await store.store(Data("second".utf8), scope: owner, kind: .document,
            resourceID: "document", serverRevisionID: "r2", serverProjectVersion: 1,
            searchTitle: "序章", searchText: "猫が東京に行き、青い灯りを見た。100%")
        XCTAssertEqual(first, 1)
        XCTAssertEqual(second, 2)
        let active = try await store.snapshot(scope: owner, kind: .document, resourceID: "document")
        let other = try await store.snapshot(scope: otherOwner, kind: .document, resourceID: "document")
        let currentResults = try await store.search(scope: owner, query: "青い灯り")
        let replacedResults = try await store.search(scope: owner, query: "古い本文")
        let singleCharacter = try await store.search(scope: owner, query: "猫")
        let shortTerm = try await store.search(scope: owner, query: "東京")
        let literalWildcard = try await store.search(scope: owner, query: "100%")
        let otherResults = try await store.search(scope: otherOwner, query: "猫")
        XCTAssertEqual(singleCharacter.first?.resourceID, "document")
        XCTAssertEqual(shortTerm.first?.resourceID, "document")
        XCTAssertEqual(literalWildcard.first?.resourceID, "document")
        XCTAssertTrue(otherResults.isEmpty)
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
            resourceID: "document", serverRevisionID: "revision-1", serverProjectVersion: 1)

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

    func testServerProjectVersionFencesSnapshotsWithoutDeletingDrafts() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let origin = URL(string: "https://api.example.test")!
        let scope = LocalPersistenceScope(authorID: "author", apiOrigin: origin.absoluteString, projectID: "project")
        let store = try makeStore(root)
        _ = try await store.store(Data("old document".utf8), scope: scope, kind: .document,
            resourceID: "old", serverRevisionID: "r10", serverProjectVersion: 10,
            searchTitle: "old", searchText: "old document")
        try await store.storePage(scope: scope, kind: .knowledge, projectVersion: 10,
            resources: [("node", Data("knowledge".utf8), "person", "offline person")],
            complete: false, nextCursor: "next")
        do {
            try await store.storePage(scope: scope, kind: .knowledge, projectVersion: 10,
                resources: [("new-node", Data("next".utf8), "", ""), ("", Data(), "", "")],
                complete: true, cursor: "next")
            XCTFail("invalid resource must roll back the page")
        } catch LocalPersistenceError.invalidScope { }
        let incomplete = try await store.coverage(scope: scope)
        let rolledBackNode = try await store.snapshot(scope: scope, kind: .knowledge, resourceID: "new-node")
        XCTAssertEqual(incomplete?.knowledgeComplete, false)
        XCTAssertNil(rolledBackNode)
        do {
            try await store.storePage(scope: scope, kind: .knowledge, projectVersion: 10,
                resources: [], complete: true, cursor: "wrong")
            XCTFail("missing page must not complete coverage")
        } catch LocalPersistenceError.staleProjectVersion { }
        try await store.storePage(scope: scope, kind: .knowledge, projectVersion: 10,
            resources: [], complete: true, cursor: "next")
        let completed = try await store.coverage(scope: scope)
        XCTAssertEqual(completed?.knowledgeComplete, true)
        try await store.markAuthenticated(ownerID: scope.authorID, apiOrigin: scope.apiOrigin)

        let coordinator = try JournalSaveCoordinator(authorID: scope.authorID, apiOrigin: origin,
            projectID: scope.projectID, clientID: "ios-test", journal: store.journal,
            api: APITransport(origin: origin).client)
        var editor = EditorState(documentID: "draft", text: "基準稿")
        editor.edit("版が変わっても残る未確定稿")
        let draft = try await coordinator.protect(snapshot: editor.snapshot, baseRevisionID: "base", baseText: "基準稿")

        let generation = try await store.store(Data("new document".utf8), scope: scope, kind: .document,
            resourceID: "new", serverRevisionID: "r11", serverProjectVersion: 11,
            searchTitle: "new", searchText: "new document")
        XCTAssertEqual(generation, 1, "local generation is independent from server Project Version")
        let oldDocument = try await store.snapshot(scope: scope, kind: .document, resourceID: "old")
        let oldKnowledge = try await store.snapshot(scope: scope, kind: .knowledge, resourceID: "node")
        let latestVersion = try await store.latestProjectVersion(scope: scope)
        let newCoverage = try await store.coverage(scope: scope)
        XCTAssertNil(oldDocument)
        XCTAssertNil(oldKnowledge)
        XCTAssertEqual(latestVersion, 11)
        XCTAssertEqual(newCoverage?.knowledgeComplete, false)
        do {
            _ = try await store.store(Data("late old response".utf8), scope: scope, kind: .document,
                resourceID: "late", serverRevisionID: "r10-late", serverProjectVersion: 10)
            XCTFail("An older server response must be rejected after a newer Project Version is stored")
        } catch LocalPersistenceError.staleProjectVersion { }

        try await store.clearOfflineOwner(apiOrigin: scope.apiOrigin)
        let invalidatedOwner = try await store.offlineOwner(apiOrigin: scope.apiOrigin)
        XCTAssertNil(invalidatedOwner)
        let reopened = try JournalSaveCoordinator(authorID: scope.authorID, apiOrigin: origin,
            projectID: scope.projectID, clientID: "ios-test", journal: store.journal,
            api: APITransport(origin: origin).client)
        let recoveredDraft = try await reopened.recover(documentID: "draft")
        XCTAssertEqual(recoveredDraft?.operationID, draft.operationID)
    }

    func testReceiptUpdatesConfirmedSnapshotAtomicallyWithJournalCleanup() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let origin = URL(string: "https://api.example.test")!
        let scope = LocalPersistenceScope(authorID: "author", apiOrigin: origin.absoluteString, projectID: "project")
        let store = try makeStore(root)
        let transport = ReceiptRetryTransport(payload: Data())
        let api = Client(serverURL: origin, transport: transport)
        let failing = try JournalSaveCoordinator(authorID: scope.authorID, apiOrigin: origin,
            projectID: scope.projectID, clientID: "ios-test", journal: store.journal, api: api,
            receiptCommitter: { _, _, _ in throw ReceiptWriteFailure.failed })
        var editor = EditorState(documentID: "document", text: "旧本文")
        editor.edit("receiptで確定した本文")
        let draft = try await failing.protect(snapshot: editor.snapshot, baseRevisionID: "revision-base", baseText: "旧本文")
        let receipt = try JSONSerialization.data(withJSONObject: [
            "document": ["id": "document", "projectId": "project", "parentId": NSNull(), "kind": "scene",
                "title": "稿", "orderKey": "0", "headRevisionId": "revision-confirmed", "version": 2,
                "createdAt": "2026-12-30T00:00:00Z", "updatedAt": "2026-12-30T00:00:00Z"],
            "revision": ["id": "revision-confirmed", "projectId": "project", "documentId": "document",
                "parentRevisionId": "revision-base", "markdown": "receiptで確定した本文",
                "sha256": draft.contentSHA256, "authorId": "owner", "createdAt": "2026-12-30T00:00:00Z"],
            "projectVersion": 12, "replayed": false,
        ])
        await transport.setPayload(receipt)

        guard case .atRisk = await failing.save(documentID: "document") else {
            return XCTFail("The receipt is not reported saved when its local snapshot transaction fails")
        }
        let retained = try await failing.records(documentID: "document")
        XCTAssertEqual(retained.first?.operationID, draft.operationID)
        XCTAssertEqual(retained.first?.state, .inFlight)
        let staleLocalSnapshot = try await store.snapshot(scope: scope, kind: .document, resourceID: "document")
        XCTAssertNil(staleLocalSnapshot)

        let coordinator = try JournalSaveCoordinator(authorID: scope.authorID, apiOrigin: origin,
            projectID: scope.projectID, clientID: "ios-test", journal: store.journal, api: api,
            receiptCommitter: { database, record, response in
                try LocalPersistence.storeConfirmedDocument(in: database, record: record, receipt: response)
            })
        guard case .saved(let confirmed, _) = await coordinator.reconcile(documentID: "document") else {
            return XCTFail("The same operation should settle from the server receipt")
        }
        let snapshot = try await store.snapshot(scope: scope, kind: .document, resourceID: "document")
        let savedDocument = try XCTUnwrap(snapshot)
        let decoded = try JSONDecoder().decode(Components.Schemas.PersistenceDocumentGetResponse.self, from: savedDocument.payload)
        let pending = try await coordinator.records(documentID: "document")
        let operationIDs = await transport.recordedOperationIDs()
        XCTAssertEqual(operationIDs, [draft.operationID, draft.operationID])
        XCTAssertEqual(confirmed.projectVersion, 12)
        XCTAssertEqual(savedDocument.serverProjectVersion, 12)
        XCTAssertEqual(decoded.revision?.markdown, "receiptで確定した本文")
        XCTAssertTrue(pending.isEmpty)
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
        _ = try await store.store(Data("first".utf8), scope: scope, kind: .outline, resourceID: "outline", serverProjectVersion: 1)
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: root.path)
        do {
            _ = try await store.store(Data("second".utf8), scope: scope, kind: .outline, resourceID: "outline", serverProjectVersion: 1)
            XCTFail("The SQLite transaction should fail when its journal cannot be created")
        } catch { }
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: root.path)
        let final = try await store.snapshot(scope: scope, kind: .outline, resourceID: "outline")
        XCTAssertEqual(final?.payload, Data("first".utf8))
    }
    #endif
}
