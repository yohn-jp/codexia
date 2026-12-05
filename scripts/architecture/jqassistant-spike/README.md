# jQAssistant × StrictDoc 構造適合性スパイク

**状態: 実証用・非正本。** 本ディレクトリは本番検証ゲート、既存のG5やStrictDoc traceabilityを変更しない。実装への採用は別途受入が必要。

## 検証対象

既存の `SYSTEM-DESIGN.sdoc` の「論理レイヤーと依存関係」表を唯一の設計根拠として読み、表示層の「直接SQLを行わない」、`app`、永続化層の `packages/persistence-postgres` を解釈する。既存の `REQ-DATA-001` の採用・現行状態、LikeC4の `web`・`persistence` の存在を同時に要求する。要求やLikeC4の構造を別の設定ファイルに複製しない。

パッケージマニフェストを**限定的な観測**として取り込み、jQAssistantのConceptで `CodexiaPolicy` / `CodexiaComponent` / `COD_DEPENDS_ON` を構築し、ConstraintでUIからPostgreSQL実装パッケージへの直接依存を検出する。違反結果にはStrictDoc UID、REQ-ID、source/target、証拠ファイルとdependencies種別を含める。制約の意味は元の表から逸脱させない。

`app/package.json` に依存がないことは、TypeScript import、動的ロード、間接SQLアクセスがない証拠にならない。観測完全性は常に `PARTIAL`。既存の禁止関係の全件や製品認可を検証したと主張しない。設計文書の語彙・ownerの変更を推測で追認せず、変換不能として失敗させる。

## 実行

```sh
node --test scripts/architecture/jqassistant-spike/project.test.mjs
node scripts/architecture/jqassistant-spike/project.mjs --root . --out /tmp/codexia-jqa-spike
```

jQAssistant 2.9.xのNeo4j 5同梱CLIをインストールして `jqassistant` をPATHに設定した上で、次のコマンドで実際のルールを評価する。

```sh
bash scripts/architecture/jqassistant-spike/run.sh
```

`run.sh` は一時ディレクトリだけにグラフDBと生成ルールを置き、`scan` → `analyze` を実行する。エラーやCLI未導入は成功として扱わない。jQAssistantスキャナがこの制約で使用する証拠は**マニフェスト**であり、TypeScript LCEではない。

TypeScript 7のLCE互換性は独立した受入項目とする。公式 `@jqassistant/ts-lce@1.4.4` はTypeScript 5.xのAPIを使用し、`typescript@7`は旧Compiler APIを提供しないため、実リポジトリをLCEで走査して抽出網羅性・未解決import・ソース座標を検証するまでは、TS7の構造的適合性を認定しない。製品側TypeScript 7をダウングレードしない。

## 受入・不採用条件

- StrictDoc変更が実際の規範グラフへ反映され、規範を読めない場合はfail-closedになる。
- 既存のLikeC4、要求登録簿を第二正本化しない。
- 負対照（UI → persistenceパッケージ依存）をjQAssistant自身のConstraintで検出する。
- TS7の構文・workspace importをLCEが実際に抽出できる。
- CIクリティカルパスと取得・起動コストを実測する。

現時点で上のjQAssistant実機・LCE・CI性能は未確認。導入可否判断には、対応する実行証跡が必要。
