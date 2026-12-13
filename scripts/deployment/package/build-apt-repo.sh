#!/bin/sh
# 認定済み.debの集合から署名済みAPTリポジトリを標準のaptlyで生成する。独自の索引生成は持たない。
# 使い方: build-apt-repo.sh <deb-dir> <out-dir>   前提: 秘密鍵はgpgへimport済み。APT_SIGNING_PASSPHRASEは任意。
set -eu
script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
identity="$(node "$script_dir/apt-identity.mjs")"
read -r _name _arch suite component repository_prefix <<EOF
$identity
EOF
debs="$(cd "$1" && pwd)"; out="$2"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
cat > "$work/aptly.conf" <<CONF
{"rootDir":"$work/root","gpgProvider":"gpg","gpgDisableVerify":true,"skipContentsPublishing":true}
CONF
pass=""; [ -z "${APT_SIGNING_PASSPHRASE:-}" ] || { printf %s "$APT_SIGNING_PASSPHRASE" > "$work/pass"; pass="-passphrase-file=$work/pass"; }
aptly="aptly -config=$work/aptly.conf"
$aptly repo create -distribution="$suite" -component="$component" "$repository_prefix" >/dev/null
$aptly repo add "$repository_prefix" "$debs" >/dev/null
$aptly snapshot create "${repository_prefix}-$(date -u +%Y%m%d%H%M%S)" from repo "$repository_prefix" >/dev/null
snap="$($aptly snapshot list -raw | tail -n1)"
# shellcheck disable=SC2086
$aptly publish snapshot -batch -acquire-by-hash $pass -gpg-key="$APT_SIGNING_FINGERPRINT" -architectures="$_arch" "$snap" "$repository_prefix" >/dev/null
mkdir -p "$out"; cp -R "$work/root/public/$repository_prefix/." "$out/"
