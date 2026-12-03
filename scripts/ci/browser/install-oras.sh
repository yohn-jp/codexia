#!/usr/bin/env bash
set -euo pipefail
target="${1:?ORAS installation directory required}"
mkdir -p "$target"
archive="$target/oras.tar.gz"
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 60 \
  --output "$archive" 'https://github.com/oras-project/oras/releases/download/v1.4.0/oras_1.4.0_linux_amd64.tar.gz'
printf '%s  %s\n' 'd8e1dce2fd8ce996f1d901845b688eb0cf505a6082897606f053825bb47935d1' "$archive" | sha256sum --check --strict
tar -xzf "$archive" -C "$target" oras
rm "$archive"
"$target/oras" version
