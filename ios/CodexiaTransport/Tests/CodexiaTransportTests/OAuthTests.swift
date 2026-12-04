import Foundation
import Testing
@testable import CodexiaTransport

private let config = try! OAuthConfiguration(origin: URL(string: "https://api.example.test")!, clientID: "registered-ios")

@Test func buildsOpaquePKCEAuthorizationWithoutOIDCIdentityScope() throws {
    let url = try config.authorizationURL(state: "state", challenge: "challenge")
    let parts = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
    let fields = Dictionary(uniqueKeysWithValues: try #require(parts.queryItems).map { ($0.name, $0.value) })
    #expect(parts.path == "/api/auth/oauth2/authorize")
    #expect(fields["code_challenge_method"] == "S256")
    #expect(fields["resource"] == "https://api.example.test/api")
    #expect(fields["redirect_uri"] == OAuthConfiguration.redirectURI)
    #expect(fields["scope"] == "codexia:api offline_access")
    #expect(fields["nonce"] == nil)
    #expect(try config.code(from: URL(string: "jp.yohn.codexia:/oauth2redirect?state=state&code=issued")!, expectedState: "state") == "issued")
}

@Test func metadataDoesNotRequireJWKSOrOIDCScopes() throws {
    let metadata = """
        {"issuer":"https://api.example.test/api/auth","authorization_endpoint":"https://api.example.test/api/auth/oauth2/authorize","token_endpoint":"https://api.example.test/api/auth/oauth2/token","response_types_supported":["code"],"grant_types_supported":["authorization_code","refresh_token"],"code_challenge_methods_supported":["S256"],"token_endpoint_auth_methods_supported":["none"],"scopes_supported":["codexia:api","offline_access"]}
        """
    try JSONDecoder().decode(OAuthMetadata.self, from: Data(metadata.utf8)).validate(for: config)
}

@Test func acceptsOpaqueAccessTokenAndRejectsIdentityScope() throws {
    let opaque = OAuthTokenResponse(access_token: "opaque.access_token-123", refresh_token: "rotation", token_type: "Bearer", scope: "codexia:api offline_access", expires_in: 300)
    #expect(try OAuthGrant(response: opaque, config: config).accessToken == opaque.access_token)
    let identity = OAuthTokenResponse(access_token: "opaque", refresh_token: nil, token_type: "Bearer", scope: "openid codexia:api", expires_in: 300)
    #expect(throws: OAuthError.invalidToken) { try OAuthGrant(response: identity, config: config) }
}
