# ローカルBootstrap運用手順

専用Ubuntu 26.04 x86-64 VMでの初回導入（R4〜R6）の起動手順。契約の正本は [ローカルBootstrap/OpenTofu設計](../../../docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc) であり、ここは実装済みの入口だけを示す。実環境の受入結果ではない。

## 前提

- 提供者コンソール等で独立に確認したhost keyでSSH接続できる運用者アカウント（root・`codexia` ではない）とsudo。このSSHセッションは導入完了まで維持する。
- 認定Release（署名済みのBootstrap Release）の tag と、その `mainSha`（認定commit）。`mainSha` は署名済みReleaseの記録から独立に確認する。

## 1. 事前準備（一度だけ）

認定commitのチェックアウトを取得し、そのcommitであることを確認する。

```bash
git clone https://github.com/<owner>/<repository>.git codexia
git -C codexia checkout --detach <mainSha>
git -C codexia rev-parse HEAD
```

固定版の実行環境を準備する。`--create-service-account` はサービスアカウント `codexia`（uid/gid 1001、`/home/codexia`）が無い場合の作成の明示承認であり、同じuid/gid・名前を他の主体が使っていれば何も変更せず停止する。

```bash
sudo bash codexia/scripts/deployment/local/prepare-host.sh --create-service-account
```

R4のhost段階はAnsible `become` でrootを必要とする。非対話sudoが無い間だけ、一時sudoers断片の付与を明示承認する（R4の完了後に撤去する）。

```bash
sudo bash codexia/scripts/deployment/local/prepare-host.sh --grant-bootstrap-sudo
```

準備が行うこと・行わないことは設計の「起動前の準備」を参照する。Podman、State、PostgreSQL、Quadlet、connectorはR4が作る。

## 2. Bootstrapの起動

サービスアカウントで、事前準備が作った局所cloneの入口を起動する。`XDG_RUNTIME_DIR` はcfの資格を置くtmpfs（swapなし）に必要である。

```bash
sudo -u codexia -H env XDG_RUNTIME_DIR=/run/user/1001 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1001/bus PATH=/usr/local/bin:/usr/bin:/bin \
  node /home/codexia/codexia/scripts/deployment/local/bootstrap.mjs doctor
```

`doctor`（環境の読取り確認）→ `plan`（認定Release検証・実観測・Plan提示、変更なし）→ `run`（承認した単一段階）の順に、同じコマンド行の末尾だけを替えて実行する。`plan`・`run` には対象と認定Releaseを渡す。

```bash
sudo -u codexia -H env XDG_RUNTIME_DIR=/run/user/1001 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1001/bus PATH=/usr/local/bin:/usr/bin:/bin \
  node /home/codexia/codexia/scripts/deployment/local/bootstrap.mjs plan --release-tag <tag> --repository <owner>/<repository> \
  --repository-id <id> --owner-id <id> --public-origin https://<host> --management-hostname <host> --author-policy-id <uuid> --team-name <name>
```

`run` は実観測が決めた1段階（R4、R5のFrontend公開、R5のOwner登録開始、R6）だけを承認のうえ実行する。次の段階は新しい観測と別承認で開始する。必須オプションの全体は、引数なしで `bootstrap.mjs` を実行すると表示される使い方に従う。

## 3. R4の後

R4の完了後、一時sudo許可を撤去する。

```bash
sudo bash codexia/scripts/deployment/local/prepare-host.sh --revoke-bootstrap-sudo
```

## 停止したとき

- `doctor` の `MISSING` は理由と次の操作を表示する。`PENDING` は後続の承認済み段階が作る資源であり、阻害要因ではない。
- 既存のuser・unit・データ・State・資格は上書きも削除もされない。確認できない状態は無変更で停止する。
