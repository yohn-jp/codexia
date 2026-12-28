# Codexia専用のremotely managed Tunnelとingress。

resource "cloudflare_zero_trust_tunnel_cloudflared" "codexia" {
  account_id = var.account_id
  name       = var.tunnel_name
  config_src = "cloudflare"

  lifecycle {
    # Tunnel ID は DNS・connector・Access の同一性。名前変更やimport差分による置換・削除を許さない。
    prevent_destroy = true

    precondition {
      condition     = var.product_hostname != var.management_hostname
      error_message = "The product and management hostnames must differ."
    }
  }
}

locals {
  product_service = "unix:/run/codexia-ingress.sock"

  # Access AUD は application の computed 属性。依存順序は参照から決まる。
  # 母集団は identity-probes.json のキーではなく probe の実インスタンス。通常の配備では for_each が全キーを
  # 展開するので backend/frontend の両方が揃う（欠落は config の precondition が止める）。個別 import 中は
  # State にある実インスタンスだけが対象になり、未採用キーの aud を引かない。
  ingress_probe_rules = [for key in sort(keys(cloudflare_zero_trust_access_application.probe)) : {
    hostname = var.product_hostname
    path     = local.identity_probes[key].tunnelPath
    service  = local.product_service
    origin_request = {
      http_host_header = var.product_hostname
      access = {
        required  = true
        team_name = var.team_name
        aud_tag = [
          cloudflare_zero_trust_access_application.probe[key].aud,
          cloudflare_zero_trust_access_application.product.aud,
        ]
      }
    }
  }]

  ingress_public_rules = [for key in sort(keys(local.protocol_paths)) : {
    hostname = var.product_hostname
    path     = local.protocol_paths[key].tunnelPath
    service  = local.product_service
    origin_request = {
      http_host_header = var.product_hostname
      access           = null
    }
  } if local.protocol_paths[key].tunnelPath != null]

  ingress_rules = concat(
    local.ingress_public_rules,
    local.ingress_probe_rules,
    [
      {
        hostname = var.product_hostname
        path     = null
        service  = local.product_service
        origin_request = {
          http_host_header = var.product_hostname
          access = {
            required  = true
            team_name = var.team_name
            aud_tag   = [cloudflare_zero_trust_access_application.product.aud]
          }
        }
      },
      {
        hostname = var.management_hostname
        path     = null
        service  = var.management_service
        origin_request = {
          http_host_header = null
          access = {
            required  = true
            team_name = var.team_name
            aud_tag   = [cloudflare_zero_trust_access_application.management.aud]
          }
        }
      },
      {
        hostname       = null
        path           = null
        service        = "http_status:404"
        origin_request = null
      },
    ],
  )
}

resource "cloudflare_zero_trust_tunnel_cloudflared_config" "codexia" {
  account_id = var.account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.codexia.id
  config = {
    ingress = local.ingress_rules
  }

  depends_on = [cloudflare_zero_trust_access_application.native]

  lifecycle {
    # 識別プローブは全経路がAccess必須でingressに載る。経路の欠落やAUDなしの規則は許さない。
    precondition {
      condition     = toset([for rule in local.ingress_probe_rules : rule.path]) == toset([for probe in values(local.identity_probes) : probe.tunnelPath])
      error_message = "Every identity probe must have its own Access-required ingress rule."
    }
  }
}

# connector token はOpenTofuのoutput（sensitive）から単一hostのcloudflaredへだけ渡す。
data "cloudflare_zero_trust_tunnel_cloudflared_token" "codexia" {
  account_id = var.account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.codexia.id
}
