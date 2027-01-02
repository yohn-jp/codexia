#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  core)
    pnpm --filter '@codexia/profile-core...' --filter '@codexia/app...' --filter '@codexia/ci-evidence...' --fail-if-no-match install --frozen-lockfile --prefer-offline
    ;;
  full) pnpm install --frozen-lockfile --prefer-offline ;;
  *) exit 2 ;;
esac
