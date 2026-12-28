import CodexiaAPI
import CodexiaTransport
import Foundation
import HTTPTypes
import OpenAPIRuntime
import XCTest
@testable import CodexiaEditor

private actor RestoreTransport: ClientTransport {
    private(set) var keys: [String] = []
    private var statuses: [HTTPResponse.Status]

    init(_ statuses: [HTTPResponse.Status]) { self.statuses = statuses }

    func send(_ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String)
        async throws -> (HTTPResponse, HTTPBody?) {
        XCTAssertEqual(operationID, "persistence_document_restore_post")
        keys.append(request.headerFields[HTTPField.Name("Idempotency-Key")!] ?? "")
        let status = statuses.removeFirst()
        return (.init(status: status, headerFields: [.contentType: "application/json"]),
                HTTPBody(#"{"error":"test","code":"TEST"}"#))
    }
}

final class JournalRestoreTests: XCTestCase {
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)

    override func tearDown() { try? FileManager.default.removeItem(at: root) }

    private func coordinator(_ transport: RestoreTransport) throws -> JournalSaveCoordinator {
        let origin = URL(string: "https://api.example.test")!
        return try JournalSaveCoordinator(authorID: "author", apiOrigin: origin, projectID: "project",
            clientID: "ios-test", journal: ProtectedDraftJournal(directory: root),
            api: APITransport(origin: origin, accessToken: nil, transport: transport).client)
    }

    private func restore(_ coordinator: JournalSaveCoordinator) async throws -> SaveDisposition {
        try await coordinator.restore(documentID: "document", sourceRevisionID: "source", sourceText: "旧稿",
                                      currentRevisionID: "head", currentText: "現稿")
    }

    func testUnknownRestoreIsReconciledWithTheSameKeyAfterRecreation() async throws {
        let transport = RestoreTransport([.serviceUnavailable, .serviceUnavailable])
        guard case .pending = try await restore(coordinator(transport)) else { return XCTFail("expected pending") }

        let reopened = try coordinator(transport)
        let pending = try await reopened.records(documentID: "document")
        XCTAssertEqual(pending.map(\.restoreSourceRevisionID), ["source"])
        _ = await reopened.reconcile(documentID: "document")

        let keys = await transport.keys
        XCTAssertEqual(keys.count, 2)
        XCTAssertEqual(Set(keys).count, 1)
    }

    func testUndocumentedStatusKeepsTheRestoreForReconciliation() async throws {
        let subject = try coordinator(RestoreTransport([.tooManyRequests]))
        guard case .pending = try await restore(subject) else { return XCTFail("expected pending") }
        let pending = try await subject.records(documentID: "document")
        XCTAssertEqual(pending.count, 1)
    }

    func testRefusedRestoreLeavesNoPendingOperation() async throws {
        let subject = try coordinator(RestoreTransport([.conflict]))
        guard case .conflict = try await restore(subject) else { return XCTFail("expected conflict") }
        let pending = try await subject.records(documentID: "document")
        XCTAssertTrue(pending.isEmpty)
    }

    func testUnresolvedSaveBlocksRestore() async throws {
        let transport = RestoreTransport([])
        let subject = try coordinator(transport)
        var editor = EditorState(documentID: "document", text: "現稿")
        editor.edit("現稿に追記")
        _ = try await subject.protect(snapshot: editor.snapshot, baseRevisionID: "head", baseText: "現稿")

        do {
            _ = try await restore(subject)
            XCTFail("A restore must not start over an unresolved draft")
        } catch DraftJournalError.unresolvedDraft {}
        let keys = await transport.keys
        XCTAssertTrue(keys.isEmpty)
    }
}
