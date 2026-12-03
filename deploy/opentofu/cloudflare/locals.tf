locals {
  contract_directory = coalesce(var.contract_directory, "${path.module}/../../cloudflare")

  # 認定sourceの契約JSONが唯一の正本。ここへ経路やpathを複製しない。
  ui_routes        = jsondecode(file("${local.contract_directory}/ui-routes.json"))
  identity_probes  = jsondecode(file("${local.contract_directory}/identity-probes.json"))
  public_protocols = jsondecode(file("${local.contract_directory}/public-protocol-paths.json"))

  service_token_scope_key = "codexia-scope"

  service_token_tags = {
    probe          = "repo-${var.repository_id}-probe-codexia-production"
    ssh_bootstrap  = "repo-${var.repository_id}-ssh-codexia-bootstrap"
    ssh_production = "repo-${var.repository_id}-ssh-codexia-production"
  }

  # Access policyの識別は repository ID 由来の固定名。未知のpolicyを専用扱いで上書きしない。
  policy_names = {
    probe  = "Codexia ${var.repository_id} identity-probe"
    ssh    = "Codexia SSH (${var.repository_id})"
    public = "Codexia ${var.repository_id} public-protocol"
  }

  access_tag_name = "codexia-${var.repository_id}"

  protocol_paths = var.public_protocol_enabled ? local.public_protocols : {}

  # Workerへ向けるrouteと、Workerを通さず原点（Tunnel）へ直接向けるrouteの二種。
  worker_route_scripts = merge(
    { for path in local.ui_routes.originRoutes : "${var.product_hostname}${path}" => null },
    { for path in local.ui_routes.routes : "${var.product_hostname}${path}" => var.worker_name },
  )

  tunnel_cname = "${cloudflare_zero_trust_tunnel_cloudflared.codexia.id}.cfargotunnel.com"
}
