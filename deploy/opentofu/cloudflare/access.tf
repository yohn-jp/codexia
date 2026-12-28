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
  tags                      = [cloudflare_zero_trust_access_tag.codexia.name]
  policies                  = [{ id = var.author_policy_id, precedence = 1 }]

  # 公開OAuth/MCP経路は、承認された遷移でだけ製品Applicationの公開パス上書きとして宣言する。
  # 上書きはsubpathを暗黙に含まない。boolの false はProviderがimport後にnullで観測するため、このfileでは宣言しない。
  destinations = [{
    type = "public"
    uri  = var.product_hostname
    overrides = length(local.parent_protocol_paths) > 0 ? [
      for key in sort(keys(local.parent_protocol_paths)) : { behavior = "public", path_pattern = local.parent_protocol_paths[key].path }
    ] : null
  }]

  lifecycle {
    precondition {
      condition     = length(local.parent_protocol_paths) <= 25
      error_message = "A destination accepts at most 25 public path overrides."
    }
  }
}

# Native業務経路はアプリ認可を要求する公開入口。親の公開パス上書きに収まらない経路だけをまとめる。
# 親の公開許可を先に確定し、途中中断でも次回の観測で既存の公開遷移を再開する。
resource "cloudflare_zero_trust_access_application" "native" {
  count                = var.public_protocol_enabled ? 1 : 0
  account_id           = var.account_id
  name                 = "Codexia ${var.repository_id} native-api"
  type                 = "self_hosted"
  domain               = "${var.product_hostname}${local.native_protocol_paths[sort(keys(local.native_protocol_paths))[0]].path}"
  app_launcher_visible = false
  tags                 = [cloudflare_zero_trust_access_tag.codexia.name]
  destinations         = [for key in sort(keys(local.native_protocol_paths)) : { type = "public", uri = "${var.product_hostname}${local.native_protocol_paths[key].path}" }]
  policies = [{
    name       = "Native API"
    decision   = "bypass"
    include    = [{ everyone = {} }]
    precedence = 1
  }]
  depends_on = [cloudflare_zero_trust_access_application.product]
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
  tags                      = [cloudflare_zero_trust_access_tag.codexia.name]
  policies = [
    { id = cloudflare_zero_trust_access_policy.probe.id, precedence = 1 },
    { id = var.author_policy_id, precedence = 2 },
  ]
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
