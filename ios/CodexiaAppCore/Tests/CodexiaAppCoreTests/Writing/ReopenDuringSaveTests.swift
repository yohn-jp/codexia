import CodexiaAPI
import CodexiaEditor
import CodexiaTransport
import Foundation
import HTTPTypes
import OpenAPIRuntime
import XCTest
@testable import CodexiaAppCore

/// Holds every request until the test answers it.
private actor HeldTransport: ClientTransport {
    private(set) var keys: [String] = []
    private var held: CheckedContinuation<(HTTPResponse, HTTPBody?), any Error>?
    private var arrival: CheckedContinuation<Void, Never>?

    func send(_ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String)
        async throws -> (HTTPResponse, HTTPBody?) {
        keys.append(request.headerFields[HTTPField.Name("Idempotency-Key")!] ?? "")
        return try await withCheckedThrowingContinuation {
            held = $0
            arrival?.resume()
            arrival = nil
        }
    }

    func waitForRequest() async {
        if held != nil { return }
        await withCheckedContinuation { arrival = $0 }
    }

    /// Answers the held save with the receipt of the protected record.
    func commit(_ record: DraftRecord, revision: String) throws {
        let now = "2026-12-28T00:00:00Z"
        let receipt: [String: Any] = [
            "document": ["id": record.documentID, "projectId": "project", "parentId": NSNull(), "kind": "scene",
                         "title": "稿", "orderKey": "0", "headRevisionId": revision, "version": 2,
                         "createdAt": now, "updatedAt": now],
            "revision": ["id": revision, "projectId": "project", "documentId": record.documentID,
                         "parentRevisionId": record.baseRevisionID, "markdown": record.text,
                         "sha256": record.contentSHA256, "authorId": "owner", "createdAt": now],
            "replayed": false,
        ]
        let data = try JSONSerialization.data(withJSONObject: receipt)
        held?.resume(returning: (.init(status: .ok, headerFields: [.contentType: "application/json"]),
                                 HTTPBody(data)))
        held = nil
    }

    func disconnect() {
        held?.resume(throwing: URLError(.notConnectedToInternet))
        held = nil
    }
}

/// The queue and recovery over the real coordinator and an isolated journal.
@MainActor
final class ReopenDuringSaveTests: XCTestCase {
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    private let transport = HeldTransport()
    private let queue = DocumentUpdateQueue()
    private let session = SessionScope(ownerID: "author")

    override func tearDown() async throws { try? FileManager.default.removeItem(at: root) }

    private func scope(_ documentID: String = "document", session: SessionScope? = nil) -> DocumentScope {
        DocumentScope(session: session ?? self.session, projectID: "project", documentID: documentID)
    }

    private func coordinator() throws -> JournalSaveCoordinator {
        let origin = URL(string: "https://api.example.test")!
        return try JournalSaveCoordinator(authorID: "author", apiOrigin: origin, projectID: "project",
            clientID: "ios-test", journal: ProtectedDraftJournal(directory: root),
            api: APITransport(origin: origin, accessToken: nil, transport: transport).client)
    }

    private func append(_ text: String, to editor: inout EditorState, using coordinator: JournalSaveCoordinator,
                        baseRevisionID: String, baseText: String) async throws -> DraftRecord {
        editor.edit(editor.text + text)
        let record = try await coordinator.protect(snapshot: editor.snapshot,
            baseRevisionID: baseRevisionID, baseText: baseText)
        editor.markProtected(editor.snapshot)
        return record
    }

    private func startSave(_ coordinator: JournalSaveCoordinator) -> Task<Result<SaveDisposition, any Error>, Never> {
        let (queue, scope) = (queue, scope())
        let saving = Task { @MainActor in
            await queue.run(scope, isCurrent: { true }) { await coordinator.save(documentID: "document") }
        }
        return saving
    }

    /// Opens the manuscript again. It returns once the open is suspended behind the update in flight,
    /// and reads the journal only after that wait.
    private func startReopen(_ coordinator: JournalSaveCoordinator) async -> Task<[DraftRecord], any Error> {
        let (queue, scope) = (queue, scope())
        var reopening: Task<[DraftRecord], any Error>?
        await withCheckedContinuation { started in
            reopening = Task { @MainActor in
                started.resume()
                await queue.wait(for: scope)
                try Task.checkCancellation()
                return try await coordinator.records(documentID: "document", includeLocalBaseline: true)
            }
        }
        return reopening!
    }

    func testReopenDuringSaveAppendsOnTheReceiptRevisionAndSendsEachSaveOnce() async throws {
        let coordinator = try coordinator()
        var first = EditorState(documentID: "document", text: "R0")
        let sent = try await append("の追記", to: &first, using: coordinator, baseRevisionID: "r0", baseText: "R0")
        let saving = startSave(coordinator)
        await transport.waitForRequest()
        XCTAssertTrue(first.canLeave)

        let reopening = await startReopen(coordinator)
        try await transport.commit(sent, revision: "r1")
        let records = try await reopening.value
        guard case .success(.saved) = await saving.value else { return XCTFail("R1 must be confirmed") }

        // The receipt left nothing to adopt, so the editor starts from the confirmed R1.
        XCTAssertNil(DraftRecovery(records: records, loadedRevisionID: "r1", loadedText: sent.text))
        var second = EditorState(documentID: "document", text: sent.text)
        let added = try await append("と続き", to: &second, using: coordinator,
                                     baseRevisionID: "r1", baseText: sent.text)
        let stored = try await self.coordinator().records(documentID: "document")
        XCTAssertEqual(stored.map(\.text), ["R0の追記と続き"])
        XCTAssertEqual(stored.map(\.baseRevisionID), ["r1"])

        let next = startSave(coordinator)
        await transport.waitForRequest()
        try await transport.commit(added, revision: "r2")
        guard case .success(.saved) = await next.value else { return XCTFail("R2 must be confirmed") }
        let remaining = try await coordinator.records(documentID: "document")
        XCTAssertTrue(remaining.isEmpty)
        XCTAssertTrue(second.canLeave)
        let keys = await transport.keys
        XCTAssertEqual(keys, [sent.operationID, added.operationID])
    }

    func testLostConnectionKeepsTheDraftForReconciliation() async throws {
        let coordinator = try coordinator()
        var editor = EditorState(documentID: "document", text: "R0")
        _ = try await append("の追記", to: &editor, using: coordinator, baseRevisionID: "r0", baseText: "R0")
        let saving = startSave(coordinator)
        await transport.waitForRequest()
        let reopening = await startReopen(coordinator)
        await transport.disconnect()
        let records = try await reopening.value
        _ = await saving.value

        let draft = try XCTUnwrap(DraftRecovery(records: records, loadedRevisionID: "r0", loadedText: "R0"))
        XCTAssertEqual(draft.editor.text, "R0の追記")
        XCTAssertEqual(draft.baseRevisionID, "r0")
        XCTAssertEqual(draft.pendingState, .unknown)
        XCTAssertTrue(draft.canReconcile)
        let keys = await transport.keys
        XCTAssertEqual(keys.count, 1)
    }

    func testAnotherManuscriptAndAnotherSessionDoNotWait() async throws {
        let coordinator = try coordinator()
        var editor = EditorState(documentID: "document", text: "R0")
        let sent = try await append("の追記", to: &editor, using: coordinator, baseRevisionID: "r0", baseText: "R0")
        let saving = startSave(coordinator)
        await transport.waitForRequest()

        // Either wait would never return here if it shared the held update.
        await queue.wait(for: scope("other"))
        await queue.wait(for: scope(session: SessionScope(ownerID: "author")))

        try await transport.commit(sent, revision: "r1")
        _ = await saving.value
    }

    func testQueuedUpdateDoesNotStartAfterItsSessionEnded() async throws {
        let coordinator = try coordinator()
        var editor = EditorState(documentID: "document", text: "R0")
        let sent = try await append("の追記", to: &editor, using: coordinator, baseRevisionID: "r0", baseText: "R0")
        let saving = startSave(coordinator)
        await transport.waitForRequest()

        var current = true
        var started = false
        var queued: Task<Result<SaveDisposition, any Error>, Never>?
        let (queue, scope) = (queue, scope())
        await withCheckedContinuation { registered in
            queued = Task { @MainActor in
                registered.resume()
                return await queue.run(scope, isCurrent: { current }) {
                    started = true
                    return .nothingToSave
                }
            }
        }
        current = false
        try await transport.commit(sent, revision: "r1")
        _ = await saving.value

        guard case .failure(OAuthError.signInRequired) = await queued!.value else {
            return XCTFail("The update belongs to the ended session")
        }
        XCTAssertFalse(started)
    }

    func testCancellingTheReopenDoesNotCancelTheSentSave() async throws {
        let coordinator = try coordinator()
        var editor = EditorState(documentID: "document", text: "R0")
        let sent = try await append("の追記", to: &editor, using: coordinator, baseRevisionID: "r0", baseText: "R0")
        let saving = startSave(coordinator)
        await transport.waitForRequest()
        let reopening = await startReopen(coordinator)
        reopening.cancel()
        try await transport.commit(sent, revision: "r1")

        guard case .success(.saved) = await saving.value else { return XCTFail("The sent save must complete") }
        do {
            _ = try await reopening.value
            XCTFail("A cancelled open must not adopt anything")
        } catch is CancellationError {}
        let keys = await transport.keys
        XCTAssertEqual(keys.count, 1)
    }
}
