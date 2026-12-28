import CodexiaTransport
import Foundation

/// The session the app acts in: who is signed in, which sign-in it is, and whether it can still change.
public struct SessionLifetime: Sendable {
    private var ownerID: String?
    private var generation = UUID()
    /// While a session closes, no further operation starts.
    public private(set) var isClosing = false
    public private(set) var activeOperations = 0

    public init() {}

    /// Nil until an owner is verified. A response or a prepared object of an earlier sign-in compares unequal.
    public var scope: SessionScope? {
        ownerID.map { SessionScope(ownerID: $0, generation: generation) }
    }

    /// Records the verified owner. Returns true when another owner replaced the signed-in one.
    public mutating func authenticate(_ owner: String) -> Bool {
        let replaced = ownerID != nil && ownerID != owner
        if replaced { generation = UUID() }
        ownerID = owner
        return replaced
    }

    public mutating func beginOperation() -> Bool {
        guard !isClosing else { return false }
        activeOperations += 1
        return true
    }

    /// Returns true when this ended the last operation.
    public mutating func endOperation() -> Bool {
        activeOperations -= 1
        return activeOperations == 0
    }

    public mutating func beginClosing() { isClosing = true }

    /// Leaves the closing state, whether or not the session ended.
    public mutating func endClosing() { isClosing = false }

    /// The sign-in is over. The next one gets a new generation, also for the same owner.
    public mutating func end() {
        ownerID = nil
        generation = UUID()
    }

    /// Only lapsed credentials ask for a new sign-in. Anything else, such as a lost connection after a
    /// token refresh, keeps the stored grant and is retried.
    public static func requiresSignIn(after error: any Error) -> Bool {
        let cause = APIFailure.unwrap(error)
        return cause as? OAuthError == .signInRequired || (cause as? APIFailure)?.status == 401
    }
}
