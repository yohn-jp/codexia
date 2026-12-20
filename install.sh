#!/usr/bin/env bash
set -euo pipefail

if (( EUID == 0 )) || [[ ! -t 0 ]]; then
  printf '%s\n' 'sudo を付けず、対話できる端末から実行してください。' >&2
  exit 1
fi

if [[ -e /etc/apt/sources.list.d/codexia.list ]]; then
  printf '%s\n' '旧 APT 設定 /etc/apt/sources.list.d/codexia.list を無効にしてから実行してください。' >&2
  exit 1
fi

sources=$(mktemp)
trap 'rm -f -- "$sources"' EXIT
url=https://raw.githubusercontent.com/yohn-jp/codexia/main/deploy/apt/codexia.sources
if command -v curl >/dev/null; then
  curl --proto '=https' --proto-redir '=https' -fsSL "$url" -o "$sources"
else
  wget --https-only --max-redirect=0 -qO "$sources" "$url"
fi
sudo install -m 0644 -- "$sources" /etc/apt/sources.list.d/codexia.sources
sudo apt-get -o APT::Update::Error-Mode=any update
sudo apt-get install -y codexia-bootstrap

sudo /usr/bin/codexia-bootstrap run "$@"
