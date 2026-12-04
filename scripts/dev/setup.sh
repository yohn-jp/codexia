#!/usr/bin/env bash
# Shared Linux development setup; never provisions production services.
set -euo pipefail
root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
# Verify's exact Node pin is the existing authority; reject ambiguous pins.
mapfile -t versions < <(sed -nE 's/^[[:space:]]*node-version: ([0-9]+\.[0-9]+\.[0-9]+)[[:space:]]*$/\1/p' .github/workflows/verify.yml | sort -u)
[[ ${#versions[@]} == 1 ]] || { echo 'Expected one exact Verify Node version' >&2; exit 1; }
version="${versions[0]}"
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) arch=x64 ;;
  Linux:aarch64) arch=arm64 ;;
  *) echo 'Unsupported development setup platform' >&2; exit 1 ;;
esac
base="${HOME}/.local/share/codexia-dev"
mkdir -p "$base"
if [[ "$(node --version 2>/dev/null || true)" != "v$version" ]]; then
  dir="$base/node-v$version-linux-$arch"
  if [[ ! -x "$dir/bin/node" ]]; then
    tmp="$(mktemp -d "$base/.download.XXXXXX")"
    trap 'rm -rf -- "$tmp"' EXIT
    archive="node-v$version-linux-$arch.tar.xz"
    url="https://nodejs.org/dist/v$version"
    curl --fail --silent --show-error --location --proto '=https' "$url/$archive" -o "$tmp/$archive"
    curl --fail --silent --show-error --location --proto '=https' "$url/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
    (cd "$tmp"; awk -v name="$archive" '$2 == name { print; count++ } END { if (count != 1) exit 1 }' SHASUMS256.txt > checksum; sha256sum --check checksum; tar -xJf "$archive")
    mv -T "$tmp/node-v$version-linux-$arch" "$dir"
    rm -rf -- "$tmp"
    trap - EXIT
  fi
  export PATH="$dir/bin:$PATH"
fi
[[ "$(node --version)" == "v$version" ]]
node_bin="$(dirname "$(command -v node)")"
manager="$(node -p 'require("./package.json").packageManager')"
[[ "$manager" =~ ^pnpm@[0-9]+\.[0-9]+\.[0-9]+$ ]]
# Use the pinned package manager without modifying the system Node installation.
mkdir -p "$base/bin"
corepack enable --install-directory "$base/bin" pnpm
export PATH="$base/bin:$PATH"
[[ "$(pnpm --version)" == "${manager#pnpm@}" ]]
pnpm install --frozen-lockfile --prefer-offline
# Stable shell entry for subsequent commands, including fresh cloud shells.
printf 'export PATH=%q:%q:"$PATH"\n' "$base/bin" "$node_bin" > "$base/env.sh"
printf 'Development dependencies ready: Node %s, pnpm %s\n' "$(node --version)" "$(pnpm --version)"
printf 'For a new shell: source %q\n' "$base/env.sh"
