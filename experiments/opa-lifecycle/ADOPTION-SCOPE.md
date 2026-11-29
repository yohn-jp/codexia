# CodexiaにおけるOPA/Rego採用範囲の一次調査（2026-11-29 main）

対象main: `f704b6d7832ac7c36558cbe99740b486112fb74d`。採用仕様の決定ではなく、[SPECIFICATION-TOOLCHAIN](../../docs/architecture/SPECIFICATION-TOOLCHAIN.sdoc)のOPA/Regoゲートに照らしたコード現状の評価。**複数言語で構成することは既定だが、同一の判定が複数言語で重複していることとは別**。ファイル全体の行数を削減可能行数として扱わない。

| 優先 | 実コード・観測した責務 | OPAへ移せる条件と境界 | 判定 |
| --- | --- | --- | --- |
| A | `scripts/deployment/preflight/plan.mjs:57-101` — 観測軸M/H/D/A/B/F/TとintentからR0〜R8経路を選択 | **経路選択という純粋決定**はRego向き。Go CodexiaCTL等でも**同じ**経路判定が必要なら共用可能。入力鮮度・承認/署名/証拠生成は既存責務 | **最優先の次候補。ただし共通呼出し実績未確認** |
| A/B | `scripts/deployment/bootstrap/admission.mjs:11-46` — R4/R5・初期化・auth-only継続の認可ガード | 静的な初期化許可やowner状態ガードはRegoで表現できる。既存 `assertDeploymentPlanApproval` を重複実装しているわけではないので、**Planの厳密な承認・時刻・SHAの検証を置換しない** | **Preflightと同じ判断入力へ統一できる場合のみ** |
| B | `scripts/deployment/admission/validate.mjs:86-126` — Image、API Epoch、profile/platform、persistenceFormat、migrationFingerprint、Versionのcompatibility admission | 比較結果を `allow/deny/reason` とするのは適合。ただし証明書の真正性検査、identityの正規化、version実装をRegoへ二重に移すのは不可。すでにNodeに検査関数がある | **2番目の実証候補** |
| B/C | `scripts/release/components/policy.mjs:93-143` — 必須Verifyジョブとreuse認定の結果集合 | 完了/skip/attempt一致の集合決定はポリシー的。ただしジョブ名称の正本は `scripts/ci/impact/contract.mjs`。Rego内に再列挙して**第二のジョブ正本を作ることは禁止**。GitHub証拠収集は移さない | **実際の再利用者・削除量確認後** |
| C | `cmd/codexiactl/cloudflare_managed_edge.go:215-293` — Access policy/allow/タグ・overlapを検査し変更計画を生成 | 重複しない単一Goプランナーの一部はRego向き。ただしCloudflare APIモデル、差分生成、reconcile、guardはGoのまま。GoにOPA SDK依存を入れるコストに見合う**共通ポリシー利用**が現段階で未確認 | **当面保留** |
| C | `scripts/ci/certification/certify.mjs:20-69` — exact-source、required DAG、repo/run/evidenceを認証 | Job結果集合の判定は表現可能。ただしGitHub API証明・Artifact証拠・SHA照合・タスク入力閉包は既存コンポーネントが正本。OPAへ全移管できない | **入れ替え効果が小さければ現状維持** |
| 不適 | TypeSpec/OpenAPI/Fastify/Ajv・Better Auth・PostgreSQL trigger/role・Ansible宣言的状態・CLIのGo側Cloudflare reconcile | API型とスキーマ、本人認証、データ完全性、設定収束、外部I/Oはそれぞれの専用プロダクトが担当。Regoで互換の代替実装を作らない | **対象外** |

## 必須の次期評価方法

1. 本PRと#1114の同じ14ケース・同じ実ホストApp/Auth/Backup検証をexact-headで成功させる。
2. `main...HEAD`差分の**実行可能な政策コード**（Rego/Node）とテスト、インストール/CI、観測/Reporter、ドキュメントを区別して増減と可読性を比較する。非同期測定や異なるランナーの総時間を同等とは扱わない。
3. `selectRoute`とBootstrap Admissionのような**正規の許可判断がどの呼出し主体に存在するか**をコードから照合し、OPA導入によって実際に消せる判定コードを先に算定する。言語数のみで採用しない。
4. GoはOPAネイティブCLIと組込みSDK、Node/PythonはCLIと必要であればWasmを比較し、**ビルド・配布・プロセス起動・メモリ・依存管理**まで含めたコストで判断する。第三の管理サーバーを作らない。
5. 判定拒否、OPA実行失敗、未定義、証拠不足、policy source SHA変更の全ケースでfail-closedであり、現行のH/E検証を削らない。

**現時点の結論:** Runtime Continuity以外に、Preflight RouteとDeployment Admissionは具体的な候補。ただし同一ポリシーの多言語重複の撤去可否は**未検証**。#1115が単体で成功しても、製品全体へのOPA採用を承認するものではない。
