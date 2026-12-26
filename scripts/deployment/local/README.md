# ローカルBootstrap運用手順

この手順は、専用Ubuntu 26.04 x86-64 VMにCodexiaを初回配備し、R4基盤準備からR5 Owner登録の引渡しまでを一度の対話実行で進める方法を説明します。Owner登録が完了した後は、もう一度起動してR5有効化準備からR6通常稼働まで進めます。起動入口は共通の `codexia-bootstrap` で、配備・認定・承認の正本は[ローカルBootstrap/OpenTofu設計](../../../docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc)です。

このREADMEは操作手順です。本番受入の証拠ではありません。実Cloudflare、実VM、利用者ブラウザー、独立復元の受入はそれぞれの正本に従って別に確認します。

## 必要なもの

- Ubuntu 26.04 amd64の専用VMと、独立確認済みSSH host keyを用いて接続できるsudo権限の運用者アカウント。
- [APT配布の正本](../../../docs/deployment/APT-DISTRIBUTION.sdoc)に従ったCodexia用の署名済みAPT配布元。
- 公開HTTPS origin、SSH管理用hostname。

Bootstrapは導入済み版が固定する署名済みの既定セットを使います。パッケージの署名とは別に製品配備Manifestとrepository identityを検証し、実行主体のservice home・UID・GIDを確認します。Cloudflare Account/ZoneとAccess policyは公式Device Flowで観測します。

## 1. APTから導入しBootstrapを起動する

署名済みAPT索引から対象パッケージを検証・取得できることが前提です。確認できない場合は停止し、GitHub Releaseの手動ダウンロードや未署名の導入で代用しません。

公式 `main` の導入スクリプトを、専用VMの対話端末から通常ユーザーで実行します。

```bash
curl --proto '=https' --proto-redir '=https' -fsSL https://raw.githubusercontent.com/yohn-jp/codexia/main/install.sh | bash
```

スクリプトは公式の `deploy/apt/codexia.sources` を登録し、APTの署名検証を経てパッケージを導入した後、対話型Bootstrapを起動します。Release tag・版番号・`.deb` のファイル名は指定しません。

2回目以降の配備再開は、導入スクリプトではなく `sudo codexia-bootstrap run` を使います。

`sudo codexia-bootstrap run` はサービスアカウント `codexia` が未作成の空VMから到達できる特権起動入口です。変更前に承認を表示し、承認を得られなければ安全停止します。必要ならsudo-rsからsudo.wsへの明示承認済み切替、サービスアカウントの作成、既存Ansible環境の準備を行い、R4以降は既存の配備正本に従います。パッケージ導入そのものがCloudflareやDBを変更することはありません。

パッケージの更新・削除は、パッケージ変更前にhost.lockを標準の`flock`で確認し、配備が保持中なら拒否します。配備の完了後に標準の`apt`を再実行します。外部のflockラッパーは不要です。中断・不完全な導入は`doctor`と`dpkg --verify`で状態を確認します。DB・State・資格・原稿はパッケージ操作の対象外です。

### 同一版の再導入

パッケージが導入済み扱いでも同梱ファイルの欠落や改変があるときは、通常の `apt-get install` で直らないことがあります。稼働中のBackendの認定セットを意図せず置き換えないよう、導入済み版を確認し、記録された同じ版を署名済みAPT配布元から明示的に再展開します。

```bash
(
  set -e
  version=$(dpkg-query -W -f='${Version}' codexia-bootstrap)
  sudo apt-get -o APT::Update::Error-Mode=any update
  sudo apt-get install --reinstall "codexia-bootstrap=$version"
  sudo /bin/bash /usr/lib/codexia-bootstrap/scripts/deployment/package/package-integrity.sh
)
```

最後の検査は `doctor` と同じパッケージ整合性検査です。設定済み状態（`ii`）であり、かつ `dpkg --verify` の出力が空である場合にだけ成功します。版を確認できない、同じ版を取得できない、検査が失敗する場合は配備を開始せず停止します。Gitのcheckoutやパッケージ内ファイルの手作業による補完は行いません。

### 初回配備が未完了のまま新しいBootstrap版へ更新する

署名済みの新しい版が公開されていることを確認したうえで、まずパッケージだけを更新します。初回配備の再開中は、稼働済みBackend向けの通常更新（R8）の手順と混同しません。

```bash
(
  set -e
  sudo apt-get -o APT::Update::Error-Mode=any update
  sudo apt-get install --only-upgrade codexia-bootstrap
  dpkg-query -W codexia-bootstrap
  sudo /bin/bash /usr/lib/codexia-bootstrap/scripts/deployment/package/package-integrity.sh
)
```

更新と整合性検査が成功した場合にだけ、新しい版の `sudo codexia-bootstrap run` で観測し、再開可能ならそのまま続けます。`INITIAL_INSTALL_NOT_RESUMABLE` で停止しても、撤去が明示的に案内され、原稿がないことを確認できた場合にだけ、後述の「撤去してやり直す」を別承認で実行します。撤去を案内されない場合や原稿の有無が不明な場合は停止し、保存済み原稿とバックアップの状態を確認します。既存の稼働済みBackendを更新する場合は必ず手順6に従います。

## 2. 起動条件だけを確認する（任意）

`sudo codexia-bootstrap run` でサービスアカウントと起動前提を準備した後は、読取り専用の `doctor` と、配備資源を変更しない `plan` を任意に実行できます。新規VMで `run` より先に実行する必要はありません。

```bash
sudo -u codexia -H /usr/bin/codexia-bootstrap doctor
```

`doctor` は読取り専用で、実行環境の不足と次の操作を表示します。端末では `✓ 済` `… 未実施` `✗ 要対応` `? 不明` と末尾の「次の操作」で示します（リダイレクト時は従来の `[OK]` 形式）。`… 未実施` は後続段階が作る状態である場合があります。`✗ 要対応` や `? 不明` があれば、表示された対応を済ませてから続けます。

必要なら `plan` で現在の観測と差分を先に読み取れます。`run` 自体も各段階の直前に新しい観測とPlanを表示します。

```bash
sudo -u codexia -H /usr/bin/codexia-bootstrap plan \
  --public-origin https://<public-host> \
  --management-hostname <ssh-host>
```

`plan` は配備資源（DNS・Tunnel・Access・Worker・State・VM構成）を変更しません。ただし観測のため、Cloudflare上に観測専用（Read系権限のみ・有限期限）の一時Account API Tokenを**実際に作成**し、終了時に失効します。作成の直前に目的・対象Account/Zone・権限・期限を表示し、既定拒否で承認を求めます。拒否・権限不足・発行結果不明のときは「資源なし」「変更なし」とは判断せず停止します。発行応答の喪失や失効を確認できない場合は、残存の可能性・Token名・最終有効期限・対処（Cloudflareのaccount token一覧で確認）を表示します。`doctor` はTokenを発行しません。`run` の承認は別です。

## 3. 一回の `run` で稼働まで進める

手順1の `run` がこの手順です。中断後は同じ一行を再実行するか、運用者の SSH セッションから共通入口を sudo で直接起動できます。入口は署名済みの製品配備Manifestと導入済みパッケージの整合を確認します。

```bash
sudo /usr/bin/codexia-bootstrap run \
  --public-origin https://<public-host> \
  --management-hostname <ssh-host>
```

この対話実行では、Cloudflareに一度ログインするだけで、R4基盤準備、Cloudflare収束、connector配置、R5 Frontend公開、Owner登録、R6通常稼働まで順に進みます。確認を求めるのは、R4基盤準備、Cloudflareの変更内容、外部MCPの公開、工程直前の一時sudoです。一時Tokenの発行、connector配置、R5、R6は自動で進み、画面に記録を残します。R4でAnsibleが必要な直前には、Bootstrap上の承認に加えて運用者本人が特権段階を承認します。期限付きsudoersはそのAnsible段階のためだけに作られ、実行後に撤去・検証されます。認証、OpenTofu、Plan待ち、R5/R6に包括sudoは付与されません。

State のない新しい VM へ建て直す場合は、旧 VM の connector を停止し、再接続しないことを確認します。原稿や旧 State は移行されません。旧配備の版や公開状態にかかわらず、同じ `run` で既存資源を取り込み、現在の版の構成へ揃えます（廃止資源の削除を含む）。変更は保存 Plan の表示を確認して承認します。`--allow-*` の指定は不要です。外部 MCP の公開は閉じるため、稼働後の確認で公開を承認すると有効化し直せます。中断後の再実行で、承認した対象にも適用計画の作成記録にもない資源が見つかると、変更せず停止します。その資源の出所を確認して Cloudflare 側で解消してから、同じ `run` を再実行します。

初回にCloudflare認証が必要な場合、公式Device Flowのverification URL、user code、有効期限が別々に表示されます。URLをブラウザーで開き、表示された公式codeを使って対象と要求権限を確認してください。Bootstrap独自の承認コードを転記する操作はありません。通常の一回の実行内では、工程の境界や入力誤りを理由に再認証しません。期限切れや失効を観測した場合は理由を表示します。

共有Allow policy候補は条件（include/require/exclude）を確認して、カーソルまたは番号で選択します。無効番号は同じ画面で再入力できます。変更承認は既定Noです。画面の「変更する内容」「変更しないもの」「現在の観測」「必要な承認」を確認し、`y` で承認、`n` またはEnterで拒否します。`y` を押すとEnterなしで確定します。内部digestは承認対象に拘束され、入力・転記は不要です。候補やPlanが変わると以前の承認は使えません。

R5は[初回登録ランブック](../../../docs/deployment/ANSIBLE-AUTH-RUNTIME.sdoc)に従います。登録を終えたら、表示中の確認に `y` で答えると同じ実行のまま有効化へ進みます。`n` なら終了し、次の `run` が登録待ちから再開します。

SSH で VM に接続した本人の `run` がR5に進むと、VM 上の Bootstrap が登録キーを生成します。Ansible と登録処理にはダイジェストだけを渡します。登録専用 API の公開を確認した後、承認した SSH 端末に一度だけ表示されるキーを、公開 Origin の `/console/setup` に入力し、24 時間以内に Passkey を登録してください。再実行してもキーは表示されません。通常 API は、登録完了を確認した後に有効化します。

登録専用 API が公開済みなら、再実行は承認を求めず、Owner 本人の登録待ちを案内します。キーの発行後に登録専用 API の起動や公開で失敗した場合は、再実行すると実観測で「発行済み・未公開」を確認し、「登録専用 API の公開再開」を別承認として提示します。承認すると既存の grant のまま公開だけを再開し、キーの再表示や再発行は行いません。キーを受け取っていない場合の再発行は、この承認とは別に下記の手順で承認します。

キーが24時間の期限を過ぎた場合、`run` は停止理由と、承認済みの識別情報を含む確認・再発行コマンドを表示します。自動では再発行しません。

表示前に接続が切れた場合やキーを紛失した場合は、同じ配備先のサービスアカウントで、承認済みのリポジトリ識別情報を設定した状態で `~/.local/bin/codexia-owner-setup --inspect <認定Fullイメージ>` を実行します。Owner が未登録であることと対象の grant ID を確認し、再発行を別途承認した場合に限り、同じ端末で `~/.local/bin/codexia-owner-setup --replace-explicitly-approved <認定Fullイメージ> <grant ID>` を実行します。確認画面で対象を照合して grant ID を入力すると、旧キーが失効し、新しいキーが一度だけ表示されます。

## 4. 中断した場合に登録後から再開する

登録待ちで終了した場合や接続が切れた場合は、`run` をもう一度実行するか、サービスアカウントで共通入口を起動します。この場合はCloudflareへのログインが改めて必要です。

```bash
sudo -u codexia -H /usr/bin/codexia-bootstrap run \
  --public-origin https://<public-host> \
  --management-hostname <ssh-host>
```

実観測に基づき、R5 Owner有効化準備とR6通常Backend稼働を進めます。既存Ownerを確認し、登録専用Backendを閉じてから通常Backendを有効化します。Owner登録grantは再発行しません。終了時の後始末が `VERIFIED` であり、再観測でR6が収束していることを確認します。

## 5. 執筆を始める・任意で外部 MCP を公開する

終了時の「執筆を始める」URL（公開 origin の `/desktop/`）を開き、Passkey でサインインします。
「最初の作品を作成」から作品と文書を作り、本文を入力して「作品に保存済み」を確認します。
外部 MCP クライアントやローカル AI の設定は執筆・保存の前提ではありません。

有効化の直後に、同じ `run` が外部 MCP の公開を確認します。外部 MCP クライアントが必要な場合だけ、公開するパスと変更内容を確認して承認します。承認しなくても執筆は始められます。後から公開する場合は `run` をもう一度実行します。
外部公開の前提と承認境界は[公開プロトコルの段階承認](../../../docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc)、クライアント接続要件は [MCP OAuth 設計](../../../docs/architecture/MCP-OAUTH.sdoc) を参照してください。

## 6. 稼働中のBackendを更新する（R8）

初回稼働とは別に、[通常更新の正本](../../../docs/deployment/UPDATE-FLOW.sdoc)に従って保全と独立復元の受入を済ませてから開始します。APTはBootstrapと次の認定済み配備セットを更新するだけで、稼働中のBackendは切り替えません。

現在のパッケージに同梱されたセットが**稼働中のBackend**の認定セットであることを運用記録で確認します。そのセットをAPT更新前にサービスアカウントの非公開ディレクトリへ保全し、新しいBootstrapへ `--prior-release-dir` で渡します。

```bash
(
  set -e
  prior=$(sudo -u codexia -H sh -c 'mktemp -d "$HOME/codexia-prior-release.XXXXXX"')
  sudo -u codexia -H cp -R -- /usr/lib/codexia-bootstrap/deploy/default-release "$prior/"
  sudo apt update -o APT::Update::Error-Mode=any
  sudo apt install -y --only-upgrade codexia-bootstrap
  sudo codexia-bootstrap run --prior-release-dir "$prior/default-release"
)
```

既にパッケージだけを更新していた場合は、実際に配備した旧版を既存の署名済みAPT配布元から版指定で取得し、再インストールせず `dpkg-deb --extract` で展開します。展開先の `usr/lib/codexia-bootstrap/deploy/default-release` をサービスアカウントが読み取れる非公開の場所に置き、`--prior-release-dir` に指定します。パッケージ公開の `bootstrap-v*` タグを `--prior-release-tag` に指定しても製品配備セットは取得できません。別発行の署名済み製品配備Releaseがある場合にだけ、そのタグを使えます。旧セットを確認できない場合は別の版を推測して渡さず、更新を止めます。

## 独立復元後の保護公開（R3）

[保護された復旧](../../../docs/deployment/PROTECTED-RECOVERY.sdoc) の手順で復旧担当者が独立復元と失効、元writer・executorの遮断を完了し、対象VMに保護記録を配置した場合だけ、配備運用者は対話で次の入口を使います。

```bash
sudo -u codexia -H /usr/bin/codexia-bootstrap plan --recover-restored
sudo -u codexia -H /usr/bin/codexia-bootstrap run --recover-restored
```

同じ保護記録の復元先・認定候補・承認済みwindow・閉鎖済み公開ゲート・互換Frontendと実Worker版の認定archive tagを再観測し、既存のR3承認と配備トランザクションだけを実行します。復元、DB初期化、Owner再登録、State取込み、Cloudflare構成変更は行いません。互換な旧Frontendは、その署名済みセットを既存の`--prior-release-dir`または`--prior-release-tag`で渡し、構成・実Worker版・archive tagが同じと証明できる場合だけ許容します。期限切れ・不一致・不明状態は停止します。すでに同じ復旧操作の公開が完了した場合は、既存release記録と現在の稼働を読み取り専用で確認して終了します。

## バックアップ実行主体を配備する（R6の後）

初回配備はバックアップ先と復旧用recipientを要求しません。R6の後、保存先を準備し、次の2ファイルを `codexia` 所有で `~/.config/codexia-backup/` に置きます。

- `age-recipient.txt`：復旧担当者の**公開** age recipient（`age1...` の1行）
- `policy.json`：承認した保存先と保守時間帯（書式は[バックアップの構成](../../../docs/deployment/BACKUP-CONSOLE-OPERATIONS.sdoc)）

```bash
sudo -u codexia -H /usr/bin/codexia-bootstrap enable-backup
```

承認すると実行主体を配備し、APIを再起動します。定期実行は有効化しません。保存先の資格はConsoleで登録します。同じコマンドは再実行できます。本番復元後に停止している実行主体は停止のまま維持します。

## 撤去してやり直す

稼働後と導入途中のどちらでも実行できます。接続方式は制限しません。撤去対象のCloudflare SSH経由では接続が切断されるため、承認前に警告します。完了を確認できなければ別の接続経路から同じコマンドを再実行してください。

```bash
sudo codexia-bootstrap uninstall
```

`run` と同じ対象を選択し、削除するCloudflare専用資源とplanを確認して、公開ホスト名を入力します。続けてサービスアカウント（DB、原稿、秘密、State、VM内backup）と固定パスを削除します。元に戻せません。原稿を残す場合は、先に作品ごとのオープンエクスポート（ZIP）かVM外backupを取得してください。

VM外backup、age鍵、`/usr/bin/cloudflared`、OSの依存パッケージは残ります。パッケージは `sudo apt purge codexia-bootstrap` で削除します。停止した場合は表示された理由（削除対象内のマウント、停止を確認できないunit、読めないStateなど）を解消し、同じコマンドを再実行してください。

`INITIAL_INSTALL_NOT_RESUMABLE` で停止した場合は、表示に従ってください。原稿がないことを確認できた場合だけ撤去を案内します。

## 中断、拒否、再開

- 空欄、取消、EOF、既定No、無効な候補番号は変更承認になりません。入力形式の誤りは同じ画面で再入力できます。
- Ctrl+C、SIGTERM、SIGHUP、SSH切断は新しい操作を止め、進行中の処理を安全な終了点まで待ってから資格を後始末します。中断後は表示された終了状態、後始末、host lockを確認してください。
- `UNKNOWN`、資格後始末の不明、または残存host lockでは並行runを始めません。表示された対応を確認し、同じ対象と導入済みセットで共通入口を再実行します。R4 が途中の場合は運用者から sudo で起動します。既存DB、State、秘密、登録済みOwnerを初期化しません。
- 失敗・停止・不明で終わった実行は、`--diagnostics-file` なしでもサービスアカウントの State ディレクトリ（`~/.local/state/codexia-deploy`）へ秘密を含まない診断JSON（権限0600）を自動保存し、保存先と確認コマンドを表示します。保存に失敗しても終了値は変わりません。
- Ansible 段階が失敗すると、工程・失敗task・終了コード・理由・変更の有無（報告あり/なし/不明）・警告数を画面に表示します。出力の大半が秘匿される task は「秘匿」と表示し、理由は診断JSONの範囲でのみ確認できます。
- 実行中は各工程の進捗行（✓ 完了）が表示され、終了時に「Bootstrap の結果」へ完了した工程・未検証事項・次の操作（再開コマンド）をまとめます。
- `--diagnostics-file <new-path>` は保存先を指定して秘密を含まない診断JSONを新規作成します。既存fileは上書きしません。

```bash
sudo -u codexia -H /usr/bin/codexia-bootstrap run \
  --public-origin https://<public-host> \
  --management-hostname <ssh-host> \
  --diagnostics-file /path/to/private/new-report.json
```

終了値 `0` は実行した段階の観測済み結果、`1` は失敗、`2` は不足条件・拒否・安全な停止、`3` は残存状態が不明、`130` は中断を示します。終了値だけで本番受入や全工程完了と判断しないでください。

## 非対話実行

対話による配備承認を省く場合は `--non-interactive` と、実観測済みの `--author-policy-id`・`--team-name` を明示します。未承認で停止したときに表示する `--approve <gate>@<digest>` を確認します。現在の対象と差分に一致する承認だけが有効です。非対話の `run` は一回につき一段階だけです。公式 Device Flow が必要な実行では端末を割り当てます。包括承認、候補選択の推測、承認digestの使い回しはありません。

```bash
sudo -u codexia -H /usr/bin/codexia-bootstrap run \
  --public-origin https://<public-host> \
  --management-hostname <ssh-host> \
  --author-policy-id <observed-policy-uuid> \
  --team-name <observed-team> \
  --non-interactive \
  --approve '<gate>@<digest>'
```

## 本番受入

実CloudflareとVM上の公開受入は、このローカル手順や合成fixtureだけでは成立しません。[#168](https://github.com/yohn-jp/codexia/issues/168) に認定SHA、Release tag、日時、非秘密の証拠を記録し、[初回配備フロー](../../../docs/deployment/INITIAL-DEPLOYMENT-FLOW.sdoc)と[配備ライフサイクル](../../../docs/deployment/DEPLOYMENT-LIFECYCLE.sdoc)の独立確認を完了してから本番ACCEPTEDとします。
