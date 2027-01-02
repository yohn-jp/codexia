import CodexiaAppCore
import CodexiaTransport
import Foundation
import Testing

@Suite("Job inbox")
struct JobInboxStateTests {
    private let author = SessionScope(ownerID: "author")

    private func content(unread: Int) -> JobInboxState.Content {
        .init(jobs: [], items: [], unreadCount: unread)
    }

    @Test func anotherSignInShowsNothingOfTheEarlierOne() throws {
        var state = JobInboxState()
        let firstRead = state.begin(author)
        let first = try #require(firstRead)
        _ = state.succeed(first, with: content(unread: 1), current: author)
        let lateRead = state.begin(author)
        let late = try #require(lateRead)

        // The same owner signing in again is a new sign-in.
        let again = SessionScope(ownerID: "author")
        let freshRead = state.begin(again)
        let fresh = try #require(freshRead)
        #expect(state.content == nil)
        _ = state.succeed(late, with: content(unread: 7), current: again)
        #expect(state.content == nil)
        #expect(state.isLoading)
        _ = state.succeed(fresh, with: content(unread: 2), current: again)
        #expect(state.content?.unreadCount == 2)
    }

    @Test func anAnswerAfterTheSessionEndedIsDropped() throws {
        var state = JobInboxState()
        let requestRead = state.begin(author)
        let request = try #require(requestRead)
        _ = state.succeed(request, with: content(unread: 1), current: nil)
        #expect(state.content == nil)
        #expect(!state.isLoading)
    }

    @Test func aDeniedReadDropsTheContentAndALostConnectionKeepsIt() throws {
        var state = JobInboxState()
        let firstRead = state.begin(author)
        let first = try #require(firstRead)
        _ = state.succeed(first, with: content(unread: 1), current: author)

        let offlineRead = state.begin(author)

        let offline = try #require(offlineRead)
        _ = state.fail(offline, message: "offline", denied: false, current: author)
        #expect(state.content?.unreadCount == 1)
        #expect(state.failure == "offline")

        let revokedRead = state.begin(author)

        let revoked = try #require(revokedRead)
        _ = state.fail(revoked, message: "denied", denied: true, current: author)
        #expect(state.content == nil)
        #expect(state.failure == "denied")
    }

    @Test func changesDuringAReadLeadToExactlyOneMoreRead() throws {
        var state = JobInboxState()
        let firstRead = state.begin(author)
        let first = try #require(firstRead)
        let joined = [state.begin(author), state.begin(author)]
        #expect(joined == [nil, nil])
        let secondRead = state.succeed(first, with: content(unread: 1), current: author)
        let second = try #require(secondRead)
        #expect(state.isLoading)
        _ = state.succeed(second, with: content(unread: 2), current: author)
        #expect(state.content?.unreadCount == 2)
        #expect(!state.isLoading)
    }

    @Test func aCancelledReadDoesNotBlockTheNext() throws {
        var state = JobInboxState()
        let requestRead = state.begin(author)
        let request = try #require(requestRead)
        state.cancel(request)
        #expect(!state.isLoading)
        let next = state.begin(author)
        #expect(next != nil)
    }
}
