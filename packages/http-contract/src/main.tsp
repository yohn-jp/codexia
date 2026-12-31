import "@typespec/http";
import "@typespec/openapi";
import "./models.tsp";
import "./routes-core.tsp";
import "./routes-persistence.tsp";
import "./routes-auth.tsp";
import "./routes-backup-console.tsp";
import "./routes-drive-sync.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

@service(#{ title: "Codexia API" })
@summary("HTTP wire operations for Codexia. Authorization and product semantics remain owned by the accepted design contracts.")
@info(#{
  version: "2.0.0",
  license: #{ name: "MIT", url: "https://github.com/yohn-jp/codexia/blob/main/LICENSE" }
})
@tagMetadata(#[
  #{ name: "health", description: "稼働状態、起動準備、配備情報を確認する操作。" },
  #{ name: "owner", description: "作者本人の情報を確認する操作。" },
  #{ name: "events", description: "イベントの参照と購読。" },
  #{ name: "jobs", description: "処理ジョブの状態と通知の参照、通知の既読管理。" },
  #{ name: "projects", description: "作品、文書、作品設定の管理。" },
  #{ name: "reviews", description: "レビュー対象と内容の参照。" },
  #{ name: "proposals", description: "変更提案の登録、参照、採否の操作。" },
  #{ name: "actions", description: "利用可能なアクションの参照と実行。" },
  #{ name: "snapshots", description: "原稿スナップショットの一覧と詳細の参照。" },
  #{ name: "search", description: "作品内の情報を検索する操作。" },
  #{ name: "mcp", description: "CodexiaのMCP HTTP接続とプロトコルの応答。" },
  #{ name: "public-reader", description: "公開済み作品を閲覧する操作。" },
  #{ name: "persistence", description: "作品の文書・履歴・知識に関する永続化操作。" },
  #{ name: "auth-adapter", description: "Codexiaが所有する認証、同意、作者設定の連携操作。" },
  #{ name: "backup-console", description: "バックアップと復元の状態確認・運用操作。" },
  #{ name: "drive-sync", description: "Google DriveのMarkdownとの同期、承認、競合解決。" }
])
@server("https://api.codexia.example", "Codexia API")
@extension("x-codexia-contract-status", "complete")
@extension("x-codexia-api-epoch", 19)
@extension("x-codexia-cors", #{
  originPolicy: "same-origin or exact configured HTTPS origin; wildcard origins are forbidden",
  credentials: false,
  vary: #["Origin", "Access-Control-Request-Method", "Access-Control-Request-Headers"],
  methods: #["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
  requestHeaders: #["Authorization", "Content-Type", "Idempotency-Key", "X-Client-Id", RECENT_ACTIVITY_ORDER_HEADER, "Prefer"],
  mcpRequestHeaders: #["MCP-Protocol-Version", "Mcp-Method", "Mcp-Name"],
  mcpExposeHeaders: #["MCP-Protocol-Version", "WWW-Authenticate"],
  preflight: #{
    route: "explicit OPTIONS for registered API and MCP paths; requested method must match the path",
    successStatus: 204,
    deniedStatus: 403,
    allowMethods: #["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
  }
})
@extension("x-codexia-external-contracts", #{
  betterAuth: #{
    source: "Better Auth official runtime OpenAPI generation",
    pathPrefix: "/api/auth/",
    libraryOperationsIncludedHere: false,
    applicationAdaptersHere: #[
      "POST /api/auth/oauth2/consent-context",
      "GET /api/auth/oauth2/get-consents",
      "POST /api/auth/codexia/owner-session",
      "GET /api/auth/codexia/auth-methods",
      "GET /api/auth/codexia/owner-security/identity",
      "GET /api/auth/codexia/owner-security/oidc",
      "GET /api/auth/codexia/owner-security/mcp-clients",
      "POST /api/auth/codexia/owner-security/revoke-consent",
      "POST /api/auth/codexia/owner-security/oidc/stage",
      "POST /api/auth/codexia/owner-security/oidc/link",
      "POST /api/auth/codexia/owner-security/oidc/activate",
      "POST /api/auth/codexia/owner-security/oidc/disable",
      "POST /api/auth/codexia/owner-security/oidc/remove",
      "POST /api/auth/codexia/owner-security/mcp-clients/set",
      "POST /api/auth/codexia/owner-security/mcp-clients/remove",
      "GET /api/auth/codexia/owner-security/members",
      "POST /api/auth/codexia/owner-security/members/invite",
      "POST /api/auth/codexia/owner-security/members/invitation-revoke",
      "POST /api/auth/codexia/owner-security/members/access",
      "POST /api/auth/codexia/owner-security/members/status",
      "POST /api/auth/codexia/owner-security/members/revoke-sessions",
      "GET /api/auth/codexia/member/mcp-clients",
      "POST /api/auth/codexia/member/mcp-clients/set",
      "POST /api/auth/codexia/member/mcp-clients/remove",
      "POST /api/auth/codexia/invitation/start",
      "GET /api/auth/codexia/setup/status",
      "POST /api/auth/codexia/setup/authorize",
      "POST /api/auth/codexia/setup/profile",
      "POST /api/auth/codexia/setup/complete"
    ],
    setupOnlyOfficialLibraryPaths: #[
      "GET /api/auth/codexia/setup/passkey/generate-register-options",
      "POST /api/auth/codexia/setup/passkey/verify-registration"
    ],
    setupOnlyOverlay: "packages/api/src/owner-setup.ts forwards these two requests to the official Better Auth passkey handler only after setup transaction, same-origin, secure transport, and pending-grant checks; their protocol schemas remain owned by Better Auth."
  },
  betterAuthMetadataPaths: #["/.well-known/oauth-authorization-server/api/auth"],
  reason: "Library-managed authentication operations and discovery metadata come from the official Better Auth generator; only Codexia-owned adapters are defined here."
})
@useAuth(BearerAuth | OwnerSessionCookie)
namespace Codexia.Http;
