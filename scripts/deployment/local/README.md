# ローカルBootstrap運用手順

この手順は、専用Ubuntu 26.04 x86-64 VMにCodexiaを初回配備し、R4基盤準備からR5 Owner登録の引渡しまでを一度の対話実行で進める方法を説明します。Owner登録が完了した後は、もう一度起動してR5有効化準備からR6通常稼働まで進めます。起動入口は共通の `codexia-bootstrap` で、配備・認定・承認の正本は[ローカルBootstrap/OpenTofu設計](../../../docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc)です。

このREADMEは操作手順です。本番受入の証拠ではありません。実Cloudflare、実VM、利用者ブラウザー、独立復元の受入はそれぞれの正本に従って別に確認します。

## 必要なもの

- Ubuntu 26.04 x86-64の専用VMと、独立確認したSSH host keyで接続できる運用者アカウント。運用者はrootやサービスアカウント `codexia` ではなく、sudoを使えます。
- 対象リポジトリの公開Bootstrap Release tagと、Releaseに記録された認定source SHA。
- 公開HTTPS origin、SSH管理用hostname、Ownerが確認したage公開受信者鍵。

Bootstrapはcheckoutと署名済みReleaseからrepository identityを照合し、実行主体からservice home・UID・GIDを確認します。Cloudflare Account/ZoneとAccess policyは公式Device Flowで観測します。固定値のCloudflare IDや手動tokenを使って対象を補いません。

## 1. 認定checkoutを準備する

公開Bootstrap Releaseから対象の `mainSha` を確認し、そのSHAのcheckoutを用意します。後続のBootstrap実行で署名・source・成果物を改めて検証します。

```bash
git clone https://github.com/<owner>/<repository>.git codexia
git -C codexia checkout --detach <mainSha>
git -C codexia rev-parse HEAD
git -C codexia status --short
```

`HEAD` が指定したSHAで、Git statusがcleanであることを確認します。VMへ接続したSSH host keyはprovider console等の独立経路で確認してください。`ssh-keyscan`だけでhost keyの信頼を決めないでください。

## 2. 実行環境を一度だけ準備する

運用者のSSH sessionで、認定checkoutから事前準備を実行します。`--create-service-account` はサービスアカウントが無い場合だけの作成承認です。既存アカウントやUID/GIDの衝突は変更せず停止します。

```bash
sudo bash codexia/scripts/deployment/local/prepare-host.sh --create-service-account
```

準備処理は固定版Node.js・gh・Ansible環境、認定checkoutのサービス側clone、依存関係、共通入口 `/usr/local/bin/codexia-bootstrap` を用意して終了します。sshd、authorized_keys、firewall、既存unit、データ、State、秘密は変更しません。Podman、PostgreSQL、Cloudflare資源、connectorはR4の配備段階が所有します。

`doctor` と `plan` はサービスアカウントから起動します。初回の `run` は運用者から sudo で起動します。入口はcontractとOS account databaseを照合してHOME・UID・GID・runtime directoryを導出するため、`HOME`、`XDG_RUNTIME_DIR`、`DBUS_SESSION_BUS_ADDRESS`、PATHを手で設定しません。

## 3. 起動条件を確認する

```bash
sudo -u codexia -H /usr/local/bin/codexia-bootstrap doctor
```

`doctor` は読取り専用で、実行環境の不足と次の操作を表示します。端末では `✓ 済` `… 未実施` `✗ 要対応` `? 不明` と末尾の「次の操作」で示します（リダイレクト時は従来の `[OK]` 形式）。`… 未実施` は後続段階が作る状態である場合があります。`✗ 要対応` や `? 不明` があれば、表示された対応を済ませてから続けます。

必要なら `plan` で現在の観測と差分を先に読み取れます。`run` 自体も各段階の直前に新しい観測とPlanを表示します。

```bash
sudo -u codexia -H /usr/local/bin/codexia-bootstrap plan \
  --release-tag <tag> \
  --public-origin https://<public-host> \
  --management-hostname <ssh-host>
```

`plan` はCloudflare認証を使う場合がありますが、配備資源は変更しません。Cloudflareで認証した一時資格は終了時に後始末されます。

## 4. R4からOwnerへの引渡しまで実行する

運用者の SSH セッションから共通入口を sudo で起動します。入口は事前準備で記録した認定 SHA と、双方の checkout が clean であることを確認します。

```bash
sudo /usr/local/bin/codexia-bootstrap run \
  --release-tag <tag> \
  --public-origin https://<public-host> \
  --management-hostname <ssh-host>
```

この対話実行では、新しい観測に基づき、R4基盤準備、Cloudflare収束、connector配置、R5 Frontend公開、Owner登録の引渡しまでを順に案内します。各変更には個別のPlanと既定拒否の承認があります。R4でAnsibleが必要な直前には、Bootstrap上の承認に加えて運用者本人が特権段階を承認します。期限付きsudoersはそのAnsible段階のためだけに作られ、実行後に撤去・検証されます。認証、OpenTofu、Plan待ち、R5/R6に包括sudoは付与されません。

初回にCloudflare認証が必要な場合、公式Device Flowのverification URL、user code、有効期限が別々に表示されます。URLをブラウザーで開き、表示された公式codeを使って対象と要求権限を確認してください。Bootstrap独自の承認コードを転記する操作はありません。通常の一回の実行内では、工程の境界や入力誤りを理由に再認証しません。期限切れや失効を観測した場合は理由を表示します。

共有Allow policy候補は条件（include/require/exclude）を確認して、カーソルまたは番号で選択します。無効番号は同じ画面で再入力できます。変更承認は既定Noで、画面の内容を確認したうえで明示的に肯定します。内部digestは承認対象に拘束され、入力・転記は不要です。候補やPlanが変わると以前の承認は使えません。

R5 Owner登録開始では、本人が確認した `age1…` 公開受信者鍵を入力します。承認画面で受取人と対象を確かめてください。Bootstrapは暗号化した一回限りのOwner grantを作り、保護されたhandoff先を表示します。秘密鍵や平文登録keyをVM、URL、shell history、Issue、ログへ置かないでください。Owner本人がhandoffを受け取り、公開originの `/console/setup` でPasskey登録を完了します。

完了表示が「Ownerへの引渡しを確認しました。登録待ちです」となったら、owner enrollmentの段階は完了です。R6通常稼働はまだ開始していません。

## 5. 登録後にR6まで進める

OwnerがPasskey登録を完了した後、サービスアカウントで共通入口をもう一度起動します。

```bash
sudo -u codexia -H /usr/local/bin/codexia-bootstrap run \
  --release-tag <tag> \
  --public-origin https://<public-host> \
  --management-hostname <ssh-host>
```

実観測に基づき、R5 Owner有効化準備とR6通常Backend稼働を別々のPlan・承認で進めます。既存Ownerを確認し、登録専用Backendを閉じてから通常Backendを有効化します。Owner登録grantは再発行しません。終了時の後始末が `VERIFIED` であり、再観測でR6が収束していることを確認します。

## 中断、拒否、再開

- 空欄、取消、EOF、既定No、無効な候補番号は変更承認になりません。入力形式の誤りは同じ画面で再入力できます。
- Ctrl+C、SIGTERM、SIGHUP、SSH切断は新しい操作を止め、進行中の処理を安全な終了点まで待ってから資格を後始末します。中断後は表示された終了状態、後始末、host lockを確認してください。
- `UNKNOWN`、資格後始末の不明、または残存host lockでは並行runを始めません。表示された対応を確認し、同じ対象・Releaseで共通入口を再実行します。R4 が途中の場合は運用者から sudo で起動します。既存DB、State、秘密、登録済みOwnerを初期化しません。
- `--diagnostics-file <new-path>` は秘密を含まない診断JSONを新規作成します。既存fileは上書きしません。

```bash
sudo -u codexia -H /usr/local/bin/codexia-bootstrap run \
  --release-tag <tag> \
  --public-origin https://<public-host> \
  --management-hostname <ssh-host> \
  --diagnostics-file /path/to/private/new-report.json
```

終了値 `0` は実行した段階の観測済み結果、`1` は失敗、`2` は不足条件・拒否・安全な停止、`3` は残存状態が不明、`130` は中断を示します。終了値だけで本番受入や全工程完了と判断しないでください。

## 非対話実行

対話による配備承認を省く場合は `--non-interactive` と、実観測済みの `--author-policy-id`・`--team-name` を明示します。未承認で停止したときに表示する `--approve <gate>@<digest>` を確認します。現在の対象と差分に一致する承認だけが有効です。非対話の `run` は一回につき一段階だけです。公式 Device Flow が必要な実行では端末を割り当てます。包括承認、候補選択の推測、承認digestの使い回しはありません。

```bash
sudo -u codexia -H /usr/local/bin/codexia-bootstrap run \
  --release-tag <tag> \
  --public-origin https://<public-host> \
  --management-hostname <ssh-host> \
  --author-policy-id <observed-policy-uuid> \
  --team-name <observed-team> \
  --non-interactive \
  --approve '<gate>@<digest>'
```

## 本番受入

実CloudflareとVM上の公開受入は、このローカル手順や合成fixtureだけでは成立しません。[#168](https://github.com/yohn-jp/codexia/issues/168) に認定SHA、Release tag、日時、非秘密の証拠を記録し、[初回配備フロー](../../../docs/deployment/INITIAL-DEPLOYMENT-FLOW.sdoc)と[配備ライフサイクル](../../../docs/deployment/DEPLOYMENT-LIFECYCLE.sdoc)の独立確認を完了してから本番ACCEPTEDとします。
