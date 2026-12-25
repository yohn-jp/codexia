output "tunnel_id" {
  value = cloudflare_zero_trust_tunnel_cloudflared.codexia.id
}

output "tunnel_token" {
  description = "単一host cloudflared connector用の秘密。標準出力・ログ・永続領域へ出さない。"
  value       = data.cloudflare_zero_trust_tunnel_cloudflared_token.codexia.token
  sensitive   = true
}

output "access_aud" {
  description = "Access applicationのAUD（配備先identity照合用。秘密ではない）。"
  value = merge(
    { product = cloudflare_zero_trust_access_application.product.aud, management = cloudflare_zero_trust_access_application.management.aud },
    { for key, app in cloudflare_zero_trust_access_application.probe : "probe:${key}" => app.aud },
  )
}

output "service_token_credentials" {
  description = "Service Tokenのclient_id/client_secret。Bootstrapが対象のGitHub Environment Secretsへ直接登録する。"
  value = {
    for purpose, token in cloudflare_zero_trust_access_service_token.purpose :
    purpose => {
      client_id                         = token.client_id
      client_secret                     = token.client_secret
      client_secret_version             = token.client_secret_version
      previous_client_secret_expires_at = token.previous_client_secret_expires_at
    }
  }
  sensitive = true
}
