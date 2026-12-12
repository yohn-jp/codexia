# ローカルBootstrap：Cloudflare実環境成立性の検証証跡

- 種別：受入証拠（非規範・単発の履歴記録。設計正本、製品の受入認定、CIの代替ではない）
- 対象：Gate A、PR #1141、検証開始時のPR HEAD `31a5f1aaf3efb1e0e92dc812d7eff39b7a33e3b5`
- 観測日：2026-12-01〜02（JST）。運用者が専用の試験名・hostnameで実施した手動試験の端末出力を集約した。実際のAccount/Zoneは運用者の既存環境であり、別Accountの存在を仮定しない。
- 設計の権威：[ローカルBootstrapとOpenTofu・PostgreSQL IaC設計](../../docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc)。
- 環境：運用者申告 Ubuntu 26.04.1 LTS x86-64、Node 24.23.0、OpenTofu 1.13.11、公式 `cf@1.0.0-rc.7`、`cloudflare/cloudflare` Provider 5.29.0。Provider初期化時の署名済み表示を確認。VM上の全バイナリのprovenanceの完全検証を意味しない。
- 証跡には運用者のAccount/Zone/hostname、実資源ID、資格情報、State/Plan本体、OAuthプロファイルを含めない。権限グループIDは公開のAPI catalog識別子のみ。独立した第三者による再実行ではない。

## 1. 結果

| 項目 | 判定 | 観測 |
| --- | --- | --- |
| 公式Device Flow | PASS | 隔離HOMEでブラウザー同意後、Accountの取得に成功。keyring無しのVMで公式cfが平文OAuth保存を警告、設定ファイルmode 0600を観測 |
| OAuthからAccount API Tokenを発行 | PASS | 有限期限、status active、provisioner_type=com.cloudflare.api.oauthtoken、応答の秘密値フィールドは value、idを取得 |
| Providerへの資格連携 | PASS | 子プロセスのCLOUDFLARE_API_TOKENでProviderが実APIを読み取った。OAuthの内部資格をProviderへ渡していない |
| 16権限グループの委譲 | PASS（組合せ） | Account 11・Zone 5のグループで発行、9種類のdata source読取と専用資源のCRUDを実施。個別権限の必要十分性・権限欠落時の全拒否は未証明 |
| 作成・読取・冪等性 | PASS | 9 create、初回State暗号化、再Plan no-op |
| 構成更新 | PASS | DNS comment、Tunnel ingress、Worker応答の3 in-place update、0 create/delete、再Plan no-op |
| Import | PARTIAL | 別の隔離Stateへ全9件をimport、同一の資源IDを観測。再Planは0 create / 2 update / 0 delete。Import側でapply/destroyしていない |
| Access実認可 | PASS | Token単体410、Token＋一致Tag 410、資格無し403、不正Secret 403、正しいToken＋不一致Tag 403（収束後） |
| Access伝播 | PASS（観測点） | 不一致は最初の403が3秒、3連続403が7秒。一致復元は最初の410が2秒、3連続410が6秒 |
| 共有Policy非干渉 | PASS（試験用共有相当資源） | 独立reusable policyを新規作成、Appだけを更新して追加・解除。APIで関連付けとPolicy本体の選択属性が不変であることを確認 |
| Cleanup | PASS | 10 state resource削除、State空、8種類のAPI listで試験資源の残存無し。Tunnelはis_deleted=falseで確認 |
| 管理Tokenの失効 | PASS | destroy後にcfで削除、旧Tokenでverify HTTP 401。最終Token応答ファイルを削除 |
| PostgreSQL 17の実VM／pg backend | 未実施 | Cloudflare試験のStateはローカル暗号化State。Ubuntu 26.04上の既存Podman PG17構成を用いた試験は別途必要 |

## 2. 認証、権限、CLIの実測条件

公式CLIの公開コマンドを使用した。初回Device Flow後、必要なscopeを増やし再同意した。以下は成功した試験のscope集合であり、最小scope集合の証明ではない。実装時に固定版の公開catalogと実grantを照合する。

```sh
cf auth login --force --device --no-browser --scopes \
  account_api_tokens:create account:read account-settings.read zone.read \
  dns.read dns.write dns_records:read dns_records:edit \
  argotunnel.read argotunnel.write \
  teams-connector-cloudflared.read teams-connector-cloudflared.write \
  access.read access.write access:read access:write \
  access-service-token.read access-service-token.write \
  access-tag.read access-tag.write \
  workers-routes.read workers-routes.write \
  workers-scripts.read workers-scripts.write workers_scripts:write
cf accounts tokens permission-groups list
cf accounts tokens create --name "<試験名>" --policies @policies.json --expires-on "<有限期限>"
cf accounts tokens verify
cf accounts tokens delete "<token-id>" --force
```

- 発行前はambientなAPI Tokenを除去し、OAuth経路を使用。 `CLOUDFLARE_ACCOUNT_ID` を明示。実際の発行応答をmode 0600相当のファイルで保護し、値を表示せず `(.result // .).value` と `(.result // .).id` を取得した。製品Bootstrapは秘密値を永続ファイルへ不要に保存しない。
- `is_selectable: false` のグループでも発行できた。Account Settings Read単独の発行・削除を確認し、その後16グループの組合せで実APIを使用できた。UI向けの選択可否フラグだけで委譲不可と判定しない。最終的には実発行・実APIの認可で判定する。
- `cf accounts tokens verify` の終了コードだけで有効性を判定しない。期限切れでもstatus=expiredを返す観測があり、実際に期限切れTokenによるapplyが失敗した。statusと期限を検査し、失効した資格での保存Plan再利用を避ける。
- 実測されたread data source：Account、DNS、Tunnel、Access Application、Policy、Service Token、Tag、Worker scripts、Worker routes。後続の実資源操作で組合せとして書込み権限も成立。

### 発行ポリシーで使用した権限グループ

| 資源境界 | グループ | ID |
| --- | --- | --- |
| Account | Account Settings Read | c1fde68c7bcc44588cbb6ddbc16d6480 |
| Account | Cloudflare One Connector: cloudflared Read | c1968d31028d4239976ec3bc4750bbf6 |
| Account | Cloudflare One Connector: cloudflared Write | 037b9e348b3b42d4b46ea2fcb1cfb3e7 |
| Account | Access: Apps and Policies Read | 7ea222f6d5064cfa89ea366d7c1fee89 |
| Account | Access: Apps and Policies Write | 1e13c5124ca64b72b1969a67e8829049 |
| Account | Access: Service Tokens Read | 91f7ce32fa614d73b7e1fc8f0e78582b |
| Account | Access: Service Tokens Write | a1c0fec57cf94af79479a6d827fa518c |
| Account | Access: Tags Read | f6f99815bf8f4f7abffe6bc73873a5b9 |
| Account | Access: Tags Write | d320e35958c845c89e69098a4ea38f64 |
| Account | Workers Scripts Read | 1a71c399035b4950a1bd1466bbe4f420 |
| Account | Workers Scripts Write | e086da7e2179491d91ee5f35b3ca210a |
| Zone | Zone Read | c8fed203ed3043cba015a93ad1616f1f |
| Zone | DNS Read | 82e64a83756745bbbb1c9c2701bf816b |
| Zone | DNS Write | 4755a26eedb94da69e1066d98aa820be |
| Zone | Workers Routes Read | 2072033d694d415a936eaeb94e6405b8 |
| Zone | Workers Routes Write | 28f4b596e7d643029c524985477ae49a |

2026-12-12のAccount API Token権限カタログ再観測（GET `/accounts/{account_id}/tokens/permission_groups`、437件、ID重複なし）で、上表のAccess系6件の名称をコロン付きの現行名称へ訂正した。IDとscopeは従来の記録と一致。必要14件は全て一意に存在し、Workers Scripts WriteとDNS Writeのみ `is_selectable: false`。今回の再観測は読取のみで、Token発行・個別endpoint認可は未検証。

発行時は `effect: allow` とし、Accountグループは `{"com.cloudflare.api.account.<account-id>":"*"}`、Zoneグループは `{"com.cloudflare.api.account.zone.<zone-id>":"*"}` の別ポリシーへ分離した。IDは観測時のcatalog値。実装の不変ハードコードを要求しない。

## 3. Providerの資源操作

| Terraform資源型 | 試験内容 |
| --- | --- |
| cloudflare_zero_trust_tunnel_cloudflared | config_src=cloudflare |
| cloudflare_zero_trust_tunnel_cloudflared_config | catch-all http_status:404 → http_status:503 |
| cloudflare_dns_record | proxied CNAME → Tunnel、comment更新 |
| cloudflare_zero_trust_access_tag | Application tag |
| cloudflare_zero_trust_access_service_token | duration=1h、tags={purpose=試験名} |
| cloudflare_zero_trust_access_policy | reusable、decision=non_identity、include.service_token.token_id と require.service_token_tag.key/value |
| cloudflare_zero_trust_access_application | self_hosted、専用hostname、policies=[{id,precedence}]、tags |
| cloudflare_workers_script | 通常Worker、最小module、404 → 410 |
| cloudflare_workers_route | 専用hostname/* |

初回から標準 `key_provider "pbkdf2"` と `method "aes_gcm"`、保護ファイルの `trimspace(file(...))` を使い、state/planのmethodを指定。暗号化Stateに `encrypted_data` が存在することを確認した。初回9資源作成後と3資源更新後のPlanはいずれもno-op。

Importは別ディレクトリ・別Stateで、同じ暗号化方式のまま実資源を9件importした。Import先のPlanは次の差分を報告した。

- Access Application：`auto_redirect_to_identity`、`enable_binding_cookie`、`options_preflight_bypass` が false → null。
- Access Service Token：`client_secret`（sensitive）、`client_secret_version=1` の追加、`enabled`、`expires_at` 等がapply後未知。
- 資源のcreate/delete/replaceは0。Import後no-op、AUDの独立比較、Secretの復元・rotationの実動作は証明していない。既存Service Tokenの秘密はimportにより復元できたとみなさない。差分の無条件applyや自動rotationは行わず、正本のidentity照合と安全停止／独立承認に従う。

Tunnel configには「This resource cannot be destroyed from Terraform」というProvider警告が出た。最終destroyで親Tunnelの非アクティブ化とStateの消去を確認したが、Ingress単体の物理削除までは主張しない。

## 4. Access認可と反映の収束

実際のHTTPS要求に `CF-Access-Client-Id` と `CF-Access-Client-Secret` を与え、HTTP 410を試験Workerの到達、403を拒否として観測した。Secretを端末に出さず、curlの標準入力から設定を渡した。Service Tokenのmetadataは enabled=true、client_secret_version=1、client_id長39、client_secret長54、新形式cfastを観測した。

当初は資格の有無にかかわらず403だった。運用者が固有のセキュリティルールを解除した後、正しい資格で410を確認した。個別ルールの原因特定は実施していない。利用者のWAF等はCodexiaの管理対象外とし、例外の自動作成・既存ルール変更を要求しない。

| 条件 | HTTP |
| --- | --- |
| Token単体 | 410 |
| Token＋一致Tag | 410 |
| 資格無し | 403 |
| 不正Secret | 403 |
| 正しいToken＋不一致Tag（反映後） | 403 |
| 一致Tag復元（反映後） | 410 |

初回の即時判定では、不一致Tagのapply直後に410、復元直後に403となった。再試験でコントロールプレーンとデータプレーンの時間差を観測した。

```text
=== Denial convergence ===
  0s HTTP 410 (expected 403)
  3s HTTP 403 (expected 403)
  5s HTTP 403 (expected 403)
  7s HTTP 403 (expected 403)
PASS: Converged in 7s
=== Allow convergence ===
  0s HTTP 403 (expected 410)
  2s HTTP 410 (expected 410)
  4s HTTP 410 (expected 410)
  6s HTTP 410 (expected 410)
PASS: Converged in 6s
No changes. Your infrastructure matches the configuration.
PASS: Tag enforcement and propagation
```

試験では2秒間隔・最大120秒・連続3回一致を採用した。固定時間待機ではなく、実認可が期待状態へ収束することを確認する根拠となる。測定は当該経路の一例であり、120秒や2〜3秒がベンダー保証または製品の確定timeoutではない。別の有効TokenでTagだけが一致する場合、複数includeのOR境界、実SSH/Tunnel接続、製品の認証受入は未実施。

## 5. 共有Policyの切り離しと後片付け

共有Policyを模した別の試験専用reusable policyを作成し、そのIDでApplicationへの追加／解除を実施。各PlanでApplicationだけのin-place updateを許可し、APIで関連Policy IDが2件→専用1件となることを確認した。解除前後の共有Policyのid/name/decision/include/require/exclude/reusableの正規化snapshotは一致し、最終Planはno-op。実際の既存共有Policyは変更していない。

```text
Apply complete! Resources: 1 added, 0 changed, 0 destroyed.
Apply complete! Resources: 0 added, 1 changed, 0 destroyed.
Apply complete! Resources: 0 added, 1 changed, 0 destroyed.
PASS: Shared policy preserved
Apply complete! Resources: 0 added, 0 changed, 10 destroyed.
PASS: No active test resources remain
Revoked token verification: HTTP 401
PASS: ALL CLOUDFLARE LIVE TESTS COMPLETED
```

destroyのPlanでは試験専用10アドレスのdeleteのみを許可し、元のStateで実施。Stateが空となり、DNS、route、Worker、App、Policy、Service Token、Tag、active TunnelのAPI list照合8件が成功。管理Tokenの削除は必ずdestroy・残存確認の後。旧Tokenのverify HTTP 401を確認した。隔離OAuthプロファイル・import用State・保存Plan・鍵・その他の過去Tokenの完全な消去および利用者固有ルールの復元は、この最終出力からは確認できない。

## 6. 残存事項と引渡し

Cloudflare実環境での運用者立会いによる今回の試験は終了。追加の手動Cloudflare試験は要求しない。Gate A全体の承認や製品の本番受入ではない。

- Claude Cloud側でUbuntu 26.04 x86-64、rootless Podman、既存固定digestのPostgreSQL 17 OCI、実Unix Socketのpg backendを検証する。Cloudflareアカウントは不要。隔離した使い捨て環境のみを使用し、実VM相当を用意できなければBLOCKEDとして明記する。
- 既存の `scripts/verification/infrastructure/state-backend-feasibility.mjs` の観測項目を活用し、SCRAM、role/DB分離、初回暗号化、no-op、host lock→state lock、並行実行拒否、再起動・接続断・退避復旧・鍵喪失、秘密残存を検証する。既観測のPG再起動時advisory lock喪失を成功に読み替えない。
- 実測から導出する設計条件は所有正本へ情報を失わず反映し、実行ログや日付・PR番号は正本へ埋め込まない。Import差分、cf RC例外、OAuth平文プロファイルの取扱い、固定版の供給元検証は未決／未証明として残す。Provider署名済みインストールの実測と供給元署名連鎖の完全な検証を区別する。
- B以降の本番実装・マージは別途判断。Gate Aの結果を全項目PASSと表示しない。
