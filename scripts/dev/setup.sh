#!/usr/bin/env bash
# Common Linux development setup. No production services or project builds.
set -euo pipefail
umask 077
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
[[ $# == 0 || ( $# == 1 && $1 == --persist-shell ) ]] || { echo 'Usage: bash scripts/dev/setup.sh [--persist-shell]' >&2; exit 2; }
persist="${1:-}"
for tool in flock curl sha256sum tar realpath; do
  command -v "$tool" >/dev/null || { echo "SETUP_TOOL_MISSING: $tool" >&2; exit 1; }
done
base="$HOME/.local/share/codexia-dev"
mkdir -p "$base"
# Serialize provisioning and publication of the shell environment in this home.
exec 9>"$base/setup.lock"
flock -x 9
started=$SECONDS
# The exact Verify Node pin is authoritative. Accept YAML scalar quoting but not ranges or expressions.
mapfile -t versions < <(sed -nE 's/^[[:space:]]*node-version:[[:space:]]*["'"'"']?([0-9]+\.[0-9]+\.[0-9]+)["'"'"']?[[:space:]]*$/\1/p' .github/workflows/verify.yml | sort -u)
[[ ${#versions[@]} == 1 ]] || { echo 'SETUP_NODE_PIN: Expected one exact Verify Node version' >&2; exit 1; }
version="${versions[0]}"
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) arch=x64 ;;
  Linux:aarch64) arch=arm64 ;;
  *) echo 'SETUP_PLATFORM: unsupported development platform' >&2; exit 1 ;;
esac
name="node-v$version-linux-$arch"
dir="$base/$name"
node_bin=''
if [[ "$(node --version 2>/dev/null || true)" == "v$version" ]]; then
  candidate="$(dirname "$(realpath "$(command -v node)")")"
  if [[ -x "$candidate/corepack" ]]; then node_bin="$candidate"; fi
fi
if [[ -z "$node_bin" ]]; then
  if [[ ! -x "$dir/bin/corepack" || "$("$dir/bin/node" --version 2>/dev/null || true)" != "v$version" ]]; then
    [[ ! -e "$dir" ]] || { echo "SETUP_NODE_CACHE: invalid cached runtime: $dir" >&2; exit 1; }
    tmp="$(mktemp -d "$base/.download.XXXXXX")"
    trap 'rm -rf -- "$tmp"' EXIT
    archive="$name.tar.xz"
    url="https://nodejs.org/dist/v$version"
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 15 --max-time 120 "$url/$archive" -o "$tmp/$archive"
    curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 15 --max-time 60 "$url/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
    (cd "$tmp"; awk -v name="$archive" '$2 == name && length($1) == 64 && $1 !~ /[^a-f0-9]/ { print; count++ } END { if (count != 1) exit 1 }' SHASUMS256.txt > checksum; sha256sum --check checksum; tar -xJf "$archive")
    [[ "$("$tmp/$name/bin/node" --version)" == "v$version" && -x "$tmp/$name/bin/corepack" ]]
    mv -T "$tmp/$name" "$dir"
    rm -rf -- "$tmp"
    trap - EXIT
  fi
  node_bin="$dir/bin"
fi
export PATH="$node_bin:$PATH"
manager="$(node -p 'require("./package.json").packageManager')"
[[ "$manager" =~ ^pnpm@[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo 'SETUP_PNPM_PIN: packageManager must pin pnpm' >&2; exit 1; }
export COREPACK_HOME="$base/corepack"
export NODE_USE_ENV_PROXY=1
export CODEXIA_CLOUD_STATE_DIR="$base/state/test-postgres"
shim="$base/shims/$name"
mkdir -p "$shim"
"$node_bin/corepack" enable --install-directory "$shim" pnpm
export PATH="$shim:$PATH"
[[ "$(node --version)" == "v$version" && "$(pnpm --version)" == "${manager#pnpm@}" ]]
# pnpm owns the lockfile/workspace/cache decision. Never skip solely on a stamp or node_modules existence.
# Keep successful install output out of the model context; retain the private log for a failure diagnosis.
log="$base/install.log"
if ! CI=true pnpm install --frozen-lockfile --prefer-offline --prod=false --reporter=append-only >"$log" 2>&1; then
  echo "SETUP_DEPENDENCIES: frozen installation failed; see $log" >&2
  tail -n 25 "$log" >&2
  exit 1
fi
# Publish only after the checked-out workspace was installed successfully.
envfile="$base/env.sh"
tmp="$(mktemp "$base/.env.XXXXXX")"
trap 'rm -f -- "$tmp"' EXIT
{
  printf 'case "$PATH": in %q:%q:*) ;; *) export PATH=%q:%q:"$PATH" ;; esac\n' "$shim" "$node_bin" "$shim" "$node_bin"
  printf 'export COREPACK_HOME=%q\n' "$COREPACK_HOME"
  printf 'export NODE_USE_ENV_PROXY=1\n'
  printf 'export CODEXIA_CLOUD_STATE_DIR=%q\n' "$CODEXIA_CLOUD_STATE_DIR"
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
printf 'CODEXIA_DEV_READY Node=%s pnpm=%s elapsed=%ss\n' "$(node --version)" "$(pnpm --version)" "$((SECONDS-started))"
