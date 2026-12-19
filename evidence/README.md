# 過去の検証証拠

`deployment/` には、手動で行ったインフラ受入の時点観測を記録しています。これらは規範ではなく、所有する設計契約、現在のCI、配備受入の代わりにはなりません。

終了したPostgreSQL移行作業の記録は現行ツリーから削除しました。記録の原本はアーカイブ済みコミット [`c6003fc`](https://github.com/yohn-jp/codexia/tree/c6003fc338fdfb788dcde74b99797d91526be845/evidence/migration)に残っています。現在のruntimeや検証は、過去の台帳に依存しません。

その他の過去の性能計測、テスト監査台帳、UI再設計時のcaptureは[Git履歴](https://github.com/yohn-jp/codexia/tree/91b6cb64a85da6c8f4b864a5843ac7fb776e08fa/evidence)から参照できます。現在の検証では、個々の実行結果をrepositoryへ追加せず、GitHub Actionsの独立したartifactを生成します。
