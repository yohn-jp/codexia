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

## 実際に観測した言語横断の重なり

- `cmd/codexiactl/lifecycle.go:146-185`（Go）`initialOperation()` は、R4/R5、承認集合、管理経路・Transaction、Owner/DB/Frontend状態、auth-only再開を検証し、管理CLIの初期操作を選ぶ。
- `scripts/deployment/bootstrap/admission.mjs:11-46`（Node.js）`admitBootstrap()` も、R4/R5、承認集合、Owner/DB状態、auth-only継続を検証する。**この2つには実際に意味的に重なる判定がある**。ただしGoはCLIのオペレータ操作選択、Nodeは承認済みPlanに基づく本番Admissionをそれぞれ保護するため、単純に片方のチェックを削除してはいけない。
- `scripts/deployment/preflight/plan.mjs:57-101` のR0〜R8算出 `selectRoute()` は同一ファイルの計画作成から呼ばれ、GitHubコード検索での呼び出しはこれとテストだけだった。GoのR4/R5操作選択は**R0〜R8全般の経路計算の再実装ではない**。
- `cmd/codexiactl/cloudflare_managed_edge.go`（Go）のAccess整合性判定は、Nodeで行うDB/Backend Deployment Admissionとは別の対象で、同一ポリシー二重実装の証拠とはならない。
- `deploy/ansible/preflight-observe.py`（Python）は実ホスト状態の観測側。経路計算を二重実装していない。

**初めて特定できた横断候補はGo/NodeのR4/R5の一部分。** 採用判断には、Regoへ入力する検証済みPlan/Edge/Owner/DBのDTO、Go・Node各境界で同一決定に委ねられる義務、削除できる分岐と残すべき独立ガードを具体的に算定する必要がある。現時点で削除可能な実コード量は**未証明**。ファイル全体の行数で代用しない。

## 第二段階の実証結果（PR #1114 対 PR #1115）

- #1114：独自の追加DSL/OPA依存を作らず、`scripts/deployment/policy/decisions.mjs` へ経路選択・R4/R5条件・Backend互換性判定を移した。Goの別信頼境界での操作選択は残す。
- #1115：`scripts/deployment/policy/decisions.rego` が同じ対象をRegoのルールとして表現し、`decision-parity.spec.mjs` がNode既存判定との経路分類1,034件、Bootstrap・Backend互換性の代表的許可/拒否を比較する。加えてGo自身の`initialOperation()`を呼ぶ`lifecycle_rego_experiment_test.go`が15ケースでRegoと一致することを確認した。
- [実験CI #46248879995](https://github.com/yohn-jp/codexia/actions/runs/46248879995)：OPA `opa test` 既存5件＋追加9件、Runtime Continuity 正常14件・拒否141件、Node/GoのパリティはPASS。R4で当初欠けていた必須承認集合の照合は実装して修正した。
- **Regoの適用余地は実証できたが、実行中のNode/Go判定は実験段階では撤去していない。** したがって削除済みの重複コード行数は0。独立の証明書検証・管理CLI/CIゲートまでRegoへ移すものではない。
- R0〜R8はNodeの正規実装が実際に1個であり、Regoへ移せば必ずコード量が減るわけではない。Go/Nodeで重なるR4/R5の許可条件は実測したが、許可を付与する信頼境界は異なる。OPAの正式採用判断まで重複を削除しない。

## 必須の次期評価方法

1. 本PRと#1114の同じ14ケース・同じ実ホストApp/Auth/Backup検証をexact-headで成功させる。
2. `main...HEAD`差分の**実行可能な政策コード**（Rego/Node）とテスト、インストール/CI、観測/Reporter、ドキュメントを区別して増減と可読性を比較する。非同期測定や異なるランナーの総時間を同等とは扱わない。
3. `selectRoute`とBootstrap Admissionのような**正規の許可判断がどの呼出し主体に存在するか**をコードから照合し、OPA導入によって実際に消せる判定コードを先に算定する。言語数のみで採用しない。
4. GoはOPAネイティブCLIと組込みSDK、Node/PythonはCLIと必要であればWasmを比較し、**ビルド・配布・プロセス起動・メモリ・依存管理**まで含めたコストで判断する。第三の管理サーバーを作らない。
5. 判定拒否、OPA実行失敗、未定義、証拠不足、policy source SHA変更の全ケースでfail-closedであり、現行のH/E検証を削らない。

**現時点の結論:** Runtime Continuity以外に、Preflight Route、Bootstrap/Deployment Admissionは具体的な候補。GoとNodeのR4/R5に意味的な重なりを確認したが、実際に減らせる正規判定コードと独立した安全境界の保存は**未実証**。他の多言語ポリシーの重複撤去も未証明であり、#1115単体の成功を製品全体へのOPA採用承認とはしない。
