# Codexiaへの貢献規約

[文書索引](docs/README.md)、[設計正本の優先順位](docs/architecture/DOCUMENTATION-AUTHORITY.sdoc)、[システム設計](docs/architecture/SYSTEM-DESIGN.sdoc) と対象領域の正本を確認する。実装・テストは承認済み設計に適合させる。現在の実装内容を設計正本とみなさない。

外部依存関係は [ライブラリ採用規約](docs/architecture/DEPENDENCY-POLICY.sdoc) と [依存関係台帳](docs/architecture/DEPENDENCY-INVENTORY.sdoc) に従う。セキュリティに関わる汎用処理には保守されているライブラリを優先し、最新安定版を選ぶ。manifestのSemVer範囲とlockfileの解決済みバージョンを区別し、互換性上の例外は根拠を記録して関連契約を検証する。採用理由、連動更新条件、互換性上の例外を変更する場合は同じPRで台帳を更新する。依存の採用は実装・CI検証の完了を意味しない。

- 実装前に対象課題と受入条件を確定する。
- 独立branchで作業し、PRを提出する。mainを直接変更しない。
- Coreの依存境界と共通の認可・変更・復旧契約を維持する。
- 動作変更、関連依存、実行した検証を記録する。
- 作業リポジトリ、原稿、資格情報、キャッシュ、embedding、モデル成果物をGitに含めない。
- エージェント利用時は該当する組織の規律に従う。

必要時は `pnpm install --frozen-lockfile` を実行する。ローカル検証は影響する契約に応じて選ぶ。単体検証には既存の `pnpm test:unit:changed` を使い、該当する型、ビルド、監査、ブラウザー、統合、配備検証を行う。[エージェント検証規律](AGENTS.md#validation)、[CI/CD](docs/verification/CI-CD.sdoc)、[検証手順](docs/verification/VERIFICATION-REFERENCE.sdoc) に従う。ローカル選択検証は必須のexact-head CIを代替しない。検証は公開・配備を伴わない。公開は [承認制Release Workflow](docs/verification/OCI-RELEASE.sdoc) が担う。

## 共通クラウド開発環境

Claude Code CloudとCodex Cloudは、同一の `scripts/dev/setup.sh` を使用する。環境設定、キャッシュ復元、DB・ブラウザーの追加準備は [クラウド開発手順](docs/verification/CLOUD-DEVELOPMENT.sdoc) を参照する。

<a name="pull-requests-and-commits"></a>

## PRとコミット

すべてのPRで [PRテンプレート](.github/PULL_REQUEST_TEMPLATE.md) を使う。固定の4見出しと順序は維持し、案内コメントを簡潔な事実に置き換える。本文には当初の計画ではなく、実際の変更と現時点の証拠を記載し、差分や検証状態に応じて更新する。

- **Summary:** 課題と目的を記載し、該当するIssueまたは承認済み設計を参照する。
- **Changes and scope:** 実装した動作と重要な設計判断を記載する。レビューに関係する不変条件や対象外を示す。
- **Validation:** 実行した検証と観測結果を記載する。成功、失敗、実行中、スキップ、阻害、未実行を区別し、関連CIを参照する。別コミットの成功を流用しない。性能変更では測定条件とばらつきを示し、同じ指標で変更前後を比較する。単一測定だけで因果関係を断定しない。
- **Risks and follow-up:** 該当する既知の制約、未検証の受入条件、残作業、運用・Releaseの境界を記載する。既知の事項がなければ `None identified` と記載する。未検証の動作を完了扱いしない。

画面変更ではスクリーンショットや操作証拠、配備変更では本番・rollback・承認の境界を該当時に示す。無関係な空見出しは作らない。未完成の実装はDraft PRにする。実装が完成していれば、CI実行中という理由だけでDraftにしない。本文が完成してもマージ可能とは限らない。[AGENTS.md](AGENTS.md) のexact-head検証と承認条件に従う。

コミット件名は変更範囲を明確にし、適切な場合は `type(scope): summary` 形式を使う。正確なGit author/committer情報、正当な人間の共同著者情報、暗号署名を維持する。ツールによる自動付与の帰属表記とPRへの報告集約は [実行規律](AGENTS.md#execution) に従う。

<a name="documentation"></a>

## 文書

Codexia自身の設計・要求・運用・検証文書は日本語を標準とし、機械識別子と固定形式は維持する。SDocの執筆、文書の階層化、改訂時の受入は [SDoc執筆規約](docs/architecture/SDOC-AUTHORING.sdoc) に従う。

アーキテクチャ変更は実装前に対象領域の設計正本を更新する。[文書の正本と優先順位](docs/architecture/DOCUMENTATION-AUTHORITY.sdoc) に従い、規範・運用手順・提案・履歴証拠を区別する。設計と実装の不整合は、明示的な設計変更が承認されるまで逸脱として扱う。

文書は利用者・貢献者・運用者が参照し続ける資料として保守する。対応する動作、責務、不変条件、再現可能な手順を記載する。設計提案は意図する契約を示し、対応済みの実動作と区別する。

日付、日付付きファイル名、調査時点のbranch/commit、Issue/PR/Epic番号、作業の波・実装フェーズ、作業指示、進捗表、実行結果は維持文書に含めない。作業管理はIssue/PR、機械的な実行結果は検証artifactに記録する。必要なAPI識別子、設定名、依存バージョン、artifact digestのプレースホルダーは使用する手順に記載する。

文書の移動・削除時は参照を更新する。相対リンクとコマンドを実際のリポジトリで確認する。ライセンス・由来の表示義務、変更してはならない検証入力を維持し、過去の監査資料を製品指示として扱わない。

セキュリティ上の問題は [SECURITY.md](SECURITY.md) に従う。
