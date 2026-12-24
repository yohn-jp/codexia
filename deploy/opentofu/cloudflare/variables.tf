# Cloudflare の Account/Zone/hostname など配備先の identity は既定値を持たない。
# Bootstrap が運用者承認と認定sourceの照合を終えた値だけを渡す。

variable "state_passphrase_file" {
  description = "State/Plan暗号化passphraseの所有者限定ファイルのパス。内容のみが秘密でパスは秘密ではない。"
  type        = string
  nullable    = false
}

variable "account_id" {
  description = "運用者が承認したCloudflare Account ID。"
  type        = string
  nullable    = false
  validation {
    condition     = can(regex("^[0-9a-f]{32}$", var.account_id))
    error_message = "account_id must be a 32-character lowercase hexadecimal Cloudflare identifier."
  }
}

variable "zone_id" {
  description = "運用者が承認したCloudflare Zone ID。"
  type        = string
  nullable    = false
  validation {
    condition     = can(regex("^[0-9a-f]{32}$", var.zone_id))
    error_message = "zone_id must be a 32-character lowercase hexadecimal Cloudflare identifier."
  }
}

variable "repository_id" {
  description = "認定成果物の発行元GitHub repository ID。専用Policy名とService Token tagの由来。"
  type        = number
  nullable    = false
  validation {
    condition     = var.repository_id > 0 && floor(var.repository_id) == var.repository_id
    error_message = "repository_id must be a positive integer."
  }
}

variable "team_name" {
  description = "Cloudflare Zero Trust team name（<team>.cloudflareaccess.com の <team>）。"
  type        = string
  nullable    = false
  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.team_name))
    error_message = "team_name must be a DNS label."
  }
}

variable "product_hostname" {
  description = "製品公開hostname。"
  type        = string
  nullable    = false
  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,}$", var.product_hostname))
    error_message = "product_hostname must be a lowercase fully qualified hostname."
  }
}

variable "management_hostname" {
  description = "管理（SSH）hostname。製品APIやDBに依存させない。"
  type        = string
  nullable    = false
  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,}$", var.management_hostname))
    error_message = "management_hostname must be a lowercase fully qualified hostname."
  }
}

variable "author_policy_id" {
  description = "共有の再利用可能Allow policyのID。本体は管理せず、製品Access applicationへの関連付けだけを管理する。"
  type        = string
  nullable    = false
  validation {
    condition     = can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", var.author_policy_id))
    error_message = "author_policy_id must be a Cloudflare Access policy UUID."
  }
}

variable "allowed_idps" {
  description = "製品Access applicationに許可するIdP ID。空なら全IdP。"
  type        = list(string)
  default     = []
  nullable    = false
}

variable "public_protocol_enabled" {
  description = "公開OAuth/MCP経路のBypass applicationとingressを宣言するか。承認された遷移でのみtrueにする。"
  type        = bool
  default     = false
  nullable    = false
}

variable "worker_routes_enabled" {
  description = "通常WorkerへのrouteをOpenTofuが宣言するか。Workerへ向けるrouteは、そのWorkerに最初のversionが上がるまでCloudflareが作成させない（10019）。Bootstrapは未配備のあいだfalseにし、初回候補のupload後にtrueへ遷移させる。"
  type        = bool
  default     = true
  nullable    = false
}

variable "management_service" {
  description = "Tunnel connectorが管理SSHへ転送する先。"
  type        = string
  default     = "ssh://127.0.0.1:22"
  nullable    = false
}

variable "tunnel_name" {
  description = "Codexia専用のremotely managed Tunnel名。"
  type        = string
  default     = "codexia"
  nullable    = false
}

variable "worker_name" {
  description = "通常Workerの名前。Version・Assets・Deploymentは配備処理が所有し、ここでは空のWorkerとrouteだけを宣言する。"
  type        = string
  default     = "codexia-frontend"
  nullable    = false
}

variable "service_token_purposes" {
  description = "発行するAccess Service Tokenの用途。ローカル初回は公開経路の実観測用に probe だけを指定する。ssh_* は後続のActions復旧時にだけ指定する。"
  type        = set(string)
  default     = []
  nullable    = false
  validation {
    condition     = length(setsubtract(var.service_token_purposes, ["probe", "ssh_bootstrap", "ssh_production"])) == 0
    error_message = "service_token_purposes accepts only probe, ssh_bootstrap and ssh_production."
  }
}

variable "service_token_secret_versions" {
  description = "承認された rotation の対象 Service Token だけに、新しい client_secret_version を指定する。既存 Token の秘密は import で復元されないため、版を変えて新しい秘密を取得する。通常は空。"
  type        = map(number)
  default     = {}
  nullable    = false
}

variable "service_token_previous_secret_expires_at" {
  description = "rotation する Service Token の旧 client_secret の失効時刻（RFC3339）。client_secret_version を指定するときにプロバイダーが必須とする。rotation しない通常の実行では null。"
  type        = string
  default     = null
}

# 廃止した資源は、Stateのない新VMで実資源をimportして削除できるよう宣言を残す。指定するのはimportのときだけで、planでは常に空。
variable "retired_public_protocol_applications" {
  description = "importする廃止済みのパス別公開Applicationのキー。通常は空。"
  type        = set(string)
  default     = []
  nullable    = false
}

variable "retired_public_protocol_policy" {
  description = "廃止済みの公開Bypass Policyをimportする場合だけ true。"
  type        = bool
  default     = false
  nullable    = false
}

variable "contract_directory" {
  description = "認定sourceの deploy/cloudflare を指すディレクトリ。未指定ならリポジトリの正本を使う。"
  type        = string
  default     = null
}
