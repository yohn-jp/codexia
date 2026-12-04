# Renovate運用・段階導入

## 位置づけ

採用・制約の正本は `DEPENDENCY-POLICY.sdoc` と `DEPENDENCY-INVENTORY.sdoc`。manifest/lockfile/digestが実際の解決版の正本。Renovateは更新候補の発見とPR作成を担当し、採用判断・検証・マージ権限を持たない。

## 実行

GitHub-hosted ubuntu-24.04上で週次および手動実行する。専用ホストは不要。Secrets `RENOVATE_TOKEN` に、対象repositoryのContents/PR/Issues等の必要権限を持つGitHub App installation tokenまたは専用bot tokenを登録する。通常のworkflow `GITHUB_TOKEN` は作成PRのCIが起動しないことがあるため使用しない。資格情報がない場合はfail closedする。

## 段階導入

1. 現行DependabotはRenovateが実走して更新PRの生成・CI起動を確認するまで停止しない。重複PRは移行時に整理する。
2. Renovateは全自動マージを無効化。GitHub Rulesetの必須status checksが空であるため、設定だけで安全性を主張しない。
3. `@codemirror/view` 6.44系、`@simplewebauthn/server` 14系は現行の再現済み阻害を保持。解除には実E2Eと型検査の証拠が必要。
4. GitHub ActionsとOpenTofu Providerの更新は既存のlock・署名・供給網検証の同期が未自動化のためRenovateによるPR生成を一時停止する。監査対象からは除外しない。
5. 既存のCI影響判定とCertificationを再利用する。自動マージは必須checkの強制、対象別受入条件、実PRでの証拠を確認した後の別変更で有効化する。

## 残課題

StrictDocからの例外設定の機械的生成、全マネージャーの対象網羅性、独立pnpm workspace、SwiftPM、uv、OCI digest、OpenTofu供給manifest、Actions lockの連動更新は未検証。Renovateが検出することと、安全にPR生成できることを分けて評価する。現在の`renovate.json`は初期設定であり、正本の自動同期が完了したものではない。
