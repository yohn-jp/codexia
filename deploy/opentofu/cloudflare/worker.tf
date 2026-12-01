# 通常Workerの同一性とroute。Version・Assets・Deploymentは認定済みの配備処理が所有するため、
# ここでは空のWorker（workers.dev subdomainとpreviewは無効）だけを宣言し、コード・assetsは一切持たない。

resource "cloudflare_worker" "frontend" {
  account_id = var.account_id
  name       = var.worker_name
  subdomain = {
    enabled          = false
    previews_enabled = false
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_workers_route" "codexia" {
  for_each = local.worker_route_scripts

  zone_id = var.zone_id
  pattern = each.key
  # null はWorkerを通さず原点（Tunnel）へ向けるroute。
  script = each.value == null ? null : cloudflare_worker.frontend.name
}
