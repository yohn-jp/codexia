# 独立比較：Regoを実行可能ポリシー正本とする方式

**実験用・マージ禁止。** 本PRのベースは `main` であり、#1114を取り込まない。同じ実ホスト観測・DLV要件を入力にし、2つの排他的な構成を比較する。

| 観点 | PR #1114 | PR #1115（本PR） |
| --- | --- | --- |
| 規範的要件 | StrictDoc | StrictDoc（変更しない） |
| 実行可能な判定規則 | `runtime-continuity.policy.json` | **`runtime-continuity.rego`のみ** |
| Evaluator | 自作 `runtime-continuity.mjs` | **OPA v1.23.0のGo製ネイティブ実行ファイル** |
| Node.js | 判定/観測/Reporter | JSON観測/OPA呼出し/Reporter。判定規則は一切実装しない |
| Go/Python | 今回のCheckpointは直接利用しない | 将来の呼出し主体。使わないGo/Pythonアダプターは作らない |
| 実ホストApp/Auth/Backup | 同じ既存テスト | 同じ既存テスト |
| 常駐基盤 | 不要 | 不要。OPA CLIをプロセス起動 |
| 評価結果の正本束縛 | run/source + JSON SHA | run/source + **Rego SHA** |

## 利用・検証

```sh
opa check --strict scripts/deployment/lifecycle/runtime-continuity.rego scripts/deployment/lifecycle/runtime-continuity_test.rego
opa test -v scripts/deployment/lifecycle/runtime-continuity.rego scripts/deployment/lifecycle/runtime-continuity_test.rego
node --test experiments/opa-lifecycle/evaluate.spec.mjs
```

Regoの規則は通常の `allow`、`transition_valid`、`previous_valid` 等の組合せで書き、Codexia独自の比較DSLやJSON形式を設けない。OPAは `opa eval --strict-builtin-errors --format=json --stdin-input` で呼び、定義なし・拒否・実行失敗・パース失敗をすべて不合格とする。OPAのstdoutやホストの生証拠をログに出さない。結果とRego SHA-256はrun-bound Reportへ書く。

`experiments/opa-lifecycle/evaluate.spec.mjs` は独立に構築した14正常Checkpointと負例を評価し、直接の`opa eval`呼び出し時間を計測する。**測定値はOCI/DB等の観測時間と分けて扱う。** 同じ実ホスト受入WorkflowがAppとAuthを実行し、コストはworkflow/jobとsnapshotごとの`evaluationMs`で確認する。OPAのプロセス起動を含み、組込み/Wasmの性能は代表しない。

## 追加の意思決定ポリシー比較（未移管）

`scripts/deployment/policy/decisions.rego` に、以下の4つのRegoポリシーを直接記述する。

- Preflightの7観測軸・intent・Frontend AdmissionからのR0〜R8分類。完全決定の優先順位を保持し、未知値/不正入力は判定未定義で拒否する。
- Bootstrap AdmissionのR4/R5、初期化・Auth再開の承認集合照合、Owner/DB/Backend条件。
- Backend更新時のAPI Epoch・profile・platform・DB形式・migration fingerprint、同一DigestならIdentity厳密一致、更新なら外部のcanonical version comparatorによる新旧比較結果を使用する。
- Go CLI `initialOperation()` のR4/R5操作選択（DB初期化・Auth再開・Frontend公開）。独立した管理ゲート・証拠の鮮度・計画SHA検証は置き換えない。

**現段階では本番のPreflight/Bootstrap/Deployment Admission/Go CLIの実行判定は置換していない。** Regoの意味一致を実証したあとで、両実行主体に同じ固定ポリシーを配布する方式を検証し、削除可能な分岐を確定する必要がある。Go/Node/Pythonの使用は既定でも、Pythonは現在この種の判断を持たないため不要なOPAアダプターは作らない。

```sh
opa check --strict scripts/deployment/policy/decisions.rego scripts/deployment/policy/decisions_test.rego
opa test -v scripts/deployment/policy/decisions.rego scripts/deployment/policy/decisions_test.rego
node --test experiments/opa-lifecycle/decision-parity.spec.mjs
CODEXIA_OPA_POLICY_EXPERIMENT=1 go test -C cmd/codexiactl -run TestInitialOperationRegoParity -count=1
```

実験CIでRegoネイティブ9件、Node.jsとRegoのR0〜R8比較1,034入力、Bootstrap・Release条件比較、Go CLIとのR4/R5比較15入力を実行。バッチ評価はOPAプロセスを起動する回数とポリシー実行回数を区別して集計する。**実装とベンチマークを採用の証明に混同しない。**

## 設計上の棄却条件

- #1114に対して削除可能な独自実装が少なく、Regoの可読性・保守性が劣る。
- OPA実行ファイルの配布、pin、更新、CIコストが削減効果を上回る。
- OPA障害時に証明失敗として停止できない、またはH/E層の実ホスト観測・管理境界を侵食する。
- Deployment Admissionなど、Checkpoint以外の実行主体で同じポリシーの重複を解消できない。

**採用決定ではない。** StrictDoc `SPECIFICATION-TOOLCHAIN.sdoc` の選定条件に従い、比較・計測結果と実際に削除できるコードで判断する。
