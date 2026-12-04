#!/usr/bin/env bash
# Runs checks with the frozen cloud toolchain; the entry never installs or updates dependencies.
set -euo pipefail
[[ $# -gt 0 ]] || { echo 'Usage: bash scripts/dev/exec.sh <command> [args...]' >&2; exit 2; }
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
envfile="$HOME/.local/share/codexia-dev/env.sh"
[[ -r "$envfile" ]] || { echo 'CODEXIA_DEV_NOT_READY: run bash scripts/dev/setup.sh first' >&2; exit 2; }
# shellcheck disable=SC1090
source "$envfile"
mapfile -t versions < <(sed -nE 's/^[[:space:]]*node-version:[[:space:]]*["'\''"]?([0-9]+\.[0-9]+\.[0-9]+)["'\''"]?[[:space:]]*$/\1/p' .github/workflows/verify.yml | sort -u)
[[ ${#versions[@]} == 1 ]] || { echo 'CODEXIA_DEV_NODE_PIN: expected one exact Verify Node version' >&2; exit 2; }
manager="$(node -p 'require("./package.json").packageManager')"
[[ "$manager" =~ ^pnpm@[0-9]+\.[0-9]+\.[0-9]+$ ]] ||
  { echo 'CODEXIA_DEV_PNPM_PIN: invalid packageManager' >&2; exit 2; }
if [[ "$(node --version)" != "v${versions[0]}" || "$(pnpm --version)" != "${manager#pnpm@}" ]]; then
  echo 'CODEXIA_DEV_VERSION_MISMATCH: run bash scripts/dev/setup.sh for this checkout before executing tests' >&2
  exit 2
fi
exec "$@"
