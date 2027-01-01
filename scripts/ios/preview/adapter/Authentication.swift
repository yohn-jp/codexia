// Preview only (#2553). The system sign-in, Keychain and network stack are not available, and the
// Debug fixture never reaches them. Every entry point fails closed.
import Foundation
import UIKit

typealias ASPresentationAnchor = UIWindow

final class OAuthPresentation {
    init(anchor: ASPresentationAnchor) {}
}

actor NativeOAuthSession {
    enum Revocation: Sendable { case noCredentials, confirmed, unconfirmed }

    init(configuration: OAuthConfiguration) {}

    func signIn(presentation: OAuthPresentation) async throws -> String { throw OAuthError.presentationFailed }
    func subject() async throws -> String { throw OAuthError.signInRequired }
    nonisolated func makeTransport() throws -> APITransport { throw OAuthError.signInRequired }
    func signOut() async throws -> Revocation { .noCredentials }
}

struct URLSessionTransport: ClientTransport {
    struct Configuration {
        init(session: URLSession) {}
    }

    init(configuration: Configuration) {}

    func send(_ request: HTTPRequest, body: HTTPBody?, baseURL: URL, operationID: String) async throws
        -> (HTTPResponse, HTTPBody?) {
        throw APITransportError.streamingUnavailable
    }
}
