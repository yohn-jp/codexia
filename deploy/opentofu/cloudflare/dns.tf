# 製品・管理hostnameはどちらもTunnelへ向けるproxied CNAME。DNSは最後に追加される。

resource "cloudflare_dns_record" "product" {
  zone_id = var.zone_id
  name    = var.product_hostname
  type    = "CNAME"
  content = local.tunnel_cname
  proxied = true
  ttl     = 1
  comment = "Codexia product ingress"

  depends_on = [
    cloudflare_zero_trust_tunnel_cloudflared_config.codexia,
    cloudflare_workers_route.codexia,
  ]
}

resource "cloudflare_dns_record" "management" {
  zone_id = var.zone_id
  name    = var.management_hostname
  type    = "CNAME"
  content = local.tunnel_cname
  proxied = true
  ttl     = 1
  comment = "Codexia management ingress"

  depends_on = [cloudflare_zero_trust_tunnel_cloudflared_config.codexia]
}
