#if DEBUG
import CodexiaAPI
import CodexiaEditor
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import HTTPTypes
import OpenAPIRuntime

private typealias Schema = Components.Schemas

/// `--fixture-scenario <name>`, read only together with `--codexia-fixture-api`.
enum FixtureScenario: String, CaseIterable, Sendable {
    case normal
    /// No work, manuscript, proposal or knowledge.
    case empty
    /// A save is committed, but its response is held until `FixtureControl.releaseHeldRequests()`.
    case slowNetwork = "slow-network"
    /// Reads answer until the first write; that write and every later request find no connection.
    case offline
    /// Another device commits just before the first save.
    case saveConflict = "save-conflict"
    /// Reads answer until the first write; that write and every later request get 401.
    case sessionExpired = "session-expired"
    case largeManuscript = "large-manuscript"
    /// One proposal waits for review, as in `normal`.
    case pendingReview = "pending-review"
    /// Work and scene titles long enough to wrap or truncate, and a manuscript longer than one screen.
    case longTitles = "long-titles"

    struct Unknown: Error, Equatable { let value: String }

    init(arguments: [String]) throws {
        guard let flag = arguments.firstIndex(of: "--fixture-scenario") else {
            self = .normal
            return
        }
        let value = arguments.indices.contains(flag + 1) ? arguments[flag + 1] : ""
        guard let scenario = Self(rawValue: value) else { throw Unknown(value: value) }
        self = scenario
    }
}

/// Holds responses until a test lets them go. No wait outlives its cancellation or a save that never arrives.
actor FixtureGate {
    /// The save ended without its response being held.
    struct NotHeld: Error {}

    private var held: [UUID: CheckedContinuation<Void, any Error>] = [:]
    private var observers: [UUID: CheckedContinuation<Void, any Error>] = [:]
    private var missed = false

    func hold() async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                guard !Task.isCancelled else {
                    continuation.resume(throwing: CancellationError())
                    abandon()
                    return
                }
                held[id] = continuation
                missed = false
                observers.values.forEach { $0.resume() }
                observers = [:]
            }
        } onCancel: {
            Task { await self.cancel(id) }
        }
    }

    /// Returns once a response is held. Throws `NotHeld` when the save ended without one.
    func waitUntilHeld() async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                if Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                } else if !held.isEmpty {
                    continuation.resume()
                } else if missed {
                    missed = false
                    continuation.resume(throwing: NotHeld())
                } else {
                    observers[id] = continuation
                }
            }
        } onCancel: {
            Task { await self.cancel(id) }
        }
    }

    /// A save finished unheld: whoever waits for it, now or next, is told.
    func abandon() {
        missed = observers.isEmpty
        observers.values.forEach { $0.resume(throwing: NotHeld()) }
        observers = [:]
    }

    func release() {
        held.values.forEach { $0.resume() }
        held = [:]
    }

    private func cancel(_ id: UUID) {
        held.removeValue(forKey: id)?.resume(throwing: CancellationError())
        observers.removeValue(forKey: id)?.resume(throwing: CancellationError())
    }
}

enum FixtureControl {
    static let gate = FixtureGate()

    /// Returns once a save response is held; only then does a release have something to answer.
    static func waitForHeldRequest() async throws { try await gate.waitUntilHeld() }

    static func releaseHeldRequests() async { await gate.release() }
}

/// Answers the operations the screens call, with values built from the generated types.
actor FixtureServer: ClientTransport {
    static let projectID = "11111111-1111-4111-8111-111111111111"
    static let sceneID = "33333333-3333-4333-8333-333333333333"
    /// A second work with its own manuscript, so that switching works can be told apart.
    static let secondProjectID = "22222222-2222-4222-8222-222222222222"
    private static let secondProjectChapterID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    private static let secondProjectSceneID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
    private static let secondSceneID = "44444444-4444-4444-8444-444444444444"
    private static let volumeID = "55555555-5555-4555-8555-555555555555"
    private static let chapterID = "66666666-6666-4666-8666-666666666666"
    private static let changeSetID = "77777777-7777-4777-8777-777777777777"
    private static let heroID = "88888888-8888-4888-8888-888888888888"
    private static let placeID = "99999999-9999-4999-8999-999999999999"
    private static let date = Date(timeIntervalSince1970: 1_798_000_000)

    private var projects: [Schema.Project] {
        guard scenario != .empty else { return [] }
        let first = scenario == .longTitles
            ? "霧の港の灯台守と、潮の匂いだけを頼りに帰ってくる船を三十年待ち続けた家族の長い記録"
            : "霧の港の灯台守"
        return [(Self.projectID, first), (Self.secondProjectID, "岬の郵便局")].map {
            .init(id: $0.0, title: $0.1, settings: .init(), version: 1, createdAt: Self.date, updatedAt: Self.date)
        }
    }

    private static let writes: Set = [
        "persistence_document_patch", "persistence_document_restore_post", "persistence_changeset_approve_post",
        "persistence_changeset_reject_post", "persistence_changeset_apply_post",
        "inbox_item_read_post", "inbox_read_all_post",
    ]

    private let scenario: FixtureScenario
    private let gate: FixtureGate
    private let nodes: [Schema.KnowledgeNodeBody]
    private var cutOff = false
    private var remoteCommitted = false
    private var documents: [Schema.PersistenceDocument] = []
    private var revisions: [String: [Schema.PersistenceDocumentRevision]] = [:]
    private var changeSet: Schema.PersistenceChangeSetDesktopBody?
    private var readNoticeIDs: Set<String> = []

    init(scenario: FixtureScenario = .normal, gate: FixtureGate = FixtureControl.gate) {
        self.scenario = scenario
        self.gate = gate
        guard scenario != .empty else {
            nodes = []
            return
        }
        nodes = Self.sampleNodes
        var scenes: [(String, String, String)] = [
            (Self.sceneID, "灯台の朝", "　夜明けの｜灯台《とうだい》は、まだ薄い霧に包まれていた。\n　澪は窓を開けて、潮の匂いを確かめた。\n"),
            (Self.secondSceneID, "手紙", "原稿のコピー 🌙"),
        ]
        if scenario == .largeManuscript { scenes[0].2 += manuscriptFixture(characterCount: 100_000) }
        if scenario == .longTitles {
            scenes[0].1 = "灯台の朝、誰も起きてこない食卓で澪がひとり古い航海日誌の続きを読みはじめる場面"
            scenes[0].2 += manuscriptFixture(characterCount: 3_000)
        }
        documents = [
            Self.document(Self.volumeID, parent: nil, kind: "volume", title: "第一巻", order: "a", head: nil),
            Self.document(Self.chapterID, parent: Self.volumeID, kind: "chapter", title: "第一章　霧の港", order: "a", head: nil),
        ]
        for (index, scene) in scenes.enumerated() {
            let revision = Self.revision(scene.0, parent: nil, markdown: scene.2)
            revisions[scene.0] = [revision]
            documents.append(Self.document(scene.0, parent: Self.chapterID, kind: "scene",
                                           title: scene.1, order: "a\(index)", head: revision.id))
        }
        let other = Self.revision(Self.secondProjectSceneID, project: Self.secondProjectID, parent: nil,
                                  markdown: "　岬の郵便局は、朝の七時に開く。\n")
        revisions[Self.secondProjectSceneID] = [other]
        documents += [
            Self.document(Self.secondProjectChapterID, project: Self.secondProjectID, parent: nil,
                          kind: "chapter", title: "序章　岬", order: "a", head: nil),
            Self.document(Self.secondProjectSceneID, project: Self.secondProjectID, parent: Self.secondProjectChapterID,
                          kind: "scene", title: "開局の朝", order: "a", head: other.id),
        ]
        let original = "潮の匂い"
        let body = scenes[0].2
        let offset = Int32(body[..<body.range(of: original)!.lowerBound].utf16.count)
        var proposed = body
        proposed.replaceSubrange(body.range(of: original)!, with: "冷たい潮の匂い")
        changeSet = .init(
            id: Self.changeSetID, projectId: Self.projectID, authorId: "owner", status: .proposed,
            operations: [.init(value4: .init(_type: .document_period_save, command: .init(
                projectId: Self.projectID, documentId: Self.sceneID,
                baseRevisionId: revisions[Self.sceneID]![0].id,
                changes: [.init(fromUtf16: offset, toUtf16: offset + Int32(original.utf16.count), insert: "冷たい潮の匂い")],
                resultingSha256: Self.sha256(proposed), authorId: "owner", clientId: "fixture-mcp",
                idempotencyKey: "fixture-proposal")))],
            readSet: [], writeSet: [],
            provenance: .init(source: "mcp", details: .init()),
            version: 1, idempotencyKey: "fixture-changeset", createdAt: Self.date)
    }

    func send(_ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String)
        async throws -> (HTTPResponse, HTTPBody?) {
        let parts = URLComponents(string: request.path ?? "")
        let segments = (parts?.path ?? "").split(separator: "/").map(String.init)
        let query = Dictionary((parts?.queryItems ?? []).map { ($0.name, $0.value ?? "") }) { first, _ in first }
        var payload = Data()
        if let body { payload = try await Data(collecting: body, upTo: 1 << 20) }
        func segment(after name: String) -> String {
            guard let index = segments.firstIndex(of: name), index + 1 < segments.count else { return "" }
            return segments[index + 1]
        }
        let documentID = segment(after: "documents")
        let project = segment(after: "projects")
        // Manuscripts, proposals and knowledge are reachable only through the work that owns them.
        let projectDocuments = documents.filter { $0.projectId == project }
        let owned = projectDocuments.contains { $0.id == documentID }
        let proposal = changeSet.flatMap { $0.projectId == project ? $0 : nil }
        let projectNodes = nodes.filter { $0.projectId == project }

        if scenario == .offline || scenario == .sessionExpired {
            if Self.writes.contains(operationID) { cutOff = true }
            if cutOff {
                if scenario == .offline { throw URLError(.notConnectedToInternet) }
                return failure(.unauthorized, "UNAUTHORIZED")
            }
        }

        switch operationID {
        case "api_version_get", "api_browser_version_get":
            return try json(Schema.VersionResponse(
                name: .codexia, version: "fixture", contractVersion: 1, profile: .full, auth: [],
                runtime: .init(), modules: .init()))
        case "api_session_get":
            return (.init(status: .ok, headerFields: [.contentType: "application/json"]),
                    .init(Data(#"{"userId":"fixture","authenticated":true,"authorScope":"owner","principal":{"role":"owner"}}"#.utf8)))
        case "projects_list_get":
            return try json(Schema.ProjectPageResponse(projects: projects))
        case "project_get":
            guard let found = projects.first(where: { $0.id == project }) else { return notFound() }
            return try json(Schema.ProjectReadBody(project: found))
        case "persistence_documents_get":
            return try json(Schema.PersistenceDocumentListResponse(documents: projectDocuments, projectVersion: 1))
        case "persistence_document_get":
            guard let document = projectDocuments.first(where: { $0.id == documentID }) else { return notFound() }
            let wanted = query["revision"] ?? document.headRevisionId
            guard let revision = revisions[documentID]?.first(where: { $0.id == wanted }) else { return notFound() }
            return try json(Schema.PersistenceDocumentGetResponse(document: document, revision: .init(
                id: revision.id, projectId: revision.projectId, documentId: revision.documentId,
                parentRevisionId: revision.parentRevisionId, markdown: revision.markdown,
                sha256: revision.sha256, authorId: revision.authorId, createdAt: revision.createdAt), projectVersion: 1))
        case "persistence_document_patch":
            let reply: (HTTPResponse, HTTPBody?)
            do { reply = owned ? try patch(documentID, payload) : notFound() }
            catch {
                if scenario == .slowNetwork { await gate.abandon() }
                throw error
            }
            if scenario == .slowNetwork {
                if reply.0.status == .ok { try await gate.hold() } else { await gate.abandon() }
            }
            return reply
        case "persistence_document_restore_post":
            let restore = try JSONDecoder().decode(Schema.PersistenceDocumentRestoreRequest.self, from: payload)
            guard owned else { return notFound() }
            guard let list = revisions[documentID], list.first?.id == restore.baseRevisionId,
                  let source = list.first(where: { $0.id == restore.sourceRevisionId }) else { return conflict() }
            return try json(commit(documentID, markdown: source.markdown))
        case "persistence_document_revisions_get":
            guard owned else { return notFound() }
            return try json(Schema.DocumentRevisionPageResponse(revisions: (revisions[documentID] ?? []).map {
                .init(id: $0.id, projectId: $0.projectId, documentId: $0.documentId,
                      parentRevisionId: $0.parentRevisionId, preview: String($0.markdown.prefix(80)),
                      sha256: $0.sha256, authorId: $0.authorId, createdAt: $0.createdAt)
            }))
        case "project_search_get":
            let text = query["q"] ?? ""
            return try json(Schema.ProjectSearchBody(query: text, results: projectDocuments.compactMap { document in
                guard let markdown = revisions[document.id]?.first?.markdown,
                      markdown.contains(text) || document.title.contains(text) else { return nil }
                return .init(id: document.id, _type: .scene, name: document.title, snippet: String(markdown.prefix(60)))
            }))
        case "project_modules_get":
            return try json([Schema.DesktopModuleResponseItem]())
        case "persistence_review_feed_get":
            guard let proposal else { return try json(Schema.DesktopReviewFeedBody(items: [])) }
            let state: Schema.DesktopNativeReviewFeedItem.statePayload = switch proposal.status {
            case .proposed: .proposed
            case .approved: .approved
            case .applied: .applied
            case .rejected: .rejected
            }
            return try json(Schema.DesktopReviewFeedBody(items: [.init(value2: .init(
                kind: .native_hyphen_change_hyphen_set, id: proposal.id, projectId: proposal.projectId,
                createdAt: Self.date, state: state, approvalModel: .whole_hyphen_change_hyphen_set,
                applicationModel: .transaction, changeSet: proposal))]))
        case "persistence_changeset_get":
            guard let proposal else { return notFound() }
            return try json(Schema.PersistenceChangeSetDesktopResponseBody(changeSet: proposal))
        case "persistence_changeset_approve_post":
            guard var updated = proposal else { return notFound() }
            updated.status = .approved
            updated.version += 1
            changeSet = updated
            return try json(Schema.PersistenceChangeSetDesktopApprovalBody(changeSet: updated))
        case "persistence_changeset_reject_post":
            guard var updated = proposal else { return notFound() }
            updated.status = .rejected
            updated.version += 1
            changeSet = updated
            return try json(Schema.PersistenceChangeSetDesktopApprovalBody(changeSet: updated))
        case "persistence_changeset_apply_post":
            guard var updated = proposal else { return notFound() }
            updated.status = .applied
            updated.version += 1
            changeSet = updated
            if let command = updated.operations.first?.value4?.command,
               let head = revisions[command.documentId]?.first {
                _ = commit(command.documentId, markdown: Self.applying(command.changes, to: head.markdown))
            }
            return try json(Schema.PersistenceChangeSetDesktopApplicationBody(
                changeSet: updated, results: [], replayed: false))
        case "persistence_nodes_get":
            let text = query["q"] ?? ""
            return try json(Schema.DesktopPersistenceNodeListBody(
                nodes: projectNodes.filter { text.isEmpty || ($0.name ?? "").contains(text) }, projectVersion: 1))
        case "persistence_node_get":
            let id = segment(after: "nodes")
            guard let node = projectNodes.first(where: { $0.id == id }) else { return notFound() }
            return try json(Schema.PersistenceNodeBody(
                node: node,
                aliases: id == Self.heroID ? [.init(surface: "みお")] : [],
                relations: [.init(sourceId: Self.heroID, targetId: Self.placeID, _type: "暮らしている")]))
        case "persistence_node_evidence_get":
            guard projectNodes.contains(where: { $0.id == segment(after: "nodes") }) else { return notFound() }
            return try json(Schema.NodeEvidenceListBody(evidence: [.init(quote: "澪は窓を開けて")]))
        case "jobs_list_get":
            return try json(scenario == .empty ? [] : Self.sampleJobs)
        case "inbox_list_get":
            let items = inboxItems
            return try json(Schema.InboxListBody(items: items, unreadCount: Int32(items.filter { !$0.read }.count)))
        case "inbox_item_read_post":
            let id = segment(after: "inbox")
            guard inboxItems.contains(where: { $0.id == id }) else { return notFound() }
            readNoticeIDs.insert(id)
            return try json(Schema.InboxReadItemBody(item: inboxItems.first { $0.id == id }!))
        case "inbox_read_all_post":
            let unread = inboxItems.filter { !$0.read }.map(\.id)
            readNoticeIDs.formUnion(unread)
            return try json(Schema.InboxReadAllBody(marked: Int32(unread.count)))
        default:
            return notFound()
        }
    }

    private static let sampleJobs: [Schema.PublicJobBody] = [
        .init(id: "job-running", _type: "analysis.style", status: .running, progress: 0.4, result: nil,
              error: nil, createdAt: date, updatedAt: date, finishedAt: nil),
        .init(id: "job-failed", _type: "analysis.continuity", status: .error, progress: nil, result: nil,
              error: "解析を完了できませんでした。", errorCode: "JOB_INTERRUPTED", retryable: true,
              createdAt: date, updatedAt: date, finishedAt: date),
    ]

    private var inboxItems: [Schema.InboxItemBody] {
        guard scenario != .empty else { return [] }
        return [.init(id: "notice-1", kind: .job_hyphen_complete, jobId: "job-failed", jobType: "analysis.continuity",
                      title: "整合性の解析に失敗しました", body: "もう一度実行できます。", status: .error,
                      read: readNoticeIDs.contains("notice-1"), userId: nil, projectKey: "fixture", createdAt: Self.date)]
    }

    private static let sampleNodes: [Components.Schemas.KnowledgeNodeBody] = [
        .init(id: heroID, projectId: projectID, _type: "character", name: "澪", status: .confirmed),
        .init(id: placeID, projectId: projectID, _type: "place", name: "灯台", status: .proposed),
    ]

    private func patch(_ documentID: String, _ payload: Data) throws -> (HTTPResponse, HTTPBody?) {
        let save = try JSONDecoder().decode(Components.Schemas.SaveDocumentRequest.self, from: payload)
        if scenario == .saveConflict, !remoteCommitted, let head = revisions[documentID]?.first {
            remoteCommitted = true
            _ = commit(documentID, markdown: head.markdown + "　別の端末で書き足した一行。\n")
        }
        guard let head = revisions[documentID]?.first else { return notFound() }
        guard head.id == save.baseRevisionId else { return try saveConflict(documentID, head: head) }
        return try json(commit(documentID, markdown: Self.applying(save.changes, to: head.markdown)))
    }

    private func commit(_ documentID: String, markdown: String) -> Components.Schemas.SaveDocumentResponse {
        let index = documents.firstIndex { $0.id == documentID }!
        let revision = Self.revision(documentID, project: documents[index].projectId,
                                     parent: documents[index].headRevisionId, markdown: markdown)
        revisions[documentID, default: []].insert(revision, at: 0)
        documents[index].headRevisionId = revision.id
        documents[index].version += 1
        return .init(document: documents[index], revision: revision, replayed: false)
    }

    private static func applying(_ changes: [Components.Schemas.DocumentChange], to text: String) -> String {
        var units = Array(text.utf16)
        for change in changes.reversed() {
            units.replaceSubrange(Int(change.fromUtf16)..<Int(change.toUtf16), with: Array(change.insert.utf16))
        }
        return String(decoding: units, as: UTF16.self)
    }

    private static func document(_ id: String, project: String = projectID, parent: String?, kind: String, title: String,
                                 order: String, head: String?) -> Components.Schemas.PersistenceDocument {
        .init(id: id, projectId: project, parentId: parent, kind: kind, title: title, orderKey: order,
              headRevisionId: head, version: 1, createdAt: date, updatedAt: date)
    }

    private static func revision(_ documentID: String, project: String = projectID, parent: String?, markdown: String)
        -> Components.Schemas.PersistenceDocumentRevision {
        .init(id: UUID().uuidString.lowercased(), projectId: project, documentId: documentID,
              parentRevisionId: parent, markdown: markdown, sha256: sha256(markdown),
              authorId: "owner", createdAt: date)
    }

    private static func sha256(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private func saveConflict(_ documentID: String, head: Components.Schemas.PersistenceDocumentRevision) throws
        -> (HTTPResponse, HTTPBody?) {
        let document = documents.first { $0.id == documentID }!
        return try json(Schema.SaveConflictResponse(
            code: .PERSISTENCE_CONFLICT, error: "fixture",
            current: .init(document: document, revision: .init(
                id: head.id, projectId: head.projectId, documentId: head.documentId,
                parentRevisionId: head.parentRevisionId, markdown: head.markdown,
                sha256: head.sha256, authorId: head.authorId, createdAt: head.createdAt))),
            status: .conflict)
    }

    private func json(_ value: some Encodable, status: HTTPResponse.Status = .ok) throws
        -> (HTTPResponse, HTTPBody?) {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        return (.init(status: status, headerFields: [.contentType: "application/json"]),
                HTTPBody(try encoder.encode(value)))
    }

    private func notFound() -> (HTTPResponse, HTTPBody?) { failure(.notFound, "NOT_FOUND") }
    private func conflict() -> (HTTPResponse, HTTPBody?) { failure(.conflict, "CONFLICT") }

    private func failure(_ status: HTTPResponse.Status, _ code: String) -> (HTTPResponse, HTTPBody?) {
        (.init(status: status, headerFields: [.contentType: "application/json"]),
         HTTPBody(#"{"error":"fixture","code":"\#(code)"}"#))
    }
}
#endif
