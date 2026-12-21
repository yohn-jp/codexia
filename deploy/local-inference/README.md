# ローカル推論の参照構成（Unsloth + Gemma 4 12B QAT）

作者のPCでCodexiaのローカル推論を使うための、Unsloth標準機能だけによる参照構成です。この構成はCodexiaの任意機能であり、Codexia本体は特定のモデルやUnslothに依存しません。

- 取得元、リビジョン、digest、起動値の**唯一の正本は [profile.json](profile.json)** です。このREADMEは値を持たず、`profile.json` のキーで参照します。
- CodexiaとOpenAI互換APIの接続契約は [MCP-first creative architecture](../../docs/architecture/MCP-FIRST.sdoc) が正本です。ここでは再定義しません。
- モデル重量、APIキー、PC固有のパス、独自の起動スクリプトはリポジトリに置きません。

## 導入

1. `profile.json` の `unsloth.repository` のGitHub Releaseから、`unsloth.release` の `unsloth.asset` を取得します。
2. SHA-256が `unsloth.sha256` と一致することと、Authenticodeの署名が有効であることを確認してから実行します。

   ```powershell
   Get-FileHash <取得したファイル> -Algorithm SHA256
   Get-AuthenticodeSignature <取得したファイル>
   ```

3. インストーラーを実行します。無人で導入する場合は `/S` を付けます。Unsloth Desktopがバックエンドの実行環境を用意し、以降の `unsloth` と `hf` コマンドはその環境のものを使います。

## モデルの取得

`model.repository` の `model.revision` から、`model.files.target` と `model.files.mtp` の2ファイルを同じディレクトリへ取得します。リビジョンを固定するため、`unsloth run` の自動取得ではなく `hf download` を使います。

```powershell
hf download <model.repository> <model.files.target.name> <model.files.mtp.name> --revision <model.revision> --local-dir <モデル保存先>
```

取得後、各ファイルのSHA-256が `model.files.*.sha256` と一致することを `Get-FileHash` で確認します。保存先は作者が選ぶ任意のディレクトリで、Gitで管理しません。

## 起動

`run` の値をそのまま使い、標準の `unsloth run` を起動します。`--cache-type-k` 以降はllama-serverへの引き渡しで、Unslothの自動値より後勝ちで優先されます。

```powershell
unsloth run --model <モデル保存先>/<model.files.target.name> --max-seq-length <run.maxSeqLength> --speculative-type <run.speculativeType> --spec-draft-n-max <run.specDraftNMax> --parallel <run.parallel> --host <run.host> --port <run.port> --api-only --api-key-name <run.apiKeyName> -y --cache-type-k <run.cacheTypeK> --cache-type-v <run.cacheTypeV> --ubatch-size <run.ubatchSize> --flash-attn <run.flashAttn> --reasoning <run.reasoning> --model-draft <モデル保存先>/<model.files.mtp.name>
```

- `--api-only` は `run.apiOnly` が `true` であることに対応します。
- `--model-draft` でMTPヘッドを明示します。省略すると、同じディレクトリに `mtp-*-Q4_0.gguf` など別のMTPファイルがある場合にUnslothの自動検出がそちらを選びます。起動ログには自動検出の名前が出ますが、実際に使われるのは最後の `--model-draft` です。`--reasoning` も同様に二重指定の警告が出ますが、後勝ちで反映されます。
- 思考は `run.reasoning` で無効にします。LoRAは指定しません。CUDA Graphsは既定の有効のままにし、`GGML_CUDA_DISABLE_GRAPHS` は設定しません。
- 環境変数 `LLAMA_ARG_*` は引数より先に読まれ、上書きの原因になります。起動前に `LLAMA_` で始まる環境変数が残っていないことを確認します。
- 上記以外（`--cache-ram 0`、`--threads 2`、`--ctx-checkpoints` など）はUnslothの管理値に従い、上書きしません。
- Unsloth Desktopが同じGPUでモデルを読み込んでいる間は、VRAM不足のため同時に起動できません。
- 起動ログに、APIの基底URL（`http://{run.host}:{run.port}/v1`）とAPIキーが表示されます。キーは `run.apiKeyName` で識別され、以降の起動でも再利用されます。キーはログから作者が手元で扱い、リポジトリや設定ファイルへ書き込みません。
- キーなしの要求は拒否されます。

## Codexiaとの接続

Codexia Desktopのローカル推論で、ポートに `run.port`、APIキーに起動ログの値を入力して接続を確認し、モデルを選びます。接続の条件と制限は [MCP-FIRST](../../docs/architecture/MCP-FIRST.sdoc) の契約に従います。`run.port` を変更した場合は、Codexia側のポート指定も同じ値にします。

## 更新

Unsloth、モデル、起動値の変更は、`profile.json` を更新するPRとして行います。

- **Unsloth:** 新しいReleaseの対象assetを取得し、SHA-256と署名を確認して上書きインストールします。`unsloth.release` と `unsloth.sha256` を新しい値へ更新します。
- **モデル:** 新しいリビジョンの2ファイルのSHA-256を確認し、`model.revision` と `model.files.*.sha256` を更新します。`unsloth run` の起動値が変わる場合は `run` も同じPRで更新します。
- 更新後は上記の「モデルの取得」と「起動」を再実行し、Codexiaからの接続確認まで通します。
