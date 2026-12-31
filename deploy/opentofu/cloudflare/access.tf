# Access application・専用Policy・Service Token・Tag。共有policy本体は管理せず関連付けだけを持つ。

resource "cloudflare_zero_trust_access_tag" "codexia" {
  account_id = var.account_id
  name       = local.access_tag_name
}

# service_token_tag は再利用可能policy resourceのinclude/exclude/requireにのみ存在する。
resource "cloudflare_zero_trust_access_policy" "ssh" {
  account_id = var.account_id
  name       = local.policy_names.ssh
  decision   = "non_identity"
  # include要素は必ず1つ。2用途のtagは同一値（locals.tf）。複数のservice_token_tag要素はProvider 5.29.0のApplication読み取りを落とす。
  include = [{
    service_token_tag = { key = local.service_token_scope_key, value = local.service_token_tags.ssh_production }
  }]
  require = []
  exclude = []
}

# 初回Owner登録の専用Pathだけを保護する。通常の製品APIはアプリの認証・認可、MCPはOAuthが所有する。
# resource名とidentity（ID・AUD）は維持し、登録専用APIが照合するAUDを変えない。
# Pathのdestinationはsubpathを含む。
resource "cloudflare_zero_trust_access_application" "product" {
  account_id                = var.account_id
  name                      = "Codexia"
  type                      = "self_hosted"
  domain                    = "${var.product_hostname}${local.owner_setup_paths[0]}"
  session_duration          = "8h"
  app_launcher_visible      = false
  allowed_idps              = length(var.allowed_idps) > 0 ? var.allowed_idps : null
  auto_redirect_to_identity = length(var.allowed_idps) == 1 ? true : null
  tags                      = [cloudflare_zero_trust_access_tag.codexia.name]
  policies                  = [{ id = var.author_policy_id, precedence = 1 }]
  destinations              = [for path in local.owner_setup_paths : { type = "public", uri = "${var.product_hostname}${path}" }]
}

# 管理SSH。人のIdPを許可せずService Token tagの専用policyだけを通す。
resource "cloudflare_zero_trust_access_application" "management" {
  account_id           = var.account_id
  name                 = "Codexia management SSH"
  type                 = "self_hosted"
  domain               = var.management_hostname
  session_duration     = "1h"
  app_launcher_visible = false
  tags                 = [cloudflare_zero_trust_access_tag.codexia.name]
  policies             = [{ id = cloudflare_zero_trust_access_policy.ssh.id, precedence = 1 }]
}

# 秘密値はimportで復元されない。ローカル初回は用途を指定しない。
resource "cloudflare_zero_trust_access_service_token" "purpose" {
  for_each = var.service_token_purposes

  account_id = var.account_id
  name       = "codexia-${var.repository_id}-${replace(each.key, "_", "-")}"
  tags       = { (local.service_token_scope_key) = local.service_token_tags[each.key] }
  # 版を変えたときだけ、プロバイダーが新しい client_secret を返す（承認された rotation）。未指定なら現在の版を保つ。
  client_secret_version             = lookup(var.service_token_secret_versions, each.key, null)
  previous_client_secret_expires_at = contains(keys(var.service_token_secret_versions), each.key) ? var.service_token_previous_secret_expires_at : null
}

# 廃止資源（import-contract.json の retired）。import直後のplanで削除されるため、同定に使う属性だけを持つ。
resource "cloudflare_zero_trust_access_policy" "public_protocol" {
  count = var.retired_public_protocol_policy ? 1 : 0

  account_id = var.account_id
  name       = "Codexia ${var.repository_id} public-protocol"
  decision   = "bypass"
  include    = [{ everyone = {} }]
}

resource "cloudflare_zero_trust_access_application" "public_protocol" {
  for_each = var.retired_public_protocol_applications

  account_id = var.account_id
  name       = local.public_protocols[each.key].name
  type       = "self_hosted"
  domain     = "${var.product_hostname}${local.public_protocols[each.key].path}"

  # 使用中のPolicyは削除できないため、削除はApplicationを先にする。
  depends_on = [cloudflare_zero_trust_access_policy.public_protocol]
}
