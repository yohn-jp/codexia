# StrictDoc → TypeScript LCE → jQAssistant 適合性実証

**本番非採用の独立スパイク。** 現行のStrictDoc・LikeC4・API/CI正本、TypeScript 7およびVerify認定を変更しない。

## 評価の根拠

- 領域正本: docs/architecture/SYSTEM-DESIGN.sdoc の「論理レイヤーと依存関係」節。Desktop Webの表示層は直接SQLアクセスを行わず、永続化実装は packages/persistence-postgres が所有する。
- 要求: docs/requirements/REQUIREMENT-REGISTER.sdoc の REQ-DATA-001 が ACCEPTED / CURRENT。
- システム構成: docs/architecture/likec4/model.likec4 のweb/persistence要素。
- 実装の観測: 公式 @jqassistant/ts-lce 1.4.4 が app/tsconfig.json のTypeScript/TSXソースを解析し、jQAssistant 2.9.1 / TypeScript Plugin 1.4.4 がNeo4jの TS:Module → DEPENDS_ON → TS グラフへ取り込む。

Scriptは規範文面からUI・DBの責務を導出する。設計文面が変わったとき自動承認せず、停止する。生成したpolicy.jsonとjQAssistant XMLは派生物であり正本ではない。

**検証対象は「Desktop WebからPostgreSQL実装パッケージへの直接TypeScript依存の禁止」のみ。** 動的import、実行時SQL、間接的経路、認可全般をこれだけで証明するものではない。

## 実行と受入

ローカルの投影・LCEカバレッジテスト:

    node --test scripts/architecture/jqassistant-spike/project.test.mjs

公式のLCE、jQAssistant、Neo4jを実行するエンドツーエンド受入:

    bash scripts/architecture/jqassistant-spike/ci-acceptance.sh

PR専用の .github/workflows/jqassistant-spike.yml でも同じ実装を実行する。GitHub ActionsはPRの厳密なHEADを取得し、製品のpnpm依存関係はfrozen lockfileから導入し、LCEとjQAssistantを使い捨ての場所へ隔離する。

判定条件:
1. 原本のapp/tsconfig.jsonでLCEが発見した全ソースに対応するモジュールが存在し、ファイル解析例外が一つもない。
2. 実jQAssistantのスキャン・制約評価で本来のソースが適合する。
3. 元のTypeScriptソースとは別の使い捨てチェックアウトへ、PostgreSQL実装の実exportを参照する意図的な逸脱を注入し、LCEがその依存を抽出する。
4. 新しいDBへ取り込み、実jQAssistantが該当する制約IDで違反を報告し、Analyzeが失敗する。
5. 上記両系統の実測実行時間とsource SHAを記録する。

負対照が別のCLIエラーで落ちても適合性検証は成功ではない。LCEは個別ファイルの例外を握り潰すため、ソース数と抽出モジュール数の照合を独立ゲートにする。TS LCE内部はTypeScript 5.9を使用する。製品のTypeScript 7採用を変更せず、実際のソースが解析されたことを必須とする。

本スパイクの成果は独立した判定材料であり、G5や既存StrictDoc Traceabilityの置換・本番組込みは含まない。
