import AuthenticationServices
import CodexiaAPI
import CodexiaAppCore
import CodexiaEditor
import CodexiaTransport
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
    @Published var pendingProjectID: String?
    private enum Access {
        /// Not read yet, or the read failed. Nothing that changes a work is offered.
        case unknown
        case owner
        case member(Components.Schemas.ApiSessionMember)
    }

    @Published private var access = Access.unknown

    private let config: OAuthConfiguration?
    private let oauth: NativeOAuthSession?
    private let session: (any AuthorSession)?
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
            journal = FixtureAPI.journal()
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
            journal = try? ProtectedDraftJournal()
        } else {
            config = nil
            oauth = nil
            session = nil
            journal = nil
            status = .unavailable("このアプリには接続先が設定されていません。")
        }
    }

    var serverOrigin: URL? { config?.origin }

    func restoreSession() async {
        guard let session else { return }
        // A retry shows that it is running.
        status = .checking
        do {
            let subject = try await session.subject()
            authenticated(subject)
            status = .signedIn(subject: subject)
            await loadProjects()
            await resolvePendingDeepLink()
        } catch {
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
            let revocation = try await session.signOut()
            access = .unknown
            projects = []
            projectNextCursor = nil
            projectLoadMessage = nil
            coordinators.removeAll()
            lifetime.end()
            status = .signedOut
            accountNotice = revocationNotice(revocation)
        } catch {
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
            // A failed read offers no permission from an earlier one.
            access = switch current?.principal {
            case .ApiSessionOwner: .owner
            case .ApiSessionMember(let member): .member(member)
            case nil: .unknown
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
        } catch {
            guard sameSession() else { return }
            if (error as? APIFailure)?.status == 403 {
                projects = []
                projectNextCursor = nil
            }
            projectLoadMessage = failureMessage(error)
        }
    }

    func allows(_ permission: String, projectID: String) -> Bool {
        switch access {
        case .unknown: return false
        case .owner: return true
        case .member(let member):
            return member.projects.contains { $0.projectId == projectID && $0.permissions.contains { $0.rawValue == permission } }
        }
    }

    /// One author API call. A rejected request throws `APIFailure`; 401 also ends the signed-in state.
    func read<T: Sendable>(_ operation: (Client) async throws -> T) async throws -> T {
        do {
            return try await withTransport { try await operation($0.strictClient) }
        } catch {
            let cause = APIFailure.unwrap(error)
            if SessionLifetime.requiresSignIn(after: cause) { status = .reauthenticationRequired }
            throw cause
        }
    }

    func loadProjectDocuments(projectID: String) async throws -> [Components.Schemas.PersistenceDocument] {
        try await read { client in
            try await client.persistence_documents_get(.init(
                path: .init(projectId: projectID), query: .init(limit: 1000)
            )).ok.body.json.documents
        }
    }

    func loadDocument(projectID: String, documentID: String) async throws -> LoadedSceneDocument {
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
            return LoadedSceneDocument(id: document.id, title: document.title, text: revision.markdown, revisionID: revision.id)
        case .unauthorized:
            status = .reauthenticationRequired
            throw OAuthError.signInRequired
        case .notFound: throw ProductAPIError.documentNotFound
        default: throw ProductAPIError.unexpectedResponse
        }
    }

    /// Reads the whole registered readings of one work. A failure leaves completion on the ruby alone.
    func loadReadingDictionary(_ prepared: PreparedProjectSession) async -> ReadingDictionary {
        do {
            return try await withPreparedCoordinator(prepared) { _ in
                try await withTransport { transport -> ReadingDictionary in
                    let projectID = prepared.projectID
                    let modules = try await transport.client.project_modules_get(.init(path: .init(projectId: projectID)))
                    guard case .ok(let listed) = modules,
                          let enabled = ReadingDictionary.isSearchEnabled(modules: try JSONEncoder().encode(listed.body.json))
                    else { return ReadingDictionary.unavailable }
                    guard enabled else { return .disabled }
                    let output = try await transport.client.project_action_post(.init(
                        path: .init(projectId: projectID, actionId: "search.readings.list"),
                        body: .json(.init(additionalProperties: ["input": try .init(unvalidatedValue: [String: (any Sendable)?]())]))
                    ))
                    guard case .ok(let response) = output else { return .unavailable }
                    return ReadingDictionary.decode(
                        actionResult: try JSONEncoder().encode(response.body.json), projectID: projectID)
                }
            }
        } catch { return .unavailable }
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
            return try await operation(transport)
        } catch OAuthError.signInRequired {
            status = .reauthenticationRequired
            throw OAuthError.signInRequired
        }
    }

    private func withCoordinator<T>(projectID: String, operation: (JournalSaveCoordinator) async throws -> T) async throws -> T {
        guard let session, let config, let journal, lifetime.beginOperation() else { throw OAuthError.sessionBusy }
        defer { endSessionOperation() }
        let subject: String
        do { subject = try await session.subject() }
        catch OAuthError.signInRequired {
            status = .reauthenticationRequired
            throw OAuthError.signInRequired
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

struct LoadedSceneDocument: Sendable, Hashable, Identifiable {
    let id: String
    let title: String
    let text: String
    let revisionID: String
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
