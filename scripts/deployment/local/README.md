# ローカルBootstrap運用手順

専用Ubuntu 26.04 x86-64 VMでの初回導入（R4〜R6）の起動手順。契約の正本は [ローカルBootstrap/OpenTofu設計](../../../docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc) であり、ここは実装済みの入口と運用順序を示す。実環境の受入結果ではない。設計正本の対話UX（独自コード廃止・番号選択・同一起動での段階進行）は実装の受入が成立するまで利用可能とはみなさない。以下は現行CLIの手順である。正本に定めた共通起動導線、認定checkoutの自動更新、認証不要の公開Release取得、identityの自動導出も、実装・受入が完了するまでは現行機能ではない。

## 前提

- 提供者コンソール等で独立に確認したhost keyでSSH接続できる運用者アカウント（root・`codexia` ではない）とsudo。このSSHセッションは導入完了まで維持する。
- 認定Release（署名済みのBootstrap Release）の tag と、その `mainSha`（認定commit）。`mainSha` は署名済みReleaseの記録から独立に確認する。

## 0. 認定Releaseの発行

[Codexia Bootstrap Release](https://github.com/yohn-jp/codexia/actions/workflows/bootstrap-release.yml) を main で手動実行する。release_tag に未使用の bootstrap-vX.Y.Z を指定し、frontend_artifact_id と backend_publisher_run_id は通常空欄とする。両job成功と bootstrap-release.json、bootstrap-release.json.sigstore.jsonl、backend-certificate.json、frontend.zip の存在を確認する。発行runのhead SHAと署名済みmanifestのmainShaを照合する。VM上のCLIが署名と成果物を再検証する。

Backend/Frontendは各入力を最後に変更したmain first-parent上のsourceを自動選択する。PRODUCER_NOT_FOUNDの場合はログが指定するmain push Verify runを再実行し、producer完了後に再試行する。未認定成果物で代替しない。Release発行はVM配備とは別操作である。

## 1. 事前準備（一度だけ）

認定commitのチェックアウトを取得し、そのcommitであることを確認する。

```bash
git clone https://github.com/<owner>/<repository>.git codexia
git -C codexia checkout --detach <mainSha>
git -C codexia rev-parse HEAD
```

固定版の実行環境を準備する。運用者ホームが `0700` でも、準備処理は認定commitからサービスアカウントの非公開一時領域へGit bundleを渡すため、運用者ホームの権限変更は不要。引渡し後は一時bundleを消去し、認定SHAの一致を再確認する。`--create-service-account` はサービスアカウント `codexia`（uid/gid 1001、`/home/codexia`）が無い場合の作成の明示承認であり、同じuid/gid・名前を他の主体が使っていれば何も変更せず停止する。

```bash
sudo bash codexia/scripts/deployment/local/prepare-host.sh --create-service-account
```

R4の特権Ansibleは `--run-bootstrap` で起動する。運用者側とサービスアカウント側のチェックアウトは同一の認定commitかつ双方cleanでなければ停止する。個々の承認済み特権段階の直前に運用者が承認し、最大10分の一時sudoersを付与する。終了直後に自動撤去する。Cloudflare認証、OpenTofu、Plan待ちでは付与しない。

準備が行うこと・行わないことは設計の「起動前の準備」を参照する。Podman、State、PostgreSQL、Quadlet、connectorはR4が作る。

認定commit更新時に既存のサービス側checkoutが異なる場合、現行の準備処理は自動更新せず停止する。既存checkout・Git status・所有者と配備処理の停止を確認し、変更がない場合のみ旧checkoutを保全したうえで正規の準備処理を再実行する。DB、State、秘密、稼働中の製品には触れない。dirty・観測不能の場合は退避を強行しない。

## 2. Bootstrapの起動

### 現行CLIの対話操作

現行CLIの独自digest入力は公式CloudflareのDevice Flowコードとは別物である。認証開始前に `承認する場合は … を入力` と表示されたら、表示された8桁の16進digestをその端末に入力する。その後に表示される公式verification URLを手元ブラウザーで開き、providerのuser codeを使用して認証・権限同意する。独自digestをブラウザーに入力しない。

共有Allow policyの候補に `1. … [abcd1234]` と表示された場合、現行CLIが受理するのは番号 `1` ではなく角括弧内の `abcd1234`（例示値。実際の表示値を使う）。名前だけでなくinclude/require/excludeを確認して対象を選ぶ。番号などの無効入力は現行実装では取消扱いとなり、`IDENTITY_SELECTION` で終了する。後始末の結果を確認して同じrunを再実行する。変更承認も表示されたdigestを用いる。選択を誤ったことだけを理由に別のpolicyを承認しない。

観測済みのpolicy IDとteam nameが確定している場合は `--author-policy-id <uuid> --team-name <name>` をplan/runに指定できる。指定値は認証後に再観測・照合される。認証や変更承認を省略するオプションではない。

### Release取得の代替経路

`--release-tag` で取得できない場合は、運用者が対象リポジトリの公式GitHub Releaseから `bootstrap-release.json`、`bootstrap-release.json.sigstore.jsonl`、`backend-certificate.json`、`frontend.zip` の4ファイルを取得し、サービスアカウントだけがアクセスできるディレクトリに置く。`plan` と `run` の `--release-tag <tag>` を `--release-dir <絶対パス>` に置き換える。署名・認定・repository/owner・checkout・成果物digestの検証は同じ入口が行い、省略しない。

### 環境診断

現行の `gh --version` 検査は呼出元CWDとHOMEの不足により、ghが導入済みでも失敗し得る。以下は現行サービスアカウント契約の起動例であり、任意VM向けにホームパスやUIDを固定する設計ではない。アカウント情報と利用者runtime directoryを確認して使用する。エラーの詳細を確認する場合は、同じ実行主体・CWD・環境で再現し、認証情報をログに出さない。

サービスアカウントで、事前準備が作った局所cloneの入口を起動する。`XDG_RUNTIME_DIR` はcfの資格を置くtmpfs（swapなし）に必要である。

```bash
sudo -u codexia -H bash -c 'cd /home/codexia && export XDG_RUNTIME_DIR=/run/user/1001 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1001/bus PATH=/usr/local/bin:/usr/bin:/bin && node /home/codexia/codexia/scripts/deployment/local/bootstrap.mjs doctor'
```

`doctor`（環境の読取り確認）→ `plan`（認定Release検証・実観測・Plan提示、変更なし）→ `run`（承認した単一段階）の順に、実行する。`run` は次節の運用者起動経路を使用する。`plan`・`run` には対象と認定Releaseを渡す。

```bash
sudo -u codexia -H env XDG_RUNTIME_DIR=/run/user/1001 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1001/bus PATH=/usr/local/bin:/usr/bin:/bin \
  node /home/codexia/codexia/scripts/deployment/local/bootstrap.mjs plan --release-tag <tag> --repository <owner>/<repository> \
  --repository-id <id> --owner-id <id> --public-origin https://<host> --management-hostname <host>
```

対話実行では公式 `cf` Device Flow後にZero Trust organizationとAccess policyを読取り、team nameを導出する。共有Allow候補ごとにinclude（OR）・require（AND）・exclude（NOT）の条件を制御文字を無害化して端末表示し、条件一式と対象contextに結び付いたdigestで選択する。Cloudflare変更の既存exact Plan承認にも選択policyの条件digestを含め、承認前後に同じOAuth read経路で変更がないことを再確認する。共有policy自体は変更しない。非対話では `--author-policy-id` と `--team-name` の両方を明示し、同じ読取り結果と一致することを確認する。

`run` は実観測が決めた1段階（R4、R5のFrontend公開、R5のOwner登録開始、R5のactivation準備、R6）だけを承認のうえ実行する。次の段階は新しい観測と別承認で開始する。必須オプションの全体は、引数なしで `bootstrap.mjs` を実行すると表示される使い方に従う。

## 3. 変更の実行

`run` は運用者のSSHセッションから、独立に確認した認定commitの運用者側チェックアウトを使って起動する（Node.js自体はサービスアカウントで動作）。

```bash
sudo bash codexia/scripts/deployment/local/prepare-host.sh --run-bootstrap --release-tag <tag> --repository <owner>/<repository> \
  --repository-id <id> --owner-id <id> --public-origin https://<host> --management-hostname <host>
```

包括sudoはR4のAnsible実行の前後だけで管理される。期限超過では後続へ進まず、新しい観測と承認から再開する。強制終了で残った正規の期限切れルールは次回起動時にだけ撤去する。未知・有効なルールが残っていれば停止し、運用者が独立確認する。通常稼働用の限定sudoers（公開gate）は撤去しない。

## 停止したとき

- `doctor` の `MISSING` は理由と次の操作を表示する。`PENDING` は後続の承認済み段階が作る資源であり、阻害要因ではない。
- 既存のuser・unit・データ・State・資格は上書きも削除もされない。確認できない状態は無変更で停止する。

## 4. 段階別の操作と受入

以下のBash関数は既存CLIへの引数保持だけを行う。run自体がPlanを提示するため、独立した事前planは確認が必要なときに利用する。各runの画面で対象、段階、差分を確認する。想定外の段階を承認しない。

~~~bash
bootstrap() {
  if [[ "$1" == run ]]; then
    shift
    sudo bash codexia/scripts/deployment/local/prepare-host.sh --run-bootstrap "$@"
    return
  fi
  sudo -u codexia -H env XDG_RUNTIME_DIR=/run/user/1001 \
    DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1001/bus \
    PATH=/usr/local/bin:/usr/bin:/bin \
    node /home/codexia/codexia/scripts/deployment/local/bootstrap.mjs "$@"
}
read -r -p 'Release tag: ' TAG
read -r -p '公開HTTPS origin: ' ORIGIN
read -r -p '管理hostname: ' MANAGEMENT_HOST
args=(--release-tag "$TAG" --repository yohn-jp/codexia
  --repository-id 1450072993 --owner-id 299811358
  --public-origin "$ORIGIN" --management-hostname "$MANAGEMENT_HOST")
bootstrap plan "${args[@]}"
~~~

IDはyohn-jp/codexia専用。forkでは独立確認したIDに置換する。CLIが公式cf Device Flowを開始した場合、表示URLとコードを本人のブラウザーで使用し、対象と要求権限を確認する。Account/Zoneが一意でなければ独立確認したIDを --account-id / --zone-id で追加する。planは配備資源を変更しないが一時資格処理は発生する。手動tokenや広域権限で代替しない。既に観測して選択した場合は値を `--author-policy-id` と `--team-name` に明示する。

### R4 基盤構築

~~~bash
bootstrap run "${args[@]}"
bootstrap plan "${args[@]}"
~~~

host設定、Cloudflare収束、connector配置は別承認。VERIFIED、import/apply結果、connector readiness、後始末VERIFIEDを確認する。次のplanがR5を選ぶことと包括sudo権限が残っていないことを確認する。

### R5 Frontend公開

~~~bash
bootstrap plan "${args[@]}"
bootstrap run "${args[@]}"
~~~

R5 Frontend公開が選択された場合だけ承認する。認定Frontend公開後、次のplanがOwner登録開始を選ぶことを確認する。

### R5 Owner登録

~~~bash
read -r -p '本人確認済みage公開鍵: ' OWNER_RECIPIENT
bootstrap plan "${args[@]}" --owner-age-recipient "$OWNER_RECIPIENT"
bootstrap run "${args[@]}" --owner-age-recipient "$OWNER_RECIPIENT"
~~~

r5-owner-setupの対象と受取人を確認する。暗号化grantの表示位置（既定 /home/codexia/.local/state/codexia-deploy/owner-setup.age）から保護経路で本人へ配送する。配送前に業務API/OAuth拒否を確認する。本人だけが秘密セッションでage復号し、公開originの /console/setup で一回限りのキーを入力しPasskey登録する。キーは24時間有効。秘密鍵をVMに登録せず、平文キーをログ・URL・Issueに載せない。喪失・失効時は [認証運用正本](../../../docs/deployment/ANSIBLE-AUTH-RUNTIME.sdoc) の正確な旧grant IDに対する個別承認済み置換に従う。

### R5 activation準備

~~~bash
bootstrap plan "${args[@]}"
bootstrap run "${args[@]}"
~~~

登録後の観測がR5-prepareを選ぶ場合だけ承認する。登録済みOwnerとOAuth client検証、setup-only writer閉鎖、Owner有効化の準備完了を確認する。grantは再発行しない。

### R6 通常稼働

~~~bash
bootstrap plan "${args[@]}"
bootstrap run "${args[@]}"
bootstrap plan "${args[@]}"
~~~

R6は別承認。認定Full Backend、Frontend互換性、migration、認証、公開gate、readinessを確認する。VERIFIEDと後始末VERIFIED、再観測で収束済みを確認する。通常Owner login、初回登録閉鎖、未認証業務APIと直接origin拒否を実環境で確認する。ACTIVEと本番ACCEPTEDは区別する。

### 外部MCP/OAuth公開（必要時のみ）

~~~bash
bootstrap plan "${args[@]}" --enable-public-protocol
bootstrap run "${args[@]}" --enable-public-protocol
~~~

R6完了後の別承認。public-protocol承認は [限定path正本](../../../deploy/cloudflare/public-protocol-paths.json) のみ対象とする。Owner/管理経路のAccessとアプリ認可は維持する。公開プロトコル有効化・再観測済みを確認する。実MCP clientのOAuth/project/scope制限は別途確認する。

## 5. 実利用・運用受入

[#168](https://github.com/yohn-jp/codexia/issues/168) に認定SHA、Release tag、日時、非秘密の証拠と結果を記録する。

- Windows Chrome/EdgeでDesktopにPasskeyログインし、新規作品・原稿を作成保存する。再読込、保存receipt、独立DB観測を照合する。
- 登録キー再利用、別Owner登録、未認証業務API、直接originの拒否を確認する。
- 独立SSH/提供者コンソールを確保してVMを再起動し、PostgreSQL、Quadlet、Tunnel、公開gate、Desktopと保存済み原稿の復帰を確認する。
- [バックアップ正本](../../../docs/deployment/BACKUP.sdoc) に従いAWS S3および互換S3、暗号化バックアップ、独立復元、DB/role/schema/鍵/履歴、RPO/RTOを確認する。未受入の定期実行を有効化しない。

実機証拠が揃うまで本番ACCEPTEDとしない。iOS/R8は別管理する。

## 6. 診断と再開

| 終了値 | 対応 |
| --- | --- |
| 0 | 当該操作の結果を確認。全工程完了ではない |
| 1 | 失敗原因を解消 |
| 2 | 不足条件・対象選択・承認を解消 |
| 3 | UNKNOWN。残存資格・資源・進行中操作を独立確認 |
| 130 | 中断。後始末とhost lockを確認 |

--diagnostics-file にサービスアカウントが書ける非公開の新規pathを指定できる。既存fileは上書きしない。Ctrl-C初回は安全な終了点まで待機する。二度目は操作継続の可能性があるため強制解除や並列runを行わない。後始末UNKNOWNならCloudflare Account tokenの残存と失効を確認する。ローカル後始末VERIFIEDはOAuthサーバー側失効の実証ではない。

同じ認定Releaseと対象でdoctor/planから再開し、DB、State、秘密、登録済みOwnerを初期化しない。
