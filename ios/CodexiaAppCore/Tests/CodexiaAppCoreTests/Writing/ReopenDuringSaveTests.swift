import CodexiaAPI
import CodexiaEditor
import CodexiaTransport
import Foundation
import HTTPTypes
import OpenAPIRuntime
import XCTest
@testable import CodexiaAppCore

/// Holds every request until the test answers it. No wait outlives its cancellation or its limit.
private actor HeldTransport: ClientTransport {
    private(set) var keys: [String] = []
    private var held: CheckedContinuation<(HTTPResponse, HTTPBody?), any Error>?
    private var arrival: CheckedContinuation<Void, any Error>?

    struct NoRequest: Error {}

    func send(_ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String)
        async throws -> (HTTPResponse, HTTPBody?) {
        keys.append(request.headerFields[HTTPField.Name("Idempotency-Key")!] ?? "")
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<(HTTPResponse, HTTPBody?), any Error>) in
                guard !Task.isCancelled else { return continuation.resume(throwing: CancellationError()) }
                held = continuation
                arrival?.resume()
                arrival = nil
            }
        } onCancel: {
            Task { await self.fail(CancellationError()) }
        }
    }

    func waitForRequest(limit: Duration = .seconds(30)) async throws {
        if held != nil { return }
        let deadline = Task {
            try await Task.sleep(for: limit)
            giveUp(NoRequest())
        }
        defer { deadline.cancel() }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                guard !Task.isCancelled else { return continuation.resume(throwing: CancellationError()) }
                arrival = continuation
            }
        } onCancel: {
            Task { await self.giveUp(CancellationError()) }
        }
    }

    private func giveUp(_ error: any Error) {
        arrival?.resume(throwing: error)
        arrival = nil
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

    func disconnect() { fail(URLError(.notConnectedToInternet)) }

    private func fail(_ error: any Error) {
        held?.resume(throwing: error)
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

    override func tearDown() async throws {
        // A test that failed midway must not leave its save suspended.
        await transport.disconnect()
        try? FileManager.default.removeItem(at: root)
    }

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

    /// The value of a task that waits on a save. A wait that never ends fails the test instead of hanging it.
    private func bounded<Value: Sendable, Failure: Error>(_ task: Task<Value, Failure>,
        file: StaticString = #filePath, line: UInt = #line) async throws -> Value {
        let finished = expectation(description: "the wait ends")
        var outcome: Result<Value, Failure>?
        Task { @MainActor in
            outcome = await task.result
            finished.fulfill()
        }
        await fulfillment(of: [finished], timeout: 30)
        return try XCTUnwrap(outcome, "the wait did not end", file: file, line: line).get()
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
                try await queue.wait(for: scope, isCurrent: { true })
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
        try await transport.waitForRequest()
        XCTAssertTrue(first.canLeave)

        let reopening = await startReopen(coordinator)
        try await transport.commit(sent, revision: "r1")
        let records = try await bounded(reopening)
        guard case .success(.saved) = try await bounded(saving) else { return XCTFail("R1 must be confirmed") }

        // The receipt left nothing to adopt, so the editor starts from the confirmed R1.
        XCTAssertNil(DraftRecovery(records: records, loadedRevisionID: "r1", loadedText: sent.text))
        var second = EditorState(documentID: "document", text: sent.text)
        let added = try await append("と続き", to: &second, using: coordinator,
                                     baseRevisionID: "r1", baseText: sent.text)
        let stored = try await self.coordinator().records(documentID: "document")
        XCTAssertEqual(stored.map(\.text), ["R0の追記と続き"])
        XCTAssertEqual(stored.map(\.baseRevisionID), ["r1"])

        let next = startSave(coordinator)
        try await transport.waitForRequest()
        try await transport.commit(added, revision: "r2")
        guard case .success(.saved) = try await bounded(next) else { return XCTFail("R2 must be confirmed") }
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
        try await transport.waitForRequest()
        let reopening = await startReopen(coordinator)
        await transport.disconnect()
        let records = try await bounded(reopening)
        _ = try await bounded(saving)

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
        try await transport.waitForRequest()

        // Either wait would never return here if it shared the held update.
        let (queue, others) = (queue, [scope("other"), scope(session: SessionScope(ownerID: "author"))])
        try await bounded(Task { @MainActor in
            for other in others { try await queue.wait(for: other, isCurrent: { true }) }
        })

        try await transport.commit(sent, revision: "r1")
        _ = try await bounded(saving)
    }

    func testQueuedUpdateDoesNotStartAfterItsSessionEnded() async throws {
        let coordinator = try coordinator()
        var editor = EditorState(documentID: "document", text: "R0")
        let sent = try await append("の追記", to: &editor, using: coordinator, baseRevisionID: "r0", baseText: "R0")
        let saving = startSave(coordinator)
        try await transport.waitForRequest()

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
        _ = try await bounded(saving)

        guard case .failure(OAuthError.signInRequired) = try await bounded(queued!) else {
            return XCTFail("The update belongs to the ended session")
        }
        XCTAssertFalse(started)
    }

    func testEndedSessionIsNotAcceptedAndItsWaitingReopenFails() async throws {
        let coordinator = try coordinator()
        var editor = EditorState(documentID: "document", text: "R0")
        let sent = try await append("の追記", to: &editor, using: coordinator, baseRevisionID: "r0", baseText: "R0")
        let saving = startSave(coordinator)
        try await transport.waitForRequest()

        var current = true
        let (queue, scope) = (queue, scope())
        var reopening: Task<Void, any Error>?
        await withCheckedContinuation { started in
            reopening = Task { @MainActor in
                started.resume()
                try await queue.wait(for: scope, isCurrent: { current })
            }
        }
        current = false
        // Refused without waiting behind the save in flight.
        let refused = await queue.run(scope, isCurrent: { current }) { .nothingToSave }
        guard case .failure(OAuthError.signInRequired) = refused else { return XCTFail("\(refused)") }
        try await transport.commit(sent, revision: "r1")
        _ = try await bounded(saving)
        do {
            try await bounded(reopening!)
            XCTFail("The reopen belongs to the ended session")
        } catch OAuthError.signInRequired {}
    }

    func testCancellingTheReopenDoesNotCancelTheSentSave() async throws {
        let coordinator = try coordinator()
        var editor = EditorState(documentID: "document", text: "R0")
        let sent = try await append("の追記", to: &editor, using: coordinator, baseRevisionID: "r0", baseText: "R0")
        let saving = startSave(coordinator)
        try await transport.waitForRequest()
        let reopening = await startReopen(coordinator)
        reopening.cancel()
        try await transport.commit(sent, revision: "r1")

        guard case .success(.saved) = try await bounded(saving) else { return XCTFail("The sent save must complete") }
        do {
            _ = try await bounded(reopening)
            XCTFail("A cancelled open must not adopt anything")
        } catch is CancellationError {}
        let keys = await transport.keys
        XCTAssertEqual(keys.count, 1)
    }
}
