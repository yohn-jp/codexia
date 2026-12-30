import AuthenticationServices
import CodexiaAPI
import CodexiaAppCore
import CodexiaEditor
import CodexiaTransport
import Foundation
import SwiftUI
import UIKit

/// The signed-in author the app acts for. Production is the native OAuth session.
protocol AuthorSession: Sendable {
    func subject() async throws -> String
    func makeTransport() throws -> APITransport
    func signOut() async throws -> NativeOAuthSession.Revocation
}

extension NativeOAuthSession: AuthorSession {}

@MainActor
final class AccountSession: ObservableObject {
    enum Status: Equatable {
        case checking
        case signedOut
        case signingIn
        case signedIn(subject: String)
        case reauthenticationRequired
        case unavailable(String)

        var isSignedIn: Bool {
            if case .signedIn = self { return true }
            return false
        }
    }

    @Published private(set) var status: Status = .checking
    @Published private(set) var projects: [Components.Schemas.Project] = []
    @Published private(set) var projectLoadMessage: String?
    @Published private(set) var projectNextCursor: String?
    @Published private(set) var isLoadingProjects = false
    @Published private(set) var accountNotice: String?
    @Published private(set) var isOfflineOnly = false
    @Published var pendingProjectID: String?
    private enum Access {
        /// Not read yet, or the read failed. Nothing that changes a work is offered.
        case unknown
        case owner
        case member([CachedProjectPermissions])
    }

    private struct CachedProjectPermissions: Codable, Sendable {
        let projectID: String
        let permissions: [String]
    }

    private struct CachedAuthorization: Codable, Sendable {
        let ownerID: String
        let isOwner: Bool
        let projects: [CachedProjectPermissions]
    }

    @Published private var access = Access.unknown

    private let config: OAuthConfiguration?
    private let oauth: NativeOAuthSession?
    private let session: (any AuthorSession)?
    private let localPersistence: LocalPersistence?
    private let journal: ProtectedDraftJournal?
    private var coordinators: [String: JournalSaveCoordinator] = [:]
    private var lifetime = SessionLifetime()
    private var deepLink = DeepLinkState()
    private let updates = DocumentUpdateQueue()
    private var activeEditorGuard: (id: UUID, protect: @MainActor () async throws -> Void)?

    init() {
#if DEBUG
        if FixtureAPI.isRequested {
            oauth = nil
            config = FixtureAPI.configuration
            session = FixtureAPI.session
            let persistence = FixtureAPI.persistence()
            localPersistence = persistence
            journal = persistence?.journal
            return
        }
#endif
        let values = Bundle.main.infoDictionary ?? [:]
        if let originText = values["CodexiaAPIOrigin"] as? String,
           let origin = URL(string: originText),
           let clientID = values["CodexiaOAuthClientID"] as? String,
           let config = try? OAuthConfiguration(origin: origin, clientID: clientID) {
            self.config = config
            let oauth = NativeOAuthSession(configuration: config)
            self.oauth = oauth
            session = oauth
            let persistence = try? LocalPersistence()
            localPersistence = persistence
            journal = persistence?.journal
        } else {
            config = nil
            oauth = nil
            session = nil
            localPersistence = nil
            journal = nil
            status = .unavailable("このアプリには接続先が設定されていません。")
        }
    }

    var serverOrigin: URL? { config?.origin }

    func restoreSession() async {
        guard let session else { return }
        // A retry shows that it is running.
        status = .checking
        isOfflineOnly = false
        do {
            let subject = try await session.subject()
            authenticated(subject)
            status = .signedIn(subject: subject)
            await loadProjects()
            if !isOfflineOnly { await resolvePendingDeepLink() }
        } catch {
            if isOfflineFailure(error), let localPersistence, let origin = config?.origin.absoluteString,
               let owner = try? await localPersistence.offlineOwner(apiOrigin: origin) {
                authenticated(owner)
                isOfflineOnly = true
                status = .signedIn(subject: owner)
                accountNotice = "オフラインです。以前確認した作者の端末内データを開いています。"
                await loadProjects()
                return
            }
            guard !SessionLifetime.requiresSignIn(after: error) else {
                dropDeepLink()
                status = .signedOut
                return
            }
            // Signing in again would revoke the stored grant; a lost connection only needs a retry.
            status = .unavailable("セッションを確認できませんでした。接続を確認して再試行してください。")
        }
    }

    func signIn() async {
        guard lifetime.activeOperations == 0, !lifetime.isClosing else {
            accountNotice = "処理中のAPI操作が完了してから再認証してください。"
            return
        }
        guard let oauth, let anchor = Self.presentationAnchor() else {
            status = .unavailable("システム認証画面を開けませんでした。")
            return
        }
        let requiresReauthentication: Bool
        if case .reauthenticationRequired = status { requiresReauthentication = true }
        else { requiresReauthentication = false }
        if requiresReauthentication {
            do { try await activeEditorGuard?.protect() }
            catch {
                accountNotice = "再認証前に、最新の入力を端末へ保護できませんでした。"
                return
            }
            guard lifetime.activeOperations == 0 else {
                accountNotice = "保護またはAPI操作が完了してから再認証してください。"
                return
            }
        }
        // A link held from an unfinished restore never carries over to whoever signs in now.
        dropDeepLink()
        status = .signingIn
        access = .unknown
        projects = []
        projectNextCursor = nil
        projectLoadMessage = nil
        var priorSessionNotice: String?
        defer { if let priorSessionNotice { accountNotice = priorSessionNotice } }
        do {
            if requiresReauthentication {
                lifetime.beginClosing()
                priorSessionNotice = revocationNotice(try await oauth.signOut())
                coordinators.removeAll()
                lifetime.end()
                lifetime.endClosing()
            }
            let subject = try await oauth.signIn(presentation: OAuthPresentation(anchor: anchor))
            authenticated(subject)
            if let localPersistence, let origin = config?.origin.absoluteString {
                try? await localPersistence.markAuthenticated(ownerID: subject, apiOrigin: origin)
            }
            isOfflineOnly = false
            status = .signedIn(subject: subject)
            await loadProjects()
            await resolvePendingDeepLink()
        } catch is CancellationError {
            lifetime.endClosing()
            status = .signedOut
        } catch OAuthError.authorizationDenied {
            lifetime.endClosing()
            status = .signedOut
        } catch {
            lifetime.endClosing()
            status = .unavailable("認証を完了できませんでした。接続を確認してもう一度お試しください。")
        }
    }

    /// Logout never deletes a local draft. A caller must run the authoring
    /// coordinator's draft-protection guard before reaching this method.
    func signOut() async {
        guard lifetime.activeOperations == 0, !lifetime.isClosing else {
            accountNotice = "処理中の保護またはAPI操作が終わるまでサインアウトできません。"
            return
        }
        do { try await activeEditorGuard?.protect() }
        catch {
            accountNotice = "サインアウト前に、最新の入力を端末へ保護できませんでした。"
            return
        }
        guard lifetime.activeOperations == 0 else {
            accountNotice = "保護またはAPI操作が終わるまでサインアウトできません。"
            return
        }
        guard let session else { status = .signedOut; return }
        lifetime.beginClosing()
        defer { lifetime.endClosing() }
        dropDeepLink()
        do {
            if let ownerID = lifetime.scope?.ownerID, let origin = config?.origin.absoluteString {
                try await localPersistence?.clearOfflineOwner(ownerID: ownerID, apiOrigin: origin)
            }
            let revocation = try await session.signOut()
            isOfflineOnly = false
            access = .unknown
            projects = []
            projectNextCursor = nil
            projectLoadMessage = nil
            coordinators.removeAll()
            lifetime.end()
            status = .signedOut
            accountNotice = revocationNotice(revocation)
        } catch {
            access = .unknown
            projects = []
            projectNextCursor = nil
            projectLoadMessage = nil
            isOfflineOnly = false
            status = .reauthenticationRequired
            accountNotice = "セッションを安全に終了できませんでした。未送信の下書きは保持されています。"
        }
    }

    private func revocationNotice(_ result: NativeOAuthSession.Revocation) -> String? {
        guard case .unconfirmed = result else { return nil }
        return "以前のセッションの認証情報をサーバー側で失効できたか確認できませんでした。"
    }

    func loadProjects(continuing: Bool = false) async {
        guard status.isSignedIn, let scope = lifetime.scope, !isLoadingProjects else { return }
        let cursor = continuing ? projectNextCursor : nil
        guard !continuing || cursor != nil else { return }
        let localScope = LocalPersistenceScope(authorID: scope.ownerID,
            apiOrigin: config?.origin.absoluteString ?? "", projectID: "@library")
        if !continuing, await hasConfirmedOfflineOwner(),
           let cached = await cached([Components.Schemas.Project].self, scope: localScope,
                                                   kind: .projectList, resourceID: "first-page") {
            projects = cached
        }
        isLoadingProjects = true
        projectLoadMessage = nil
        defer { isLoadingProjects = false }
        func sameSession() -> Bool {
            status.isSignedIn && lifetime.scope == scope
        }
        // Only decides what the screens offer; the server checks every operation again.
        if !continuing {
            let current = try? await read({ try await $0.api_session_get().ok.body.json })
            guard sameSession() else { return }
            if let current {
                if let persistence = localPersistence, let origin = config?.origin.absoluteString {
                    try? await persistence.markAuthenticated(ownerID: scope.ownerID, apiOrigin: origin)
                }
                let saved: CachedAuthorization
                switch current.principal {
                case .ApiSessionOwner:
                    access = .owner
                    saved = CachedAuthorization(ownerID: scope.ownerID, isOwner: true, projects: [])
                case .ApiSessionMember(let member):
                    let projects = member.projects.map { CachedProjectPermissions(projectID: $0.projectId,
                        permissions: $0.permissions.map(\.rawValue)) }
                    access = .member(projects)
                    saved = CachedAuthorization(ownerID: scope.ownerID, isOwner: false, projects: projects)
                }
                if let persistence = localPersistence, let origin = config?.origin.absoluteString,
                   let payload = try? JSONEncoder().encode(saved) {
                    let localScope = LocalPersistenceScope(authorID: scope.ownerID, apiOrigin: origin, projectID: "@authorization")
                    _ = try? await persistence.store(payload, scope: localScope, kind: .authorization,
                        resourceID: "current-session")
                }
            } else if isOfflineOnly, let origin = config?.origin.absoluteString,
                      let saved = await cached(CachedAuthorization.self,
                        scope: LocalPersistenceScope(authorID: scope.ownerID, apiOrigin: origin, projectID: "@authorization"),
                        kind: .authorization, resourceID: "current-session"), saved.ownerID == scope.ownerID {
                access = saved.isOwner ? .owner : .member(saved.projects)
            } else {
                if !isOfflineOnly {
                    projects = []
                    projectNextCursor = nil
                }
                // A known denial does not reuse a previously cached permission snapshot.
                access = .unknown
            }
        }
        if case .unknown = access, sameSession() {
            accountNotice = "権限を確認できないため、閲覧だけできます。作品一覧を再読み込みしてください。"
        }
        do {
            let page = try await read { client in
                guard sameSession() else { throw OAuthError.signInRequired }
                return try await client.projects_list_get(.init(query: .init(limit: 100, cursor: cursor))).ok.body.json
            }
            guard sameSession() else { return }
            // A new read replaces the list only once it has answered.
            let kept = continuing ? projects : []
            var seen = Set(kept.map(\.id))
            projects = kept + page.projects.filter { seen.insert($0.id).inserted }
            projectNextCursor = page.nextCursor
            projectLoadMessage = projects.isEmpty ? "作品はまだありません。" : nil
            if !continuing, let persistence = localPersistence,
               let payload = try? JSONEncoder().encode(page.projects) {
                _ = try? await persistence.store(payload, scope: localScope, kind: .projectList,
                    resourceID: "first-page", searchText: page.projects.map(\.title).joined(separator: "\n"))
            }
        } catch {
            guard sameSession() else { return }
            if SessionLifetime.requiresSignIn(after: error)
                || (APIFailure.unwrap(error) as? APIFailure)?.status == 403 {
                projects = []
                projectNextCursor = nil
            }
            if !continuing, let cached = await cached([Components.Schemas.Project].self, scope: localScope,
                                                       kind: .projectList, resourceID: "first-page"),
               isOfflineOnly, isOfflineFailure(error) {
                projects = cached
                projectNextCursor = nil
                projectLoadMessage = "オフラインです。端末に取得済みの作品一覧を表示しています。"
            } else {
                projectLoadMessage = failureMessage(error)
            }
        }
    }

    func allows(_ permission: String, projectID: String) -> Bool {
        switch access {
        case .unknown: return false
        case .owner: return true
        case .member(let projects):
            return projects.contains { $0.projectID == projectID && $0.permissions.contains(permission) }
        }
    }

    /// One author API call. A rejected request throws `APIFailure`; 401 also ends the signed-in state.
    func read<T: Sendable>(_ operation: (Client) async throws -> T) async throws -> T {
        do {
            return try await withTransport { try await operation($0.strictClient) }
        } catch {
            let cause = APIFailure.unwrap(error)
            if isOfflineFailure(cause), await hasConfirmedOfflineOwner() { isOfflineOnly = true }
            if SessionLifetime.requiresSignIn(after: cause) {
                status = .reauthenticationRequired
                await clearOfflineOwnerForCurrentSession()
            } else if (cause as? APIFailure)?.status == 403 {
                await clearOfflineOwnerForCurrentSession()
            }
            throw cause
        }
    }

    func loadProjectDocuments(projectID: String) async throws -> LoadedProjectDocuments {
        guard let scope = localScope(projectID: projectID) else { throw OAuthError.signInRequired }
        do {
            let documents = try await read { client in
                try await client.persistence_documents_get(.init(
                    path: .init(projectId: projectID), query: .init(limit: 1000)
                )).ok.body.json.documents
            }
            if let persistence = localPersistence, let payload = try? JSONEncoder().encode(documents) {
                let outline = documents.map(\.title).joined(separator: "\n")
                _ = try? await persistence.store(payload, scope: scope, kind: .outline,
                    resourceID: "project-outline", searchTitle: "構成", searchText: outline)
            }
            return LoadedProjectDocuments(documents: documents, isOfflineSnapshot: false)
        } catch {
            guard isOfflineFailure(error), await hasConfirmedOfflineOwner(),
                  let documents = await cached([Components.Schemas.PersistenceDocument].self, scope: scope,
                                                kind: .outline, resourceID: "project-outline") else { throw error }
            isOfflineOnly = true
            return LoadedProjectDocuments(documents: documents, isOfflineSnapshot: true)
        }
    }

    func loadDocument(projectID: String, documentID: String) async throws -> LoadedSceneDocument {
        guard let scope = localScope(projectID: projectID) else { throw OAuthError.signInRequired }
        do {
            let output = try await withTransport { transport in
                try await transport.client.persistence_document_get(.init(
                    path: .init(projectId: projectID, documentId: documentID)
                ))
            }
        switch output {
        case .ok(let response):
            let payload = try response.body.json
            let document = payload.document
            guard document.id == documentID, document.projectId == projectID,
                  document.kind == "scene", let revision = payload.revision,
                  document.headRevisionId == revision.id,
                  revision.projectId == projectID, revision.documentId == documentID,
                  !revision.id.isEmpty else { throw ProductAPIError.unexpectedResponse }
            let loaded = LoadedSceneDocument(id: document.id, title: document.title, text: revision.markdown,
                revisionID: revision.id, isOfflineSnapshot: false)
            if let persistence = localPersistence, let payload = try? JSONEncoder().encode(loaded) {
                _ = try? await persistence.store(payload, scope: scope, kind: .document,
                    resourceID: documentID, serverRevisionID: revision.id,
                    searchTitle: document.title, searchText: revision.markdown)
            }
            return loaded
        case .unauthorized:
            status = .reauthenticationRequired
            await clearOfflineOwnerForCurrentSession()
            throw OAuthError.signInRequired
        case .notFound:
            try? await localPersistence?.removeSnapshots(scope: scope)
            throw ProductAPIError.documentNotFound
        default: throw ProductAPIError.unexpectedResponse
        }
        } catch {
            if SessionLifetime.requiresSignIn(after: error)
                || (APIFailure.unwrap(error) as? APIFailure)?.status == 403 {
                await clearOfflineOwnerForCurrentSession()
                throw error
            }
            guard isOfflineFailure(error), await hasConfirmedOfflineOwner() else { throw error }
            isOfflineOnly = true
            guard let snapshot = await localSnapshot(scope: scope, kind: .document, resourceID: documentID),
                  let cachedDocument = try? JSONDecoder().decode(LoadedSceneDocument.self, from: snapshot.payload),
                  cachedDocument.id == documentID, cachedDocument.revisionID == snapshot.serverRevisionID else { throw error }
            return LoadedSceneDocument(id: cachedDocument.id, title: cachedDocument.title, text: cachedDocument.text,
                revisionID: cachedDocument.revisionID, isOfflineSnapshot: true)
        }
    }

    func cachedKnowledge(projectID: String) async throws -> [Components.Schemas.KnowledgeNodeBody]? {
        guard let scope = localScope(projectID: projectID),
              let snapshot = await localSnapshot(scope: scope, kind: .knowledge, resourceID: "first-page") else { return nil }
        return try JSONDecoder().decode([Components.Schemas.KnowledgeNodeBody].self, from: snapshot.payload)
    }

    func loadKnowledge(projectID: String, query: String?, cursor: String?) async throws -> LoadedKnowledgePage {
        do {
            let page = try await read { client in
                try await client.persistence_nodes_get(.init(
                    path: .init(projectId: projectID), query: .init(q: query, limit: 50, cursor: cursor)
                )).ok.body.json
            }
            if query == nil, cursor == nil { await cacheKnowledge(page.nodes, projectID: projectID) }
            return LoadedKnowledgePage(nodes: page.nodes, nextCursor: page.nextCursor, isOfflineSnapshot: false)
        } catch {
            guard cursor == nil, isOfflineFailure(error), await hasConfirmedOfflineOwner(),
                  let nodes = try await cachedKnowledge(projectID: projectID) else { throw error }
            isOfflineOnly = true
            let matchingQuery = query?.trimmingCharacters(in: .whitespacesAndNewlines)
            let matches: [Components.Schemas.KnowledgeNodeBody]
            if let matchingQuery, !matchingQuery.isEmpty {
                matches = nodes.filter { node in
                    [node.name, node._type, node.status?.rawValue]
                        .compactMap { $0 }
                        .contains { $0.localizedStandardContains(matchingQuery) }
                }
            } else {
                matches = nodes
            }
            return LoadedKnowledgePage(nodes: matches, nextCursor: nil, isOfflineSnapshot: true)
        }
    }

    func cacheKnowledge(_ nodes: [Components.Schemas.KnowledgeNodeBody], projectID: String) async {
        guard let scope = localScope(projectID: projectID), let persistence = localPersistence,
              let payload = try? JSONEncoder().encode(nodes) else { return }
        let searchable = nodes.map { "\($0.name ?? "") \($0._type) \($0.status?.rawValue ?? "")" }.joined(separator: "\n")
        _ = try? await persistence.store(payload, scope: scope, kind: .knowledge,
            resourceID: "first-page", searchTitle: "知識", searchText: searchable)
    }

    func searchProject(projectID: String, query: String) async throws -> [ProjectSearchItem] {
        do {
            let body = try await read { client in
                try await client.project_search_get(.init(
                    path: .init(projectId: projectID), query: .init(q: query, limit: 50)
                )).ok.body.json
            }
            return (body.results ?? []).map { result in
                ProjectSearchItem(id: result.id ?? UUID().uuidString, name: result.name ?? "名称なし",
                    snippet: result.snippet, isScene: result._type == .scene)
            }
        } catch {
            guard isOfflineOnly, isOfflineFailure(error), let scope = localScope(projectID: projectID),
                  let localPersistence else { throw error }
            var results: [ProjectSearchItem] = []
            for hit in try await localPersistence.search(scope: scope, query: query) where hit.kind == .document {
                results.append(ProjectSearchItem(id: hit.resourceID, name: hit.searchTitle,
                    snippet: hit.excerpt, isScene: true))
            }
            if let outline = await cached([Components.Schemas.PersistenceDocument].self, scope: scope,
                                           kind: .outline, resourceID: "project-outline") {
                let existing = Set(results.map(\.id))
                results += outline.filter { $0.kind == "scene" && $0.title.localizedStandardContains(query) && !existing.contains($0.id) }
                    .map { ProjectSearchItem(id: $0.id, name: $0.title, snippet: nil, isScene: true) }
            }
            return Array(results.prefix(50))
        }
    }

    /// Reads the whole registered readings of one work. A failure leaves completion on the ruby alone.
    func loadReadingDictionary(_ prepared: PreparedProjectSession) async -> ReadingDictionary {
        do {
            return try await withPreparedCoordinator(prepared) { _ in
                try await withTransport { transport -> ReadingDictionary in
                    let projectID = prepared.projectID
                    let modules = try await transport.strictClient.project_modules_get(.init(path: .init(projectId: projectID))).ok.body.json
                    guard let enabled = ReadingDictionary.isSearchEnabled(modules: try JSONEncoder().encode(modules))
                    else { return ReadingDictionary.unavailable }
                    guard enabled else { return .disabled }
                    let response = try await transport.strictClient.project_action_post(.init(
                        path: .init(projectId: projectID, actionId: "search.readings.list"),
                        body: .json(.init(additionalProperties: ["input": try .init(unvalidatedValue: [String: (any Sendable)?]())]))
                    )).ok.body.json
                    let result = ReadingDictionary.decode(
                        actionResult: try JSONEncoder().encode(response), projectID: projectID)
                    if !result.isUnavailable, let persistence = localPersistence,
                       let payload = try? JSONEncoder().encode(result.entries) {
                        _ = try? await persistence.store(payload,
                            scope: LocalPersistenceScope(authorID: prepared.scope.ownerID,
                                apiOrigin: prepared.apiOrigin.absoluteString, projectID: projectID),
                            kind: .dictionary, resourceID: "readings", searchTitle: "作品辞書",
                            searchText: result.entries.map { "\($0.surface) \($0.readings.joined(separator: " "))" }.joined(separator: "\n"))
                    }
                    return result
                }
            }
        } catch {
            if SessionLifetime.requiresSignIn(after: error)
                || (APIFailure.unwrap(error) as? APIFailure)?.status == 403 {
                await clearOfflineOwnerForCurrentSession()
            }
            guard isOfflineFailure(error), await hasConfirmedOfflineOwner() else { return .unavailable }
            isOfflineOnly = true
            guard
                  let snapshot = await localSnapshot(scope: LocalPersistenceScope(authorID: prepared.scope.ownerID,
                    apiOrigin: prepared.apiOrigin.absoluteString, projectID: prepared.projectID),
                    kind: .dictionary, resourceID: "readings"),
                  let entries = try? JSONDecoder().decode([RegisteredReading].self, from: snapshot.payload) else { return .unavailable }
            return ReadingDictionary(entries: entries)
        }
    }

    func prepareCoordinator(projectID: String) async throws -> PreparedProjectSession {
        try await withCoordinator(projectID: projectID) { coordinator in
            guard let scope = lifetime.scope, let config else { throw OAuthError.signInRequired }
            return PreparedProjectSession(
                projectID: projectID,
                scope: scope,
                apiOrigin: config.origin,
                coordinator: coordinator
            )
        }
    }

    func protect(_ prepared: PreparedProjectSession, snapshot: EditorState.Snapshot, baseRevisionID: String, baseText: String) async throws -> DraftRecord {
        try await withPreparedCoordinator(prepared) { coordinator in
            try await coordinator.protect(snapshot: snapshot, baseRevisionID: baseRevisionID, baseText: baseText)
        }
    }

    func records(_ prepared: PreparedProjectSession, documentID: String, includeLocalBaseline: Bool = false) async throws -> [DraftRecord] {
        try await withPreparedCoordinator(prepared) { coordinator in
            try await coordinator.records(documentID: documentID, includeLocalBaseline: includeLocalBaseline)
        }
    }

    func save(_ prepared: PreparedProjectSession, documentID: String) async -> SaveDisposition {
        await tracked(prepared, documentID: documentID) { await $0.save(documentID: documentID) }
    }

    func reconcile(_ prepared: PreparedProjectSession, documentID: String) async -> SaveDisposition {
        await tracked(prepared, documentID: documentID) { await $0.reconcile(documentID: documentID) }
    }

    /// Restores through the persistent journal, so an unknown result is reconciled with the same key.
    /// The whole restore is in flight from its first step: opening the manuscript waits for it.
    func restore(projectID: String, documentID: String, sourceRevisionID: String,
                 sourceText: String) async throws -> SaveDisposition {
        guard let session = lifetime.scope else { throw OAuthError.signInRequired }
        return try await tracked(session: session, projectID: projectID, documentID: documentID) {
            let prepared = try await self.prepareCoordinator(projectID: projectID)
            guard prepared.scope == session else { throw OAuthError.signInRequired }
            let head = try await self.loadDocument(projectID: projectID, documentID: documentID)
            return try await self.withPreparedCoordinator(prepared) { coordinator in
                try await coordinator.restore(documentID: documentID, sourceRevisionID: sourceRevisionID,
                    sourceText: sourceText, currentRevisionID: head.revisionID, currentText: head.text)
            }
        }.get()
    }

    /// Settles a restore whose result is unknown before its manuscript is edited again.
    /// Returns false while the result stays unknown.
    func settlePendingRestore(_ prepared: PreparedProjectSession, documentID: String) async throws -> Bool {
        func pending() async throws -> Bool {
            try await records(prepared, documentID: documentID).contains { $0.restoreSourceRevisionID != nil }
        }
        guard try await pending() else { return true }
        _ = await reconcile(prepared, documentID: documentID)
        return try await !pending()
    }

    /// Opening a manuscript waits for its save in flight. Otherwise the new editor would restore
    /// the old base revision and could no longer protect later input once the receipt arrives.
    func waitForSave(projectID: String, documentID: String) async throws {
        guard let session = lifetime.scope else { throw OAuthError.signInRequired }
        try await updates.wait(for: DocumentScope(session: session, projectID: projectID, documentID: documentID),
                               isCurrent: { self.lifetime.scope == session })
    }

    private func tracked(
        _ prepared: PreparedProjectSession, documentID: String,
        _ operation: @escaping @Sendable (JournalSaveCoordinator) async -> SaveDisposition
    ) async -> SaveDisposition {
        let result = await tracked(session: prepared.scope, projectID: prepared.projectID, documentID: documentID) {
            try await self.withPreparedCoordinator(prepared) { await operation($0) }
        }
        return (try? result.get()) ?? .atRisk
    }

    /// Queues one update of a manuscript. It runs only for the session that asked for it.
    private func tracked(
        session: SessionScope, projectID: String, documentID: String,
        _ operation: @escaping @MainActor () async throws -> SaveDisposition
    ) async -> Result<SaveDisposition, any Error> {
        await updates.run(
            DocumentScope(session: session, projectID: projectID, documentID: documentID),
            isCurrent: { self.lifetime.scope == session },
            operation: operation)
    }

    func conflictHead(_ prepared: PreparedProjectSession, documentID: String) async throws -> LoadedSceneDocument {
        try await withPreparedCoordinator(prepared) { _ in
            try await loadDocument(projectID: prepared.projectID, documentID: documentID)
        }
    }

    func resolveConflict(_ prepared: PreparedProjectSession, operationID: String, snapshot: EditorState.Snapshot,
                         head: LoadedSceneDocument) async throws {
        try await withPreparedCoordinator(prepared) { coordinator in
            _ = try await coordinator.resolveConflict(documentID: head.id, expectedOperationID: operationID,
                snapshot: snapshot, currentRevisionID: head.revisionID, currentText: head.text)
        }
    }

    private func withTransport<T>(_ operation: (APITransport) async throws -> T) async throws -> T {
        guard let session, let config, lifetime.beginOperation() else { throw OAuthError.sessionBusy }
        defer { endSessionOperation() }
        do {
            let subject = try await session.subject()
            authenticated(subject)
            let transport = try session.makeTransport()
            guard transport.origin == config.origin else { throw APITransportError.invalidOrigin }
            let result = try await operation(transport)
            isOfflineOnly = false
            return result
        } catch OAuthError.signInRequired {
            status = .reauthenticationRequired
            await clearOfflineOwnerForCurrentSession()
            throw OAuthError.signInRequired
        }
    }

    private func localScope(projectID: String) -> LocalPersistenceScope? {
        guard let ownerID = lifetime.scope?.ownerID, let origin = config?.origin.absoluteString else { return nil }
        return LocalPersistenceScope(authorID: ownerID, apiOrigin: origin, projectID: projectID)
    }

    private func clearOfflineOwnerForCurrentSession() async {
        isOfflineOnly = false
        guard let ownerID = lifetime.scope?.ownerID, let origin = config?.origin.absoluteString else { return }
        guard let localPersistence else { return }
        try? await localPersistence.clearOfflineOwner(ownerID: ownerID, apiOrigin: origin)
        let scope = LocalPersistenceScope(authorID: ownerID, apiOrigin: origin, projectID: "@authorization")
        try? await localPersistence.removeSnapshots(scope: scope, kind: .authorization)
    }

    private func hasConfirmedOfflineOwner() async -> Bool {
        guard let ownerID = lifetime.scope?.ownerID, let origin = config?.origin.absoluteString,
              let localPersistence,
              (try? await localPersistence.offlineOwner(apiOrigin: origin)) == ownerID else { return false }
        return true
    }

    private func localSnapshot(scope: LocalPersistenceScope, kind: LocalResourceKind,
                               resourceID: String) async -> LocalResourceSnapshot? {
        guard let localPersistence else { return nil }
        return try? await localPersistence.snapshot(scope: scope, kind: kind, resourceID: resourceID)
    }

    private func cached<Value: Decodable>(_ type: Value.Type, scope: LocalPersistenceScope,
                                          kind: LocalResourceKind, resourceID: String) async -> Value? {
        guard let snapshot = await localSnapshot(scope: scope, kind: kind, resourceID: resourceID) else { return nil }
        return try? JSONDecoder().decode(type, from: snapshot.payload)
    }

    private func isOfflineFailure(_ error: any Error) -> Bool {
        let cause = APIFailure.unwrap(error)
        if let failure = cause as? APIFailure { return failure.status >= 500 || failure.status == 429 }
        if let urlError = cause as? URLError {
            return urlError.code != .cancelled && urlError.code != .userAuthenticationRequired
        }
        return false
    }

    private func withCoordinator<T>(projectID: String, operation: (JournalSaveCoordinator) async throws -> T) async throws -> T {
        guard let session, let config, let journal, lifetime.beginOperation() else { throw OAuthError.sessionBusy }
        defer { endSessionOperation() }
        let subject: String
        if isOfflineOnly, let ownerID = lifetime.scope?.ownerID {
            subject = ownerID
        } else {
            do {
                subject = try await session.subject()
            } catch {
                guard isOfflineFailure(error), let ownerID = lifetime.scope?.ownerID,
                      let origin = config.origin.absoluteString,
                      (try? await localPersistence?.offlineOwner(apiOrigin: origin)) == ownerID else {
                    if SessionLifetime.requiresSignIn(after: error) {
                        status = .reauthenticationRequired
                        await clearOfflineOwnerForCurrentSession()
                    }
                    throw error
                }
                isOfflineOnly = true
                subject = ownerID
            }
        }
        let transport = try session.makeTransport()
        guard transport.origin == config.origin else { throw APITransportError.invalidOrigin }
        let key = "\(subject)|\(transport.origin.absoluteString)|\(projectID)"
        let coordinator: JournalSaveCoordinator
        if let existing = coordinators[key] {
            coordinator = existing
        } else {
            coordinator = try JournalSaveCoordinator(
                authorID: subject,
                apiOrigin: transport.origin,
                projectID: projectID,
                clientID: config.clientID,
                journal: journal,
                api: transport.client
            )
            coordinators[key] = coordinator
        }
        return try await operation(coordinator)
    }

    private func withPreparedCoordinator<T>(_ prepared: PreparedProjectSession, operation: (JournalSaveCoordinator) async throws -> T) async throws -> T {
        guard let config,
              prepared.scope == lifetime.scope,
              prepared.apiOrigin == config.origin,
              lifetime.beginOperation() else {
            throw OAuthError.signInRequired
        }
        defer { endSessionOperation() }
        return try await operation(prepared.coordinator)
    }

    private func authenticated(_ subject: String) {
        // A link held for one account is never followed by another.
        if lifetime.authenticate(subject) {
            dropDeepLink()
            access = .unknown
        }
    }

    private func endSessionOperation() {
        guard lifetime.endOperation() else { return }
        let effect = deepLink.handle(.operationsSettled, session: deepLinkSession)
        guard effect != .nothing else { return }
        Task { await follow(effect) }
    }

    func receive(_ url: URL) {
        // OAuth callback handling belongs exclusively to ASWebAuthenticationSession.
        // App links are accepted only for a project UUID and never carry identity.
        guard let link = NativeDeepLink(url: url) else { return }
        let effect = deepLink.handle(.received(projectID: link.projectID), session: deepLinkSession)
        guard effect != .nothing else { return }
        Task { await follow(effect) }
    }

    func resolvePendingDeepLink() async {
        await follow(deepLink.handle(.evaluate, session: deepLinkSession))
    }

    private var deepLinkSession: DeepLinkState.Session {
        // A link belongs to the current session. `.checking` is the launch that restores it.
        if lifetime.isClosing { return .closed }
        if status == .checking { return .restoring }
        guard status.isSignedIn, let scope = lifetime.scope else { return .closed }
        return .active(scope)
    }

    private func follow(_ effect: DeepLinkState.Effect) async {
        switch effect {
        case .nothing:
            return
        case .protect(let requestID):
            let protection: DeepLinkState.Protection
            do {
                try await activeEditorGuard?.protect()
                protection = .protected
            } catch ProductAPIError.compositionInProgress {
                protection = .composing
            } catch {
                protection = .failed
            }
            await follow(deepLink.handle(
                .protectionFinished(requestID: requestID, protection, busy: lifetime.activeOperations > 0),
                session: deepLinkSession))
        case .hold(.busy):
            accountNotice = "保護または保存の処理が終わり次第、作品を切り替えます。"
        case .hold(.composing):
            accountNotice = "入力中の変換を確定すると、作品を切り替えます。"
        case .hold(.protectionFailed):
            accountNotice = "画面を切り替える前に、最新の入力を端末へ保護できませんでした。リンクをもう一度開いてください。"
        case .navigate(let projectID):
            accountNotice = nil
            pendingProjectID = projectID
        }
    }

    private func dropDeepLink() {
        _ = deepLink.handle(.discard, session: deepLinkSession)
        pendingProjectID = nil
    }

    func registerActiveEditorGuard(_ protect: @escaping @MainActor () async throws -> Void) -> UUID {
        let id = UUID()
        activeEditorGuard = (id, protect)
        return id
    }

    func unregisterActiveEditorGuard(_ id: UUID) {
        guard activeEditorGuard?.id == id else { return }
        activeEditorGuard = nil
    }

    func requireReauthentication() { status = .reauthenticationRequired }

    func dismissNotice() { accountNotice = nil }

    func signOutAfterProtectingEditor() async {
        do { try await activeEditorGuard?.protect() }
        catch {
            accountNotice = "サインアウト前に、最新の入力を端末へ保護できませんでした。"
            return
        }
        guard lifetime.activeOperations == 0 else {
            accountNotice = "保護または保存の処理が終わるまでサインアウトできません。"
            return
        }
        await signOut()
    }

    private static func presentationAnchor() -> ASPresentationAnchor? {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first(where: \.isKeyWindow)
    }
}

enum ProductAPIError: Error {
    case unexpectedResponse, documentNotFound, compositionInProgress, editorUnavailable
}

struct LoadedSceneDocument: Codable, Sendable, Hashable, Identifiable {
    let id: String
    let title: String
    let text: String
    let revisionID: String
    let isOfflineSnapshot: Bool
}

struct LoadedProjectDocuments: Sendable {
    let documents: [Components.Schemas.PersistenceDocument]
    let isOfflineSnapshot: Bool
}

struct LoadedKnowledgePage: Sendable {
    let nodes: [Components.Schemas.KnowledgeNodeBody]
    let nextCursor: String?
    let isOfflineSnapshot: Bool
}

struct ProjectSearchItem: Identifiable, Sendable {
    let id: String
    let name: String
    let snippet: String?
    let isScene: Bool
}

struct PreparedProjectSession: Sendable {
    let projectID: String
    /// The sign-in that prepared it; combine with a document ID into a `DocumentScope`.
    let scope: SessionScope
    let apiOrigin: URL
    let coordinator: JournalSaveCoordinator
}

struct LoadedEditorRoute {
    let document: LoadedSceneDocument
    let prepared: PreparedProjectSession
}

struct NativeDeepLink: Equatable {
    let projectID: String

    init?(url: URL) {
        guard url.scheme == "codexia", url.host == "project",
              let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.user == nil, parts.password == nil, parts.port == nil,
              parts.query == nil, parts.fragment == nil,
              let id = URL(string: url.absoluteString)?.pathComponents.last,
              id == id.lowercased(), UUID(uuidString: id) != nil,
              parts.percentEncodedPath == "/\(id)" else { return nil }
        projectID = id
    }
}
