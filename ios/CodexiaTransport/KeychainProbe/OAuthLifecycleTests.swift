import CryptoKit
import Foundation
import os
import Testing
@testable import CodexiaTransport

@Test func nativeOAuthExchangesCodeRestoresRotatesAndRevokes() async throws {
    let origin = try #require(URL(string: "https://oauth-\(UUID().uuidString.lowercased()).example.test"))
    let config = try OAuthConfiguration(origin: origin, clientID: "registered-ios")
    let fixture = OAuthLifecycleFixture(config: config)
    let session = LifecycleProtocol.install(fixture)
    let keychain = RefreshKeychain(configuration: config)
    defer {
        session.invalidateAndCancel()
        LifecycleProtocol.remove(fixture)
        try? keychain.delete()
    }

    let original = NativeOAuthSession(configuration: config, session: session)
    let subject = try await original.signIn { try fixture.authorize($0) }
    #expect(subject == "fixture-owner")
    #expect(try keychain.read() == "fixture.refresh.initial")
    #expect(try await original.subject() == subject)

    let restored = NativeOAuthSession(configuration: config, session: session)
    async let first = restored.subject()
    async let second = restored.subject()
    let subjects = try await [first, second]
    #expect(subjects == [subject, subject])
    #expect(fixture.refreshCount == 1)
    #expect(try keychain.read() == "fixture.refresh.rotated")

    let revoked = try await restored.signOut()
    guard case .confirmed = revoked else {
        Issue.record("Expected the provider to accept both revocations")
        return
    }
    #expect(fixture.revokedTokenKinds == ["refresh_token", "access_token"])
    #expect(try keychain.read() == nil)
    await #expect(throws: OAuthError.signInRequired) { try await restored.subject() }
}

@Test func rotatedRefreshTokenSurvivesAFailedSessionLookup() async throws {
    let origin = try #require(URL(string: "https://oauth-\(UUID().uuidString.lowercased()).example.test"))
    let config = try OAuthConfiguration(origin: origin, clientID: "registered-ios")
    let fixture = OAuthLifecycleFixture(config: config)
    let session = LifecycleProtocol.install(fixture)
    let keychain = RefreshKeychain(configuration: config)
    defer {
        session.invalidateAndCancel()
        LifecycleProtocol.remove(fixture)
        try? keychain.delete()
    }

    _ = try await NativeOAuthSession(configuration: config, session: session).signIn { try fixture.authorize($0) }
    let restored = NativeOAuthSession(configuration: config, session: session)
    fixture.failNextSessionLookup()
    await #expect(throws: (any Error).self) { try await restored.subject() }
    #expect(try keychain.read() == "fixture.refresh.rotated")
    #expect(try await restored.subject() == "fixture-owner")
    #expect(fixture.refreshCount == 2)
}

private final class OAuthLifecycleFixture: Sendable {
    enum Failure: Error { case unexpectedRequest }
    private struct State {
        var challenge: String?
        var refreshCount = 0
        var issuedAccessToken: String?
        var revokedTokenKinds: [String] = []
        var failSessionLookup = false
    }

    let config: OAuthConfiguration
    private let state = OSAllocatedUnfairLock(uncheckedState: State())
    private let scope = "codexia:api offline_access"

    init(config: OAuthConfiguration) { self.config = config }
    var refreshCount: Int { state.withLock { $0.refreshCount } }
    var revokedTokenKinds: [String] { state.withLock { $0.revokedTokenKinds } }

    func failNextSessionLookup() { state.withLock { $0.failSessionLookup = true } }

    func authorize(_ url: URL) throws -> URL {
        guard url.path == config.authorizationEndpoint.path,
              let fields = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
        else { throw Failure.unexpectedRequest }
        let query = Dictionary(uniqueKeysWithValues: fields.compactMap { field in field.value.map { (field.name, $0) } })
        guard query["client_id"] == config.clientID, query["response_type"] == "code",
              query["resource"] == config.resource.absoluteString, query["code_challenge_method"] == "S256",
              query["redirect_uri"] == OAuthConfiguration.redirectURI, query["scope"] == "codexia:api offline_access",
              let challenge = query["code_challenge"], let expectedState = query["state"],
              query["nonce"] == nil else { throw Failure.unexpectedRequest }
        state.withLock { $0.challenge = challenge }
        return URL(string: "\(OAuthConfiguration.redirectURI)?code=fixture-code&state=\(expectedState)")!
    }

    func respond(to request: URLRequest) throws -> Data {
        guard let url = request.url, request.value(forHTTPHeaderField: "Cookie") == nil else {
            throw Failure.unexpectedRequest
        }
        return try state.withLock { state in
            switch (request.httpMethod, url.path) {
            case ("GET", config.metadataEndpoint.path):
                return try json([
                    "issuer": config.issuer.absoluteString,
                    "authorization_endpoint": config.authorizationEndpoint.absoluteString,
                    "token_endpoint": config.tokenEndpoint.absoluteString,
                    "revocation_endpoint": config.revocationEndpoint.absoluteString,
                    "response_types_supported": ["code"],
                    "grant_types_supported": ["authorization_code", "refresh_token"],
                    "code_challenge_methods_supported": ["S256"],
                    "token_endpoint_auth_methods_supported": ["none"],
                    "scopes_supported": ["codexia:api", "offline_access"],
                ])
            case ("POST", config.tokenEndpoint.path):
                let fields = try form(request)
                guard fields["client_id"] == config.clientID,
                      fields["resource"] == config.resource.absoluteString, fields["client_secret"] == nil else {
                    throw Failure.unexpectedRequest
                }
                let refresh: String
                switch fields["grant_type"] {
                case "authorization_code":
                    guard fields["code"] == "fixture-code", fields["redirect_uri"] == OAuthConfiguration.redirectURI,
                          let verifier = fields["code_verifier"],
                          base64URL(Data(SHA256.hash(data: Data(verifier.utf8)))) == state.challenge else {
                        throw Failure.unexpectedRequest
                    }
                    refresh = "fixture.refresh.initial"
                case "refresh_token":
                    guard fields["refresh_token"] == (state.refreshCount == 0 ? "fixture.refresh.initial" : "fixture.refresh.rotated")
                    else { throw Failure.unexpectedRequest }
                    state.refreshCount += 1
                    refresh = "fixture.refresh.rotated"
                default:
                    throw Failure.unexpectedRequest
                }
                let access = fields["grant_type"] == "authorization_code" ? "fixture.access.initial" : "fixture.access.rotated"
                state.issuedAccessToken = access
                return try json(["access_token": access, "refresh_token": refresh, "token_type": "Bearer",
                                 "scope": scope, "expires_in": 300])
            case ("GET", config.origin.appending(path: "api/session").path):
                if state.failSessionLookup {
                    state.failSessionLookup = false
                    throw URLError(.networkConnectionLost)
                }
                guard request.value(forHTTPHeaderField: "Authorization") == "Bearer \(state.issuedAccessToken ?? "")" else { throw Failure.unexpectedRequest }
                return try json(["authenticated": true, "userId": "fixture-owner", "authorScope": "owner", "principal": ["role": "owner"]])
            case ("POST", config.revocationEndpoint.path):
                let fields = try form(request)
                guard fields["client_id"] == config.clientID, let hint = fields["token_type_hint"],
                      let token = fields["token"],
                      (hint == "refresh_token" && token == "fixture.refresh.rotated")
                        || (hint == "access_token" && token == state.issuedAccessToken) else {
                    throw Failure.unexpectedRequest
                }
                state.revokedTokenKinds.append(hint)
                return Data()
            default:
                throw Failure.unexpectedRequest
            }
        }
    }

    private func form(_ request: URLRequest) throws -> [String: String] {
        var data = request.httpBody ?? Data()
        if let stream = request.httpBodyStream, data.isEmpty {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 1024)
            while stream.hasBytesAvailable {
                let size = stream.read(&buffer, maxLength: buffer.count)
                guard size >= 0 else { throw Failure.unexpectedRequest }
                if size == 0 { break }
                data.append(contentsOf: buffer.prefix(size))
            }
        }
        var parts = URLComponents()
        parts.percentEncodedQuery = String(decoding: data, as: UTF8.self).replacingOccurrences(of: "+", with: "%20")
        return Dictionary(uniqueKeysWithValues: (parts.queryItems ?? []).compactMap { item in
            item.value.map { (item.name, $0) }
        })
    }

    private func json(_ value: [String: Any]) throws -> Data {
        try JSONSerialization.data(withJSONObject: value)
    }
}

private final class LifecycleProtocol: URLProtocol {
    private static let fixtures = OSAllocatedUnfairLock(initialState: [String: OAuthLifecycleFixture]())

    static func install(_ fixture: OAuthLifecycleFixture) -> URLSession {
        Self.fixtures.withLock { $0[fixture.config.origin.host!] = fixture }
        return isolatedSession(protocolClasses: [Self.self])
    }

    static func remove(_ fixture: OAuthLifecycleFixture) {
        Self.fixtures.withLock { _ = $0.removeValue(forKey: fixture.config.origin.host!) }
    }

    override class func canInit(with request: URLRequest) -> Bool {
        guard let host = request.url?.host else { return false }
        return fixtures.withLock { $0[host] != nil }
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        do {
            guard let url = request.url, let host = url.host,
                  let fixture = Self.fixtures.withLock({ $0[host] }) else {
                throw URLError(.unsupportedURL)
            }
            let data = try fixture.respond(to: request)
            let http = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                                       headerFields: ["Content-Type": "application/json"])!
            client?.urlProtocol(self, didReceive: http, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}
