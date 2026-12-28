import CodexiaAPI
import Foundation
import HTTPTypes
import OpenAPIRuntime

/// A rejected request. `code` is the documented `ApiError.code` when the body carries one.
public struct APIFailure: Error, Equatable, Sendable {
    public let status: Int
    public let code: String?

    /// The failure behind a thrown generated-client error, if the server answered at all.
    public static func unwrap(_ error: any Error) -> any Error {
        (error as? ClientError)?.underlyingError ?? error
    }
}

/// Turns every non-success status into `APIFailure`, so that a screen read only handles the success body.
/// Saving and event streaming keep the plain client because they classify each status themselves.
private struct FailureStatus: ClientMiddleware {
    func intercept(
        _ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String,
        next: @Sendable (HTTPRequest, HTTPBody?, URL) async throws -> (HTTPResponse, HTTPBody?)
    ) async throws -> (HTTPResponse, HTTPBody?) {
        let (response, reply) = try await next(request, body, baseURL)
        guard response.status.kind == .successful else {
            var code: String?
            if let reply, let bytes = try? await Data(collecting: reply, upTo: 16 * 1024) {
                code = (try? JSONDecoder().decode(Components.Schemas.ApiError.self, from: bytes))?.code
            }
            throw APIFailure(status: response.status.code, code: code)
        }
        return (response, reply)
    }
}

extension APITransport {
    /// Generated client whose calls throw `APIFailure` (inside `ClientError`) for a rejected request.
    public var strictClient: Client {
        Client(serverURL: origin, configuration: apiConfiguration, transport: self, middlewares: [FailureStatus()])
    }
}
