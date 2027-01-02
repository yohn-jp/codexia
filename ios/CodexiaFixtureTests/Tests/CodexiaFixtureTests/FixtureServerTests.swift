import CodexiaAPI
import CodexiaTransport
import Crypto
import Foundation
import Synchronization
import Testing
@testable import CodexiaFixture

private typealias Schema = Components.Schemas

private let project = FixtureServer.projectID
private let scene = FixtureServer.sceneID
private let changeSetID = "77777777-7777-4777-8777-777777777777"
private let heroID = "88888888-8888-4888-8888-888888888888"

/// The same wiring as the app's fixture session: the real transport policy and generated client.
private func transport(_ scenario: FixtureScenario = .normal, gate: FixtureGate = FixtureGate()) throws -> APITransport {
    try APITransport(origin: URL(string: "https://fixture.codexia.invalid")!, accessToken: nil,
                     transport: FixtureServer(scenario: scenario, gate: gate))
}

private func load(_ client: Client, revision: String? = nil) async throws -> Schema.PersistenceDocumentGetResponse {
    try await client.persistence_document_get(.init(
        path: .init(projectId: project, documentId: scene), query: .init(revision: revision))).ok.body.json
}

/// Prepends `insert` to `text`, the manuscript of the base revision.
private func save(_ base: String, _ text: String, insert: String, operation: String = "op-1") throws -> DocumentSave {
    let sha256 = SHA256.hash(data: Data((insert + text).utf8)).map { String(format: "%02x", $0) }.joined()
    return try DocumentSave(projectID: project, documentID: scene, operationID: operation, clientID: "fixture-test",
                     body: .init(baseRevisionId: base, changes: [.init(fromUtf16: 0, toUtf16: 0, insert: insert)],
                                 resultingSha256: sha256, clientId: "fixture-test"))
}

private func restore(_ client: Client, base: String, source: String) async throws -> Schema.SaveDocumentResponse {
    try await client.persistence_document_restore_post(.init(
        path: .init(projectId: project, documentId: scene),
        headers: .init(Idempotency_hyphen_Key: "restore-1"),
        body: .json(.init(baseRevisionId: base, sourceRevisionId: source)))).ok.body.json
}

private func revisions(_ client: Client) async throws -> [String] {
    try await client.persistence_document_revisions_get(.init(
        path: .init(projectId: project, documentId: scene))).ok.body.json.revisions.map(\.id)
}

private func feedCount(_ client: Client) async throws -> Int {
    try await client.persistence_review_feed_get(.init(path: .init(projectId: project))).ok.body.json.items.count
}

/// "status code" of a rejected request.
private func rejection(_ operation: () async throws -> Void) async -> String? {
    do {
        try await operation()
        return nil
    } catch {
        return (APIFailure.unwrap(error) as? APIFailure).map { "\($0.status) \($0.code ?? "-")" }
    }
}

private func committed(_ outcome: DocumentSave.Outcome) throws -> Schema.SaveDocumentResponse {
    guard case .committed(let receipt) = outcome else {
        Issue.record("not committed: \(outcome)")
        throw CancellationError()
    }
    return receipt
}

@Test func readOperationsDecodeAsTheGeneratedTypes() async throws {
    let client = try transport().strictClient
    let version = try await client.api_browser_version_get().ok.body.json
    #expect(version.version == "fixture")
    let projects = try await client.projects_list_get().ok.body.json.projects
    #expect(projects.map(\.id) == [project, FixtureServer.secondProjectID])
    let others = try await client.persistence_documents_get(.init(
        path: .init(projectId: FixtureServer.secondProjectID))).ok.body.json.documents
    #expect(others.map(\.title) == ["序章　岬", "開局の朝"])
    #expect(others.allSatisfy { $0.projectId == FixtureServer.secondProjectID })
    let documents = try await client.persistence_documents_get(.init(path: .init(projectId: project)))
        .ok.body.json.documents
    #expect(documents.count == 4)
    let loaded = try await load(client)
    #expect(loaded.revision?.id == loaded.document.headRevisionId)
    #expect(try await revisions(client) == [loaded.revision!.id])
    let found = try await client.project_search_get(.init(path: .init(projectId: project), query: .init(q: "手紙")))
        .ok.body.json.results
    #expect(found?.count == 1)
    let modules = try await client.project_modules_get(.init(path: .init(projectId: project))).ok.body.json
    #expect(modules.isEmpty)
    #expect(try await feedCount(client) == 1)
    let changeSet = try await client.persistence_changeset_get(.init(
        path: .init(projectId: project, changeSetId: changeSetID))).ok.body.json.changeSet
    #expect(changeSet.status == .proposed)
    let nodes = try await client.persistence_nodes_get(.init(path: .init(projectId: project))).ok.body.json.nodes
    #expect(nodes.count == 2)
    let node = try await client.persistence_node_get(.init(path: .init(projectId: project, nodeId: heroID)))
        .ok.body.json
    #expect(node.node?.name == "澪")
    let evidence = try await client.persistence_node_evidence_get(.init(
        path: .init(projectId: project, nodeId: heroID))).ok.body.json.evidence
    #expect(evidence?.count == 1)

    let missing = "404 NOT_FOUND"
    let unknown = "00000000-0000-4000-8000-000000000000"
    #expect(await rejection {
        _ = try await client.persistence_document_get(.init(path: .init(projectId: project, documentId: unknown)))
    } == missing)
    #expect(await rejection { _ = try await load(client, revision: unknown) } == missing)
    #expect(await rejection {
        _ = try await client.persistence_node_get(.init(path: .init(projectId: project, nodeId: unknown)))
    } == missing)
}

@Test func savedTextIsReadBackAndAnEarlierRevisionIsRestored() async throws {
    let api = try transport()
    let original = try await load(api.strictClient).revision!
    let receipt = try committed(await save(original.id, original.markdown, insert: "追記。").submit(using: api.client))
    let saved = try await load(api.strictClient).revision!
    #expect(saved.id == receipt.revision.id)
    #expect(saved.markdown == "追記。" + original.markdown)
    let old = try await load(api.strictClient, revision: original.id).revision!
    #expect(old.markdown == original.markdown)

    // A stale base is a documented conflict that carries the current manuscript.
    let stale = try await save(original.id, original.markdown, insert: "古い", operation: "op-2").submit(using: api.client)
    guard case .conflict(let body?) = stale else { Issue.record("\(stale)"); return }
    #expect(body.current?.revision?.id == saved.id)
    #expect(await rejection { _ = try await restore(api.strictClient, base: original.id, source: original.id) }
        == "409 CONFLICT")

    let restored = try await restore(api.strictClient, base: saved.id, source: original.id)
    #expect(restored.revision.markdown == original.markdown)
    #expect(try await revisions(api.strictClient) == [restored.revision.id, saved.id, original.id])
}

@Test func proposalIsApprovedAndAppliedOrRejected() async throws {
    let path = Operations.persistence_changeset_approve_post.Input.Path(projectId: project, changeSetId: changeSetID)
    let client = try transport(.pendingReview).strictClient
    #expect(try await feedCount(client) == 1)
    let approved = try await client.persistence_changeset_approve_post(.init(
        path: path, body: .json(.init(expectedVersion: 1)))).ok.body.json.changeSet
    #expect(approved.status == .approved)
    let applied = try await client.persistence_changeset_apply_post(.init(
        path: .init(projectId: project, changeSetId: changeSetID),
        body: .json(.init(expectedVersion: approved.version)))).ok.body.json.changeSet
    #expect(applied.status == .applied)
    #expect(try await load(client).revision!.markdown.contains("冷たい潮の匂い"))

    let other = try transport(.pendingReview).strictClient
    let rejected = try await other.persistence_changeset_reject_post(.init(
        path: .init(projectId: project, changeSetId: changeSetID),
        body: .json(.init(expectedVersion: 1)))).ok.body.json.changeSet
    #expect(rejected.status == .rejected)
}

@Test func manuscriptsProposalsAndKnowledgeStayInTheirWork() async throws {
    let client = try transport().strictClient
    let other = FixtureServer.secondProjectID
    let missing = "404 NOT_FOUND"
    #expect(await rejection {
        _ = try await client.persistence_document_get(.init(path: .init(projectId: other, documentId: scene)))
    } == missing)
    #expect(await rejection {
        _ = try await client.persistence_document_revisions_get(.init(path: .init(projectId: other, documentId: scene)))
    } == missing)
    #expect(try await client.persistence_review_feed_get(.init(path: .init(projectId: other)))
        .ok.body.json.items.isEmpty)
    #expect(await rejection {
        _ = try await client.persistence_changeset_get(.init(path: .init(projectId: other, changeSetId: changeSetID)))
    } == missing)
    #expect(try await client.persistence_nodes_get(.init(path: .init(projectId: other))).ok.body.json.nodes.isEmpty)
    #expect(await rejection {
        _ = try await client.persistence_node_get(.init(path: .init(projectId: other, nodeId: heroID)))
    } == missing)
}

@Test func scenarioArgumentFailsOnAnUnknownValue() throws {
    #expect(try FixtureScenario(arguments: ["app", "--codexia-fixture-api"]) == .normal)
    for scenario in FixtureScenario.allCases {
        #expect(try FixtureScenario(arguments: ["--fixture-scenario", scenario.rawValue]) == scenario)
    }
    #expect(FixtureScenario.allCases.map(\.rawValue) == [
        "normal", "empty", "slow-network", "offline", "save-conflict", "session-expired",
        "large-manuscript", "pending-review", "long-titles",
    ])
    #expect(throws: FixtureScenario.Unknown(value: "slow")) {
        try FixtureScenario(arguments: ["--fixture-scenario", "slow"])
    }
    #expect(throws: FixtureScenario.Unknown(value: "")) {
        try FixtureScenario(arguments: ["--fixture-scenario"])
    }
}

@Test func emptyScenarioHasNothingToShow() async throws {
    let client = try transport(.empty).strictClient
    let projects = try await client.projects_list_get().ok.body.json.projects
    #expect(projects.isEmpty)
    let documents = try await client.persistence_documents_get(.init(path: .init(projectId: project)))
        .ok.body.json.documents
    #expect(documents.isEmpty)
    #expect(try await feedCount(client) == 0)
    let nodes = try await client.persistence_nodes_get(.init(path: .init(projectId: project))).ok.body.json.nodes
    #expect(nodes.isEmpty)
    #expect(await rejection { _ = try await load(client) } == "404 NOT_FOUND")
}

@Test func largeManuscriptIsSavedAndReadBack() async throws {
    let api = try transport(.largeManuscript)
    let original = try await load(api.strictClient).revision!
    #expect(original.markdown.count > 100_000)
    _ = try committed(await save(original.id, original.markdown, insert: "追記。").submit(using: api.client))
    #expect(try await load(api.strictClient).revision!.markdown == "追記。" + original.markdown)
}

@Test func saveConflictKeepsTheOtherDevicesTextAndAcceptsARebasedSave() async throws {
    let api = try transport(.saveConflict)
    let original = try await load(api.strictClient).revision!
    let outcome = try await save(original.id, original.markdown, insert: "追記。").submit(using: api.client)
    guard case .conflict(let body?) = outcome, let current = body.current?.revision else {
        Issue.record("\(outcome)")
        return
    }
    #expect(current.markdown.contains("別の端末で書き足した一行。"))
    _ = try committed(await save(current.id, current.markdown, insert: "追記。", operation: "op-2").submit(using: api.client))
}

@Test func offlineAndExpiredSessionStartAtTheFirstWrite() async throws {
    let offline = try transport(.offline)
    let base = try await load(offline.strictClient).revision!
    let lost = try await save(base.id, base.markdown, insert: "追記。").submit(using: offline.client)
    guard case .unknown(.offline) = lost else { Issue.record("\(lost)"); return }
    await #expect(throws: (any Error).self) { try await load(offline.strictClient) }

    let expired = try transport(.sessionExpired)
    let head = try await load(expired.strictClient).revision!
    let refused = try await save(head.id, head.markdown, insert: "追記。").submit(using: expired.client)
    guard case .unauthorized = refused else { Issue.record("\(refused)"); return }
    #expect(await rejection { _ = try await load(expired.strictClient) }
        == "401 UNAUTHORIZED")
}

@Test(.timeLimit(.minutes(1))) func slowSaveAnswersOnlyAfterItIsReleased() async throws {
    let gate = FixtureGate()
    let api = try transport(.slowNetwork, gate: gate)
    let original = try await load(api.strictClient).revision!
    let mutation = try save(original.id, original.markdown, insert: "追記。")
    let answered = Mutex(false)
    let pending = Task {
        let outcome = try await mutation.submit(using: api.client)
        answered.withLock { $0 = true }
        return outcome
    }
    defer { pending.cancel() }
    try await gate.waitUntilHeld()
    // Reads answer while the save is held, and the server already has the text.
    #expect(try await load(api.strictClient).revision!.markdown.hasPrefix("追記。"))
    #expect(!answered.withLock { $0 })
    await gate.release()
    _ = try committed(try await pending.value)
}

@Test(.timeLimit(.minutes(1))) func gateWaitsEndOnAnUnheldSaveOrCancellation() async throws {
    let gate = FixtureGate()
    let api = try transport(.slowNetwork, gate: gate)
    let original = try await load(api.strictClient).revision!

    // A refused save is never held.
    _ = try await save("00000000-0000-4000-8000-000000000000", original.markdown, insert: "追記。")
        .submit(using: api.client)
    await #expect(throws: FixtureGate.NotHeld.self) { try await gate.waitUntilHeld() }

    let waiting = Task { try await gate.waitUntilHeld() }
    defer { waiting.cancel() }
    waiting.cancel()
    await #expect(throws: CancellationError.self) { try await waiting.value }

    let mutation = try save(original.id, original.markdown, insert: "追記。")
    let pending = Task { try await mutation.submit(using: api.client) }
    defer { pending.cancel() }
    try await gate.waitUntilHeld()
    pending.cancel()
    _ = await pending.result
}

@Test func inboxReadsChangeOnlyTheNamedNotice() async throws {
    let client = try transport().strictClient
    #expect(try await client.jobs_list_get().ok.body.json.map(\.status) == [.running, .error])
    #expect(try await client.inbox_list_get().ok.body.json.unreadCount == 1)
    #expect(await rejection { _ = try await client.inbox_item_read_post(.init(path: .init(inboxId: "unknown"))).ok }
            == "404 NOT_FOUND")
    #expect(try await client.inbox_list_get().ok.body.json.unreadCount == 1)
    _ = try await client.inbox_item_read_post(.init(path: .init(inboxId: "notice-1"))).ok
    let read = try await client.inbox_list_get().ok.body.json
    #expect(read.unreadCount == 0)
    #expect(read.items.map(\.read) == [true])
}
