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
  # Access AUD は application の computed 属性。依存順序は参照から決まる。
  ingress_probe_rules = [for key in sort(keys(local.identity_probes)) : {
    hostname = var.product_hostname
    path     = local.identity_probes[key].tunnelPath
    service  = var.product_service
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
    service  = var.product_service
    origin_request = {
      http_host_header = var.product_hostname
      access           = null
    }
  }]

  ingress_rules = concat(
    local.ingress_public_rules,
    local.ingress_probe_rules,
    [
      {
        hostname = var.product_hostname
        path     = null
        service  = var.product_service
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
}

# connector token はOpenTofuのoutput（sensitive）から単一hostのcloudflaredへだけ渡す。
data "cloudflare_zero_trust_tunnel_cloudflared_token" "codexia" {
  account_id = var.account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.codexia.id
}
