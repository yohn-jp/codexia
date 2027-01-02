import CodexiaAPI
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import OpenAPIRuntime
import OpenAPIURLSession

public enum EventStreamError: Error, Equatable, Sendable {
    case rejected(status: Int)
}

extension APITransport {
    /// Reads the native project event stream incrementally. Returning false
    /// from the consumer or cancelling this task closes this subscription.
    public func consumeProjectEvents(
        _ consume: @Sendable (ServerSentEvent) async throws -> Bool
    ) async throws {
        try await consumeProjectEvents(using: isolatedSession(), consume)
    }

    func consumeProjectEvents(
        using session: URLSession, _ consume: @Sendable (ServerSentEvent) async throws -> Bool
    ) async throws {
        try await consumeEvents(using: session, open: { client in
            switch try await client.project_events_get() {
            case .ok(let reply):
                return try reply.body.text_event_hyphen_stream
            case .unauthorized:
                throw EventStreamError.rejected(status: 401)
            case .forbidden:
                throw EventStreamError.rejected(status: 403)
            case .serviceUnavailable:
                throw EventStreamError.rejected(status: 503)
            case .undocumented(let status, _):
                throw EventStreamError.rejected(status: status)
            }
        }, consume)
    }

    /// Reads the job event stream of the signed-in author. `opened` runs once the server accepted it.
    public func consumeJobEvents(
        opened: @Sendable () async -> Void,
        _ consume: @Sendable (ServerSentEvent) async throws -> Bool
    ) async throws {
        try await consumeEvents(using: isolatedSession(), open: { client in
            switch try await client.job_events_get() {
            case .ok(let reply):
                let body = try reply.body.text_event_hyphen_stream
                await opened()
                return body
            case .forbidden:
                throw EventStreamError.rejected(status: 403)
            case .serviceUnavailable:
                throw EventStreamError.rejected(status: 503)
            case .undocumented(let status, _):
                throw EventStreamError.rejected(status: status)
            }
        }, consume)
    }

    private func consumeEvents(
        using session: URLSession,
        open: @Sendable (Client) async throws -> HTTPBody,
        _ consume: @Sendable (ServerSentEvent) async throws -> Bool
    ) async throws {
        defer { session.invalidateAndCancel() }
        let streaming = try APITransport(
            origin: origin, accessToken: accessToken,
            transport: URLSessionTransport(configuration: .init(session: session))
        )
        try await withTaskCancellationHandler {
            let body = try await open(streaming.client)
            for try await event in body.asDecodedServerSentEvents(while: { _ in true }) {
                try Task.checkCancellation()
                if try await !consume(event) { break }
            }
            try Task.checkCancellation()
        } onCancel: {
            session.invalidateAndCancel()
        }
    }
}
