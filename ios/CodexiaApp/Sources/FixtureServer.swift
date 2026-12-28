#if DEBUG
import CodexiaAPI
#if canImport(CryptoKit)
import CryptoKit
#else
import Crypto
#endif
import Foundation
import HTTPTypes
import OpenAPIRuntime

private typealias Schema = Components.Schemas

/// Answers the operations the screens call, with values built from the generated types.
actor FixtureServer: ClientTransport {
    static let projectID = "11111111-1111-4111-8111-111111111111"
    static let sceneID = "33333333-3333-4333-8333-333333333333"
    private static let secondSceneID = "44444444-4444-4444-8444-444444444444"
    private static let volumeID = "55555555-5555-4555-8555-555555555555"
    private static let chapterID = "66666666-6666-4666-8666-666666666666"
    private static let changeSetID = "77777777-7777-4777-8777-777777777777"
    private static let heroID = "88888888-8888-4888-8888-888888888888"
    private static let placeID = "99999999-9999-4999-8999-999999999999"
    private static let date = Date(timeIntervalSince1970: 1_798_000_000)

    private var documents: [Schema.PersistenceDocument] = []
    private var revisions: [String: [Schema.PersistenceDocumentRevision]] = [:]
    private var changeSet: Schema.PersistenceChangeSetDesktopBody

    init() {
        let scenes: [(String, String, String)] = [
            (Self.sceneID, "灯台の朝", "　夜明けの｜灯台《とうだい》は、まだ薄い霧に包まれていた。\n　澪は窓を開けて、潮の匂いを確かめた。\n"),
            (Self.secondSceneID, "手紙", "原稿のコピー 🌙"),
        ]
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

        switch operationID {
        case "api_version_get":
            return try json(Schema.VersionResponse(
                name: .codexia, version: "fixture", contractVersion: 1, profile: .full, auth: [],
                runtime: .init(), modules: .init()))
        case "projects_list_get":
            return try json(Schema.ProjectPageResponse(projects: [
                .init(id: Self.projectID, title: "霧の港の灯台守", settings: .init(), version: 1,
                      createdAt: Self.date, updatedAt: Self.date),
            ]))
        case "persistence_documents_get":
            return try json(Schema.PersistenceDocumentListResponse(documents: documents))
        case "persistence_document_get":
            guard let document = documents.first(where: { $0.id == documentID }) else { return notFound() }
            let wanted = query["revision"] ?? document.headRevisionId
            guard let revision = revisions[documentID]?.first(where: { $0.id == wanted }) else { return notFound() }
            return try json(Schema.PersistenceDocumentGetResponse(document: document, revision: .init(
                id: revision.id, projectId: revision.projectId, documentId: revision.documentId,
                parentRevisionId: revision.parentRevisionId, markdown: revision.markdown,
                sha256: revision.sha256, authorId: revision.authorId, createdAt: revision.createdAt)))
        case "persistence_document_patch":
            let save = try JSONDecoder().decode(Schema.SaveDocumentRequest.self, from: payload)
            guard let head = revisions[documentID]?.first, head.id == save.baseRevisionId else { return conflict() }
            return try json(commit(documentID, markdown: Self.applying(save.changes, to: head.markdown)))
        case "persistence_document_restore_post":
            let restore = try JSONDecoder().decode(Schema.PersistenceDocumentRestoreRequest.self, from: payload)
            guard let list = revisions[documentID], list.first?.id == restore.baseRevisionId,
                  let source = list.first(where: { $0.id == restore.sourceRevisionId }) else { return conflict() }
            return try json(commit(documentID, markdown: source.markdown))
        case "persistence_document_revisions_get":
            return try json(Schema.DocumentRevisionPageResponse(revisions: (revisions[documentID] ?? []).map {
                .init(id: $0.id, projectId: $0.projectId, documentId: $0.documentId,
                      parentRevisionId: $0.parentRevisionId, preview: String($0.markdown.prefix(80)),
                      sha256: $0.sha256, authorId: $0.authorId, createdAt: $0.createdAt)
            }))
        case "project_search_get":
            let text = query["q"] ?? ""
            return try json(Schema.ProjectSearchBody(query: text, results: documents.compactMap { document in
                guard let markdown = revisions[document.id]?.first?.markdown,
                      markdown.contains(text) || document.title.contains(text) else { return nil }
                return .init(id: document.id, _type: .scene, name: document.title, snippet: String(markdown.prefix(60)))
            }))
        case "project_modules_get":
            return try json([Schema.DesktopModuleResponseItem]())
        case "persistence_review_feed_get":
            let state: Schema.DesktopNativeReviewFeedItem.statePayload = switch changeSet.status {
            case .proposed: .proposed
            case .approved: .approved
            case .applied: .applied
            case .rejected: .rejected
            }
            return try json(Schema.DesktopReviewFeedBody(items: [.init(value2: .init(
                kind: .native_hyphen_change_hyphen_set, id: changeSet.id, projectId: Self.projectID,
                createdAt: Self.date, state: state, approvalModel: .whole_hyphen_change_hyphen_set,
                applicationModel: .transaction, changeSet: changeSet))]))
        case "persistence_changeset_get":
            return try json(Schema.PersistenceChangeSetDesktopResponseBody(changeSet: changeSet))
        case "persistence_changeset_approve_post":
            changeSet.status = .approved
            changeSet.version += 1
            return try json(Schema.PersistenceChangeSetDesktopApprovalBody(changeSet: changeSet))
        case "persistence_changeset_reject_post":
            changeSet.status = .rejected
            changeSet.version += 1
            return try json(Schema.PersistenceChangeSetDesktopApprovalBody(changeSet: changeSet))
        case "persistence_changeset_apply_post":
            changeSet.status = .applied
            changeSet.version += 1
            if let command = changeSet.operations.first?.value4?.command,
               let head = revisions[command.documentId]?.first {
                _ = commit(command.documentId, markdown: Self.applying(command.changes, to: head.markdown))
            }
            return try json(Schema.PersistenceChangeSetDesktopApplicationBody(
                changeSet: changeSet, results: [], replayed: false))
        case "persistence_nodes_get":
            let text = query["q"] ?? ""
            return try json(Schema.DesktopPersistenceNodeListBody(
                nodes: Self.nodes.filter { text.isEmpty || ($0.name ?? "").contains(text) }, projectVersion: 1))
        case "persistence_node_get":
            let id = segment(after: "nodes")
            guard let node = Self.nodes.first(where: { $0.id == id }) else { return notFound() }
            return try json(Schema.PersistenceNodeBody(
                node: node,
                aliases: id == Self.heroID ? [.init(surface: "みお")] : [],
                relations: [.init(sourceId: Self.heroID, targetId: Self.placeID, _type: "暮らしている")]))
        case "persistence_node_evidence_get":
            return try json(Schema.NodeEvidenceListBody(evidence: [.init(quote: "澪は窓を開けて")]))
        default:
            return notFound()
        }
    }

    private static let nodes: [Components.Schemas.KnowledgeNodeBody] = [
        .init(id: heroID, projectId: projectID, _type: "character", name: "澪", status: .confirmed),
        .init(id: placeID, projectId: projectID, _type: "place", name: "灯台", status: .proposed),
    ]

    private func commit(_ documentID: String, markdown: String) -> Components.Schemas.SaveDocumentResponse {
        let index = documents.firstIndex { $0.id == documentID }!
        let revision = Self.revision(documentID, parent: documents[index].headRevisionId, markdown: markdown)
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

    private static func document(_ id: String, parent: String?, kind: String, title: String,
                                 order: String, head: String?) -> Components.Schemas.PersistenceDocument {
        .init(id: id, projectId: projectID, parentId: parent, kind: kind, title: title, orderKey: order,
              headRevisionId: head, version: 1, createdAt: date, updatedAt: date)
    }

    private static func revision(_ documentID: String, parent: String?, markdown: String)
        -> Components.Schemas.PersistenceDocumentRevision {
        .init(id: UUID().uuidString.lowercased(), projectId: projectID, documentId: documentID,
              parentRevisionId: parent, markdown: markdown, sha256: sha256(markdown),
              authorId: "owner", createdAt: date)
    }

    private static func sha256(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private func json(_ value: some Encodable) throws -> (HTTPResponse, HTTPBody?) {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        return (.init(status: .ok, headerFields: [.contentType: "application/json"]),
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
