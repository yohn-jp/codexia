---
version: alpha
name: Codexia
description: Owner-confirmed visual design targets for Desktop React Web only; native iOS SwiftUI is specified separately.
colors:
  light:
    accent: "#70452F"
    on-accent: "#FFFEFA"
    secondary-text: "#6D675E"
    interaction-boundary: "#8D8375"
    selected-boundary: "#7F5B3F"
    focus: "#70452F"
  dark:
    accent: "#7DAF9F"
    on-accent: "#08120F"
    secondary-text: "#93A0AE"
    interaction-boundary: "#687583"
    selected-boundary: "#7DAF9F"
    focus: "#7DAF9F"
  paper:
    accent: "#3D3429"
    on-accent: "#FFFFFF"
    secondary-text: "#605B53"
    interaction-boundary: "#817462"
    selected-boundary: "#75644F"
    focus: "#3D3429"
typography:
  manuscript:
    fontSize: 16px
    lineHeight: 1.8
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  2xl: 32px
---

# Codexia — Design system

The [normative UX contract](../docs/design/UX-CONTRACT.sdoc), [user screen flows](../docs/design/USER-SCREEN-FLOW.sdoc) and [owner security flows](../docs/design/ADMIN-SCREEN-FLOW.sdoc) define behavior and transitions; visual styling does not override them.

<!-- impeccable:design-map -->
Map: PRODUCT.md
Full: .impeccable/design-full.md (expanded rationale and requirements; read sections as needed)

## Overview

**静かで文学的、明晰。** Writingは本文優先。他作業は情報密度と効率を高め、視認性・発見性・accessibilityを保つ。

**対象はWindows Chromium（Chrome/Edge）のDesktop React Webのみ**（Impeccable platform: `web`）。Mobile Web/PWA・Capacitor authoring UIは採用目標から除外。iOSは独立したSwiftUI設計であり、本WebデザイントークンやReact部品の共通化を要求しない。詳細は[iOS SwiftUI設計](../docs/architecture/IOS-SWIFTUI-ARCHITECTURE.sdoc)。

本書の値は目標で実装証拠ではない。[詳細](.impeccable/design-full.md)。UX/a11yは[UX contract](../docs/design/UX-CONTRACT.sdoc)、過去案は[Visual history](https://github.com/yohn-jp/codexia/blob/8ab5bf6803c5d39399119bdf9e8d234e80a7d087/docs/design/VISUAL-SYSTEM.sdoc)、製品目的は[Product](PRODUCT.md)。

## Colors

Desktop Webは合意済みのLight／Dark／Paperを使用する。YAMLは合意済みの色値を示し、未決定のsurface・状態色を確定するものではない。原稿を視覚的重心とし、ニュートラルな面を基調に、主要操作・現在位置・重要な状態に必要な色を配分する。既存の型付きセマンティックトークンを用い、部品ごとの色値や第二のパレットを追加しない。色の意味、各操作状態、テーマ別のコントラストおよび実画面での受入は [色とテーマの詳細](.impeccable/design-full.md#色とテーマ) に従う。iOSネイティブ側の値は独立設計で定める。

## Typography

UIはNoto Sans JP、原稿はNoto Sans JP／Noto Serif JPを製品標準とする。原稿の明朝／ゴシック選択（16px・行高1.8・最大幅960px）を維持し、狭幅に適応する。Desktop Webでは画面描画を外部通信でブロックしないようGoogle Fonts CSS2を起動後に非同期読み込みし、可変ウェイト400〜700と文字範囲別配信を利用する。OS書体をフォールバックに残す。実行時のフォント取得は表示・編集・保存の必須条件にせず、CSPはスタイル取得先 `fonts.googleapis.com` とフォント取得先 `fonts.gstatic.com` だけを追加許可する。実際の日本語組版、フォント読み込み時のレイアウト変化、転送量、外部通信の可否をブラウザーで検証する。iOS NativeにはこのWeb配信方式を強制しない。

## Layout

Desktop WritingはQuiet Page。他作業は必要面だけ（常時3面にしない）。ブラウザーの拡大・リサイズとアクセシビリティを保つが、Mobile React専用レイアウトやモバイルviewportスクリーンショットは本製品の受入対象外。iOSのタッチ目標はネイティブUI契約で検証する。

## Elevation & Depth

階層はトーン・境界・余白で示し、操作境界を飾り線から分ける。影は浮上面だけ。

## Components

選択・状態は色以外でも示す。保存・復旧はUX contract準拠。Focusは**3px solid outline、2px offset**、3:1以上、隠さない。

## CSS implementation

Desktop Reactの静的スタイルは [採用技術契約](../docs/architecture/DEPENDENCY-POLICY.sdoc) のvanilla-extractを正本とする。既存CSSの段階移行中も恒久的な二重定義を増やさない。

- 色・余白・文字・状態など共有される意味は既存の型付きsemantic tokenで管理し、同じ設計知識を部品ごとに再定義しない。意味の異なる偶然同じ値は無理に共通化しない。未決定の見た目をlintの都合で確定しない。
- 局所的な静的スタイルは `style`、意味のある離散的なvariantsは `recipe` を用いる。共有部品のスタイルを再利用する。グローバルなテーマ・基礎スタイル・外部ライブラリの契約等、局所クラスで表現できない境界にのみ `globalStyle` を使う。既存セレクター互換のための移行時の利用は共通化の対象とし、恒久的な拡張先にしない。
- 静的なJSXインラインスタイルは局所スタイルへ移す。作者の組版設定、実測したパネル幅など実行時にしか決まらない値は、型付きCSS変数または必要な動的スタイルで扱う。CSPを緩和しない。
- Modern Web GuidanceのCSS・アクセシビリティ指針を使用する。原稿の縦書きとリサイズを踏まえ、意図に合う論理プロパティ、局所スコープ、低い詳細度、ブラウザー標準のセレクターを優先する。例外は意味・互換性に基づき、ライブラリ提供の内部セレクターやリセットを無条件に禁止しない。
- 静的に強制できる規約は [Biome品質ゲート](https://yohn-jp.github.io/codexia/requirements/html/docs/architecture/DEPENDENCY-POLICY.sdoc.html#DOC-ARCHITECTURE-DEPENDENCY-POLICY-biome品質ゲートの正本) で扱う。型付きスタイルの参照はTypeScript、テーマ・表示・操作・性能は実ブラウザー検証でも確認する。ソース行数の削減そのものを目的にしない。

### CSS architecture contract

Desktop Reactの静的スタイルの構造と所有権。例外は下記と「機械的強制」に列挙したものだけで、増やす場合は本書を更新する。

**所有権と依存方向**（上位から下位へのみ参照する。逆・横断は禁止）:

1. tokens — `app/src/theme-tokens.ts`と`theme.css.ts`。型付き意味tokenの唯一の宣言場所。Light/Dark/Paperの値をここだけに置き、第2のtoken系統を持たない。
2. base — `app/src/styles.css.ts`。reset・document・フォーカスリング・reduced-motion・印刷の`globalStyle`。素の要素の見た目（button・input等）は持たない。
3. `app/src/ui/*` — 共通部品（Button, Field, StatusMessage, Badge, DiffMark, Disclosure, VisuallyHidden）。造形・状態・variantを所有し、`recipe`/`style`で表現する。
4. layout — `app/src/shells/*`、`app/src/workspace/*`。配置と領域管理だけを所有し、子部品の色・文字・境界・サイズを上書きしない。
5. features — `console`、`settings`、`persistence`、`contributions`、`editor`、`components`。自featureの造形だけを持ち、他featureのCSSをimportしない。共有が必要なものは`ui`へ昇格する。

例外: `editor/codemirror.css.ts`（CodeMirror生成DOM）、`oauth*.css.ts`（分離されたOAuth entryのbundle）。

**限定的な残存負債**（構造移行で解消せず、期限付きで追跡する。恒久的な例外にしない）:

- 文字サイズ・余白・角丸の共有値は未整理で、semantic token化済みなのは色・影・Shell面。

**共通規則**:

- 造形・状態の所有者は部品自身。祖先セレクター（`.shell .child`）で子の造形を変更しない。文脈差はvariantまたは型付きCSS変数で受ける。
- `globalStyle`は次に限定する: reset/base、外部ライブラリ内部（CodeMirror等）、`@media print`、Portal/ライブラリ生成DOM、`:root`のtheme宣言。それ以外は`style`/`recipe`。
- 競合の解消に、詳細度の引き上げ、import順序への依存、`!important`を使わない。`!important`の例外は`prefers-reduced-motion`と`@media print`のみ。
- `:where(#root)`等による詳細度の人工的な操作で順序依存を隠さない。同一要素・同一プロパティの宣言は1箇所に集約する。
- 同じ造形を複数ファイルで再宣言しない。未使用class・非表示化された旧実装・互換用の重複宣言は、置換と同じ変更で撤去する。
- 色・影・状態はsemantic tokenのみ。直接のhex/rgb値はtoken定義内に限る。複数の部品で同じ意味を持つ余白・文字サイズ・角丸も、その意味でtoken化する。意味の異なる偶然同じ値は共通化しない。10–11pxの文字は既存のa11y/UX契約に従う。
- 静的なJSXインラインスタイルは禁止。実行時値（組版設定、実測寸法）は型付きCSS変数（`createVar`/`assignInlineVars`）で渡す。
- Mobile Web専用のスタイル・コンポーネントを追加・保持しない。Desktopの拡大表示・リフローは`@media (max-width)`のモバイル最適化ではなく、論理プロパティ・`minmax`・折り返しで満たす。

**機械的強制**: 既存Biome（`biome ci`、`biome.json`のoverrides）を基盤とし、標準ルールで足りない設計制約だけを最小のGritQL pluginで補う（`scripts/ci/biome/plugins/`）。

- `no-important-outside-media`: `.css.ts`の`!important`は`print`と`prefers-reduced-motion`のルール内だけ許可する。その他の`@media`内でも禁止する。
- `no-global-style-in-components`: `globalStyle`はdocument base（`styles.css.ts`）、theme契約、CodeMirror内部（`editor/codemirror.css.ts`、`editor/terminology.css.ts`）、独立したOAuth entryだけに限定する。許可ファイルは`biome.json`のoverrideで除外し、増やす場合は設計正本の更新を要する。
- `style/noInlineStyles`でJSXの静的なインラインスタイルを禁止する。実行時の値は型付きCSS変数で渡し、その代入箇所に値の由来を記した局所的な例外を置く。
- `style/noRestrictedImports`: featureは他featureのCSSをimportしない。`app/src/ui`はfeatureのCSSをimportしない。共有が必要な造形は`ui`へ昇格する。
- 変更ファイルは全体がBiomeの整形・lintを満たす（CI `biome-ci`）。個別のclass名・件数の文字列一致テストは追加しない。

**責務の分担**: 静的に強制できない規約（所有権、tokenの一元性、共通部品の造形を上書きしないこと）はコードレビューで担保する。実ブラウザー検証（Light/Dark/Paper、1440×900、1024×768、200%ズーム）は表示品質と既存表示の維持を担保するもので、所有権やtokenの一元性を証明しない。

## Brand icon

The approved Codexia mark represents an **open leather-bound manuscript and a rising writing quill**. It must read as literature and writing even at a 16px favicon size; tiny versions shall retain only strong, aligned book and quill silhouettes instead of shrinking ornamental detail indiscriminately. Use separately optically adjusted masters for 16px, 24px, 32–40px, 41–96px, and 97px-and-above presentations. Small sizes require intentional pixel-grid placement, while larger variants can restore paper, binding and feather details. Maintain light, dark and single-color palettes and usable contrast. The icon does not replace accessible text or convey state by color alone.

The [SVG implementation and regeneration procedure](../docs/design/BRAND-ICON.sdoc) must conform to this visual contract. Native iOS raster asset creation, PWA installation metadata, ICO support and Apple icon packaging require their own build/acceptance work; the accepted visual design is not evidence those formats are shipped.

## Do's and Don'ts

- Do: Quiet Page、作業密度、両shellの意味tokenを保つ。
- Don't: dashboard化・過剰装飾・a11y/原稿保護の弱化・未決定値の補完。CSS・画像は証拠ではない。
