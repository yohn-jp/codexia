import Foundation

/// The one deep link waiting to be followed, and what has to happen before it is.
///
/// The caller validates the URL, protects the editor and moves the screen. Every event is answered
/// with what the caller has to do next.
public struct DeepLinkState: Sendable {
    public enum Session: Sendable, Equatable {
        /// The launch is still restoring the stored session.
        case restoring
        case active(SessionScope)
        /// Signed out, closing, or otherwise unable to take a link.
        case closed
    }

    public enum Protection: Sendable {
        case protected
        /// An input method is composing. The link is looked at again once operations settle.
        case composing
        case failed
    }

    public enum Event: Sendable {
        /// A validated link names this work.
        case received(projectID: String)
        /// The session became usable.
        case evaluate
        /// `busy` is true while a save or another protected operation is still running.
        case protectionFinished(requestID: UUID, Protection, busy: Bool)
        case operationsSettled
        /// The session ended or another account took over.
        case discard
    }

    public enum Hold: Sendable, Equatable {
        case busy, composing, protectionFailed
    }

    public enum Effect: Sendable, Equatable {
        case nothing
        /// Protect the editor, then answer with `protectionFinished` for this request. Each protection
        /// gets its own ID, so that the answer to an earlier one is not accepted.
        case protect(requestID: UUID)
        case hold(Hold)
        /// Move to this work. Returned at most once per received link.
        case navigate(projectID: String)
    }

    private struct Request: Sendable {
        let projectID: String
        /// The sign-in the link belongs to. Nil for a link taken while the launch restores it.
        var owner: SessionScope?
        /// The protection that is running, if any.
        var protecting: (id: UUID, scope: SessionScope)?
        var waiting = false
    }

    private var pending: Request?

    public init() {}

    public mutating func handle(_ event: Event, session: Session) -> Effect {
        switch event {
        case .received(let projectID):
            // The latest link wins.
            guard session != .closed else { return .nothing }
            pending = Request(projectID: projectID)
            return protect(in: session)
        case .evaluate:
            return protect(in: session)
        case .operationsSettled:
            return pending?.waiting == true ? protect(in: session) : .nothing
        case .protectionFinished(let requestID, let protection, let busy):
            guard var request = pending, let protecting = request.protecting, protecting.id == requestID else { return .nothing }
            request.protecting = nil
            pending = request
            // Protection suspends: the answer counts only for the session it was asked in.
            guard session == .active(protecting.scope) else { return .nothing }
            switch protection {
            case .failed:
                // Only receiving the link again retries it.
                pending = nil
                return .hold(.protectionFailed)
            case .composing:
                pending?.waiting = true
                return .hold(.composing)
            case .protected where busy:
                pending?.waiting = true
                return .hold(.busy)
            case .protected:
                pending = nil
                return .navigate(projectID: request.projectID)
            }
        case .discard:
            pending = nil
            return .nothing
        }
    }

    private mutating func protect(in session: Session) -> Effect {
        guard case .active(let scope) = session, var request = pending else { return .nothing }
        // A link of an earlier sign-in is never followed, also not by the same owner.
        guard request.owner == nil || request.owner == scope else {
            pending = nil
            return .nothing
        }
        guard request.protecting?.scope != scope else { return .nothing }
        let id = UUID()
        request.owner = scope
        request.protecting = (id, scope)
        request.waiting = false
        pending = request
        return .protect(requestID: id)
    }
}
