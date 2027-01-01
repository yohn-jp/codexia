# Codexiaの文書

CodexiaはPostgreSQLを基盤とする執筆環境です。最小構成のCoreに、信頼された任意モジュールを追加できます。Gitリポジトリを使った保存と公開は実行時の機能に含みません。アーキテクチャの正本は現行コードではなく、承認済みの設計文書です。まず[文書の正本と保守規則](architecture/DOCUMENTATION-AUTHORITY.sdoc)と[システム設計](architecture/SYSTEM-DESIGN.sdoc)を確認してください。実装とCIは適合を確認する証拠であり、仕様の代わりにはなりません。

設計を変更するときは、[貢献規約](../CONTRIBUTING.md)に従って担当領域の正本を更新してください。採用済みの設計はStrictDocで管理します。未採用案はIssue、設定値は各設定ファイル、検証結果はCI・PRと成果物、変更履歴はGitで確認できます。

- [設計変更と要求の追跡](#設計変更と要求の追跡) · [システム構成とデータ管理](#システム構成とデータ管理) · [APIとセキュリティ](#apiとセキュリティ)
- [画面設計と執筆操作](#画面設計と執筆操作) · [iOSの設計と実機受入](#iosの設計と実機受入) · [配備から更新と復旧まで](#配備から更新と復旧まで)
- [開発環境と検証](#開発環境と検証) · [公開サイトと設計図](#公開サイトと設計図)
- [導入資料と作業履歴](#導入資料と作業履歴) · [補助・運用文書の一覧](#supporting-documents)

## 設計変更と要求の追跡

| 調べたいこと | 参照先 |
| --- | --- |
| 文書の優先順位と変更管理 | [文書の正本と保守規則](architecture/DOCUMENTATION-AUTHORITY.sdoc) — 設計を先に承認する管理規則 |
| SDoc執筆・日本語表記・文書階層 | [SDoc執筆規約](architecture/SDOC-AUTHORING.sdoc) — 正本の記述、分割、閲覧、受入 |
| 製品要求と安定した要求ID | [要求管理規約](requirements/REQUIREMENTS-GOVERNANCE.sdoc) · [要求登録簿](requirements/REQUIREMENT-REGISTER.sdoc) — 初期採用要求と明示された不足。完全な追跡の証明ではない |
| 要求 → 設計 → コード → 試験 → 証拠の対応 | [双方向トレーサビリティ](verification/TRACEABILITY-REGISTER.sdoc) — 実装・試験・証拠への追跡。適合認定とは区別する |
| コーディング規約・変更と統合 | [仕様駆動アーキテクチャの変更・統合契約](architecture/SPECIFICATION-IMPLEMENTATION-CONTRACT.sdoc) — 実装・テストの追加判定と統合条件 |
| 承認済みの仕様ツールチェーンと代替案 | [仕様ツールチェーン設計](architecture/SPECIFICATION-TOOLCHAIN.sdoc) — 採用対象と実装の未認定状態 |
| 設計文書と要求の移行 | [仕様ツールチェーン: StrictDoc採用](https://yohn-jp.github.io/codexia/requirements/html/docs/architecture/SPECIFICATION-TOOLCHAIN.sdoc.html#DOC-ARCHITECTURE-SPECIFICATION-TOOLCHAIN-strictdocによる設計正本の全面移行採用済み方針) · [StrictDoc追跡性](requirements/STRICTDOC-TRACEABILITY.sdoc) · [移行受入](https://yohn-jp.github.io/codexia/requirements/html/docs/verification/SPECIFICATION-TOOLING-ACCEPTANCE.sdoc.html#DOC-VERIFICATION-SPECIFICATION-TOOLING-ACCEPTANCE-strictdoc全面移行の受入) — ネイティブSDocの正本と、移行を検証する独立した受入条件 |
| 仕様検証と公開文書 | [ツール受入](verification/SPECIFICATION-TOOLING-ACCEPTANCE.sdoc) — CI判定条件、LikeC4、Threagile、k6、Scalar、単一のPages公開処理 |
| 自社管理ファイルの名前と配置 | [ソース配置・命名](architecture/SOURCE-LAYOUT-CONVENTIONS.sdoc) — 採用済みの命名と配置の規約 |
| 外部依存、現行版の方針、採用ライブラリ | [ライブラリ選定方針](architecture/DEPENDENCY-POLICY.sdoc) — 採用理由、例外、連動条件。依存値は各マニフェストとlockfileが所有する |

## システム構成とデータ管理

| 調べたいこと | 参照先 |
| --- | --- |
| 全体アーキテクチャと信頼境界 | [システム設計](architecture/SYSTEM-DESIGN.sdoc) — システム設計の正本 |
| 内部の責務分担、保守性、Desktop版React Webの内部構造 | [内部境界](architecture/INTERNAL-BOUNDARIES.sdoc) — 層、状態の所有、調整役、効果処理、描画 |
| 保存、スナップショット、変更、認証 | [Coreアーキテクチャ](architecture/CORE.sdoc) |
| PostgreSQLのドメインとスキーマ不変条件 | [データモデル](architecture/DATA-MODEL.sdoc) — ドメイン設計の正本 |
| PostgreSQLのスキーマ管理 | [DB詳細契約](architecture/DATABASE-DETAIL-CONTRACT.sdoc) — 宣言的SQLの所有範囲、初期化、版間移行の承認と復旧 |
| PostgreSQLスキーマの検証目標 | [PostgreSQL検証](architecture/POSTGRES-CONTRACT-VERIFICATION.sdoc) — SQL、pgTAP、カタログ、tbls、隔離復元 |
| バックエンド読み取りモデル、スナップショットの再利用、拡張性 | [バックエンド読み取りモデル](architecture/BACKEND-READ-MODEL.sdoc) — 規範的目標 |
| 任意モジュールの所有とライフサイクル | [モジュール](architecture/MODULES.sdoc) |
| パネル、前景読み取り、検索、用語 | [モジュール型ワークスペース](architecture/MODULAR-WORKSPACE.sdoc) |
| 原稿のGoogle Docsへの公開(一方向) | [Google Docs公開の契約](architecture/DRIVE-SYNC-CONTRACT.sdoc) — 正本の境界、本文の忠実な公開、条件付き更新 |
| 作品を持ち出すためのエクスポート | [作品エクスポート契約](architecture/OPEN-WORK-EXPORT-CONTRACT.sdoc) — OWNER-APIによるエクスポートの実装契約 |
| 持ち出し可能な作品JSON、新規作品の取り込み、一度限りの移行 | [作品データの持ち出し形式](authoring-portable.sdoc) |

## APIとセキュリティ

| 調べたいこと | 参照先 |
| --- | --- |
| 外部サービスとプロトコルの接点 | [外部インターフェース](architecture/EXTERNAL-INTERFACES.sdoc) — 信頼、資格情報、障害・復旧、実装対応 |
| 脅威モデル | [脅威モデル](architecture/THREAT-MODEL.sdoc) — 信頼境界と脅威・対策の対応 |
| Passkey優先のログイン、任意のOIDC管理、API OAuth、BOLA防止 | [API認証と認可](architecture/API-AUTHN-AUTHZ.sdoc) — 現在の挙動と採用済み目標。配備証拠ではない |
| 主体・URL・HTTP認可契約 | [経路認可](architecture/ROUTE-AUTHORIZATION-CONTRACT.sdoc) — URL、主体、method、setup/owner状態ごとのAPI権限 |
| Ownerが管理するOIDC | [Owner管理OIDC契約](architecture/OWNER-OIDC-MANAGEMENT-CONTRACT.sdoc) — 登録、有効化、Revisionの規則 |
| 追加利用者の招待と認可 | [追加利用者の認可契約](architecture/MEMBER-AUTHORIZATION-CONTRACT.sdoc) — 招待、作品・操作単位の権限、停止と監査 |
| HTTP APIの要求・応答・エラー契約 | [API契約](architecture/API-CONTRACT.sdoc) — 意味上のAPI契約、競合、復旧。method/path、DTO、operationIdはTypeSpecが所有する |
| HTTP/APIをスキーマ先行で定義する目標 | [TypeSpec → Fastify/Orval](architecture/HTTP-PLATFORM-MIGRATION.sdoc) — スキーマ先行のFastify経路、生成クライアント、受入条件 |
| MCP OAuthのリソースメタデータと操作スコープ | [単独MCP OAuth](architecture/MCP-OAUTH.sdoc) |
| MCPプロトコルの更新 | [MCP SDK v2移行](architecture/MCP-V2-MIGRATION.sdoc) — ステートレスなトランスポート、OAuth、適合検証 |
| 外部AI連携と内部LLMの凍結 | [MCP優先の創作アーキテクチャ](architecture/MCP-FIRST.sdoc) |

## 画面設計と執筆操作

| 調べたいこと | 参照先 |
| --- | --- |
| デザイン、情報設計、UX受入 | [デザインとUX契約](design/UX-CONTRACT.sdoc) — 規範的な目標。実行時の適合認定ではない |
| 全画面・操作部品・利用者の導線 | [画面操作カタログ](design/SCREEN-CONTROL-CATALOG.sdoc) — 画面経路、CTA、エラー、認可の追跡 |
| 利用者向け画面遷移と復旧 | [利用者画面の遷移](design/USER-SCREEN-FLOW.sdoc) — 状態遷移の正本 |
| Ownerのセキュリティ管理と管理境界 | [管理画面の遷移](design/ADMIN-SCREEN-FLOW.sdoc) — Desktop Web Console、Owner登録、Passkeyとセッション管理、保存済みOAuth権限の失効。Owner管理OIDCは設計目標。Backup操作には運用者による準備と独立した配備受入が必要 |
| 個別画面の状態図 | [画面状態一覧](design/SCREEN-STATE-ATLAS.sdoc) — 論理画面の全遷移と復旧経路 |
| 操作と復旧の状態 | [操作契約](design/INTERACTION-CONTRACT.sdoc) — 採用済み操作契約 |
| 編集、復旧、履歴、レイアウト | [執筆ガイド](authoring.sdoc) |
| 視覚デザインシステム | [アプリデザインシステム](../app/DESIGN.md) — 視覚方針とOwner確認済みの判断の正本 |
| XStateによる状態機械の採用 | [XState v5契約](design/XSTATE-STATE-MACHINE-CONTRACT.sdoc) — 保存と復旧を先に扱い、サーバーとDBの独立した不変条件も維持する |
| アウトラインツリー統合 | [Headless Treeアウトライン](design/HEADLESS-TREE-OUTLINE.sdoc) — アウトライン統合契約 |
| 試読ファイルと読者リンク | [公開設計](design/PUBLISHING.sdoc) |

## iOSの設計と実機受入

| 調べたいこと | 参照先 |
| --- | --- |
| SwiftUIの実装と責務 | [iOS SwiftUIアーキテクチャ](architecture/IOS-SWIFTUI-ARCHITECTURE.sdoc) — 画面構成、エディター、API接続、下書きの復旧 |
| iOSネイティブの視覚デザイン | [iOSデザインシステム](../ios/DESIGN.md) — 情報階層、配色、文字、画面構成と操作の表現 |
| iOSネイティブ執筆 | [iOS執筆](design/MOBILE-AUTHORING.sdoc) — 執筆・読書中の操作と原稿保護 |
| iOSネイティブの操作規則 | [ネイティブ操作](architecture/MOBILE-INTERACTION-UX.sdoc) |
| 開発中の検証と開発用Mac | [iOSの開発検証](verification/IOS-DEVELOPMENT.sdoc) — Linux・Macのコマンド、準備、遠隔利用、復旧 |
| ビルド・署名・実機検証 | [iOS配布・検証](deployment/IOS-CLIENT.sdoc) — 未署名IPAと個人端末での受入 |

## 配備から更新と復旧まで

| 調べたいこと | 参照先 |
| --- | --- |
| 本番配備のライフサイクルと経路選択 | [配備ライフサイクル](deployment/DEPLOYMENT-LIFECYCLE.sdoc) — 規範的な状態分類、初回pairの有効化、互換更新、保守・復旧、共通の受入条件 |
| エッジUI、APIサービス、運用 | [配備](deployment/DEPLOYMENT-REFERENCE.sdoc) |
| 初回配備とCloudflare IaC（採用済み） | [初回構成（Node.js / OpenTofu / PostgreSQL）](deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc) — 専用VMへの初回導入設計、短期Cloudflareトークン、状態の復元、承認とActionsへの引き渡し、初回構成の操作性、識別情報、承認、復旧、受入の不変条件 |
| 初回の本番導入に使うローカル運用 | [初回本番導入](deployment/PRODUCTION-BOOTSTRAP.sdoc) — ローカルBootstrapの運用手順 |
| 単独VMの宣言的構成 | [コードとしてのインフラ管理](deployment/IAC.sdoc) |
| 初回構成機能のAPT配布とR2公開 | [APT配布とR2公開](deployment/APT-DISTRIBUTION.sdoc) — 署名、公開先変数、配布・更新の規範的設計 |
| 初期VM、使い切りの初回設定キー、最初のOwner、復旧 | [初回配備の流れ](deployment/INITIAL-DEPLOYMENT-FLOW.sdoc) — SSH接続可能なVM、native host、Workersの初回設定専用モード/API、保護された有効化、既存Ownerの復元契約 |
| 互換性のあるバックエンド更新とロールバック | [更新の流れ](deployment/UPDATE-FLOW.sdoc) — 状態遷移の正本 |
| Ownerによるバックアップ管理 | [バックアップコンソール契約](architecture/BACKUP-CONSOLE-CONTRACT.sdoc) · [バックアップ画面遷移](design/ADMIN-SCREEN-FLOW.sdoc) — 設定と証拠を扱うOwner向け画面。APIと実行処理は運用者が用意する |
| バックアップコンソールの運用制御 | [バックアップコンソール制御面](deployment/BACKUP-CONSOLE-OPERATIONS.sdoc) — 運用者側の実行・運用境界 |
| PostgreSQLの復旧とバックアップの簡素化 | [バックアップ契約](deployment/BACKUP.sdoc) |
| 復元済み環境の引き渡し | [保護された復旧](deployment/PROTECTED-RECOVERY.sdoc) — 復元後の保護された引き渡し |

## 開発環境と検証

| 調べたいこと | 参照先 |
| --- | --- |
| クラウド開発環境 | [クラウド開発](verification/CLOUD-DEVELOPMENT.sdoc) — 準備済み環境と検証コマンドの入口 |
| 開発・検証コマンド | [検証リファレンス](verification/VERIFICATION-REFERENCE.sdoc) — ローカル検証、実DBから最新宣言へのスキーマ差分確認 |
| 試験設計と証拠の置き場 | [試験アーキテクチャ](verification/TEST-ARCHITECTURE-OPTIMIZATION.sdoc) — 規範的目標 |
| CI構成、成果物の信頼性、認定、配信条件 | [CI/CD設計](verification/CI-CD.sdoc) — 規範的目標 |
| ブラウザーE2Eの実行と最適化 | [E2E実行](verification/E2E-EXECUTION.sdoc) — Chromiumの実行対象、移行判定条件、テスト用データと成果物の再利用、実測に基づく最適化 |
| UIの視覚プレビューとImpeccable Detector | [UIプレビューと検査](verification/UI-PREVIEW.sdoc) — 使い捨てPostgreSQL、API、認証済み視覚基準 |
| HTTP/MCP適合検証 | [HTTP適合検証](verification/HTTP-CONFORMANCE.sdoc) · [MCP適合検証](verification/MCP-CONFORMANCE.sdoc) — Schemathesisとプロトコルの適合検証 |
| 単独のイメージ検証 | [OCI検証](verification/OCI.sdoc) |
| 復旧、MCP、モデルの受入 | [統合検証](verification/INTEGRATION.sdoc) |
| 配備ライフサイクルの状態遷移検証 | [配備状態遷移検証契約](verification/DEPLOYMENT-LIFECYCLE-VERIFICATION.sdoc) — R0〜R8の正本に対する全ケース、判定基準、証明層とCI・実環境の境界 |
| 性能計測 | [性能計測](performance/PERFORMANCE-MEASUREMENT.sdoc) · [Repowise Runtime計測](performance/REPOWISE-RUNTIME-MEASUREMENT.sdoc) |

## 公開サイトと設計図

| 調べたいこと | 参照先 |
| --- | --- |
| 公式製品サイト | [製品サイト](design/PRODUCT-SITE.sdoc) — 製品の価値を先に示す編集方針、誤解を招かないdemo、視覚・操作の受入、独立したCloudflare配信 |
| GitHub Pagesの機能一覧と公開境界 | [Pages機能一覧](verification/CI-CD.sdoc) — 生成経路、データソース、公開要件 |
| 開発Pagesの統合ポータルと画面遷移 | [PagesサイトマップとUX設計](design/DEVELOPMENT-PAGES-UX.sdoc) — ポータルと共通ナビゲーション。生成機能はPages機能一覧を参照 |
| 図とソースの対応 | [アーキテクチャ図アトラス](https://yohn-jp.github.io/codexia/architecture/) · [表示と検証](verification/ARCHITECTURE-ATLAS.sdoc) — SVG図の表示、Repository Audit Pagesによる生成と検証 |

## 導入資料と作業履歴

導入例や過去の作業を調べるための資料です。現行の配備経路は「配備から更新と復旧まで」で確認してください。

| 調べたいこと | 参照先 |
| --- | --- |
| インストールとローカル起動 | [リポジトリREADME](../README.md) |
| ローカル推論の参照構成 | [参照構成の導入手順](../deploy/local-inference/README.md) — Unsloth と Gemma 4 12B QAT の取得元・起動値（`profile.json`）と導入・更新。接続契約はMCP優先アーキテクチャを正本とします |
| ソースの所有者とライセンス | [ソース由来](architecture/SOURCE-PROVENANCE.md) |
| スクリプトの移行追跡 | [Issue #690](https://github.com/yohn-jp/codexia/issues/690) — 実装計画と全パス一覧。規範文書ではない |
| 廃止済みエポック切替 | [エポック切替](deployment/EPOCH-CUTOVER.sdoc) — 廃止した協調エポック配備の記録 |

<a name="supporting-documents"></a>

## 補助・運用文書の一覧

運用手順や実装の背景を調べるときに参照してください。設計の優先順位は「設計変更と要求の追跡」で確認できます。

| 範囲 | 文書 | 権限・位置付け |
| --- | --- | --- |
| ガバナンス | [エージェント規約](../AGENTS.md) · [セキュリティ報告](../SECURITY.md) | 貢献・開示方針。別のアーキテクチャ正本ではない |
| 製品概要 | [製品の目的](../app/PRODUCT.md) | 製品の意図と採用済みUXの文脈 |
| 認証の払い出し | [Better Auth運用手順](deployment/ANSIBLE-AUTH-RUNTIME.sdoc) | 運用手順 |
| 基本配備 | [native配備](deployment/ANSIBLE-PUSH-DEPLOYMENT.sdoc) · [基本ランタイム](deployment/POSTGRESQL-BASE-RUNTIME.sdoc) · [基本シークレット](deployment/ANSIBLE-BASE-SECRETS.sdoc) | 配備設計に従う運用手順 |
| エッジ設定 | [Cloudflare Access方針移行](deployment/ACCESS-POLICY-MIGRATION.sdoc) | 運用手順 |
| リリースと引き渡し | [Push配備手順](deployment/PUSH-DEPLOYMENT.sdoc) · [引き渡し再検証](deployment/BACKEND-HANDOFF-REVALIDATION.sdoc) | 更新設計に従う運用手順 |
| 復旧 | [暗号化バックアップ、S3互換ストレージ、隔離復元](deployment/BACKUP.sdoc) · [使い捨てホスト受入](deployment/PUSH-HOST-CI.sdoc) | 運用手順と復旧受入要件 |
| アーキテクチャ判断 | [最適化の境界](architecture/decisions/OPTIMIZATION-BOUNDARIES.sdoc) | 採用済みの範囲制限。旧実行時環境の正本ではない |
| CIの可観測性 | [CIダッシュボード](verification/CI-DASHBOARD.sdoc) | 検証・可視化の案内。実行時環境の正本ではない |
| モジュール実行時環境 | [モジュール実行時環境](architecture/MODULE-RUNTIME.sdoc) · [Diagnostics用語集の由来](../modules/diagnostics/src/data/README.md) | ライブラリ案内と由来情報 |
| 素材と性能テスト用データ | [アイコン設計](design/BRAND-ICON.sdoc) · [性能ハーネス](performance/PERFORMANCE-HARNESS.sdoc) | 実装・検証の案内 |

`app/.impeccable/`配下のツール生成設計記録、`docs/superpowers/`配下の日付付き計画、`evidence/`配下の移行記録、`.agents/`配下の第三者が同梱したスキル、Assistantの`*.prompt.md`テンプレートは、**Codexiaの規範的なアーキテクチャ文書ではありません**。必要な出典表示とライセンスを維持してください。現行製品の方針に見せるためだけに、同梱された上流資料を書き換えないでください。
