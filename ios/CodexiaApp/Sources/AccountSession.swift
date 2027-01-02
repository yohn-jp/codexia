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
    @Published private(set) var projectLoadFailed = false
    /// The list came from this device because the server could not be reached.
    @Published private(set) var projectsAreOfflineSnapshot = false
    /// The failed read was the next page, so a retry continues instead of replacing the list.
    private var projectLoadFailedContinuing = false
    @Published private(set) var projectNextCursor: String?
    @Published private(set) var isLoadingProjects = false
    @Published private(set) var accountNotice: String?
    @Published private(set) var isOfflineOnly = false
    @Published private(set) var projectEventGeneration = 0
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
    private var projectEventsTask: Task<Void, Never>?
    private var projectEventsScope: SessionScope?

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

    /// The sign-in a response must still belong to before it is shown.
    var sessionScope: SessionScope? { status.isSignedIn ? lifetime.scope : nil }

    /// Reports job changes until the stream ends. It holds no session operation, so it never delays signing out.
    func followJobEvents(
        opened: @escaping @MainActor @Sendable () -> Void,
        changed: @escaping @MainActor @Sendable () -> Void
    ) async throws {
        guard let session, let config, sessionScope != nil else { throw OAuthError.signInRequired }
        let transport = try session.makeTransport()
        guard transport.origin == config.origin else { throw APITransportError.invalidOrigin }
        try await transport.consumeJobEvents(opened: { await opened() }) { event in
            if event.data != nil { await changed() }
            return true
        }
    }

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
                cancelProjectEventStream()
                status = .signedIn(subject: owner)
                accountNotice = "オフラインです。以前確認した作者の端末内データを開いています。"
                await loadProjects()
                return
            }
            let cause = APIFailure.unwrap(error)
            let denied = SessionLifetime.requiresSignIn(after: cause)
                || (cause as? APIFailure)?.status == 403
            if denied {
                await clearOfflineOwnerForCurrentSession()
                access = .unknown
                projects = []
                projectNextCursor = nil
                projectLoadMessage = nil
            }
            guard !SessionLifetime.requiresSignIn(after: cause) else {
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
        cancelProjectEventStream()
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
        isLoadingProjects = true
        projectLoadFailed = false
        projectLoadMessage = nil
        projectsAreOfflineSnapshot = false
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
            projectLoadFailed = false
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
                projects = cached.filter { allows("read", projectID: $0.id) }
                projectNextCursor = nil
                projectLoadMessage = "オフラインです。端末に取得済みの作品一覧を表示しています。"
                projectsAreOfflineSnapshot = true
                projectLoadFailed = false
            } else {
                projectLoadMessage = failureMessage(error)
                projectLoadFailed = true
                projectLoadFailedContinuing = continuing && projectNextCursor != nil
            }
        }
    }

    func retryProjectLoad() async {
        await loadProjects(continuing: projectLoadFailedContinuing)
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
            if isOfflineFailure(cause), await hasConfirmedOfflineOwner() {
                isOfflineOnly = true
                cancelProjectEventStream()
            }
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
            let loaded = try await read { client in
                guard let project = try await client.project_get(.init(path: .init(projectId: projectID))).ok.body.json.project,
                      project.id == projectID, project.version > 0 else { throw ProductAPIError.unexpectedResponse }
                let page = try await client.persistence_documents_get(.init(
                    path: .init(projectId: projectID),
                    query: .init(projectVersion: project.version, limit: 1000)
                )).ok.body.json
                guard page.projectVersion == project.version else { throw ProductAPIError.staleProjectVersion }
                return (page.documents, Int64(page.projectVersion))
            }
            guard localScope(projectID: projectID) == scope else { throw OAuthError.signInRequired }
            if let persistence = localPersistence, let payload = try? JSONEncoder().encode(loaded.0) {
                let outline = loaded.0.map(\.title).joined(separator: "\n")
                try? await persistence.storePage(scope: scope, kind: .outline, projectVersion: loaded.1,
                    resources: [("project-outline", payload, "構成", outline)], complete: loaded.0.count < 1000)
            }
            return LoadedProjectDocuments(documents: loaded.0, projectVersion: loaded.1, isOfflineSnapshot: false)
        } catch {
            guard isOfflineFailure(error), await canReadCachedProject(projectID),
                  let snapshot = await localSnapshot(scope: scope, kind: .outline, resourceID: "project-outline"),
                  let version = snapshot.serverProjectVersion,
                  (try? await localPersistence?.latestProjectVersion(scope: scope)) == version,
                  let documents = try? JSONDecoder().decode([Components.Schemas.PersistenceDocument].self, from: snapshot.payload),
                  await canReadCachedProject(projectID, expectedScope: scope, projectVersion: version) else { throw error }
            isOfflineOnly = true
            return LoadedProjectDocuments(documents: documents, projectVersion: version, isOfflineSnapshot: true)
        }
    }

    func loadDocument(projectID: String, documentID: String,
                      expectedProjectVersion: Int64? = nil) async throws -> LoadedSceneDocument {
        guard let scope = localScope(projectID: projectID) else { throw OAuthError.signInRequired }
        do {
            let projectVersion = try await currentProjectVersion(projectID: projectID)
            guard expectedProjectVersion == nil || expectedProjectVersion == projectVersion else {
                throw ProductAPIError.staleProjectVersion
            }
            guard let wireVersion = Int32(exactly: projectVersion) else { throw ProductAPIError.unexpectedResponse }
            let output = try await withTransport { transport in
                try await transport.client.persistence_document_get(.init(
                    path: .init(projectId: projectID, documentId: documentID),
                    query: .init(projectVersion: wireVersion)
                ))
            }
        switch output {
        case .ok(let response):
            let payload = try response.body.json
            let document = payload.document
            guard document.id == documentID, document.projectId == projectID,
                  document.kind == "scene", let revision = payload.revision,
                  Int64(payload.projectVersion) == projectVersion,
                  document.headRevisionId == revision.id,
                  revision.projectId == projectID, revision.documentId == documentID,
                  !revision.id.isEmpty else { throw ProductAPIError.unexpectedResponse }
            guard localScope(projectID: projectID) == scope else { throw OAuthError.signInRequired }
            let loaded = LoadedSceneDocument(id: document.id, title: document.title, text: revision.markdown,
                revisionID: revision.id, projectVersion: projectVersion, isOfflineSnapshot: false)
            if let persistence = localPersistence, let encoded = try? JSONEncoder().encode(payload) {
                _ = try? await persistence.store(encoded, scope: scope, kind: .document,
                    resourceID: documentID, serverRevisionID: revision.id,
                    serverProjectVersion: projectVersion,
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
        case .undocumented(statusCode: 403, _):
            await clearOfflineOwnerForCurrentSession()
            throw ProductAPIError.permissionDenied
        default: throw ProductAPIError.unexpectedResponse
        }
        } catch {
            if SessionLifetime.requiresSignIn(after: error)
                || (APIFailure.unwrap(error) as? APIFailure)?.status == 403 {
                await clearOfflineOwnerForCurrentSession()
                throw error
            }
            guard isOfflineFailure(error), await canReadCachedProject(projectID) else { throw error }
            isOfflineOnly = true
            cancelProjectEventStream()
            guard let snapshot = await localSnapshot(scope: scope, kind: .document, resourceID: documentID),
                  let version = snapshot.serverProjectVersion,
                  expectedProjectVersion == nil || expectedProjectVersion == version,
                  (try? await localPersistence?.latestProjectVersion(scope: scope)) == version,
                  let cachedDocument = try? JSONDecoder().decode(Components.Schemas.PersistenceDocumentGetResponse.self, from: snapshot.payload),
                  Int64(cachedDocument.projectVersion) == version,
                  let revision = cachedDocument.revision,
                  cachedDocument.document.id == documentID, revision.id == snapshot.serverRevisionID,
                  await canReadCachedProject(projectID, expectedScope: scope, projectVersion: version) else { throw error }
            return LoadedSceneDocument(id: cachedDocument.document.id, title: cachedDocument.document.title,
                text: revision.markdown, revisionID: revision.id, projectVersion: version, isOfflineSnapshot: true)
        }
    }

    private func currentProjectVersion(projectID: String) async throws -> Int64 {
        let body = try await read { client in
            try await client.project_get(.init(path: .init(projectId: projectID))).ok.body.json
        }
        guard let project = body.project, project.id == projectID, project.version > 0 else {
            throw ProductAPIError.unexpectedResponse
        }
        return Int64(project.version)
    }

    func loadKnowledge(projectID: String, query: String?, cursor: String?,
                       projectVersion: Int64? = nil) async throws -> LoadedKnowledgePage {
        guard let scope = localScope(projectID: projectID) else { throw OAuthError.signInRequired }
        do {
            let page = try await read { client in
                if let projectVersion {
                    guard let wireVersion = Int32(exactly: projectVersion) else { throw ProductAPIError.staleProjectVersion }
                    return try await client.persistence_nodes_get(.init(
                        path: .init(projectId: projectID),
                        query: .init(q: query, limit: 50, cursor: cursor, projectVersion: wireVersion)
                    )).ok.body.json
                } else {
                    return try await client.persistence_nodes_get(.init(
                        path: .init(projectId: projectID), query: .init(q: query, limit: 50, cursor: cursor)
                    )).ok.body.json
                }
            }
            guard localScope(projectID: projectID) == scope else { throw OAuthError.signInRequired }
            let responseVersion = Int64(page.projectVersion)
            guard projectVersion == nil || projectVersion == responseVersion else { throw ProductAPIError.staleProjectVersion }
            if query == nil {
                await cacheKnowledge(page.nodes, scope: scope, projectVersion: responseVersion,
                    cursor: cursor, nextCursor: page.nextCursor)
            }
            guard localScope(projectID: projectID) == scope, allows("read", projectID: projectID) else {
                throw OAuthError.signInRequired
            }
            return LoadedKnowledgePage(nodes: page.nodes, nextCursor: page.nextCursor,
                projectVersion: responseVersion, coverageComplete: page.nextCursor == nil && query == nil,
                knowledgeAvailable: true,
                isOfflineSnapshot: false)
        } catch {
            guard cursor == nil, isOfflineFailure(error), await canReadCachedProject(projectID, expectedScope: scope),
                  let localPersistence else { throw error }
            isOfflineOnly = true
            let coverage = try await localPersistence.coverage(scope: scope)
            guard let coverage else {
                guard await canReadCachedProject(projectID, expectedScope: scope) else { throw OAuthError.signInRequired }
                return LoadedKnowledgePage(nodes: [], nextCursor: nil, projectVersion: projectVersion ?? 0,
                    coverageComplete: false, knowledgeAvailable: false, isOfflineSnapshot: true)
            }
            guard projectVersion == nil || projectVersion == coverage.projectVersion else {
                throw ProductAPIError.staleProjectVersion
            }
            let selectedQuery = query?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let snapshots: [LocalResourceSnapshot]
            if selectedQuery.isEmpty {
                snapshots = try await localPersistence.snapshots(scope: scope, kind: .knowledge)
            } else {
                let hits = try await localPersistence.search(scope: scope, query: selectedQuery)
                    .filter { $0.kind == .knowledge && $0.serverProjectVersion == coverage.projectVersion }
                snapshots = try await withThrowingTaskGroup(of: LocalResourceSnapshot?.self) { group in
                    for hit in hits {
                        group.addTask { try await localPersistence.snapshot(scope: scope, kind: .knowledge, resourceID: hit.resourceID) }
                    }
                    var found: [LocalResourceSnapshot] = []
                    for try await snapshot in group where snapshot?.serverProjectVersion == coverage.projectVersion {
                        if let snapshot { found.append(snapshot) }
                    }
                    return found
                }
            }
            guard await canReadCachedProject(projectID, expectedScope: scope, projectVersion: coverage.projectVersion) else {
                throw ProductAPIError.staleProjectVersion
            }
            let nodes = snapshots.filter { $0.serverProjectVersion == coverage.projectVersion }.compactMap { try? JSONDecoder().decode(Components.Schemas.KnowledgeNodeBody.self, from: $0.payload) }
                .sorted { ($0.name ?? "") < ($1.name ?? "") }
            return LoadedKnowledgePage(nodes: nodes, nextCursor: nil, projectVersion: coverage.projectVersion,
                coverageComplete: coverage.knowledgeComplete, knowledgeAvailable: coverage.knowledgeAvailable,
                isOfflineSnapshot: true)
        }
    }

    private func cacheKnowledge(_ nodes: [Components.Schemas.KnowledgeNodeBody], scope: LocalPersistenceScope,
                                projectVersion: Int64, cursor: String?, nextCursor: String?) async {
        guard localScope(projectID: scope.projectID) == scope, let persistence = localPersistence else { return }
        var resources: [(resourceID: String, payload: Data, searchTitle: String, searchText: String)] = []
        for node in nodes {
            guard let id = node.id, let payload = try? JSONEncoder().encode(node) else { return }
            let encoded = String(data: payload, encoding: .utf8) ?? ""
            resources.append((id, payload, node.name ?? "",
                [node.name, node._type, node.status?.rawValue, encoded].compactMap { $0 }.joined(separator: " ")))
        }
        try? await persistence.storePage(scope: scope, kind: .knowledge, projectVersion: projectVersion,
            resources: resources, complete: nextCursor == nil, cursor: cursor, nextCursor: nextCursor)
    }

    func searchProject(projectID: String, query: String) async throws -> ProjectSearchResponse {
        guard let requestedScope = localScope(projectID: projectID) else { throw OAuthError.signInRequired }
        do {
            let body = try await read { client in
                guard let project = try await client.project_get(.init(path: .init(projectId: projectID))).ok.body.json.project,
                      project.id == projectID, project.version > 0 else { throw ProductAPIError.unexpectedResponse }
                let result = try await client.project_search_get(.init(
                    path: .init(projectId: projectID), query: .init(q: query, limit: 50, projectVersion: Int64(project.version))
                )).ok.body.json
                guard result.projectVersion == project.version else { throw ProductAPIError.staleProjectVersion }
                return result
            }
            guard localScope(projectID: projectID) == requestedScope, allows("read", projectID: projectID) else {
                throw OAuthError.signInRequired
            }
            let version = Int64(body.projectVersion ?? 0)
            return ProjectSearchResponse(items: (body.results ?? []).map { result in
                ProjectSearchItem(id: result.id ?? UUID().uuidString, name: result.name ?? "名称なし",
                    snippet: result.snippet, source: result._type == .scene ? .document : .outline,
                    serverProjectVersion: version)
            }, isOfflineSnapshot: false, coverage: nil)
        } catch {
            guard isOfflineOnly, isOfflineFailure(error), await canReadCachedProject(projectID, expectedScope: requestedScope),
                  let scope = localScope(projectID: projectID),
                  let localPersistence else { throw error }
            let coverage = try await localPersistence.coverage(scope: scope)
            guard let coverage, coverage.hasCachedResources else {
                guard await canReadCachedProject(projectID, expectedScope: scope, projectVersion: coverage?.projectVersion) else {
                    throw OAuthError.signInRequired
                }
                return ProjectSearchResponse(items: [], isOfflineSnapshot: true, coverage: coverage)
            }
            let results = try await localPersistence.search(scope: scope, query: query).compactMap { hit -> ProjectSearchItem? in
                guard hit.serverProjectVersion == coverage.projectVersion else { return nil }
                let source: ProjectSearchSource
                switch hit.kind {
                case .document: source = .document
                case .knowledge: source = .knowledge
                case .dictionary: source = .dictionary
                default: return nil
                }
                return ProjectSearchItem(id: hit.resourceID, name: hit.searchTitle, snippet: hit.excerpt,
                    source: source, serverProjectVersion: coverage.projectVersion)
            }
            guard await canReadCachedProject(projectID, expectedScope: scope, projectVersion: coverage.projectVersion) else {
                throw ProductAPIError.staleProjectVersion
            }
            return ProjectSearchResponse(items: Array(results.prefix(50)), isOfflineSnapshot: true, coverage: coverage)
        }
    }

    /// Reads the whole registered readings of one work. A failure leaves completion on the ruby alone.
    func loadReadingDictionary(_ prepared: PreparedProjectSession, expectedProjectVersion: Int64) async -> ReadingDictionary {
        do {
            return try await withPreparedCoordinator(prepared) { _ in
                let projectID = prepared.projectID
                let projectVersion = try await self.currentProjectVersion(projectID: projectID)
                guard projectVersion == expectedProjectVersion else { return .unavailable }
                return try await withTransport { transport -> ReadingDictionary in
                    let modules = try await transport.strictClient.project_modules_get(.init(path: .init(projectId: projectID))).ok.body.json
                    guard let enabled = ReadingDictionary.isSearchEnabled(modules: try JSONEncoder().encode(modules))
                    else { return ReadingDictionary.unavailable }
                    guard enabled else { return .disabled }
                    let response = try await transport.strictClient.project_action_post(.init(
                        path: .init(projectId: projectID, actionId: "search.readings.list"),
                        body: .json(.init(additionalProperties: ["input": try .init(unvalidatedValue: [String: (any Sendable)?]())]))
                    )).ok.body.json
                    let result = ReadingDictionary.decode(
                        actionResult: try JSONEncoder().encode(response), projectID: projectID,
                        projectVersion: projectVersion)
                    if !result.isUnavailable, let persistence = localPersistence,
                       let payload = try? JSONEncoder().encode(result.entries) {
                        let text = result.entries.map { "\($0.surface) \($0.readings.joined(separator: " "))" }.joined(separator: "\n")
                        try? await persistence.storePage(scope: LocalPersistenceScope(authorID: prepared.scope.ownerID,
                            apiOrigin: prepared.apiOrigin.absoluteString, projectID: projectID), kind: .dictionary,
                            projectVersion: projectVersion, resources: [("readings", payload, "作品辞書", text)], complete: true)
                    }
                    return result
                }
            }
        } catch {
            if SessionLifetime.requiresSignIn(after: error)
                || (APIFailure.unwrap(error) as? APIFailure)?.status == 403 {
                await clearOfflineOwnerForCurrentSession()
            }
            guard isOfflineFailure(error), await canReadCachedProject(prepared.projectID) else { return .unavailable }
            isOfflineOnly = true
            guard
                  let snapshot = await localSnapshot(scope: LocalPersistenceScope(authorID: prepared.scope.ownerID,
                    apiOrigin: prepared.apiOrigin.absoluteString, projectID: prepared.projectID),
                    kind: .dictionary, resourceID: "readings"),
                  snapshot.serverProjectVersion == expectedProjectVersion,
                  let entries = try? JSONDecoder().decode([RegisteredReading].self, from: snapshot.payload) else { return .unavailable }
            return ReadingDictionary(entries: entries)
        }
    }

    func cachedReadingDictionary(projectID: String, query: String, expectedProjectVersion: Int64) async -> [RegisteredReading]? {
        guard await canReadCachedProject(projectID),
              let scope = localScope(projectID: projectID), let localPersistence,
              let coverage = try? await localPersistence.coverage(scope: scope),
              coverage.projectVersion == expectedProjectVersion, coverage.dictionaryComplete,
              let snapshot = try? await localPersistence.snapshot(scope: scope, kind: .dictionary, resourceID: "readings"),
              snapshot.serverProjectVersion == expectedProjectVersion,
              let entries = try? JSONDecoder().decode([RegisteredReading].self, from: snapshot.payload),
              await canReadCachedProject(projectID, expectedScope: scope, projectVersion: expectedProjectVersion) else { return nil }
        return entries.filter { $0.surface.localizedStandardContains(query)
            || $0.readings.contains { $0.localizedStandardContains(query) } }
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
        let result = await updates.run(
            DocumentScope(session: session, projectID: projectID, documentID: documentID),
            isCurrent: { self.lifetime.scope == session },
            operation: operation)
        switch result {
        case .success(.unauthorized):
            status = .reauthenticationRequired
            await clearOfflineOwnerForCurrentSession()
        case .success(.forbidden):
            await clearOfflineOwnerForCurrentSession()
        default:
            break
        }
        return result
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
            startProjectEventStream(using: transport)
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
        access = .unknown
        projects = []
        projectNextCursor = nil
        cancelProjectEventStream()
        guard let origin = config?.origin.absoluteString else { return }
        guard let localPersistence else { return }
        try? await localPersistence.clearOfflineOwner(apiOrigin: origin)
    }

    private func hasConfirmedOfflineOwner() async -> Bool {
        guard let ownerID = lifetime.scope?.ownerID, let origin = config?.origin.absoluteString,
              let localPersistence,
              (try? await localPersistence.offlineOwner(apiOrigin: origin)) == ownerID else { return false }
        return true
    }

    private func canReadCachedProject(_ projectID: String, expectedScope: LocalPersistenceScope? = nil,
                                      projectVersion: Int64? = nil) async -> Bool {
        guard status.isSignedIn, allows("read", projectID: projectID), let session = lifetime.scope,
              let scope = localScope(projectID: projectID),
              expectedScope == nil || expectedScope == scope else { return false }
        if let projectVersion {
            guard (try? await localPersistence?.confirmedProjectVersion(scope: scope)) == projectVersion else { return false }
        } else {
            guard await hasConfirmedOfflineOwner() else { return false }
        }
        return status.isSignedIn && lifetime.scope == session
            && localScope(projectID: projectID) == scope && allows("read", projectID: projectID)
    }

    private func localSnapshot(scope: LocalPersistenceScope, kind: LocalResourceKind,
                               resourceID: String) async -> LocalResourceSnapshot? {
        guard let localPersistence else { return nil }
        if kind != .authorization && kind != .projectList {
            guard await canReadCachedProject(scope.projectID, expectedScope: scope) else { return nil }
        }
        let snapshot = try? await localPersistence.snapshot(scope: scope, kind: kind, resourceID: resourceID)
        if kind != .authorization && kind != .projectList {
            guard await canReadCachedProject(scope.projectID, expectedScope: scope,
                projectVersion: snapshot?.serverProjectVersion) else { return nil }
        }
        return snapshot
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
                      (try? await localPersistence?.offlineOwner(apiOrigin: config.origin.absoluteString)) == ownerID else {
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
                api: transport.client,
                receiptCommitter: { database, record, receipt in
                    try LocalPersistence.storeConfirmedDocument(in: database, record: record, receipt: receipt)
                }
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
            cancelProjectEventStream()
            dropDeepLink()
            access = .unknown
        }
    }

    private func startProjectEventStream(using transport: APITransport) {
        guard !isOfflineOnly, let scope = lifetime.scope else { return }
        guard projectEventsScope != scope || projectEventsTask == nil else { return }
        cancelProjectEventStream()
        projectEventsScope = scope
        projectEventsTask = Task { [weak self] in
            guard let self else { return }
            while !Task.isCancelled, self.lifetime.scope == scope {
                do {
                    try await transport.consumeProjectEvents { event in
                        guard !Task.isCancelled else { return false }
                        guard event.event == "project-changed" else { return true }
                        await MainActor.run {
                            guard self.lifetime.scope == scope, !self.isOfflineOnly else { return }
                            self.projectEventGeneration += 1
                        }
                        return true
                    }
                    guard !Task.isCancelled, self.lifetime.scope == scope else { break }
                    self.projectEventGeneration += 1
                } catch {
                    guard !Task.isCancelled, self.lifetime.scope == scope else { break }
                    if let eventError = error as? EventStreamError,
                       eventError == .rejected(status: 401) || eventError == .rejected(status: 403) {
                        if eventError == .rejected(status: 401) { self.status = .reauthenticationRequired }
                        await self.clearOfflineOwnerForCurrentSession()
                        break
                    }
                    self.projectEventGeneration += 1
                }
                do { try await Task.sleep(for: .seconds(2)) } catch { break }
            }
        }
    }

    private func cancelProjectEventStream() {
        projectEventsTask?.cancel()
        projectEventsTask = nil
        projectEventsScope = nil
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

    func protectBeforeLeavingProject() async -> Bool {
        do { try await activeEditorGuard?.protect() }
        catch {
            accountNotice = "画面を切り替える前に、最新の入力を端末へ保護できませんでした。"
            return false
        }
        return lifetime.activeOperations == 0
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
    case unexpectedResponse, documentNotFound, permissionDenied, staleProjectVersion, compositionInProgress, editorUnavailable
}

struct LoadedSceneDocument: Codable, Sendable, Hashable, Identifiable {
    let id: String
    let title: String
    let text: String
    let revisionID: String
    let projectVersion: Int64
    let isOfflineSnapshot: Bool
}

struct LoadedProjectDocuments: Sendable {
    let documents: [Components.Schemas.PersistenceDocument]
    let projectVersion: Int64
    let isOfflineSnapshot: Bool
}

struct LoadedKnowledgePage: Sendable {
    let nodes: [Components.Schemas.KnowledgeNodeBody]
    let nextCursor: String?
    let projectVersion: Int64
    let coverageComplete: Bool
    let knowledgeAvailable: Bool
    let isOfflineSnapshot: Bool
}

enum ProjectSearchSource: Sendable, Hashable { case document, knowledge, dictionary, outline }

struct ProjectSearchItem: Identifiable, Sendable, Hashable {
    let id: String
    let name: String
    let snippet: String?
    let source: ProjectSearchSource
    let serverProjectVersion: Int64
    var isScene: Bool { source == .document }
}

struct ProjectSearchResponse: Sendable {
    let items: [ProjectSearchItem]
    let isOfflineSnapshot: Bool
    let coverage: LocalResourceCoverage?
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
