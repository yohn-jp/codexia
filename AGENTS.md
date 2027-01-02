# Codexia — エージェント実行規律

<a name="authority-and-scope"></a>

## 正本と作業範囲

最新の明示的なユーザー指示、承認済みIssue、対象領域の設計正本に従う。[文書の正本と優先順位](docs/architecture/DOCUMENTATION-AUTHORITY.sdoc) を確認する。実装・テスト・CIは適合の証拠であり、設計正本ではない。不整合は明示的に解決し、実装に合わせて仕様を変更しない。承認された成果を完成させ、周辺作業に範囲を広げない。不要な後方互換性、抽象化、要件を追加しない。実装・テストの追加、関数の構成とそのレビューは [コーディング規約](docs/architecture/SPECIFICATION-IMPLEMENTATION-CONTRACT.sdoc) に従う。

原稿の正本はPostgreSQLに限定する。製品対象はWindows ChromiumデスクトップWebとネイティブiOS SwiftUI。執筆用モバイルWeb・PWA、執筆UIのクロスブラウザー受入は対象外。公開・認証固有の検証義務は維持する。モックアップは仕様ではない。セキュリティ・配備の正本に従い、アプリのOwner権限をインフラ操作・復元の権限に転用しない。

[文書索引](docs/README.md) から作業に関係する正本だけを読む。主な入口は次のとおり。

- 製品・ドメイン：[システム設計](docs/architecture/SYSTEM-DESIGN.sdoc)、[データモデル](docs/architecture/DATA-MODEL.sdoc)、[MCP-first](docs/architecture/MCP-FIRST.sdoc)。
- UI：[UX契約](docs/design/UX-CONTRACT.sdoc)、[利用者画面](docs/design/USER-SCREEN-FLOW.sdoc)、[管理画面](docs/design/ADMIN-SCREEN-FLOW.sdoc)、[Webデザインシステム](app/DESIGN.md)、[iOS設計](docs/architecture/IOS-SWIFTUI-ARCHITECTURE.sdoc)、[iOSデザインシステム](ios/DESIGN.md)。
- 配備：[ライフサイクル](docs/deployment/DEPLOYMENT-LIFECYCLE.sdoc)、[Bootstrap/OpenTofu](docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc)、[IaC](docs/deployment/IAC.sdoc)、[バックアップコンソール](docs/architecture/BACKUP-CONSOLE-CONTRACT.sdoc)。
- 検証：[CI/CD](docs/verification/CI-CD.sdoc)、[テスト設計](docs/verification/TEST-ARCHITECTURE-OPTIMIZATION.sdoc)、[検証手順](docs/verification/VERIFICATION-REFERENCE.sdoc)、[実装契約](docs/architecture/SPECIFICATION-IMPLEMENTATION-CONTRACT.sdoc)。

## 実装前とレビュー時の責務確認

実装・修正・レビューでは、[内部責務境界](docs/architecture/INTERNAL-BOUNDARIES.sdoc) の「論理的な責務と実装の階層化」と対象領域の規定を確認する。

- 実装前に、呼び出し元から実装までたどり、変更する判断・状態・副作用を担う既存のモジュールを特定する。依存を組み立てる入口で、委譲先の判断を重複して実装しない。
- 差分を仕上げるときとレビュー時に、追加・変更した分岐、状態、購読、副作用、依存を変更理由と照合する。同じ判断を複数箇所で直す必要が生じていないか、独立した変更理由が一箇所に集まっていないかを確かめる。
- 分割は行数で決めず、責務の所在、依存方向、次に同じ仕様を変えるときの修正範囲がどう改善するかで判断する。構造だけを変える場合は公開契約と信頼境界を維持し、変更前後のテストで正常時・異常時の動作、処理順序、状態と副作用の寿命が保たれることを確認する。

<a name="execution"></a>

## 実行

対象の現状と関連する正本を確認し、必要な依存作業、commit、通常push、PR作成まで承認された変更を完遂する。独立した名前付きbranch/worktreeを使い、独立作業だけを並列化する。mainへの直接変更、force-push、ガードの迂回、無関係な編集、/goal、無断のIssue close・merge・Release・配備・本番操作は禁止。承認済みエージェントのGit identityを使用し、個人識別情報（匿名化した個人メールを含む）を追加しない。正当な著者情報と署名を維持する。ツールによる自動付与の帰属表記は削除対象・レビュー指摘・受入条件にしない。機密性のあるセッション情報は公開しない。

[貢献規約](CONTRIBUTING.md) とPRテンプレートに従う。進捗、判断、変更、検証、exact-head CI、阻害要因、残作業はPRに記録し、本文を最新に保つ。未完成の実装はDraftにする。セッション内で重複報告せず、実装作業の終了時はPR URLだけを返す。PRが不要または作成不能なら対象Issueに記録し、そのURLを返す。どちらにもアクセスできない場合だけ阻害要因を簡潔に示す。未解決の必須判断だけを確認する。報告目的の空PRは作らない。

レビューは実差分と正本、到達可能な動作を照合し、証拠のある指摘をまとめる。承認なしにコードを変更・mergeしない。承認済みの統合ではexact-head Verifyの成功を確認する。Merge Queue利用時はqueue-groupの正確な候補SHAでの認定を統合条件とし、手動のbase更新は不要。それ以外は最新mainを祖先に持つこととexact-head検証を確認する。該当時は既存の読取専用merge-readiness判定を使う。

<a name="validation"></a>

## 検証

準備済みクラウド環境と `bash scripts/dev/exec.sh <command> [args...]` を使う（[クラウド開発手順](docs/verification/CLOUD-DEVELOPMENT.sdoc)）。 最新mainを対象とする新規の独立監査・実装では、同手順の明示的な最新main準備入口でcheckoutを前進させてから着手する。既存PR・固定commit・継続中の作業は上書きしない。ツールチェーンが欠落・不一致なら検証済みとしない。必要時は `pnpm install --frozen-lockfile` を実行する。ローカル単体検証は `bash scripts/dev/exec.sh pnpm test:unit:changed` を使い、該当する契約・型・ビルド・ブラウザー・統合・配備検証を追加する。必須検証は既存CIの影響範囲判定と検証契約が決める。ローカル選択検証はexact-head Verifyを代替しない。実行中・スキップ・阻害・未実行を成功とみなさない。重複実行、固定sleep、無目的なCIポーリングを避け、実際の完了と上限付きの条件・イベント待機を使う。検証は公開・配備を伴わない。

大量の探索出力には任意のRTKを優先し、利用できなければ元のコマンドを使う。正本、差分、機械可読出力、失敗詳細、正式な証拠は加工せず読む。出力取得だけを目的に副作用のある操作を再実行しない。`rtk gain` は推定削減量であり、総トークン消費の実測ではない。

<a name="task-specific-guidance"></a>

## 作業別の参照

日本語文書は [日本語文書執筆スキル](.agents/skills/japanese-documentation/SKILL.md) と [SDoc執筆規約](docs/architecture/SDOC-AUTHORING.sdoc) に従う。自前のエージェント指示・貢献規約・PRの人間向け記述も日本語を標準とし、機械識別子と固定形式は維持する。Desktopの実質的なUI設計では有用な場合に [Impeccable](.agents/skills/impeccable/SKILL.md) を使い、対象画面サイズの実表示を確認する。iOSの視覚設計は [iOSデザインシステム](ios/DESIGN.md) と [iOS Interface Design](.agents/skills/ios-interface-design/SKILL.md)、SwiftUIの実装・レビューは [SwiftUI Pro](.agents/skills/swiftui-pro/SKILL.md) の該当資料を参照する。iOSでImpeccableのWeb指示を重ねず、両スキルの一般則よりiOSの正本、Appleの標準機能、既存のSDK・toolchainとTextKitの責務を優先する。不慣れなWeb標準機能は同梱の [Modern Web Guidance](.agents/skills/modern-web-guidance/guides) の該当資料を直接参照する。これは参考資料であり、スキルとして起動しない。iOS の画面を変更したら [Linux の画面プレビュー](.agents/skills/codexia-ios-preview/SKILL.md) で撮影して目視する。定型編集で検索や全体スキャンを強制しない。外部CLIは審査済みの固定版だけを使い、権限を拡大しない。プロジェクトの正本、対象範囲、依存・セキュリティ規約、PR報告規律を汎用スキルより優先する。必要な資料だけを読み、スキル利用の定型報告やセッションごとの報告は行わない。

外部スキルの導入・更新は採用対象を個別指定し、配布元の全スキルを一括導入しない。Modern Web Guidanceの更新は [資料の取得規律](.agents/skills/modern-web-guidance/SOURCE.md) に従い、別の一時ディレクトリで選択取得する。更新後は `skills-lock.json` と実ファイルを照合し、対象外のスキルを残さない。iOSの2スキルは同lockの固定commitから審査済みの対象スキルだけを取得し、`.agents/skills/` の原本を `.claude/skills/` から相対リンクで参照する。配布元のランタイムや任意のプラグイン・インストーラーを追加せず、[iOS Interface Design](.agents/skills/ios-interface-design/LICENSE) と [SwiftUI Pro](.agents/skills/swiftui-pro.LICENSE) のMIT Licenseを保持する。

恒久的な実行規律は本書、製品の設計判断は各領域の正本に記載する。Auto memoryには再利用可能な運用知見だけを残し、作業履歴、CI状態、規律の複製、別仕様は保存しない。作業管理はIssue/PR、機械的な証拠はartifactに記録する。
