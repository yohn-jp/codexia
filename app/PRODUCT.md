# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

主な利用者は日本語の小説を書く個人の作者である。作品・巻・章・シーンを管理しながら、執筆、改稿、読書、資料参照、変更のレビューを行う。

## Product Purpose

日本語の小説を書く作者が、作品・章・シーンを体系的に管理しながら、執筆・推敲・資料参照・レビューを一つの環境で行い、創作の文脈を途切れさせずに作品を完成へ導けること。

## Positioning

Codexiaは原稿を中心に据えた執筆環境であり、執筆・改稿・資料参照・読書・レビューを行き来しても創作の文脈を保ち、作者が作品を育てられることを価値とする。Gitクライアントや汎用のプロジェクト管理ダッシュボードではない。原稿の保存・認可・復旧の正本は[システム設計](../docs/architecture/SYSTEM-DESIGN.sdoc)と各領域の設計契約に従う。

## Operating Context

- 作者用クライアントの対応境界は[システム設計](../docs/architecture/SYSTEM-DESIGN.sdoc)と[要件登録簿](../docs/requirements/REQUIREMENT-REGISTER.sdoc)が所有する。
- 採用済みのiOS目標は、必要に応じてSwiftUIとUIKit/TextKitを使う独立したネイティブアプリである。実装経路・テスト・提供状況は[トレーサビリティ登録簿](../docs/verification/TRACEABILITY-REGISTER.sdoc)と対象source SHAに紐づくCertificationを参照する。
- Mobile Web/PWAのサポート境界は[システム設計](../docs/architecture/SYSTEM-DESIGN.sdoc)に従う。
- DesktopとiOSで**UI部品やクライアント側状態の実装を共有しない**。共有するのはサーバーAPI／ドメインの要求と原稿保護の意味だけである。Web向けのImpeccableデザインシステムはDesktop Webに適用し、iOSネイティブの設計・受入は[iOS SwiftUIアーキテクチャ](../docs/architecture/IOS-SWIFTUI-ARCHITECTURE.sdoc)に従う。Androidへの対応を意味しない。
- 執筆、読書、資料参照、レビューは、同じ原稿の文脈を扱う方法であり、別々の原稿正本ではない。

## Capabilities and Constraints

- 原稿は作品を単位とし、巻・章・シーンで構成する。
- PostgreSQLを原稿の唯一の正本とする。原稿の永続化・同期・履歴と互換性境界の詳細は[システム設計](../docs/architecture/SYSTEM-DESIGN.sdoc)と[データモデル](../docs/architecture/DATA-MODEL.sdoc)に従う。
- Desktop WebとiOSネイティブは表示・操作・クライアント側の執筆／復旧実装を独立させる。原稿の正本と保存契約は[システム設計](../docs/architecture/SYSTEM-DESIGN.sdoc)と[操作・状態・復旧の詳細設計](../docs/design/INTERACTION-CONTRACT.sdoc)に従う。
- 検索・分析・アシスタント機能は任意であり、ローカルでの執筆をそれらの利用可能性に依存させない。原稿を外部アシスタントへ送るときは明示的な同意を得る。
- 日本語入力と文字変換、読書位置、原稿の書式を保ち、画面遷移や各プラットフォームで安全に復旧できるようにする。

## Brand Commitments

製品名はCodexiaとする。承認済みのブランドアイコンは、**開いた革装の原稿と上向きに伸びる羽根ペン**を表す。ブラウザーのfaviconサイズでも判別できる形を保ち、小さい表示向けには意図して簡略化・光学調整した原版を使う。ライト／ダークと単色の各版を用意する。[視覚デザインシステム](DESIGN.md)がアイコンの意図する外観とアクセシビリティ上の制約を所有し、[アイコン生成器](../docs/design/BRAND-ICON.sdoc)は実装であって、別のデザイン正本ではない。未承認のブランド文体、ネイティブアイコン、その他の識別素材は、この決定に含まれない。

## Evidence on Hand

- [システム設計](../docs/architecture/SYSTEM-DESIGN.sdoc)と[文書の正本と優先順位](../docs/architecture/DOCUMENTATION-AUTHORITY.sdoc)は、実装とは独立したDesign-firstの正本を定める。
- [利用者画面遷移](../docs/design/USER-SCREEN-FLOW.sdoc)と[管理画面遷移](../docs/design/ADMIN-SCREEN-FLOW.sdoc)は、画面の遷移契約を定める。
- [デザイン・UX契約](../docs/design/UX-CONTRACT.sdoc)は作者の体験と受入目標を定める。すべての目標が実装済み、または本番受入済みであると示す報告ではない。
- [Codexiaデザインシステム](DESIGN.md)は所有者が確認した視覚方針を記録し、未決定事項と採用済みの決定を区別する。
- [過去の視覚システム](https://github.com/yohn-jp/codexia/blob/8ab5bf6803c5d39399119bdf9e8d234e80a7d087/docs/design/VISUAL-SYSTEM.sdoc)は既存の提案と比較を保存している。過去の選択を現在の仕様として自動的に扱わない。
- [UI再設計の受入記録](https://github.com/yohn-jp/codexia/blob/91b6cb64a85da6c8f4b864a5843ac7fb776e08fa/evidence/ui-redesign-v2/acceptance.md)は合成原稿fixtureと初期の再設計画面を記録する。スクリーンショットは後のレビュー修正より前のものであり、現在の描画状態を示す証拠ではない。撮影に実利用者の原稿は使っていない。

## Product Principles

- 作業の中心に、作者が現在扱っている原稿と創作の文脈を置く。
- 原稿の保護と復旧は確認できた範囲だけを正確に示し、確認前の保存や復旧を保証しない。
- 執筆、読書、資料参照、レビューを行き来しても、読書位置や編集の文脈を失わないようにする。
- Desktop WebとiOSネイティブは、それぞれの入力環境に合わせて独立に設計する。UI実装の共通化を強制せず、同じ原稿とAPI認可の境界を保つ。
- 任意の分析や外部支援を執筆の前提条件にしない。

## Accessibility & Inclusion

該当する基準としてWCAG 2.2 A/AAを適用する。必要な箇所では、日本語の文字変換とルビ、文字の200%拡大、幅320 CSS pxでのリフローに対応する。主要なタッチ操作の目標サイズは44×44 CSS pxとし、WCAG AAの最低基準を上回る。
