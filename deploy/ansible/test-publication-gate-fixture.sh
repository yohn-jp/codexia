#!/usr/bin/env bash
# Thin adapter for the base-runtime job; the Node module owns the host fixture.
start_fixture_management() {
  node "$1/scripts/deployment/lifecycle/fixture-management.mjs" start "$1" "$2"
}
assert_fixture_management_continues() {
  node "$repo_root/scripts/deployment/lifecycle/fixture-management.mjs" assertContinues "$repo_root" "$tmp"
}
cleanup_fixture_management() {
  node "$repo_root/scripts/deployment/lifecycle/fixture-management.mjs" cleanup "$repo_root" "$tmp"
}
verify_fixture_publication_gate() {
  node "$repo_root/scripts/deployment/lifecycle/fixture-management.mjs" verify "$repo_root" "$tmp" "$1"
}
