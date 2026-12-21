<#
.SYNOPSIS
  Codexia ローカル推論: モデル取得(リビジョン固定・SHA-256検証)から unsloth run の起動までを1コマンドで行う。
.DESCRIPTION
  取得先・リビジョン・digest・起動値は同じディレクトリの profile.json だけから読む(値はここに書かない)。
  profile.json が隣に無い場合は -ProfileUrl から取得する(main の raw URL など)。
  PC固有の値(保存先、unsloth/hf の場所)は引数または環境変数で渡し、リポジトリには置かない。
.EXAMPLE
  irm https://raw.githubusercontent.com/yohn-jp/codexia/main/deploy/local-inference/start.ps1 | iex
  (設定は環境変数で渡す: CODEXIA_MODEL_DIR, CODEXIA_UNSLOTH, CODEXIA_HF, CODEXIA_PORT, CODEXIA_PROFILE_URL)
.EXAMPLE
  powershell -File ./start.ps1
.EXAMPLE
  powershell -File ./start.ps1 -ModelDir <保存先> -Port 8892
#>
[CmdletBinding()]
param(
  # モデル保存先。既定: $env:CODEXIA_MODEL_DIR、無ければ %LOCALAPPDATA%\Codexia\local-inference\models
  [string]$ModelDir = $(if ($env:CODEXIA_MODEL_DIR) { $env:CODEXIA_MODEL_DIR } else { Join-Path $env:LOCALAPPDATA 'Codexia\local-inference\models' }),
  # profile.json の取得先(隣に無い場合のみ使う)
  [string]$ProfileUrl = $(if ($env:CODEXIA_PROFILE_URL) { $env:CODEXIA_PROFILE_URL } else { 'https://raw.githubusercontent.com/yohn-jp/codexia/main/deploy/local-inference/profile.json' }),
  # profile.json の run.port を上書きする場合のみ指定
  [int]$Port = $(if ($env:CODEXIA_PORT) { [int]$env:CODEXIA_PORT } else { 0 }),
  # unsloth / hf の場所。既定: $env:CODEXIA_UNSLOTH / $env:CODEXIA_HF、無ければ PATH
  [string]$UnslothPath = $env:CODEXIA_UNSLOTH,
  [string]$HfPath = $env:CODEXIA_HF,
  # 取得と検証だけ行い、起動しない
  [switch]$FetchOnly,
  # unsloth run へそのまま渡す追加引数
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Extra = @()
)
$ErrorActionPreference = 'Stop'

function Resolve-Tool([string]$Explicit, [string]$Name) {
  if ($Explicit) { if (-not (Test-Path -LiteralPath $Explicit)) { throw "$Name が見つかりません: $Explicit" }; return $Explicit }
  $c = Get-Command $Name -ErrorAction SilentlyContinue
  if (-not $c) { throw "$Name が PATH にありません。Unsloth Desktop を導入するか、-UnslothPath / -HfPath (CODEXIA_UNSLOTH / CODEXIA_HF) で場所を指定してください。" }
  return $c.Source
}

# --- profile.json ---
$local = if ($PSScriptRoot) { Join-Path $PSScriptRoot 'profile.json' } else { $null }
if ($local -and (Test-Path -LiteralPath $local)) { $cfg = Get-Content -LiteralPath $local -Raw -Encoding UTF8 | ConvertFrom-Json }
else { Write-Host "profile.json を取得します: $ProfileUrl"; $cfg = (Invoke-WebRequest -Uri $ProfileUrl -UseBasicParsing).Content | ConvertFrom-Json }
$model = $cfg.model; $run = $cfg.run
$files = @($model.files.target, $model.files.mtp)

# --- モデル取得(欠けている・digest不一致のときだけ) ---
function Test-Verified($f) {
  $path = Join-Path $ModelDir $f.name
  if (-not (Test-Path -LiteralPath $path)) { return $false }
  $item = Get-Item -LiteralPath $path
  $marker = "$path.sha256-ok"
  $stamp = "$($f.sha256) $($item.Length) $($item.LastWriteTimeUtc.Ticks)"
  if ((Test-Path -LiteralPath $marker) -and ((Get-Content -LiteralPath $marker -Raw).Trim() -eq $stamp)) { return $true }
  Write-Host "SHA-256 を検証中: $($f.name)"
  if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $f.sha256.ToUpper()) { return $false }
  Set-Content -LiteralPath $marker -Value $stamp -Encoding ASCII
  return $true
}
New-Item -ItemType Directory -Force -Path $ModelDir | Out-Null
$missing = @($files | Where-Object { -not (Test-Verified $_) })
if ($missing.Count -gt 0) {
  $hf = Resolve-Tool $HfPath 'hf'
  Write-Host "取得: $($model.repository) @ $($model.revision)"
  & $hf download $model.repository @($missing | ForEach-Object { $_.name }) --revision $model.revision --local-dir $ModelDir
  if ($LASTEXITCODE -ne 0) { throw "hf download が失敗しました (exit $LASTEXITCODE)" }
  foreach ($f in $missing) { if (-not (Test-Verified $f)) { throw "SHA-256 が profile.json と一致しません: $($f.name)" } }
}
Write-Host 'モデル: 取得済み・SHA-256 一致'
if ($FetchOnly) { return }

# --- 起動 ---
# llama.cpp は LLAMA_ARG_* を引数より先に読むため、残っていると明示した引数と食い違う。
Get-ChildItem Env: | Where-Object { $_.Name -like 'LLAMA_*' } | ForEach-Object { Remove-Item -LiteralPath "Env:$($_.Name)"; Write-Host "環境変数を除去: $($_.Name)" }
# CUDA Graphs は既定の有効のまま使う。
Remove-Item -LiteralPath Env:GGML_CUDA_DISABLE_GRAPHS -ErrorAction SilentlyContinue

$port = if ($Port -gt 0) { $Port } else { $run.port }
$unsloth = Resolve-Tool $UnslothPath 'unsloth'
$runArgs = @(
  'run',
  '--model', (Join-Path $ModelDir $model.files.target.name),
  '--max-seq-length', $run.maxSeqLength,
  '--speculative-type', $run.speculativeType,
  '--spec-draft-n-max', $run.specDraftNMax,
  '--parallel', $run.parallel,
  '--host', $run.host,
  '--port', $port,
  '--api-key-name', $run.apiKeyName,
  '-y',
  # 以下は llama-server へ渡る。Unsloth の自動値より後ろに置かれ、後勝ちで優先される。
  '--cache-type-k', $run.cacheTypeK,
  '--cache-type-v', $run.cacheTypeV,
  '--ubatch-size', $run.ubatchSize,
  '--flash-attn', $run.flashAttn,
  '--reasoning', $run.reasoning,
  # 自動検出は同じ場所の別のMTPファイル(Q4_0など)を選ぶことがあるため明示する。
  '--model-draft', (Join-Path $ModelDir $model.files.mtp.name)
)
if ($run.apiOnly) { $runArgs += '--api-only' }
$runArgs += $Extra
Write-Host "起動: http://$($run.host):$port/v1 (APIキーは起動ログに表示されます)"
& $unsloth @runArgs
# iex で実行された場合に呼び出し元のシェルを閉じないよう exit は使わない。
if ($LASTEXITCODE -ne 0) { throw "unsloth run が終了しました (exit $LASTEXITCODE)" }
