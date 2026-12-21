<#
.SYNOPSIS
  Codexia ローカル推論: モデル取得(リビジョン固定・SHA-256検証)から unsloth run の起動までを1コマンドで行う。
.DESCRIPTION
  取得先・リビジョン・digest・起動値は同じディレクトリの profile.json だけから読む(値はここに書かない)。
  profile.json が隣に無い場合は -ProfileUrl から取得する(main の raw URL など)。
  PC固有の値(保存先、unsloth/hf の場所)は引数または環境変数で渡し、リポジトリには置かない。
  指定が無ければ、カレントディレクトリ配下の専用フォルダ(.codexia-local-inference)を作業フォルダとして使う。
  unsloth / hf は PATH と標準の場所を探し、見つかればそれを使う。見つからなければ -Install で作業フォルダへ導入する。
.EXAMPLE
  irm https://raw.githubusercontent.com/yohn-jp/codexia/main/deploy/local-inference/start.ps1 | iex
  (設定は環境変数で渡す: CODEXIA_WORK_DIR, CODEXIA_MODEL_DIR, CODEXIA_UNSLOTH, CODEXIA_HF, CODEXIA_PORT, CODEXIA_PROFILE_URL, CODEXIA_INSTALL=1)
.EXAMPLE
  powershell -File ./start.ps1
.EXAMPLE
  powershell -File ./start.ps1 -WorkDir D:\codexia-li -Install -Port 8892
#>
[CmdletBinding()]
param(
  # 作業フォルダ(モデル・HFキャッシュ・導入したUnslothの置き場)。既定: $env:CODEXIA_WORK_DIR、無ければ <カレント>\.codexia-local-inference。空白を含むパスは使えない
  [string]$WorkDir = $(if ($env:CODEXIA_WORK_DIR) { $env:CODEXIA_WORK_DIR } else { Join-Path (Get-Location).Path '.codexia-local-inference' }),
  # モデル保存先。既定: $env:CODEXIA_MODEL_DIR、無ければ <WorkDir>\models
  [string]$ModelDir = $env:CODEXIA_MODEL_DIR,
  # unsloth が見つからないとき、profile.json で固定した install.ps1 を検証して <WorkDir>\unsloth へ導入する
  [switch]$Install = [bool]$env:CODEXIA_INSTALL,
  # profile.json の取得先(隣に無い場合のみ使う)
  [string]$ProfileUrl = $(if ($env:CODEXIA_PROFILE_URL) { $env:CODEXIA_PROFILE_URL } else { 'https://raw.githubusercontent.com/yohn-jp/codexia/main/deploy/local-inference/profile.json' }),
  # profile.json の run.port を上書きする場合のみ指定
  [int]$Port = $(if ($env:CODEXIA_PORT) { [int]$env:CODEXIA_PORT } else { 0 }),
  # unsloth / hf の場所。既定: $env:CODEXIA_UNSLOTH / $env:CODEXIA_HF、無ければ PATH、標準の場所、<WorkDir>\unsloth の順に探す
  [string]$UnslothPath = $env:CODEXIA_UNSLOTH,
  [string]$HfPath = $env:CODEXIA_HF,
  # ブラウザーからの接続を許可するオリジン(UNSLOTH_CORS_ORIGINS)。既定: $env:CODEXIA_CORS_ORIGINS(カンマ区切り)、無ければ profile.json の run.corsOrigins
  [string[]]$CorsOrigin = $(if ($env:CODEXIA_CORS_ORIGINS) { $env:CODEXIA_CORS_ORIGINS -split '\s*,\s*' } else { @() }),
  # 取得と検証だけ行い、起動しない
  [switch]$FetchOnly,
  # unsloth run へそのまま渡す追加引数
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Extra = @()
)
$ErrorActionPreference = 'Stop'

# --- 作業フォルダ ---
# Unsloth の導入先に空白があると uv が壊れ、ネイティブ導入ができない。早めに止める。
$WorkDir = [System.IO.Path]::GetFullPath($WorkDir)
if ($WorkDir -match '\s') { throw "作業フォルダのパスに空白が含まれています: $WorkDir`n空白を含まないパスを -WorkDir (CODEXIA_WORK_DIR) で指定してください。" }
if (-not $ModelDir) { $ModelDir = Join-Path $WorkDir 'models' }
$unslothHome = Join-Path $WorkDir 'unsloth'
# Hugging Face のキャッシュも作業フォルダへ閉じる(利用者が HF_HOME を指定していればそちらを尊重する)。
if (-not $env:HF_HOME) { $env:HF_HOME = Join-Path $WorkDir 'hf' }

# --- unsloth / hf の探索 ---
# 順序: 明示指定 > PATH > 標準の場所(Unsloth Desktop など) > 作業フォルダへ導入したもの。
function Find-Tool([string]$Explicit, [string]$Name) {
  if ($Explicit) { if (-not (Test-Path -LiteralPath $Explicit)) { throw "$Name が見つかりません: $Explicit" }; return $Explicit }
  $c = Get-Command $Name -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  $homes = @($env:UNSLOTH_STUDIO_HOME, $(if ($env:UNSLOTH_HOME) { Join-Path $env:UNSLOTH_HOME 'studio' }), (Join-Path $env:USERPROFILE '.unsloth\studio'), $unslothHome) | Where-Object { $_ }
  foreach ($h in $homes) {
    foreach ($rel in @("bin\$Name.exe", "unsloth_studio\Scripts\$Name.exe")) {
      $p = Join-Path $h $rel
      if (Test-Path -LiteralPath $p -PathType Leaf) { return $p }
    }
  }
  return $null
}
function Install-Unsloth {
  $s = $cfg.unsloth.installScript
  $dir = Join-Path $WorkDir 'tmp'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $file = Join-Path $dir 'install.ps1'
  Write-Host "Unsloth を導入します: $unslothHome"
  Invoke-WebRequest -Uri $s.url -UseBasicParsing -OutFile $file
  if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $s.sha256.ToUpper()) { Remove-Item -LiteralPath $file -Force; throw 'install.ps1 の SHA-256 が profile.json と一致しません。' }
  # 環境変数は子プロセスだけに渡す。導入後に自動起動(GUI/サーバー)させない。
  $env:UNSLOTH_STUDIO_HOME = $unslothHome; $env:UNSLOTH_SKIP_AUTOSTART = '1'
  # 出力は画面へ流す。パイプラインに残すと Resolve-Tool の戻り値(ツールのパス)に混ざる。
  try { & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $file | Out-Host }
  finally { Remove-Item Env:UNSLOTH_STUDIO_HOME, Env:UNSLOTH_SKIP_AUTOSTART -ErrorAction SilentlyContinue }
  if ($LASTEXITCODE -ne 0) { throw "Unsloth の導入が失敗しました (exit $LASTEXITCODE)" }
}
function Resolve-Tool([string]$Explicit, [string]$Name) {
  $p = Find-Tool $Explicit $Name
  if (-not $p -and $Install) { Install-Unsloth; $p = Find-Tool $Explicit $Name }
  if (-not $p) { throw "$Name が見つかりません(PATH、標準の場所、$unslothHome を探索済み)。-Install (CODEXIA_INSTALL=1) で $unslothHome へ導入するか、-UnslothPath / -HfPath (CODEXIA_UNSLOTH / CODEXIA_HF) で場所を指定してください。" }
  return $p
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
# 標準外の場所の unsloth は導入先を自力で見つけられない。<home>\bin\unsloth.exe / <home>\unsloth_studio\Scripts\unsloth.exe から導入先を求めて渡す。
$leaf = Split-Path -Parent $unsloth
$studioHome = if ((Split-Path -Leaf $leaf) -eq 'bin') { Split-Path -Parent $leaf }
  elseif ((Split-Path -Leaf $leaf) -eq 'Scripts' -and (Split-Path -Leaf (Split-Path -Parent $leaf)) -eq 'unsloth_studio') { Split-Path -Parent (Split-Path -Parent $leaf) }
if ($studioHome) { $env:UNSLOTH_STUDIO_HOME = $studioHome }
# --api-only ではデスクトップ向けのCORS制限が効き、ブラウザーの画面(pnpm ui:preview など)からの接続は許可したオリジンだけになる。ループバックの全ポート許可は使わない。
$origins = @(if ($CorsOrigin.Count -gt 0) { $CorsOrigin } else { $run.corsOrigins }) | Where-Object { $_ }
if ($origins.Count -gt 0) { $env:UNSLOTH_CORS_ORIGINS = $origins -join ','; Write-Host "CORS 許可オリジン: $($env:UNSLOTH_CORS_ORIGINS)" }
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
