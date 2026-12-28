import CodexiaEditor
import CodexiaTransport

/// Serializes the server updates of one manuscript, so that opening it again can wait for them.
/// An update belongs to no screen: cancelling a caller does not cancel what was queued.
@MainActor
public final class DocumentUpdateQueue {
    private var tails: [DocumentScope: Task<Result<SaveDisposition, any Error>, Never>] = [:]

    public init() {}

    /// Queues one update behind the one in flight. It is registered before anything suspends, so a
    /// later `wait` covers it. It is not accepted, and does not start, once `isCurrent` says that the
    /// session which asked for it has ended; the result is then `OAuthError.signInRequired`.
    public func run(
        _ scope: DocumentScope,
        isCurrent: @escaping @MainActor () -> Bool,
        operation: @escaping @MainActor () async throws -> SaveDisposition
    ) async -> Result<SaveDisposition, any Error> {
        guard isCurrent() else { return .failure(OAuthError.signInRequired) }
        let previous = tails[scope]
        let task = Task { @MainActor () -> Result<SaveDisposition, any Error> in
            _ = await previous?.value
            do {
                guard isCurrent() else { throw OAuthError.signInRequired }
                return .success(try await operation())
            } catch { return .failure(error) }
        }
        tails[scope] = task
        let result = await task.value
        // A later update may already be queued; only the last one clears the entry.
        if tails[scope] == task { tails[scope] = nil }
        return result
    }

    /// Returns once no update of this manuscript is in flight. Otherwise a new editor would restore
    /// the old base revision and could no longer protect later input once the receipt arrives.
    /// Throws `OAuthError.signInRequired` when the session of `scope` ended before or during the wait.
    public func wait(for scope: DocumentScope, isCurrent: @MainActor () -> Bool) async throws {
        guard isCurrent() else { throw OAuthError.signInRequired }
        while let pending = tails[scope] {
            _ = await pending.value
            await Task.yield()
        }
        guard isCurrent() else { throw OAuthError.signInRequired }
    }
}
