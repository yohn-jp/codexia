#!/bin/sh
# 認定済み.debの集合から署名済みAPTリポジトリを標準のaptlyで生成する。独自の索引生成は持たない。
# 使い方: build-apt-repo.sh <deb-dir> <out-dir>   前提: 秘密鍵はgpgへimport済み。APT_SIGNING_PASSPHRASEは任意。
set -eu
debs="$(cd "$1" && pwd)"; out="$2"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
cat > "$work/aptly.conf" <<CONF
{"rootDir":"$work/root","gpgProvider":"gpg","gpgDisableVerify":true,"skipContentsPublishing":true}
CONF
pass=""; [ -z "${APT_SIGNING_PASSPHRASE:-}" ] || { printf %s "$APT_SIGNING_PASSPHRASE" > "$work/pass"; pass="-passphrase-file=$work/pass"; }
aptly="aptly -config=$work/aptly.conf"
$aptly repo create -distribution=resolute -component=main codexia >/dev/null
$aptly repo add codexia "$debs" >/dev/null
$aptly snapshot create "codexia-$(date -u +%Y%m%d%H%M%S)" from repo codexia >/dev/null
snap="$($aptly snapshot list -raw | tail -n1)"
# shellcheck disable=SC2086
$aptly publish snapshot -batch -acquire-by-hash $pass -gpg-key="$APT_SIGNING_FINGERPRINT" -architectures=amd64 "$snap" codexia >/dev/null
mkdir -p "$out"; cp -R "$work/root/public/codexia/." "$out/"
