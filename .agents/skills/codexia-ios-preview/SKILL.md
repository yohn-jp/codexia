---
name: codexia-ios-preview
description: Codexia の iOS（SwiftUI）画面を変更したとき、Mac のない Linux で起動・操作・撮影して目視確認するときに使う。
---

# Linux で iOS 画面を確認する

コマンドと前提は [iOS の開発検証](../../../docs/verification/IOS-DEVELOPMENT.sdoc)の「Linux の画面プレビュー」が定める。視覚方針は iOS の設計正本に従う。

1. 初回だけ `pnpm ios:preview setup` を実行する。
2. 変更後に `pnpm ios:preview capture`、変更前後の比較には `pnpm ios:preview compare --ref origin/main` を実行する。
3. 出力先の PNG をすべて開いて目視する。コマンドの成功は、表示が正しいことを意味しない。欠け、重なり、折り返し、light と dark の差を確認する。
4. 画面を増やすときは `scripts/ios/preview/flows.json` に操作と期待する文言を追加する。座標は指定しない。
5. 報告には `manifest.json` の source SHA と `dirty` を記し、確認していない状態を未検証とする。

この確認は Simulator と実機の検証を代替しない。IME、選択、Undo、TextKit の組版、認証、端末への保護は確認できない。画像は Codexia のリポジトリへ commit しない。
