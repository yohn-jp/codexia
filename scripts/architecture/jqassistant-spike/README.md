# StrictDoc／LikeC4／実装グラフ適合性スパイク

本PRは本番CIやG5を置換しない独立実証である。仕様を決めたスクリプトがStrictDoc本文の日本語やUIDを検索して独自の固定Cypherを出力する方式は、設計適合の正規実装として採用しない。

## 所有と実行データ

| データ | 正本／取得方式 | 機械的な意味 |
| --- | --- | --- |
| 製品要求・制約 | ネイティブStrictDocと既存共有Grammar `codexia.sgra` | `ARCH_CONSTRAINT` の `SUBJECT`、`PREDICATE`、`RELATION`、`OBJECT`、`SCOPE`、採用状態 |
| 構成要素と実装所有 | `docs/architecture/likec4/model.likec4` | 既存要素IDと `metadata.sourceWorkspace`。pnpm workspaceのpackage.jsonから実パッケージ名を確認 |
| 実装観測 | 正規ソースのTypeScript/TSX AST | Babel TypeScript parserによる静的import／re-export関係と実ファイル・行番号 |
| 実装依存の追加観測 | 公式jQAssistant TypeScript LCE | `TS:Module -> DEPENDS_ON -> TS` をNeo4jにscanする初期の実証。個別の規範制約の正本ではない |
| 適合性 | `graph-conformance.mjs` | 規範グラフと観測グラフの共通 `FORBID_DIRECT`／`REQUIRE_EDGE` 判定。出力JSONは使い捨ての派生物 |

StrictDocの自然言語をパースして意味を推測しない。規範の所有先の `[ARCH_CONSTRAINT]` に明示した列挙型フィールドだけを実行可能な制約とする。StrictDoc CLI 0.32.1の標準JSON exportから `_NODE_TYPE=ARCH_CONSTRAINT` を抽出し、UID／owner／状態／LikeC4参照を検証する。LikeC4は既存G5のModel JSON exportを利用する。

採用済み・CURRENT以外の制約は明示的に `NOT_APPLICABLE` として列挙し、勝手に認定しない。未知のowner、LikeC4要素、未対応演算、未解析ファイル、未知の `@codexia/*` パッケージ参照はBLOCKEDとして処理を止める。

## 現行の制約範囲

- `ARCH-WEB-001` はDesktop WebからPostgreSQL adapterのproduction TypeScript実装への直接静的依存を禁止する。SQLアクセス全般を証明するものではない。
- `ARCH-CORE-001` はCoreから任意module実装への直接静的依存を禁止する。`packages/module-runtime` は別の抽象境界である。
- `ARCH-API-001` はAPI実装からCoreへ少なくとも1本の直接静的依存を必要とする。これは実行時APIが正しく動作することの証明ではない。

`FORBID_DIRECT` の違反は観測された直接エッジを、`REQUIRE_EDGE` の欠落はカバレッジが確定したproduction TypeScript静的importスコープでの不在を根拠として報告する。将来の `FORBID_PATH` や認可・データフロー・状態遷移は、この実証では未実装である。

AST解析は、既存のroot devDependency `@babel/parser@8.1.3` を利用する。**TypeScript 7のネイティブGoコンパイラには従来のJS Compiler APIがない**ため、`typescript@7` の `createSourceFile` があると仮定しない。import宣言、re-export、TS import-equalsを対象とする。dynamic import、CommonJS require、実行時制御フロー、他言語、テストファイルは今回の `TS_STATIC_IMPORT/PRODUCTION` スコープに含めない。

## 独立受入

```sh
node --test scripts/architecture/jqassistant-spike/graph-conformance.test.mjs
bash scripts/architecture/jqassistant-spike/typed-acceptance.sh
```

PR-onlyの `.github/workflows/jqassistant-spike.yml` は同じブランチのexact HEADを取得し、StrictDoc export、LikeC4 validate/export、既存sourceのAST抽出と正常系を評価し、postgreSQL adapter参照を注入した実SourceFileで `DEVIATION` と行番号を要求する。

同じ汎用エンジンで、模擬fixtureの `REQUIRE_EDGE` 不在は `MISSING`、追加制約UIDは追加コードなしで判定できることを検証する。本文だけを言い換えても構造化契約の出力は不変である。既存のjQAssistant CLI/LCEを実行する `ci-acceptance.sh` は補完的な初期実証として残し、こちらの固定CypherだけをStrictDoc連携の成果として扱わない。

新規依存はルートに追加しない。すべての成果はこのPRの証拠であり、mainや既存Verifyへ統合・マージしない。
