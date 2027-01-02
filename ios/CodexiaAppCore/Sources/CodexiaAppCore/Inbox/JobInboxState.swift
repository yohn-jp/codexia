import CodexiaAPI
import CodexiaTransport

/// What the inbox shows, and which read may still change it. The server decides which works' jobs
/// and notices an author sees; nothing here is cached or carried to another sign-in.
public struct JobInboxState: Sendable {
    public struct Content: Sendable {
        public var jobs: [Components.Schemas.PublicJobBody]
        public var items: [Components.Schemas.InboxItemBody]
        public var unreadCount: Int

        public init(jobs: [Components.Schemas.PublicJobBody], items: [Components.Schemas.InboxItemBody], unreadCount: Int) {
            self.jobs = jobs
            self.items = items
            self.unreadCount = unreadCount
        }
    }

    /// One read in flight. An answer for an earlier request or sign-in changes nothing.
    public struct Request: Sendable, Equatable {
        public let scope: SessionScope
        fileprivate let number: Int
    }

    public private(set) var content: Content?
    public private(set) var failure: String?
    public private(set) var isLoading = false
    private var scope: SessionScope?
    private var number = 0
    private var wantsAnotherRead = false

    public init() {}

    /// Nil while this sign-in is already being read; that read is then followed by one more.
    public mutating func begin(_ scope: SessionScope) -> Request? {
        if self.scope != scope {
            reset()
            self.scope = scope
        } else if isLoading {
            wantsAnotherRead = true
            return nil
        }
        return next(scope)
    }

    /// Returns the follow-up read when something changed during this one.
    public mutating func succeed(_ request: Request, with content: Content, current: SessionScope?) -> Request? {
        guard accepts(request, current: current) else { return nil }
        self.content = content
        failure = nil
        return finish(request)
    }

    /// `denied` drops what was shown: the author may no longer see it. Otherwise the last read stays.
    public mutating func fail(_ request: Request, message: String, denied: Bool, current: SessionScope?) -> Request? {
        guard accepts(request, current: current) else { return nil }
        if denied { content = nil }
        failure = message
        return finish(request)
    }

    /// The read was abandoned without an answer.
    public mutating func cancel(_ request: Request) {
        guard request.number == number else { return }
        isLoading = false
        wantsAnotherRead = false
    }

    /// Leaves nothing of the current sign-in, including reads still in flight.
    public mutating func reset() {
        content = nil
        failure = nil
        isLoading = false
        wantsAnotherRead = false
        scope = nil
        number += 1
    }

    private mutating func accepts(_ request: Request, current: SessionScope?) -> Bool {
        guard request.number == number, request.scope == scope else { return false }
        if request.scope == current { return true }
        reset()
        return false
    }

    private mutating func next(_ scope: SessionScope) -> Request {
        number += 1
        isLoading = true
        wantsAnotherRead = false
        return Request(scope: scope, number: number)
    }

    private mutating func finish(_ request: Request) -> Request? {
        if wantsAnotherRead { return next(request.scope) }
        isLoading = false
        return nil
    }
}
