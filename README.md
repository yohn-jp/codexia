# Codexia

**作品を育てるための執筆ワークスペース。**

Codexia は、1人の作者が原稿を執筆し、作品の構成や資料を整理しながら改稿を重ねるためのセルフホスト型アプリケーションです。執筆に必要な Core は外部の生成 AI や解析モデルに依存せず、検索・分析・外部 AI 連携を必要に応じて追加できます。

- **執筆と改稿:** 確定した改訂を保存し、過去の改訂を確認・復元できます。競合が起きても未保存の下書きを保持し、差分を確認できます。
- **作品と資料の管理:** 階層化された文書、知識（Knowledge）、根拠資料（Evidence）、本文中の参照位置（Text Anchor）、改訂履歴を作品単位で関連付けます。
- **作業環境の調整:** エディター、アウトライン、インスペクター、履歴、レビューなどのパネルを用途に合わせて配置できます。
- **外部 AI との連携:** モジュールや MCP クライアントは割り当てられた範囲で読み取り・計算・提案を行います。原稿への反映には作者の承認が必要です。
- **作品の持ち出し:** `codexia-work/v1` 形式の JSON で作品をエクスポートし、別プロジェクトとしてインポートできます。履歴全体の保全や運用バックアップとは別の機能です。

## 現在の提供範囲

| 対象 | 状態 |
| --- | --- |
| **Desktop Web** | 現在の主な執筆環境です。**Windows の Chrome / Edge（Chromium 系）**を正式対応範囲とします。 |
| **iOS ネイティブ** | SwiftUI による独立したクライアントを設計対象としていますが、開発・自動 Xcode 検証は一時停止中です。端末での受入は未完了で、現在の提供対象ではありません。 |
| **Mobile Web / PWA** | 執筆機能の対象外です。旧 `/mobile/` ルートと Capacitor WebView による執筆機能は廃止済みです。 |
| **その他の OS・ブラウザー** | 作者向け UI の互換性・回帰保証の対象外です。ただし、公開閲覧や認証にはそれぞれの要件が適用されます。対応範囲外であること自体は、User-Agent によるアクセス遮断を要求しません。 |

Core の執筆機能と、追加モジュールを組み込む Full 構成を区別しています。Full 構成に含まれる機能でも、すべてが本番で受入済みとは限りません。設計の採用、実装、CI での適合、本番での受入はそれぞれ独立して判断します。

詳しい製品境界は [システム基本設計](docs/architecture/SYSTEM-DESIGN.sdoc)、執筆操作は [作者向け機能](docs/authoring.sdoc)、iOS の扱いは [iOS アーキテクチャ](docs/architecture/IOS-SWIFTUI-ARCHITECTURE.sdoc) を参照してください。

## ローカルで試す

Desktop Web の動作を確認するには、永続的な本番環境とは独立した **UI プレビュー**を使用します。

**必要な環境**

- Node.js **24 以上**、ルートの [`package.json`](package.json) が指定する pnpm
- Docker または Podman（PostgreSQL 17 の一時コンテナーを起動できること）
- プレビューへ接続するブラウザー

リポジトリのルートで実行します。

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm ui:preview --no-capture
```

ブラウザーで **http://127.0.0.1:4173/desktop/** を開き、「OAuthでサインイン」から「IDプロバイダーでサインイン」を選んでください。ローカルの認証情報と PostgreSQL は使い捨ての検証用データです。プレビュー停止時にデータベースは削除されます。**本番の Passkey ログインやデータ永続化を検証したことにはなりません。**

追加モジュールを含む画面を試す場合は、次のコマンドで Full 構成を起動します。

```sh
corepack pnpm ui:preview --profile full --no-capture
```

スクリーンショット取得、UI スキャン、起動オプション、停止時の後始末は [UI プレビュー手順](docs/verification/UI-PREVIEW.sdoc) を参照してください。クラウド開発環境では [クラウド開発手順](docs/verification/CLOUD-DEVELOPMENT.sdoc) を使用します。

## アーキテクチャ

Codexia は、**PostgreSQL を確定データの唯一の正本**とし、UI・API・ドメイン・永続化・任意モジュールの責務を分離しています。

| 領域 | 主な構成と責務 |
| --- | --- |
| 作者向け UI | `app/` — React、CodeMirror、デスクトップ用の画面とローカル下書き |
| API・認証 | `packages/api/` — Fastify、Better Auth、セッション・OAuth・プロジェクト権限 |
| Core・契約 | `packages/core/`、`packages/contracts/` — 作品、改訂、提案、ドメイン操作 |
| 永続化 | `packages/persistence-postgres/` — PostgreSQL の操作、履歴、トランザクション |
| 任意モジュール | `modules/` — Core の責務を置き換えずに追加する機能 |
| 配備・運用 | `deploy/`、`scripts/deployment/` — VM 構成、初回導入、更新と検証 |

ブラウザーの IndexedDB は、サーバーへの確定前に下書きを保護するための復旧領域です。作品の第二正本ではなく、ブラウザーやオリジンのデータを消去するとローカル復旧コピーも失われます。Git を原稿の永続化・同期・復旧に使用しません。

通常の本番認証は Passkey と同一オリジンの Cookie セッションを使用します。MCP クライアントには別途 OAuth とプロジェクト単位の権限を適用します。Cloudflare Access を通過しただけでは、作品や操作への権限は付与されません。

構成図は [Architecture Atlas](https://yohn-jp.github.io/codexia/architecture/) から参照できます。構成・権限・保存についての正本は [システム基本設計](docs/architecture/SYSTEM-DESIGN.sdoc)、[データモデル](docs/architecture/DATA-MODEL.sdoc)、[認証・認可設計](docs/architecture/API-AUTHN-AUTHZ.sdoc) です。

### 外部 AI・MCP

任意の MCP モジュールは Streamable HTTP の `/mcp` とローカル stdio を提供します。HTTP クライアントは登録済み OAuth クライアントとして接続し、割り当てられた作品と `mcp:read`、`mcp:compute`、`mcp:propose` のスコープに制限されます。複数作品を割り当てられた場合は `/mcp?projectId=<assigned-id>` で対象を選択します。

MCP が提出した変更案は、作者の承認を経て適用します。生成 AI の実行自体は外部クライアントの責務であり、Codexia 内でのモデル実行を Core の前提にしません。接続要件と境界は [MCP OAuth 設計](docs/architecture/MCP-OAUTH.sdoc) と [MCP-first 設計](docs/architecture/MCP-FIRST.sdoc) を参照してください。

## 専用 VM への初回導入・運用

永続的な環境への初回導入は、ローカルプレビューや手動 OCI ビルドとは**別の認定・承認付き手順**です。対象は専用の **Ubuntu 26.04 x86-64 VM** です。

導入では、認定済み Bootstrap Release の検証を前提に、VM 内で Node.js の Bootstrap、Cloudflare 認証、OpenTofu、Ansible、rootless Podman Quadlet を使用します。初回の所有者登録と通常稼働への切り替えは別段階の確認・承認を要します。公開 UI、API、データベース、認証、バックアップの責務と受入条件を一つの起動コマンドで省略することはできません。

- **実行手順:** [ローカル Bootstrap 運用手順](scripts/deployment/local/README.md)
- **設計上の正本:** [ローカル Bootstrap / OpenTofu](docs/deployment/LOCAL-BOOTSTRAP-OPENTOFU.sdoc)
- **状態遷移と更新:** [配備ライフサイクル](docs/deployment/DEPLOYMENT-LIFECYCLE.sdoc)、[更新手順](docs/deployment/UPDATE-FLOW.sdoc)
- **データ保護:** [バックアップ設計](docs/deployment/BACKUP.sdoc)

現行の運用手順には、採用済みの対話 UX 設計とまだ一致していない箇所が明示されています。**設計書に記載された将来の操作を、現行 CLI の利用可能な機能として扱わないでください。** 本番での利用可否は対象環境の実受入で判断します。

## 開発・検証

主要な検証コマンドは次のとおりです。実行環境や変更内容に応じて必要なチェックを選びます。CI の認定結果とローカルの実行結果は区別してください。

```sh
pnpm typecheck
pnpm test
pnpm build
pnpm audit:core
```

統合的なローカル確認には `pnpm verify` を使用します。ブラウザー E2E、OCI、OAuth、配備、復旧などの追加検証は [検証手引き](docs/verification/VERIFICATION-REFERENCE.sdoc)、CI の責務と依存関係は [CI/CD 設計](docs/verification/CI-CD.sdoc) が定めます。ローカルテストや PR の成功だけで、本番へのリリース・配備は行われません。

変更作業は `main` へ直接書き込まず、独立したブランチから PR を提出します。手順とレビューの規約は [CONTRIBUTING.md](CONTRIBUTING.md) と [AGENTS.md](AGENTS.md) を参照してください。

## 設計書・開発ポータル

**設計の正本は承認済みの StrictDoc（`.sdoc`）等の所有文書です。** この README は概要と入口を示すもので、設計上の第二正本ではありません。コードや CI は実装・適合の観測結果であり、設計の代わりにはなりません。設計変更は [文書の正本と保守規則](docs/architecture/DOCUMENTATION-AUTHORITY.sdoc) と [SDoc 執筆規約](docs/architecture/SDOC-AUTHORING.sdoc) に従います。

- [文書索引](docs/README.md) — 領域ごとの設計、要求、運用、検証の参照先
- [開発ポータル](https://yohn-jp.github.io/codexia/) — 生成された技術資料の入口
- [要求・トレーサビリティ](https://yohn-jp.github.io/codexia/requirements/html/) — 要求と設計・検証の追跡
- [API リファレンス](https://yohn-jp.github.io/codexia/api/) — 公開用に加工された OpenAPI の閲覧
- [![Repowise](https://api.repowise.dev/badge/wiki/yohn-jp/codexia.svg)](https://repowise.dev/repo/yohn-jp/codexia?src=badge_wiki) — 外部サービスによるコード構造・変更履歴・品質の分析（認定証跡ではありません）
- [Code Map](https://yohn-jp.github.io/codexia/graph/) — コード依存関係の探索
- [CI Observatory](https://yohn-jp.github.io/codexia/ci/) — Actions の観測
- [Source Audit](https://yohn-jp.github.io/codexia/audit/) — 観測したブランチ HEAD とレビュー入力の取得

開発ポータルは**執筆アプリの本番環境ではありません**。Source Audit の資料は観測した SHA と除外範囲を伴うレビュー用入力であり、その生成自体が AI レビュー完了や全ソースの検証を証明するものではありません。公開物と出典の一覧は [Pages 機能台帳](docs/verification/PAGES-FUNCTION-INVENTORY.sdoc) を参照してください。

## ライセンスとセキュリティ

ライセンスは [MIT](LICENSE) です。脆弱性の連絡方法と公開範囲は [SECURITY.md](SECURITY.md) を参照してください。原稿、秘密情報、アクセストークン、DB ダンプなどをリポジトリや公開のレビュー資料へ含めないでください。
