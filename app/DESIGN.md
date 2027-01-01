---
version: alpha
name: Codexia
description: Desktop React Webのみを対象とする、owner確認済みの視覚デザイン目標。ネイティブiOS SwiftUIの設計は別途定める。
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

# Codexia — Webデザインシステム

振る舞いと遷移は[UX契約](../docs/design/UX-CONTRACT.sdoc)、[利用者画面遷移](../docs/design/USER-SCREEN-FLOW.sdoc)、[管理画面遷移](../docs/design/ADMIN-SCREEN-FLOW.sdoc)が定める。見た目の指定でこれらを上書きしない。

<!-- impeccable:design-map -->
構成: PRODUCT.md
詳細版: .impeccable/design-full.md（設計根拠と要件の詳細。必要な節を参照する）

## 概要

**静かで文学的、明晰な創作アトリエ。** 執筆画面では本文を優先し、階層化した円形操作入口を用いて道具を必要な時に呼び出す。それ以外の作業では情報密度と効率を高めつつ、視認性・見つけやすさ・アクセシビリティを保つ。

**対象はWindows Chromium（Chrome/Edge）上のDesktop React Webのみ**（Impeccableのplatform値は`web`）。Mobile Web/PWAやCapacitor/WebViewによる執筆画面は採用目標に含めない。iOSは独立したSwiftUI設計とし、本書のWebデザイントークンやReact部品との共通化を要求しない。詳細は[iOS SwiftUI設計](../docs/architecture/IOS-SWIFTUI-ARCHITECTURE.sdoc)を参照する。

本書の値は設計目標であり、実装の証拠ではない。[詳細な設計根拠](.impeccable/design-full.md)、[UX・アクセシビリティ契約](../docs/design/UX-CONTRACT.sdoc)、[過去の視覚案](https://github.com/yohn-jp/codexia/blob/8ab5bf6803c5d39399119bdf9e8d234e80a7d087/docs/design/VISUAL-SYSTEM.sdoc)、[製品目的](PRODUCT.md)を参照する。

## 色

Desktop Webのパレットは意味トークンを介して交換可能とし、初期提供テーマは1種とする。温かみのあるニュートラルな面と深いティールのアクセントを採用する。原稿面（folio）を最も明るい面とし、ヘッダー・参照パネル・書庫では明度差と余白を抑え、主要操作と選択にだけ彩度を与える。暗い表示でも同じ役割を保つ。明暗は同一テーマの表示環境であり、CSSの `color-scheme` と `light-dark()` で同じ意味トークンから決定する。旧Light／Darkのローカル選択と初回のOS設定追従は維持する。旧Paperは明るい表示に統合し、既存の選択値は作者が次の明暗を選択するまで書き換えず、既存外観欄に統合先を明示する。新規の紙テーマ選択は提供しない。原稿を画面の視覚的な中心に置き、ニュートラルな面を基調として、主要操作・現在位置・重要な状態に必要な色を配分する。既存の型付きセマンティックトークンを使い、部品ごとの色値や第二のパレットを追加しない。色の意味、各操作状態、明暗のコントラスト、実画面での受入条件は[色とテーマの詳細](.impeccable/design-full.md#色とテーマ)に従う。iOSネイティブ側の値は独立した設計で定める。

## 文字

UIと原稿の既定ゴシックはNoto Sans JP、明朝にはNoto Serif JPを維持する。作者の明朝とゴシックの切替は書体の用途に応じる。どちらもSIL Open Font License 1.1の既存配信を利用し、新たなフォントを同梱しない。OS代替書体は既存トークンの順序で使用する。配信量・失敗時・和欧混植・ルビの差は実画面評価で記録し、フォントの変更を要するときはその証拠を採用判断に用いる。原稿の明朝／ゴシック選択（16px・行高1.8・最大幅960px）を維持し、狭い表示幅にも適応する。Desktop Webでは、外部通信を待たせて画面描画が止まらないよう、起動後にGoogle Fonts CSS2を非同期で読み込む。可変ウェイト400〜700と文字範囲別の配信を使い、OS書体も代替として残す。実行時のフォント取得は表示・編集・保存の必須条件にしない。CSPで新たに許可する取得先は、スタイル用の`fonts.googleapis.com`とフォント用の`fonts.gstatic.com`に限る。日本語組版、フォント読み込み時のレイアウト変化、転送量、外部通信の可否はブラウザーで検証する。iOSネイティブにはこのWeb配信方式を要求しない。

## レイアウト

Desktopの執筆画面は創作アトリエとし、[Workspaceの構成](../docs/architecture/MODULAR-WORKSPACE.sdoc) に従い自由配置を維持する。必要な領域を組み合わせ、常時3面にしない。標準のGrid/Flex、minmax/clamp、container query等で利用可能な領域へ適応し、固定幅・解像度固有のbreakpointの量産を避ける。表示上の自動縮退だけで保存配置を変更しない。ブラウザーの拡大・リサイズとアクセシビリティを保つ。Mobile React専用レイアウトやモバイルviewportのスクリーンショットは、本製品の受入対象外とする。iOSのタッチ目標はネイティブUI契約で検証する。

## 共通操作補助と動き

採用した操作補助や動きは [操作契約](../docs/design/INTERACTION-CONTRACT.sdoc) に従い、既存共通部品と意味トークンに収束する。入力・候補の視覚状態と業務状態を分離する。使用する場面に応じて中断・再指示可能な動きと位置関係の連続性を表現し、Reduce Motionでは動きを不要とする同等の操作を提供する。Workspaceのresize handleは従来の140ms easeの色変化を保ち、原稿の位置や業務状態の変化をアニメーションだけで伝えない。採用技法・例外は実画面比較から決め、各featureで再発明しない。

## 階層と奥行き

階層は色調・境界・余白で示し、操作対象の境界を装飾線と区別する。影は浮き上がった面に限って使う。

## 部品

選択や状態は色以外の手掛かりでも示す。保存・復旧の表示はUX契約に従う。フォーカスには**太さ3pxの実線アウトライン、2pxのオフセット**を付け、コントラスト比3:1以上を確保し、隠さない。

モーダルは `app/src/ui/Modal.tsx`（ネイティブ `<dialog>` の `showModal()`）だけを使い、画面ごとに `<dialog>` の外観や開閉を定義しない。

- サイズは `confirm`（短い確認）、`form`（通常の入力）、`settings`（一覧や設定）。見出しとフッターは固定し、本文だけがスクロールする。
- 閉じる操作は `dismiss` で選ぶ。書込みや再認証中は `none`、通常は `request`（Esc）、失う入力がない案内表示だけ `any`（Escと背景クリック）。閉じる／キャンセルのボタンは呼び出し側が置き、処理中は無効にする。
- 開閉と保存の状態は呼び出し側が持つ。表示中だけ描画する場合は `useShownModal` で開き、`close()` してから取り除いて起点へのフォーカス復帰を保つ。起点が消える操作では呼び出し側が代わりの移動先を決める。
- 最初の操作対象は非破壊側にする。段階を切り替える場合は新しい段階の見出しへフォーカスを移し、モーダルを入れ子にしない。

## CSSの実装

Desktop Reactの静的スタイルには、[採用技術契約](../docs/architecture/DEPENDENCY-POLICY.sdoc)で採用したvanilla-extractを使う。既存CSSを段階的に移行する間も、恒久的な二重定義を増やさない。

- 色・余白・文字・状態など共通の意味は既存の型付きセマンティックトークンで管理し、同じ設計判断を部品ごとに再定義しない。意味が異なるのに値だけが同じものは無理に共通化しない。未決定の見た目をlintの都合で決めない。
- 部品内の静的スタイルには`style`、意味のある選択肢には`recipe`を使い、共通部品のスタイルを再利用する。グローバルなテーマ・基礎スタイル・外部ライブラリとの境界など、局所クラスで表現できない場所に限って`globalStyle`を使う。既存セレクターとの互換性を保つための移行時利用は、共通化と恒久的な拡張先の対象にしない。
- JSXの静的なインラインスタイルは局所スタイルへ移す。作者の組版設定や実測したパネル幅など、実行時に決まる値は型付きCSS変数または必要な動的スタイルで扱う。CSPを緩和しない。
- Modern Web GuidanceのCSS・アクセシビリティ指針を参照する。原稿の縦書きと拡大表示を踏まえ、用途に合う論理プロパティ、局所スコープ、低い詳細度、ブラウザー標準のセレクターを優先する。例外は意味と互換性に基づいて判断し、ライブラリの内部セレクターやリセットを一律に禁止しない。
- 静的に強制できる規約は[Biome品質ゲート](https://yohn-jp.github.io/codexia/requirements/html/docs/architecture/DEPENDENCY-POLICY.sdoc.html#DOC-ARCHITECTURE-DEPENDENCY-POLICY-biome品質ゲートの正本)で扱う。型付きスタイルの参照はTypeScriptで確認し、テーマ・表示・操作・性能は実ブラウザーでも検証する。ソース行数の削減自体を目的にしない。

### CSSの構造と所有権

Desktop Reactの静的スタイルの構造と所有権を定める。例外は以下と「機械的な強制」に列挙したものに限り、追加する場合は本書を更新する。

**所有権と依存の向き**（上位から下位だけを参照し、逆向きや横断する依存を作らない）:

1. tokens — `app/src/theme-tokens.ts`と`theme.css.ts`。型付きセマンティックトークンを宣言する唯一の場所。各パレットの実装値、意味・動きの共通トークンはここに集約し、別系統のトークンを作らない。
2. base — `app/src/styles.css.ts`。reset・document・フォーカスリング・reduced-motion・印刷向けの`globalStyle`を所有する。素の要素（button・inputなど）の見た目は定めない。
3. `app/src/ui/*` — 共通部品（Button、Field、StatusMessage、Badge、DiffMark、Disclosure、VisuallyHidden）。見た目・状態・variantを所有し、`recipe`または`style`で表現する。
4. layout — `app/src/shells/*`、`app/src/workspace/*`。配置と領域管理だけを所有し、子部品の色・文字・境界・サイズを上書きしない。
5. features — `console`、`settings`、`persistence`、`contributions`、`editor`、`components`。各featureは自分の見た目だけを持ち、他featureのCSSをimportしない。共有が必要な見た目は`ui`へ移す。

例外: `editor/codemirror.css.ts`（CodeMirrorが生成するDOM）、`oauth*.css.ts`（分離されたOAuth entryのbundle）。

**共通値のトークン**: 角丸（`radiusControl`・`radiusPanel`）、余白（`spaceXs`〜`spaceXl`、YAMLのxs〜xlに対応）、UIの文字サイズ（`fontSizeBody`・`fontSizeSmall`）、操作の高さ（`controlHeight`・`controlHeightCompact`・`controlHeightDense`）、ヘッダー高さ（`headerHeight`）は`theme-tokens.ts`のセマンティックトークンで管理する。共通部品とshellはこれを参照し、同じ意味の値を再宣言しない。原稿の組版と、まだ意味が揃っていない局所の寸法はトークン化の対象外とし、移行は触れた部品から進める。

**選択・通知・ブランド**: 選択中・現在位置は`ui/selection.css.ts`の塗りと全周の境界で示し、片側だけの装飾線は使わない（階層を示すガイド線、区切り線は維持する）。通知は`StatusMessage`の`frame="notice"`で全周を囲み、トーンで色を変える。ブランドマークは`ui/BrandMark`だけが描く。フォームの部品は`BrowserPanelFormPart`が定める表現契約を`contributions/ContributionHost.css.ts`が実装し、モジュールは部品名だけを指定する。

**共通規則**:

- 見た目と状態は各部品が所有する。祖先セレクター（`.shell .child`）で子部品の見た目を変えない。文脈による違いはvariantまたは型付きCSS変数で表す。
- `globalStyle`はreset/base、外部ライブラリ内部（CodeMirrorなど）、`@media print`、Portalやライブラリが生成するDOM、`:root`のtheme宣言に限る。それ以外は`style`または`recipe`で表す。
- 詳細度を上げたり、import順序に依存したり、`!important`を使ったりして競合を解消しない。`!important`を使える例外は`prefers-reduced-motion`と`@media print`だけ。
- `:where(#root)`などで詳細度を人為的に操作し、順序への依存を隠さない。同じ要素とプロパティの宣言は1か所に集約する。
- 同じ見た目を複数ファイルで再宣言しない。未使用class、非表示にした旧実装、互換性のための重複宣言は、置換と同じ変更で削除する。
- 色・影・状態にはセマンティックトークンだけを使う。直接のhex/rgb値はトークン定義内に限る。複数部品で同じ意味を持つ余白・文字サイズ・角丸も、意味に応じてトークン化する。意味が異なり値だけ同じ場合は共通化しない。10–11pxの文字は既存のアクセシビリティ／UX契約に従う。
- JSXの静的なインラインスタイルを使わない。組版設定や実測寸法などの実行時値は、型付きCSS変数（`createVar`/`assignInlineVars`）で渡す。
- Mobile Web専用のスタイルや部品を追加・保持しない。Desktopの拡大表示とリフローは、まず論理プロパティ・`minmax`・折り返しで対応し、それでは成立しない拡大時・狭幅時の折り返しには`@media (max-width)`を使ってよい。これはMobile Webの最適化ではなく、モバイル専用の画面・操作を追加しない。

**機械的な強制**: 既存のBiome（`biome ci`と`biome.json`のoverrides）を基盤とする。標準ルールで表せない設計制約だけを、最小限のGritQL plugin（`scripts/ci/biome/plugins/`）で補う。

- `no-important-outside-media`: `.css.ts`の`!important`は`print`と`prefers-reduced-motion`の規則内だけで許可する。それ以外の`@media`内でも禁止する。
- `no-global-style-in-components`: `globalStyle`はdocument base（`styles.css.ts`）、theme契約、CodeMirror内部（`editor/codemirror.css.ts`、`editor/terminology.css.ts`）、独立したOAuth entryに限る。許可ファイルは`biome.json`のoverrideで除外し、追加時は設計正本を更新する。
- `style/noInlineStyles`でJSXの静的なインラインスタイルを禁止する。実行時の値は型付きCSS変数で渡し、その代入箇所に値の由来を記した局所的な例外を置く。
- `style/noRestrictedImports`: featureは他featureのCSSをimportしない。`app/src/ui`もfeatureのCSSをimportしない。共有する見た目は`ui`へ移す。
- 変更したファイル全体をBiomeの整形・lintに適合させる（CIの`biome-ci`）。個別のclass名や件数を文字列一致で検査するテストは追加しない。

**責務の分担**: 静的に強制できない規約（所有権、トークンの一元性、共通部品の見た目を上書きしないこと）はコードレビューで確認する。実ブラウザー検証（提供テーマ、1440×900、1024×768、200%ズーム、長い日本語、keyboard、Reduce Motion）は表示品質と既存表示設定の維持を確かめる。所有権やトークンの一元性を証明するものではない。

## ブランドアイコン

承認済みのCodexiaロゴは、**開いた革装の原稿と、上向きに伸びる羽根ペン**を表す。faviconの16px表示でも文学と執筆を連想できる形にする。小さい版では装飾を一律に縮小せず、本と羽根ペンの輪郭をはっきり保つ。16px、24px、32–40px、41–96px、97px以上の各表示向けに、サイズに合わせて光学調整した原版を用意する。小さいサイズではピクセルグリッドに意図して配置し、大きい版では紙、表紙、羽根の細部を戻す。ライト、ダーク、単色の配色と十分なコントラストを保つ。アイコンでアクセシブルなテキストを置き換えたり、色だけで状態を伝えたりしない。

SVGの実装と再生成手順は[アイコン設計](../docs/design/BRAND-ICON.sdoc)に従う。iOSネイティブ用のラスター画像、PWAのインストール情報、ICO対応、Apple向けアイコンのパッケージ化には、それぞれ別のビルド・受入作業が必要である。視覚設計の承認は、これらの形式が配布済みである証拠にはならない。

## 推奨すること／避けること

- 推奨: 創作アトリエ、適切な作業密度、各Web shellの信頼境界と共通の意味トークンを保つ。
- 避ける: ダッシュボード化、過剰な装飾、アクセシビリティや原稿保護の弱化、未決定値の補完。CSSや画像だけを根拠に適合を主張しない。
