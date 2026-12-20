# Access application・専用Policy・Service Token・Tag。共有policy本体は管理せず関連付けだけを持つ。

resource "cloudflare_zero_trust_access_tag" "codexia" {
  account_id = var.account_id
  name       = local.access_tag_name
}

# service_token_tag は再利用可能policy resourceのinclude/exclude/requireにのみ存在する。
resource "cloudflare_zero_trust_access_policy" "probe" {
  account_id = var.account_id
  name       = local.policy_names.probe
  decision   = "non_identity"
  include = [{
    service_token_tag = { key = local.service_token_scope_key, value = local.service_token_tags.probe }
  }]
  require = []
  exclude = []
}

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

resource "cloudflare_zero_trust_access_policy" "public_protocol" {
  count = var.public_protocol_enabled ? 1 : 0

  account_id = var.account_id
  name       = local.policy_names.public
  decision   = "bypass"
  include    = [{ everyone = {} }]
  require    = []
  exclude    = []
}

# 製品hostname全体。共有Allow policyは関連付けのみ（本体は変更しない）。
resource "cloudflare_zero_trust_access_application" "product" {
  account_id                = var.account_id
  name                      = "Codexia"
  type                      = "self_hosted"
  domain                    = var.product_hostname
  session_duration          = "8h"
  app_launcher_visible      = true
  allowed_idps              = length(var.allowed_idps) > 0 ? var.allowed_idps : null
  auto_redirect_to_identity = length(var.allowed_idps) == 1 ? true : null
  # Import後に false→null の差分を出さないため、Providerが実資源で観測する既定値を明示する。
  enable_binding_cookie    = false
  options_preflight_bypass = false
  tags                     = [cloudflare_zero_trust_access_tag.codexia.name]
  policies                 = [{ id = var.author_policy_id, precedence = 1 }]
}

# 識別プローブ経路。専用probe policy → 共有author policyの順。
resource "cloudflare_zero_trust_access_application" "probe" {
  for_each = local.identity_probes

  account_id                = var.account_id
  name                      = each.value.name
  type                      = "self_hosted"
  domain                    = "${var.product_hostname}${each.value.path}"
  session_duration          = "8h"
  app_launcher_visible      = false
  allowed_idps              = length(var.allowed_idps) > 0 ? var.allowed_idps : null
  auto_redirect_to_identity = length(var.allowed_idps) == 1 ? true : null
  enable_binding_cookie     = false
  options_preflight_bypass  = false
  tags                      = [cloudflare_zero_trust_access_tag.codexia.name]
  policies = [
    { id = cloudflare_zero_trust_access_policy.probe.id, precedence = 1 },
    { id = var.author_policy_id, precedence = 2 },
  ]
}

# 管理SSH。人のIdPを許可せずService Token tagの専用policyだけを通す。
resource "cloudflare_zero_trust_access_application" "management" {
  account_id                = var.account_id
  name                      = "Codexia management SSH"
  type                      = "self_hosted"
  domain                    = var.management_hostname
  session_duration          = "1h"
  app_launcher_visible      = false
  auto_redirect_to_identity = false
  enable_binding_cookie     = false
  options_preflight_bypass  = false
  tags                      = [cloudflare_zero_trust_access_tag.codexia.name]
  policies                  = [{ id = cloudflare_zero_trust_access_policy.ssh.id, precedence = 1 }]
}

# 公開OAuth/MCP経路。承認された遷移でのみ宣言し、無効化で自動的に削除候補になる。
resource "cloudflare_zero_trust_access_application" "public_protocol" {
  for_each = local.protocol_paths

  account_id                = var.account_id
  name                      = each.value.name
  type                      = "self_hosted"
  domain                    = "${var.product_hostname}${each.value.path}"
  app_launcher_visible      = false
  auto_redirect_to_identity = false
  enable_binding_cookie     = false
  options_preflight_bypass  = false
  tags                      = [cloudflare_zero_trust_access_tag.codexia.name]
  policies                  = [{ id = cloudflare_zero_trust_access_policy.public_protocol[0].id, precedence = 1 }]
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
