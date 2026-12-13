# ローカルBootstrap運用手順

この手順は、専用Ubuntu 26.04 x86-64 VMにCodexiaを初回配備し、R4基盤準備からR5 Owner登録の引渡しまでを一度の対話実行で進める方法を説明します。Owner登録が完了した後は、もう一度起動してR5有効化準備からR6通常稼働まで進めます。起動入口は共通の `codexia-bootstrap` で、配備・認定・承認の正本は[ローカルBootstrap/OpenTofu設計](../../../docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc)です。

このREADMEは操作手順です。本番受入の証拠ではありません。実Cloudflare、実VM、利用者ブラウザー、独立復元の受入はそれぞれの正本に従って別に確認します。

## 必要なもの

- Ubuntu 26.04 x86-64の専用VMと、独立確認したSSH host keyで接続できる運用者アカウント。運用者はrootやサービスアカウント `codexia` ではなく、sudoを使えます。
- 対象リポジトリ（`<owner>/codexia`）の公開Bootstrap Release（`bootstrap-vX.Y.Z`の署名済み `.deb`）と、署名済みの製品配備Manifest。
- 公開HTTPS origin、SSH管理用hostname、Ownerが確認したage公開受信者鍵。

Bootstrapは `--repository <owner>/codexia`（必須）と署名済みReleaseからrepository identityを照合し、実行主体からservice home・UID・GIDを確認します。Cloudflare Account/ZoneとAccess policyは公式Device Flowで観測します。固定値のCloudflare IDや手動tokenは不要です。

## 1. 導入して起動する

独自のインストーラーはありません。公式ツールの標準コマンドだけを使います。独立確認したSSH host keyの接続で、運用者として端末付きで（`ssh -t`）実行します。mutable な `main` を `curl | sudo bash` で実行する経路は使いません。`<owner>`、`X.Y.Z`、`<sha>`（Release tagが指す保護main上のcommit。Releaseページで独立に確認した値）、`<repository-id>`/`<owner-id>`（GitHub上で独立に確認した数値ID）は読み替えます。

```bash
# 1. 取得: 匿名で取得できる。検証に使う gh はUbuntuアーカイブ（aptの署名）から導入する
sudo apt-get install -y gh ca-certificates curl
dir="$(mktemp -d)" && cd "$dir"
base=https://github.com/<owner>/codexia/releases/download/bootstrap-vX.Y.Z
curl -fLO "$base/codexia-bootstrap_X.Y.Z_amd64.deb" -O "$base/codexia-bootstrap_X.Y.Z_amd64.deb.sigstore.json"

# 2. 検証: repository・署名workflow（保護main上）・source SHA・自己ホストRunner拒否。出力のIDを独立確認した値と比べる
gh attestation verify codexia-bootstrap_X.Y.Z_amd64.deb --bundle codexia-bootstrap_X.Y.Z_amd64.deb.sigstore.json \
  --repo <owner>/codexia --signer-workflow <owner>/codexia/.github/workflows/bootstrap-package-release.yml \
  --source-ref refs/heads/main --source-digest <sha> --deny-self-hosted-runners \
  --jq '.[0].verificationResult.signature.certificate | "\(.sourceRepositoryIdentifier) \(.sourceRepositoryOwnerIdentifier)"'   # 期待: <repository-id> <owner-id>

# 3. 導入: 検証した同じファイルをaptへ渡す。サービスアカウントとhost.lockが無い初回は排他の対象がない
sudo apt-get install -y ./codexia-bootstrap_X.Y.Z_amd64.deb

# 4. 起動: 承認付きの起動前提の準備（下記）から対話Bootstrapまで進む
sudo codexia-bootstrap run --repository <owner>/codexia
```

`sudo codexia-bootstrap run` は、サービスアカウント `codexia` が未作成の空VMでも到達できる運用者の特権起動入口です。パッケージの導入ではホストを変えません。`run` が次を順に行い、承認前には何も変更しません。承認しなければその時点で停止し、再実行で再開できます。

1. sudoがsudo-rsの場合だけ、期限付きsudoers（NOTAFTER）を扱えるsudo.wsへの切替を、明示承認の後に行います（sudo-rsは削除しません）。
2. サービスアカウント `codexia`（契約のuid/gid）が無い場合だけ、明示承認の後に作成します。契約のuid/gid・名前が他の主体に使われていれば変更せず停止します。
3. 実行時ディレクトリ（`/run/user/<uid>`）に必要なlingerと、固定版のAnsible（既存の `python-env.sh`）を用意します。その他のホスト構成は既存のAnsible R4が行います。
4. 既存の特権起動境界の配下で対話Bootstrapを起動します。公開origin、管理hostname、Cloudflare Account/Zone、Access policyは対話で入力・選択します。

**更新・削除・再導入**は、host.lockを保持した状態でaptへ渡します。稼働中の配備が保持していれば何も変えずに終了コード75で停止し、dpkgの途中で配備と混在しません。排他を介さない直接の `apt`/`dpkg` の更新・削除は、preinst/prermが既存のhost.lock検証器で保持を確認できないため拒否されます。サービスアカウントまたはhost.lockが未作成の間は競合する配備が存在しないため、そのまま通ります。

```bash
lock="$(getent passwd codexia | cut -d: -f6)/.local/state/codexia-deploy/host.lock"
sudo sh -c 'if [ -e "$1" ]; then exec 9<"$1" && flock -n 9 || exit 75; fi; shift; CODEXIA_HOST_LOCK_HOLDER_PID=$$ exec apt-get -y "$@"' sh "$lock" install ./codexia-bootstrap_X.Y.Z_amd64.deb   # 削除は install の代わりに remove codexia-bootstrap
```

中断しても、同じ手順を再実行すれば再観測して続行します。dpkgはパッケージ全体の原子的更新を保証しないため、中断後に `doctor` が `package.integrity` を要対応と表示した場合は、署名確認済みの同じ `.deb` を排他付きaptで再導入して標準の回復を行います。DB・State・資格・原稿・稼働中の製品はパッケージ操作の対象外です。

## 2. 起動条件だけを確認する（任意）

導入後は、読取り専用の `doctor` と、構成を変更しない `plan` を単独で実行できます。

```bash
sudo -u codexia -H /usr/bin/codexia-bootstrap doctor
```

`doctor` は読取り専用で、実行環境の不足と次の操作を表示します。端末では `✓ 済` `… 未実施` `✗ 要対応` `? 不明` と末尾の「次の操作」で示します（リダイレクト時は従来の `[OK]` 形式）。`… 未実施` は後続段階が作る状態である場合があります。`✗ 要対応` や `? 不明` があれば、表示された対応を済ませてから続けます。

必要なら `plan` で現在の観測と差分を先に読み取れます。`run` 自体も各段階の直前に新しい観測とPlanを表示します。

```bash
sudo -u codexia -H /usr/bin/codexia-bootstrap plan \
  --repository <owner>/codexia --release-tag <製品配備Manifestのtag> \
  --public-origin https://<public-host> \
  --management-hostname <ssh-host>
```

`plan` は配備資源（DNS・Tunnel・Access・Worker・State・VM構成）を変更しません。ただし観測のため、Cloudflare上に観測専用（Read系権限のみ・有限期限）の一時Account API Tokenを**実際に作成**し、終了時に失効します。作成の直前に目的・対象Account/Zone・権限・期限を表示し、既定拒否で承認を求めます。拒否・権限不足・発行結果不明のときは「資源なし」「変更なし」とは判断せず停止します。発行応答の喪失や失効を確認できない場合は、残存の可能性・Token名・最終有効期限・対処（Cloudflareのaccount token一覧で確認）を表示します。`doctor` はTokenを発行しません。`run` の承認は別です。

## 3. R4からOwnerへの引渡しまで実行する

1の一行がこの段階まで起動します。中断後は同じ一行を再実行するか、運用者の SSH セッションから共通入口を sudo で直接起動できます。入口は署名済みの製品配備Manifestと導入済みパッケージの整合を確認します。

```bash
sudo /usr/bin/codexia-bootstrap run \
  --repository <owner>/codexia --release-tag <製品配備Manifestのtag> \
  --public-origin https://<public-host> \
  --management-hostname <ssh-host>
```

この対話実行では、新しい観測に基づき、R4基盤準備、Cloudflare収束、connector配置、R5 Frontend公開、Owner登録の引渡しまでを順に案内します。各変更には個別のPlanと既定拒否の承認があります。R4でAnsibleが必要な直前には、Bootstrap上の承認に加えて運用者本人が特権段階を承認します。期限付きsudoersはそのAnsible段階のためだけに作られ、実行後に撤去・検証されます。認証、OpenTofu、Plan待ち、R5/R6に包括sudoは付与されません。

初回にCloudflare認証が必要な場合、公式Device Flowのverification URL、user code、有効期限が別々に表示されます。URLをブラウザーで開き、表示された公式codeを使って対象と要求権限を確認してください。Bootstrap独自の承認コードを転記する操作はありません。通常の一回の実行内では、工程の境界や入力誤りを理由に再認証しません。期限切れや失効を観測した場合は理由を表示します。

共有Allow policy候補は条件（include/require/exclude）を確認して、カーソルまたは番号で選択します。無効番号は同じ画面で再入力できます。変更承認は既定Noです。画面の「変更する内容」「変更しないもの」「現在の観測」「必要な承認」を確認し、`y` で承認、`n` またはEnterで拒否します。`y` を押すとEnterなしで確定します。内部digestは承認対象に拘束され、入力・転記は不要です。候補やPlanが変わると以前の承認は使えません。

R5 Owner登録開始では、本人が確認した `age1…` 公開受信者鍵を入力します。承認画面で受取人と対象を確かめてください。Bootstrapは暗号化した一回限りのOwner grantを作り、保護されたhandoff先を表示します。秘密鍵や平文登録keyをVM、URL、shell history、Issue、ログへ置かないでください。Owner本人がhandoffを受け取り、公開originの `/console/setup` でPasskey登録を完了します。

完了表示が「Ownerへの引渡しを確認しました。登録待ちです」となったら、owner enrollmentの段階は完了です。R6通常稼働はまだ開始していません。

## 4. 登録後にR6まで進める

OwnerがPasskey登録を完了した後、1の一行をもう一度実行するか、サービスアカウントで共通入口を起動します。

```bash
sudo -u codexia -H /usr/bin/codexia-bootstrap run \
  --repository <owner>/codexia --release-tag <製品配備Manifestのtag> \
  --public-origin https://<public-host> \
  --management-hostname <ssh-host>
```

実観測に基づき、R5 Owner有効化準備とR6通常Backend稼働を別々のPlan・承認で進めます。既存Ownerを確認し、登録専用Backendを閉じてから通常Backendを有効化します。Owner登録grantは再発行しません。終了時の後始末が `VERIFIED` であり、再観測でR6が収束していることを確認します。

## 中断、拒否、再開

- 空欄、取消、EOF、既定No、無効な候補番号は変更承認になりません。入力形式の誤りは同じ画面で再入力できます。
- Ctrl+C、SIGTERM、SIGHUP、SSH切断は新しい操作を止め、進行中の処理を安全な終了点まで待ってから資格を後始末します。中断後は表示された終了状態、後始末、host lockを確認してください。
- `UNKNOWN`、資格後始末の不明、または残存host lockでは並行runを始めません。表示された対応を確認し、同じ対象・Releaseで共通入口を再実行します。R4 が途中の場合は運用者から sudo で起動します。既存DB、State、秘密、登録済みOwnerを初期化しません。
- 失敗・停止・不明で終わった実行は、`--diagnostics-file` なしでもサービスアカウントの State ディレクトリ（`~/.local/state/codexia-deploy`）へ秘密を含まない診断JSON（権限0600）を自動保存し、保存先と確認コマンドを表示します。保存に失敗しても終了値は変わりません。
- Ansible 段階が失敗すると、工程・失敗task・終了コード・理由・変更の有無（報告あり/なし/不明）・警告数を画面に表示します。出力の大半が秘匿される task は「秘匿」と表示し、理由は診断JSONの範囲でのみ確認できます。
- 実行中は各工程の進捗行（✓ 完了）が表示され、終了時に「Bootstrap の結果」へ完了した工程・未検証事項・次の操作（再開コマンド）をまとめます。
- `--diagnostics-file <new-path>` は保存先を指定して秘密を含まない診断JSONを新規作成します。既存fileは上書きしません。

```bash
sudo -u codexia -H /usr/bin/codexia-bootstrap run \
  --repository <owner>/codexia --release-tag <製品配備Manifestのtag> \
  --public-origin https://<public-host> \
  --management-hostname <ssh-host> \
  --diagnostics-file /path/to/private/new-report.json
```

終了値 `0` は実行した段階の観測済み結果、`1` は失敗、`2` は不足条件・拒否・安全な停止、`3` は残存状態が不明、`130` は中断を示します。終了値だけで本番受入や全工程完了と判断しないでください。

## 非対話実行

対話による配備承認を省く場合は `--non-interactive` と、実観測済みの `--author-policy-id`・`--team-name` を明示します。未承認で停止したときに表示する `--approve <gate>@<digest>` を確認します。現在の対象と差分に一致する承認だけが有効です。非対話の `run` は一回につき一段階だけです。公式 Device Flow が必要な実行では端末を割り当てます。包括承認、候補選択の推測、承認digestの使い回しはありません。

```bash
sudo -u codexia -H /usr/bin/codexia-bootstrap run \
  --repository <owner>/codexia --release-tag <製品配備Manifestのtag> \
  --public-origin https://<public-host> \
  --management-hostname <ssh-host> \
  --author-policy-id <observed-policy-uuid> \
  --team-name <observed-team> \
  --non-interactive \
  --approve '<gate>@<digest>'
```

## 本番受入

実CloudflareとVM上の公開受入は、このローカル手順や合成fixtureだけでは成立しません。[#168](https://github.com/yohn-jp/codexia/issues/168) に認定SHA、Release tag、日時、非秘密の証拠を記録し、[初回配備フロー](../../../docs/deployment/INITIAL-DEPLOYMENT-FLOW.sdoc)と[配備ライフサイクル](../../../docs/deployment/DEPLOYMENT-LIFECYCLE.sdoc)の独立確認を完了してから本番ACCEPTEDとします。
