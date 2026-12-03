import Foundation

func base64URL(_ bytes: some DataProtocol) -> String {
    Data(bytes).base64EncodedString().replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
}

struct OAuthTokenResponse: Decodable, Sendable {
    let access_token: String
    let refresh_token: String?
    let token_type: String
    let scope: String
    let expires_in: Double
}

struct OAuthGrant: Sendable {
    let accessToken: String
    var subject: String
    var authorScope: String
    let expiresAt: Date

    init(response: OAuthTokenResponse, config: OAuthConfiguration, now: Date = Date()) throws {
        let scopes = Set(response.scope.split(separator: " ").map(String.init))
        guard response.token_type.lowercased() == "bearer", response.expires_in > 0,
              response.expires_in.isFinite, scopes.contains("codexia:api"),
              OAuthConfiguration.scopes.isSuperset(of: scopes), validBearer(response.access_token) else {
            throw OAuthError.invalidToken
        }
        self.accessToken = response.access_token
        self.subject = ""
        self.authorScope = ""
        self.expiresAt = now.addingTimeInterval(response.expires_in)
    }
}
