---
name: codexia-ios-preview
description: Codexia の iOS（SwiftUI）画面を変更したとき、Mac のない Linux で起動・操作・撮影して目視確認するときに使う。
---

# Linux で iOS 画面を確認する

コマンドと動作環境は [iOS の開発検証](../../../docs/verification/IOS-DEVELOPMENT.sdoc)の「Linux の画面プレビュー」が定める。視覚方針は iOS の設計正本に従う。

1. `peach auth` でログインを確認する。未導入または未ログインなら、同節の初回準備を行う。ログインの承認は利用者に依頼する。
2. 変更後に `pnpm ios:preview capture <リポジトリ外の新規または空の保存先>` を実行する。変更前との比較は、比較する commit の別 worktree で同じ撮影を行う。
3. 出力先の PNG をすべて開いて目視する。コマンドの成功は、表示が正しいことを意味しない。欠け、重なり、折り返し、light と dark の差を確認する。
4. 撮影対象にない状態は、`pnpm ios:preview --headless` で起動し、`peach list` で自分が起動したsim IDを確認して、`peach describe` と `peach do` で操作して `peach screenshot` で撮影する。各コマンドに `--sim <ID>` を指定する。座標ではなく testID か文言を指定する。
5. 報告には `source.txt` の source SHA と未commit変更を記し、確認していない状態を未検証とする。

この確認は Simulator と実機の検証を代替しない。IME、選択、Undo、TextKit の組版、認証、端末への保護は確認できない。画像は Codexia のリポジトリへ commit しない。
