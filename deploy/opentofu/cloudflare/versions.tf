terraform {
  # 固定版は deploy/opentofu/supply/manifest.json が所有する。ここは実行時の取り違え防止の下限・上限のみ。
  required_version = "~> 1.13.11"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "5.29.0"
    }
  }

  # State・Planは最初の書込みから暗号化する。passphrase は所有者限定ファイルの内容だけが秘密であり、
  # パス（変数）は秘密ではない。鍵はargv・環境・HCL・State・Plan・キャッシュ・出力へ残らない。
  encryption {
    key_provider "pbkdf2" "state" {
      passphrase = trimspace(file(var.state_passphrase_file))
    }
    method "aes_gcm" "state" {
      keys = key_provider.pbkdf2.state
    }
    state {
      method = method.aes_gcm.state
    }
    plan {
      method = method.aes_gcm.state
    }
  }

  # 接続先は環境変数 PG_CONN_STR（Unix Socketの host=、sslmode=disable、Role名のみ。パスワードを含めない）で渡し、
  # パスワードは PGPASSFILE が指す所有者限定ファイルから libpq 互換で読む。
  backend "pg" {
    schema_name = "tofu"
  }
}

provider "cloudflare" {
  # 資格は子プロセス環境の CLOUDFLARE_API_TOKEN のみ。HCL・変数・Stateに置かない。
}
