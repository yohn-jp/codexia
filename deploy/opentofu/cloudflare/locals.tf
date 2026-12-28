locals {
  contract_directory = coalesce(var.contract_directory, "${path.module}/../../cloudflare")

  # 認定sourceの契約JSONが唯一の正本。ここへ経路やpathを複製しない。
  ui_routes        = jsondecode(file("${local.contract_directory}/ui-routes.json"))
  identity_probes  = jsondecode(file("${local.contract_directory}/identity-probes.json"))
  public_protocols = jsondecode(file("${local.contract_directory}/public-protocol-paths.json"))

  service_token_scope_key = "codexia-scope"

  service_token_tags = {
    probe = "repo-${var.repository_id}-probe-codexia-production"
    # SSHの2用途は同じtagを共有する。policyのinclude要素を1つにするため（Provider 5.29.0は、同じ型のservice_token_tag要素が
    # 2つ以上あるpolicyを持つAccess applicationの読み取りでクラッシュする）。
    ssh_bootstrap  = "repo-${var.repository_id}-ssh-codexia"
    ssh_production = "repo-${var.repository_id}-ssh-codexia"
  }

  # Access policyの識別は repository ID 由来の固定名。未知のpolicyを専用扱いで上書きしない。
  policy_names = {
    probe = "Codexia ${var.repository_id} identity-probe"
    ssh   = "Codexia SSH (${var.repository_id})"
  }

  access_tag_name = "codexia-${var.repository_id}"

  protocol_paths        = { for key, route in local.public_protocols : key => merge({ nativeAccess = "parent" }, route) if var.public_protocol_enabled }
  parent_protocol_paths = { for key, route in local.protocol_paths : key => route if route.nativeAccess != "standalone" }
  native_protocol_paths = { for key, route in local.protocol_paths : key => route if route.nativeAccess == "standalone" }

  # Workerへ向けるrouteと、Workerを通さず原点（Tunnel）へ直接向けるrouteの二種。
  worker_route_scripts = merge(
    { for path in local.ui_routes.originRoutes : "${var.product_hostname}${path}" => null },
    var.worker_routes_enabled ? { for path in local.ui_routes.routes : "${var.product_hostname}${path}" => var.worker_name } : {},
  )

  tunnel_cname = "${cloudflare_zero_trust_tunnel_cloudflared.codexia.id}.cfargotunnel.com"
}
