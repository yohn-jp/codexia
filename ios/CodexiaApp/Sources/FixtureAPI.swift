#if DEBUG
import CodexiaEditor
import CodexiaTransport
import Foundation

/// Simulator verification only (`--codexia-fixture-api`): the production screens run against an
/// in-process API. Release builds do not contain it, and it proves nothing about a real server.
enum FixtureAPI {
    static let isRequested = ProcessInfo.processInfo.arguments.contains("--codexia-fixture-api")
    static let configuration = try! OAuthConfiguration(
        origin: URL(string: "https://fixture.codexia.invalid")!, clientID: "codexia-ios-fixture")
    static let session = FixtureSession(origin: configuration.origin)

    /// A separate journal per launch, so that one test run never restores another's draft.
    static func journal() -> ProtectedDraftJournal? {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("fixture-drafts-\(UUID().uuidString)", isDirectory: true)
        let journal = try? ProtectedDraftJournal(directory: directory)
        // A read-only journal makes protection fail, so the guard against leaving can be verified.
        if ProcessInfo.processInfo.arguments.contains("--codexia-fixture-unprotectable") {
            try? FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: directory.path)
        }
        return journal
    }
}

actor FixtureSession: AuthorSession {
    private let origin: URL
    private let server = FixtureServer()
    private var signedOut = false

    init(origin: URL) { self.origin = origin }

    func subject() throws -> String {
        guard !signedOut else { throw OAuthError.signInRequired }
        return "fixture-author"
    }

    nonisolated func makeTransport() throws -> APITransport {
        try APITransport(origin: origin, accessToken: nil, transport: server)
    }

    func signOut() -> NativeOAuthSession.Revocation {
        signedOut = true
        return .noCredentials
    }
}
#endif
