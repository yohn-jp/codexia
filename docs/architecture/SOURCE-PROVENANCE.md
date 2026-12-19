# ソースの由来とライセンス

Scriptoriumには、repository所有者の許可を得て `yohn-jp/arcadia-loom` から抽出し、MIT Licenseで公開配布するアプリケーションコードが含まれています。この許可は抽出したアプリケーションの責務に適用され、非公開の作品や無関係な第三者の素材に対する権利を与えるものではありません。Arcadia Loomはruntime dependencyやsubmoduleではなく、そのGit履歴も取り込んでいません。

| ソース側の責務 | Scriptoriumでの所有先 |
| --- | --- |
| 原稿・sceneの型と形式検証 | `packages/contracts`、`packages/core` |
| repositoryの取得、所有、同期 | `packages/core`、`packages/api` |
| 執筆、snapshot、変更 | Core serviceと公開action契約 |
| 編集、日本語組版、復旧 | `app` |
| 物語の分析とprovider連携 | 任意の`modules` package |

[`LICENSE`](../../LICENSE) のMIT LicenseはScriptoriumアプリケーションに適用されます。第三者のdependencyにはそれぞれのlicenseが適用されます。importしたコード、asset、辞書、model artifactを配布する前に、公開する権利を確認してください。公開sourceやimageに、原稿、非公開の評価corpus、資格情報、cache済みweight、利用者のworkspaceを含めないでください。
