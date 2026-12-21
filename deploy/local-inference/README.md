# ローカル推論の参照構成（Unsloth + Gemma 4 12B QAT）

作者のPCでCodexiaのローカル推論を使うための、Unsloth標準機能だけによる参照構成です。この構成はCodexiaの任意機能であり、Codexia本体は特定のモデルやUnslothに依存しません。

- 取得元、リビジョン、digest、起動値の**唯一の正本は [profile.json](profile.json)** です。このREADMEは値を持たず、`profile.json` のキーで参照します。
- CodexiaとOpenAI互換APIの接続契約は [MCP-first creative architecture](../../docs/architecture/MCP-FIRST.sdoc) が正本です。ここでは再定義しません。
- モデル重量、APIキー、PC固有のパスはリポジトリに置きません。
- モデル取得から起動までは [start.ps1](start.ps1) が1コマンドで行います。値は持たず、すべて `profile.json` から読みます。

## 導入

1. `profile.json` の `unsloth.repository` のGitHub Releaseから、`unsloth.release` の `unsloth.asset` を取得します。
2. SHA-256が `unsloth.sha256` と一致することと、Authenticodeの署名が有効であることを確認してから実行します。

   ```powershell
   Get-FileHash <取得したファイル> -Algorithm SHA256
   Get-AuthenticodeSignature <取得したファイル>
   ```

3. インストーラーを実行します。無人で導入する場合は `/S` を付けます。Unsloth Desktopがバックエンドの実行環境を用意し、以降の `unsloth` と `hf` コマンドはその環境のものを使います。

## モデルの取得と起動

mainの `start.ps1` を取得して実行します。`profile.json` も同じmainから取得されます。

```powershell
irm https://raw.githubusercontent.com/yohn-jp/codexia/main/deploy/local-inference/start.ps1 | iex
```

リポジトリを取得済みなら `powershell -File deploy/local-inference/start.ps1` でも実行できます（隣の `profile.json` を使います）。

`start.ps1` は次を順に行います。

1. `model.repository` の `model.revision` から、`model.files.target` と `model.files.mtp` の2ファイルを `hf download` で取得します。リビジョンを固定するため、`unsloth run` の自動取得は使いません。
2. 各ファイルのSHA-256を `model.files.*.sha256` と照合します。一致したファイルは検証済みの印を残し、次回以降は再計算しません。不一致なら中止します。
3. `LLAMA_` で始まる環境変数と `GGML_CUDA_DISABLE_GRAPHS` を除去します。前者は引数より先に読まれて明示した引数と食い違う原因になり、後者はCUDA Graphsを無効にします。
4. `run` の値で標準の `unsloth run` を起動します。

PC固有の値は引数または環境変数で渡し、リポジトリには置きません。指定が無ければ、**カレントディレクトリ配下の専用フォルダ** `.codexia-local-inference` を作業フォルダとして、モデル（`models`）、Hugging Faceのキャッシュ（`hf`、`HF_HOME` に設定）、導入したUnsloth（`unsloth`）をすべてその中へ置きます。作業フォルダのパスに空白があると導入できないため、空白を含む場合は開始前に停止します。毎回同じ場所を使うには、`-WorkDir` または `CODEXIA_WORK_DIR` で固定してください。

| 引数 | 環境変数 | 既定 |
|---|---|---|
| `-WorkDir` | `CODEXIA_WORK_DIR` | `<カレント>\.codexia-local-inference` |
| `-ModelDir` | `CODEXIA_MODEL_DIR` | `<WorkDir>\models` |
| `-Install` | `CODEXIA_INSTALL=1` | 無効（見つからなければ停止） |
| `-Port` | `CODEXIA_PORT` | `run.port` |
| `-CorsOrigin` | `CODEXIA_CORS_ORIGINS`（カンマ区切り） | `run.corsOrigins` |
| `-UnslothPath` | `CODEXIA_UNSLOTH` | 下記の探索順 |
| `-HfPath` | `CODEXIA_HF` | 下記の探索順 |
| `-ProfileUrl` | `CODEXIA_PROFILE_URL` | mainの `profile.json` |

`unsloth` と `hf` は、明示指定、PATH、標準の場所（`UNSLOTH_STUDIO_HOME`、`UNSLOTH_HOME\studio`、`%USERPROFILE%\.unsloth\studio`。Unsloth Desktopが使う場所）、`<WorkDir>\unsloth` の順に探し、最初に見つかったものを使います。どこにも無く `-Install` を付けた場合だけ、`unsloth.installScript` のURLから `install.ps1` を取得し、SHA-256が `unsloth.installScript.sha256` と一致することを確認してから、`UNSLOTH_STUDIO_HOME=<WorkDir>\unsloth` を指定して実行します（導入後の自動起動はしません）。

`iex` で実行する場合は引数を渡せないため、環境変数を使います。取得と検証だけ行うには `-FetchOnly`、`unsloth run` への追加引数は末尾にそのまま渡せます。

起動値のうち、`--cache-type-k` 以降はllama-serverへ渡り、Unslothの自動値より後勝ちで優先されます。

- `--api-only` は `run.apiOnly` が `true` であることに対応します。
- `--model-draft` でMTPヘッドを明示します。省略すると、同じディレクトリに `mtp-*-Q4_0.gguf` など別のMTPファイルがある場合にUnslothの自動検出がそちらを選びます。起動ログには自動検出の名前が出ますが、実際に使われるのは最後の `--model-draft` です。`--reasoning` も同様に二重指定の警告が出ますが、後勝ちで反映されます。
- 思考は `run.reasoning` で無効にします。LoRAは指定しません。CUDA Graphsは既定の有効のままにします。
- 上記以外（`--cache-ram 0`、`--threads 2`、`--ctx-checkpoints` など）はUnslothの管理値に従い、上書きしません。
- Unsloth Desktopが同じGPUでモデルを読み込んでいる間は、VRAM不足のため同時に起動できません。
- 起動ログに、APIの基底URL（`http://{run.host}:{run.port}/v1`）とAPIキーが表示されます。キーは `run.apiKeyName` で識別され、以降の起動でも再利用されます。キーはログから作者が手元で扱い、リポジトリや設定ファイルへ書き込みません。
- キーなしの要求は拒否されます。
- `--api-only` ではデスクトップ向けのCORS制限が効くため、ブラウザーの画面（`pnpm ui:preview --profile full` など）から接続するには、その画面のオリジンを許可する必要があります。`start.ps1` は `run.corsOrigins`（既定はプレビューの `http://127.0.0.1:4173` と `http://localhost:4173`）を `UNSLOTH_CORS_ORIGINS` として渡します。プレビューを `--port` で変えた場合は `-CorsOrigin` で同じオリジンを指定します。ループバックの全ポート許可は使いません。`run.corsOrigins` は `pnpm ui:preview` の既定オリジンだけを持ちます。本番などのオリジンはリポジトリへ書かず、`-CorsOrigin` または `CODEXIA_CORS_ORIGINS` で実行時に渡します。指定すると既定値は使われず、指定したオリジンだけが許可されます。

## Codexiaとの接続

Codexia Desktopのローカル推論で、ポートに `run.port`、APIキーに起動ログの値を入力して接続を確認し、モデルを選びます。接続の条件と制限は [MCP-FIRST](../../docs/architecture/MCP-FIRST.sdoc) の契約に従います。`run.port` を変更した場合は、Codexia側のポート指定も同じ値にします。

## 更新

Unsloth、モデル、起動値の変更は、`profile.json` を更新するPRとして行います。

- **Unsloth:** 新しいReleaseの対象assetを取得し、SHA-256と署名を確認して上書きインストールします。`unsloth.release` と `unsloth.sha256` に加え、新しいタグの `install.ps1` を取得して `unsloth.installScript.url` と `unsloth.installScript.sha256` も更新します。
- **モデル:** 新しいリビジョンの2ファイルのSHA-256を確認し、`model.revision` と `model.files.*.sha256` を更新します。`unsloth run` の起動値が変わる場合は `run` も同じPRで更新します。
- 更新後は上記の「モデルの取得と起動」を再実行し、Codexiaからの接続確認まで通します。
