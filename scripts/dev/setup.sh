#!/usr/bin/env bash
# Common Linux development setup. No production services or project builds.
set -euo pipefail
umask 077
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
persist=''
latest_main=false
usage() { echo 'Usage: bash scripts/dev/setup.sh [--latest-main] [--persist-shell]' >&2; exit 2; }
for arg in "$@"; do
  case "$arg" in
    --persist-shell) [[ -z "$persist" ]] || usage; persist="$arg" ;;
    --latest-main) [[ "$latest_main" == false ]] || usage; latest_main=true ;;
    *) usage ;;
  esac
done
for tool in git flock curl sha256sum tar realpath; do
  command -v "$tool" >/dev/null || { echo "SETUP_TOOL_MISSING: $tool" >&2; exit 1; }
done
# Checkout-local identity only: do not alter the cloud host's global Git configuration.
[[ "$(git rev-parse --show-toplevel 2>/dev/null || true)" == "$root" ]] || {
  echo 'SETUP_GIT_CHECKOUT: expected a Git checkout at the project root' >&2
  exit 1
}
# Only an explicitly requested latest-main task may move the working checkout.
if [[ "$latest_main" == true ]]; then
  changes="$(git status --porcelain=v1 --untracked-files=all)"
  [[ "$(git symbolic-ref -q HEAD || true)" == refs/heads/main && -z "$changes" ]] || {
    echo 'SETUP_MAIN_CHECKOUT: use a clean independent main checkout; existing work is not overwritten' >&2
    exit 1
  }
  git fetch --no-tags origin refs/heads/main
  target="$(git rev-parse --verify 'FETCH_HEAD^{commit}')"
  git merge-base --is-ancestor HEAD "$target" || {
    echo 'SETUP_MAIN_CHECKOUT: local main cannot fast-forward; use a fresh independent checkout' >&2
    exit 1
  }
  git merge --ff-only --no-overwrite-ignore "$target"
  [[ "$(git rev-parse HEAD)" == "$target" ]]
  # The fetched revision may change this script; restart from the new source.
  if [[ -n "$persist" ]]; then
    exec bash "$root/scripts/dev/setup.sh" "$persist"
  fi
  exec bash "$root/scripts/dev/setup.sh"
fi
[[ -n "${CODEXIA_GIT_NAME:-}" && "${CODEXIA_GIT_EMAIL:-}" =~ ^[A-Za-z0-9._+-]+@users\.noreply\.github\.com$ && "$CODEXIA_GIT_NAME" =~ ^[A-Za-z0-9-]+$ ]] || {
  echo 'SETUP_GIT_IDENTITY: provide CODEXIA_GIT_NAME and CODEXIA_GIT_EMAIL in the cloud environment' >&2
  exit 1
}
git config --local user.name "$CODEXIA_GIT_NAME"
git config --local user.email "$CODEXIA_GIT_EMAIL"
git config --local user.useConfigOnly true
git config --local core.hooksPath scripts/dev/hooks
# Platform-provided GIT_AUTHOR_* / GIT_COMMITTER_* take precedence over local Git config.
export GIT_AUTHOR_NAME="$CODEXIA_GIT_NAME"
export GIT_AUTHOR_EMAIL="$CODEXIA_GIT_EMAIL"
export GIT_COMMITTER_NAME="$CODEXIA_GIT_NAME"
export GIT_COMMITTER_EMAIL="$CODEXIA_GIT_EMAIL"
for kind in AUTHOR COMMITTER; do
  actual="$(git var "GIT_${kind}_IDENT")"
  if [[ "$actual" != "$CODEXIA_GIT_NAME <$CODEXIA_GIT_EMAIL> "* ]]; then
    echo "SETUP_GIT_IDENTITY: effective $kind identity violates repository policy" >&2
    exit 1
  fi
done
base="$HOME/.local/share/codexia-dev"
mkdir -p "$base"
# Serialize provisioning and publication of the shell environment in this home.
exec 9>"$base/setup.lock"
flock -x 9
started=$SECONDS
# .node-version is the single exact Node pin shared by CI and the cloud toolchain.
version="$(tr -d '[:space:]' < .node-version)"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'SETUP_NODE_PIN: .node-version must hold one exact Node version' >&2; exit 1; }
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) arch=x64 ;;
  Linux:aarch64) arch=arm64 ;;
  *) echo 'SETUP_PLATFORM: unsupported development platform' >&2; exit 1 ;;
esac
name="node-v$version-linux-$arch"
dir="$base/$name"
node_bin=''
if [[ "$(node --version 2>/dev/null || true)" == "v$version" ]]; then
  node_bin="$(dirname "$(realpath "$(command -v node)")")"
fi
if [[ -z "$node_bin" ]]; then
  if [[ "$("$dir/bin/node" --version 2>/dev/null || true)" != "v$version" ]]; then
    [[ ! -e "$dir" ]] || { echo "SETUP_NODE_CACHE: invalid cached runtime: $dir" >&2; exit 1; }
    tmp="$(mktemp -d "$base/.download.XXXXXX")"
    trap 'rm -rf -- "$tmp"' EXIT
    archive="$name.tar.xz"
    url="https://nodejs.org/dist/v$version"
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 15 --max-time 120 "$url/$archive" -o "$tmp/$archive"
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 15 --max-time 60 "$url/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
    (cd "$tmp"; awk -v name="$archive" '$2 == name && length($1) == 64 && $1 !~ /[^a-f0-9]/ { print; count++ } END { if (count != 1) exit 1 }' SHASUMS256.txt > checksum; sha256sum --check checksum; tar -xJf "$archive")
    if ! observed_version="$("$tmp/$name/bin/node" --version 2>&1)"; then
      printf '%s\n' "$observed_version" >&2
      if [[ "$observed_version" == *libatomic.so.1* ]]; then
        echo 'SETUP_NODE_LIBATOMIC: install the OS package providing libatomic.so.1 (libatomic1 on Debian/Ubuntu).' >&2
      fi
      exit 1
    fi
    [[ "$observed_version" == "v$version" ]]
    mv -T "$tmp/$name" "$dir"
    rm -rf -- "$tmp"
    trap - EXIT
  fi
  node_bin="$dir/bin"
fi
export PATH="$node_bin:$PATH"
manager="$(node -p 'require("./package.json").packageManager')"
[[ "$manager" =~ ^pnpm@[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'SETUP_PNPM_PIN: packageManager must pin pnpm' >&2; exit 1; }
export NODE_USE_ENV_PROXY=1
export CODEXIA_CLOUD_STATE_DIR="$base/state/test-postgres"
registry="$(env -u NPM_CONFIG_REGISTRY -u npm_config_registry npm --userconfig "$root/.npmrc" config get registry)"
[[ -s "$root/.npmrc" ]]
export NPM_CONFIG_REGISTRY="$registry" PNPM_CONFIG_REGISTRY="$registry"
# Node 25+ no longer distributes Corepack: install the pnpm pinned by packageManager with the npm shipped with Node.
pnpm_prefix="$base/pnpm-${manager#pnpm@}"
if [[ "$("$pnpm_prefix/bin/pnpm" --version 2>/dev/null || true)" != "${manager#pnpm@}" ]]; then
  npm install --global --prefix "$pnpm_prefix" --no-audit --no-fund "$manager" >/dev/null
fi
export PATH="$pnpm_prefix/bin:$PATH"
[[ "$(node --version)" == "v$version" && "$(pnpm --version)" == "${manager#pnpm@}" ]]
# pnpm owns the lockfile/workspace/cache decision. Never skip solely on a stamp or node_modules existence.
# Keep successful install output out of the model context; retain the private log for a failure diagnosis.
log="$base/install.log"
if ! CI=true pnpm install --frozen-lockfile --prefer-offline --prod=false --reporter=append-only >"$log" 2>&1; then
  echo "SETUP_DEPENDENCIES: frozen installation failed; see $log" >&2
  tail -n 25 "$log" >&2
  exit 1
fi
# RTK OSS is an optional developer tool, never a prerequisite for a frozen install.
# Pin the upstream release checksum manifest itself (GitHub release asset SHA-256).
rtk_version=1.3.0
rtk_checksums_sha256=d64c824f3afc7d0bcf357dab5dfb55703ec6a53b4b556358d96cea0044504e8d
case "$arch" in
  x64) rtk_target=x86_64-unknown-linux-musl ;;
  arm64) rtk_target=aarch64-unknown-linux-gnu ;;
esac
rtk_dir="$base/rtk-oss-$rtk_version-$rtk_target"
export RTK_TELEMETRY=off
install_rtk() (
  # Explicit error propagation: this subshell is called in a conditional.
  local tmp archive url
  if [[ -x "$rtk_dir/rtk" && "$("$rtk_dir/rtk" --version 2>/dev/null)" == "rtk $rtk_version" ]]; then
    return 0
  fi
  tmp="$(mktemp -d "$base/.rtk.XXXXXX")" || return 1
  trap 'rm -rf -- "$tmp"' EXIT
  archive="rtk-oss-$rtk_target.tar.gz"
  url="https://github.com/rtk-ai/rtk/releases/download/v$rtk_version"
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 20 "$url/checksums.txt" -o "$tmp/checksums.txt" || return 1
  (cd "$tmp"; printf '%s  checksums.txt\n' "$rtk_checksums_sha256" | sha256sum --check --status) || return 1
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 30 "$url/$archive" -o "$tmp/$archive" || return 1
  (cd "$tmp"; awk -v name="$archive" '$2 == name && length($1) == 64 && $1 !~ /[^a-f0-9]/ { print; count++ } END { if (count != 1) exit 1 }' checksums.txt > checksum && sha256sum --check --status checksum && tar -xOzf "$archive" rtk > rtk) || return 1
  chmod 700 "$tmp/rtk" || return 1
  [[ "$("$tmp/rtk" --version)" == "rtk $rtk_version" ]] || return 1
  mkdir -p "$rtk_dir" && mv -T "$tmp/rtk" "$rtk_dir/rtk" || return 1
)
rtk_status=unavailable
if install_rtk; then
  export PATH="$rtk_dir:$PATH"
  rtk_status="$rtk_version"
else
  echo 'SETUP_RTK_UNAVAILABLE: optional RTK OSS could not be verified or installed; use raw commands' >&2
fi
# Gitleaks is mandatory for the repo-local pre-commit hook. Use the same
# version as the existing CI scanner and verify the upstream archive digest.
gitleaks_version=8.30.1
case "$arch" in
  x64)
    gitleaks_asset="gitleaks_${gitleaks_version}_linux_x64.tar.gz"
    gitleaks_archive_sha256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
    ;;
  arm64)
    gitleaks_asset="gitleaks_${gitleaks_version}_linux_arm64.tar.gz"
    gitleaks_archive_sha256=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080
    ;;
esac
gitleaks_dir="$base/gitleaks-$gitleaks_version-linux-$arch"
if [[ ! -x "$gitleaks_dir/gitleaks" ]]; then
  [[ ! -e "$gitleaks_dir" ]] || { echo 'SETUP_GITLEAKS_CACHE: invalid cached scanner' >&2; exit 1; }
  tmp="$(mktemp -d "$base/.gitleaks.XXXXXX")"
  trap 'rm -rf -- "$tmp"' EXIT
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 15 --max-time 90     "https://github.com/gitleaks/gitleaks/releases/download/v$gitleaks_version/$gitleaks_asset" -o "$tmp/$gitleaks_asset"
  (cd "$tmp"; printf '%s  %s\n' "$gitleaks_archive_sha256" "$gitleaks_asset" | sha256sum --check --status)
  tar -xOzf "$tmp/$gitleaks_asset" gitleaks > "$tmp/gitleaks"
  chmod 700 "$tmp/gitleaks"
  [[ "$("$tmp/gitleaks" version)" == "$gitleaks_version" ]] || {
    echo 'SETUP_GITLEAKS_VERSION: unexpected scanner version' >&2
    exit 1
  }
  mkdir -p "$gitleaks_dir"
  mv -T "$tmp/gitleaks" "$gitleaks_dir/gitleaks"
  rm -rf -- "$tmp"
  trap - EXIT
fi
[[ "$("$gitleaks_dir/gitleaks" version)" == "$gitleaks_version" ]] || {
  echo 'SETUP_GITLEAKS_VERSION: cached scanner has unexpected version' >&2
  exit 1
}
export PATH="$gitleaks_dir:$PATH"
# Publish only after the checked-out workspace was installed successfully.
envfile="$base/env.sh"
tmp="$(mktemp "$base/.env.XXXXXX")"
trap 'rm -f -- "$tmp"' EXIT
{
  printf 'case "$PATH": in %q:%q:*) ;; *) export PATH=%q:%q:"$PATH" ;; esac\n' "$pnpm_prefix/bin" "$node_bin" "$pnpm_prefix/bin" "$node_bin"
  printf 'export NODE_USE_ENV_PROXY=1\n'
  printf 'export NPM_CONFIG_REGISTRY=%q PNPM_CONFIG_REGISTRY=%q\n' "$registry" "$registry"
  printf 'export CODEXIA_CLOUD_STATE_DIR=%q\n' "$CODEXIA_CLOUD_STATE_DIR"
  printf 'export RTK_TELEMETRY=off\n'
  printf 'export CODEXIA_GIT_NAME=%q CODEXIA_GIT_EMAIL=%q\n' "$CODEXIA_GIT_NAME" "$CODEXIA_GIT_EMAIL"
  printf 'export GIT_AUTHOR_NAME=%q GIT_AUTHOR_EMAIL=%q\n' "$CODEXIA_GIT_NAME" "$CODEXIA_GIT_EMAIL"
  printf 'export GIT_COMMITTER_NAME=%q GIT_COMMITTER_EMAIL=%q\n' "$CODEXIA_GIT_NAME" "$CODEXIA_GIT_EMAIL"
  printf 'case ":$PATH:" in *:%q:*) ;; *) export PATH=%q:"$PATH" ;; esac\n' "$gitleaks_dir" "$gitleaks_dir"

  if [[ "$rtk_status" != unavailable ]]; then
    printf 'case ":$PATH:" in *:%q:*) ;; *) export PATH=%q:"$PATH" ;; esac\n' "$rtk_dir" "$rtk_dir"
  fi
} >"$tmp"
mv -T "$tmp" "$envfile"
trap - EXIT
if [[ "$persist" == --persist-shell ]]; then
  # Source before any non-interactive early return in .bashrc; do not replace existing user settings.
  marker='# Codexia cloud development environment'
  login_rc="$HOME/.profile"
  for candidate in "$HOME/.bash_profile" "$HOME/.bash_login"; do
    if [[ -f "$candidate" ]]; then login_rc="$candidate"; break; fi
  done
  for rc in "$HOME/.bashrc" "$login_rc"; do
    if ! grep -Fxq "$marker" "$rc" 2>/dev/null; then
      tmp="$(mktemp "$HOME/.codexia-rc.XXXXXX")"
      { printf '%s\n' "$marker"; printf '[ ! -r "$HOME/.local/share/codexia-dev/env.sh" ] || . "$HOME/.local/share/codexia-dev/env.sh"\n'; [[ ! -f "$rc" ]] || cat "$rc"; printf '\n[ ! -r "$HOME/.local/share/codexia-dev/env.sh" ] || . "$HOME/.local/share/codexia-dev/env.sh"\n'; } >"$tmp"
      # Write through the existing inode rather than changing its permissions or symlink.
      cat "$tmp" >"$rc"
      rm -f "$tmp"
    fi
  done
fi
# Claude's per-command shell environment is independent of the setup process.
if [[ -n "${CLAUDE_ENV_FILE:-}" ]]; then
  line='source "$HOME/.local/share/codexia-dev/env.sh"'
  grep -Fxq "$line" "$CLAUDE_ENV_FILE" 2>/dev/null || printf '%s\n' "$line" >>"$CLAUDE_ENV_FILE"
fi
# Cloud setup and SessionStart share one entry point; do not repeat host provisioning in CI.
# The toolchain remains usable when the cloud provider cannot supply a deployment host.
if [[ "${GITHUB_ACTIONS:-}" != true && ( "$persist" == --persist-shell || "${CLAUDE_CODE_REMOTE:-}" == true ) ]]; then
  if [[ -L "$base/state" || -L "$CODEXIA_CLOUD_STATE_DIR" ||
        ( -e "$base/state" && ( ! -d "$base/state" || ! -O "$base/state" ) ) ||
        ( -e "$CODEXIA_CLOUD_STATE_DIR" && ( ! -d "$CODEXIA_CLOUD_STATE_DIR" || ! -O "$CODEXIA_CLOUD_STATE_DIR" ) ) ]] ||
     ! mkdir -p -- "$CODEXIA_CLOUD_STATE_DIR"; then
    echo 'CODEXIA_VALIDATION_BLOCKED: invalid disposable state directory' >&2
  elif ! bash scripts/dev/prepare-validation.sh; then
    echo 'CODEXIA_VALIDATION_BLOCKED: full validation environment is not ready; do not report deployment acceptance' >&2
  fi
fi
printf 'CODEXIA_DEV_READY Node=%s pnpm=%s RTK=%s Gitleaks=%s elapsed=%ss\n' "$(node --version)" "$(pnpm --version)" "$rtk_status" "$gitleaks_version" "$((SECONDS-started))"
